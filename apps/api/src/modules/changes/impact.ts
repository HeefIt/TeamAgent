import { eq, type SQLWrapper, sql } from 'drizzle-orm';
import type { Queryable } from '../../core/db.js';
import { draftFromContent } from '../baselines/content.js';
import { type DraftDiff, diffDrafts } from '../baselines/diff.js';
import { baselineVersions } from '../baselines/schema.js';
import {
  type ChangePayload,
  draftItems,
  type PreparedPayload,
  preparePayload,
} from './payload.js';
import {
  changeDecisions,
  changeRequestRevisions,
  changeTargets,
} from './schema.js';
export type Affected = {
  scopeId: string;
  requiresConfirmation: boolean;
  items: {
    workItemId: string;
    via: 'dependency' | 'reference' | 'moved_reference';
  }[];
}[];
export type ExternalTrigger = 'commitments' | 'external_items' | 'applicant';
function changedIds(diff: DraftDiff) {
  return [
    ...diff.added,
    ...diff.removed,
    ...diff.changed.map((r) => r.workItemId),
  ];
}
// 差异属于这次修订；即使基线已经生效，也不能拿后续版本来判定它改了哪些工作项。
export async function liveExternalItemWhere(q: Queryable, revisionId: string) {
  const targets = await q
    .select({
      base: baselineVersions.content,
      draft: changeTargets.newContent,
    })
    .from(changeTargets)
    .leftJoin(
      baselineVersions,
      eq(baselineVersions.id, changeTargets.baseVersionId),
    )
    .where(eq(changeTargets.revisionId, revisionId));
  const changed = new Set<string>();
  for (const target of targets) {
    const before = target.base ? await draftFromContent(q, target.base) : null;
    for (const id of changedIds(diffDrafts(before, target.draft)))
      changed.add(id);
  }
  // 草稿差异只取只追加的修订和基线。移动子树的成员及其标记须在使用条件的语句内一起读取。
  return sql<boolean>`exists(
    with recursive moved(id) as (
      select (move->>'workItemId')::uuid from ${changeRequestRevisions} v
      cross join lateral jsonb_array_elements(v.payload->'moves') as move
      where v.id=${revisionId}
      union
      select w.id from work_items w join moved m on w.parent_id=m.id
    )
    select 1 from work_items where is_external_commitment and id in (
      select unnest(${sql.param([...changed])}::uuid[]) union all select id from moved
    )
  )`;
}

export async function hasLiveExternalItem(q: Queryable, revisionId: string) {
  const marked = await liveExternalItemWhere(q, revisionId);
  const { rows } = await q.execute<{ marked: boolean }>(
    sql`select ${marked} as marked`,
  );
  return rows[0]?.marked === true;
}

export function approverMarkedExternal(revisionId: SQLWrapper) {
  return sql<boolean>`exists(select 1 from ${changeDecisions}
    where ${changeDecisions.revisionId}=${revisionId} and ${changeDecisions.marksExternal})`;
}

export async function currentExternalTriggers(
  q: Queryable,
  revision: Pick<
    typeof changeRequestRevisions.$inferSelect,
    'id' | 'externalTriggers'
  >,
  approverMarked: boolean,
) {
  const triggers: string[] = [...revision.externalTriggers];
  if (approverMarked) triggers.push('approver');
  if (
    !triggers.includes('external_items') &&
    (await hasLiveExternalItem(q, revision.id))
  )
    triggers.push('external_items');
  return triggers;
}
function changedItems(
  { targets, tree }: PreparedPayload,
  marksExternal: boolean,
) {
  const seeds = new Set(tree.moved);
  const externalIds = new Set<string>();
  for (const { before, draft, diff } of targets) {
    for (const id of changedIds(diff)) seeds.add(id);
    for (const row of [...draftItems(before), ...draftItems(draft)])
      if (row.isExternalCommitment) externalIds.add(row.workItemId);
  }
  const triggers: ExternalTrigger[] = [];
  if (targets.some((t) => t.diff.externalCommitments))
    triggers.push('commitments');
  if (
    [...seeds].some(
      (id) => externalIds.has(id) || tree.nodes.get(id)?.isExternalCommitment,
    )
  )
    triggers.push('external_items');
  if (marksExternal) triggers.push('applicant');
  return { seeds, triggers };
}
export async function analyzeImpact(
  q: Queryable,
  prepared: PreparedPayload,
  marksExternal: boolean,
) {
  const { tree, targets } = prepared;
  const { seeds, triggers } = changedItems(prepared, marksExternal);
  const groups = new Map<string, Affected[number]>();
  if (seeds.size) {
    const result = await q.execute<{
      scope_id: string;
      work_item_id: string;
      requires_confirmation: boolean;
      via: Affected[number]['items'][number]['via'];
    }>(sql`
      with recursive subtree(id) as (
        select unnest(${sql.param([...seeds])}::uuid[])
        union
        select w.id from work_items w join subtree s on w.parent_id = s.id
      ), reachable(id) as (
        select id from subtree
        union
        select d.downstream_id from dependencies d
        join reachable r on r.id = d.upstream_id where d.state <> 'cancelled'
      ), impacts as (
        select w.scope_id, w.id as work_item_id, 'dependency' as via
        from reachable r join work_items w on w.id = r.id
        union all
        select p.project_id, p.work_item_id,
          case when p.work_item_id = any(${sql.param([...tree.crossed])}::uuid[])
            then 'moved_reference' else 'reference' end
        from project_item_refs p join reachable r on r.id = p.work_item_id
      )
      select scope_id, work_item_id, via,
        via='dependency' and s.status not in ('closed','cancelled') as requires_confirmation
      from impacts join scopes s on s.id=impacts.scope_id
      where not (scope_id = any(${sql.param(targets.map((t) => t.scopeId))}::uuid[]))
      order by scope_id, work_item_id, via`);
    for (const row of result.rows) {
      const group = groups.get(row.scope_id) ?? {
        scopeId: row.scope_id,
        requiresConfirmation: false,
        items: [],
      };
      group.requiresConfirmation ||= row.requires_confirmation;
      group.items.push({ workItemId: row.work_item_id, via: row.via });
      groups.set(group.scopeId, group);
    }
  }
  return {
    targets,
    affected: [...groups.values()],
    externalTriggers: triggers,
  };
}
export async function computeAffected(
  q: Queryable,
  payload: ChangePayload,
): Promise<Affected> {
  return (await analyzeImpact(q, await preparePayload(q, payload), false))
    .affected;
}
export async function externalTriggers(
  q: Queryable,
  payload: ChangePayload,
  marksExternal: boolean,
): Promise<ExternalTrigger[]> {
  return changedItems(await preparePayload(q, payload), marksExternal).triggers;
}
