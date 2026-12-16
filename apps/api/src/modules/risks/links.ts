import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Actor } from '../../core/authz.js';
import { todayInShanghai } from '../../core/calendar.js';
import type { Queryable } from '../../core/db.js';
import { projectDeliveries, releasePublications } from '../delivery/schema.js';
import { closures } from '../milestones/schema.js';
import { visibleScopesWhere } from '../scopes/rules.js';
import { scopes } from '../scopes/schema.js';
import { workItems } from '../workitems/schema.js';
import { visibleRisksWhere } from './rules.js';
import { riskItemLinks, riskItems } from './schema.js';

// 工作项关联只存 work_item_id；实时归属统一在这里从工作项取得。
// 外键及恰好一个目标的 CHECK 保证计算出的 scope_id 非空。
const currentScopeId = sql<string>`coalesce(${workItems.scopeId}, ${riskItemLinks.scopeId})`;
export function resolvedRiskLinks(q: Queryable) {
  return q
    .select({
      id: riskItemLinks.id,
      version: riskItemLinks.version,
      riskItemId: riskItemLinks.riskItemId,
      workItemId: riskItemLinks.workItemId,
      scopeId: currentScopeId.as('scope_id'),
    })
    .from(riskItemLinks)
    .leftJoin(workItems, eq(workItems.id, riskItemLinks.workItemId))
    .as('resolved_risk_links');
}

// 历史和幂等回执只存通用标签。具体名称和日期仅在详情读取时按当前范围权限生成。
export async function detailRiskLinks(
  q: Queryable,
  riskId: string,
  reader?: Actor,
) {
  const links = riskItemLinks;
  const rows = await q
    .select({
      id: links.id,
      version: links.version,
      scopeId: currentScopeId,
      workItemId: links.workItemId,
      milestoneClosureId: links.milestoneClosureId,
      releasePublicationId: links.releasePublicationId,
      projectDeliveryId: links.projectDeliveryId,
      scopeName: scopes.name,
      itemTitle: workItems.title,
      closedAt: closures.closedAt,
      publishedAt: releasePublications.createdAt,
      deliveredAt: projectDeliveries.createdAt,
    })
    .from(links)
    .leftJoin(workItems, eq(workItems.id, links.workItemId))
    .leftJoin(
      scopes,
      and(
        eq(scopes.id, currentScopeId),
        reader ? await visibleScopesWhere(q, reader) : sql`false`,
      ),
    )
    .leftJoin(closures, eq(closures.id, links.milestoneClosureId))
    .leftJoin(
      releasePublications,
      eq(releasePublications.id, links.releasePublicationId),
    )
    .leftJoin(
      projectDeliveries,
      eq(projectDeliveries.id, links.projectDeliveryId),
    )
    .where(eq(links.riskItemId, riskId))
    .orderBy(asc(links.id));
  return rows.map((row) => {
    const { id, version, scopeId, workItemId, scopeName } = row;
    const base = { id, version, scopeId, workItemId };
    const canOpenOrigin = scopeName !== null;
    if (row.milestoneClosureId && row.closedAt)
      return {
        ...base,
        canOpenOrigin,
        origin: {
          kind: 'milestone_closure' as const,
          id: row.milestoneClosureId,
          label: canOpenOrigin
            ? `里程碑${row.itemTitle}的关闭记录，${todayInShanghai(row.closedAt)}`
            : '一条关闭记录',
        },
      };
    if (row.releasePublicationId && row.publishedAt)
      return {
        ...base,
        canOpenOrigin,
        origin: {
          kind: 'release_publication' as const,
          id: row.releasePublicationId,
          label: canOpenOrigin
            ? `版本${scopeName}的发布记录，${todayInShanghai(row.publishedAt)}`
            : '一条发布记录',
        },
      };
    if (row.projectDeliveryId && row.deliveredAt)
      return {
        ...base,
        canOpenOrigin,
        origin: {
          kind: 'project_delivery' as const,
          id: row.projectDeliveryId,
          label: canOpenOrigin
            ? `项目${scopeName}的交付记录，${todayInShanghai(row.deliveredAt)}`
            : '一条交付记录',
        },
      };
    return { ...base, canOpenOrigin: false, origin: null };
  });
}

export async function withLinkedRisks<T extends { id: string }>(
  q: Queryable,
  actor: Actor,
  key: 'milestoneClosureId' | 'releasePublicationId' | 'projectDeliveryId',
  records: T[],
) {
  const originId = riskItemLinks[key];
  const rows = records.length
    ? await q
        .select({
          originId,
          id: riskItems.id,
          title: riskItems.title,
          kind: riskItems.kind,
          level: riskItems.level,
          status: riskItems.status,
        })
        .from(riskItemLinks)
        .innerJoin(riskItems, eq(riskItems.id, riskItemLinks.riskItemId))
        .where(
          and(
            inArray(
              originId,
              records.map((r) => r.id),
            ),
            await visibleRisksWhere(q, actor),
          ),
        )
        .orderBy(asc(riskItems.createdAt), asc(riskItems.id))
    : [];
  const grouped = new Map<string, Omit<(typeof rows)[number], 'originId'>[]>();
  for (const { originId, ...risk } of rows) {
    if (!originId) continue;
    const group = grouped.get(originId);
    if (group) group.push(risk);
    else grouped.set(originId, [risk]);
  }
  return records.map((record) => ({
    ...record,
    linkedRisks: grouped.get(record.id) ?? [],
  }));
}
