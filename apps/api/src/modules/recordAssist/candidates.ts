import { eq, sql } from 'drizzle-orm';
import { type Actor, authorize } from '../../core/authz.js';
import type { Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { workItemProjectRefs } from '../aiSummary/shared.js';
import { externalTasks } from '../quadrant/service.js';
import { visibleScopesWhere } from '../scopes/rules.js';
import { scopes } from '../scopes/schema.js';
import { readableItems } from '../summary/service.js';
import { canEditItem } from '../workitems/rules.js';
import { workItems } from '../workitems/schema.js';
import type { WorkRecord } from './schema.js';

export async function editableItem(q: Queryable, actor: Actor, id: string) {
  try {
    await authorize(q, actor, canEditItem(id));
    return true;
  } catch (error) {
    if (error instanceof AppError && error.code === 'INACCESSIBLE')
      return false;
    throw error;
  }
}

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
export function keywords(text: string) {
  return new Set(
    Array.from(segmenter.segment(text.normalize('NFKC').toLowerCase()))
      .filter((s) => s.isWordLike)
      .map((s) => s.segment),
  );
}

export async function candidateContext(
  q: Queryable,
  actor: Actor,
  record: WorkRecord,
  selection: number | readonly string[] = 40,
) {
  const rows = await q
    .select({
      id: workItems.id,
      parentId: workItems.parentId,
      scopeId: workItems.scopeId,
      title: workItems.title,
      status: workItems.status,
      ownerId: workItems.ownerId,
      updatedAt: workItems.updatedAt,
      eligible: sql<boolean>`(${workItems.status} in ('todo','in_progress') or
      (${workItems.status} = 'done' and ${workItems.doneAt} >= now() - interval '7 days'))`,
      canAddChild: sql<boolean>`${scopes.currentBaselineVersionId} is null`,
    })
    .from(workItems)
    .innerJoin(scopes, eq(scopes.id, workItems.scopeId))
    .where(await readableItems(q, actor));
  const access = await externalTasks(q, rows);
  const visible = new Map(
    rows.filter((r) => access.allowed.has(r.id)).map((r) => [r.id, r]),
  );
  const readableScopes = await q
    .select({ id: scopes.id, name: scopes.name })
    .from(scopes)
    .where(await visibleScopesWhere(q, actor));
  const scopeNames = new Map(readableScopes.map((s) => [s.id, s.name]));
  function rankedCandidates(limit: number) {
    const terms = keywords(
      [
        record.doneText,
        record.progressText,
        record.outputText,
        record.problemText,
        record.helpText,
        record.nextText,
      ].join(' '),
    );
    return [...visible.values()]
      .filter((r) => r.eligible)
      .map((r) => ({
        item: r,
        overlap: [...keywords(r.title)].filter((word) => terms.has(word))
          .length,
      }))
      .sort(
        (a, b) =>
          b.overlap - a.overlap ||
          b.item.updatedAt.getTime() - a.item.updatedAt.getTime() ||
          a.item.id.localeCompare(b.item.id),
      )
      .slice(0, Math.max(0, Math.min(limit, 40)))
      .map(({ item }) => item);
  }
  // 排名只决定本次签发哪些 ID。复核按原 ID 顺序检查当前状态和权限。
  const selected =
    typeof selection === 'number'
      ? rankedCandidates(selection)
      : selection.flatMap((id) => {
          const item = visible.get(id);
          return item?.eligible ? [item] : [];
        });
  const parents = new Set([...visible.values()].map((r) => r.parentId));
  // 只有精确引用权限时，使用本人可见的引用项目名，路径不穿过隐藏祖先。
  const refScopes = new Map<string, string>();
  const refIds = selected
    .filter((item) => !scopeNames.has(item.scopeId))
    .map((item) => item.id);
  if (
    record.workItemId &&
    !refIds.includes(record.workItemId) &&
    !scopeNames.has(visible.get(record.workItemId)?.scopeId ?? '')
  )
    refIds.push(record.workItemId);
  for (const ref of await workItemProjectRefs(q, refIds)) {
    if (scopeNames.has(ref.scope_id)) refScopes.set(ref.item_id, ref.scope_id);
  }
  const sourceIds = new Set<string>();
  const linked = record.workItemId ? visible.get(record.workItemId) : undefined;
  const linkedScope = linked && (refScopes.get(linked.id) ?? linked.scopeId);
  const scopeId = linkedScope ?? record.scopeId;
  if (scopeId && scopeNames.has(scopeId)) sourceIds.add(scopeId);
  if (linked) sourceIds.add(linked.id);
  const candidates = [];
  const parentIds: string[] = [];
  for (const item of selected) {
    const path: string[] = [];
    sourceIds.add(item.id);
    const displayScope = refScopes.get(item.id) ?? item.scopeId;
    if (scopeNames.has(displayScope)) sourceIds.add(displayScope);
    let parent = item.parentId && visible.get(item.parentId);
    while (parent) {
      sourceIds.add(parent.id);
      path.unshift(parent.title);
      parent = parent.parentId && visible.get(parent.parentId);
    }
    const editable = await editableItem(q, actor, item.id);
    if (editable && parents.has(item.id) && item.canAddChild)
      parentIds.push(item.id);
    candidates.push({
      id: item.id,
      title: item.title,
      path,
      scopeName: scopeNames.get(displayScope) ?? '',
      status: item.status,
      ownedByActor: item.ownerId === actor.userId,
      editable,
    });
  }
  return {
    candidates,
    parentIds,
    visible,
    scopeNames,
    linked,
    scopeName: scopeId ? (scopeNames.get(scopeId) ?? null) : null,
    sourceIds,
    excludedScopeCount: access.blocked.size,
  };
}

export async function candidateWorkItems(
  q: Queryable,
  actor: Actor,
  record: WorkRecord,
  limit = 40,
) {
  return (await candidateContext(q, actor, record, limit)).candidates;
}
