import { randomUUID } from 'node:crypto';
import { and, asc, eq, isNull, max } from 'drizzle-orm';
import { type ActingAs, type Actor, authorize } from '../../core/authz.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { auditEvents } from '../../core/schema.js';
import {
  assertNotBaselineControlled,
  conditionInBaseline,
} from '../baselines/guards.js';
import { assertScopeUnfinished } from '../scopes/rules.js';
import { scopes } from '../scopes/schema.js';
import { workItems } from '../workitems/schema.js';
import {
  type ConditionTarget,
  canEditConditions,
  canReadConditions,
} from './rules.js';
import {
  acceptanceConditions as conditions,
  acceptanceConditionVersions as versions,
} from './schema.js';

type Condition = typeof conditions.$inferSelect;
type CreateInput = Pick<Condition, 'scopeId' | 'workItemId' | 'kind'> & {
  text: string;
};
type ChangeInput = { id: string; expectedVersion: number } & (
  | { text: string }
  | { reason: string }
);
export type ActiveCondition = {
  id: string;
  versionId: string;
  versionNo: number;
  text: string;
  order: number;
};

function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}

function targetOf(
  row: Pick<Condition, 'scopeId' | 'workItemId'>,
): ConditionTarget {
  return row.workItemId === null
    ? { releaseId: row.scopeId }
    : { workItemId: row.workItemId };
}

function targetWhere(target: ConditionTarget) {
  return 'workItemId' in target
    ? eq(conditions.workItemId, target.workItemId)
    : and(
        eq(conditions.scopeId, target.releaseId),
        isNull(conditions.workItemId),
      );
}

async function resolveTarget(
  q: Queryable,
  target: ConditionTarget,
  lock = false,
) {
  if ('workItemId' in target) {
    const query = q
      .select({ scopeId: workItems.scopeId, type: workItems.type })
      .from(workItems)
      .where(eq(workItems.id, target.workItemId));
    const [item] = await (lock ? query.for('update') : query);
    if (!item) inaccessible();
    return {
      scopeId: item.scopeId,
      kind:
        item.type === 'milestone'
          ? 'milestone_required'
          : item.type === 'deliverable'
            ? 'deliverable'
            : null,
    };
  }
  const query = q
    .select({ id: scopes.id, kind: scopes.kind })
    .from(scopes)
    .where(eq(scopes.id, target.releaseId));
  const [scope] = await (lock ? query.for('update') : query);
  if (!scope) inaccessible();
  if (scope.kind !== 'release')
    throw new AppError('VALIDATION', '发布条件只能挂在版本上');
  return { scopeId: scope.id, kind: scope.kind };
}

export async function assertConditionsEditable(
  q: Queryable,
  target: ConditionTarget,
): Promise<void> {
  if ('workItemId' in target) {
    const [item] = await q
      .select({ state: workItems.closureState, scopeStatus: scopes.status })
      .from(workItems)
      .innerJoin(scopes, eq(scopes.id, workItems.scopeId))
      .where(eq(workItems.id, target.workItemId));
    if (!item) inaccessible();
    assertScopeUnfinished(item.scopeStatus);
    if (item.state === 'pending' || item.state === 'closed')
      throw new AppError(
        'INVALID_STATE',
        '关闭申请中或已关闭的里程碑不能更改必要条件',
      );
  }
  if ('releaseId' in target) {
    const [release] = await q
      .select({ status: scopes.status })
      .from(scopes)
      .where(and(eq(scopes.id, target.releaseId), eq(scopes.kind, 'release')));
    if (!release) inaccessible();
    assertScopeUnfinished(release.status);
    if (release.status === 'published')
      throw new AppError('INVALID_STATE', '已发布的版本不能更改发布条件');
  }
}

export async function currentConditions(
  q: Queryable,
  target: ConditionTarget,
  activeOnly: boolean,
) {
  return q
    .select({
      id: conditions.id,
      versionId: versions.id,
      versionNo: versions.versionNo,
      text: versions.text,
      order: conditions.order,
      version: conditions.version,
      active: conditions.active,
      deactivateReason: conditions.deactivateReason,
    })
    .from(conditions)
    .innerJoin(versions, eq(conditions.currentVersionId, versions.id))
    .where(
      and(
        targetWhere(target),
        activeOnly ? eq(conditions.active, true) : undefined,
      ),
    )
    .orderBy(asc(conditions.order), asc(conditions.id));
}

export async function activeConditions(
  q: Queryable,
  target: ConditionTarget,
): Promise<ActiveCondition[]> {
  return (await currentConditions(q, target, true)).map(
    ({ id, versionId, versionNo, text, order }) => ({
      id,
      versionId,
      versionNo,
      text,
      order,
    }),
  );
}

export async function list(
  q: Queryable,
  actor: Actor,
  target: ConditionTarget,
) {
  await authorize(q, actor, canReadConditions(target));
  const { kind } = await resolveTarget(q, target);
  let canEdit = false;
  if (kind) {
    try {
      await authorize(q, actor, canEditConditions(target));
      await assertConditionsEditable(q, target);
      canEdit = true;
    } catch (error) {
      if (
        !(error instanceof AppError) ||
        !['INACCESSIBLE', 'INVALID_STATE'].includes(error.code)
      )
        throw error;
    }
  }
  const inBaseline = Boolean(kind) && (await conditionInBaseline(q, target));
  return {
    items: await currentConditions(q, target, false),
    canEdit: canEdit && !inBaseline,
    inBaseline,
  };
}

async function findCondition(q: Queryable, id: string) {
  const [row] = await q.select().from(conditions).where(eq(conditions.id, id));
  return row ?? inaccessible();
}

export async function history(q: Queryable, actor: Actor, id: string) {
  const row = await findCondition(q, id);
  await authorize(q, actor, canReadConditions(targetOf(row)));
  const entries = await q
    .select()
    .from(versions)
    .where(eq(versions.conditionId, id))
    .orderBy(asc(versions.versionNo));
  const deactivations = await q
    .select({
      actorId: auditEvents.actorId,
      reason: auditEvents.reason,
      createdAt: auditEvents.createdAt,
    })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.objectId, id),
        eq(auditEvents.objectType, 'acceptance_condition'),
        eq(auditEvents.action, 'condition.deactivate'),
      ),
    )
    .orderBy(asc(auditEvents.createdAt));
  return { versions: entries, deactivations };
}

async function conditionCommand<T>(
  db: Db,
  actor: Actor,
  name: 'condition.create' | 'condition.revise' | 'condition.deactivate',
  input: unknown,
  key: string | undefined,
  target: ConditionTarget,
  fn: (
    c: CommandContext,
    actingAs: ActingAs,
    resolved: Awaited<ReturnType<typeof resolveTarget>>,
  ) => Promise<T>,
) {
  const rule = canEditConditions(target);
  return runCommand(
    db,
    {
      name,
      input,
      key,
      actor,
      authorizeReplay: async (tx) => {
        await authorize(tx, actor, rule);
      },
    },
    async (c) => {
      await authorize(c.tx, actor, rule);
      let lockedScopeId: string | undefined;
      if ('workItemId' in target) {
        // 先共享锁定范围，与取消、结项和移动串行，再锁定条件所属工作项。
        const [scope] = await c.tx
          .select({ id: scopes.id })
          .from(workItems)
          .innerJoin(scopes, eq(scopes.id, workItems.scopeId))
          .where(eq(workItems.id, target.workItemId))
          .for('key share', { of: scopes });
        if (!scope) inaccessible();
        lockedScopeId = scope.id;
      }
      const resolved = await resolveTarget(c.tx, target, true);
      const actingAs = await authorize(c.tx, actor, rule);
      if (lockedScopeId !== undefined && resolved.scopeId !== lockedScopeId)
        throw new AppError('VALIDATION', '工作项所属范围已变更，请刷新后重试');
      await assertNotBaselineControlled(c.tx, { kind: 'condition', target });
      await assertConditionsEditable(c.tx, target);
      return fn(c, actingAs, resolved);
    },
  );
}

export async function create(
  db: Db,
  actor: Actor,
  input: CreateInput,
  key?: string,
) {
  const target = targetOf(input);
  return conditionCommand(
    db,
    actor,
    'condition.create',
    input,
    key,
    target,
    async (c, actingAs, resolved) => {
      if (resolved.scopeId !== input.scopeId || resolved.kind !== input.kind)
        throw new AppError(
          'VALIDATION',
          '验收条件与所属范围或工作项类型不匹配',
        );
      return createConditionRow(c, actingAs, input);
    },
  );
}

export async function change(
  db: Db,
  actor: Actor,
  input: ChangeInput,
  key?: string,
) {
  const target = targetOf(await findCondition(db, input.id));
  const action = 'text' in input ? 'condition.revise' : 'condition.deactivate';
  return conditionCommand(
    db,
    actor,
    action,
    input,
    key,
    target,
    async (c, actingAs) => {
      return changeConditionRow(c, actingAs, input);
    },
  );
}

// 调用方已经按范围、工作项的顺序锁定目标并检查可编辑性。
export async function createConditionRow(
  c: CommandContext,
  actingAs: ActingAs,
  input: CreateInput,
  reason?: string,
) {
  const target = targetOf(input);
  const [last] = await c.tx
    .select({ order: max(conditions.order) })
    .from(conditions)
    .where(targetWhere(target));
  const [row] = await c.tx
    .insert(conditions)
    .values({
      scopeId: input.scopeId,
      workItemId: input.workItemId,
      kind: input.kind,
      order: (last?.order ?? 0) + 1,
      currentVersionId: randomUUID(),
    })
    .returning();
  if (!row) throw new AppError('INVALID_STATE', '创建条件失败');
  await c.tx.insert(versions).values({
    id: row.currentVersionId,
    conditionId: row.id,
    versionNo: 1,
    text: input.text,
    createdBy: c.actor.userId,
  });
  await c.audit({
    action: 'condition.create',
    objectType: 'acceptance_condition',
    objectId: row.id,
    actingAs,
    reason,
    before: {},
    after: { ...row, versionNo: 1, text: input.text },
  });
  return row;
}
export async function changeConditionRow(
  c: CommandContext,
  actingAs: ActingAs,
  input: ChangeInput,
  revisionReason?: string,
) {
  const action = 'text' in input ? 'condition.revise' : 'condition.deactivate';
  const before = await findCondition(c.tx, input.id);
  if (before.version !== input.expectedVersion)
    throw new AppError('STALE_VERSION', '内容已被修改，请刷新后重试');
  if (!before.active) throw new AppError('INVALID_STATE', '条件已停用');
  const [previous] = await c.tx
    .select({ text: versions.text, versionNo: versions.versionNo })
    .from(versions)
    .where(eq(versions.id, before.currentVersionId));
  if (!previous) throw new AppError('INVALID_STATE', '缺少当前条件版本');
  let current = previous;
  let currentVersionId = before.currentVersionId;
  if ('text' in input) {
    currentVersionId = randomUUID();
    current = { text: input.text, versionNo: previous.versionNo + 1 };
    await c.tx.insert(versions).values({
      id: currentVersionId,
      conditionId: before.id,
      createdBy: c.actor.userId,
      ...current,
    });
  }
  const deactivating = 'reason' in input;
  const reason = deactivating ? input.reason : revisionReason;
  const [after] = await c.tx
    .update(conditions)
    .set({
      currentVersionId,
      active: !deactivating,
      deactivateReason: deactivating ? input.reason : undefined,
      version: before.version + 1,
      updatedAt: new Date(),
    })
    .where(eq(conditions.id, before.id))
    .returning();
  if (!after) inaccessible();
  await c.audit({
    action,
    objectType: 'acceptance_condition',
    objectId: before.id,
    actingAs,
    before: { ...before, ...previous },
    after: { ...after, ...current },
    reason,
  });
  return after;
}
