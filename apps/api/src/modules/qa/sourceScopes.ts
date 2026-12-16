import { eq, inArray } from 'drizzle-orm';
import type { Queryable } from '../../core/db.js';
import { associatedScopes, workItemProjectRefs } from '../aiSummary/shared.js';
import { assets } from '../assets/schema.js';
import { capabilityEvidence } from '../capabilities/schema.js';
import {
  changeDownstream,
  changeRequests,
  changeTargets,
} from '../changes/schema.js';
import { workRecords } from '../records/schema.js';
import { workItems } from '../workitems/schema.js';

// 归属元数据只用于裁剪，不将查询到的额外字段加入页面投影。
export async function itemScopes(q: Queryable, ids: string[]) {
  const grouped = new Map<string, string[]>();
  if (!ids.length) return grouped;
  const owned = await q
    .select({ id: workItems.id, scopeId: workItems.scopeId })
    .from(workItems)
    .where(inArray(workItems.id, ids));
  for (const item of owned) grouped.set(item.id, [item.scopeId]);
  for (const ref of await workItemProjectRefs(q, ids))
    grouped.get(ref.item_id)?.push(ref.scope_id);
  return grouped;
}

// 申请标题、原因、商务确认等属于整份申请。目标和下游则可独立裁剪。
export async function changeScopes(q: Queryable, ids: string[]) {
  const result = new Map<string, string[]>();
  if (!ids.length) return result;
  for (const side of [changeTargets, changeDownstream]) {
    const rows = await q
      .select({ id: changeRequests.id, scopeId: side.scopeId })
      .from(changeRequests)
      .innerJoin(side, eq(side.revisionId, changeRequests.currentRevisionId))
      .where(inArray(changeRequests.id, ids));
    for (const row of rows) {
      const scopes = result.get(row.id) ?? [];
      scopes.push(row.scopeId);
      result.set(row.id, scopes);
    }
  }
  return result;
}
// 正式描述可源于多个项目，页面可能已经隐去某个来源。只补查归属元数据。
async function evidenceScopes(q: Queryable, ids: string[]) {
  const items = await itemScopes(q, ids);
  if (!ids.length) return items;
  const records = await q
    .select({ id: workRecords.id, riskId: workRecords.riskItemId })
    .from(workRecords)
    .where(inArray(workRecords.id, ids));
  const associated = await associatedScopes(
    q,
    records.map((r) => r.id),
    records.flatMap((r) => (r.riskId ? [r.riskId] : [])),
  );
  for (const r of records) {
    const scopes = associated.records.get(r.id);
    if (scopes?.size) items.set(r.id, [...scopes]);
    else items.delete(r.id);
  }
  return items;
}
export async function capabilityScopes(q: Queryable, ids: string[]) {
  const sources = await q
    .select()
    .from(capabilityEvidence)
    .where(inArray(capabilityEvidence.capabilityId, ids));
  const scopes = await evidenceScopes(
    q,
    sources.map((s) => s.sourceId),
  );
  const result = new Map(ids.map((id) => [id, [] as string[]]));
  for (const s of sources) {
    const source = scopes.get(s.sourceId);
    if (source) result.get(s.capabilityId)?.push(...source);
    else result.delete(s.capabilityId);
  }
  return result;
}
export async function assetScopes(q: Queryable, assetIds: string[]) {
  const origins = await q
    .select({
      id: assets.id,
      scopeId: assets.sourceScopeId,
      workItemId: assets.sourceWorkItemId,
      evidenceIds: assets.evidenceIds,
    })
    .from(assets)
    .where(inArray(assets.id, assetIds));
  const sources = await evidenceScopes(
    q,
    origins.flatMap((o) => [
      ...o.evidenceIds,
      ...(o.workItemId ? [o.workItemId] : []),
    ]),
  );
  const result = new Map<string, string[]>();
  for (const origin of origins) {
    const ids = [
      ...origin.evidenceIds,
      ...(origin.workItemId ? [origin.workItemId] : []),
    ];
    if (ids.some((id) => !sources.has(id))) continue;
    const scopeIds = [
      ...(origin.scopeId ? [origin.scopeId] : []),
      ...ids.flatMap((id) => sources.get(id) ?? []),
    ];
    result.set(origin.id, scopeIds);
  }
  return result;
}
