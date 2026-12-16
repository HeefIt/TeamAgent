import { and, asc, between, desc, eq, inArray, ne, or, sql } from 'drizzle-orm';
import { aiEnabled, externalExcludedScopeIds } from '../../core/agent/flags.js';
import type { AgentInput } from '../../core/agent/run.js';
import { agentRuns } from '../../core/agent/schema.js';
import type { Actor } from '../../core/authz.js';
import { todayInShanghai } from '../../core/calendar.js';
import type { Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { normalizedUuid } from '../../core/uuid.js';
import { associatedScopes, audienceActor } from '../aiSummary/shared.js';
import { ALERT_MODEL_DAYS, type Alert, alerts } from '../alerts/schema.js';
import { closeDecisions, closeRequests } from '../milestones/schema.js';
import { closeSnapshot } from '../milestones/snapshot.js';
import { users } from '../org/schema.js';
import { itemScopes } from '../qa/sourceScopes.js';
import { workRecords } from '../records/schema.js';
import { recordScopeId, visibleRecordsWhere } from '../records/visibility.js';
import { resolvedRiskLinks } from '../risks/links.js';
import { visibleRisksWhere } from '../risks/rules.js';
import { riskItems } from '../risks/schema.js';
import { hasOpenBlocker } from '../risks/service.js';
import {
  projectItemRefs,
  projectReleaseLinks,
  scopes,
} from '../scopes/schema.js';
import { agentSuggestions } from '../suggestions/schema.js';
import { workItems } from '../workitems/schema.js';
import { riskQuotaReached } from './quota.js';
import { riskScanStates } from './schema.js';
import {
  type Counterpart,
  canReadSources,
  counterparts,
  DUE_WORKDAYS,
  REJECTED_DAYS,
  SCAN_RECORD_WORKDAYS,
  workdaysAfter,
  workdaysBefore,
} from './sources.js';

type ScanItem = {
  id: string;
  type: string;
  title: string;
  ownerName: string;
  plannedDue: string | null;
  status: string;
};
type MilestoneCounts = {
  unmetConditions: number;
  undecidedRisks: number;
  blockingRisks: number;
};
type PeerItem = Omit<ScanItem, 'type'>;
export type ScanData = {
  date: string;
  scope: { id: string; kind: 'project' | 'release'; name: string };
  records: {
    id: string;
    workDate: string;
    newest: boolean;
    ownerName: string;
    workItemId: string | null;
    body: {
      done: string;
      progress: string;
      output: string;
      problem: string;
      help: string;
      next: string;
    };
  }[];
  risks: {
    id: string;
    kind: string;
    title: string;
    level: string;
    status: string;
    deferredUntil: string | null;
    handlerName: string;
    workItemIds: string[];
  }[];
  items: ScanItem[];
  alerts: (Pick<
    Alert,
    'scenario' | 'objectId' | 'origin' | 'stage' | 'level' | 'baseLevel'
  > & {
    facts: Record<string, string | number | boolean>;
    explained: boolean;
  })[];
  falseAlarms: (Pick<Alert, 'scenario' | 'objectId'> & { reason: string })[];
  dueItems: (ScanItem & {
    plannedDue: string;
    state: 'due' | 'overdue';
    milestone?: MilestoneCounts;
  })[];
  referencedItems: PeerItem[];
  upstream: {
    downstreamItemId: string;
    upstream: Counterpart | (PeerItem & { overdue: boolean });
  }[];
  downstream: { upstreamItemId: string; downstream: Counterpart | PeerItem }[];
  existing: {
    pendingTitles: string[];
    rejected: { title: string; reason: string }[];
  };
};

export function dueKeysOf(data: ScanData): string[] {
  return data.dueItems.map((item) => `${item.id}:${item.state}`);
}

export function scanSourceSets(data: ScanData) {
  const ownItems = new Set([...data.items, ...data.dueItems].map((i) => i.id));
  const evidence = new Set([
    ...ownItems,
    ...data.records.map((r) => r.id),
    ...data.risks.map((r) => r.id),
  ]);
  const affectable = new Set([
    ...ownItems,
    ...data.referencedItems.map((i) => i.id),
    ...data.upstream.map((row) => row.upstream.id),
    ...data.downstream.map((row) => row.downstream.id),
  ]);
  return { evidence, ownItems, affectable };
}

function riskInScope(q: Queryable, scopeId: string) {
  const links = resolvedRiskLinks(q);
  return sql`(exists (select 1 from ${links} where ${links.riskItemId} = ${riskItems.id} and ${links.scopeId} = ${scopeId})
    or exists (select 1 from ${workRecords} where ${workRecords.riskItemId} = ${riskItems.id} and ${recordScopeId} = ${scopeId}))`;
}

export async function scanChanged(
  q: Queryable,
  scopeId: string,
  dueKeys: string[],
  date = todayInShanghai(),
): Promise<boolean> {
  // 在数据库内比较水位，避免把 PG 微秒截成 JS 毫秒后误报变化。
  const since = riskScanStates.scannedAt;
  const lastScanDate = sql`(${agentRuns.params}->>'date')::date`;
  const [state] = await q
    .select({
      changed: sql<boolean>`(
    not (${riskScanStates.dueKeys} @> ${JSON.stringify(dueKeys)}::jsonb)
    or exists (select 1 from work_records where ${recordScopeId} = ${scopeId} and
      (updated_at > ${since} or (work_date >= ${lastScanDate} and work_date < ${date})))
    or exists (select 1 from risk_items where updated_at > ${since} and ${riskInScope(q, scopeId)})
    or exists (select 1 from work_items where updated_at > ${since} and scope_id = ${scopeId})
    or exists (select 1 from alerts where scope_id = ${scopeId} and origin = 'rule' and raised_at > ${since}
      and exists (select 1 from app_settings where key = 'ai_feature_alerts' and value = 'true'))
    or exists (select 1 from dependencies d
      join work_items u on u.id = d.upstream_id join work_items v on v.id = d.downstream_id
      where (u.scope_id = ${scopeId} and (d.updated_at > ${since} or v.updated_at > ${since}))
         or (v.scope_id = ${scopeId} and (d.updated_at > ${since} or u.updated_at > ${since})))
  )`,
    })
    .from(riskScanStates)
    .innerJoin(agentRuns, eq(agentRuns.id, riskScanStates.runId))
    .where(eq(riskScanStates.scopeId, scopeId));
  return state?.changed ?? true;
}

export async function milestoneCounts(
  q: Queryable,
  id: string,
  allowedRiskIds: ReadonlySet<string> | null,
): Promise<MilestoneCounts> {
  const { snapshot, hash } = await closeSnapshot(q, id);
  // 仅当前关闭申请、当前清单版本的验收签认能满足条件。
  const [decision] = snapshot.conditions.length
    ? await q
        .select({ results: closeDecisions.conditionResults })
        .from(closeRequests)
        .innerJoin(
          closeDecisions,
          and(
            eq(closeDecisions.requestId, closeRequests.id),
            eq(closeDecisions.snapshotVersion, closeRequests.snapshotVersion),
            eq(closeDecisions.snapshotHash, closeRequests.snapshotHash),
          ),
        )
        .where(
          and(
            eq(closeRequests.milestoneId, id),
            eq(closeRequests.state, 'pending'),
            eq(closeRequests.snapshotHash, hash),
            eq(closeDecisions.role, 'acceptance_owner'),
          ),
        )
        .orderBy(desc(closeDecisions.createdAt), desc(closeDecisions.id))
        .limit(1)
    : [];
  const met = new Set(
    decision?.results
      ?.filter((r) => r.result === 'met')
      .map((r) => r.conditionVersionId),
  );
  const risks = allowedRiskIds
    ? snapshot.risks.filter((r) => allowedRiskIds.has(r.id))
    : snapshot.risks;
  return {
    unmetConditions: snapshot.conditions.filter((c) => !met.has(c.versionId))
      .length,
    undecidedRisks: risks.filter((r) => r.blocksClosure === null).length,
    blockingRisks: risks.filter((r) => r.blocksClosure === true).length,
  };
}

const peerFields = {
  id: workItems.id,
  title: workItems.title,
  ownerName: users.displayName,
  plannedDue: workItems.plannedDue,
  status: workItems.status,
};

export const recordBody = {
  done: workRecords.doneText,
  progress: workRecords.progressText,
  output: workRecords.outputText,
  problem: workRecords.problemText,
  help: workRecords.helpText,
  next: workRecords.nextText,
};

async function recordsAndRisks(
  q: Queryable,
  actor: Actor,
  data: ScanData,
  excluded: Set<string>,
  excludedInView: Set<string>,
) {
  const scopeId = data.scope.id;
  const days: string[] = [];
  let day = data.date;
  for (let i = 0; i < SCAN_RECORD_WORKDAYS; i++) {
    day = await workdaysBefore(q, day, 1);
    days.push(day);
  }
  const records = await q
    .select({
      id: workRecords.id,
      ownerName: users.displayName,
      workDate: workRecords.workDate,
      workItemId: workRecords.workItemId,
      riskItemId: workRecords.riskItemId,
      body: recordBody,
    })
    .from(workRecords)
    .innerJoin(users, eq(users.id, workRecords.ownerId))
    .where(
      and(
        eq(recordScopeId, scopeId),
        inArray(workRecords.workDate, days),
        await visibleRecordsWhere(q, actor),
      ),
    )
    .orderBy(asc(workRecords.workDate), asc(workRecords.id));
  const risks = await q
    .select({
      id: riskItems.id,
      kind: riskItems.kind,
      title: riskItems.title,
      level: riskItems.level,
      status: riskItems.status,
      deferredUntil: riskItems.deferredUntil,
      handlerName: users.displayName,
    })
    .from(riskItems)
    .innerJoin(users, eq(users.id, riskItems.handlerId))
    .where(
      and(
        ne(riskItems.status, 'closed'),
        riskInScope(q, scopeId),
        await visibleRisksWhere(q, actor),
      ),
    )
    .orderBy(asc(riskItems.id));
  const riskIds = risks.map((r) => r.id);
  const associated = await associatedScopes(
    q,
    records.map((r) => r.id),
    [
      ...new Set([
        ...riskIds,
        ...records.flatMap((r) => (r.riskItemId ? [r.riskItemId] : [])),
      ]),
    ],
  );
  function allowed(ids?: Set<string>) {
    const blocked = [...(ids ?? [])].filter((id) => excluded.has(id));
    for (const id of blocked) excludedInView.add(id);
    return !blocked.length;
  }
  data.records = records
    .filter((r) => allowed(associated.records.get(r.id)))
    .map(({ riskItemId: _, ...record }) => ({
      ...record,
      newest: record.workDate === days[0],
    }));
  const links = resolvedRiskLinks(q);
  const linkedItems = await q
    .select({
      riskId: workRecords.riskItemId,
      itemId: workRecords.workItemId,
    })
    .from(workRecords)
    .where(
      and(inArray(workRecords.riskItemId, riskIds), eq(recordScopeId, scopeId)),
    )
    .union(
      q
        .select({ riskId: links.riskItemId, itemId: links.workItemId })
        .from(links)
        .where(
          and(inArray(links.riskItemId, riskIds), eq(links.scopeId, scopeId)),
        ),
    );
  const byRisk = new Map<string, string[]>();
  for (const { riskId, itemId } of linkedItems) {
    if (!riskId || !itemId) continue;
    const items = byRisk.get(riskId) ?? [];
    items.push(itemId);
    byRisk.set(riskId, items);
  }
  data.risks = risks
    .filter((r) => allowed(associated.risks.get(r.id)))
    .map((r) => ({ ...r, workItemIds: (byRisk.get(r.id) ?? []).sort() }));
}

async function referencedItems(
  q: Queryable,
  scopeId: string,
  excluded: Set<string>,
  excludedInView: Set<string>,
) {
  const rows = await q
    .select({ ...peerFields, releaseId: workItems.scopeId })
    .from(projectItemRefs)
    .innerJoin(workItems, eq(workItems.id, projectItemRefs.workItemId))
    .innerJoin(
      projectReleaseLinks,
      and(
        eq(projectReleaseLinks.projectId, projectItemRefs.projectId),
        eq(projectReleaseLinks.releaseId, workItems.scopeId),
      ),
    )
    .innerJoin(users, eq(users.id, workItems.ownerId))
    .where(eq(projectItemRefs.projectId, scopeId))
    .orderBy(asc(workItems.id));
  return rows.flatMap(({ releaseId, ...item }) => {
    if (!excluded.has(releaseId)) return [item];
    excludedInView.add(releaseId);
    return [];
  });
}

async function scanDependencies(
  q: Queryable,
  data: ScanData,
  own: Map<string, ScanItem>,
  excludedInView: Set<string>,
) {
  const { rows } = await q.execute<{
    up: string;
    down: string;
    overdue: boolean;
    cancelled: boolean;
    delayed: boolean;
  }>(sql`
    select u.id as up, d.id as down,
      coalesce(u.planned_due < ${data.date} and u.status not in ('done','cancelled'), false) as overdue,
      u.status = 'cancelled' as cancelled,
      (d.scope_id = ${data.scope.id} and u.status not in ('done','cancelled') and coalesce((
        select e.after->>'plannedDue' = u.planned_due::text and e.before->>'plannedDue' < e.after->>'plannedDue'
        from audit_events e where e.object_type = 'work_item' and e.object_id = u.id and e.action = 'workItem.update'
          and e.before->>'plannedDue' is distinct from e.after->>'plannedDue'
        order by e.created_at desc, e.id desc limit 1
      ), false)) as delayed
    from dependencies dep join work_items u on u.id = dep.upstream_id join work_items d on d.id = dep.downstream_id
    where dep.state = 'unmet' and (u.scope_id = ${data.scope.id} or d.scope_id = ${data.scope.id})
    order by dep.id`);
  const localUnmet = new Map<string, number>();
  const incoming = [];
  const blocked = new Map<string, boolean>();
  for (const row of rows) {
    if (!own.has(row.down)) continue;
    if (own.has(row.up))
      localUnmet.set(row.down, (localUnmet.get(row.down) ?? 0) + 1);
    if (!row.overdue && !row.cancelled && !row.delayed) {
      if (!blocked.has(row.up))
        blocked.set(row.up, await hasOpenBlocker(q, row.up));
      if (!blocked.get(row.up)) continue;
    }
    incoming.push(row);
  }
  const outgoing = rows.filter((row) => own.has(row.up) && !own.has(row.down));
  const externalIds = new Set([
    ...incoming.filter((r) => !own.has(r.up)).map((r) => r.up),
    ...outgoing.map((r) => r.down),
  ]);
  const { refs, excludedScopeIds } = await counterparts(q, [...externalIds]);
  for (const id of excludedScopeIds) excludedInView.add(id);
  for (const row of incoming) {
    const item = own.get(row.up);
    if (item) {
      const { type: _, ...peer } = item;
      data.upstream.push({
        downstreamItemId: row.down,
        upstream: { ...peer, overdue: row.overdue },
      });
    } else {
      const peer = refs.get(row.up);
      if (peer)
        data.upstream.push({ downstreamItemId: row.down, upstream: peer });
    }
  }
  for (const row of outgoing) {
    const peer = refs.get(row.down);
    if (peer)
      data.downstream.push({ upstreamItemId: row.up, downstream: peer });
  }
  return localUnmet;
}

// 历史候选可能引用本次日报窗口之外的资料。只查当前归属，正文不参与过滤。
async function candidateSourceScopes(q: Queryable, ids: string[]) {
  const scopesById = await itemScopes(q, ids);
  if (!ids.length) return scopesById;
  const records = await q
    .select({ id: workRecords.id, riskId: workRecords.riskItemId })
    .from(workRecords)
    .where(inArray(workRecords.id, ids));
  const risks = await q
    .select({ id: riskItems.id })
    .from(riskItems)
    .where(inArray(riskItems.id, ids));
  const associated = await associatedScopes(
    q,
    records.map((r) => r.id),
    [
      ...new Set([
        ...risks.map((r) => r.id),
        ...records.flatMap((r) => (r.riskId ? [r.riskId] : [])),
      ]),
    ],
  );
  for (const { id } of records)
    scopesById.set(id, [...(associated.records.get(id) ?? [])]);
  for (const { id } of risks)
    scopesById.set(id, [...(associated.risks.get(id) ?? [])]);
  return scopesById;
}

const candidateIds = normalizedUuid.array();

async function existingCandidates(
  q: Queryable,
  scopeId: string,
  now: Date,
  actor: Actor,
  excluded: ReadonlySet<string>,
  excludedInView: Set<string>,
): Promise<ScanData['existing']> {
  const cutoff = new Date(now.getTime() - REJECTED_DAYS * 86_400_000);
  const s = agentSuggestions;
  const rows = await q
    .select({
      title: sql<string | null>`${s.content}->>'title'`,
      evidenceIds: s.evidenceIds,
      runSourceIds: agentRuns.sourceIds,
      status: s.status,
      reason: s.reason,
    })
    .from(s)
    .innerJoin(agentRuns, eq(agentRuns.id, s.runId))
    .where(
      and(
        eq(s.subjectType, 'scope'),
        eq(s.subjectId, scopeId),
        eq(s.kind, 'risk_candidate'),
        or(
          inArray(s.status, ['pending', 'deferred']),
          and(eq(s.status, 'rejected'), between(s.decidedAt, cutoff, now)),
        ),
      ),
    )
    .orderBy(asc(s.createdAt), asc(s.id));
  const existing: ScanData['existing'] = { pendingTitles: [], rejected: [] };
  const candidates = rows.flatMap((row) => {
    const evidence = candidateIds.safeParse(row.evidenceIds);
    const sources = candidateIds.safeParse(row.runSourceIds);
    if (!row.title || !evidence.success || !sources.success) return [];
    return [
      {
        ...row,
        title: row.title,
        evidenceIds: evidence.data,
        // 范围本身已通过外发检查；其余运行来源逐一核对当前归属。
        sourceIds: sources.data.filter((id) => id !== scopeId),
      },
    ];
  });
  const ids = [...new Set(candidates.flatMap((row) => row.sourceIds))];
  const scopesById = await candidateSourceScopes(q, ids);
  for (const row of candidates) {
    if (!(await canReadSources(q, actor, row.evidenceIds))) continue;
    if (row.sourceIds.some((id) => !scopesById.has(id))) continue;
    const blocked = row.sourceIds
      .flatMap((id) => scopesById.get(id) ?? [])
      .filter((id) => excluded.has(id));
    for (const id of blocked) excludedInView.add(id);
    if (blocked.length) continue;
    if (row.status === 'rejected')
      existing.rejected.push({ title: row.title, reason: row.reason ?? '' });
    else existing.pendingTitles.push(row.title);
  }
  return existing;
}

function scanFacts(
  scenario: Alert['scenario'],
  facts: Alert['ruleFacts'],
  own: ReadonlyMap<string, ScanItem>,
  localUnmet: number,
  milestone: MilestoneCounts | undefined,
): ScanData['alerts'][number]['facts'] {
  if (scenario === 'dependency_stalled' && Array.isArray(facts.upstream)) {
    const days = facts.upstream.flatMap((edge) =>
      own.has(edge?.itemId) && typeof edge.overdueWorkdays === 'number'
        ? [edge.overdueWorkdays]
        : [],
    );
    return {
      stalledUpstreamCount: days.length,
      maxOverdueWorkdays: Math.max(0, ...days),
    };
  }
  const result: ScanData['alerts'][number]['facts'] = {};
  if (scenario !== 'key_node_schedule') return result;
  if (typeof facts.plannedDue === 'string')
    result.plannedDue = facts.plannedDue;
  if (typeof facts.externalCommitment === 'boolean')
    result.externalCommitment = facts.externalCommitment;
  if (typeof facts.overdueWorkdays === 'number')
    result.overdueWorkdays = facts.overdueWorkdays;
  if (milestone) Object.assign(result, milestone);
  if (typeof facts.unmetUpstream === 'number')
    result.unmetUpstream = localUnmet;
  return result;
}

async function loadAlerts(
  q: Queryable,
  data: ScanData,
  now: Date,
  own: ReadonlyMap<string, ScanItem>,
  localUnmet: ReadonlyMap<string, number>,
) {
  const milestones = new Map(
    data.dueItems.map((item) => [item.id, item.milestone]),
  );
  const allowedRiskIds = data.risks.map((risk) => risk.id);
  const cutoff = new Date(now.getTime() - ALERT_MODEL_DAYS * 86_400_000);
  const rows = await q
    .select({
      scenario: alerts.scenario,
      objectId: alerts.objectId,
      origin: alerts.origin,
      stage: alerts.stage,
      level: alerts.level,
      baseLevel: alerts.baseLevel,
      state: alerts.state,
      ruleFacts: alerts.ruleFacts,
      reason: alerts.falseAlarmReason,
      explained: sql<boolean>`${alerts.content} is not null`,
    })
    .from(alerts)
    .innerJoin(workItems, eq(workItems.id, alerts.objectId))
    .where(
      and(
        eq(alerts.scopeId, data.scope.id),
        eq(workItems.scopeId, data.scope.id),
        or(
          inArray(alerts.state, ['open', 'registered']),
          and(
            eq(alerts.state, 'false_alarm'),
            between(alerts.falseAlarmAt, cutoff, now),
          ),
        ),
      ),
    )
    .orderBy(alerts.id);
  for (const { state, reason, ruleFacts, ...row } of rows) {
    if (state === 'false_alarm') {
      data.falseAlarms.push({
        scenario: row.scenario,
        objectId: row.objectId,
        reason: reason ?? '',
      });
      continue;
    }
    const facts = scanFacts(
      row.scenario,
      ruleFacts,
      own,
      localUnmet.get(row.objectId) ?? 0,
      milestones.get(row.objectId),
    );
    if (
      row.scenario === 'key_node_schedule' &&
      typeof ruleFacts.openBlocker === 'boolean'
    )
      facts.openBlocker = await hasOpenBlocker(q, row.objectId, allowedRiskIds);
    data.alerts.push({ ...row, facts });
  }
}

export async function loadScanInput(
  q: Queryable,
  scopeId: string,
  date: string,
  now = new Date(),
): Promise<AgentInput<ScanData>> {
  const [scope] = await q
    .select({
      id: scopes.id,
      kind: scopes.kind,
      name: scopes.name,
      status: scopes.status,
      externalAiAllowed: scopes.externalAiAllowed,
    })
    .from(scopes)
    .where(eq(scopes.id, scopeId));
  if (!scope) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  const data: ScanData = {
    date,
    scope: { id: scope.id, kind: scope.kind, name: '' },
    items: [],
    alerts: [],
    falseAlarms: [],
    records: [],
    risks: [],
    dueItems: [],
    referencedItems: [],
    upstream: [],
    downstream: [],
    existing: { pendingTitles: [], rejected: [] },
  };
  const empty = { data, sourceIds: [scope.id], excludedScopeCount: 0 };
  if (scope.status !== 'active')
    return { ...empty, skipReason: 'scope_inactive' };
  if (!scope.externalAiAllowed)
    return {
      ...empty,
      excludedScopeCount: 1,
      skipReason: 'scope_external_disabled',
    };
  if (await riskQuotaReached(q, now))
    return { ...empty, skipReason: 'quota_exhausted' };
  const actor = await audienceActor(q, { type: 'scope', id: scope.id });
  const items = await q
    .select({ ...peerFields, type: workItems.type })
    .from(workItems)
    .innerJoin(users, eq(users.id, workItems.ownerId))
    .where(eq(workItems.scopeId, scope.id))
    .orderBy(asc(workItems.id));
  const dueEnd = await workdaysAfter(q, date, DUE_WORKDAYS);
  for (const item of items) {
    const due = item.plannedDue;
    if (
      due &&
      due <= dueEnd &&
      item.status !== 'done' &&
      item.status !== 'cancelled'
    ) {
      data.dueItems.push({
        ...item,
        plannedDue: due,
        state: due < date ? 'overdue' : 'due',
      });
    }
  }
  if (!(await scanChanged(q, scope.id, dueKeysOf(data), date))) {
    data.dueItems = [];
    return { ...empty, skipReason: 'no_changes' };
  }
  data.scope.name = scope.name;
  const excluded = await externalExcludedScopeIds(q);
  const excludedInView = new Set<string>();
  await recordsAndRisks(q, actor, data, excluded, excludedInView);
  const allowedRiskIds = new Set(data.risks.map((r) => r.id));
  for (const item of data.dueItems) {
    if (item.type === 'milestone')
      item.milestone = await milestoneCounts(q, item.id, allowedRiskIds);
  }
  if (scope.kind === 'project')
    data.referencedItems = await referencedItems(
      q,
      scope.id,
      excluded,
      excludedInView,
    );
  const own = new Map(items.map((i) => [i.id, i]));
  const localUnmet = await scanDependencies(q, data, own, excludedInView);
  if (await aiEnabled(q, 'alerts'))
    await loadAlerts(q, data, now, own, localUnmet);
  const mentioned = new Set([
    ...data.alerts.map((row) => row.objectId),
    ...data.falseAlarms.map((row) => row.objectId),
    ...data.records.map((r) => r.workItemId),
    ...data.risks.flatMap((r) => r.workItemIds),
    ...data.upstream.flatMap((r) => [r.downstreamItemId, r.upstream.id]),
    ...data.downstream.map((r) => r.upstreamItemId),
  ]);
  for (const item of data.dueItems) mentioned.delete(item.id);
  data.items = items.filter((i) => mentioned.has(i.id));
  data.existing = await existingCandidates(
    q,
    scope.id,
    now,
    actor,
    excluded,
    excludedInView,
  );
  const { evidence, affectable } = scanSourceSets(data);
  return {
    data,
    sourceIds: [...new Set([scope.id, ...evidence, ...affectable])].sort(),
    excludedScopeCount: excludedInView.size,
  };
}
