import {
  and,
  asc,
  eq,
  gt,
  inArray,
  ne,
  type SQL,
  type SQLWrapper,
  sql,
} from 'drizzle-orm';
import {
  type ActingAs,
  type Actor,
  authorize,
  type Rule,
} from '../../core/authz.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { auditEvents } from '../../core/schema.js';
import {
  assertNotBaselineControlled,
  currentItemIds,
} from '../baselines/guards.js';
import { acceptanceConditions } from '../conditions/schema.js';
import { revisions } from '../deliverables/schema.js';
import { dependencies } from '../dependencies/schema.js';
import {
  onUpstreamCancelled,
  onUpstreamDelayed,
  onUpstreamDone,
  onUpstreamReopened,
} from '../dependencies/service.js';
import { closeRequests } from '../milestones/schema.js';
import { withdrawOnCancellation } from '../milestones/service.js';
import { domains } from '../org/schema.js';
import { assertActiveUser } from '../org/service.js';
import { lockScopes } from '../scopes/locks.js';
import {
  assertScopeUnfinished,
  canManageScope,
  canReadScope,
  itemParticipantWhere,
} from '../scopes/rules.js';
import {
  projectItemRefs,
  projectReleaseLinks,
  scopes,
} from '../scopes/schema.js';
import { normalizeTitle } from './fields.js';
import { canConfirmRecheck, canEditItem, canReadItem } from './rules.js';
import { resourceNeeds, workItemCollaborators, workItems } from './schema.js';

type WorkItem = typeof workItems.$inferSelect;
type NeedsInput = { kind: string; description?: string | null }[];
export type ItemFields = {
  type: WorkItem['type'];
  title: string;
  description?: string;
  ownerId: string;
  domainId?: string | null;
  parentId?: string | null;
  priority?: number;
  plannedStart?: string | null;
  plannedDue?: string | null;
  estimateHours?: number | null;
  acceptanceOwnerId?: string | null;
  isExternalCommitment?: boolean;
  collaboratorIds?: string[];
  resourceNeeds?: NeedsInput;
};
export type VersionInput = { id: string; expectedVersion: number };
type PageInput = { limit?: number; cursor?: string };

function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}

function stale(): never {
  throw new AppError('STALE_VERSION', '内容已被修改，请刷新后重试');
}

function validate(condition: boolean, message: string): asserts condition {
  if (!condition) throw new AppError('VALIDATION', message);
}

async function findItem(q: Queryable, id: string, lock = false) {
  const query = q.select().from(workItems).where(eq(workItems.id, id));
  const [item] = await (lock ? query.for('update') : query);
  if (!item) inaccessible();
  return item;
}

async function findScope(q: Queryable, id: string) {
  const [scope] = await q.select().from(scopes).where(eq(scopes.id, id));
  if (!scope) inaccessible();
  return scope;
}

async function itemCommand<T>(
  db: Db,
  actor: Actor,
  name: string,
  input: unknown,
  key: string | undefined,
  rule: Rule,
  fn: (c: CommandContext, actingAs: ActingAs) => Promise<T>,
) {
  // 回执重放也检查当前权限；事务内部在取得业务锁后再次授权。
  await authorize(db, actor, rule);
  try {
    return await runCommand(db, { name, actor, input, key }, async (c) =>
      fn(c, await authorize(c.tx, actor, rule)),
    );
  } catch (error) {
    if (
      error instanceof Error &&
      typeof error.cause === 'object' &&
      error.cause !== null &&
      'code' in error.cause &&
      error.cause.code === '23505'
    ) {
      throw new AppError('VALIDATION', '关联已存在');
    }
    throw error;
  }
}

async function details(q: Queryable, item: WorkItem) {
  const collaborators = await q
    .select()
    .from(workItemCollaborators)
    .where(eq(workItemCollaborators.workItemId, item.id))
    .orderBy(asc(workItemCollaborators.id));
  const needs = await q
    .select()
    .from(resourceNeeds)
    .where(eq(resourceNeeds.workItemId, item.id))
    .orderBy(asc(resourceNeeds.id));
  return { ...item, collaborators, resourceNeeds: needs };
}

async function checkFields(
  q: Queryable,
  item: ItemFields,
  previous?: Pick<ItemFields, 'ownerId' | 'acceptanceOwnerId'>,
) {
  // 历史负责人离职不阻止其他字段编辑；仅新任命需要在职校验。
  if (item.ownerId !== previous?.ownerId)
    await assertActiveUser(q, item.ownerId);
  validate(
    (item.type === 'milestone') === Boolean(item.acceptanceOwnerId),
    '里程碑必须指定验收负责人，其他工作项不能指定',
  );
  if (
    item.acceptanceOwnerId &&
    item.acceptanceOwnerId !== previous?.acceptanceOwnerId
  )
    await assertActiveUser(q, item.acceptanceOwnerId);
  for (const userId of item.collaboratorIds ?? [])
    await assertActiveUser(q, userId);
  validate(
    new Set(item.collaboratorIds).size === (item.collaboratorIds?.length ?? 0),
    '协作者不能重复',
  );
  validate(
    !item.plannedStart ||
      !item.plannedDue ||
      item.plannedStart <= item.plannedDue,
    '计划截止日期不能早于开始日期',
  );
  validate(
    !item.isExternalCommitment ||
      ['milestone', 'deliverable'].includes(item.type),
    '只有里程碑或交付物可以标记对外承诺',
  );
  if (item.domainId) {
    const [domain] = await q
      .select({ id: domains.id })
      .from(domains)
      .where(eq(domains.id, item.domainId));
    if (!domain) inaccessible();
  }
}

async function checkParent(
  q: Queryable,
  actor: Actor,
  scopeId: string,
  parentId: string | null | undefined,
  id?: string,
) {
  if (!parentId) return;
  await authorize(q, actor, canEditItem(parentId));
  const parent = await findItem(q, parentId);
  validate(parent.scopeId === scopeId, '父子工作项必须属于同一项目或版本');
  if (id) {
    const cycle = await q.execute(sql`
      with recursive descendants as (
        select id from work_items where id = ${id}
        union
        select w.id from work_items w join descendants d on w.parent_id = d.id
      ) select id from descendants where id = ${parentId}`);
    validate(cycle.rows.length === 0, '父子关系不能成环');
  }
}

async function writeRelations(
  c: CommandContext,
  actingAs: ActingAs,
  id: string,
  input: Partial<ItemFields>,
) {
  // 只修改当前工作项明确提交的集合；由工作项行锁和 expectedVersion 保护。
  if (input.collaboratorIds !== undefined) {
    const before = await c.tx
      .select()
      .from(workItemCollaborators)
      .where(eq(workItemCollaborators.workItemId, id));
    const wanted = new Set(input.collaboratorIds);
    for (const relation of before) {
      if (!wanted.has(relation.userId)) {
        await c.tx
          .delete(workItemCollaborators)
          .where(eq(workItemCollaborators.id, relation.id));
        await c.audit({
          action: 'workItem.removeCollaborator',
          objectType: 'work_item_collaborator',
          objectId: relation.id,
          actingAs,
          before: relation,
          after: {},
        });
      }
    }
    for (const userId of wanted) {
      if (!before.some((r) => r.userId === userId)) {
        const [relation] = await c.tx
          .insert(workItemCollaborators)
          .values({ workItemId: id, userId })
          .returning();
        if (!relation) throw new AppError('INVALID_STATE', '添加协作者失败');
        await c.audit({
          action: 'workItem.addCollaborator',
          objectType: 'work_item_collaborator',
          objectId: relation.id,
          actingAs,
          before: {},
          after: relation,
        });
      }
    }
  }
  if (input.resourceNeeds !== undefined) {
    const before = await c.tx
      .select()
      .from(resourceNeeds)
      .where(eq(resourceNeeds.workItemId, id));
    // 保留未变化需求的关系 ID，历史记录仍指向原来的行。
    const remaining = [...input.resourceNeeds];
    for (const relation of before) {
      const index = remaining.findIndex(
        (r) =>
          r.kind === relation.kind &&
          (r.description ?? null) === relation.description,
      );
      if (index >= 0) remaining.splice(index, 1);
      else {
        await c.tx
          .delete(resourceNeeds)
          .where(eq(resourceNeeds.id, relation.id));
        await c.audit({
          action: 'workItem.removeResourceNeed',
          objectType: 'resource_need',
          objectId: relation.id,
          actingAs,
          before: relation,
          after: {},
        });
      }
    }
    for (const value of remaining) {
      const [relation] = await c.tx
        .insert(resourceNeeds)
        .values({ ...value, workItemId: id })
        .returning();
      if (!relation) throw new AppError('INVALID_STATE', '添加资源需求失败');
      await c.audit({
        action: 'workItem.addResourceNeed',
        objectType: 'resource_need',
        objectId: relation.id,
        actingAs,
        before: {},
        after: relation,
      });
    }
  }
}

async function saveItem(
  c: CommandContext,
  before: WorkItem,
  patch: Partial<typeof workItems.$inferInsert>,
) {
  const [after] = await c.tx
    .update(workItems)
    .set({
      ...patch,
      version: sql`${workItems.version} + 1`,
      updatedAt: new Date(),
    })
    .where(
      and(eq(workItems.id, before.id), eq(workItems.version, before.version)),
    )
    .returning();
  if (!after) stale();
  return after;
}

async function notifyAcceptanceOwner(c: CommandContext, after: WorkItem) {
  if (!after.acceptanceOwnerId) return;
  await c.notify([
    {
      recipientId: after.acceptanceOwnerId,
      kind: 'acceptance_owner_changed',
      title: '你已被指定为验收负责人，请处理在办事项',
      objectType: 'work_item',
      objectId: after.id,
      dedupeKey: `acceptance_owner_changed:${after.id}:${after.version}`,
    },
  ]);
}

export async function changeAcceptanceOwner(
  db: Db,
  actor: Actor,
  input: VersionInput & { newOwnerId: string; reason: string },
  key?: string,
) {
  const rule: Rule = async (q, reader) => {
    const item = await findItem(q, input.id);
    return canManageScope(item.scopeId)(q, reader);
  };
  return itemCommand(
    db,
    actor,
    'workItem.changeAcceptanceOwner',
    input,
    key,
    rule,
    async (c) => {
      const observed = await findItem(c.tx, input.id);
      await lockScopes(c.tx, [observed.scopeId]);
      const before = await findItem(c.tx, input.id, true);
      if (before.scopeId !== observed.scopeId) stale();
      const actingAs = await authorize(c.tx, actor, rule);
      if (before.version !== input.expectedVersion) stale();
      validate(before.type === 'milestone', '只有里程碑可以指定验收负责人');
      validate(Boolean(input.reason.trim()), '更换验收负责人必须填写原因');
      await assertActiveUser(c.tx, input.newOwnerId);
      validate(
        before.acceptanceOwnerId !== input.newOwnerId,
        '请选择不同的验收负责人',
      );
      // 不校验执行负责人是否在职：离职后仍须能单独补任验收负责人。
      const after = await saveItem(c, before, {
        acceptanceOwnerId: input.newOwnerId,
      });
      await c.audit({
        action: 'workItem.changeAcceptanceOwner',
        objectType: 'work_item',
        objectId: input.id,
        actingAs,
        before,
        after,
        reason: input.reason,
      });
      await notifyAcceptanceOwner(c, after);
      return { id: after.id, version: after.version };
    },
  );
}

async function requireAncestorRechecks(
  c: CommandContext,
  actingAs: ActingAs,
  parentIds: (string | null | undefined)[],
) {
  const parents = [
    ...new Set(parentIds.filter((id): id is string => id != null)),
  ];
  if (!parents.length) return;
  // 调用方已经持有所涉 scopes 锁。遍历完整父链（不在未完成节点处停止），
  // UNION 将两条链的共同祖先去重；先锁行，再判断当前完成状态。
  const ancestors = await c.tx.execute<{ id: string }>(sql`
    with recursive ancestors as (
      select id, parent_id from work_items where ${inArray(workItems.id, parents)}
      union
      select w.id, w.parent_id from work_items w join ancestors a on w.id = a.parent_id
    ) select id from ancestors`);
  const ids = ancestors.rows.map((row) => row.id);
  if (!ids.length) return;
  const rows = await c.tx
    .select()
    .from(workItems)
    .where(inArray(workItems.id, ids))
    .orderBy(asc(workItems.id))
    .for('update');
  for (const before of rows) {
    if (before.status !== 'done') continue;
    // 即使已有待复核标记，新的范围变化仍递增版本，阻止旧确认覆盖新变化。
    const after = await saveItem(c, before, { needsRecheck: true });
    await c.audit({
      action: 'workItem.requireRecheck',
      objectType: 'work_item',
      objectId: before.id,
      actingAs,
      before,
      after,
      reason: '子项范围发生变化，需确认完成状态',
    });
  }
}

// 进度统一使用未取消、且没有子节点的有效叶子；支持递归查询中的别名。
export function effectiveLeafWhere(
  itemId: SQLWrapper = workItems.id,
  status: SQLWrapper = workItems.status,
): SQL {
  return sql`${status} <> 'cancelled'
    and not exists (select 1 from work_items child where child.parent_id = ${itemId})`;
}

// 所有根的后代在同一条递归查询内汇总，不保存进度，也不把中间节点当作叶子。
async function progressRows(q: Queryable, roots: SQL) {
  const result = await q.execute<{
    root_id: string;
    progress: number | null;
  }>(sql`
    with recursive descendants(root_id, id, status) as (
      select id, id, status from work_items where ${roots}
      union all
      select d.root_id, w.id, w.status from descendants d join work_items w on w.parent_id = d.id
    )
    select root_id,
      (100.0 * count(*) filter (where status = 'done') / nullif(count(*), 0))::float8 as progress
    from descendants d
    where ${effectiveLeafWhere(sql`d.id`, sql`d.status`)}
    group by root_id`);
  return new Map(result.rows.map((row) => [row.root_id, row.progress]));
}

export async function progressOf(
  q: Queryable,
  itemId: string,
): Promise<number | null> {
  return (await progressRows(q, sql`id = ${itemId}`)).get(itemId) ?? null;
}

export async function getItem(
  q: Queryable,
  actor: Actor,
  input: { id: string },
) {
  await authorize(q, actor, canReadItem(input.id));
  const item = await findItem(q, input.id);
  return {
    ...(await details(q, item)),
    inBaseline: (await currentItemIds(q, [item.scopeId])).has(item.id),
    progress: await progressOf(q, input.id),
  };
}

export async function tree(
  q: Queryable,
  actor: Actor,
  input: { scopeId: string },
) {
  await authorize(q, actor, canReadScope(input.scopeId));
  await findScope(q, input.scopeId);
  const rows = await q
    .select()
    .from(workItems)
    .where(eq(workItems.scopeId, input.scopeId))
    .orderBy(asc(workItems.id));
  const progress = await progressRows(q, sql`scope_id = ${input.scopeId}`);
  const included = await currentItemIds(q, [input.scopeId]);
  return rows.map((item) => ({
    ...item,
    inBaseline: included.has(item.id),
    progress: progress.get(item.id) ?? null,
  }));
}

export async function history(
  q: Queryable,
  actor: Actor,
  input: PageInput & { id: string },
) {
  await authorize(q, actor, canReadItem(input.id));
  await findItem(q, input.id);
  const limit = input.limit ?? 50;
  const rows = await q
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.objectType, 'work_item'),
        eq(auditEvents.objectId, input.id),
        input.cursor ? gt(auditEvents.id, input.cursor) : undefined,
      ),
    )
    .orderBy(asc(auditEvents.id))
    .limit(limit + 1);
  const items = rows.slice(0, limit);
  return {
    items,
    nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null,
  };
}

export async function mine(
  q: Queryable,
  actor: Actor,
  input: PageInput & { needsRecheck?: boolean; status?: WorkItem['status'] },
) {
  const limit = input.limit ?? 50;
  const rows = await q
    .select()
    .from(workItems)
    .where(
      and(
        itemParticipantWhere(actor.userId),
        input.cursor ? gt(workItems.id, input.cursor) : undefined,
        input.needsRecheck === undefined
          ? undefined
          : eq(workItems.needsRecheck, input.needsRecheck),
        input.status ? eq(workItems.status, input.status) : undefined,
      ),
    )
    .orderBy(asc(workItems.id))
    .limit(limit + 1);
  const items = rows.slice(0, limit);
  return {
    items,
    nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null,
  };
}

export async function createItem(
  db: Db,
  actor: Actor,
  input: ItemFields & { scopeId: string },
  key?: string,
) {
  const rule = input.parentId
    ? canEditItem(input.parentId)
    : canManageScope(input.scopeId);
  return itemCommand(
    db,
    actor,
    'workItem.create',
    input,
    key,
    rule,
    async (c) => {
      const parent = input.parentId
        ? await findItem(c.tx, input.parentId)
        : undefined;
      await lockScopes(c.tx, [
        input.scopeId,
        ...(parent ? [parent.scopeId] : []),
      ]);
      const actingAs = await authorize(c.tx, actor, rule);
      assertScopeUnfinished((await findScope(c.tx, input.scopeId)).status);
      await checkFields(c.tx, input);
      await checkParent(c.tx, actor, input.scopeId, input.parentId);
      const {
        collaboratorIds: _collaborators,
        resourceNeeds: _needs,
        ...values
      } = input;
      const [item] = await c.tx
        .insert(workItems)
        .values({
          ...values,
          closureState: input.type === 'milestone' ? 'open' : null,
        })
        .returning();
      if (!item) throw new AppError('INVALID_STATE', '创建工作项失败');
      await writeRelations(c, actingAs, item.id, input);
      const after = await details(c.tx, item);
      await c.audit({
        action: 'workItem.create',
        objectType: 'work_item',
        objectId: item.id,
        actingAs,
        before: {},
        after,
      });
      await requireAncestorRechecks(c, actingAs, [input.parentId]);
      return after;
    },
  );
}

export async function updateItem(
  db: Db,
  actor: Actor,
  input: VersionInput & Partial<ItemFields> & { reason?: string },
  key?: string,
) {
  return itemCommand(
    db,
    actor,
    'workItem.update',
    input,
    key,
    canEditItem(input.id),
    async (c) => {
      const observed = await findItem(c.tx, input.id);
      if (
        input.collaboratorIds !== undefined ||
        (input.ownerId !== undefined && input.ownerId !== observed.ownerId) ||
        (input.parentId !== undefined &&
          input.parentId !== observed.parentId) ||
        (input.acceptanceOwnerId !== undefined &&
          input.acceptanceOwnerId !== observed.acceptanceOwnerId)
      ) {
        const parent = input.parentId
          ? await findItem(c.tx, input.parentId)
          : undefined;
        await lockScopes(c.tx, [
          observed.scopeId,
          ...(parent ? [parent.scopeId] : []),
        ]);
      } else {
        // 先锁范围，与基线确认和变更生效互斥，再锁工作项。
        await c.tx
          .select({ id: scopes.id })
          .from(scopes)
          .where(eq(scopes.id, observed.scopeId))
          .for('key share');
      }
      const before = await findItem(c.tx, input.id, true);
      const actingAs = await authorize(c.tx, actor, canEditItem(input.id));
      if (
        before.version !== input.expectedVersion ||
        before.version !== observed.version ||
        before.scopeId !== observed.scopeId
      )
        stale();
      const {
        id,
        expectedVersion: _version,
        collaboratorIds,
        resourceNeeds: needs,
        reason,
        ...patch
      } = input;
      validate(
        Object.values({ ...patch, collaboratorIds, resourceNeeds: needs }).some(
          (v) => v !== undefined,
        ),
        '请填写要修改的内容',
      );
      assertScopeUnfinished((await findScope(c.tx, before.scopeId)).status);
      // 旧标题可能带首尾空格，弹窗回传相同标题时保留原值，只保存真正的改动。
      if (
        patch.title !== undefined &&
        normalizeTitle(patch.title) === normalizeTitle(before.title)
      )
        delete patch.title;
      const fields = (
        ['title', 'plannedDue', 'type', 'isExternalCommitment'] as const
      ).filter(
        (field) => patch[field] !== undefined && patch[field] !== before[field],
      );
      await assertNotBaselineControlled(c.tx, {
        kind: 'item',
        workItemId: id,
        fields,
        nextType: patch.type,
      });
      await checkFields(c.tx, { ...before, ...patch, collaboratorIds }, before);
      if (patch.type !== undefined && patch.type !== before.type) {
        if (before.type === 'milestone') {
          // 每条关闭记录均引用一条申请；撤回申请和重新打开均保留历史。
          const [request] = await c.tx
            .select({ id: closeRequests.id })
            .from(closeRequests)
            .where(eq(closeRequests.milestoneId, id))
            .limit(1);
          validate(
            !request &&
              before.closureState !== 'pending' &&
              before.closureState !== 'closed',
            '有过关闭申请的里程碑不能更改类型',
          );
        }
        const [condition] = await c.tx
          .select({ id: acceptanceConditions.id })
          .from(acceptanceConditions)
          .where(eq(acceptanceConditions.workItemId, id))
          .limit(1);
        validate(!condition, '已有验收条件的工作项不能更改类型');
        if (before.type === 'deliverable') {
          const [revision] = await c.tx
            .select({ id: revisions.id })
            .from(revisions)
            .where(eq(revisions.deliverableId, id))
            .limit(1);
          validate(!revision, '已有成果修订的交付物不能更改类型');
          const [successor] = await c.tx
            .select({ id: dependencies.id })
            .from(dependencies)
            .where(
              and(
                eq(dependencies.upstreamId, id),
                eq(dependencies.kind, 'acceptance'),
                ne(dependencies.state, 'cancelled'),
              ),
            )
            .limit(1);
          validate(!successor, '存在有效验收型后续依赖的交付物不能更改类型');
        }
      }
      if (
        patch.acceptanceOwnerId !== undefined &&
        patch.acceptanceOwnerId !== before.acceptanceOwnerId
      ) {
        await authorize(c.tx, actor, canManageScope(before.scopeId));
        validate(Boolean(reason?.trim()), '更换验收负责人必须填写原因');
      }
      const changesRequirements =
        (
          [
            'title',
            'description',
            'type',
            'parentId',
            'isExternalCommitment',
          ] as const
        ).some(
          (field) =>
            patch[field] !== undefined && patch[field] !== before[field],
        ) || needs !== undefined;
      if (
        patch.parentId !== undefined &&
        patch.parentId?.toLowerCase() !== before.parentId?.toLowerCase()
      ) {
        await checkParent(c.tx, actor, before.scopeId, patch.parentId, id);
        await assertNotBaselineControlled(c.tx, {
          kind: 'move',
          workItemId: id,
          toParentId: patch.parentId,
          toScopeId: before.scopeId,
        });
        await movableSubtree(c.tx, id);
      }
      const oldDetails = await details(c.tx, before);
      const after = await saveItem(c, before, {
        ...patch,
        closureState:
          (patch.type ?? before.type) === 'milestone'
            ? (before.closureState ?? 'open')
            : null,
        needsRecheck:
          before.needsRecheck ||
          (before.status === 'done' && changesRequirements),
      });
      await writeRelations(c, actingAs, id, {
        collaboratorIds,
        resourceNeeds: needs,
      });
      const result = await details(c.tx, after);
      await c.audit({
        action: 'workItem.update',
        objectType: 'work_item',
        objectId: id,
        actingAs,
        before: oldDetails,
        after: result,
        reason,
      });
      if (after.acceptanceOwnerId !== before.acceptanceOwnerId) {
        await notifyAcceptanceOwner(c, after);
      }
      if (
        before.plannedDue &&
        after.plannedDue &&
        after.plannedDue > before.plannedDue
      ) {
        await onUpstreamDelayed(c, after.id);
      }
      if (patch.parentId !== undefined && patch.parentId !== before.parentId) {
        await requireAncestorRechecks(c, actingAs, [
          before.parentId,
          patch.parentId,
        ]);
      }
      return result;
    },
  );
}

async function changeState(
  db: Db,
  actor: Actor,
  name: string,
  input: VersionInput,
  key: string | undefined,
  rule: Rule,
  patch: (
    c: CommandContext,
    before: WorkItem,
    actingAs: ActingAs,
  ) => Promise<Partial<typeof workItems.$inferInsert>>,
  reason?: string,
  relatedItemId?: string | null,
) {
  return itemCommand(db, actor, name, input, key, rule, async (c) => {
    const observed =
      relatedItemId || name === 'workItem.cancel'
        ? await findItem(c.tx, input.id)
        : undefined;
    const related = relatedItemId
      ? await findItem(c.tx, relatedItemId)
      : undefined;
    if (observed && related) {
      await authorize(c.tx, actor, canReadItem(related.id));
      await lockScopes(c.tx, [observed.scopeId, related.scopeId]);
    } else if (observed) {
      // 与关闭确认同序，在锁里程碑前稳定其范围内的子树和风险关联。
      await c.tx
        .select({ id: scopes.id })
        .from(scopes)
        .where(eq(scopes.id, observed.scopeId))
        .for('key share');
    }
    const before = await findItem(c.tx, input.id, true);
    const actingAs = await authorize(c.tx, actor, rule);
    if (
      observed &&
      (before.scopeId !== observed.scopeId || before.type !== observed.type)
    )
      stale();
    if (observed && related) {
      await authorize(c.tx, actor, canReadItem(related.id));
      const currentRelated = await findItem(c.tx, related.id);
      if (currentRelated.scopeId !== related.scopeId) stale();
    }
    if (before.version !== input.expectedVersion) stale();
    const after = await saveItem(c, before, await patch(c, before, actingAs));
    if (after.status !== before.status) {
      if (after.status === 'done') await onUpstreamDone(c, after.id);
      else if (after.status === 'cancelled')
        await onUpstreamCancelled(c, after.id);
      else if (before.status === 'done') await onUpstreamReopened(c, after.id);
    }
    await c.audit({
      action: name,
      objectType: 'work_item',
      objectId: before.id,
      actingAs,
      before,
      after,
      reason,
    });
    return after;
  });
}

export async function setStatus(
  db: Db,
  actor: Actor,
  input: VersionInput & { status: 'todo' | 'in_progress' | 'done' },
  key?: string,
) {
  return changeState(
    db,
    actor,
    'workItem.setStatus',
    input,
    key,
    canEditItem(input.id),
    async (_c, before) => {
      if (before.status === 'cancelled')
        throw new AppError('INVALID_STATE', '已取消工作项不能直接更改状态');
      return {
        status: input.status,
        doneAt: input.status === 'done' ? (before.doneAt ?? new Date()) : null,
        needsRecheck: input.status === 'done' ? before.needsRecheck : false,
      };
    },
  );
}

export async function cancelItem(
  db: Db,
  actor: Actor,
  input: VersionInput & { reason: string; replacedById?: string | null },
  key?: string,
) {
  return changeState(
    db,
    actor,
    'workItem.cancel',
    input,
    key,
    canEditItem(input.id),
    async (c, before, actingAs) => {
      validate(Boolean(input.reason.trim()), '取消必须填写原因');
      if (before.status === 'cancelled')
        throw new AppError('INVALID_STATE', '工作项已经取消');
      assertScopeUnfinished((await findScope(c.tx, before.scopeId)).status);
      await assertNotBaselineControlled(c.tx, {
        kind: 'cancel',
        workItemId: before.id,
      });
      if (input.replacedById) {
        validate(input.replacedById !== before.id, '替代工作项不能是自身');
        await authorize(c.tx, actor, canReadItem(input.replacedById));
        await findItem(c.tx, input.replacedById);
      }
      if (before.closureState === 'pending')
        await withdrawOnCancellation(
          c,
          before,
          actingAs,
          '因里程碑取消，关闭申请已撤回',
        );
      return {
        closureState:
          before.closureState === 'pending' ? 'open' : before.closureState,
        status: 'cancelled',
        cancelReason: input.reason,
        replacedById: input.replacedById ?? null,
        needsRecheck: false,
        doneAt: null,
      };
    },
    input.reason,
    input.replacedById,
  );
}

export async function confirmRecheck(
  db: Db,
  actor: Actor,
  input: VersionInput & { stillDone: boolean },
  key?: string,
) {
  return changeState(
    db,
    actor,
    'workItem.confirmRecheck',
    input,
    key,
    canConfirmRecheck(input.id),
    async (_c, before) => {
      if (!before.needsRecheck || before.status !== 'done')
        throw new AppError('INVALID_STATE', '工作项无需完成复核');
      return {
        needsRecheck: false,
        status: input.stillDone ? 'done' : 'in_progress',
        doneAt: input.stillDone ? before.doneAt : null,
      };
    },
  );
}

function subtreeRows(tx: CommandContext['tx'], id: string) {
  return tx
    .select()
    .from(workItems)
    .where(sql`${workItems.id} in (
    with recursive subtree(id) as (
      select id from work_items where id=${id}
      union select w.id from work_items w join subtree s on w.parent_id=s.id
    ) select id from subtree
  )`)
    .orderBy(asc(workItems.id));
}
async function movableSubtree(tx: CommandContext['tx'], id: string) {
  const rows = await subtreeRows(tx, id).for('update');
  if (
    rows.some(
      (row) => row.type === 'milestone' && row.closureState === 'pending',
    )
  )
    throw new AppError(
      'INVALID_STATE',
      '关闭申请中的里程碑不能移动，请先撤回申请',
    );
  return rows;
}

export async function moveItem(
  db: Db,
  actor: Actor,
  input: VersionInput & { scopeId: string; parentId: string | null },
  key?: string,
) {
  input = {
    ...input,
    id: input.id.toLowerCase(),
    scopeId: input.scopeId.toLowerCase(),
    parentId: input.parentId?.toLowerCase() ?? null,
  };
  const destinationRule = input.parentId
    ? canEditItem(input.parentId)
    : canManageScope(input.scopeId);
  const rule: Rule = async (q, reader) => {
    const source = await canEditItem(input.id)(q, reader);
    return source && (await destinationRule(q, reader)) ? source : null;
  };
  return itemCommand(
    db,
    actor,
    'workItem.move',
    input,
    key,
    rule,
    async (c) => {
      const observed = await findItem(c.tx, input.id);
      const parent = input.parentId
        ? await findItem(c.tx, input.parentId)
        : undefined;
      await lockScopes(c.tx, [
        observed.scopeId,
        input.scopeId,
        ...(parent ? [parent.scopeId] : []),
      ]);
      // 取得 scope 锁后才读树和防环；普通状态写入只取工作项行锁。
      const before = await findItem(c.tx, input.id);
      if (
        before.scopeId !== observed.scopeId ||
        before.version !== input.expectedVersion
      )
        stale();
      await authorize(c.tx, actor, rule);
      assertScopeUnfinished((await findScope(c.tx, before.scopeId)).status);
      if (before.scopeId !== input.scopeId)
        assertScopeUnfinished((await findScope(c.tx, input.scopeId)).status);
      await checkParent(c.tx, actor, input.scopeId, input.parentId, input.id);
      await assertNotBaselineControlled(c.tx, {
        kind: 'move',
        workItemId: before.id,
        toScopeId: input.scopeId,
        toParentId: input.parentId,
      });
      const rows = await movableSubtree(c.tx, input.id);
      const root = rows.find((row) => row.id === input.id);
      if (!root || root.version !== input.expectedVersion) stale();
      const actingAs = await authorize(c.tx, actor, rule);
      return moveSubtree(c, actingAs, {
        workItemId: input.id,
        toScopeId: input.scopeId,
        toParentId: input.parentId,
      });
    },
  );
}

// 调用方已锁定来源、目的范围及相关工作项，并验证移动后的树。
export async function moveSubtree(
  c: CommandContext,
  actingAs: ActingAs,
  input: {
    workItemId: string;
    toScopeId: string;
    toParentId: string | null;
    reason?: string;
  },
): Promise<WorkItem> {
  const rows = await subtreeRows(c.tx, input.workItemId);
  const before =
    rows.find((row) => row.id === input.workItemId) ?? inaccessible();
  let result: WorkItem | undefined;
  for (const row of rows) {
    if (row.id !== input.workItemId && row.scopeId === input.toScopeId)
      continue;
    const changed =
      row.scopeId !== input.toScopeId ||
      (row.id === input.workItemId && row.parentId !== input.toParentId);
    const after = await saveItem(c, row, {
      scopeId: input.toScopeId,
      ...(row.id === input.workItemId ? { parentId: input.toParentId } : {}),
      needsRecheck: row.needsRecheck || (changed && row.status === 'done'),
    });
    await c.audit({
      action: 'workItem.move',
      reason: input.reason,
      objectType: 'work_item',
      objectId: row.id,
      actingAs,
      before: row,
      after,
    });
    if (row.id === input.workItemId) result = after;
  }
  if (before.scopeId !== input.toScopeId) {
    const refs = await c.tx
      .delete(projectItemRefs)
      .where(
        inArray(
          projectItemRefs.workItemId,
          rows.map((row) => row.id),
        ),
      )
      .returning();
    for (const ref of refs)
      await c.audit({
        action: 'scope.removeItemRef',
        objectType: 'project_item_ref',
        objectId: ref.id,
        actingAs,
        before: ref,
        after: {},
        reason: '工作项已移出原版本',
      });
  }
  if (!result) throw new AppError('INVALID_STATE', '移动工作项失败');
  if (
    before.scopeId !== input.toScopeId ||
    before.parentId !== input.toParentId
  ) {
    await requireAncestorRechecks(c, actingAs, [
      before.parentId,
      input.toParentId,
    ]);
  }
  return result;
}

export async function addItemRef(
  db: Db,
  actor: Actor,
  input: { projectId: string; workItemId: string },
  key?: string,
) {
  return itemCommand(
    db,
    actor,
    'scope.addItemRef',
    input,
    key,
    canManageScope(input.projectId),
    async (c) => {
      const observed = await findItem(c.tx, input.workItemId);
      await authorize(c.tx, actor, canReadItem(observed.id));
      // 与移动一致：先按 ID 排序锁涉及的 scopes，再锁工作项。
      // 引用插入的项目外键不再形成“持有工作项、等待 scope”的反向等待。
      await lockScopes(c.tx, [input.projectId, observed.scopeId]);
      const item = await findItem(c.tx, input.workItemId, true);
      const actingAs = await authorize(
        c.tx,
        actor,
        canManageScope(input.projectId),
      );
      await authorize(c.tx, actor, canReadItem(item.id));
      if (item.scopeId !== observed.scopeId) stale();
      const project = await findScope(c.tx, input.projectId);
      const release = await findScope(c.tx, item.scopeId);
      validate(
        project.kind === 'project' && release.kind === 'release',
        '只能在项目中引用版本的工作项',
      );
      // 与 unlinkRelease 串行，防止解除关联后留下新的引用。
      const [link] = await c.tx
        .select()
        .from(projectReleaseLinks)
        .where(
          and(
            eq(projectReleaseLinks.projectId, input.projectId),
            eq(projectReleaseLinks.releaseId, item.scopeId),
          ),
        )
        .for('share');
      validate(Boolean(link), '必须先关联工作项所属版本');
      const [ref] = await c.tx
        .insert(projectItemRefs)
        .values(input)
        .returning();
      if (!ref) throw new AppError('INVALID_STATE', '引用工作项失败');
      await c.audit({
        action: 'scope.addItemRef',
        objectType: 'project_item_ref',
        objectId: ref.id,
        actingAs,
        before: {},
        after: ref,
      });
      return ref;
    },
  );
}

export async function removeItemRef(
  db: Db,
  actor: Actor,
  input: VersionInput & { projectId: string; workItemId: string },
  key?: string,
) {
  return itemCommand(
    db,
    actor,
    'scope.removeItemRef',
    input,
    key,
    canManageScope(input.projectId),
    async (c) => {
      await findScope(c.tx, input.projectId);
      // 先核对关系身份，避免旧删除请求被重建后的关系替代。
      const [ref] = await c.tx
        .select()
        .from(projectItemRefs)
        .where(
          and(
            eq(projectItemRefs.id, input.id),
            eq(projectItemRefs.projectId, input.projectId),
            eq(projectItemRefs.workItemId, input.workItemId),
          ),
        );
      if (!ref) stale();
      const observed = await findItem(c.tx, input.workItemId);
      await lockScopes(c.tx, [input.projectId, observed.scopeId]);
      const item = await findItem(c.tx, input.workItemId, true);
      const actingAs = await authorize(
        c.tx,
        actor,
        canManageScope(input.projectId),
      );
      if (item.scopeId !== observed.scopeId) stale();
      const [removed] = await c.tx
        .delete(projectItemRefs)
        .where(
          and(
            eq(projectItemRefs.id, input.id),
            eq(projectItemRefs.projectId, input.projectId),
            eq(projectItemRefs.workItemId, input.workItemId),
            eq(projectItemRefs.version, input.expectedVersion),
          ),
        )
        .returning();
      if (!removed) stale();
      await c.audit({
        action: 'scope.removeItemRef',
        objectType: 'project_item_ref',
        objectId: removed.id,
        actingAs,
        before: removed,
        after: {},
      });
      return { id: removed.id };
    },
  );
}

export async function scopeItems(
  q: Queryable,
  actor: Actor,
  input: { id: string },
) {
  await authorize(q, actor, canReadScope(input.id));
  await findScope(q, input.id);
  const own = await tree(q, actor, { scopeId: input.id });
  const refs = await q
    .select({ item: workItems, ref: projectItemRefs })
    .from(projectItemRefs)
    .innerJoin(workItems, eq(workItems.id, projectItemRefs.workItemId))
    .innerJoin(
      projectReleaseLinks,
      and(
        eq(projectReleaseLinks.projectId, projectItemRefs.projectId),
        eq(projectReleaseLinks.releaseId, workItems.scopeId),
      ),
    )
    .where(eq(projectItemRefs.projectId, input.id))
    .orderBy(asc(workItems.id));
  const progress = refs.length
    ? await progressRows(
        q,
        inArray(
          workItems.id,
          refs.map((r) => r.item.id),
        ),
      )
    : new Map<string, number | null>();
  const referencedIds = await currentItemIds(q, [
    ...new Set(refs.map((r) => r.item.scopeId)),
  ]);
  return [
    ...own.map((item) => ({
      ...item,
      referenced: false,
      referenceId: null as string | null,
      referenceVersion: null as number | null,
    })),
    ...refs.map(({ item, ref }) => ({
      ...item,
      progress: progress.get(item.id) ?? null,
      referenced: true,
      inBaseline: referencedIds.has(item.id),
      referenceId: ref.id,
      referenceVersion: ref.version,
    })),
  ];
}
