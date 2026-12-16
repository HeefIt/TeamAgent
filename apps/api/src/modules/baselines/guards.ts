import { eq, inArray } from 'drizzle-orm';
import type { Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import type { ConditionTarget } from '../conditions/rules.js';
import { scopes } from '../scopes/schema.js';
import { workItems } from '../workitems/schema.js';
import { type BaselineContent, baselineItemIds } from './content.js';
import type { scopeFields } from './diff.js';
import { baselineVersions } from './schema.js';
import { currentBaseline, nearestMilestone } from './service.js';

type Change =
  | {
      kind: 'scopeFields';
      scopeId: string;
      fields: (typeof scopeFields)[number][];
    }
  | {
      kind: 'item';
      workItemId: string;
      fields: ('title' | 'plannedDue' | 'isExternalCommitment' | 'type')[];
      nextType?: string;
    }
  | { kind: 'cancel'; workItemId: string }
  | {
      kind: 'move';
      workItemId: string;
      toScopeId: string;
      toParentId: string | null;
    }
  | { kind: 'condition'; target: ConditionTarget };
function controlled(): never {
  throw new AppError(
    'BASELINE_CONTROLLED',
    '这是正式基线内容，请通过变更申请修改',
  );
}

// 引用项按其实际所属范围查当前版本，整批只读一次。
export async function currentItemIds(q: Queryable, scopeIds: string[]) {
  const ids = new Set<string>();
  if (scopeIds.length) {
    const rows = await q
      .select({ content: baselineVersions.content })
      .from(scopes)
      .innerJoin(
        baselineVersions,
        eq(scopes.currentBaselineVersionId, baselineVersions.id),
      )
      .where(inArray(scopes.id, scopeIds));
    for (const { content } of rows) {
      const { milestones, deliverables } = baselineItemIds(content);
      for (const id of milestones) ids.add(id);
      for (const id of deliverables) ids.add(id);
    }
  }
  return ids;
}

async function checkSubtree(
  q: Queryable,
  scopeId: string,
  content: BaselineContent,
  change: Extract<Change, { kind: 'move' | 'item' }>,
) {
  const rows = await q
    .select({
      id: workItems.id,
      parentId: workItems.parentId,
      type: workItems.type,
      status: workItems.status,
      title: workItems.title,
    })
    .from(workItems)
    .where(eq(workItems.scopeId, scopeId));
  const nodes = new Map(rows.map((row) => [row.id, row]));
  const root = nodes.get(change.workItemId.toLowerCase());
  if (!root) return;
  const leaving =
    change.kind === 'move' && change.toScopeId.toLowerCase() !== scopeId;
  const owners = new Map<string, string | null>(
    content.deliverables.map((d) => [d.workItemId, null]),
  );
  for (const m of content.milestones) {
    for (const d of m.deliverables) owners.set(d.workItemId, m.workItemId);
  }
  // 只改变子树根的一条父边或类型，沿子树向下传递新的最近里程碑。
  const children = new Map<string, typeof rows>();
  for (const row of rows) {
    if (row.parentId) {
      const siblings = children.get(row.parentId);
      if (siblings) siblings.push(row);
      else children.set(row.parentId, [row]);
    }
  }
  const milestones = new Set(content.milestones.map((m) => m.workItemId));
  const parentId =
    change.kind === 'move'
      ? (change.toParentId?.toLowerCase() ?? null)
      : root.parentId;
  const owner = leaving
    ? null
    : (nearestMilestone({ ...root, parentId }, nodes)?.id ?? null);
  const pending = [{ node: root, owner }];
  while (pending.length) {
    const entry = pending.pop();
    if (!entry) break;
    const { node, owner } = entry;
    if (leaving && (milestones.has(node.id) || owners.has(node.id)))
      controlled();
    if (owners.has(node.id) && owners.get(node.id) !== owner) controlled();
    const type =
      node === root && change.kind === 'item'
        ? (change.nextType ?? node.type)
        : node.type;
    for (const child of children.get(node.id) ?? [])
      pending.push({
        node: child,
        owner: type === 'milestone' ? node.id : owner,
      });
  }
}
async function itemScope(q: Queryable, id: string) {
  const [item] = await q
    .select({ scopeId: workItems.scopeId, id: workItems.id })
    .from(workItems)
    .where(eq(workItems.id, id));
  if (!item) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  return item;
}
export async function conditionInBaseline(
  q: Queryable,
  target: ConditionTarget,
) {
  if ('releaseId' in target)
    return Boolean(await currentBaseline(q, target.releaseId));
  const item = await itemScope(q, target.workItemId);
  return (await currentItemIds(q, [item.scopeId])).has(item.id);
}
export async function assertNotBaselineControlled(
  q: Queryable,
  change: Change,
): Promise<void> {
  if (change.kind === 'scopeFields') {
    if (change.fields.length && (await currentBaseline(q, change.scopeId)))
      controlled();
    return;
  }
  if (change.kind === 'condition') {
    if (await conditionInBaseline(q, change.target)) controlled();
    return;
  }
  if (change.kind === 'item' && !change.fields.length) return;
  const item = await itemScope(q, change.workItemId);
  const base = await currentBaseline(q, item.scopeId);
  if (!base) return;
  const ids = baselineItemIds(base.content);
  const included = ids.milestones.has(item.id) || ids.deliverables.has(item.id);
  if (change.kind === 'cancel') {
    if (included) controlled();
    return;
  }
  if (change.kind === 'item') {
    if (
      included &&
      change.fields.some(
        (f) => f !== 'plannedDue' || ids.milestones.has(item.id),
      )
    )
      controlled();
    if (!change.fields.includes('type')) return;
  }
  await checkSubtree(q, item.scopeId, base.content, change);
}
