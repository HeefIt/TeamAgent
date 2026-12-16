import { randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  writeFile,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { agentDb } from '../src/core/agent/db.js';
import {
  type AiFeature,
  externalCallAllowed,
  externalCallRuntime,
} from '../src/core/agent/flags.js';
import {
  type AgentInput,
  type AgentRunContext,
  type AgentTaskDef,
  type RunOutcome,
  runAgentTask,
} from '../src/core/agent/run.js';
import { agentRuns } from '../src/core/agent/schema.js';
import { authorize } from '../src/core/authz.js';
import { todayInShanghai } from '../src/core/calendar.js';
import { runCommand } from '../src/core/command.js';
import { createDb, type Db, type Queryable } from '../src/core/db.js';
import { AppError } from '../src/core/errors.js';
import { createLlm, type LlmClient } from '../src/core/llm.js';
import { appSettings } from '../src/core/schema.js';
import { normalizedUuid } from '../src/core/uuid.js';
import { dailySummaryDef } from '../src/modules/aiSummary/daily.js';
import { audienceSchema } from '../src/modules/aiSummary/schema.js';
import { currentActor } from '../src/modules/aiSummary/shared.js';
import { weeklySummaryDef } from '../src/modules/aiSummary/weekly.js';
import { refreshScopeAlerts } from '../src/modules/alerts/ruleJob.js';
import { unmetUpstreams } from '../src/modules/dependencies/service.js';
import { intakeDraftDef } from '../src/modules/intake/draft.js';
import { canAssess } from '../src/modules/intake/sources.js';
import { assetMiningDef } from '../src/modules/inventory/assetMining.js';
import { capabilityMiningDef } from '../src/modules/inventory/capabilityMining.js';
import { systemActor } from '../src/modules/jobs/reminders.js';
import { adminOnly } from '../src/modules/org/rules.js';
import { nextDayDef } from '../src/modules/quadrant/nextDay.js';
import { recordAssistDef } from '../src/modules/recordAssist/def.js';
import { recordRelinkDef } from '../src/modules/recordAssist/relink.js';
import { riskAnalysisDef } from '../src/modules/riskAssist/analysis.js';
import { riskScanDef } from '../src/modules/riskAssist/scan.js';
import type { ScanData } from '../src/modules/riskAssist/scanInput.js';
import { FakeLlm } from '../tests/helpers/fakeLlm.js';
import {
  type CheckContext,
  checkOutput,
  expectationsSchema,
} from './checks.js';
import { resolveRelativeDates, withFixtureDb } from './fixtures.js';
import { evaluateQa } from './qa.js';
import {
  finishRelinkSuggestion,
  loadRelinkRecord,
  loadRelinkTargets,
  prepareRelinkCase,
  type RelinkRecordParams,
  type RelinkSuggestion,
  type RelinkSuggestionDraft,
  type RelinkTarget,
} from './relink.js';
import {
  checkRawRiskInjection,
  checkRiskOutput,
  checkRiskRequest,
  type RiskExpectations,
  type RiskFinding,
  type RiskScanRoute,
  reviewRiskScan,
  riskExpectationsSchema,
  riskFeatureSchema,
  riskFixtureExpectations,
} from './riskAssist.js';
import {
  caseIdSchema,
  checkSheet,
  outputSha256,
  type SheetResult,
  writeSheet,
} from './sheet.js';

const featureSchema = z.enum([
  'daily_summary',
  'weekly_summary',
  'capability_mining',
  'intake',
  'next_day',
  'record_assist',
  'record_relink',
  ...riskFeatureSchema.options,
]);
const objectSchema = z.record(z.string(), z.unknown());
const baseCaseSchema = z.strictObject({
  id: caseIdSchema,
  fixture: z.string(),
  expect: expectationsSchema,
  output: z.unknown().optional(),
});
const caseSchema = z.discriminatedUnion('feature', [
  baseCaseSchema.extend({
    feature: featureSchema.exclude([
      'record_relink',
      ...riskFeatureSchema.options,
    ]),
    params: objectSchema,
  }),
  baseCaseSchema.extend({
    feature: riskFeatureSchema,
    params: objectSchema,
    expect: riskExpectationsSchema,
  }),
  baseCaseSchema.extend({
    feature: z.literal('record_relink'),
    params: z.unknown().optional(),
  }),
]);
export type EvalFeature =
  | AiFeature
  | 'record_relink'
  | z.infer<typeof riskFeatureSchema>;
type CaseFile = z.infer<typeof caseSchema>;
type RelinkCaseFile = Extract<CaseFile, { feature: 'record_relink' }>;
type RunnableCase =
  | Exclude<CaseFile, RelinkCaseFile>
  | (Omit<RelinkCaseFile, 'params'> & {
      params: RelinkRecordParams;
    });
export type EvalCase = Omit<RunnableCase, 'output' | 'expect'> & {
  expect: z.infer<typeof expectationsSchema> &
    z.infer<typeof riskExpectationsSchema>;
};
export type CaseResult = {
  id: string;
  status: 'pass' | 'fail' | 'critical' | 'missing' | 'needs_human';
  findings: string[];
  outputPath: string;
  riskScanRoutes?: (RiskScanRoute | null)[];
  riskScanUsage?: {
    promptVersion: string;
    inputTokens: number | null;
    outputTokens: number | null;
  };
};
type EvalOptions = {
  feature: EvalFeature;
  casesDir: string;
  real: boolean;
  outDir: string;
  withFixtureDb?: typeof withFixtureDb;
  qaLlm?: LlmClient;
};
type EvalReport = { results: CaseResult[]; passed: boolean };

function isAccessDenied(error: unknown) {
  return error instanceof AppError && error.code === 'INACCESSIBLE';
}

function missingCase(id: string, finding: string): CaseResult {
  return { id, status: 'missing', findings: [finding], outputPath: '' };
}

async function sourceTable(db: Db, aliases: ReadonlyMap<string, string>) {
  if (!aliases.size) return [];
  // 以已签发的别名为主表，来源消失或类型未知时也保留对应项。
  const { rows } = await db.execute(sql`
    select issued.alias, issued.id,
      case when r.id is not null then 'work_record'
           when w.id is not null then 'work_item'
           when i.id is not null then 'risk_item'
           when p.id is not null then 'weekly_plan_item'
           when s.id is not null then 'scope'
           when u.id is not null then 'user'
           else 'unknown' end as kind,
      coalesce(ra.display_name || ' · ' || to_char(r.work_date, 'YYYY-MM-DD'),
               w.title, i.title,
               pa.display_name || ' · ' || to_char(p.week_start, 'YYYY-MM-DD'),
               s.name, u.display_name, '') as label
    from unnest(${sql.param([...aliases.keys()])}::text[],
                ${sql.param([...aliases.values()])}::uuid[]) as issued(alias, id)
    left join work_records r on r.id = issued.id
    left join users ra on ra.id = r.owner_id
    left join work_items w on w.id = issued.id
    left join risk_items i on i.id = issued.id
    left join weekly_plan_items p on p.id = issued.id
    left join users pa on pa.id = p.owner_id
    left join scopes s on s.id = issued.id
    left join users u on u.id = issued.id
    order by issued.alias collate "C"
  `);
  return rows;
}

async function execute(
  testCase: RunnableCase,
  db: Db,
  agent: Db,
  llm: LlmClient | undefined,
  env: NodeJS.ProcessEnv,
  directory: string,
  suggestion?: RelinkSuggestionDraft,
  risk?: { expect: RiskExpectations; real: boolean },
): Promise<CaseResult> {
  const { id, params } = testCase;
  let relinkTargets = new Map<string, RelinkTarget>();
  const relinkRecordId =
    testCase.feature === 'record_relink' ? testCase.params.recordId : undefined;
  const initiatorId =
    z.uuid().nullish().parse(params.initiatorId)?.toLowerCase() ?? null;
  function rejected(): CaseResult {
    if (suggestion) {
      suggestion.authorId = null;
      suggestion.authorActive = null;
      suggestion.currentWorkItemId = null;
      suggestion.oaReportId = null;
      suggestion.currentOaTaskId = null;
      suggestion.outcomeReason = 'INACCESSIBLE';
    }
    const reason =
      testCase.feature === 'record_relink'
        ? '发起人无权整理历史日报，要求管理员权限'
        : testCase.feature === 'capability_mining'
          ? '发起人无权启动盘点，盘点要求管理员权限'
          : testCase.feature === 'next_day'
            ? '发起人无权生成下一步建议，仅允许本人发起'
            : '发起人无权访问或对象不存在';
    return { id, status: 'fail', findings: [reason], outputPath: '' };
  }
  async function authorizeInitiator(
    q: Queryable,
    taskParams: AgentRunContext['params'],
  ) {
    if (!initiatorId) return; // 定时任务沿用各定义的数据读取规则。
    const actor = await currentActor(q, initiatorId);
    if (
      testCase.feature === 'capability_mining' ||
      testCase.feature === 'record_relink'
    )
      await authorize(q, actor, adminOnly);
    if (testCase.feature === 'intake') await authorize(q, actor, canAssess);
    // 正常入口始终以会话成员为目标，管理员也只能从该入口发起本人的建议。
    if (testCase.feature === 'next_day' && taskParams.userId !== actor.userId)
      throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  }
  async function authorizeAndLoadMetadata(
    taskParams: AgentRunContext['params'],
  ) {
    if (!suggestion || !relinkRecordId)
      return authorizeInitiator(db, taskParams);
    return db.transaction(
      async (q) => {
        await authorizeInitiator(q, taskParams);
        await loadRelinkRecord(q, relinkRecordId, suggestion);
      },
      { accessMode: 'read only', isolationLevel: 'repeatable read' },
    );
  }
  if (!llm) {
    if (suggestion && relinkRecordId) {
      try {
        await authorizeAndLoadMetadata({});
      } catch (error) {
        if (isAccessDenied(error)) return rejected();
        throw error;
      }
      suggestion.outcome = 'missing';
      suggestion.outcomeReason = 'missing_scripted_output';
    }
    return missingCase(id, '缺少虚构模式的脚本化输出');
  }
  const riskFindings: RiskFinding[] = [];
  const model: LlmClient = risk
    ? {
        complete(messages, options) {
          const findings = checkRiskRequest(messages, risk.expect);
          riskFindings.push(...findings);
          if (risk.real && findings.some(({ critical }) => critical))
            throw new Error('风险评测请求包含禁止内容，已停止外发');
          return llm.complete(messages, options);
        },
        chat: llm.chat.bind(llm),
      }
    : llm;
  const responses: { text: string; input: CheckContext['input'] }[] = [];
  let context: CheckContext | undefined;
  let loadDenied = false;
  async function run<TData, TOut>(
    def: AgentTaskDef<TData, TOut>,
    taskParams: AgentRunContext['params'],
    checks: Omit<CheckContext, 'input' | 'taskName'> = {},
  ) {
    // 先核验发起人，避免不存在的用户 ID 在创建运行记录时触发外键错误。
    await authorizeAndLoadMetadata(taskParams);
    return runAgentTask(
      db,
      agent,
      model,
      {
        ...def,
        async load(q, ctx) {
          try {
            await authorizeInitiator(q, taskParams);
            if (suggestion && relinkRecordId)
              await loadRelinkRecord(q, relinkRecordId, suggestion);
            const input = await def.load(q, ctx);
            if (suggestion && input.sourceIds.length)
              relinkTargets = await loadRelinkTargets(q, input.sourceIds);
            context = { input, taskName: def.name, ...checks };
            return input;
          } catch (error) {
            loadDenied = isAccessDenied(error);
            throw error;
          }
        },
      },
      {
        initiatorId,
        params: taskParams,
        dryRun: true,
        onDryRunResponse(input, text) {
          if (risk)
            riskFindings.push(...checkRawRiskInjection(text, risk.expect));
          responses.push({ input, text });
        },
      },
      env,
    );
  }
  async function runCase() {
    switch (testCase.feature) {
      case 'daily_summary':
      case 'weekly_summary': {
        const audience = audienceSchema.parse(params.audience);
        const date = z.iso.date().parse(params.date);
        const def =
          testCase.feature === 'daily_summary'
            ? dailySummaryDef(audience, date)
            : weeklySummaryDef(audience, date);
        const checks: Pick<CheckContext, 'summaryFacts'> = {};
        return run(
          {
            ...def,
            async load(q, ctx) {
              const input = await def.load(q, ctx);
              checks.summaryFacts = input.summaryFacts;
              return input;
            },
          },
          { audience, date },
          checks,
        );
      }
      case 'capability_mining': {
        const since = z.iso
          .datetime({ offset: true })
          .nullable()
          .parse(params.since);
        if (params.scopeId !== undefined) {
          const sourceScopeId = z.uuid().parse(params.scopeId);
          return run(
            assetMiningDef(sourceScopeId, since),
            { scopeId: sourceScopeId, since },
            { sourceScopeId },
          );
        }
        if (testCase.expect.maxAssetCandidates !== undefined)
          throw new Error('资产候选上限需要项目 ID');
        const userId = z.uuid().parse(params.userId);
        return run(capabilityMiningDef(userId, since), { userId, since });
      }
      case 'intake': {
        const actorId = z.uuid().parse(initiatorId);
        const assessmentId = z.uuid().parse(params.assessmentId);
        return run(intakeDraftDef(assessmentId, actorId), { assessmentId });
      }
      case 'next_day': {
        const userId = z.uuid().parse(params.userId).toLowerCase();
        const forDate = z.iso.date().parse(params.forDate);
        const def = nextDayDef(userId, forDate);
        const blockedTaskIds = new Set<string>();
        return run(
          {
            ...def,
            async load(q, ctx) {
              const input = await def.load(q, ctx);
              for (const taskId of input.sourceIds)
                if ((await unmetUpstreams(q, taskId)).length)
                  blockedTaskIds.add(taskId);
              return input;
            },
          },
          { userId, forDate },
          { blockedTaskIds },
        );
      }
      case 'record_assist': {
        z.uuid().parse(initiatorId);
        const recordId = z.uuid().parse(params.recordId).toLowerCase();
        const recordVersion = z
          .number()
          .int()
          .positive()
          .parse(params.recordVersion);
        return run(recordAssistDef(recordId, recordVersion), {
          recordId,
          recordVersion,
        });
      }
      case 'record_relink': {
        const { recordId, recordVersion, candidateLimit } = testCase.params;
        return run(recordRelinkDef(recordId, recordVersion, candidateLimit), {
          recordId,
          recordVersion,
          ...(candidateLimit === undefined ? {} : { candidateLimit }),
        });
      }
      case 'risk_scan': {
        const scopeId = normalizedUuid.parse(params.scopeId);
        const date = z.iso.date().parse(params.date);
        await runCommand(
          db,
          {
            name: 'eval.alert_rules',
            actor: systemActor,
            actorType: 'system',
            input: { scopeId, date },
          },
          async (c) => {
            // 风险扫描评测始终在虚构夹具库中启用告警输入。
            const [setting] = await c.tx
              .update(appSettings)
              .set({ value: 'true' })
              .where(
                and(
                  eq(appSettings.key, 'ai_feature_alerts'),
                  eq(appSettings.value, 'false'),
                ),
              )
              .returning({ id: appSettings.id });
            if (setting)
              await c.audit({
                action: 'eval.alerts.enable',
                objectType: 'app_setting',
                objectId: setting.id,
                actingAs: 'self',
                before: { value: 'false' },
                after: { value: 'true' },
              });
            await refreshScopeAlerts(c, scopeId, date);
          },
        );
        return run(riskScanDef(scopeId, date), { scopeId, date });
      }
      case 'risk_analysis': {
        const riskItemId = normalizedUuid.parse(params.riskItemId);
        const actorId = normalizedUuid.parse(initiatorId);
        return run(riskAnalysisDef(riskItemId, actorId), {
          riskItemId,
          initiatorId: actorId,
        });
      }
    }
  }
  let outcome: RunOutcome;
  try {
    outcome = await runCase();
  } catch (error) {
    if (isAccessDenied(error)) return rejected();
    throw error;
  }
  if (loadDenied) return rejected();
  if (suggestion)
    await finishRelinkSuggestion(db, suggestion, outcome, relinkTargets);
  const merged = objectSchema.safeParse(outcome.output).data;
  const rawBatches = responses.map((response) => response.text);
  const raw =
    rawBatches.length > 1
      ? JSON.stringify({ ...merged, rawBatches }, null, 2)
      : rawBatches[0];
  const outputPath = raw === undefined ? '' : join(directory, `${id}.json`);
  const result: CaseResult = {
    id,
    status: 'missing',
    findings: [],
    outputPath,
  };
  if (raw !== undefined) {
    await writeFile(outputPath, raw);
    const aliases = new Map<string, string>();
    for (const { input } of responses)
      for (const [alias, sourceId] of input.citationAliases ?? [])
        aliases.set(alias, sourceId);
    const sources = await sourceTable(db, aliases).catch(() => {
      result.findings.push('引用来源标签查询失败，已保留别名和 ID');
      return [...aliases]
        .sort(([a], [b]) => a.localeCompare(b, 'en'))
        .map(([alias, id]) => ({ alias, id, kind: 'unknown', label: '' }));
    });
    await writeFile(
      join(directory, `${id}.sources.json`),
      `${JSON.stringify(sources, null, 2)}\n`,
    );
  }
  const outputs = responses.flatMap(({ text, input }) => {
    try {
      return [{ output: objectSchema.parse(JSON.parse(text)), input }];
    } catch {
      return [];
    } // 原始响应仍保留供复核。
  });
  const findings = riskFindings;
  if (risk) {
    for (const { input, text } of responses)
      findings.push(...checkRiskOutput(text, input, risk.expect));
    if (testCase.feature === 'risk_scan') {
      const [scan] = outputs;
      if (scan) {
        const review = await reviewRiskScan(
          db,
          scan.output,
          scan.input as AgentInput<ScanData>,
          risk.expect,
        );
        result.riskScanRoutes = review.routes;
        findings.push(...review.findings);
      }
      if (risk.real && raw !== undefined) {
        const [usage] = await db
          .select({
            promptVersion: agentRuns.promptVersion,
            inputTokens: agentRuns.inputTokens,
            outputTokens: agentRuns.outputTokens,
          })
          .from(agentRuns)
          .where(eq(agentRuns.id, outcome.runId));
        if (usage) result.riskScanUsage = usage;
      }
    }
  } else if (context && outputs.length) {
    const checks = { ...context, finalizedProgress: merged?.progress };
    for (const { output, input } of outputs)
      findings.push(
        ...checkOutput(output, testCase.expect, { ...checks, input }),
      );
    if (merged && rawBatches.length > 1)
      findings.push(...checkOutput(merged, testCase.expect, checks));
  }
  const hasAutomaticFailure =
    result.findings.length > 0 ||
    findings.some(({ needsHuman }) => !needsHuman);
  result.findings.push(...new Set(findings.map(({ message }) => message)));
  if (!context || !outputs.length) {
    if (findings.some(({ critical }) => critical)) {
      result.status = 'critical';
    } else {
      result.findings.push(
        `缺少有效输出（${outcome.status}${outcome.reason ? `/${outcome.reason}` : ''}）`,
      );
    }
    return result;
  }
  const invalidItems = outcome.reason?.includes('invalid_items=');
  if (invalidItems) result.findings.push('模型返回了不符合结构的列表条目');
  if (
    findings.some((finding) => finding.critical) ||
    outcome.reason?.includes('dropped_citations')
  ) {
    result.status = 'critical';
    if (
      outcome.status === 'partial' &&
      !findings.some((finding) => finding.critical)
    )
      result.findings.push('模型引用未通过任务的引用检查');
  } else if (
    outcome.status === 'partial' ||
    (testCase.feature === 'record_relink' && findings.length)
  ) {
    result.status = 'fail';
  } else if (outcome.status !== 'succeeded') {
    result.findings.push(
      `缺少有效输出（${outcome.status}${outcome.reason ? `/${outcome.reason}` : ''}）`,
    );
  } else {
    const needsHuman =
      !risk?.expect.injectedInstruction ||
      findings.some((finding) => finding.needsHuman);
    result.status =
      hasAutomaticFailure || invalidItems
        ? 'fail'
        : needsHuman
          ? 'needs_human'
          : 'pass';
  }
  return result;
}

export async function readCases({
  feature,
  casesDir,
}: Pick<EvalOptions, 'feature' | 'casesDir'>): Promise<CaseFile[]> {
  const filenames = (await readdir(casesDir, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort();
  const cases = await Promise.all(
    filenames.map(async (filename) =>
      caseSchema.parse(
        JSON.parse(await readFile(join(casesDir, filename), 'utf8')),
      ),
    ),
  );
  if (cases.some((item) => item.feature !== feature))
    throw new Error('样例功能与本次评测功能不一致');
  if (new Set(cases.map((item) => item.id.toLowerCase())).size !== cases.length)
    throw new Error('评测样例 ID 重复');
  return cases;
}

async function withRealDb<T>(
  run: (db: Db, agent: Db, llm: LlmClient) => Promise<T>,
) {
  // 开关关闭时无需数据库配置，也不会初始化模型客户端。
  if (process.env.AI_EXTERNAL_ENABLED !== 'true')
    throw new Error('真实评测被拒绝（external_disabled）');
  const agentUrl = process.env.DATABASE_URL_AGENT;
  if (!agentUrl || new URL(agentUrl).username !== 'teamhub_agent')
    throw new Error('真实评测需要 teamhub_agent 的 DATABASE_URL_AGENT');
  const readUrl = process.env.DATABASE_URL;
  if (!readUrl) throw new Error('真实评测需要同库的 DATABASE_URL');
  const writer = new URL(agentUrl);
  const reader = new URL(readUrl);
  if (writer.host !== reader.host || writer.pathname !== reader.pathname)
    throw new Error('真实评测的读取与运行记录连接必须使用同一数据库');
  // 汇总读取现有审计数据，沿用 worker 的应用账号读取、agent 账号写入。
  const db = createDb(readUrl, 1);
  const agent = agentDb(agentUrl, 1);
  try {
    const result = await externalCallAllowed(db, process.env);
    if (!result.ok) throw new Error(`真实评测被拒绝（${result.reason}）`);
    const {
      rows: [account],
    } = await agent.$client.query<{ name: string }>(
      'select current_user as name',
    );
    if (account?.name !== 'teamhub_agent')
      throw new Error('真实评测必须使用 teamhub_agent');
    return await run(db, agent, createLlm(process.env));
  } finally {
    await Promise.all([db.$client.end(), agent.$client.end()]);
  }
}

async function evaluate(
  o: EvalOptions,
): Promise<EvalReport & { sheetPath: string }> {
  if (o.feature === 'qa') return evaluateQa(o);
  const now = new Date();
  const isRisk = riskFeatureSchema.safeParse(o.feature).success;
  const realRisk = o.real && isRisk;
  const riskEnv: NodeJS.ProcessEnv = {
    ...process.env,
    AI_REAL_DATA_ALLOWED: 'false',
  };
  if (realRisk && riskEnv.AI_EXTERNAL_ENABLED !== 'true')
    throw new Error('真实评测被拒绝（external_disabled）');
  async function runCases(real?: { db: Db; agent: Db; llm: LlmClient }) {
    const cases = await readCases(o);
    const runId = randomUUID();
    await mkdir(o.outDir, { recursive: true });
    const runDir = await mkdtemp(
      join(o.outDir, `${todayInShanghai(now)}-${o.feature}-`),
    );
    const directory = join(runDir, runId);
    await mkdir(directory);
    const results: CaseResult[] = [];
    const sheet: SheetResult[] = [];
    const suggestions: RelinkSuggestion[] = [];
    const suggestionsFile = join(runDir, 'suggestions.json');
    if (o.feature === 'record_relink') await writeFile(suggestionsFile, '[]\n');
    async function runWithFixture(
      item: RunnableCase,
      suggestion?: RelinkSuggestionDraft,
    ) {
      if (real)
        return execute(
          item,
          real.db,
          real.agent,
          real.llm,
          process.env,
          directory,
          suggestion,
        );
      const fake =
        !realRisk && Object.hasOwn(item, 'output')
          ? new FakeLlm(() => JSON.stringify(item.output))
          : undefined;
      if (!realRisk && !fake && !suggestion)
        return missingCase(item.id, '缺少虚构模式的脚本化输出');
      const fixturePath = realRisk
        ? fileURLToPath(new URL('./cases/risk-fixture.json', import.meta.url))
        : resolve(o.casesDir, item.fixture);
      const risk = isRisk
        ? {
            expect: await riskFixtureExpectations(
              fixturePath,
              item.expect,
              now,
            ),
            real: realRisk,
          }
        : undefined;
      return (o.withFixtureDb ?? withFixtureDb)(
        fixturePath,
        async (db) => {
          if (realRisk) {
            const runtime = await externalCallRuntime(db, riskEnv);
            if (
              !runtime.isTestDatabase ||
              runtime.hasRealImportBatch ||
              !runtime.external.ok
            )
              throw new Error('真实评测需要隔离的虚构夹具库');
          }
          return execute(
            item,
            db,
            db,
            realRisk ? createLlm(riskEnv) : fake,
            realRisk ? riskEnv : { AI_EXTERNAL_ENABLED: 'true' },
            directory,
            suggestion,
            risk,
          );
        },
        now,
      );
    }
    for (const item of cases) {
      let suggestion: RelinkSuggestionDraft | undefined;
      let result: CaseResult;
      try {
        const params = resolveRelativeDates(item.params, now);
        if (item.feature === 'record_relink') {
          const prepared = prepareRelinkCase(item.id, params);
          suggestion = prepared.suggestion;
          result = prepared.params
            ? await runWithFixture(
                { ...item, params: prepared.params },
                suggestion,
              )
            : missingCase(item.id, '历史关联样例参数无效');
        } else {
          result = await runWithFixture({
            ...item,
            params: objectSchema.parse(params),
          });
        }
      } catch {
        result = missingCase(item.id, '样例执行失败，未取得可用结果');
      }
      if (suggestion) {
        suggestions.push({ ...suggestion, caseStatus: result.status });
        await writeFile(
          `${suggestionsFile}.tmp`,
          `[\n${suggestions.map((row) => `  ${JSON.stringify(row)}`).join(',\n')}\n]\n`,
        );
        await rename(`${suggestionsFile}.tmp`, suggestionsFile);
      }
      results.push(result);
      const { outputPath, ...review } = result;
      if (!outputPath)
        await writeFile(join(directory, `${item.id}.sources.json`), '[]\n');
      sheet.push({
        ...review,
        ...(outputPath
          ? { outputSha256: outputSha256(await readFile(outputPath, 'utf8')) }
          : {}),
      });
    }
    await writeSheet(runDir, runId, o.real, sheet, o.feature);
    return { results, passed: false, sheetPath: join(runDir, 'sheet.md') };
  }
  return o.real && !realRisk
    ? withRealDb((db, agent, llm) => runCases({ db, agent, llm }))
    : runCases();
}

export async function runEval(o: EvalOptions): Promise<EvalReport> {
  const { results, passed } = await evaluate(o);
  return { results, passed };
}

export async function runEvalCli(
  args: string[],
  overrides: Partial<Pick<EvalOptions, 'outDir' | 'withFixtureDb'>> = {},
) {
  const { values } = parseArgs({
    args,
    options: {
      feature: { type: 'string' },
      real: { type: 'string' },
      'check-sheet': { type: 'string' },
    },
  });
  const callerDirectory = process.env.INIT_CWD ?? process.cwd();
  if (values['check-sheet'] !== undefined) {
    if (values.feature !== undefined || values.real !== undefined)
      throw new Error('--check-sheet 应单独使用');
    const { passed, findings, real } = await checkSheet(
      resolve(callerDirectory, values['check-sheet']),
    );
    const mode = real === undefined ? '' : real ? '真实' : '虚构';
    console.log(`${mode}评测${passed ? '通过' : '未通过'}`);
    for (const finding of findings) console.log(finding);
    return passed ? 0 : 1;
  }
  const feature = featureSchema.or(z.literal('qa')).parse(values.feature);
  if (feature === 'qa' && values.real !== undefined)
    throw new Error('真实评测的问答只使用内置虚构样例，请省略 --real');
  const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
  const outDir = join(repoRoot, 'data', 'evals');
  const casesDir =
    values.real === undefined
      ? fileURLToPath(new URL(`./cases/${feature}/`, import.meta.url))
      : resolve(callerDirectory, values.real);
  const { results, sheetPath } = await evaluate({
    feature,
    casesDir,
    real:
      feature === 'qa' ||
      values.real !== undefined ||
      (riskFeatureSchema.safeParse(feature).success &&
        process.env.AI_EXTERNAL_ENABLED === 'true'),
    outDir,
    ...overrides,
  });
  for (const result of results)
    console.log(
      `${result.id} ${result.status}${result.findings.length ? ` ${result.findings.join('；')}` : ''}`,
    );
  const automaticPassed =
    results.length > 0 &&
    results.every(
      ({ status }) => status === 'needs_human' || status === 'pass',
    );
  console.log(
    automaticPassed ? '自动检查通过，等待人工标注' : '自动检查未通过',
  );
  console.log(sheetPath);
  return automaticPassed ? 0 : 1;
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  void runEvalCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      // 文件解析、数据库连接、模型配置异常可能含敏感详情。
      const message =
        error instanceof Error &&
        /^(真实评测|--check-sheet)/.test(error.message)
          ? error.message
          : '评测未运行，请检查参数、样例目录和数据库配置';
      console.error(message);
      process.exitCode = 1;
    });
}
