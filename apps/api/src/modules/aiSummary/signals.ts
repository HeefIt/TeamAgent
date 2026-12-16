import { createHash } from 'node:crypto';
import { and, inArray, sql } from 'drizzle-orm';
import type { Actor } from '../../core/authz.js';
import { nextWorkday } from '../../core/calendar.js';
import type { Queryable } from '../../core/db.js';
import { externalTasks } from '../quadrant/service.js';
import { visibleRisksWhere } from '../risks/rules.js';
import { riskItemLinks, riskItems } from '../risks/schema.js';
import { visibleScopesWhere } from '../scopes/rules.js';
import { scopes } from '../scopes/schema.js';
import { readableItems, type SummaryRecord } from '../summary/service.js';
import { workItems } from '../workitems/schema.js';
import type { RelatedSources } from './schema.js';

export const MILESTONE_WORKDAYS = 3;
export const hiddenScopeTitle = '无权查看的项目';

export async function summaryScopes(
  q: Queryable,
  ids: string[],
  audience: Actor,
  viewer?: Actor,
) {
  const visible = and(
    await visibleScopesWhere(q, audience),
    viewer && (await visibleScopesWhere(q, viewer)),
  );
  // 名称快照只在服务端用于历史脱敏，模型投影须使用 visible。
  return q
    .select({
      id: scopes.id,
      name: scopes.name,
      visible: sql<boolean>`${visible}`,
    })
    .from(scopes)
    .where(inArray(scopes.id, ids));
}

export async function recordSignals(
  q: Queryable,
  records: SummaryRecord[],
  groupScopeIds: string[],
  issues: { id: string; level: string; inPeriod: boolean }[],
  audience: Actor,
  initiator: Actor | undefined,
  excluded: Set<string>,
  excludedInView: Set<string>,
  date: string,
) {
  const scopeRows = await summaryScopes(q, groupScopeIds, audience, initiator);
  const scopeNames = new Map(
    scopeRows
      .filter((scope) => scope.visible)
      .map((scope) => [scope.id, scope.name]),
  );
  const canRead = and(
    await readableItems(q, audience),
    initiator && (await readableItems(q, initiator)),
  );
  const items = await q
    .select({
      id: workItems.id,
      title: workItems.title,
      isExternalCommitment: workItems.isExternalCommitment,
    })
    .from(workItems)
    .where(
      and(
        inArray(
          workItems.id,
          records.flatMap((r) => (r.workItemId ? [r.workItemId] : [])),
        ),
        canRead,
      ),
    );
  const byId = new Map(items.map((i) => [i.id, i]));
  // 精确项目引用只授权一个节点，所属里程碑须独立检查可读和外发权限。
  const ancestors = (
    await q.execute<{ item_id: string; milestone_id: string }>(sql`
    with recursive ancestors(item_id, id, parent_id, type) as (
      select id, id, parent_id, type from work_items where ${inArray(workItems.id, [...byId.keys()])}
      union select a.item_id, w.id, w.parent_id, w.type from ancestors a
      join work_items w on w.id=a.parent_id where a.type <> 'milestone'
    ) select item_id, id as milestone_id from ancestors where type='milestone'`)
  ).rows;
  const milestoneIds = [...new Set(ancestors.map((a) => a.milestone_id))];
  const milestones = await q
    .select({
      id: workItems.id,
      scopeId: workItems.scopeId,
      due: workItems.plannedDue,
      status: workItems.status,
    })
    .from(workItems)
    .where(and(inArray(workItems.id, milestoneIds), canRead));
  const access = await externalTasks(q, milestones, excluded);
  for (const id of access.blocked) excludedInView.add(id);
  let dueEnd = date;
  if (milestones.length)
    for (let i = 0; i < MILESTONE_WORKDAYS; i++)
      dueEnd = await nextWorkday(q, dueEnd);
  const visibleMilestones = new Map(
    milestones.filter((m) => access.allowed.has(m.id)).map((m) => [m.id, m]),
  );
  const milestoneByItem = new Map(
    ancestors.map((a) => [a.item_id, visibleMilestones.get(a.milestone_id)]),
  );
  const levels = new Map(issues.map((i) => [i.id, i.level]));
  const linkedIssues = await q
    .select({
      itemId: riskItemLinks.workItemId,
      riskId: riskItemLinks.riskItemId,
    })
    .from(riskItemLinks)
    .where(
      and(
        inArray(riskItemLinks.workItemId, [...byId.keys()]),
        inArray(
          riskItemLinks.riskItemId,
          issues.filter((r) => r.inPeriod && r.level !== 'L1').map((r) => r.id),
        ),
      ),
    );
  const risksByItem = new Map<string, string[]>();
  for (const { itemId, riskId } of linkedIssues) {
    if (itemId) {
      const ids = risksByItem.get(itemId) ?? [];
      ids.push(riskId);
      risksByItem.set(itemId, ids);
    }
  }
  const related = new Map<string, RelatedSources>();
  const fingerprint = createHash('sha256');
  const groupIds = new Map<string, string>();
  const byRecord = new Map(
    [...records]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((r) => {
        const item = r.workItemId ? byId.get(r.workItemId) : undefined;
        const milestone = item && milestoneByItem.get(item.id);
        const milestoneDueSoon = milestone
          ? !['done', 'cancelled'].includes(milestone.status) &&
            milestone.due !== null &&
            milestone.due >= date &&
            milestone.due <= dueEnd
          : null;
        const riskIds = [
          ...new Set([
            ...(item ? (risksByItem.get(item.id) ?? []) : []),
            ...(r.riskItemId && levels.has(r.riskItemId) ? [r.riskItemId] : []),
          ]),
        ].sort();
        const riskLevels = [
          ...new Set(
            riskIds
              .map((id) => levels.get(id))
              .filter((level) => level === 'L2' || level === 'L3'),
          ),
        ].sort();
        const scopeName = r.scopeId
          ? (scopeNames.get(r.scopeId) ?? null)
          : null;
        const scopeIds = [
          ...new Set(
            [r.scopeId, milestone?.scopeId].filter((id): id is string => !!id),
          ),
        ];
        related.set(r.id, {
          scopeIds,
          workItemIds: [
            ...new Set(
              [item?.id, milestone?.id].filter((id): id is string => !!id),
            ),
          ],
          riskIds,
        });
        fingerprint.update(
          JSON.stringify([
            r.id,
            r.scopeId,
            scopeName,
            item ?? null,
            milestone ?? null,
            milestoneDueSoon,
            riskIds.map((id) => [id, levels.get(id)]),
          ]),
        );
        if (r.scopeId && !groupIds.has(r.scopeId))
          groupIds.set(r.scopeId, r.id);
        return [
          r.id,
          {
            scopeId: r.scopeId ? (groupIds.get(r.scopeId) ?? null) : null,
            scopeName,
            workItemTitle: item?.title ?? null,
            isExternalCommitment: item?.isExternalCommitment ?? null,
            milestoneDueSoon,
            riskLevels,
          },
        ];
      }),
  );
  return {
    forRecord(r: SummaryRecord) {
      const signal = byRecord.get(r.id);
      if (!signal) throw new Error('缺少记录信号');
      return signal;
    },
    related,
    fingerprint: fingerprint.digest('hex'),
    visibleScopeNames: scopeNames,
    sourceScopeNames: Object.fromEntries(
      scopeRows.map((scope) => [scope.id, scope.name]),
    ),
  };
}

// 对实际用于分组的归属也留快照：移动计划的工作项不会更新计划的时间戳。
export function fingerprintWithGroupScopes(
  snapshot: {
    signalFingerprint: string;
    groupScopes: ReadonlyMap<string, readonly string[]>;
    visibleScopeNames: ReadonlyMap<string, string>;
  },
  groups: { citations: string[] }[],
) {
  const hash = createHash('sha256').update(snapshot.signalFingerprint);
  for (const id of [...new Set(groups.flatMap((g) => g.citations))].sort()) {
    const scopes = [...(snapshot.groupScopes.get(id) ?? [])]
      .sort()
      .map((scopeId) => [
        scopeId,
        snapshot.visibleScopeNames.get(scopeId) ?? null,
      ]);
    hash.update(JSON.stringify([id, scopes]));
  }
  return `v2:${hash.digest('hex')}`;
}

// 批量按对象类型复核。关联 ID 只保存在服务器端，不能随摘要发给查看者。
export async function readableSignalSources(
  q: Queryable,
  entries: RelatedSources[],
  audience: Actor,
  viewer: Actor,
) {
  const ids = (key: 'workItemIds' | 'riskIds' | 'scopeIds') => [
    ...new Set(entries.flatMap((e) => e[key])),
  ];
  const itemIds = ids('workItemIds');
  const riskIds = ids('riskIds');
  const scopeIds = ids('scopeIds');
  const items = itemIds.length
    ? await q
        .select({ id: workItems.id })
        .from(workItems)
        .where(
          and(
            inArray(workItems.id, itemIds),
            await readableItems(q, audience),
            await readableItems(q, viewer),
          ),
        )
    : [];
  const risks = riskIds.length
    ? await q
        .select({ id: riskItems.id })
        .from(riskItems)
        .where(
          and(
            inArray(riskItems.id, riskIds),
            await visibleRisksWhere(q, audience),
            await visibleRisksWhere(q, viewer),
          ),
        )
    : [];
  const visibleScopes = scopeIds.length
    ? (await summaryScopes(q, scopeIds, audience, viewer)).filter(
        (s) => s.visible,
      )
    : [];
  const work = new Set(items.map((i) => i.id));
  const risk = new Set(risks.map((i) => i.id));
  const scope = new Set(visibleScopes.map((i) => i.id));
  return (sources: RelatedSources) =>
    sources.workItemIds.every((id) => work.has(id)) &&
    sources.riskIds.every((id) => risk.has(id)) &&
    sources.scopeIds.every((id) => scope.has(id));
}
