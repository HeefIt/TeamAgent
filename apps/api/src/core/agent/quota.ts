import { and, eq, gte, isNotNull, lt, sql } from 'drizzle-orm';
import { addDays, todayInShanghai } from '../calendar.js';
import type { Queryable } from '../db.js';
import type { AiFeature } from './flags.js';
import { agentRuns } from './schema.js';

export function startedOnShanghaiDay(now: Date) {
  const day = todayInShanghai(now);
  return and(
    gte(agentRuns.startedAt, new Date(`${day}T00:00:00+08:00`)),
    lt(agentRuns.startedAt, new Date(`${addDays(day, 1)}T00:00:00+08:00`)),
  );
}

export async function featureTokensUsedToday(
  q: Queryable,
  feature: AiFeature,
  now: Date,
): Promise<number> {
  const [row] = await q
    .select({
      used: sql<string>`coalesce(sum(coalesce(${agentRuns.inputTokens}, 0)::bigint + coalesce(${agentRuns.outputTokens}, 0)), 0)`,
    })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.feature, feature),
        isNotNull(agentRuns.finishedAt),
        startedOnShanghaiDay(now),
      ),
    );
  return Number(row?.used ?? 0);
}
