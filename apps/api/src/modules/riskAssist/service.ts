import { and, desc, eq, sql } from 'drizzle-orm';
import { aiEnabled, externalExcludedScopeIds } from '../../core/agent/flags.js';
import { enqueueAgentJob } from '../../core/agent/queue.js';
import { type Actor, authorize } from '../../core/authz.js';
import { runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { canReadRisk } from '../risks/rules.js';
import { riskItems } from '../risks/schema.js';
import { readableRecordLinks } from '../suggestions/service.js';
import type { RiskAnalysisContent } from './analysis.js';
import { analysisLinks } from './analysisInput.js';
import {
  affectedItems,
  type RiskCandidateView,
  riskSourceLinks,
} from './candidates.js';
import {
  analysisDailyLimit,
  analysisUsage,
  riskQuotaReached,
} from './quota.js';
import { riskAnalyses } from './schema.js';
import { canReadSources } from './sources.js';

type RiskInput = { riskItemId: string };
const reasons = {
  paused: '风险辅助已暂停',
  all_scopes_external_disabled: '关联的项目都关闭了外发，不能分析',
  daily_limit: '今天的分析次数已用完',
  quota_exhausted: '今天的风险辅助额度已用完',
} as const;
async function authorizeRisk(q: Queryable, actor: Actor, id: string) {
  const role = await authorize(q, actor, canReadRisk(id));
  if (role === 'admin') {
    const [risk] = await q
      .select({ id: riskItems.id })
      .from(riskItems)
      .where(eq(riskItems.id, id));
    if (!risk) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  }
}
async function availability(q: Queryable, actor: Actor, riskItemId: string) {
  const now = new Date();
  const { usedToday, pendingCount, pendingJobId } = await analysisUsage(
    q,
    actor.userId,
    riskItemId,
    now,
  );
  const limit = await analysisDailyLimit(q);
  let reason: keyof typeof reasons | null = null;
  if (!(await aiEnabled(q, 'risk_assist'))) reason = 'paused';
  else {
    const { scopeIds: linked } = await analysisLinks(q, actor, riskItemId);
    const disabled = await externalExcludedScopeIds(q);
    if (linked.size && [...linked].every((id) => disabled.has(id)))
      reason = 'all_scopes_external_disabled';
    else if (
      usedToday >= limit ||
      (!pendingJobId && usedToday + pendingCount >= limit)
    )
      reason = 'daily_limit';
    else if (await riskQuotaReached(q, now)) reason = 'quota_exhausted';
  }
  return { available: reason === null, reason, usedToday, limit, pendingJobId };
}
export async function analysisAvailability(
  q: Queryable,
  actor: Actor,
  { riskItemId }: RiskInput,
) {
  await authorizeRisk(q, actor, riskItemId);
  return availability(q, actor, riskItemId);
}
export function requestAnalysis(
  db: Db,
  actor: Actor,
  input: RiskInput,
  key?: string,
): Promise<{ jobId: string }> {
  const { riskItemId } = input;
  return runCommand(
    db,
    {
      name: 'riskAssist.requestAnalysis',
      actor,
      input,
      key,
      authorizeReplay: (tx) => authorizeRisk(tx, actor, riskItemId),
    },
    async (c) => {
      await authorizeRisk(c.tx, actor, riskItemId);
      // 不同事项共享同一个人的名额，入队前串行核对全部在途分析。
      await c.tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`risk-analysis:${actor.userId}`}))`,
      );
      const { reason, pendingJobId: jobId } = await availability(
        c.tx,
        actor,
        riskItemId,
      );
      if (reason) throw new AppError('INVALID_STATE', reasons[reason]);
      if (jobId) return { jobId };
      return enqueueAgentJob(c, {
        feature: 'risk_assist',
        kind: 'ai_risk_analysis',
        params: { riskItemId, initiatorId: actor.userId },
      });
    },
  );
}
type Citation = { id: string; href: string | null };
export type RiskAnalysisView = Omit<
  RiskAnalysisContent,
  'affected' | 'facts'
> & {
  affected: (RiskCandidateView['affected'][number] & {
    workItemId: string;
    why: string;
    citations: Citation[];
  })[];
  facts: { text: string; citations: Citation[] }[];
};
export async function analysisFor(
  q: Queryable,
  actor: Actor,
  { riskItemId }: RiskInput,
) {
  await authorizeRisk(q, actor, riskItemId);
  const [row] = await q
    .select()
    .from(riskAnalyses)
    .where(
      and(
        eq(riskAnalyses.riskItemId, riskItemId),
        eq(riskAnalyses.initiatorId, actor.userId),
      ),
    )
    .orderBy(desc(riskAnalyses.createdAt), desc(riskAnalyses.id))
    .limit(1);
  if (!row) return null;
  const createdAt = row.createdAt.toISOString();
  if (!(await canReadSources(q, actor, row.evidenceIds)))
    return { state: 'hidden' as const, createdAt };
  const raw = row.content as RiskAnalysisContent;
  const items = await affectedItems(
    q,
    actor,
    (await analysisLinks(q, actor, riskItemId)).scopeIds,
    raw.affected.map((a) => a.workItemId),
    'analysis',
  );
  const fields = new Map(items.map((item) => [item.id, item]));
  const { links } = await riskSourceLinks(q, actor, row.evidenceIds);
  for (const [id, href] of await readableRecordLinks(q, actor, row.evidenceIds))
    links.set(id, href);
  const citations = (ids: string[]) =>
    ids.map((id) => ({ id, href: links.get(id) ?? null }));
  const content: RiskAnalysisView = {
    ...raw,
    facts: raw.facts.map((f) => ({ ...f, citations: citations(f.citations) })),
    affected: raw.affected.flatMap((a) => {
      const item = fields.get(a.workItemId);
      return item ? [{ ...a, ...item, citations: citations(a.citations) }] : [];
    }),
  };
  return {
    state: 'ready' as const,
    createdAt,
    excludedScopeCount: row.excludedScopeCount,
    content,
  };
}
