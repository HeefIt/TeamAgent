import { randomUUID } from 'node:crypto';
import { and, eq, exists } from 'drizzle-orm';
import { z } from 'zod';
import type { Db, Queryable } from '../db.js';
import { type LlmClient, LlmError, ModelRequestBlocked } from '../llm.js';
import { auditEvents } from '../schema.js';
import {
  collectReferences,
  droppedCitations,
  mapIdFields,
} from './citations.js';
import { type AgentCommandContext, runAgentCommand } from './command.js';
import {
  type AiFeature,
  aiEnabled,
  externalCallAllowed,
  externalExcludedScopeIds,
} from './flags.js';
import { parseModelOutput } from './output.js';
import { buildMessages } from './prompt.js';
import { agentJobs, agentRuns } from './schema.js';
import { guardLlm, withTransaction } from './txContext.js';

export const LONG_MODEL_TIMEOUT_MS = 180_000;

export type AgentRunContext = {
  initiatorId: string | null;
  // 只传日期、ID、选项等任务参数；输入正文只允许由 load 返回。
  params: Record<string, unknown>;
  dryRun?: boolean;
  // 演练在内存中核对原始响应及产生它的输入；不写入运行参数或审计。
  onDryRunResponse?(input: AgentInput<unknown>, text: string): void;
};
export type AgentInput<TData> = {
  data: TData;
  skipReason?:
    | 'no_reviewer'
    | 'record_changed'
    | 'record_unavailable'
    | 'no_changes'
    | 'daily_limit'
    | 'quota_exhausted'
    | 'scope_external_disabled'
    | 'scope_inactive';
  sourceIds: string[];
  // 仅本次运行使用，模型只见别名，来源审计保留真实 ID。
  citationAliases?: ReadonlyMap<string, string>;
  excludedScopeCount: number;
};
type InvalidOutputCheck = (
  q: Queryable,
) => Promise<AgentInput<unknown>['skipReason']>;
export type BatchConsolidation<TOut> = {
  prepare(
    out: TOut,
    aliasById: ReadonlyMap<string, string>,
  ):
    | {
        instructions: string;
        data: unknown;
        candidateIds: string[];
        parse(json: unknown): {
          output: TOut;
          invalidItems: number;
          droppedCitations: string[];
          allInvalid: boolean;
        };
      }
    | undefined;
  limit(out: TOut): { output: TOut; truncated: number };
};
export type AgentTaskDef<TData, TOut> = {
  feature: AiFeature;
  name: string;
  promptVersion: string;
  instructions: string;
  timeoutMs?: number;
  batching?: {
    sourceBatches(input: AgentInput<TData>): string[][];
    loadBatch(q: Queryable, sourceIds: string[]): Promise<AgentInput<TData>>;
    merge(outputs: TOut[], input: AgentInput<TData>): TOut;
    consolidation?: BatchConsolidation<TOut>;
  };
  load(
    q: Queryable,
    ctx: AgentRunContext & { runId?: string },
  ): Promise<AgentInput<TData>>;
  schema: z.ZodType<TOut>;
  parseOutput?(
    json: unknown,
    issued: ReadonlyMap<string, string>,
  ): ReturnType<typeof parseModelOutput<TOut>>;
  skipReasonOnInvalidOutput?: InvalidOutputCheck;
  outputIdFields?: ReadonlySet<string>;
  itemLists?: readonly string[];
  finalizeOutput?(
    out: TOut,
    input: AgentInput<TData>,
  ): { output: TOut; reason?: string; partial?: boolean };
  citationsOf(out: TOut): string[];
  stripCitations(out: TOut, drop: Set<string>): TOut;
  save(
    c: AgentCommandContext,
    out: TOut,
    meta: {
      runId: string;
      input: AgentInput<TData>;
      droppedCitations?: string[];
    },
  ): Promise<void>;
};
export type RunStatus = 'succeeded' | 'partial' | 'failed' | 'skipped';
export class SourceAccessChangedError extends Error {}
// 从保存事务抛出时先回滚已写入的结果，再正常结束过期任务。
export class AgentTaskSkipped extends Error {
  constructor(readonly reason: NonNullable<AgentInput<unknown>['skipReason']>) {
    super(reason);
  }
}
export type RunOutcome = {
  runId: string;
  status: RunStatus;
  reason?: string;
  output?: unknown;
};
type RunMetadata = Pick<
  typeof agentRuns.$inferInsert,
  'feature' | 'taskName' | 'promptVersion'
>;
const uuidShape = z.guid();

// 正式运行在完成事务内写入审计，dryRun 只更新 agent_runs。
export function hasAgentRunFinishAudit(q: Queryable) {
  return exists(
    q
      .select({ id: auditEvents.id })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.objectId, agentRuns.id),
          eq(auditEvents.objectType, 'agent_run'),
          eq(auditEvents.actorType, 'agent'),
          eq(auditEvents.action, 'agent.run.finish'),
        ),
      ),
  );
}

// 队列领取与运行记录创建共用事务，进程中断时仍有可追溯的 runId。
export async function startAgentRun(
  c: AgentCommandContext,
  meta: RunMetadata,
  ctx: AgentRunContext,
  startedAt?: Date,
) {
  await c.tx.insert(agentRuns).values({
    id: c.runId,
    startedAt,
    ...meta,
    initiatorId: ctx.initiatorId,
    params: ctx.params,
    // 未完成绝不预写成功；finished_at=null 表示尚未完成或进程中断。
    status: 'failed',
    reason: 'interrupted',
  });
  if (!ctx.dryRun)
    await c.audit({
      action: 'agent.run.start',
      objectType: 'agent_run',
      objectId: c.runId,
      before: null,
      after: { status: 'failed', reason: 'interrupted' },
    });
}

async function finish(
  c: AgentCommandContext,
  status: RunStatus,
  reason: string | null,
  metadata: Partial<typeof agentRuns.$inferInsert>,
  dryRun: boolean | undefined,
  jobId?: string,
  checks?: {
    saveOutput?: () => Promise<void>;
    skipReasonOnInvalidOutput?: InvalidOutputCheck;
  },
) {
  const [before] = await c.tx
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, c.runId))
    .for('update');
  if (!before || before.finishedAt) throw new Error('运行记录不可完成');
  // 等待运行锁期间可能已提交新版本；在写运行、队列和审计前统一决定终态。
  const skipReason = await checks?.skipReasonOnInvalidOutput?.(c.tx);
  if (skipReason) {
    status = 'skipped';
    reason = skipReason;
    metadata = { ...metadata, droppedCitations: [] };
  }
  // 与中断回收共用运行锁，覆盖最终来源复核、候选写入及终态更新。
  if (!dryRun) await checks?.saveOutput?.();
  // 模型可能把正文当作引用。所有终态都在写库边界只保留 UUID，其余只记去重数量。
  const droppedIds = metadata.droppedCitations?.filter(
    (id) => uuidShape.safeParse(id).success,
  );
  const nonUuidCount =
    (metadata.droppedCitations?.length ?? 0) - (droppedIds?.length ?? 0);
  const storedReason = nonUuidCount
    ? `${reason} (non_uuid=${nonUuidCount})`
    : reason;
  await c.tx
    .update(agentRuns)
    .set({
      ...metadata,
      droppedCitations: droppedIds,
      status,
      reason: storedReason,
      finishedAt: new Date(),
    })
    .where(eq(agentRuns.id, c.runId));
  if (jobId) {
    const [job] = await c.tx
      .update(agentJobs)
      .set({ status: status === 'failed' ? 'failed' : 'done' })
      .where(
        and(
          eq(agentJobs.id, jobId),
          eq(agentJobs.runId, c.runId),
          eq(agentJobs.status, 'running'),
        ),
      )
      .returning({ id: agentJobs.id });
    if (!job) throw new Error('任务状态冲突');
  }
  if (!dryRun)
    await c.audit({
      action: 'agent.run.finish',
      objectType: 'agent_run',
      objectId: c.runId,
      before: { status: before.status, reason: before.reason },
      after: { status, reason: storedReason, ...(jobId ? { jobId } : {}) },
    });
  return skipReason;
}

export async function failAgentRun(
  agent: Db,
  runId: string,
  reason: string,
  jobId?: string,
) {
  await runAgentCommand(agent, { name: 'agent.run.fail', runId }, (c) =>
    finish(c, 'failed', reason, {}, false, jobId),
  );
}

// 内部入口：queue 已在领取事务中创建记录；不再创建第二份运行。
export async function executeAgentTask<TData, TOut>(
  db: Db,
  agent: Db,
  llm: LlmClient,
  def: AgentTaskDef<TData, TOut>,
  ctx: AgentRunContext,
  runId: string,
  jobId?: string,
  env = process.env,
): Promise<RunOutcome> {
  const metadata: Partial<typeof agentRuns.$inferInsert> = {};
  let invalidItems = 0;
  let stage = 'check_failed';
  let checkInvalidOutput: InvalidOutputCheck | undefined;
  const skip = async (reason: string): Promise<RunOutcome> => {
    await runAgentCommand(agent, { name: 'agent.run.skip', runId }, (c) =>
      finish(c, 'skipped', reason, metadata, ctx.dryRun, jobId),
    );
    return { runId, status: 'skipped', reason };
  };
  try {
    let excludedAtLoad = new Set<string>();
    const requestDenied = async (q: Queryable) => {
      if (!ctx.dryRun && !(await aiEnabled(q, def.feature)))
        return 'ai_disabled';
      const external = await externalCallAllowed(q, env);
      return external.ok ? undefined : external.reason;
    };
    // 护栏与模型输入共用快照，避免读到护栏放行后才提交的非虚构批次。
    const checkedRead = (load: (q: Queryable) => Promise<AgentInput<TData>>) =>
      db.transaction(
        (tx) =>
          withTransaction(async () => {
            stage = 'check_failed';
            const denied = await requestDenied(tx);
            if (denied) return denied;
            excludedAtLoad = await externalExcludedScopeIds(tx);
            stage = 'load_failed';
            const input = await load(tx);
            return input.skipReason ?? input;
          }),
        { accessMode: 'read only', isolationLevel: 'repeatable read' },
      );
    const input = await checkedRead((q) => def.load(q, { ...ctx, runId }));
    if (typeof input === 'string') return await skip(input);
    metadata.excludedScopeCount = input.excludedScopeCount;
    const batching = def.batching;
    const batches = batching?.sourceBatches(input) ?? [input.sourceIds];
    const aliasById = new Map(
      [...new Set(input.sourceIds)].sort().map((id, i) => [id, `r${i + 1}`]),
    );
    let submittedItems = 0;
    let validItems = 0;
    const outputs: TOut[] = [];
    const dropped = new Set<string>();
    const sent = new Set<string>();
    const callModel = async (
      instructions: string,
      data: unknown,
      auditInput: AgentInput<unknown>,
    ): Promise<unknown> => {
      if (jobId && outputs.length) {
        await runAgentCommand(
          agent,
          { name: 'agent.run.batch', runId },
          async (c) => {
            const [run] = await c.tx
              .select({ finishedAt: agentRuns.finishedAt })
              .from(agentRuns)
              .where(eq(agentRuns.id, runId))
              .for('update');
            if (!run || run.finishedAt) throw new Error('运行记录已结束');
            await c.audit({
              action: 'agent.run.batch',
              objectType: 'agent_run',
              objectId: runId,
              after: { completedBatches: outputs.length },
            });
          },
        );
      }
      // 批次审计和网关兼容回退都可能跨越外发许可的变更。
      const recheck = () =>
        db.transaction(
          async (tx) => {
            const denied = await requestDenied(tx);
            if (denied) throw new ModelRequestBlocked(denied);
            const excluded = await externalExcludedScopeIds(tx);
            if ([...excluded].some((id) => !excludedAtLoad.has(id)))
              throw new ModelRequestBlocked('source_access_changed');
          },
          { accessMode: 'read only', isolationLevel: 'repeatable read' },
        );
      await recheck();
      stage = 'model_failed';
      const result = await guardLlm(llm).complete(
        buildMessages(instructions, data),
        {
          timeoutMs: def.timeoutMs ?? 60_000,
          maxTokens: 4096,
          beforeRetry: recheck,
        },
      );
      if (ctx.dryRun) ctx.onDryRunResponse?.(auditInput, result.text);
      metadata.model = result.model;
      metadata.inputTokens =
        (metadata.inputTokens ?? 0) + result.usage.inputTokens;
      metadata.outputTokens =
        (metadata.outputTokens ?? 0) + result.usage.outputTokens;
      stage = 'invalid_json';
      const json: unknown = JSON.parse(result.text);
      stage = 'invalid_schema';
      return json;
    };
    for (const sourceIds of batches) {
      const batch = batching
        ? await checkedRead((q) => batching.loadBatch(q, sourceIds))
        : input;
      if (typeof batch === 'string') return await skip(batch);
      stage = 'invalid_citations';
      for (const id of batch.sourceIds) sent.add(id);
      metadata.sourceIds = [...sent];
      const permitted = new Set(batch.sourceIds);
      const citationAliases = new Map<string, string>();
      const modelData = mapIdFields(batch.data, (id) => {
        const alias = aliasById.get(id);
        if (!alias || !permitted.has(id))
          throw new Error('资料标识不属于本批来源');
        citationAliases.set(alias, id);
        return alias;
      });
      const json = await callModel(def.instructions, modelData, {
        ...batch,
        citationAliases,
      });
      const parsed = def.parseOutput
        ? def.parseOutput(json, citationAliases)
        : parseModelOutput(def.schema, json, def.itemLists);
      let output = parsed.output;
      submittedItems += parsed.submitted;
      validItems += parsed.valid;
      invalidItems += parsed.discarded.length;
      stage = 'invalid_citations';
      const modelIds = [...citationAliases.keys()];
      const drop = droppedCitations(
        [
          ...def.citationsOf(output),
          ...collectReferences(parsed.discarded, def.outputIdFields),
        ],
        modelIds,
      );
      for (const id of drop) dropped.add(id);
      metadata.droppedCitations = [...dropped];
      if (drop.size)
        output = def.schema.parse(def.stripCitations(output, drop));
      if (droppedCitations(def.citationsOf(output), modelIds).size)
        throw new Error('引用清理失败');
      outputs.push(
        mapIdFields(
          output,
          (alias) => {
            const id = citationAliases.get(alias);
            if (!id) throw new Error('引用别名无效');
            return id;
          },
          def.outputIdFields,
        ),
      );
    }
    const [first] = outputs;
    if (first === undefined) throw new Error('缺少模型批次');
    if (submittedItems > 0 && validItems === 0) {
      stage = 'invalid_schema';
      if (!batching) checkInvalidOutput = def.skipReasonOnInvalidOutput;
      throw new Error('全部条目无效');
    }
    let out = batching ? batching.merge(outputs, input) : first;
    let truncated = 0;
    if (batching?.consolidation) {
      // 单批直接限量。多批精确同名合并后，至少两条候选才需要整理。
      const request =
        batches.length > 1
          ? batching.consolidation.prepare(out, aliasById)
          : undefined;
      if (request) {
        // 任一批的文字都可能受未引用的来源影响，整理外发前复核所有批次。
        const current = await checkedRead((q) =>
          batching.loadBatch(q, [...sent]),
        );
        if (typeof current === 'string') return await skip(current);
        const json = await callModel(request.instructions, request.data, {
          data: request.data,
          sourceIds: request.candidateIds,
          excludedScopeCount: current.excludedScopeCount,
        });
        const parsed = request.parse(json);
        invalidItems += parsed.invalidItems;
        for (const id of parsed.droppedCitations) dropped.add(id);
        metadata.droppedCitations = [...dropped];
        if (parsed.allInvalid) throw new Error('全部整理条目无效');
        out = parsed.output;
      }
      const limited = batching.consolidation.limit(out);
      out = limited.output;
      truncated = limited.truncated;
    }
    const primaryReason = dropped.size ? 'dropped_citations' : 'invalid_schema';
    const validationReason = invalidItems
      ? `${primaryReason} (invalid_items=${invalidItems})`
      : dropped.size
        ? primaryReason
        : null;
    const limitReason = truncated
      ? `${validationReason ?? 'candidate_limit'} (truncated_candidates=${truncated})`
      : validationReason;
    const finalized = def.finalizeOutput?.(out, input);
    if (finalized) out = finalized.output;
    const status =
      validationReason || finalized?.partial ? 'partial' : 'succeeded';
    const reason =
      [limitReason, finalized?.reason].filter(Boolean).join(' ') || null;
    stage = 'save_failed';
    await runAgentCommand(agent, { name: 'agent.run.save', runId }, (c) =>
      finish(c, status, reason, metadata, ctx.dryRun, jobId, {
        saveOutput: () =>
          def.save(c, out, { runId, input, droppedCitations: [...dropped] }),
      }),
    );
    return {
      runId,
      status,
      ...(reason ? { reason } : {}),
      ...(ctx.dryRun ? { output: out } : {}),
    };
  } catch (error) {
    if (
      error instanceof AgentTaskSkipped ||
      error instanceof ModelRequestBlocked
    )
      return skip(error.reason);
    // 不保存异常 message/cause、模型正文或 Zod 错误，避免泄露输入或密钥。
    const reason =
      error instanceof SourceAccessChangedError
        ? '生成期间来源权限变化'
        : error instanceof LlmError
          ? `model_${error.kind}`
          : stage;
    const skipReason = await runAgentCommand(
      agent,
      { name: 'agent.run.fail', runId },
      (c) =>
        finish(
          c,
          'failed',
          invalidItems ? `${reason} (invalid_items=${invalidItems})` : reason,
          metadata,
          ctx.dryRun,
          jobId,
          { skipReasonOnInvalidOutput: checkInvalidOutput },
        ),
    );
    return skipReason
      ? { runId, status: 'skipped', reason: skipReason }
      : { runId, status: 'failed', reason };
  }
}

export async function runAgentTask<TData, TOut>(
  db: Db,
  agent: Db,
  llm: LlmClient,
  def: AgentTaskDef<TData, TOut>,
  ctx: AgentRunContext,
  env = process.env,
): Promise<RunOutcome> {
  const runId = randomUUID();
  await runAgentCommand(agent, { name: 'agent.run.start', runId }, (c) =>
    startAgentRun(
      c,
      {
        feature: def.feature,
        taskName: def.name,
        promptVersion: def.promptVersion,
      },
      ctx,
    ),
  );
  return executeAgentTask(db, agent, llm, def, ctx, runId, undefined, env);
}
