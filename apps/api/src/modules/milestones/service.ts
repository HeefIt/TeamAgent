import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { type ActingAs, type Actor, authorize } from '../../core/authz.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable, Tx } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import type { ConditionResult } from '../deliverables/schema.js';
import { readableRecipient } from '../dependencies/service.js';
import { judgementOwners } from '../risks/closure.js';
import { withLinkedRisks } from '../risks/links.js';
import { visibleRisksWhere } from '../risks/rules.js';
import { riskItems } from '../risks/schema.js';
import {
  assertScopeUnfinished,
  canReadScope,
  isFinishedScope,
} from '../scopes/rules.js';
import { scopes } from '../scopes/schema.js';
import { readableItems } from '../summary/service.js';
import { canReadItem } from '../workitems/rules.js';
import { workItems } from '../workitems/schema.js';
import { closeRoleStatus } from './closeRoles.js';
import {
  type CloseRole,
  closeDecisions,
  closeRequests,
  closures,
  roles,
} from './schema.js';
import {
  type CloseSnapshot,
  closeSnapshot,
  linkedRisk,
  lockSnapshotRows,
  reopenOptions,
} from './snapshot.js';

type Request = typeof closeRequests.$inferSelect;
type Target = { milestoneId: string } | { requestId: string };
type Decide = {
  requestId: string;
  snapshotHash: string;
  decision: 'confirm' | 'return' | 'reject';
  conditionResults?: ConditionResult[];
  isException?: boolean;
  reason?: string;
  asRoles?: CloseRole[];
};
const inaccessible = (): never => {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
};
function validate(ok: unknown, message: string): asserts ok {
  if (!ok) throw new AppError('VALIDATION', message);
}
function requireState(ok: unknown, message: string): asserts ok {
  if (!ok) throw new AppError('INVALID_STATE', message);
}

async function requestById(q: Queryable, id: string, lock = false) {
  const query = q.select().from(closeRequests).where(eq(closeRequests.id, id));
  const [r] = await (lock ? query.for('update') : query);
  return r ?? inaccessible();
}
async function milestone(q: Queryable, id: string, lock = false) {
  const scopeQuery = q
    .select({
      id: scopes.id,
      rootOwnerId: scopes.rootOwnerId,
      status: scopes.status,
    })
    .from(workItems)
    .innerJoin(scopes, eq(scopes.id, workItems.scopeId))
    .where(eq(workItems.id, id));
  // 更换根负责人、移动工作项和修改关联会先锁范围；其他关闭流程仍然可以并行。
  const [scope] = await (lock
    ? scopeQuery.for('key share', { of: scopes })
    : scopeQuery);
  const query = q
    .select()
    .from(workItems)
    .where(and(eq(workItems.id, id), eq(workItems.type, 'milestone')));
  const [item] = await (lock ? query.for('update') : query);
  if (!scope || !item) return inaccessible();
  if (scope.id !== item.scopeId)
    throw new AppError('OPERATION_CONFLICT', '所属范围已变化，请重试');
  return { ...item, rootOwnerId: scope.rootOwnerId, scopeStatus: scope.status };
}
type Milestone = Awaited<ReturnType<typeof milestone>>;
function currentRoles(m: Milestone, actor: Actor) {
  return roles.filter(
    (role) =>
      (role === 'acceptance_owner' ? m.acceptanceOwnerId : m.rootOwnerId) ===
      actor.userId,
  );
}
type Action = 'requestClose' | 'withdrawClose' | 'reopen' | 'decideClose';
async function command<T>(
  db: Db,
  actor: Actor,
  action: Action,
  input: Target & { asRoles?: CloseRole[] },
  key: string | undefined,
  write: (
    c: CommandContext,
    m: Milestone,
    r: Request | null,
    actingAs: ActingAs,
  ) => Promise<T>,
) {
  async function resolve(tx: Tx, lock: boolean) {
    const [target] =
      'requestId' in input
        ? await tx
            .select({
              milestoneId: closeRequests.milestoneId,
              requesterId: closeRequests.requesterId,
            })
            .from(closeRequests)
            .where(eq(closeRequests.id, input.requestId))
        : [];
    // 申请归属和申请人不可变，申请状态和清单在取得行锁后读取。
    const id =
      'milestoneId' in input
        ? input.milestoneId
        : (target?.milestoneId ?? inaccessible());
    const m = await milestone(tx, id, lock);
    const actingAs = await authorize(tx, actor, async () => {
      if (action === 'requestClose')
        return m.ownerId === actor.userId ? 'owner' : null;
      if (action === 'withdrawClose')
        return target?.requesterId === actor.userId ? 'self' : null;
      if (input.asRoles !== undefined) {
        await authorize(tx, actor, canReadItem(m.id));
        throw new AppError('VALIDATION', '仅管理员可以指定代办角色');
      }
      return currentRoles(m, actor)[0] ?? null;
    });
    if (lock && action === 'decideClose') await lockSnapshotRows(tx, m.id);
    const r =
      'requestId' in input
        ? await requestById(tx, input.requestId, lock)
        : null;
    return { m, r, actingAs };
  }
  return runCommand(
    db,
    {
      name: `milestone.${action}`,
      actor,
      input,
      key,
      authorizeReplay: async (tx) => {
        await resolve(tx, false);
      },
    },
    async (c) => {
      const { m, r, actingAs } = await resolve(c.tx, true);
      if (action !== 'withdrawClose') assertScopeUnfinished(m.scopeStatus);
      return write(c, m, r, actingAs);
    },
  );
}
type MilestoneItem = typeof workItems.$inferSelect;
async function setState(
  tx: Tx,
  m: MilestoneItem,
  closureState: 'open' | 'pending' | 'closed',
) {
  await tx
    .update(workItems)
    .set({ closureState, version: m.version + 1, updatedAt: new Date() })
    .where(eq(workItems.id, m.id));
}
async function tell(
  c: CommandContext,
  m: MilestoneItem,
  recipients: (string | null)[],
  kind: string,
  title: string,
  eventId: string,
) {
  const readable: string[] = [];
  for (const id of new Set(recipients)) {
    if (id && (await readableRecipient(c.tx, id, m.id))) readable.push(id);
  }
  return c.notify(
    readable.map((recipientId) => ({
      recipientId,
      kind: `milestone.${kind}`,
      title: `${title}：${m.title}`,
      objectType: 'work_item',
      objectId: m.id,
      dedupeKey: `milestone:${kind}:${eventId}`,
    })),
  );
}
function audit(
  c: CommandContext,
  m: MilestoneItem,
  actingAs: ActingAs,
  action: Action,
  before: unknown,
  after: unknown,
  reason?: string,
) {
  return c.audit({
    action: `milestone.${action}`,
    objectType: 'milestone',
    objectId: m.id,
    actingAs,
    before,
    after,
    reason,
  });
}
export function requestClose(
  db: Db,
  actor: Actor,
  input: { milestoneId: string },
  key?: string,
) {
  return command(
    db,
    actor,
    'requestClose',
    input,
    key,
    async (c, m, _r, actingAs) => {
      requireState(
        m.closureState === 'open' && m.status !== 'cancelled',
        '只能申请关闭未取消且处于开放状态的里程碑',
      );
      const [pending] = await c.tx
        .select({ id: closeRequests.id })
        .from(closeRequests)
        .where(
          and(
            eq(closeRequests.milestoneId, m.id),
            eq(closeRequests.state, 'pending'),
          ),
        );
      requireState(!pending, '已有关闭申请');
      await lockSnapshotRows(c.tx, m.id);
      const { snapshot, hash } = await closeSnapshot(c.tx, m.id);
      const [r] = await c.tx
        .insert(closeRequests)
        .values({
          milestoneId: m.id,
          requesterId: actor.userId,
          state: 'pending',
          snapshot,
          snapshotHash: hash,
        })
        .returning();
      if (!r) throw new Error('未创建关闭申请');
      await setState(c.tx, m, 'pending');
      await audit(
        c,
        m,
        actingAs,
        'requestClose',
        { closureState: m.closureState },
        { closureState: 'pending', request: r },
      );
      await tell(
        c,
        m,
        [m.acceptanceOwnerId, m.rootOwnerId],
        'requested',
        '请确认里程碑关闭申请',
        r.id,
      );
      return { id: r.id, snapshotHash: hash };
    },
  );
}
function pending(m: Milestone, r: Request | null): asserts r is Request {
  requireState(
    r?.state === 'pending' && m.closureState === 'pending',
    '关闭申请已结束',
  );
}
function currentDecisions(q: Queryable, r: Request) {
  return q
    .selectDistinctOn([closeDecisions.role])
    .from(closeDecisions)
    .where(
      and(
        eq(closeDecisions.requestId, r.id),
        eq(closeDecisions.snapshotHash, r.snapshotHash),
        eq(closeDecisions.snapshotVersion, r.snapshotVersion),
      ),
    )
    .orderBy(
      closeDecisions.role,
      desc(closeDecisions.createdAt),
      desc(closeDecisions.id),
    );
}
function actingRoles(
  m: Milestone,
  actor: Actor,
  actingAs: ActingAs,
  asRoles?: CloseRole[],
) {
  if (actingAs === 'admin') {
    validate(
      asRoles?.length && new Set(asRoles).size === asRoles.length,
      '请选择要代办的角色，角色不能重复',
    );
    return asRoles;
  }
  return currentRoles(m, actor);
}
export function decideClose(db: Db, actor: Actor, input: Decide, key?: string) {
  return command(
    db,
    actor,
    'decideClose',
    input,
    key,
    async (c, m, r, actingAs) => {
      pending(m, r);
      const selected = actingRoles(m, actor, actingAs, input.asRoles);
      const { snapshot, hash, snapshotChanged } = await closeSnapshot(
        c.tx,
        m.id,
        r.snapshot,
      );
      if (snapshotChanged) {
        const old = await c.tx
          .selectDistinct({ actorId: closeDecisions.actorId })
          .from(closeDecisions)
          .where(
            and(
              eq(closeDecisions.requestId, r.id),
              eq(closeDecisions.snapshotVersion, r.snapshotVersion),
              eq(closeDecisions.decision, 'confirm'),
            ),
          );
        // 即使清单后来恢复为同一哈希，已作废的决定也不能再次生效。
        const [updated] = await c.tx
          .update(closeRequests)
          .set({
            snapshot,
            snapshotHash: hash,
            snapshotVersion: r.snapshotVersion + 1,
          })
          .where(eq(closeRequests.id, r.id))
          .returning();
        await tell(
          c,
          m,
          old.map((d) => d.actorId),
          'changed',
          '关闭清单已变化，请重新确认',
          `${r.id}:${r.snapshotVersion + 1}`,
        );
        await audit(c, m, actingAs, 'decideClose', r, updated);
        return { snapshotChanged: true, closed: false };
      }
      if (hash !== input.snapshotHash)
        throw new AppError('STALE_VERSION', '关闭清单已更新，请刷新');
      const confirm = input.decision === 'confirm';
      if (confirm) {
        requireState(m.status !== 'cancelled', '里程碑已取消');
        requireState(
          snapshot.risks.every((risk) => risk.blocksClosure !== null),
          '请先判定清单中未判定的事项',
        );
        if (selected.includes('acceptance_owner')) {
          const expected = new Set(
            snapshot.conditions.map((row) => row.versionId),
          );
          validate(
            input.conditionResults &&
              input.conditionResults.length === expected.size &&
              input.conditionResults.every((row) =>
                expected.delete(row.conditionVersionId),
              ),
            '请逐条判定全部必要条件',
          );
        }
      }
      const exception = confirm && Boolean(input.isException);
      if (!confirm || exception) validate(input.reason?.trim(), '请填写原因');
      const before = await currentDecisions(c.tx, r);
      const saved = await c.tx
        .insert(closeDecisions)
        .values(
          selected.map((role) => ({
            role,
            requestId: r.id,
            snapshotHash: hash,
            snapshotVersion: r.snapshotVersion,
            actorId: actor.userId,
            actingAs: actingAs === 'admin' ? actingAs : role,
            decision: input.decision,
            reason: input.reason,
            isException: exception,
            conditionResults:
              confirm && role === 'acceptance_owner'
                ? input.conditionResults
                : null,
          })),
        )
        .returning();
      const first = saved[0];
      if (!first) throw new Error('未记录关闭决定');
      let state: Request['state'] = 'pending';
      let closure: typeof closures.$inferSelect | undefined;
      if (!confirm) {
        state = 'returned';
        await tell(
          c,
          m,
          [r.requesterId],
          'returned',
          input.decision === 'return' ? '关闭申请已退回' : '关闭申请已拒绝',
          r.id,
        );
      } else {
        const status = await closeRoleStatus(c.tx, r.id, snapshot);
        const missing = status.filter(
          (d) => d.exception && d.pending && d.actor_id,
        );
        if (missing.length) {
          await tell(
            c,
            m,
            missing.flatMap((d) => [
              d.actor_id,
              d.role === 'root_owner' ? m.rootOwnerId : m.acceptanceOwnerId,
            ]),
            'exception',
            '请按例外重新确认并填写原因',
            first.id,
          );
        } else if (
          status.length === roles.length &&
          status.every((d) => !d.pending)
        ) {
          state = 'closed';
          [closure] = await c.tx
            .insert(closures)
            .values({
              milestoneId: m.id,
              requestId: r.id,
              leftoverRiskIds: snapshot.risks
                .filter((r) => r.blocksClosure === false)
                .map((r) => r.id),
              basis: snapshot.deliverables.map(
                ({ id, revisionId, recordId }) => ({
                  deliverableId: id,
                  revisionId,
                  recordId,
                }),
              ),
            })
            .returning();
          await tell(
            c,
            m,
            [
              r.requesterId,
              m.acceptanceOwnerId,
              m.rootOwnerId,
              ...status.map((d) => d.actor_id),
            ],
            'closed',
            '里程碑已关闭',
            r.id,
          );
        }
      }
      if (state !== 'pending') {
        await c.tx
          .update(closeRequests)
          .set({ state })
          .where(eq(closeRequests.id, r.id));
        await setState(c.tx, m, state === 'closed' ? 'closed' : 'open');
      }
      await audit(
        c,
        m,
        actingAs,
        'decideClose',
        { state: r.state, decisions: before },
        { requestId: r.id, state, decisions: saved, closure },
        input.reason,
      );
      return { snapshotChanged: false, closed: state === 'closed' };
    },
  );
}
async function withdrawRequest(
  c: CommandContext,
  m: MilestoneItem,
  r: Request,
  actingAs: ActingAs,
  reason?: string,
) {
  await c.tx
    .update(closeRequests)
    .set({ state: 'withdrawn' })
    .where(eq(closeRequests.id, r.id));
  await audit(
    c,
    m,
    actingAs,
    'withdrawClose',
    { requestId: r.id, state: r.state, closureState: m.closureState },
    { requestId: r.id, state: 'withdrawn', closureState: 'open' },
    reason,
  );
}

// 调用方已锁住范围和里程碑。先稳定子树和风险，再锁申请；风险更新也持有风险行锁直到提交。
export async function withdrawOnCancellation(
  c: CommandContext,
  m: MilestoneItem,
  actingAs: ActingAs,
  reason: string,
) {
  await lockSnapshotRows(c.tx, m.id);
  const [r] = await c.tx
    .select()
    .from(closeRequests)
    .where(
      and(
        eq(closeRequests.milestoneId, m.id),
        eq(closeRequests.state, 'pending'),
      ),
    )
    .for('update');
  requireState(r, '缺少进行中的关闭申请');
  const { snapshotChanged } = await closeSnapshot(c.tx, m.id, r.snapshot);
  const confirmed = snapshotChanged
    ? []
    : await c.tx
        .selectDistinct({ actor: closeDecisions.actorId })
        .from(closeDecisions)
        .where(
          and(
            eq(closeDecisions.requestId, r.id),
            eq(closeDecisions.snapshotVersion, r.snapshotVersion),
            eq(closeDecisions.snapshotHash, r.snapshotHash),
            eq(closeDecisions.decision, 'confirm'),
          ),
        );
  await withdrawRequest(c, m, r, actingAs, reason);
  await tell(
    c,
    m,
    [r.requesterId, ...confirmed.map((d) => d.actor)],
    'withdrawn',
    reason,
    r.id,
  );
}

export async function withdrawCancelledScopeRequests(
  c: CommandContext,
  scopeId: string,
  actingAs: ActingAs,
  reason: string,
) {
  const pending = await c.tx
    .select()
    .from(workItems)
    .where(
      and(
        eq(workItems.scopeId, scopeId),
        eq(workItems.closureState, 'pending'),
      ),
    )
    .orderBy(workItems.id)
    .for('update');
  for (const m of pending) {
    await withdrawOnCancellation(c, m, actingAs, reason);
    await setState(c.tx, m, 'open');
  }
}

export function withdrawClose(
  db: Db,
  actor: Actor,
  input: { requestId: string },
  key?: string,
) {
  return command(
    db,
    actor,
    'withdrawClose',
    input,
    key,
    async (c, m, r, actingAs) => {
      pending(m, r);
      await withdrawRequest(c, m, r, actingAs);
      await setState(c.tx, m, 'open');
      return { id: r.id };
    },
  );
}
export function reopen(
  db: Db,
  actor: Actor,
  input: { milestoneId: string; reason: string; riskItemId: string },
  key?: string,
) {
  return command(
    db,
    actor,
    'reopen',
    input,
    key,
    async (c, m, _r, actingAs) => {
      requireState(m.closureState === 'closed', '只能重新打开已关闭的里程碑');
      validate(
        await linkedRisk(c.tx, m.id, input.riskItemId),
        '请关联里程碑或其下工作项的事项',
      );
      const [before] = await c.tx
        .select()
        .from(closures)
        .where(and(eq(closures.milestoneId, m.id), isNull(closures.reopenedAt)))
        .for('update');
      requireState(before, '缺少有效关闭记录');
      const [after] = await c.tx
        .update(closures)
        .set({
          reopenedAt: sql`clock_timestamp()`,
          reopenReason: input.reason,
          riskItemId: input.riskItemId,
        })
        .where(eq(closures.id, before.id))
        .returning();
      await setState(c.tx, m, 'open');
      await audit(
        c,
        m,
        actingAs,
        'reopen',
        { closureState: 'closed', closure: before },
        { closureState: 'open', closure: after },
        input.reason,
      );
      return { id: m.id };
    },
  );
}
// 对库存快照只做读取投影；哈希、决定和归档依据始终绑定完整清单。
async function visibleCloseData(
  tx: Tx,
  actor: Actor,
  snapshot: CloseSnapshot,
  request: Request | undefined,
  history: (typeof closures.$inferSelect)[],
  options: { id: string; title: string }[],
) {
  const snapshots = request ? [snapshot, request.snapshot] : [snapshot];
  const itemIds = new Set(
    snapshots.flatMap((s) => s.deliverables.map((d) => d.id)),
  );
  const riskIds = new Set(snapshots.flatMap((s) => s.risks.map((r) => r.id)));
  for (const row of history) {
    for (const d of row.basis) itemIds.add(d.deliverableId);
    if (row.riskItemId) riskIds.add(row.riskItemId);
  }
  for (const r of options) riskIds.add(r.id);
  const items = itemIds.size
    ? await tx
        .select({ id: workItems.id })
        .from(workItems)
        .where(
          and(
            inArray(workItems.id, [...itemIds]),
            await readableItems(tx, actor),
          ),
        )
    : [];
  const undecided = snapshot.risks
    .filter((r) => r.blocksClosure === null)
    .map((r) => r.id);
  const risks = riskIds.size
    ? await tx
        .select({
          id: riskItems.id,
          adminJudgement: sql<boolean>`case when ${inArray(riskItems.id, undecided)}
          then (select owners>1 from (${judgementOwners(sql`${riskItems.id}`)}) j) else false end`,
        })
        .from(riskItems)
        .where(
          and(
            inArray(riskItems.id, [...riskIds]),
            await visibleRisksWhere(tx, actor),
          ),
        )
    : [];
  const visibleItems = new Set(items.map((d) => d.id));
  const visibleRisks = new Set(risks.map((r) => r.id));
  const project = (s: CloseSnapshot) => ({
    ...s,
    deliverables: s.deliverables.map((d) =>
      visibleItems.has(d.id) ? d : null,
    ),
    risks: s.risks.map((r) => (visibleRisks.has(r.id) ? r : null)),
  });
  return {
    snapshot: project(snapshot),
    adminJudgementRiskIds: risks
      .filter((r) => r.adminJudgement)
      .map((r) => r.id),
    request: request
      ? { ...request, snapshot: project(request.snapshot) }
      : null,
    history: await withLinkedRisks(
      tx,
      actor,
      'milestoneClosureId',
      history.map(
        ({ leftoverRiskIds: _internal, basis, riskItemId, ...row }) => ({
          ...row,
          basis: basis.map((d) =>
            visibleItems.has(d.deliverableId) ? d : null,
          ),
          riskItemId:
            riskItemId && visibleRisks.has(riskItemId) ? riskItemId : null,
        }),
      ),
    ),
    reopenOptions: options.filter((r) => visibleRisks.has(r.id)),
  };
}
export function closeStatus(
  db: Db,
  actor: Actor,
  input: { milestoneId: string },
) {
  return db.transaction(
    async (tx) => {
      const m = await milestone(tx, input.milestoneId);
      const reader = await authorize(tx, actor, canReadItem(m.id));
      const admin = reader === 'admin';
      // 精确引用仅开放该里程碑的状态，不扩展为其所在范围或子树的读取权限。
      const limited = !admin && !(await canReadScope(m.scopeId)(tx, actor));
      const [request] = limited
        ? []
        : await tx
            .select()
            .from(closeRequests)
            .where(eq(closeRequests.milestoneId, m.id))
            .orderBy(desc(closeRequests.createdAt), desc(closeRequests.id))
            .limit(1);
      const { snapshot, hash, snapshotChanged } = limited
        ? {
            snapshot: { deliverables: [], conditions: [], risks: [] },
            hash: '',
            snapshotChanged: false,
          }
        : await closeSnapshot(tx, m.id, request?.snapshot);
      const pending = request?.state === 'pending';
      const available = admin ? [...roles] : currentRoles(m, actor);
      const writable = !isFinishedScope(m.scopeStatus);
      const canReopen =
        writable && m.closureState === 'closed' && available.length > 0;
      const decisions =
        request && !snapshotChanged ? await currentDecisions(tx, request) : [];
      const history = limited
        ? []
        : await tx
            .select()
            .from(closures)
            .where(eq(closures.milestoneId, m.id))
            .orderBy(desc(closures.closedAt), desc(closures.id));
      const options = canReopen ? await reopenOptions(tx, m.id) : [];
      return {
        ...(await visibleCloseData(
          tx,
          actor,
          snapshot,
          request,
          history,
          options,
        )),
        closureState: m.closureState,
        snapshotHash: hash,
        snapshotChanged,
        limited,
        admin,
        decisions,
        needsException:
          pending &&
          (await closeRoleStatus(tx, request.id, snapshot)).some(
            (d) => d.exception,
          ),
        canRequest:
          writable &&
          (admin || actor.userId === m.ownerId) &&
          m.closureState === 'open' &&
          m.status !== 'cancelled' &&
          !pending,
        canWithdraw:
          pending && (admin || actor.userId === request?.requesterId),
        canDecideAs: writable && pending ? available : [],
        canReopen,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
