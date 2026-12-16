import { and, eq, inArray, sql } from 'drizzle-orm';
import { addDays, isWorkday } from '../../core/calendar.js';
import type { Queryable } from '../../core/db.js';
import { getSetting } from '../../core/settings.js';
import { deliverableState } from '../deliverables/rules.js';
import { dependencies } from '../dependencies/schema.js';
import { milestoneCounts } from '../riskAssist/scanInput.js';
import { workdaysAfter } from '../riskAssist/sources.js';
import { ancestry, hasOpenBlocker } from '../risks/service.js';
import { workItems } from '../workitems/schema.js';
import type { AlertStage, Level } from './schema.js';

export type KeyNodeFacts = {
  plannedDue: string;
  externalCommitment: boolean;
  overdueWorkdays?: number;
  unmetConditions?: number;
  blockingRisks?: number;
  undecidedRisks?: number;
  openBlocker?: boolean;
  unmetUpstream?: number;
};
export type DependencyFacts = {
  keyNodeId: string;
  upstream: { itemId: string; dependencyId: string; overdueWorkdays: number }[];
};
export type AcceptanceFacts = {
  keyNodeId: string;
  revisionId: string;
  acceptanceRecordId: string;
};
export type RuleFinding =
  | {
      scenario: 'key_node_schedule';
      objectId: string;
      stage: AlertStage;
      baseLevel: Level;
      facts: KeyNodeFacts;
    }
  | {
      scenario: 'dependency_stalled';
      objectId: string;
      stage: null;
      baseLevel: Level;
      facts: DependencyFacts;
    }
  | {
      scenario: 'acceptance_failed';
      objectId: string;
      stage: null;
      baseLevel: Level;
      facts: AcceptanceFacts;
    };

// 从今天向前计数，同一范围内的节点和上游共用日历结果。区间为 (plannedDue, date]。
function overdueCounter(q: Queryable, date: string) {
  const counts = new Map([[date, 0]]);
  let earliest = date;
  let elapsed = 0;
  return async (due: string) => {
    while (earliest > due) {
      if (await isWorkday(q, earliest)) elapsed++;
      earliest = addDays(earliest, -1);
      counts.set(earliest, elapsed);
    }
    return counts.get(due) ?? 0;
  };
}

async function incomingDependencies(q: Queryable, downstreamIds: string[]) {
  const rows = await q
    .select({
      downstreamId: dependencies.downstreamId,
      dependencyId: dependencies.id,
      itemId: workItems.id,
      plannedDue: workItems.plannedDue,
      status: workItems.status,
    })
    .from(dependencies)
    .innerJoin(workItems, eq(workItems.id, dependencies.upstreamId))
    .where(
      and(
        inArray(dependencies.downstreamId, downstreamIds),
        eq(dependencies.state, 'unmet'),
      ),
    )
    .orderBy(dependencies.id);
  const incoming = new Map<string, typeof rows>();
  for (const edge of rows) {
    const group = incoming.get(edge.downstreamId);
    if (group) group.push(edge);
    else incoming.set(edge.downstreamId, [edge]);
  }
  return incoming;
}

type Item = Pick<
  typeof workItems.$inferSelect,
  'id' | 'type' | 'isExternalCommitment' | 'plannedDue'
>;

async function scheduleFinding(
  q: Queryable,
  item: Item,
  date: string,
  dueEnd: string,
  unmetUpstream: number,
  overdueDays: (due: string) => Promise<number>,
): Promise<RuleFinding | null> {
  const { plannedDue, isExternalCommitment: externalCommitment } = item;
  if (!plannedDue || plannedDue > dueEnd) return null;
  const facts: KeyNodeFacts = { plannedDue, externalCommitment };
  const overdue = plannedDue < date;
  if (item.type === 'milestone') {
    const counts = await milestoneCounts(q, item.id, null);
    if (
      !overdue &&
      !counts.unmetConditions &&
      !counts.blockingRisks &&
      !counts.undecidedRisks
    )
      return null;
    Object.assign(facts, counts);
  } else {
    facts.openBlocker = await hasOpenBlocker(q, item.id);
    facts.unmetUpstream = unmetUpstream;
    if (!overdue && !facts.openBlocker && !unmetUpstream) return null;
  }
  if (overdue) facts.overdueWorkdays = await overdueDays(plannedDue);
  const baseLevel = overdue ? 'L2' : 'L1';
  return {
    scenario: 'key_node_schedule',
    objectId: item.id,
    stage: overdue ? 'overdue' : 'due',
    baseLevel: externalCommitment ? (overdue ? 'L3' : 'L2') : baseLevel,
    facts,
  };
}

export async function findRuleAlerts(
  q: Queryable,
  scopeId: string,
  date: string,
): Promise<RuleFinding[]> {
  const items = await q
    .select({
      id: workItems.id,
      type: workItems.type,
      plannedDue: workItems.plannedDue,
      isExternalCommitment: workItems.isExternalCommitment,
    })
    .from(workItems)
    .where(
      and(
        eq(workItems.scopeId, scopeId),
        inArray(workItems.status, ['todo', 'in_progress']),
        sql`${workItems.closureState} is distinct from 'closed'`,
      ),
    )
    .orderBy(workItems.id);
  const keyIds = new Set(
    items
      .filter((i) => i.type === 'milestone' || i.isExternalCommitment)
      .map((i) => i.id),
  );
  if (!keyIds.size) return [];
  const dueEnd = await workdaysAfter(
    q,
    date,
    Number(await getSetting(q, 'alert_due_workdays')),
  );
  const threshold = Number(await getSetting(q, 'alert_dependency_workdays'));
  const incoming = await incomingDependencies(
    q,
    items.map((i) => i.id),
  );
  const overdueDays = overdueCounter(q, date);
  const findings: RuleFinding[] = [];
  for (const item of items) {
    const edges = incoming.get(item.id) ?? [];
    const isKey = keyIds.has(item.id);
    if (isKey) {
      const schedule = await scheduleFinding(
        q,
        item,
        date,
        dueEnd,
        edges.length,
        overdueDays,
      );
      if (schedule) findings.push(schedule);
    }
    if (!edges.length && item.type !== 'deliverable') continue;
    const keyNodeId = isKey
      ? item.id
      : (await ancestry(q, item.id)).find((a) => keyIds.has(a.id))?.id;
    if (!keyNodeId) continue;
    const upstream: DependencyFacts['upstream'] = [];
    for (const { itemId, dependencyId, plannedDue, status } of edges) {
      if (status === 'cancelled' || !plannedDue || plannedDue >= date) continue;
      const overdueWorkdays = await overdueDays(plannedDue);
      if (overdueWorkdays >= threshold)
        upstream.push({ itemId, dependencyId, overdueWorkdays });
    }
    if (upstream.length)
      findings.push({
        scenario: 'dependency_stalled',
        objectId: item.id,
        stage: null,
        baseLevel: 'L2',
        facts: { keyNodeId, upstream },
      });
    if (item.type === 'deliverable') {
      const { state, latestRevisionId, latestRecordId } =
        await deliverableState(q, item.id);
      if (state === 'failed' && latestRevisionId && latestRecordId)
        findings.push({
          scenario: 'acceptance_failed',
          objectId: item.id,
          stage: null,
          baseLevel: 'L2',
          facts: {
            keyNodeId,
            revisionId: latestRevisionId,
            acceptanceRecordId: latestRecordId,
          },
        });
    }
  }
  return findings;
}
