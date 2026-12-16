import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  lte,
  notInArray,
  sql,
} from 'drizzle-orm';
import {
  aiEnabled,
  externalCallAllowed,
  externalExcludedScopeIds,
} from '../../core/agent/flags.js';
import { enqueueAgentJob } from '../../core/agent/queue.js';
import { hasAgentRunFinishAudit } from '../../core/agent/run.js';
import { agentJobs, agentRuns } from '../../core/agent/schema.js';
import { type Actor, authorize } from '../../core/authz.js';
import { isWorkday, nextWorkday } from '../../core/calendar.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { associatedScopes, workItemProjectRefs } from '../aiSummary/shared.js';
import { unmetUpstreams } from '../dependencies/service.js';
import { users, userUnavailability } from '../org/schema.js';
import { workRecords } from '../records/schema.js';
import { listDay, todaySuggestions } from '../records/service.js';
import { visibleRecordsWhere } from '../records/visibility.js';
import { visibleRisksWhere } from '../risks/rules.js';
import { riskItems } from '../risks/schema.js';
import { canReadItem } from '../workitems/rules.js';
import { workItems } from '../workitems/schema.js';
import {
  type Quadrant,
  type QuadrantCell,
  type QuadrantSources,
  quadrantPlacements,
  quadrantSuggestions,
} from './schema.js';

export const nextDayKind = 'ai_next_day';

function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}

const stale = () =>
  new AppError('STALE_VERSION', '内容已被其他人修改，请刷新后重试');
const unfinishedTask = and(
  eq(workItems.type, 'task'),
  notInArray(workItems.status, ['done', 'cancelled']),
);

export async function readableItem(q: Queryable, actor: Actor, id: string) {
  try {
    await authorize(q, actor, canReadItem(id));
    return true;
  } catch (error) {
    if (error instanceof AppError && error.code === 'INACCESSIBLE')
      return false;
    throw error;
  }
}

export async function ownedTasks(q: Queryable, actor: Actor) {
  const items = await q
    .select()
    .from(workItems)
    .where(and(unfinishedTask, eq(workItems.ownerId, actor.userId)))
    .orderBy(asc(workItems.id));
  const readable: typeof items = [];
  for (const item of items) {
    if (await readableItem(q, actor, item.id)) readable.push(item);
  }
  return readable;
}

export async function externalTasks(
  q: Queryable,
  items: { id: string; scopeId: string }[],
  excluded?: Set<string>,
) {
  const excludedIds = excluded ?? (await externalExcludedScopeIds(q));
  const blocked = new Set<string>();
  const blockedItems = new Set<string>();
  const refs = await workItemProjectRefs(
    q,
    items.map((item) => item.id),
  );
  for (const { itemId, scopeId } of [
    ...items.map((item) => ({ itemId: item.id, scopeId: item.scopeId })),
    ...refs.map((ref) => ({ itemId: ref.item_id, scopeId: ref.scope_id })),
  ]) {
    if (excludedIds.has(scopeId)) {
      blocked.add(scopeId);
      blockedItems.add(itemId);
    }
  }
  return {
    allowed: new Set(
      items.filter((item) => !blockedItems.has(item.id)).map((item) => item.id),
    ),
    blocked,
  };
}

export async function canReadAdviceSources(
  q: Queryable,
  actor: Actor,
  taskIds: string[],
  { milestoneIds, riskIds, recordIds }: QuadrantSources,
) {
  const excluded = await externalExcludedScopeIds(q);
  const workItemIds = [...taskIds, ...milestoneIds];
  if (workItemIds.length) {
    const items = await q
      .select({ id: workItems.id, scopeId: workItems.scopeId })
      .from(workItems)
      .where(inArray(workItems.id, workItemIds));
    const { allowed } = await externalTasks(q, items, excluded);
    if (allowed.size !== workItemIds.length) return false;
    for (const id of workItemIds) {
      if (!(await readableItem(q, actor, id))) return false;
    }
  }
  if (!recordIds.length && !riskIds.length) return true;
  const records = recordIds.length
    ? await q
        .select({
          riskId: workRecords.riskItemId,
        })
        .from(workRecords)
        .where(
          and(
            inArray(workRecords.id, recordIds),
            eq(workRecords.ownerId, actor.userId),
            await visibleRecordsWhere(q, actor),
          ),
        )
    : [];
  if (records.length !== recordIds.length) return false;
  if (riskIds.length) {
    const risks = await q
      .select({ id: riskItems.id })
      .from(riskItems)
      .where(
        and(inArray(riskItems.id, riskIds), await visibleRisksWhere(q, actor)),
      );
    if (risks.length !== riskIds.length) return false;
  }
  const associations = await associatedScopes(q, recordIds, [
    ...new Set([
      ...riskIds,
      ...records.flatMap(({ riskId }) => (riskId ? [riskId] : [])),
    ]),
  ]);
  return [
    ...associations.records.values(),
    ...associations.risks.values(),
  ].every((scopes) => [...scopes].every((id) => !excluded.has(id)));
}

export function selectableMembers(
  q: Queryable,
  forDate: string,
  userId?: string,
) {
  const leave = q
    .select({ id: userUnavailability.id })
    .from(userUnavailability)
    .where(
      and(
        eq(userUnavailability.userId, users.id),
        eq(userUnavailability.kind, 'leave'),
        lte(userUnavailability.startDate, forDate),
        gte(userUnavailability.endDate, forDate),
      ),
    );
  return q
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.status, 'active'),
        userId ? eq(users.id, userId) : undefined,
        sql`not exists (${leave})`,
      ),
    )
    .orderBy(asc(users.id));
}

export async function assertEligible(
  q: Queryable,
  userId: string,
  forDate: string,
) {
  if (
    !(await isWorkday(q, forDate)) ||
    !(await selectableMembers(q, forDate, userId)).length
  )
    throw new AppError('INVALID_STATE', '休息日或请假期间不生成建议');
}

export async function previousPlan(
  q: Queryable,
  actor: Actor,
  date: string,
  { allPages = false } = {},
) {
  const { previousWorkDate, previousRecords } = await todaySuggestions(
    q,
    actor,
    { date },
  );
  const records = previousRecords.items.filter((record) =>
    record.nextText.trim(),
  );
  let cursor = previousRecords.nextCursor;
  while (allPages && cursor) {
    const page = await listDay(q, actor, {
      ownerId: actor.userId,
      workDate: previousWorkDate,
      cursor,
    });
    records.push(...page.items.filter((record) => record.nextText.trim()));
    cursor = page.nextCursor;
  }
  return { previousWorkDate, records };
}

function memberDate(userId: string, forDate: string) {
  return and(
    eq(quadrantSuggestions.userId, userId),
    eq(quadrantSuggestions.forDate, forDate),
  );
}

function jobParams(
  params: typeof agentJobs.params | typeof agentRuns.params,
  userId: string,
  forDate: string,
) {
  return sql`${params}->>'userId' = ${userId} and ${params}->>'forDate' = ${forDate}`;
}

export async function lockSuggestions(
  q: Queryable,
  userId: string,
  forDate: string,
) {
  await q.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`quadrant:${userId}:${forDate}`}))`,
  );
}

function latestSuggestion(q: Queryable, userId: string, forDate: string) {
  return q
    .select()
    .from(quadrantSuggestions)
    .where(memberDate(userId, forDate))
    .orderBy(
      desc(quadrantSuggestions.createdAt),
      desc(quadrantSuggestions.runId),
    )
    .limit(1);
}

async function visibleAdviceSources(
  q: Queryable,
  actor: Actor,
  suggestion: typeof quadrantSuggestions.$inferSelect,
) {
  const [sources] = await q
    .select({
      taskIds: agentRuns.sourceIds,
      excludedScopeCount: agentRuns.excludedScopeCount,
    })
    .from(agentRuns)
    .where(eq(agentRuns.id, suggestion.runId));
  if (
    sources &&
    (await canReadAdviceSources(
      q,
      actor,
      sources.taskIds,
      suggestion.contextSources,
    ))
  )
    return sources;
}

async function requireVisibleSuggestion(
  q: Queryable,
  actor: Actor,
  forDate: string,
  runId: string,
) {
  const [suggestion] = await q
    .select()
    .from(quadrantSuggestions)
    .where(
      and(
        memberDate(actor.userId, forDate),
        eq(quadrantSuggestions.runId, runId),
      ),
    );
  if (!suggestion || !(await visibleAdviceSources(q, actor, suggestion)))
    inaccessible();
  return suggestion;
}

export async function enqueueNextDay(
  c: CommandContext,
  userId: string,
  forDate: string,
  scheduled = false,
) {
  await lockSuggestions(c.tx, userId, forDate);
  const [existing] = await c.tx
    .select({ jobId: agentJobs.id })
    .from(agentJobs)
    .where(
      and(
        eq(agentJobs.kind, nextDayKind),
        jobParams(agentJobs.params, userId, forDate),
        scheduled
          ? undefined
          : inArray(agentJobs.status, ['queued', 'running']),
      ),
    )
    .limit(1);
  return (
    existing ??
    enqueueAgentJob(c, {
      feature: 'next_day',
      kind: nextDayKind,
      params: { userId, forDate },
      ...(scheduled ? { initiatorId: null } : {}),
    })
  );
}

export async function board(q: Queryable, actor: Actor, date: string) {
  const userId = actor.userId;
  const [items, placements, [saved], plan, enabled, [pending], [latest]] =
    await Promise.all([
      ownedTasks(q, actor),
      q
        .select()
        .from(quadrantPlacements)
        .where(eq(quadrantPlacements.userId, userId)),
      latestSuggestion(q, userId, date),
      previousPlan(q, actor, date),
      aiEnabled(q, 'next_day'),
      q
        .select({ id: agentJobs.id })
        .from(agentJobs)
        .where(
          and(
            eq(agentJobs.kind, nextDayKind),
            jobParams(agentJobs.params, userId, date),
            inArray(agentJobs.status, ['queued', 'running']),
          ),
        )
        .limit(1),
      q
        .select({ status: agentRuns.status, finishedAt: agentRuns.finishedAt })
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.taskName, nextDayKind),
            jobParams(agentRuns.params, userId, date),
            hasAgentRunFinishAudit(q),
          ),
        )
        .orderBy(desc(agentRuns.startedAt), desc(agentRuns.id))
        .limit(1),
    ]);
  const sources = saved && (await visibleAdviceSources(q, actor, saved));
  const visible = sources ? saved : undefined;
  const ai = new Map(visible?.items.map((item) => [item.workItemId, item]));
  const manual = new Map(placements.map((row) => [row.workItemId, row]));
  const cells = await Promise.all(
    items.map(async (item): Promise<QuadrantCell> => {
      const placement = manual.get(item.id);
      const suggested = ai.get(item.id);
      const waitingOn = await unmetUpstreams(q, item.id);
      return {
        workItemId: item.id,
        title: item.title,
        due: item.plannedDue,
        quadrant: placement?.quadrant ?? suggested?.quadrant ?? null,
        source: placement ? 'member' : suggested ? 'ai' : 'none',
        reason: suggested?.reason ?? null,
        hint:
          placement && placement.dueAtPlacement !== item.plannedDue
            ? '建议调整'
            : null,
        order:
          waitingOn.length && !suggested?.prep
            ? null
            : (suggested?.order ?? null),
        prep: suggested?.prep ?? false,
        waitingOn,
      };
    }),
  );
  const paused = !enabled || !(await externalCallAllowed(q, process.env)).ok;
  const state = paused
    ? 'paused'
    : pending
      ? 'pending'
      : latest?.status === 'failed' && latest.finishedAt
        ? 'failed'
        : visible
          ? 'ready'
          : 'none';
  const workday = await isWorkday(q, date);
  return {
    cells,
    todayPlan: plan.records.map((record) => ({
      id: record.id,
      text: record.nextText,
    })),
    state,
    previousWorkDate: plan.previousWorkDate,
    placementVersions: Object.fromEntries(
      placements.map((row) => [row.workItemId, row.version]),
    ),
    runId: visible?.runId ?? null,
    response: visible?.response ?? null,
    excludedScopeCount: sources?.excludedScopeCount ?? 0,
    nextWorkDate: workday ? null : await nextWorkday(q, date),
    canRegenerate:
      !paused &&
      workday &&
      (await selectableMembers(q, date, userId)).length > 0,
  } as const;
}

type PlacementInput = {
  workItemId: string;
  quadrant: Quadrant;
  expectedVersion: number;
};
export async function place(
  db: Db,
  actor: Actor,
  input: PlacementInput,
  key?: string,
) {
  const target = and(
    eq(workItems.id, input.workItemId),
    eq(workItems.ownerId, actor.userId),
    unfinishedTask,
  );
  // 检查当前权限后才允许重放旧回执，所有实际写入再在同一事务锁定任务。
  const [owned] = await db
    .select({ id: workItems.id })
    .from(workItems)
    .where(target);
  if (!owned) inaccessible();
  await authorize(db, actor, canReadItem(input.workItemId));
  return runCommand(
    db,
    { name: 'quadrant.place', actor, key, input },
    async (c) => {
      const placementKey = and(
        eq(quadrantPlacements.userId, actor.userId),
        eq(quadrantPlacements.workItemId, input.workItemId),
      );
      const [item] = await c.tx
        .select()
        .from(workItems)
        .where(target)
        .for('update');
      if (!item) inaccessible();
      await authorize(c.tx, actor, canReadItem(item.id));
      const [before] = await c.tx
        .select()
        .from(quadrantPlacements)
        .where(placementKey);
      if (input.expectedVersion !== (before?.version ?? 0)) throw stale();
      const values = {
        quadrant: input.quadrant,
        dueAtPlacement: item.plannedDue,
        placedAt: new Date(),
        version: (before?.version ?? 0) + 1,
      };
      const [after] = await c.tx
        .insert(quadrantPlacements)
        .values({
          userId: actor.userId,
          workItemId: item.id,
          ...values,
        })
        .onConflictDoUpdate({
          target: [quadrantPlacements.userId, quadrantPlacements.workItemId],
          set: values,
        })
        .returning();
      if (!after) throw new Error('保存四象限位置失败');
      await c.audit({
        action: 'quadrant.place',
        objectType: 'work_item',
        objectId: item.id,
        actingAs: 'self',
        before: before ?? null,
        after,
      });
      return {
        workItemId: item.id,
        quadrant: after.quadrant,
        version: after.version,
      };
    },
  );
}

type ResponseInput = {
  forDate: string;
  response: NonNullable<typeof quadrantSuggestions.$inferSelect.response>;
  expectedRunId: string;
};
export function respond(
  db: Db,
  actor: Actor,
  input: ResponseInput,
  key?: string,
) {
  return runCommand<{ runId: string; response: ResponseInput['response'] }>(
    db,
    {
      name: 'quadrant.respond',
      actor,
      key,
      input,
      async authorizeReplay(tx, receipt) {
        await requireVisibleSuggestion(tx, actor, input.forDate, receipt.runId);
      },
    },
    async (c) => {
      await lockSuggestions(c.tx, actor.userId, input.forDate);
      const before = await requireVisibleSuggestion(
        c.tx,
        actor,
        input.forDate,
        input.expectedRunId,
      );
      const [latest] = await latestSuggestion(
        c.tx,
        actor.userId,
        input.forDate,
      );
      if (before.response !== null || latest?.runId !== before.runId)
        throw stale();
      const [after] = await c.tx
        .update(quadrantSuggestions)
        .set({ response: input.response, respondedAt: new Date() })
        .where(eq(quadrantSuggestions.runId, before.runId))
        .returning();
      if (!after) throw new Error('保存建议反馈失败');
      await c.audit({
        action: 'quadrant.respond',
        objectType: 'quadrant_suggestion',
        objectId: before.runId,
        actingAs: 'self',
        before: { response: before.response, respondedAt: before.respondedAt },
        after: { response: after.response, respondedAt: after.respondedAt },
      });
      return { runId: before.runId, response: input.response };
    },
  );
}

export function regenerate(
  db: Db,
  actor: Actor,
  forDate: string,
  key?: string,
) {
  return runCommand(
    db,
    { name: 'quadrant.regenerate', actor, key, input: { forDate } },
    async (c) => {
      await assertEligible(c.tx, actor.userId, forDate);
      if (!(await aiEnabled(c.tx, 'next_day')))
        throw new AppError('INVALID_STATE', 'AI 已暂停');
      return enqueueNextDay(c, actor.userId, forDate);
    },
  );
}
