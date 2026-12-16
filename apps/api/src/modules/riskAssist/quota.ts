import { and, count, eq, inArray, sql } from 'drizzle-orm';
import {
  featureTokensUsedToday,
  startedOnShanghaiDay,
} from '../../core/agent/quota.js';
import { agentJobs, agentRuns } from '../../core/agent/schema.js';
import type { Queryable } from '../../core/db.js';
import { getSetting } from '../../core/settings.js';

export function riskTokensUsedToday(q: Queryable, now: Date): Promise<number> {
  return featureTokensUsedToday(q, 'risk_assist', now);
}

export async function riskQuotaReached(
  q: Queryable,
  now: Date,
): Promise<boolean> {
  const quota = Number(await getSetting(q, 'risk_assist_daily_token_quota'));
  return (await riskTokensUsedToday(q, now)) >= quota;
}

function successfulAnalysesToday(q: Queryable, userId: string, now: Date) {
  return q.$count(
    agentRuns,
    and(
      eq(agentRuns.feature, 'risk_assist'),
      eq(agentRuns.taskName, 'ai_risk_analysis'),
      eq(agentRuns.initiatorId, userId),
      inArray(agentRuns.status, ['succeeded', 'partial']),
      startedOnShanghaiDay(now),
    ),
  );
}
export async function analysesUsedToday(
  q: Queryable,
  userId: string,
  now: Date,
): Promise<number> {
  return successfulAnalysesToday(q, userId, now);
}

// 同一条 SQL 读取完成次数与在途任务，任务完成时不会漏计或重复计数。
export async function analysisUsage(
  q: Queryable,
  userId: string,
  riskItemId: string,
  now: Date,
) {
  const [usage] = await q
    .select({
      usedToday: successfulAnalysesToday(q, userId, now),
      pendingCount: count(),
      pendingJobId: sql<
        string | null
      >`min(${agentJobs.id}::text) filter (where ${agentJobs.params}->>'riskItemId' = ${riskItemId})`,
    })
    .from(agentJobs)
    .where(
      and(
        eq(agentJobs.kind, 'ai_risk_analysis'),
        eq(agentJobs.initiatorId, userId),
        inArray(agentJobs.status, ['queued', 'running']),
      ),
    );
  if (!usage) throw new Error('无法统计分析次数');
  return usage;
}

export async function analysisDailyLimit(q: Queryable): Promise<number> {
  return Number(await getSetting(q, 'risk_analysis_daily_limit'));
}
