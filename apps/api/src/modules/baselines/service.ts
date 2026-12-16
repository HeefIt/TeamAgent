import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, getTableColumns, sql } from 'drizzle-orm';
import { type ActingAs, type Actor, authorize } from '../../core/authz.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { acceptanceConditions } from '../conditions/schema.js';
import { assertActiveUser } from '../org/service.js';
import { lockScopes } from '../scopes/locks.js';
import {
  canManageScope,
  canReadBusiness,
  canReadScope,
} from '../scopes/rules.js';
import { scopes } from '../scopes/schema.js';
import { workItems } from '../workitems/schema.js';
import {
  BaselineContent,
  type BaselineDraft,
  type BaselineMilestone,
  contentHash,
  draftFromContent,
  type ExternalCommitment,
  viewFromContent,
} from './content.js';
import { diffDrafts } from './diff.js';
import { baselineVersions as versions } from './schema.js';
import { resolveDraft, syncBaseline } from './sync.js';

type Version = typeof versions.$inferSelect;
type Scope = typeof scopes.$inferSelect;
type Item = typeof workItems.$inferSelect;
type ConfirmInput = {
  scopeId: string;
  expectedVersion: number;
  externalItemIds: string[];
  externalCommitments: Omit<ExternalCommitment, 'id'>[];
  resources: BaselineContent['resources'];
};
const { content: _content, ...metadata } = getTableColumns(versions);

function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}

export async function currentBaseline(
  q: Queryable,
  scopeId: string,
): Promise<{ id: string; versionNo: number; content: BaselineContent } | null> {
  const [current] = await q
    .select({
      id: versions.id,
      versionNo: versions.versionNo,
      content: versions.content,
    })
    .from(scopes)
    .innerJoin(versions, eq(scopes.currentBaselineVersionId, versions.id))
    .where(eq(scopes.id, scopeId));
  return current ?? null;
}

export async function writeBaselineVersion(
  c: CommandContext,
  actingAs: ActingAs,
  input: {
    scopeId: string;
    content: BaselineContent;
    kind: Version['kind'];
    changeRequestId?: string;
    reason?: string;
  },
): Promise<{ id: string; versionNo: number }> {
  // 确认和多范围变更均应先锁定全部目标范围，再采集内容；此处沿用已持有的范围锁。
  const [scope] = await c.tx
    .select({
      version: scopes.version,
      status: scopes.status,
      parentId: scopes.currentBaselineVersionId,
    })
    .from(scopes)
    .where(eq(scopes.id, input.scopeId))
    .for('update');
  if (!scope) inaccessible();
  const [parent] = scope.parentId
    ? await c.tx
        .select({ versionNo: versions.versionNo })
        .from(versions)
        .where(
          and(
            eq(versions.id, scope.parentId),
            eq(versions.scopeId, input.scopeId),
          ),
        )
    : [];
  if (
    (input.kind === 'initial') !== (scope.parentId === null) ||
    (scope.parentId && !parent)
  )
    throw new AppError('INVALID_STATE', '当前基线不符合版本写入要求');
  const content = BaselineContent.parse(input.content);
  const summary = {
    kind: input.kind,
    versionNo: (parent?.versionNo ?? 0) + 1,
    contentHash: contentHash(content),
  };
  const [result] = await c.tx
    .insert(versions)
    .values({
      ...summary,
      scopeId: input.scopeId,
      content,
      parentVersionId: scope.parentId,
      createdBy: c.actor.userId,
      reason: input.reason,
      changeRequestId: input.changeRequestId,
    })
    .returning({ id: versions.id, versionNo: versions.versionNo });
  if (!result) throw new AppError('INVALID_STATE', '未能写入基线版本');
  const status =
    input.kind === 'initial' && scope.status === 'draft'
      ? 'active'
      : scope.status;
  await c.tx
    .update(scopes)
    .set({
      currentBaselineVersionId: result.id,
      status,
      version: scope.version + 1,
      updatedAt: new Date(),
    })
    .where(eq(scopes.id, input.scopeId));
  const action =
    input.kind === 'initial' ? 'baseline.confirm' : 'baseline.writeVersion';
  await c.audit({
    actingAs,
    action,
    objectType: 'baseline_version',
    objectId: result.id,
    before: {},
    after: summary,
  });
  await c.audit({
    actingAs,
    action,
    objectType: 'scope',
    objectId: input.scopeId,
    before: {
      currentBaselineVersionId: scope.parentId,
      status: scope.status,
      version: scope.version,
    },
    after: {
      currentBaselineVersionId: result.id,
      status,
      version: scope.version + 1,
    },
  });
  return result;
}

// 与验收归属使用相同的完整父链；只在找到最近的里程碑后检查其基线资格。
type Ancestor = Pick<Item, 'id' | 'type' | 'parentId' | 'status'>;
export function nearestMilestone(
  item: Pick<Item, 'title' | 'parentId'>,
  nodes: ReadonlyMap<string, Ancestor>,
) {
  let parentId = item.parentId;
  while (parentId !== null) {
    const parent = nodes.get(parentId);
    if (!parent)
      throw new AppError('VALIDATION', `交付物「${item.title}」的父项不存在`);
    if (parent.type === 'milestone') return parent;
    parentId = parent.parentId;
  }
  return null;
}
export function baselineMilestoneId(
  deliverable: Pick<Item, 'title' | 'parentId'>,
  itemsById: ReadonlyMap<string, Ancestor>,
): string | null {
  const parent = nearestMilestone(deliverable, itemsById);
  if (parent?.status === 'cancelled')
    throw new AppError(
      'VALIDATION',
      `交付物「${deliverable.title}」所属的里程碑已取消，请先调整它的归属或取消它`,
    );
  return parent?.id ?? null;
}

async function initialContent(
  q: Queryable,
  scope: Scope,
  items: Item[],
  external: Set<string>,
  input: ConfirmInput,
): Promise<BaselineContent> {
  const byId = new Map(items.map((i) => [i.id, i]));
  const included = items.filter(
    (i) =>
      i.status !== 'cancelled' &&
      (i.type === 'milestone' || i.type === 'deliverable'),
  );
  const includedIds = new Set(included.map((i) => i.id));
  if ([...external].some((id) => !includedIds.has(id)))
    throw new AppError('VALIDATION', '只能标记本范围内未取消的里程碑或交付物');
  if (
    input.resources.some(
      (r) => r.workItemId !== null && !byId.has(r.workItemId),
    )
  )
    throw new AppError('VALIDATION', '资源承诺关联的工作项必须属于本范围');
  const conditions = await q
    .select({
      itemId: acceptanceConditions.workItemId,
      versionId: acceptanceConditions.currentVersionId,
    })
    .from(acceptanceConditions)
    .where(
      and(
        eq(acceptanceConditions.scopeId, scope.id),
        eq(acceptanceConditions.active, true),
      ),
    )
    .orderBy(asc(acceptanceConditions.order), asc(acceptanceConditions.id));
  const conditionIds = new Map<string | null, string[]>();
  for (const { itemId, versionId } of conditions) {
    const ids = conditionIds.get(itemId);
    if (ids) ids.push(versionId);
    else conditionIds.set(itemId, [versionId]);
  }
  const milestones = new Map<string, BaselineMilestone>();
  for (const item of included) {
    if (item.type !== 'milestone') continue;
    if (!item.plannedDue)
      throw new AppError(
        'VALIDATION',
        `请为里程碑「${item.title}」设置计划截止日期`,
      );
    milestones.set(item.id, {
      workItemId: item.id,
      title: item.title,
      targetDate: item.plannedDue,
      isExternalCommitment: external.has(item.id),
      requiredConditionVersionIds: conditionIds.get(item.id) ?? [],
      deliverables: [],
    });
  }
  const deliverables: BaselineContent['deliverables'] = [];
  for (const item of included) {
    if (item.type !== 'deliverable') continue;
    const ancestorId = baselineMilestoneId(item, byId);
    const group = ancestorId
      ? milestones.get(ancestorId)?.deliverables
      : undefined;
    (group ?? deliverables).push({
      workItemId: item.id,
      title: item.title,
      isExternalCommitment: external.has(item.id),
      conditionVersionIds: conditionIds.get(item.id) ?? [],
    });
  }
  return {
    schema: 1,
    goal: scope.goal,
    scopeText: scope.scopeText,
    acceptanceRequirements: scope.acceptanceRequirements,
    milestones: [...milestones.values()],
    deliverables,
    resources: input.resources,
    releaseConditionVersionIds:
      scope.kind === 'release' ? (conditionIds.get(null) ?? []) : [],
    externalCommitments: input.externalCommitments.map((row) => ({
      ...row,
      id: randomUUID(),
    })),
  };
}

async function assertNoPendingChange(q: Queryable, scopeId: string) {
  const result = await q.execute(
    sql`select 1 from change_requests r join change_targets t on t.revision_id=r.current_revision_id where r.state='pending' and t.scope_id=${scopeId} limit 1`,
  );
  if (result.rows.length)
    throw new AppError('INVALID_STATE', '该范围有待决的变更申请');
}

export async function confirm(
  db: Db,
  actor: Actor,
  input: ConfirmInput,
  key?: string,
) {
  const rule = canManageScope(input.scopeId);
  return runCommand(
    db,
    {
      name: 'baseline.confirm',
      actor,
      input,
      key,
      authorizeReplay: async (tx) => {
        await authorize(tx, actor, rule);
      },
    },
    async (c) => {
      await lockScopes(c.tx, [input.scopeId]);
      const actingAs = await authorize(c.tx, actor, rule);
      await assertNoPendingChange(c.tx, input.scopeId);
      const [scope] = await c.tx
        .select()
        .from(scopes)
        .where(eq(scopes.id, input.scopeId));
      if (!scope) inaccessible();
      if (
        scope.currentBaselineVersionId ||
        (scope.status !== 'active' && scope.status !== 'draft')
      )
        throw new AppError(
          'INVALID_STATE',
          '只有尚未确认基线的草稿或进行中范围可以确认基线',
        );
      if (scope.version !== input.expectedVersion)
        throw new AppError('STALE_VERSION', '内容已被修改，请刷新后重试');
      if (scope.status === 'draft')
        await assertActiveUser(c.tx, scope.rootOwnerId);
      const items = await c.tx
        .select()
        .from(workItems)
        .where(eq(workItems.scopeId, scope.id))
        .orderBy(asc(workItems.id))
        .for('update');
      const external = new Set(input.externalItemIds);
      const content = await initialContent(c.tx, scope, items, external, input);
      for (const before of items) {
        const isExternalCommitment = external.has(before.id);
        if (
          before.status === 'cancelled' ||
          (before.type !== 'deliverable' && before.type !== 'milestone') ||
          before.isExternalCommitment === isExternalCommitment
        )
          continue;
        const [after] = await c.tx
          .update(workItems)
          .set({
            isExternalCommitment,
            updatedAt: new Date(),
            version: sql`${workItems.version} + 1`,
            needsRecheck: before.needsRecheck || before.status === 'done',
          })
          .where(eq(workItems.id, before.id))
          .returning();
        await c.audit({
          action: 'workItem.update',
          objectType: 'work_item',
          objectId: before.id,
          actingAs,
          before,
          after,
        });
      }
      return writeBaselineVersion(c, actingAs, {
        scopeId: scope.id,
        content,
        kind: 'initial',
      });
    },
  );
}

async function present(q: Queryable, actor: Actor, row: Version) {
  let includeBusiness = true;
  try {
    await authorize(q, actor, canReadBusiness(row.scopeId));
  } catch (error) {
    if (!(error instanceof AppError) || error.code !== 'INACCESSIBLE')
      throw error;
    includeBusiness = false;
  }
  const { content, ...info } = row;
  return {
    ...info,
    content: await viewFromContent(q, content, includeBusiness),
  };
}

async function readableScope(q: Queryable, actor: Actor, scopeId: string) {
  await authorize(q, actor, canReadScope(scopeId));
  const [scope] = await q
    .select({ currentId: scopes.currentBaselineVersionId })
    .from(scopes)
    .where(eq(scopes.id, scopeId));
  return scope ?? inaccessible();
}

export async function current(q: Queryable, actor: Actor, scopeId: string) {
  const { currentId } = await readableScope(q, actor, scopeId);
  if (!currentId) return null;
  return version(q, actor, currentId);
}

export async function listVersions(
  q: Queryable,
  actor: Actor,
  scopeId: string,
) {
  await readableScope(q, actor, scopeId);
  return q
    .select(metadata)
    .from(versions)
    .where(eq(versions.scopeId, scopeId))
    .orderBy(desc(versions.versionNo));
}

export async function version(q: Queryable, actor: Actor, id: string) {
  const [row] = await q.select().from(versions).where(eq(versions.id, id));
  if (!row) inaccessible();
  await authorize(q, actor, canReadScope(row.scopeId));
  return present(q, actor, row);
}

export async function correctText(
  db: Db,
  actor: Actor,
  input: {
    scopeId: string;
    expectedBaselineVersionId: string;
    draft: BaselineDraft;
    reason: string;
  },
  key?: string,
) {
  const { scopeId, reason, draft } = input;
  const rule = canManageScope(scopeId);
  return runCommand(
    db,
    {
      name: 'baseline.correctText',
      actor,
      input,
      key,
      authorizeReplay: async (tx) => {
        await authorize(tx, actor, rule);
      },
    },
    async (c) => {
      await lockScopes(c.tx, [scopeId]);
      const actingAs = await authorize(c.tx, actor, rule);
      await assertNoPendingChange(c.tx, input.scopeId);
      const base = await currentBaseline(c.tx, scopeId);
      if (!base || base.id !== input.expectedBaselineVersionId)
        throw new AppError('STALE_VERSION', '基线已变化，请刷新后重试');
      const difference = diffDrafts(
        await draftFromContent(c.tx, base.content),
        draft,
      );
      if (!difference.textOnly)
        throw new AppError('VALIDATION', '文字修正只能改文字');
      if (
        !difference.scopeFields.length &&
        !difference.changed.length &&
        !difference.resources &&
        !difference.releaseConditions &&
        !difference.externalCommitments
      )
        throw new AppError('VALIDATION', '没有改动');
      const content = await resolveDraft(
        c,
        actingAs,
        scopeId,
        draft,
        base.content,
        reason,
      );
      await syncBaseline(c, actingAs, scopeId, base.content, content, {
        reason,
        recheckDone: false,
      });
      return writeBaselineVersion(c, actingAs, {
        scopeId,
        kind: 'text_correction',
        content,
        reason,
      });
    },
  );
}
