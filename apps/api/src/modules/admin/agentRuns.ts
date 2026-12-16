import {
  and,
  count,
  desc,
  eq,
  getTableColumns,
  gte,
  isNotNull,
  isNull,
  lt,
  sql,
} from 'drizzle-orm';
import { z } from 'zod';
import { agentRuns } from '../../core/agent/schema.js';
import { type Actor, authorize } from '../../core/authz.js';
import { addDays, weekStart } from '../../core/calendar.js';
import type { Queryable } from '../../core/db.js';
import { getSetting } from '../../core/settings.js';
import { authedProcedure, router } from '../../core/trpc.js';
import { adminOnly } from '../org/rules.js';
import { users } from '../org/schema.js';
import { readSnapshot } from '../qa/answer.js';
import { qaSteps } from '../qa/schema.js';

const listInput = z
  .object({
    limit: z.number().int().min(1).max(100).default(50),
    cursor: z
      .object({ startedAt: z.iso.datetime(), id: z.uuid() })
      .strict()
      .optional(),
    status: z
      .enum(['succeeded', 'partial', 'failed', 'skipped', 'unfinished'])
      .optional(),
  })
  .strict()
  .default({ limit: 50 });

async function list(
  q: Queryable,
  actor: Actor,
  input: z.infer<typeof listInput>,
) {
  await authorize(q, actor, adminOnly);
  const { status } = input;
  const rows = await q
    .select({
      ...getTableColumns(agentRuns),
      initiatorName: users.displayName,
      toolCalls: sql<number>`case when ${agentRuns.feature} = 'qa' then
        (select count(*)::int from ${qaSteps} where ${qaSteps.runId} = ${agentRuns.id})
        end`,
      startedAt: sql<string>`to_char(${agentRuns.startedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(agentRuns)
    .leftJoin(users, eq(users.id, agentRuns.initiatorId))
    .where(
      and(
        input.cursor
          ? sql`(${agentRuns.startedAt}, ${agentRuns.id}) < (${input.cursor.startedAt}::timestamptz, ${input.cursor.id}::uuid)`
          : undefined,
        status && status !== 'unfinished'
          ? eq(agentRuns.status, status)
          : undefined,
        status === 'unfinished' ? isNull(agentRuns.finishedAt) : undefined,
        status === 'failed' ? isNotNull(agentRuns.finishedAt) : undefined,
      ),
    )
    .orderBy(desc(agentRuns.startedAt), desc(agentRuns.id))
    .limit(input.limit + 1);
  const items = rows
    .slice(0, input.limit)
    .map(({ toolCalls, initiatorName, ...row }) => {
      if (row.feature !== 'qa') return row;
      const { sourceIds, droppedCitations, ...visible } = row;
      return { ...visible, toolCalls, initiatorName };
    });
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      rows.length > input.limit && last
        ? { startedAt: last.startedAt, id: last.id }
        : null,
  };
}

async function qaUsage(q: Queryable, actor: Actor, date: string) {
  await authorize(q, actor, adminOnly);
  const inputPrice = await getSetting(q, 'ai_price_input_per_m');
  const outputPrice = await getSetting(q, 'ai_price_output_per_m');
  const inputs = sql`coalesce(sum(${agentRuns.inputTokens}), 0)`;
  const outputs = sql`coalesce(sum(${agentRuns.outputTokens}), 0)`;
  const usd = sql<
    number | null
  >`round((${inputs} * nullif(${inputPrice}, '')::numeric
    + ${outputs} * nullif(${outputPrice}, '')::numeric) / 1000000, 2)::double precision`;

  async function usageFrom(start: string, days: number) {
    const rows = await q
      .select({
        userId: users.id,
        displayName: users.displayName,
        questions: count(),
        inputTokens: inputs.mapWith(Number),
        outputTokens: outputs.mapWith(Number),
        usd,
      })
      .from(agentRuns)
      .innerJoin(users, eq(users.id, agentRuns.initiatorId))
      .where(
        and(
          eq(agentRuns.feature, 'qa'),
          isNotNull(agentRuns.finishedAt),
          gte(agentRuns.startedAt, new Date(`${start}T00:00:00+08:00`)),
          lt(
            agentRuns.startedAt,
            new Date(`${addDays(start, days)}T00:00:00+08:00`),
          ),
        ),
      )
      .groupBy(users.id, users.displayName);
    return rows.sort((a, b) =>
      a.displayName.localeCompare(b.displayName, 'zh-CN'),
    );
  }
  const today = await usageFrom(date, 1);
  const week = await usageFrom(weekStart(date), 5);
  return { today, week };
}

export const agentRunsRouter = router({
  qaUsage: authedProcedure
    .input(z.object({ date: z.iso.date() }).strict())
    .query(({ ctx, input }) =>
      readSnapshot(ctx.db, (tx) => qaUsage(tx, ctx.actor, input.date)),
    ),
  list: authedProcedure
    .input(listInput)
    .query(({ ctx, input }) => list(ctx.db, ctx.actor, input)),
});
