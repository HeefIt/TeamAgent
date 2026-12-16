import { and, asc, desc, eq, inArray, ne, or, sql } from 'drizzle-orm';
import {
  type ActingAs,
  type Actor,
  authorize,
  type Rule,
} from '../../core/authz.js';
import { todayInShanghai } from '../../core/calendar.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { userRoles } from '../auth/schema.js';
import {
  canAcceptDeliverable,
  deliverableState,
} from '../deliverables/rules.js';
import { acceptanceRecords, revisions } from '../deliverables/schema.js';
import { users } from '../org/schema.js';
import { hasOpenBlocker } from '../risks/service.js';
import {
  canConfirmRecheck,
  canEditItem,
  canReadItem,
} from '../workitems/rules.js';
import { workItems } from '../workitems/schema.js';
import { dependencies } from './schema.js';

export type ItemRef = {
  id: string;
  title: string;
  ownerName: string;
  status: string;
  canOpen: boolean;
};
type Dependency = typeof dependencies.$inferSelect;

function validation(message: string): never {
  throw new AppError('VALIDATION', message);
}
function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}
function invalid(message: string): never {
  throw new AppError('INVALID_STATE', message);
}
function stale(): never {
  throw new AppError('STALE_VERSION', '内容已被修改，请刷新后重试');
}
async function findItem(q: Queryable, id: string) {
  const [item] = await q.select().from(workItems).where(eq(workItems.id, id));
  return item ?? inaccessible();
}
async function can(q: Queryable, actor: Actor, rule: Rule) {
  try {
    await authorize(q, actor, rule);
    return true;
  } catch (error) {
    if (error instanceof AppError && error.code === 'INACCESSIBLE')
      return false;
    throw error;
  }
}
export const refFields = {
  id: workItems.id,
  title: workItems.title,
  ownerName: users.displayName,
  status: workItems.status,
  // 无 actor 的内部查询不能推断访问权；调用方只可显式升级 canOpen。
  canOpen: sql<boolean>`false`,
};

function canCancelForItem(id: string): Rule {
  return async (q, actor) => {
    const item = await findItem(q, id);
    if (item.ownerId === actor.userId) return 'owner';
    const milestones = await q.execute(sql`
      with recursive ancestors as (
        select id, parent_id, type, owner_id from work_items where id = ${item.parentId}
        union
        select w.id, w.parent_id, w.type, w.owner_id
        from work_items w join ancestors a on w.id = a.parent_id
      )
      select id from ancestors where type = 'milestone' and owner_id = ${actor.userId} limit 1`);
    return milestones.rows.length ? 'ancestor_owner' : null;
  };
}

export async function unmetUpstreams(
  q: Queryable,
  workItemId: string,
): Promise<ItemRef[]> {
  return q
    .select(refFields)
    .from(dependencies)
    .innerJoin(workItems, eq(workItems.id, dependencies.upstreamId))
    .innerJoin(users, eq(users.id, workItems.ownerId))
    .where(
      and(
        eq(dependencies.downstreamId, workItemId),
        eq(dependencies.state, 'unmet'),
      ),
    )
    .orderBy(asc(dependencies.id));
}
export async function waitingDownstreams(
  q: Queryable,
  workItemId: string,
): Promise<ItemRef[]> {
  return q
    .select(refFields)
    .from(dependencies)
    .innerJoin(workItems, eq(workItems.id, dependencies.downstreamId))
    .innerJoin(users, eq(users.id, workItems.ownerId))
    .where(
      and(
        eq(dependencies.upstreamId, workItemId),
        eq(dependencies.state, 'unmet'),
      ),
    )
    .orderBy(asc(dependencies.id));
}

export async function wouldFormCycle(
  q: Queryable,
  upstreamId: string,
  downstreamId: string,
) {
  const cycle = await q.execute(sql`
    with recursive reachable(id) as (
      select ${downstreamId}::uuid
      union
      select d.downstream_id from dependencies d join reachable r on d.upstream_id = r.id
      where d.state <> 'cancelled'
    ) select id from reachable where id = ${upstreamId}`);
  return cycle.rows.length > 0;
}

async function currentBasis(
  q: Queryable,
  upstream: typeof workItems.$inferSelect,
  kind: Dependency['kind'],
) {
  let metRevisionId: string | null = null;
  let metBasis: string | null = null;
  if (kind === 'completion' && upstream.status === 'done')
    metBasis = '上游工作项已完成';
  if (kind === 'acceptance') {
    const latest = await deliverableState(q, upstream.id);
    if (latest.state === 'passed') metRevisionId = latest.latestRevisionId;
  }
  const state: Dependency['state'] =
    metRevisionId || metBasis ? 'met' : 'unmet';
  return { state, metBasis, metRevisionId };
}

export async function readableRecipient(
  q: Queryable,
  userId: string,
  downstreamId: string,
) {
  const grants = await q
    .select({ role: userRoles.role })
    .from(users)
    .leftJoin(userRoles, eq(userRoles.userId, users.id))
    .where(and(eq(users.id, userId), eq(users.status, 'active')));
  return (
    grants.length > 0 &&
    can(
      q,
      { userId, roles: grants.flatMap(({ role }) => (role ? [role] : [])) },
      canReadItem(downstreamId),
    )
  );
}

export async function create(
  db: Db,
  actor: Actor,
  input: {
    upstreamId: string;
    downstreamId: string;
    kind?: Dependency['kind'];
    conditionText?: string;
    confirmerId?: string;
    expectedVersion?: number;
  },
  key?: string,
) {
  const rule = canEditItem(input.downstreamId);
  await authorize(db, actor, rule);
  await authorize(db, actor, canReadItem(input.upstreamId));
  return runCommand(
    db,
    { name: 'dependency.create', actor, input, key },
    async (c) => {
      // 与状态转换共用工作项行锁；按 ID 排序，不在持有依赖行锁后再锁工作项。
      await c.tx
        .select({ id: workItems.id })
        .from(workItems)
        .where(inArray(workItems.id, [input.upstreamId, input.downstreamId]))
        .orderBy(asc(workItems.id))
        .for('update');
      const actingAs = await authorize(c.tx, actor, rule);
      await authorize(c.tx, actor, canReadItem(input.upstreamId));
      const upstream = await findItem(c.tx, input.upstreamId);
      const downstream = await findItem(c.tx, input.downstreamId);
      if (
        input.expectedVersion !== undefined &&
        downstream.version !== input.expectedVersion
      )
        stale();
      const kind = input.kind ?? 'completion';
      if (kind === 'acceptance' && upstream.type !== 'deliverable')
        validation('验收型依赖的上游必须是交付物');
      let conditionText: string | null = null;
      let confirmerId: string | null = null;
      if (kind === 'condition') {
        conditionText =
          input.conditionText?.trim() || validation('请填写依赖条件');
        confirmerId = input.confirmerId ?? downstream.ownerId;
        if (!(await readableRecipient(c.tx, confirmerId, downstream.id)))
          validation('确认人必须在职且能查看下游工作项');
      }
      if (upstream.id === downstream.id) invalid('工作项不能依赖自身');
      // 先取得全局事务锁，再检查所有有效边，最后插入；整个过程不释放锁。
      await c.tx.execute(
        sql`select pg_advisory_xact_lock(hashtext('dependencies'))`,
      );
      if (await wouldFormCycle(c.tx, upstream.id, downstream.id))
        invalid('依赖关系不能成环');
      const [existing] = await c.tx
        .select({ id: dependencies.id })
        .from(dependencies)
        .where(
          and(
            eq(dependencies.upstreamId, upstream.id),
            eq(dependencies.downstreamId, downstream.id),
            ne(dependencies.state, 'cancelled'),
          ),
        );
      if (existing) invalid('依赖关系已存在');
      const [after] = await c.tx
        .insert(dependencies)
        .values({
          upstreamId: upstream.id,
          downstreamId: downstream.id,
          createdBy: actor.userId,
          kind,
          conditionText,
          confirmerId,
          ...(await currentBasis(c.tx, upstream, kind)),
        })
        .returning();
      if (!after) invalid('创建依赖失败');
      if (confirmerId && confirmerId !== actor.userId)
        await notifyConfirmer(c, after);
      await c.audit({
        action: 'dependency.create',
        objectType: 'dependency',
        objectId: after.id,
        actingAs,
        before: {},
        after,
      });
      return after;
    },
  );
}

export async function cancel(
  db: Db,
  actor: Actor,
  input: { id: string; reason: string; expectedVersion: number },
  key?: string,
) {
  const rule: Rule = async (q, reader) => {
    const [row] = await q
      .select()
      .from(dependencies)
      .where(eq(dependencies.id, input.id));
    return row ? canCancelForItem(row.downstreamId)(q, reader) : null;
  };
  await authorize(db, actor, rule);
  return runCommand(
    db,
    { name: 'dependency.cancel', actor, input, key },
    async (c) => {
      const [before] = await c.tx
        .select()
        .from(dependencies)
        .where(eq(dependencies.id, input.id))
        .for('update');
      if (!before) inaccessible();
      const actingAs = await authorize(c.tx, actor, rule);
      if (before.version !== input.expectedVersion) stale();
      if (!input.reason.trim())
        throw new AppError('VALIDATION', '取消依赖必须填写原因');
      if (before.state === 'cancelled') invalid('依赖已经取消');
      const after = await save(c, before, {
        state: 'cancelled',
        cancelReason: input.reason.trim(),
        reviewPending: false,
      });
      await c.audit({
        action: 'dependency.cancel',
        objectType: 'dependency',
        objectId: before.id,
        actingAs,
        before,
        after,
        reason: input.reason,
      });
      await notifyOwner(
        c,
        after,
        'dependency_cancelled',
        '一条前置依赖已取消，请查看依赖列表',
      );
      return { id: after.id, version: after.version };
    },
  );
}

async function save(
  c: CommandContext,
  before: Dependency,
  patch: Partial<typeof dependencies.$inferInsert>,
) {
  const [after] = await c.tx
    .update(dependencies)
    .set({ ...patch, version: before.version + 1, updatedAt: new Date() })
    .where(
      and(
        eq(dependencies.id, before.id),
        eq(dependencies.version, before.version),
      ),
    )
    .returning();
  return after ?? stale();
}

function confirmerRule(row: Dependency): Rule {
  return async (q, actor) =>
    row.confirmerId === actor.userId &&
    (await canReadItem(row.downstreamId)(q, actor))
      ? 'confirmer'
      : null;
}

type Decision = { id: string; expectedVersion: number; basis: string };

async function decide(
  db: Db,
  actor: Actor,
  input: Decision | (Decision & { keep: boolean }),
  key?: string,
) {
  const review = 'keep' in input;
  const action = review
    ? 'dependency.resolveReview'
    : 'dependency.confirmCondition';
  const [relation] = await db
    .select()
    .from(dependencies)
    .where(eq(dependencies.id, input.id));
  if (!relation) inaccessible();
  const rule = review
    ? canConfirmRecheck(relation.downstreamId)
    : confirmerRule(relation);
  await authorize(db, actor, rule);
  return runCommand(db, { name: action, actor, input, key }, async (c) => {
    // 同创建和上游事件保持工作项在前、依赖在后的锁序；重判和负责人检查读取同一现场。
    await c.tx
      .select({ id: workItems.id })
      .from(workItems)
      .where(
        inArray(workItems.id, [relation.upstreamId, relation.downstreamId]),
      )
      .orderBy(asc(workItems.id))
      .for('share');
    const [before] = await c.tx
      .select()
      .from(dependencies)
      .where(eq(dependencies.id, input.id))
      .for('update');
    if (!before) inaccessible();
    const actingAs = await authorize(c.tx, actor, rule);
    if (before.version !== input.expectedVersion) stale();
    const basis = input.basis.trim() || validation('请填写依据');
    let patch: Partial<Dependency>;
    if (review) {
      if (!before.reviewPending) invalid('只有待复核的依赖可以复核');
      patch = { reviewPending: false };
      if (!input.keep)
        Object.assign(
          patch,
          await currentBasis(
            c.tx,
            await findItem(c.tx, before.upstreamId),
            before.kind,
          ),
        );
    } else {
      if (before.kind !== 'condition' || before.state !== 'unmet')
        invalid('只能确认未满足的条件型依赖');
      patch = { state: 'met', metBasis: basis };
    }
    const after = await save(c, before, patch);
    await c.audit({
      action,
      objectType: 'dependency',
      objectId: before.id,
      actingAs,
      before,
      after: review ? { ...after, keep: input.keep } : after,
      reason: basis,
    });
    if (review && !input.keep && after.kind === 'condition')
      await notifyConfirmer(c, after);
    return { id: after.id, version: after.version };
  });
}

export function confirmCondition(
  db: Db,
  actor: Actor,
  input: Decision,
  key?: string,
) {
  return decide(db, actor, input, key);
}
export function resolveReview(
  db: Db,
  actor: Actor,
  input: Decision & { keep: boolean },
  key?: string,
) {
  return decide(db, actor, input, key);
}

async function notifyConfirmer(c: CommandContext, row: Dependency) {
  if (row.confirmerId)
    await notifyRecipient(
      c,
      row,
      row.confirmerId,
      'dependency_confirm',
      '请确认一条前置依赖的条件',
      row.version,
    );
}
async function notifyOwner(
  c: CommandContext,
  row: Dependency,
  kind: string,
  title: string,
  eventVersion = row.version,
) {
  const downstream = await findItem(c.tx, row.downstreamId);
  await notifyRecipient(c, row, downstream.ownerId, kind, title, eventVersion);
}
async function notifyRecipient(
  c: CommandContext,
  row: Dependency,
  recipientId: string,
  kind: string,
  title: string,
  eventVersion: number,
) {
  if (!(await readableRecipient(c.tx, recipientId, row.downstreamId))) return;
  await c.notify([
    {
      recipientId,
      kind,
      title,
      objectType: 'work_item',
      objectId: row.downstreamId,
      dedupeKey: `${kind}:${row.id}:${eventVersion}`,
    },
  ]);
}
async function updateUpstream(
  c: CommandContext,
  workItemId: string,
  mode: 'done' | 'reopened' | 'cancelled',
) {
  const rows = await c.tx
    .select()
    .from(dependencies)
    .where(
      and(
        eq(dependencies.upstreamId, workItemId),
        mode === 'done' ? eq(dependencies.kind, 'completion') : undefined,
        ne(dependencies.state, 'cancelled'),
      ),
    )
    .orderBy(asc(dependencies.id))
    .for('update');
  const actingAs = await authorize(c.tx, c.actor, canEditItem(workItemId));
  for (const before of rows) {
    if (mode === 'done' && before.state !== 'unmet') continue;
    if (mode === 'reopened' && before.state !== 'met') continue;
    const patch =
      mode === 'done'
        ? { state: 'met' as const, metBasis: '上游工作项已完成' }
        : before.state === 'met'
          ? { reviewPending: true }
          : {};
    const after = await save(c, before, patch);
    await c.audit({
      action:
        mode === 'done'
          ? 'dependency.met'
          : mode === 'reopened'
            ? 'dependency.requireReview'
            : 'dependency.upstreamCancelled',
      objectType: 'dependency',
      objectId: before.id,
      actingAs,
      before,
      after,
    });
    if (mode === 'reopened')
      await notifyOwner(
        c,
        after,
        'dependency_review',
        '前置工作项已重新打开，请复核依赖',
      );
    if (mode === 'cancelled' && before.state === 'unmet') {
      const upstream = await findItem(c.tx, workItemId);
      const downstream = await findItem(c.tx, before.downstreamId);
      if (upstream.scopeId !== downstream.scopeId)
        await notifyOwner(
          c,
          after,
          'dependency_upstream_cancelled',
          '前置工作项已取消，请查看依赖列表',
        );
    }
  }
}
export async function onUpstreamDone(
  c: CommandContext,
  workItemId: string,
): Promise<void> {
  await updateUpstream(c, workItemId, 'done');
}
export async function onUpstreamReopened(
  c: CommandContext,
  workItemId: string,
): Promise<void> {
  await updateUpstream(c, workItemId, 'reopened');
}
export async function onUpstreamCancelled(
  c: CommandContext,
  workItemId: string,
): Promise<void> {
  await updateUpstream(c, workItemId, 'cancelled');
}

export async function onUpstreamDelayed(
  c: CommandContext,
  workItemId: string,
): Promise<void> {
  const upstream = await findItem(c.tx, workItemId);
  const rows = await c.tx
    .select()
    .from(dependencies)
    .where(
      and(
        eq(dependencies.upstreamId, workItemId),
        eq(dependencies.state, 'unmet'),
      ),
    )
    .orderBy(asc(dependencies.id))
    .for('update');
  for (const row of rows) {
    const downstream = await findItem(c.tx, row.downstreamId);
    if (upstream.scopeId !== downstream.scopeId)
      await notifyOwner(
        c,
        row,
        'dependency_upstream_delayed',
        '前置工作项截止日期已延后，请查看依赖列表',
        upstream.version,
      );
  }
}

async function updateAcceptanceDependencies(
  c: CommandContext,
  deliverableId: string,
  actingAs: ActingAs,
  change: { pass: string } | { review: string | null },
) {
  const passedRevisionId = 'pass' in change ? change.pass : null;
  const rows = await c.tx
    .select()
    .from(dependencies)
    .where(
      and(
        eq(dependencies.upstreamId, deliverableId),
        eq(dependencies.kind, 'acceptance'),
        eq(dependencies.state, passedRevisionId ? 'unmet' : 'met'),
        'review' in change && change.review
          ? eq(dependencies.metRevisionId, change.review)
          : undefined,
      ),
    )
    .orderBy(asc(dependencies.id))
    .for('update');
  for (const before of rows) {
    const after = await save(
      c,
      before,
      passedRevisionId
        ? { state: 'met', metRevisionId: passedRevisionId }
        : { reviewPending: true },
    );
    await c.audit({
      action: passedRevisionId ? 'dependency.met' : 'dependency.requireReview',
      objectType: 'dependency',
      objectId: before.id,
      actingAs,
      before,
      after,
    });
    if (!passedRevisionId)
      await notifyOwner(
        c,
        after,
        'dependency_review',
        '前置依赖的验收依据有变化，请复核',
      );
  }
}

export async function onRevisionSubmitted(
  c: CommandContext,
  deliverableId: string,
): Promise<void> {
  await updateAcceptanceDependencies(
    c,
    deliverableId,
    await authorize(c.tx, c.actor, canEditItem(deliverableId)),
    { review: null },
  );
}

export async function onAcceptanceRecorded(
  c: CommandContext,
  revisionId: string,
): Promise<void> {
  const [record] = await c.tx
    .select({
      deliverableId: revisions.deliverableId,
      conclusion: acceptanceRecords.conclusion,
    })
    .from(acceptanceRecords)
    .innerJoin(revisions, eq(revisions.id, acceptanceRecords.revisionId))
    .where(eq(revisions.id, revisionId))
    .orderBy(desc(acceptanceRecords.createdAt), desc(acceptanceRecords.id))
    .limit(1);
  if (!record) inaccessible();
  const { deliverableId, conclusion } = record;
  const actingAs = await authorize(
    c.tx,
    c.actor,
    canAcceptDeliverable(deliverableId),
  );
  if (conclusion === 'pass') {
    if (
      (await deliverableState(c.tx, deliverableId)).latestRevisionId ===
      revisionId
    )
      await updateAcceptanceDependencies(c, deliverableId, actingAs, {
        pass: revisionId,
      });
  } else {
    await updateAcceptanceDependencies(c, deliverableId, actingAs, {
      review: revisionId,
    });
  }
}

export async function listFor(
  q: Queryable,
  actor: Actor,
  input: { workItemId: string },
) {
  await authorize(q, actor, canReadItem(input.workItemId));
  await findItem(q, input.workItemId);
  const rows = await q
    .select()
    .from(dependencies)
    .where(
      or(
        eq(dependencies.upstreamId, input.workItemId),
        eq(dependencies.downstreamId, input.workItemId),
      ),
    )
    .orderBy(asc(dependencies.id));
  const project = async (row: Dependency, id: string) => {
    const [ref] = await q
      .select(refFields)
      .from(workItems)
      .innerJoin(users, eq(users.id, workItems.ownerId))
      .where(eq(workItems.id, id));
    if (!ref) inaccessible();
    const canOpen = await can(q, actor, canReadItem(ref.id));
    const canReadDownstream = canOpen || id === row.upstreamId;
    const [metRevision] =
      canOpen && row.metRevisionId
        ? await q
            .select({ id: revisions.id, label: revisions.label })
            .from(revisions)
            .where(eq(revisions.id, row.metRevisionId))
        : [];
    const [confirmer] =
      canReadDownstream && row.confirmerId
        ? await q
            .select({ id: users.id, name: users.displayName })
            .from(users)
            .where(eq(users.id, row.confirmerId))
        : [];
    const upstream =
      row.state === 'unmet' ? await findItem(q, row.upstreamId) : null;
    const blocked = Boolean(
      upstream &&
        ((upstream.plannedDue && upstream.plannedDue < todayInShanghai()) ||
          (await hasOpenBlocker(q, upstream.id))),
    );
    return {
      id: row.id,
      version: row.version,
      state: row.state,
      kind: row.kind,
      conditionText: canReadDownstream ? row.conditionText : null,
      confirmer: confirmer ?? null,
      metRevision: metRevision ?? null,
      reviewPending: row.reviewPending,
      cancelReason: canReadDownstream ? row.cancelReason : null,
      blocked,
      canConfirm:
        row.kind === 'condition' &&
        row.state === 'unmet' &&
        (await can(q, actor, confirmerRule(row))),
      canResolveReview:
        row.reviewPending &&
        (await can(q, actor, canConfirmRecheck(row.downstreamId))),
      canCancel:
        row.state !== 'cancelled' &&
        (await can(q, actor, canCancelForItem(row.downstreamId))),
      item: { ...ref, canOpen },
    };
  };
  return {
    canCreate: await can(q, actor, canEditItem(input.workItemId)),
    upstreams: await Promise.all(
      rows
        .filter((row) => row.downstreamId === input.workItemId)
        .map((row) => project(row, row.upstreamId)),
    ),
    downstreams: await Promise.all(
      rows
        .filter((row) => row.upstreamId === input.workItemId)
        .map((row) => project(row, row.downstreamId)),
    ),
  };
}
