import { and, inArray } from 'drizzle-orm';
import type { Actor } from '../../core/authz.js';
import type { Queryable } from '../../core/db.js';
import { associatedScopes } from '../aiSummary/shared.js';
import { assets } from '../assets/schema.js';
import { capabilities } from '../capabilities/schema.js';
import { users } from '../org/schema.js';
import { workRecords } from '../records/schema.js';
import { visibleRecordsWhere } from '../records/visibility.js';
import { visibleScopesWhere } from '../scopes/rules.js';
import { scopes } from '../scopes/schema.js';
import { canReadItem } from '../workitems/rules.js';
import { workItems } from '../workitems/schema.js';

export async function readableScopeNames(q: Queryable, actor: Actor) {
  const rows = await q
    .select({ id: scopes.id, name: scopes.name })
    .from(scopes)
    .where(await visibleScopesWhere(q, actor));
  return new Map(rows.map((s) => [s.id, s.name]));
}

// 运行记录中的 ID 同时用于核对引用（成员、正式库 ID）和原始资料。
// 历史阅读不依赖在职名单、是否还有工时或今天的外发开关；无法解析的 ID 关闭整版。
export async function canReadDraftSources(
  q: Queryable,
  actor: Actor,
  ids: string[],
  scopeNames: Map<string, string>,
) {
  if (!ids.length) return false;
  const known = new Set<string>();
  const projects = await q
    .select({ id: scopes.id })
    .from(scopes)
    .where(inArray(scopes.id, ids));
  for (const s of projects) {
    if (!scopeNames.has(s.id)) return false;
    known.add(s.id);
  }
  const items = await q
    .select({ id: workItems.id, scope: workItems.scopeId })
    .from(workItems)
    .where(inArray(workItems.id, ids));
  for (const i of items) {
    if (!scopeNames.has(i.scope) && !(await canReadItem(i.id)(q, actor)))
      return false;
    known.add(i.id);
  }
  const records = await q
    .select({ id: workRecords.id, risk: workRecords.riskItemId })
    .from(workRecords)
    .where(inArray(workRecords.id, ids));
  if (records.length) {
    const recordIds = records.map((r) => r.id);
    const visible = await q
      .select({ id: workRecords.id })
      .from(workRecords)
      .where(
        and(
          inArray(workRecords.id, recordIds),
          await visibleRecordsWhere(q, actor),
        ),
      );
    if (visible.length !== records.length) return false;
    const links = await associatedScopes(
      q,
      recordIds,
      records.flatMap((r) => (r.risk ? [r.risk] : [])),
    );
    for (const r of records) {
      if (
        [...(links.records.get(r.id) ?? [])].some((id) => !scopeNames.has(id))
      )
        return false;
      known.add(r.id);
    }
  }
  const other = ids.filter((id) => !known.has(id));
  if (!other.length) return true;
  const catalogIds = await q
    .select({ id: users.id })
    .from(users)
    .where(inArray(users.id, other))
    .union(
      q
        .select({ id: capabilities.id })
        .from(capabilities)
        .where(inArray(capabilities.id, other)),
    )
    .union(
      q.select({ id: assets.id }).from(assets).where(inArray(assets.id, other)),
    );
  return catalogIds.length === new Set(other).size;
}
