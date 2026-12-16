import { randomUUID } from 'node:crypto';
import { and, asc, eq, gte, isNull, lt, lte, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { notifyQaQuotaOnFinish } from '../../modules/qa/quota.js';
import { type Actor, authorize } from '../authz.js';
import type { CommandContext } from '../command.js';
import type { Db, Queryable } from '../db.js';
import { AppError } from '../errors.js';
import type { LlmClient } from '../llm.js';
import { auditEvents } from '../schema.js';
import { authedProcedure, router } from '../trpc.js';
import { runAgentCommand } from './command.js';
import type { AiFeature } from './flags.js';
import {
  type AgentTaskDef,
  executeAgentTask,
  failAgentRun,
  startAgentRun,
} from './run.js';
import { agentJobs, agentRuns } from './schema.js';

// 注册表异构，具体输入/输出的类型由每个任务定义和 schema 负责。
// biome-ignore lint/suspicious/noExplicitAny: brief 规定的异构任务注册接口
type ToDef = (params: Record<string, unknown>) => AgentTaskDef<any, any>;
const kinds = new Map<string, ToDef>();
// 单次模型调用最长 180 秒；多批任务以最近一批的活动时间续期。
const AGENT_JOB_STALE_MS = 10 * 60_000;

export function registerAgentJobKind(kind: string, toDef: ToDef): void {
  if (kinds.has(kind)) throw new Error('AI 任务类型重复注册');
  kinds.set(kind, toDef);
}

export async function enqueueAgentJob(
  c: CommandContext,
  job: {
    feature: AiFeature;
    kind: string;
    params: Record<string, unknown>;
    initiatorId?: null;
  },
): Promise<{ jobId: string }> {
  const [row] = await c.tx
    .insert(agentJobs)
    .values({
      ...job,
      initiatorId: job.initiatorId === null ? null : c.actor.userId,
    })
    .returning();
  if (!row) throw new Error('AI 任务入队失败');
  await c.audit({
    action: 'agent.enqueue',
    objectType: 'agent_job',
    objectId: row.id,
    actingAs: 'self',
    before: null,
    after: { feature: row.feature, kind: row.kind, status: row.status },
  });
  return { jobId: row.id };
}

async function recoverInterruptedJobs(
  db: Db,
  agent: Db,
  now: Date,
): Promise<void> {
  const cutoff = new Date(now.getTime() - AGENT_JOB_STALE_MS);
  const candidates = await agent
    .select({ jobId: agentJobs.id, runId: agentRuns.id })
    .from(agentJobs)
    .innerJoin(agentRuns, eq(agentRuns.id, agentJobs.runId))
    .where(
      and(
        eq(agentJobs.status, 'running'),
        lt(agentRuns.startedAt, cutoff),
        isNull(agentRuns.finishedAt),
      ),
    );
  for (const candidate of candidates) {
    await runAgentCommand(
      agent,
      { name: 'agent.job.interrupted', runId: candidate.runId },
      async (c) => {
        // 与正常完成保持相同的锁顺序（run -> job）；并发轮询不重复回收。
        const [run] = await c.tx
          .select()
          .from(agentRuns)
          .where(eq(agentRuns.id, candidate.runId))
          .for('update', { skipLocked: true });
        if (!run || run.finishedAt || run.startedAt >= cutoff) return;
        // agent 只能追加审计；持有 run 锁期间用应用只读查询核对已提交的批次活动。
        const [activeBatch] = await db
          .select({ id: auditEvents.id })
          .from(auditEvents)
          .where(
            and(
              eq(auditEvents.objectType, 'agent_run'),
              eq(auditEvents.objectId, run.id),
              eq(auditEvents.action, 'agent.run.batch'),
              gte(auditEvents.createdAt, cutoff),
            ),
          )
          .limit(1);
        if (activeBatch) return;
        const [job] = await c.tx
          .update(agentJobs)
          .set({ status: 'failed' })
          .where(
            and(
              eq(agentJobs.id, candidate.jobId),
              eq(agentJobs.runId, candidate.runId),
              eq(agentJobs.status, 'running'),
            ),
          )
          .returning({ id: agentJobs.id });
        if (!job) return;
        await c.tx
          .update(agentRuns)
          .set({ status: 'failed', reason: 'interrupted', finishedAt: now })
          .where(eq(agentRuns.id, candidate.runId));
        if (run.feature === 'qa')
          await notifyQaQuotaOnFinish(
            c.tx,
            run.startedAt,
            (run.inputTokens ?? 0) + (run.outputTokens ?? 0),
          );
        await c.audit({
          action: 'agent.job.interrupted',
          objectType: 'agent_job',
          objectId: job.id,
          before: {
            status: 'running',
            runStatus: run.status,
            reason: run.reason,
            finishedAt: run.finishedAt,
          },
          after: {
            status: 'failed',
            runStatus: 'failed',
            reason: 'interrupted',
            finishedAt: now,
          },
        });
      },
    );
  }
}

export async function processAgentQueue(
  db: Db,
  agent: Db,
  llm: LlmClient,
  now: Date,
  signal?: AbortSignal,
  clientForKind?: (kind: string) => LlmClient,
): Promise<number> {
  // 先结束过期运行，不重放输出；返回值仍只统计本轮新执行的任务。
  await recoverInterruptedJobs(db, agent, now);
  let processed = 0;
  while (!signal?.aborted) {
    const runId = randomUUID();
    const claimed = await runAgentCommand(
      agent,
      { name: 'agent.job.claim', runId },
      async (c) => {
        const [job] = await c.tx
          .select()
          .from(agentJobs)
          .where(
            and(
              eq(agentJobs.status, 'queued'),
              ne(agentJobs.feature, 'qa'),
              // 已有分析在运行时，其他发起人和任务种类仍可领取。
              sql`(${agentJobs.kind} <> 'ai_risk_analysis' or not exists (
                select 1 from agent_jobs active where active.kind = 'ai_risk_analysis'
                and active.initiator_id = ${agentJobs.initiatorId} and active.status = 'running'
              ))`,
              lte(agentJobs.createdAt, now),
            ),
          )
          .orderBy(asc(agentJobs.createdAt), asc(agentJobs.id))
          .limit(1)
          .for('update', { skipLocked: true });
        if (!job || signal?.aborted) return null;
        if (job.kind === 'ai_risk_analysis' && job.initiatorId) {
          // 两个 worker 可能已分别锁住同一人的不同任务；领取事务串行复查，
          // 让后一次 load 能看到前一次最终是否占用次数。模型调用期间不持锁。
          await c.tx.execute(
            sql`select pg_advisory_xact_lock(hashtext(${`risk-analysis:${job.initiatorId}`}))`,
          );
          const [running] = await c.tx
            .select({ id: agentJobs.id })
            .from(agentJobs)
            .where(
              and(
                eq(agentJobs.kind, job.kind),
                eq(agentJobs.initiatorId, job.initiatorId),
                eq(agentJobs.status, 'running'),
              ),
            )
            .limit(1);
          if (running) return 'retry';
        }
        let def: ReturnType<ToDef> | undefined;
        try {
          def = kinds.get(job.kind)?.(job.params);
        } catch {
          // 注册函数异常不泄露 params，也不阻塞后续任务。
        }
        const context = { initiatorId: job.initiatorId, params: job.params };
        await startAgentRun(
          c,
          {
            feature: job.feature,
            taskName: def?.name ?? job.kind,
            promptVersion: def?.promptVersion ?? 'unknown',
          },
          context,
        );
        await c.tx
          .update(agentJobs)
          .set({ status: 'running', runId })
          .where(eq(agentJobs.id, job.id));
        await c.audit({
          action: 'agent.job.claim',
          objectType: 'agent_job',
          objectId: job.id,
          before: { status: 'queued' },
          after: { status: 'running', runId },
        });
        return { job, def, context };
      },
    );
    if (!claimed) return processed;
    if (claimed === 'retry') continue;
    const { job, def, context } = claimed;
    if (!def || def.feature !== job.feature) {
      await failAgentRun(
        agent,
        runId,
        def ? 'feature_mismatch' : 'unknown_job_kind',
        job.id,
      );
    } else {
      const client = clientForKind?.(job.kind) ?? llm;
      await executeAgentTask(db, agent, client, def, context, runId, job.id);
    }
    processed++;
  }
  return processed;
}

async function jobStatus(q: Queryable, actor: Actor, jobId: string) {
  const [row] = await q
    .select({
      id: agentJobs.id,
      feature: agentJobs.feature,
      kind: agentJobs.kind,
      initiatorId: agentJobs.initiatorId,
      status: agentJobs.status,
      runId: agentJobs.runId,
      createdAt: agentJobs.createdAt,
      reason: agentRuns.reason,
    })
    .from(agentJobs)
    .leftJoin(agentRuns, eq(agentRuns.id, agentJobs.runId))
    .where(eq(agentJobs.id, jobId));
  if (!row) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  await authorize(q, actor, async () =>
    row.initiatorId === actor.userId ? 'self' : null,
  );
  return row;
}

export const agentRouter = router({
  jobStatus: authedProcedure
    .input(z.object({ jobId: z.uuid() }).strict())
    .query(({ ctx, input }) => jobStatus(ctx.db, ctx.actor, input.jobId)),
});
