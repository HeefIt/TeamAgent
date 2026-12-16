import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { ActingAs } from '../../core/authz.js';
import type { CommandContext } from '../../core/command.js';
import { AppError } from '../../core/errors.js';
import {
  assertConditionsEditable,
  changeConditionRow,
  createConditionRow,
  currentConditions,
} from '../conditions/service.js';
import { onUpstreamDelayed } from '../dependencies/service.js';
import { assertScopeUnfinished } from '../scopes/rules.js';
import { scopes } from '../scopes/schema.js';
import { normalizeTitle, workItemTitle } from '../workitems/fields.js';
import { workItems } from '../workitems/schema.js';
import type {
  BaselineContent,
  BaselineDeliverable,
  BaselineDraft,
  BaselineMilestone,
  ConditionDraft,
  DeliverableDraft,
} from './content.js';
import { scopeFields } from './diff.js';

// 本事务新纳入的工作项没有旧基线可作对照。保留这次落地实际改过条件的对象，
// 供随后的 syncBaseline 判断完成复核；不将这项临时信息写入基线 JSON。
const resolvedConditionChanges = new WeakMap<
  CommandContext,
  Map<string, boolean>
>();

async function resolveConditions(
  c: CommandContext,
  actingAs: ActingAs,
  scopeId: string,
  workItemId: string | null,
  kind: 'release' | 'milestone_required' | 'deliverable',
  draft: ConditionDraft[],
  reason: string,
  changedItems: Set<string>,
) {
  const target = workItemId === null ? { releaseId: scopeId } : { workItemId };
  const current = await currentConditions(c.tx, target, true);
  const remaining = new Map(current.map((row) => [row.id, row]));
  const ids: string[] = [];
  let checked = false;
  async function checkEditable() {
    if (!checked) {
      await assertConditionsEditable(c.tx, target);
      checked = true;
      if (workItemId) changedItems.add(workItemId);
    }
  }
  for (const row of draft) {
    if (!row.conditionId) {
      await checkEditable();
      const created = await createConditionRow(
        c,
        actingAs,
        { scopeId, workItemId, kind, text: row.text },
        reason,
      );
      ids.push(created.currentVersionId);
      continue;
    }
    const existing = remaining.get(row.conditionId);
    if (!existing)
      throw new AppError(
        'VALIDATION',
        '草稿中的条件须属于当前对象、有效且不能重复',
      );
    remaining.delete(existing.id);
    if (existing.text === row.text) {
      ids.push(existing.versionId);
      continue;
    }
    await checkEditable();
    const revised = await changeConditionRow(
      c,
      actingAs,
      { id: existing.id, expectedVersion: existing.version, text: row.text },
      reason,
    );
    ids.push(revised.currentVersionId);
  }
  for (const row of remaining.values()) {
    await checkEditable();
    await changeConditionRow(c, actingAs, {
      id: row.id,
      expectedVersion: row.version,
      reason,
    });
  }
  return ids;
}

// 调用方持有全部目标范围锁。先按 ID 锁工作项，再读取和写入它们的条件。
export async function resolveDraft(
  c: CommandContext,
  actingAs: ActingAs,
  scopeId: string,
  draft: BaselineDraft,
  base: BaselineContent | null,
  reason: string,
): Promise<BaselineContent> {
  const [scope] = await c.tx
    .select({
      kind: scopes.kind,
      status: scopes.status,
      goal: scopes.goal,
      scopeText: scopes.scopeText,
      acceptanceRequirements: scopes.acceptanceRequirements,
    })
    .from(scopes)
    .where(eq(scopes.id, scopeId));
  if (!scope) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  assertScopeUnfinished(scope.status);
  if (
    scopeFields.some(
      (field) =>
        draft[field] !== (base ?? scope)[field] && draft[field].length > 20000,
    )
  )
    throw new AppError('VALIDATION', '范围文字最多为 20000 字');
  const targets = [
    ...draft.milestones,
    ...draft.deliverables,
    ...draft.milestones.flatMap((m) => m.deliverables),
  ];
  const ids = targets.map((row) => row.workItemId);
  if (new Set(ids).size !== ids.length)
    throw new AppError('VALIDATION', '基线工作项不能重复');
  const rows = ids.length
    ? await c.tx
        .select({
          id: workItems.id,
          title: workItems.title,
          type: workItems.type,
          status: workItems.status,
          plannedStart: workItems.plannedStart,
        })
        .from(workItems)
        .where(and(eq(workItems.scopeId, scopeId), inArray(workItems.id, ids)))
        .orderBy(asc(workItems.id))
        .for('update')
    : [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const target of targets) {
    const row = byId.get(target.workItemId);
    const type = 'targetDate' in target ? 'milestone' : 'deliverable';
    if (!row || row.type !== type || row.status === 'cancelled')
      throw new AppError(
        'VALIDATION',
        '基线工作项须属于本范围、类型一致且未取消',
      );
    if (
      'targetDate' in target &&
      row.plannedStart &&
      target.targetDate < row.plannedStart
    )
      throw new AppError('VALIDATION', '计划截止日期不能早于开始日期');
  }
  const previousItems = contentItems(base);
  function resolveTitle(row: Pick<DeliverableDraft, 'workItemId' | 'title'>) {
    const original =
      previousItems.get(row.workItemId)?.title ??
      byId.get(row.workItemId)?.title;
    if (
      original !== undefined &&
      normalizeTitle(original) === normalizeTitle(row.title)
    )
      return original;
    const parsed = workItemTitle.safeParse(row.title);
    if (!parsed.success)
      throw new AppError('VALIDATION', '工作项标题不能为空且最多为 200 字');
    return parsed.data;
  }
  const changedItems = new Set<string>();
  async function deliverable({
    conditions,
    ...row
  }: DeliverableDraft): Promise<BaselineDeliverable> {
    return {
      ...row,
      title: resolveTitle(row),
      conditionVersionIds: await resolveConditions(
        c,
        actingAs,
        scopeId,
        row.workItemId,
        'deliverable',
        conditions,
        reason,
        changedItems,
      ),
    };
  }
  const milestones: BaselineMilestone[] = [];
  for (const {
    requiredConditions,
    deliverables: children,
    ...row
  } of draft.milestones) {
    const requiredConditionVersionIds = await resolveConditions(
      c,
      actingAs,
      scopeId,
      row.workItemId,
      'milestone_required',
      requiredConditions,
      reason,
      changedItems,
    );
    const deliverables: BaselineDeliverable[] = [];
    for (const child of children) deliverables.push(await deliverable(child));
    milestones.push({
      ...row,
      title: resolveTitle(row),
      requiredConditionVersionIds,
      deliverables,
    });
  }
  const deliverables: BaselineDeliverable[] = [];
  for (const row of draft.deliverables)
    deliverables.push(await deliverable(row));
  if (scope.kind !== 'release' && draft.releaseConditions.length)
    throw new AppError('VALIDATION', '发布条件只能挂在版本上');
  const releaseConditionVersionIds =
    scope.kind === 'release'
      ? await resolveConditions(
          c,
          actingAs,
          scopeId,
          null,
          'release',
          draft.releaseConditions,
          reason,
          changedItems,
        )
      : [];
  const externalCommitments = (
    draft.externalCommitments ??
    base?.externalCommitments ??
    []
  ).map((row) => ({ ...row, id: row.id ?? randomUUID() }));
  if (
    new Set(externalCommitments.map((r) => r.id)).size !==
    externalCommitments.length
  )
    throw new AppError('VALIDATION', '对外承诺不能重复');
  const content: BaselineContent = {
    schema: 1,
    goal: draft.goal,
    scopeText: draft.scopeText,
    acceptanceRequirements: draft.acceptanceRequirements,
    resources: draft.resources,
    milestones,
    deliverables,
    releaseConditionVersionIds,
    externalCommitments,
  };
  const changes = resolvedConditionChanges.get(c) ?? new Map<string, boolean>();
  for (const id of ids) changes.set(id, changedItems.has(id));
  resolvedConditionChanges.set(c, changes);
  return content;
}

function contentItems(content: BaselineContent | null) {
  const rows = new Map<
    string,
    {
      title: string;
      isExternalCommitment: boolean;
      targetDate?: string;
      conditions: string[];
    }
  >();
  function add(d: BaselineDeliverable) {
    rows.set(d.workItemId, {
      title: d.title,
      isExternalCommitment: d.isExternalCommitment,
      conditions: d.conditionVersionIds,
    });
  }
  for (const m of content?.milestones ?? []) {
    rows.set(m.workItemId, {
      title: m.title,
      targetDate: m.targetDate,
      isExternalCommitment: m.isExternalCommitment,
      conditions: m.requiredConditionVersionIds,
    });
    for (const d of m.deliverables) add(d);
  }
  for (const d of content?.deliverables ?? []) add(d);
  return rows;
}
export async function syncBaseline(
  c: CommandContext,
  actingAs: ActingAs,
  scopeId: string,
  before: BaselineContent | null,
  after: BaselineContent,
  options: { reason: string; recheckDone: boolean },
): Promise<void> {
  const { reason, recheckDone } = options;
  const [scope] = await c.tx
    .select()
    .from(scopes)
    .where(eq(scopes.id, scopeId));
  if (!scope) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  const fields = scopeFields.filter((f) => after[f] !== scope[f]);
  if (fields.length) {
    const previous = Object.fromEntries(fields.map((f) => [f, scope[f]]));
    const next = Object.fromEntries(fields.map((f) => [f, after[f]]));
    await c.tx
      .update(scopes)
      .set({ ...next, version: scope.version + 1, updatedAt: new Date() })
      .where(eq(scopes.id, scopeId));
    await c.audit({
      action: 'scope.update',
      objectType: 'scope',
      objectId: scopeId,
      before: previous,
      after: next,
      actingAs,
      reason,
    });
  }
  const old = contentItems(before),
    next = contentItems(after);
  if (!next.size) return;
  const rows = await c.tx
    .select()
    .from(workItems)
    .where(
      and(
        eq(workItems.scopeId, scopeId),
        inArray(workItems.id, [...next.keys()]),
      ),
    )
    .orderBy(asc(workItems.id))
    .for('update');
  if (rows.length !== next.size)
    throw new AppError('VALIDATION', '基线工作项已被移出本范围');
  for (const row of rows) {
    const approved = next.get(row.id);
    if (!approved)
      throw new AppError('INVALID_STATE', '找不到工作项的基线内容');
    const previousItem = old.get(row.id);
    const writeTitle = row.title !== approved.title;
    const titleRequirementChanged =
      normalizeTitle(previousItem?.title ?? row.title) !==
      normalizeTitle(approved.title);
    const flagChanged =
      row.isExternalCommitment !== approved.isExternalCommitment;
    const dateChanged =
      approved.targetDate !== undefined &&
      row.plannedDue !== approved.targetDate;
    const previous = previousItem?.conditions;
    const conditionsChanged = previous
      ? previous.length !== approved.conditions.length ||
        approved.conditions.some((id) => !previous.includes(id))
      : (resolvedConditionChanges.get(c)?.get(row.id) ??
        approved.conditions.length > 0);
    const requireRecheck =
      recheckDone &&
      row.status === 'done' &&
      (titleRequirementChanged || flagChanged || conditionsChanged);
    if (!writeTitle && !flagChanged && !dateChanged && !requireRecheck)
      continue;
    const [saved] = await c.tx
      .update(workItems)
      .set({
        ...(writeTitle && { title: approved.title }),
        isExternalCommitment: approved.isExternalCommitment,
        plannedDue: approved.targetDate,
        needsRecheck: row.needsRecheck || requireRecheck,
        version: sql`${workItems.version}+1`,
        updatedAt: new Date(),
      })
      .where(eq(workItems.id, row.id))
      .returning();
    await c.audit({
      actingAs,
      reason,
      action: 'workItem.update',
      objectType: 'work_item',
      objectId: row.id,
      before: row,
      after: saved,
    });
    if (
      dateChanged &&
      row.plannedDue &&
      approved.targetDate &&
      approved.targetDate > row.plannedDue
    )
      await onUpstreamDelayed(c, row.id);
  }
}
