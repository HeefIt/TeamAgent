import { randomUUID } from 'node:crypto';
import { and, asc, count, eq, isNull, lte, sql } from 'drizzle-orm';
import { DatabaseError } from 'pg';
import { runAgentCommand } from '../../core/agent/command.js';
import {
  aiEnabled,
  externalCallAllowed,
  externalExcludedScopeIds,
} from '../../core/agent/flags.js';
import { type RunStatus, startAgentRun } from '../../core/agent/run.js';
import { agentJobs, agentRuns } from '../../core/agent/schema.js';
import { guardLlm } from '../../core/agent/txContext.js';
import type { Db } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import {
  type ChatMessage,
  type ChatResult,
  type LlmClient,
  LlmError,
  ModelRequestBlocked,
  type ToolCall,
} from '../../core/llm.js';
import { normalizedUuid } from '../../core/uuid.js';
import { currentActor } from '../aiSummary/shared.js';
import { checkAnswer, modelAnswerSchema, readSnapshot } from './answer.js';
import { askerContext } from './askerContext.js';
import { isQuestionTimeout } from './deadline.js';
import { type QaLoopHost, runLegacyQaLoop } from './loopHost.js';
import { createAnswerNotices } from './notices.js';
import { QA_PROMPT, QA_PROMPT_VERSION } from './prompt.js';
import {
  notifyQaQuotaOnFinish,
  qaQuotaSetting,
  qaTokensUsedToday,
} from './quota.js';
import { qaAnswers, qaQuestions, qaSteps } from './schema.js';
import { followUpContext } from './service.js';
import { type QaSkill, qaSkills, skillEnabled } from './skills/registry.js';
import {
  createAliasMap,
  executeQaTool,
  qaToolSpecs,
} from './tools/registry.js';

export { qaTokensUsedToday } from './quota.js';

export const QA_LIMITS = {
  maxModelCalls: 12,
  callTimeoutMs: 60_000,
  questionTimeoutMs: 300_000,
  stopRatio: 0.9,
  flagRatio: 0.5,
  concurrency: 3,
} as const;

export function contextTokens(env: NodeJS.ProcessEnv): number {
  const n = Number(env.AI_CONTEXT_TOKENS);
  return Number.isSafeInteger(n) && n > 0 ? n : 128000;
}

type Answer = typeof qaAnswers.$inferInsert;
type Outcome = Pick<Answer, 'kind' | 'segments' | 'unknowns'> & {
  status: RunStatus;
  reason: string | null;
};
function empty(
  kind: 'failed' | 'context_limit' | 'quota_exhausted',
  status: RunStatus,
  reason: string,
): Outcome {
  return { kind, status, reason, segments: [], unknowns: [] };
}

export async function answerQuestion(
  db: Db,
  agent: Db,
  llm: LlmClient,
  questionId: string,
  runId: string,
  jobId: string,
  env = process.env,
  stop?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + QA_LIMITS.questionTimeoutMs;
  const timeLimit = AbortSignal.timeout(QA_LIMITS.questionTimeoutMs);
  const signal = stop ? AbortSignal.any([timeLimit, stop]) : timeLimit;
  const expired = () => signal.aborted || Date.now() >= deadline;
  const notices = createAnswerNotices();
  const sources = new Set<string>();
  const dropped = new Set<string>();
  const aliases = createAliasMap();
  let model: string | null = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let overHalf = false;
  let roundLimit = false;
  let failureReason = 'check_failed';
  let promptVersion = QA_PROMPT_VERSION;
  const stopped = () =>
    empty(
      'failed',
      'failed',
      stop?.aborted ? 'interrupted' : 'question_timeout',
    );

  async function run(): Promise<Outcome> {
    signal.throwIfAborted();
    const [question] = await readSnapshot(
      db,
      async (tx) =>
        tx
          .select({ data: qaQuestions, startedAt: agentRuns.startedAt })
          .from(qaQuestions)
          .innerJoin(agentJobs, eq(agentJobs.id, qaQuestions.jobId))
          .innerJoin(agentRuns, eq(agentRuns.id, agentJobs.runId))
          .where(
            and(
              eq(qaQuestions.id, questionId),
              eq(agentJobs.id, jobId),
              eq(agentRuns.id, runId),
            ),
          ),
      deadline,
      stop,
    );
    if (!question) return empty('failed', 'failed', 'question_expired');
    const {
      startedAt,
      data: {
        userId,
        conversationId,
        text,
        hintScopeId,
        skillId,
        skillVersion,
        skillQuery,
      },
    } = question;
    const hint = hintScopeId
      ? `\n（提问页面：${aliases.toAlias(hintScopeId)}）`
      : '';
    const client = guardLlm(llm);
    const piEnabled = env.AI_QA_PI_ENABLED === 'true';
    let skill: QaSkill | undefined;
    if (skillId !== null && skillVersion !== null) {
      skill = qaSkills.byVersion(skillId, skillVersion);
      if (!skill)
        return empty('failed', 'skipped', 'skill_version_unavailable');
      if (!skillEnabled(skill, env))
        return empty('failed', 'skipped', 'skill_unavailable');
      promptVersion = `${QA_PROMPT_VERSION}+${skill.version}`;
    }
    const tools = qaToolSpecs(skill?.toolLimits).filter(
      (tool) => !skill || skill.tools.has(tool.name),
    );
    const allowedToolNames = new Set(tools.map((t) => t.name));
    const toolMessages: ChatMessage[] = [];
    const limit = contextTokens(env);
    let stepNo = 0;
    let lastInput = 0;
    let addedFrom = 0;
    const initialMessages: ChatMessage[] = [
      { role: 'system', content: skill?.systemPrompt(QA_PROMPT) ?? QA_PROMPT },
    ];
    let excludedScopeIds = new Set<string>();
    const historyIds = new Set<string>();
    let round = 0;
    // 私有标记将正常终态与故障区分；绝不作为模型消息、工具正文或日志发送。
    const settled = Symbol('qa_settled');
    let outcome: Outcome | undefined;
    function finish(value: Outcome): never {
      outcome = value;
      throw settled;
    }
    const checkTurn = (first: boolean) =>
      readSnapshot(
        db,
        async (tx) => {
          if (!(await aiEnabled(tx, 'qa')))
            return { stop: empty('failed', 'skipped', 'ai_disabled') };
          const external = await externalCallAllowed(tx, env);
          if (!external.ok)
            return { stop: empty('failed', 'skipped', external.reason) };
          const [stillRetained] = await tx
            .select({ id: qaQuestions.id })
            .from(qaQuestions)
            .where(eq(qaQuestions.id, questionId));
          if (!stillRetained)
            return { stop: empty('failed', 'failed', 'question_expired') };
          const actor = await currentActor(tx, userId);
          const bases: Pick<
            typeof qaAnswers.$inferSelect,
            'questionId' | 'sourceIds' | 'notices'
          >[] = [];
          let history: Awaited<ReturnType<typeof followUpContext>> = [];
          let identity: string | undefined;
          if (first) {
            const quota = await qaQuotaSetting(tx);
            if (
              (await qaTokensUsedToday(tx, startedAt)) >= Number(quota.value)
            ) {
              return {
                stop: empty('quota_exhausted', 'skipped', 'quota_exhausted'),
              };
            }
            identity = await askerContext(tx, actor, aliases, startedAt);
            history = await followUpContext(
              tx,
              actor,
              conversationId,
              questionId,
              (basis) => bases.push(basis),
            );
          }
          const excluded = await externalExcludedScopeIds(tx);
          if (!first) {
            // 下一次请求会重发之前的历史和工具正文，而不只是新问题。
            // 即使没有可引用的行，权限收紧后也不能用旧投影继续。
            if ([...excluded].some((id) => !excludedScopeIds.has(id)))
              return {
                stop: empty('failed', 'skipped', 'source_access_changed'),
              };
            const { allReadable } = await checkAnswer(
              tx,
              actor,
              {
                kind: 'answer',
                segments: [],
                unknowns: [],
                sourceIds: [...sources],
                notices: notices.snapshot(false),
              },
              excluded,
            );
            if (!allReadable)
              return {
                stop: empty('failed', 'skipped', 'source_access_changed'),
              };
            // 不能把已被保留期清除或已不可读的历史从内存重发。
            if (historyIds.size) {
              const visible = new Set<string>();
              await followUpContext(
                tx,
                actor,
                conversationId,
                questionId,
                (basis) => visible.add(basis.questionId),
              );
              if ([...historyIds].some((id) => !visible.has(id)))
                return {
                  stop: empty('failed', 'skipped', 'source_access_changed'),
                };
            }
          }
          return {
            excludedScopeIds: excluded,
            identity,
            history,
            bases,
          };
        },
        deadline,
        stop,
      );
    async function turn(): Promise<ChatResult> {
      if (++round > QA_LIMITS.maxModelCalls)
        finish(empty('failed', 'failed', 'invalid_output'));
      signal.throwIfAborted();
      const checked = await checkTurn(round === 1);
      if (checked.stop) return finish(checked.stop);
      excludedScopeIds = checked.excludedScopeIds;
      // 超时的只读快照可以在后台收尾，只有按时返回的结果才并入本次运行。
      if (checked.identity !== undefined) {
        initialMessages.push({ role: 'system', content: checked.identity });
        for (const basis of checked.bases) {
          historyIds.add(basis.questionId);
          notices.inherit(basis);
        }
        for (const turn of checked.history)
          initialMessages.push(
            { role: 'user', content: turn.question },
            { role: 'assistant', content: turn.answer, toolCalls: [] },
          );
        initialMessages.push({
          role: 'user',
          content: (skillQuery ?? text) + hint,
        });
      }
      const lastRound = round === QA_LIMITS.maxModelCalls;
      const lastInstruction = '已到查询次数上限。请直接用已经查到的资料作答。';
      if (lastRound)
        toolMessages.push({ role: 'system', content: lastInstruction });
      const messages = [...initialMessages, ...toolMessages];
      const offeredTools = lastRound ? [] : tools;
      const estimatedInput =
        round === 1
          ? JSON.stringify({
              messages,
              tools: offeredTools.map((tool) => ({
                type: 'function',
                function: tool,
              })),
            }).length
          : lastInput +
            toolMessages
              .slice(addedFrom)
              .reduce((n, message) => n + JSON.stringify(message).length, 0);
      if (estimatedInput > limit * QA_LIMITS.stopRatio)
        return finish(empty('context_limit', 'partial', 'context_limit'));
      if (expired()) return finish(stopped());
      roundLimit = lastRound;
      failureReason = 'model_failed';
      const response = await client.chat(messages, {
        tools: offeredTools,
        maxTokens: 4000,
        timeoutMs: QA_LIMITS.callTimeoutMs,
        signal,
        async beforeRetry() {
          const { stop: blocked } = await checkTurn(false);
          const reason = blocked?.reason;
          if (
            reason === 'ai_disabled' ||
            reason === 'external_disabled' ||
            reason === 'real_data_locked' ||
            reason === 'source_access_changed' ||
            reason === 'question_expired'
          )
            throw new ModelRequestBlocked(reason);
        },
      });
      failureReason = 'check_failed';
      // 供应商 model 字段不可信，不能把回显的正文持久化到超出 QA 保留期的运行记录。
      model = env.AI_MODEL?.trim() || response.model;
      lastInput = response.usage.inputTokens;
      inputTokens += lastInput;
      outputTokens += response.usage.outputTokens;
      // 收到供应方用量就提交，避免进程在下一步工具调用期间中断而少算额度。
      const [running] = await runAgentCommand(
        agent,
        { name: 'qa.usage', runId },
        (c) =>
          c.tx
            .update(agentRuns)
            .set({ model, inputTokens, outputTokens })
            .where(and(eq(agentRuns.id, runId), isNull(agentRuns.finishedAt)))
            .returning({ id: agentRuns.id }),
      );
      if (!running) return finish(empty('failed', 'failed', 'interrupted'));
      overHalf ||= lastInput > limit * QA_LIMITS.flagRatio;
      if (expired()) return finish(stopped());
      if (!response.toolCalls.length) {
        let parsed: ReturnType<typeof modelAnswerSchema.parse>;
        try {
          parsed = modelAnswerSchema.parse(JSON.parse(response.content ?? ''));
        } catch {
          return finish(empty('failed', 'failed', 'invalid_output'));
        }
        // 最后一轮也可能跨过历史清理：不能把已删历史的回显另存成新答案。
        if (historyIds.size) {
          const checked = await checkTurn(false);
          if (checked.stop) return finish(checked.stop);
        }
        let invalidCitation = false;
        const segments = parsed.segments.map(({ text, citations }) => ({
          text,
          citations: citations.flatMap((alias) => {
            const id = aliases.fromAlias(alias);
            if (id && sources.has(id)) return [id];
            invalidCitation = true;
            const uuid = normalizedUuid.safeParse(id ?? alias);
            if (uuid.success) dropped.add(uuid.data);
            return [];
          }),
        }));
        outcome = {
          ...parsed,
          segments,
          status: lastRound || invalidCitation ? 'partial' : 'succeeded',
          reason: lastRound
            ? 'round_limit'
            : invalidCitation
              ? 'dropped_citations'
              : null,
        };
        return response;
      }
      if (lastRound) return finish(empty('failed', 'failed', 'invalid_output'));
      addedFrom = toolMessages.length;
      toolMessages.push({
        role: 'assistant',
        content: response.content,
        toolCalls: response.toolCalls,
      });
      return response;
    }
    async function tool(call: ToolCall): Promise<string> {
      if (expired()) return finish(stopped());
      const argIds = new Set<string>();
      let toolTimedOut = false;
      const out = await executeQaTool(
        {
          db,
          askerId: userId,
          deadline,
          stop,
          aliases,
          allowedToolNames,
          toolLimits: skill?.toolLimits,
          excludedScopeIds,
        },
        call,
        argIds,
      ).catch((error: unknown) => {
        toolTimedOut = isQuestionTimeout(error);
        return null;
      });
      stepNo++;
      const recorded = await runAgentCommand(
        agent,
        { name: 'qa.step', runId },
        async (c) => {
          const [open] = await c.tx
            .select({ id: agentRuns.id })
            .from(agentRuns)
            .where(and(eq(agentRuns.id, runId), isNull(agentRuns.finishedAt)))
            .for('update');
          if (!open) return false;
          await c.tx.insert(qaSteps).values({
            runId,
            stepNo,
            tool: allowedToolNames.has(call.name) ? call.name : 'unknown',
            argIds: [...argIds],
            resultIds: out?.resultIds ?? [],
            resultCount: out?.resultCount ?? 0,
            inputTokens: lastInput,
          });
          return true;
        },
      );
      if (!recorded) return finish(empty('failed', 'failed', 'interrupted'));
      if (toolTimedOut) return finish(stopped());
      if (!out) return finish(empty('failed', 'failed', 'tool_failed'));
      for (const id of out.resultIds) sources.add(id);
      notices.addTool(out);
      toolMessages.push({
        role: 'tool',
        toolCallId: call.id,
        content: out.content,
      });
      return out.content;
    }
    const host: QaLoopHost = { tools, signal, turn, tool };
    try {
      if (piEnabled) {
        const { runPiQaLoop } = await import('./piLoop.js');
        await runPiQaLoop(host);
      } else await runLegacyQaLoop(host);
    } catch (error) {
      if (error !== settled || !outcome) throw error;
      return outcome;
    }
    return expired()
      ? stopped()
      : (outcome ?? empty('failed', 'failed', 'invalid_output'));
  }

  let outcome: Outcome;
  try {
    outcome = await run();
  } catch (error) {
    const reason =
      error instanceof AppError && error.code === 'INACCESSIBLE'
        ? 'asker_inactive'
        : error instanceof LlmError
          ? `model_${error.kind}`
          : failureReason;
    outcome =
      expired() || isQuestionTimeout(error)
        ? stopped()
        : error instanceof ModelRequestBlocked
          ? empty(
              'failed',
              error.reason === 'question_expired' ? 'failed' : 'skipped',
              error.reason,
            )
          : empty('failed', 'failed', reason);
  }
  await runAgentCommand(
    agent,
    { name: 'agent.run.finish', runId },
    async (c) => {
      const [before] = await c.tx
        .select({
          status: agentRuns.status,
          reason: agentRuns.reason,
          finishedAt: agentRuns.finishedAt,
          startedAt: agentRuns.startedAt,
        })
        .from(agentRuns)
        .where(eq(agentRuns.id, runId))
        .for('update');
      if (!before || before.finishedAt) return;
      if (stop?.aborted) outcome = stopped();
      else if (
        outcome.status !== 'skipped' &&
        outcome.reason !== 'question_timeout'
      ) {
        // 先锁 run，再分段等提问人锁；取得的锁一直持有到回答提交。
        let active: boolean | null = null;
        while (active === null && !expired()) {
          const waitMs = Math.min(250, deadline - Date.now());
          const {
            rows: [asker],
          } = await c.tx.execute<{ active: boolean | null }>(
            sql`select public.qa_lock_asker(${questionId}::uuid, ${waitMs}::integer) as active`,
          );
          active = asker?.active ?? null;
        }
        if (stop?.aborted) outcome = stopped();
        else if (active === false)
          outcome = empty('failed', 'failed', 'asker_inactive');
        else if (active !== true || expired()) outcome = stopped();
      }
      const sourceIds = [...sources];
      const savedNotices = notices.snapshot(roundLimit);
      if (outcome.reason !== 'question_expired') {
        try {
          // 保留任务允许删除在途问题；外键检查是最终存在性判定。
          // 用保存点隔离这一个预期冲突，仍提交原 job/run 的失败终态。
          await c.tx.transaction(async (tx) => {
            await tx.insert(qaAnswers).values({
              questionId,
              runId,
              kind: outcome.kind,
              segments: outcome.segments,
              unknowns: outcome.unknowns,
              sourceIds: [
                ...new Set([...sourceIds, ...savedNotices.inheritedSourceIds]),
              ],
              notices: savedNotices,
            });
          });
        } catch (error) {
          const cause =
            error instanceof DatabaseError
              ? error
              : error instanceof Error
                ? error.cause
                : undefined;
          if (
            !(cause instanceof DatabaseError) ||
            cause.code !== '23503' ||
            cause.constraint !== 'qa_answers_question_id_fkey'
          )
            throw error;
          outcome = empty('failed', 'failed', 'question_expired');
        }
      }
      const { kind, status } = outcome;
      const reason =
        [outcome.reason, overHalf ? 'context_over_half' : null]
          .filter(Boolean)
          .join(' ') || null;
      await c.tx
        .update(agentRuns)
        .set({
          status,
          reason,
          model,
          promptVersion,
          inputTokens,
          outputTokens,
          sourceIds,
          droppedCitations: [...dropped],
          excludedScopeCount: savedNotices.excludedScopeIds.length,
          finishedAt: new Date(),
        })
        .where(eq(agentRuns.id, runId));
      const [job] = await c.tx
        .update(agentJobs)
        .set({ status: status === 'failed' ? 'failed' : 'done' })
        .where(
          and(
            eq(agentJobs.id, jobId),
            eq(agentJobs.runId, runId),
            eq(agentJobs.status, 'running'),
          ),
        )
        .returning({ id: agentJobs.id });
      if (!job) throw new Error('任务状态冲突');
      await notifyQaQuotaOnFinish(
        c.tx,
        before.startedAt,
        inputTokens + outputTokens,
        kind === 'quota_exhausted',
      );
      await c.audit({
        action: 'agent.run.finish',
        objectType: 'agent_run',
        objectId: runId,
        before: { status: before.status, reason: before.reason },
        after: { status, reason, jobId },
      });
    },
  );
}

// 一个槽位只领取一个问题。持有领取锁的事务只统计和更新队列，不等待模型。
export async function processQaSlot(
  db: Db,
  agent: Db,
  llm: LlmClient,
  now: Date,
  signal?: AbortSignal,
  env = process.env,
): Promise<number> {
  if (signal?.aborted) return 0;
  const runId = randomUUID();
  const claimed = await runAgentCommand(
    agent,
    { name: 'agent.job.claim', runId },
    async (c) => {
      await c.tx.execute(
        sql`select pg_advisory_xact_lock(hashtext('qa-lane-claim'))`,
      );
      const [busy] = await c.tx
        .select({ n: count() })
        .from(agentJobs)
        .where(
          and(eq(agentJobs.feature, 'qa'), eq(agentJobs.status, 'running')),
        );
      if ((busy?.n ?? 0) >= QA_LIMITS.concurrency) return null;
      const [job] = await c.tx
        .select()
        .from(agentJobs)
        .where(
          and(
            eq(agentJobs.feature, 'qa'),
            eq(agentJobs.status, 'queued'),
            lte(agentJobs.createdAt, now),
          ),
        )
        .orderBy(asc(agentJobs.createdAt), asc(agentJobs.id))
        .limit(1)
        .for('update', { skipLocked: true });
      if (!job || signal?.aborted) return null;
      const questionId = normalizedUuid.parse(job.params.questionId);
      await startAgentRun(
        c,
        {
          feature: 'qa',
          taskName: 'qa_answer',
          promptVersion: QA_PROMPT_VERSION,
        },
        { initiatorId: job.initiatorId, params: { questionId } },
        now,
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
      return { jobId: job.id, questionId };
    },
  );
  if (!claimed) return 0;
  await answerQuestion(
    db,
    agent,
    llm,
    claimed.questionId,
    runId,
    claimed.jobId,
    env,
    signal,
  );
  return 1;
}

export async function processQaLane(
  db: Db,
  agent: Db,
  llm: LlmClient,
  now: Date,
  signal?: AbortSignal,
): Promise<number> {
  const slots = await Promise.allSettled(
    Array.from({ length: QA_LIMITS.concurrency }, () =>
      processQaSlot(db, agent, llm, now, signal),
    ),
  );
  return slots.reduce((sum, slot) => {
    if (slot.status === 'rejected') throw slot.reason;
    return sum + slot.value;
  }, 0);
}
