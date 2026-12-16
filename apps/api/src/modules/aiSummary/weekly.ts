import { and, eq, getTableColumns, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { externalExcludedScopeIds } from '../../core/agent/flags.js';
import { registerAgentJobKind } from '../../core/agent/queue.js';
import type { Actor } from '../../core/authz.js';
import { addDays, weekStart } from '../../core/calendar.js';
import type { Queryable } from '../../core/db.js';
import { weeklyPlanItems } from '../plans/schema.js';
import { listWeek } from '../plans/service.js';
import { visibleOwnerWhere } from '../records/visibility.js';
import { summaryMembers } from '../summary/service.js';
import { workItems } from '../workitems/schema.js';
import {
  type Audience,
  audienceSchema,
  type PlanCheck,
  weeklyContentSchema,
} from './schema.js';
import {
  audienceActor,
  loadPeriodSnapshot,
  type PeriodInput,
  sourceMaxUpdatedAt,
  summaryTaskDef,
  workItemProjectRefs,
} from './shared.js';

import { summaryScopes } from './signals.js';

export type WeeklyInput = PeriodInput & {
  weekStart: string;
  periodEnd: string;
  plans: { id: string; title: string; weekStart: string; completed: boolean }[];
};
type PlanSource = typeof weeklyPlanItems.$inferSelect & {
  scopeId: string | null;
};

async function plansInAudience(
  q: Queryable,
  audience: Audience,
  rows: PlanSource[],
) {
  const members = new Set(
    (
      await summaryMembers(
        q,
        audience.type === 'team'
          ? { kind: 'team' }
          : { kind: audience.type, id: audience.id },
      )
    ).map((u) => u.userId),
  );
  const refs = await workItemProjectRefs(
    q,
    rows.flatMap((p) => (p.workItemId ? [p.workItemId] : [])),
  );
  const associations = new Map(
    rows.map((p) => [
      p.id,
      new Set([
        ...(p.scopeId ? [p.scopeId] : []),
        ...refs
          .filter((r) => r.item_id === p.workItemId)
          .map((r) => r.scope_id),
      ]),
    ]),
  );
  return {
    rows: rows.filter(
      (p) =>
        members.has(p.ownerId) &&
        (audience.type !== 'scope' || associations.get(p.id)?.has(audience.id)),
    ),
    associations,
  };
}

// 历史版本仍可读取已完成/取消的计划，但必须重验当前受众与查看人的权限。
export async function readableWeeklyPlans(
  q: Queryable,
  audience: Audience,
  viewer: Actor,
  sourceIds: string[],
) {
  const actor = await audienceActor(q, audience);
  const rows = await q
    .select({ ...getTableColumns(weeklyPlanItems), scopeId: workItems.scopeId })
    .from(weeklyPlanItems)
    .leftJoin(workItems, eq(workItems.id, weeklyPlanItems.workItemId))
    .where(
      and(
        inArray(weeklyPlanItems.id, sourceIds),
        await visibleOwnerWhere(
          q,
          actor,
          weeklyPlanItems.ownerId,
          weeklyPlanItems.workItemId,
        ),
        await visibleOwnerWhere(
          q,
          viewer,
          weeklyPlanItems.ownerId,
          weeklyPlanItems.workItemId,
        ),
      ),
    );
  return (await plansInAudience(q, audience, rows)).rows;
}

export async function loadWeeklySnapshot(
  q: Queryable,
  audience: Audience,
  weekStartDate: string,
  initiator?: Actor,
) {
  const start = weekStart(weekStartDate);
  const periodEnd = addDays(start, 6);
  const snapshot = await loadPeriodSnapshot(
    q,
    audience,
    start,
    initiator,
    periodEnd,
  );
  const actor = await audienceActor(q, audience);
  const rows: PlanSource[] = [];
  // 本周沿用 listWeek 的未完成延续语义；下周只补充新计划，避免重复。
  for (const date of [start, addDays(start, 7)]) {
    let cursor: string | undefined;
    do {
      const page = await listWeek(q, actor, {
        weekStart: date,
        limit: 100,
        cursor,
      });
      rows.push(
        ...page.items.filter(
          (p) => !p.cancelledAt && (date === start || p.weekStart === date),
        ),
      );
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }
  const { rows: candidates, associations } = await plansInAudience(
    q,
    audience,
    rows,
  );
  const visible = new Set(
    (
      await readableWeeklyPlans(
        q,
        audience,
        initiator ?? actor,
        candidates.map((p) => p.id),
      )
    ).map((p) => p.id),
  );
  const excluded = await externalExcludedScopeIds(q);
  const plans = candidates.filter((p) => {
    if (!visible.has(p.id)) return false;
    const blocked = [...(associations.get(p.id) ?? [])].filter((id) =>
      excluded.has(id),
    );
    for (const id of blocked) snapshot.excludedScopeIds.add(id);
    return blocked.length === 0;
  });
  const sourceIds = [...snapshot.sourceIds, ...plans.map((p) => p.id)].sort();
  const missingNames = [
    ...new Set(
      plans.flatMap((p) =>
        p.scopeId && !(p.scopeId in snapshot.sourceScopeNames)
          ? [p.scopeId]
          : [],
      ),
    ),
  ];
  if (missingNames.length)
    for (const row of await summaryScopes(q, missingNames, actor, initiator)) {
      snapshot.sourceScopeNames[row.id] = row.name;
      if (row.visible) snapshot.visibleScopeNames.set(row.id, row.name);
    }
  for (const plan of plans) {
    const scopeIds = plan.scopeId ? [plan.scopeId] : [];
    snapshot.groupScopes.set(plan.id, scopeIds);
    snapshot.relatedSources.set(plan.id, {
      scopeIds,
      workItemIds: plan.workItemId ? [plan.workItemId] : [],
      riskIds: [],
    });
  }
  const planChecks: PlanCheck[] = plans
    .filter((p) => p.weekStart <= start)
    .map((p) => ({
      planItemId: p.id,
      title: p.detail,
      ownerId: p.ownerId,
      completed: p.completed,
    }));
  const data: WeeklyInput = {
    ...snapshot.data,
    weekStart: start,
    periodEnd,
    plans: plans.map((p) => ({
      id: p.id,
      title: p.detail,
      weekStart: p.weekStart,
      completed: p.completed,
    })),
  };
  return {
    ...snapshot,
    data,
    sourceIds,
    planChecks,
    planStatuses: plans.map((p) => ({
      planItemId: p.id,
      title: p.detail,
      completed: p.completed,
    })),
    planSourceIds: plans.map((p) => p.id),
    excludedScopeCount: snapshot.excludedScopeIds.size,
    sourceMaxUpdatedAt: await sourceMaxUpdatedAt(q, sourceIds),
  };
}

export function weeklySummaryDef(audience: Audience, weekStartDate: string) {
  const start = weekStart(weekStartDate);
  return summaryTaskDef(audience, start, {
    kind: 'weekly',
    periodEnd: addDays(start, 6),
    schema: weeklyContentSchema,
    load: loadWeeklySnapshot,
  });
}

registerAgentJobKind('ai_weekly_summary', (params) =>
  weeklySummaryDef(
    audienceSchema.parse(params.audience),
    z.iso.date().parse(params.date),
  ),
);
