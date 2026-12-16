import { and, asc, eq, inArray, ne, or, sql } from 'drizzle-orm';
import { externalExcludedScopeIds } from '../../core/agent/flags.js';
import type { AgentInput } from '../../core/agent/run.js';
import type { Actor } from '../../core/authz.js';
import { addDays, todayInShanghai } from '../../core/calendar.js';
import type { Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { associatedScopes } from '../aiSummary/shared.js';
import { dependencies } from '../dependencies/schema.js';
import { users } from '../org/schema.js';
import { itemScopes } from '../qa/sourceScopes.js';
import { workRecords } from '../records/schema.js';
import { recordScopeId, visibleRecordsWhere } from '../records/visibility.js';
import { resolvedRiskLinks } from '../risks/links.js';
import { visibleRisksWhere } from '../risks/rules.js';
import { riskItemLinks, riskItems } from '../risks/schema.js';
import { ancestry, history } from '../risks/service.js';
import { scopes } from '../scopes/schema.js';
import { readableItems } from '../summary/service.js';
import { workItems } from '../workitems/schema.js';
import {
  analysesUsedToday,
  analysisDailyLimit,
  riskQuotaReached,
} from './quota.js';
import { recordBody, type ScanData } from './scanInput.js';
import {
  ANALYSIS_RECORD_WORKDAYS,
  type Counterpart,
  counterparts,
  OPAQUE_COUNTERPART,
  workdaysBefore,
} from './sources.js';

type RiskFields = {
  id: string;
  kind: string;
  title: string;
  level: string;
  status: string;
};
type AnalysisItem = ScanData['items'][number];
type DownstreamItem =
  | Counterpart
  | (Omit<AnalysisItem, 'type'> & { scopeName: string });
export type AnalysisData = {
  risk: RiskFields & {
    impact: string;
    response: string;
    closeResult: string | null;
    history: { at: string; action: string; status?: string; level?: string }[];
  };
  items: (AnalysisItem & { relation: 'linked' | 'ancestor' | 'child' })[];
  downstream: { upstreamItemId: string; item: DownstreamItem }[];
  records: Omit<ScanData['records'][number], 'newest'>[];
  otherRisks: RiskFields[];
};
const riskFields = {
  id: riskItems.id,
  kind: riskItems.kind,
  title: riskItems.title,
  level: riskItems.level,
  status: riskItems.status,
};
const itemFields = {
  id: workItems.id,
  title: workItems.title,
  ownerName: users.displayName,
  status: workItems.status,
  plannedDue: workItems.plannedDue,
};

export function analysisSourceSets(data: AnalysisData) {
  const evidence = new Set([
    data.risk.id,
    ...data.items.map((i) => i.id),
    ...data.records.map((r) => r.id),
    ...data.otherRisks.map((r) => r.id),
  ]);
  const affectable = new Set(data.items.map((i) => i.id));
  for (const { item } of data.downstream) {
    affectable.add(item.id);
    if ('scopeName' in item) evidence.add(item.id);
  }
  return { evidence, affectable };
}

const redactedRiskTitle = '关联了关闭外发项目的事项';

// 显式关联和可读来源日报共用一组目标；正文外发还需核对不可读来源的归属。
export async function analysisLinks(
  q: Queryable,
  actor: Actor,
  riskItemId: string,
) {
  const links = resolvedRiskLinks(q);
  const targets = await q
    .select({ scopeId: recordScopeId, workItemId: workRecords.workItemId })
    .from(workRecords)
    .where(
      and(
        eq(workRecords.riskItemId, riskItemId),
        await visibleRecordsWhere(q, actor),
      ),
    )
    .union(
      q
        .select({ scopeId: links.scopeId, workItemId: links.workItemId })
        .from(links)
        .where(eq(links.riskItemId, riskItemId)),
    );
  return {
    scopeIds: new Set(targets.flatMap((t) => (t.scopeId ? [t.scopeId] : []))),
    workItemIds: targets.flatMap((t) => (t.workItemId ? [t.workItemId] : [])),
  };
}
async function readHistory(q: Queryable, actor: Actor, id: string) {
  const events: AnalysisData['risk']['history'] = [];
  let cursor: string | undefined;
  do {
    const page = await history(q, actor, { id, cursor, limit: 100 });
    for (const e of page.items)
      events.push({
        at: e.createdAt.toISOString(),
        action: e.action,
        ...(typeof e.after?.status === 'string'
          ? { status: e.after.status }
          : {}),
        ...(typeof e.after?.level === 'string' ? { level: e.after.level } : {}),
      });
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return events;
}
type Allowed = (scopeIds: Iterable<string> | undefined) => boolean;
async function relatedItems(
  q: Queryable,
  actor: Actor,
  workItemIds: string[],
  allowed: Allowed,
) {
  const readable = await readableItems(q, actor);
  const linked = await q
    .select({ id: workItems.id })
    .from(workItems)
    .where(and(inArray(workItems.id, workItemIds), readable));
  const scopeIds = await itemScopes(
    q,
    linked.map((i) => i.id),
  );
  const seeds = linked
    .map((i) => i.id)
    .filter((id) => allowed(scopeIds.get(id)));
  if (!seeds.length) return [];
  const children = await q.execute<{
    id: string;
  }>(sql`with recursive children as (
 select id from work_items where ${inArray(sql`parent_id`, seeds)}
 union select w.id from work_items w join children c on w.parent_id=c.id
 ) select id from children`);
  const relation = new Map<string, AnalysisData['items'][number]['relation']>();
  for (const row of children.rows) relation.set(row.id, 'child');
  for (const row of await ancestry(q, seeds)) relation.set(row.id, 'ancestor');
  for (const id of seeds) relation.set(id, 'linked');
  const rows = await q
    .select({ ...itemFields, type: workItems.type })
    .from(workItems)
    .innerJoin(users, eq(users.id, workItems.ownerId))
    .where(and(inArray(workItems.id, [...relation.keys()]), readable))
    .orderBy(asc(workItems.id));
  const byItem = await itemScopes(
    q,
    rows.map((r) => r.id),
  );
  return rows
    .filter((r) => allowed(byItem.get(r.id)))
    .map((r) => ({ ...r, relation: relation.get(r.id) ?? 'linked' }));
}
async function downstreamItems(
  q: Queryable,
  actor: Actor,
  ids: string[],
  allowed: Allowed,
) {
  const edges = await q
    .select({
      upstreamItemId: dependencies.upstreamId,
      down: dependencies.downstreamId,
    })
    .from(dependencies)
    .where(
      and(
        inArray(dependencies.upstreamId, ids),
        eq(dependencies.state, 'unmet'),
      ),
    )
    .orderBy(asc(dependencies.id));
  const downstreamIds = [...new Set(edges.map((e) => e.down))];
  const byItem = await itemScopes(q, downstreamIds);
  const permitted = downstreamIds.filter((id) => allowed(byItem.get(id)));
  const readable = await q
    .select({ ...itemFields, scopeName: scopes.name })
    .from(workItems)
    .innerJoin(users, eq(users.id, workItems.ownerId))
    .innerJoin(scopes, eq(scopes.id, workItems.scopeId))
    .where(
      and(inArray(workItems.id, permitted), await readableItems(q, actor)),
    );
  const full = new Map(readable.map((item) => [item.id, item]));
  const { refs } = await counterparts(
    q,
    permitted.filter((id) => !full.has(id)),
  );
  const items = new Map<string, DownstreamItem>([...refs, ...full]);
  for (const id of downstreamIds)
    if (!items.has(id)) items.set(id, { id, title: OPAQUE_COUNTERPART });
  return edges.flatMap(({ upstreamItemId, down }) => {
    const item = items.get(down);
    return item ? [{ upstreamItemId, item }] : [];
  });
}
async function relatedSources(
  q: Queryable,
  actor: Actor,
  riskItemId: string,
  ids: string[],
  date: string,
  allowed: Allowed,
) {
  const days = [];
  // 按需分析包含当天已提交的日报，按上海工作日历取最近十个工作日。
  let day = addDays(date, 1);
  for (let n = 0; n < ANALYSIS_RECORD_WORKDAYS; n++) {
    day = await workdaysBefore(q, day, 1);
    days.push(day);
  }
  const records = await q
    .select({
      id: workRecords.id,
      workDate: workRecords.workDate,
      ownerName: users.displayName,
      workItemId: workRecords.workItemId,
      riskItemId: workRecords.riskItemId,
      body: recordBody,
    })
    .from(workRecords)
    .innerJoin(users, eq(users.id, workRecords.ownerId))
    .where(
      and(
        inArray(workRecords.workItemId, ids),
        inArray(workRecords.workDate, days),
        await visibleRecordsWhere(q, actor),
      ),
    )
    .orderBy(asc(workRecords.workDate), asc(workRecords.id));
  const otherRisks = await q
    .select(riskFields)
    .from(riskItems)
    .where(
      and(
        ne(riskItems.id, riskItemId),
        ne(riskItems.status, 'closed'),
        await visibleRisksWhere(q, actor),
        or(
          inArray(
            riskItems.id,
            q
              .select({ id: riskItemLinks.riskItemId })
              .from(riskItemLinks)
              .where(inArray(riskItemLinks.workItemId, ids)),
          ),
          inArray(
            riskItems.id,
            q
              .select({ id: workRecords.riskItemId })
              .from(workRecords)
              .where(
                and(
                  inArray(workRecords.workItemId, ids),
                  await visibleRecordsWhere(q, actor),
                ),
              ),
          ),
        ),
      ),
    )
    .orderBy(asc(riskItems.id));
  const associated = await associatedScopes(
    q,
    records.map((r) => r.id),
    [
      ...otherRisks.map((r) => r.id),
      ...records.flatMap((r) => (r.riskItemId ? [r.riskItemId] : [])),
    ],
  );
  return {
    records: records
      .filter((r) => allowed(associated.records.get(r.id)))
      .map(({ riskItemId: _, ...r }) => r),
    otherRisks: otherRisks.map((r) =>
      allowed(associated.risks.get(r.id))
        ? r
        : { ...r, title: redactedRiskTitle },
    ),
  };
}
export async function loadAnalysisInput(
  q: Queryable,
  actor: Actor,
  riskItemId: string,
  now = new Date(),
  quotaAt = now,
): Promise<AgentInput<AnalysisData>> {
  const [risk] = await q
    .select({
      ...riskFields,
      impact: riskItems.impact,
      response: riskItems.response,
      closeResult: riskItems.closeResult,
    })
    .from(riskItems)
    .where(
      and(eq(riskItems.id, riskItemId), await visibleRisksWhere(q, actor)),
    );
  if (!risk) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  const data: AnalysisData = {
    risk: { ...risk, history: [] },
    items: [],
    downstream: [],
    records: [],
    otherRisks: [],
  };
  const excluded = await externalExcludedScopeIds(q);
  const omitted = new Set<string>();
  function allowed(ids: Iterable<string> | undefined) {
    let ok = true;
    for (const id of ids ?? []) {
      if (excluded.has(id)) {
        omitted.add(id);
        ok = false;
      }
    }
    return ok;
  }
  const { scopeIds, workItemIds } = await analysisLinks(q, actor, riskItemId);
  const { risks } = await associatedScopes(q, [], [riskItemId]);
  const includeText = allowed(risks.get(riskItemId));
  if (!includeText)
    data.risk = {
      ...risk,
      title: redactedRiskTitle,
      impact: '',
      response: '',
      closeResult: '',
      history: [],
    };
  const empty = {
    data,
    sourceIds: [risk.id],
    excludedScopeCount: omitted.size,
  };
  if (scopeIds.size && [...scopeIds].every((id) => excluded.has(id)))
    return { ...empty, skipReason: 'scope_external_disabled' };
  if (
    (await analysesUsedToday(q, actor.userId, quotaAt)) >=
    (await analysisDailyLimit(q))
  )
    return { ...empty, skipReason: 'daily_limit' };
  if (await riskQuotaReached(q, quotaAt))
    return { ...empty, skipReason: 'quota_exhausted' };
  if (includeText) data.risk.history = await readHistory(q, actor, risk.id);
  data.items = await relatedItems(q, actor, workItemIds, allowed);
  const ids = data.items.map((i) => i.id);
  if (ids.length) {
    data.downstream = await downstreamItems(q, actor, ids, allowed);
    Object.assign(
      data,
      await relatedSources(
        q,
        actor,
        risk.id,
        ids,
        todayInShanghai(now),
        allowed,
      ),
    );
  }
  const { evidence, affectable } = analysisSourceSets(data);
  return {
    data,
    sourceIds: [...new Set([...evidence, ...affectable])].sort(),
    excludedScopeCount: omitted.size,
  };
}
