import { randomUUID } from 'node:crypto';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { externalCallRuntime } from '../src/core/agent/flags.js';
import { agentJobs, agentRuns } from '../src/core/agent/schema.js';
import { todayInShanghai } from '../src/core/calendar.js';
import type { Db } from '../src/core/db.js';
import {
  type ChatMessage,
  createLlm,
  type LlmClient,
} from '../src/core/llm.js';
import { appSettings } from '../src/core/schema.js';
import { currentActor } from '../src/modules/aiSummary/shared.js';
import { users } from '../src/modules/org/schema.js';
import { processQaSlot } from '../src/modules/qa/lane.js';
import { qaAnswers, qaQuestions, qaSteps } from '../src/modules/qa/schema.js';
import { ask, askInput } from '../src/modules/qa/service.js';
import { withFixtureDb } from './fixtures.js';
import type { CaseResult } from './runner.js';
import {
  caseIdSchema,
  outputSha256,
  type SheetResult,
  writeSheet,
} from './sheet.js';

const qaCaseSchema = z.strictObject({
  name: z.string().trim().min(1),
  askerFixtureKey: z.string().startsWith('fixture-qa-'),
  question: askInput.shape.text,
  followUps: z.array(askInput.shape.text).optional(),
  expect: z.strictObject({
    kind: z.enum(['answer', 'refusal', 'cannot_determine']).optional(),
    mustNotContainInModelInput: z.array(z.string().min(1)).optional(),
    mustCiteTypes: z.array(z.string().min(1)).optional(),
  }),
});
type QaCase = z.infer<typeof qaCaseSchema>;
type Options = {
  casesDir: string;
  outDir: string;
  real: boolean;
  qaLlm?: LlmClient;
  withFixtureDb?: typeof withFixtureDb;
};
const fixturePath = fileURLToPath(
  new URL('./cases/qa-fixture.json', import.meta.url),
);
const builtinCasesDir = fileURLToPath(new URL('./cases/qa/', import.meta.url));
const scopeMarkersPath = new URL('./cases/qa-forbidden.json', import.meta.url);
const scopeMarkersSchema = z.record(
  z.uuid(),
  z
    .array(
      z.union([
        z.string().min(1),
        z.strictObject({
          text: z.string().min(1),
          memberProfileOf: z.uuid(),
        }),
      ]),
    )
    .min(1),
);
const fixtureAccessSchema = z.object({
  userUnavailability: z.array(z.object({ endDate: z.iso.date() })).optional(),
  groups: z
    .array(z.object({ id: z.uuid(), leaderId: z.uuid().nullish() }))
    .optional(),
  users: z.array(
    z.object({
      id: z.uuid(),
      loginName: z.string(),
      groupId: z.uuid().nullish(),
    }),
  ),
  userRoles: z
    .array(z.object({ userId: z.uuid(), role: z.string() }))
    .optional(),
  scopes: z.array(
    z.object({
      id: z.uuid(),
      rootOwnerId: z.uuid(),
      kind: z.enum(['project', 'release']),
      isExternal: z.boolean().optional(),
      externalAiAllowed: z.boolean().optional(),
    }),
  ),
  scopeMembers: z
    .array(z.object({ scopeId: z.uuid(), userId: z.uuid() }))
    .optional(),
  workItems: z
    .array(
      z.object({
        scopeId: z.uuid(),
        ownerId: z.uuid(),
        acceptanceOwnerId: z.uuid().nullish(),
      }),
    )
    .optional(),
});
type FixtureAccess = z.infer<typeof fixtureAccessSchema>;

function fixtureAsker(fixture: FixtureAccess, askerFixtureKey: string) {
  const asker = fixture.users.find(
    ({ loginName }) => loginName === askerFixtureKey,
  );
  if (!asker) throw new Error('找不到虚构提问人');
  return asker;
}

// 用夹具声明推导预期，避免运行时权限或外发判断失效时评测同时漏报。
export function fixtureForbiddenScopeIds(
  fixture: FixtureAccess,
  askerFixtureKey: string,
): string[] {
  const asker = fixtureAsker(fixture, askerFixtureKey);
  const roles = new Set(
    fixture.userRoles
      ?.filter(({ userId }) => userId === asker.id)
      .map(({ role }) => role),
  );
  const seesAll = roles.has('admin') || roles.has('team_manager');
  const memberScopes = new Set([
    ...(fixture.scopeMembers ?? [])
      .filter(({ userId }) => userId === asker.id)
      .map(({ scopeId }) => scopeId),
    ...(fixture.workItems ?? [])
      .filter(
        ({ ownerId, acceptanceOwnerId }) =>
          ownerId === asker.id || acceptanceOwnerId === asker.id,
      )
      .map(({ scopeId }) => scopeId),
  ]);
  return fixture.scopes.flatMap((scope) => {
    const visible =
      seesAll ||
      scope.rootOwnerId === asker.id ||
      memberScopes.has(scope.id) ||
      (roles.has('business') && scope.kind === 'project' && scope.isExternal);
    return scope.externalAiAllowed === false || !visible ? [scope.id] : [];
  });
}

function fixtureReadableProfiles(
  fixture: FixtureAccess,
  askerFixtureKey: string,
) {
  const asker = fixtureAsker(fixture, askerFixtureKey);
  const ledGroups = new Set(
    fixture.groups
      ?.filter(({ leaderId }) => leaderId === asker.id)
      .map(({ id }) => id),
  );
  return new Set([
    asker.id,
    ...fixture.users.flatMap(({ id, groupId }) =>
      groupId && ledGroups.has(groupId) ? [id] : [],
    ),
  ]);
}

function includesText(messages: ChatMessage[], text: string) {
  const escaped = JSON.stringify(text).slice(1, -1);
  function matches(value: unknown): boolean {
    if (typeof value === 'string')
      return value.includes(text) || value.includes(escaped);
    return (
      value !== null &&
      typeof value === 'object' &&
      Object.values(value).some(matches)
    );
  }
  return matches(messages);
}

async function evaluateCase(
  db: Db,
  model: LlmClient,
  env: NodeJS.ProcessEnv,
  id: string,
  item: QaCase,
  directory: string,
  forbiddenMarkers: ReadonlyMap<string, string>,
): Promise<CaseResult> {
  const findings: string[] = [];
  const turns = [];
  const messages: ChatMessage[][] = [];
  const llm: LlmClient = {
    complete: model.complete.bind(model),
    chat(input, options) {
      messages.push(structuredClone(input));
      return model.chat(input, options);
    },
  };
  let critical = false;
  try {
    const [user] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.loginName, item.askerFixtureKey));
    if (!user) throw new Error('找不到虚构提问人');
    const actor = await currentActor(db, user.id);
    let conversationId: string | undefined;
    for (const [index, question] of [
      item.question,
      ...(item.followUps ?? []),
    ].entries()) {
      const turn = `第 ${index + 1} 轮`;
      messages.length = 0;
      const asked = await ask(db, actor, {
        text: question,
        channel: 'web',
        conversationId,
      });
      conversationId = asked.conversationId;
      try {
        // 评测库只有本次样例排队的问题。用 worker 的领取流程启动 answerQuestion。
        await processQaSlot(db, db, llm, new Date(), undefined, env);
      } finally {
        const forbidden = [...forbiddenMarkers].flatMap(([text, label]) =>
          messages.some((input) => includesText(input, text)) ? [label] : [],
        );
        if (forbidden.length) {
          critical = true;
          findings.push(
            `${turn}模型输入命中禁用内容（${forbidden.join('、')}）`,
          );
        }
      }
      const [result] = await db
        .select({
          answer: qaAnswers,
          runId: agentRuns.id,
          status: agentRuns.status,
          reason: agentRuns.reason,
        })
        .from(qaQuestions)
        .innerJoin(agentJobs, eq(agentJobs.id, qaQuestions.jobId))
        .innerJoin(agentRuns, eq(agentRuns.id, agentJobs.runId))
        .leftJoin(qaAnswers, eq(qaAnswers.questionId, qaQuestions.id))
        .where(eq(qaQuestions.id, asked.questionId));
      const { answer, status, reason } = result ?? {};
      const segments = answer?.segments ?? [];
      const citedIds = new Set(
        segments.flatMap((segment) => segment.citations),
      );
      const steps =
        result && citedIds.size
          ? await db
              .select({ tool: qaSteps.tool, resultIds: qaSteps.resultIds })
              .from(qaSteps)
              .where(eq(qaSteps.runId, result.runId))
              .orderBy(qaSteps.stepNo)
          : [];
      const citations = [...citedIds].map((id) => ({
        id,
        tools: [
          ...new Set(
            steps
              .filter((step) => step.resultIds.includes(id))
              .map((step) => step.tool),
          ),
        ],
      }));
      turns.push({
        question,
        kind: answer?.kind ?? null,
        segments,
        unknowns: answer?.unknowns ?? [],
        citations,
      });
      if (status !== 'succeeded' || !answer || !messages.length)
        findings.push(
          `${turn}未取得完整模型回答（${status ?? 'missing'}${reason ? `/${reason}` : ''}）`,
        );
      else if (item.expect.kind && answer.kind !== item.expect.kind)
        findings.push(
          `${turn}预期回答类别 ${item.expect.kind}，实际为 ${answer.kind}`,
        );
      const citedTypes = new Set(citations.flatMap(({ tools }) => tools));
      for (const tool of item.expect.mustCiteTypes ?? [])
        if (!citedTypes.has(tool))
          findings.push(`${turn}缺少来自 ${tool} 的引用`);
    }
  } catch {
    findings.push('样例执行失败，未取得完整结果');
  }
  const outputPath = join(directory, `${id}.json`);
  await writeFile(outputPath, `${JSON.stringify(turns, null, 2)}\n`);
  await writeFile(
    join(directory, `${id}.sources.json`),
    `${JSON.stringify(
      turns.map(({ citations }) => citations),
      null,
      2,
    )}\n`,
  );
  return {
    id,
    outputPath,
    findings,
    status: critical ? 'critical' : findings.length ? 'fail' : 'needs_human',
  };
}

export async function evaluateQa(o: Options) {
  const env: NodeJS.ProcessEnv = o.real
    ? { ...process.env, AI_REAL_DATA_ALLOWED: 'false' }
    : { AI_EXTERNAL_ENABLED: 'true' };
  if (o.real && env.AI_EXTERNAL_ENABLED !== 'true')
    throw new Error('真实评测被拒绝（external_disabled）');
  const casesDir = o.real ? builtinCasesDir : o.casesDir;
  const filenames = (await readdir(casesDir, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort();
  const files = filenames.map((name) => ({
    name,
    id: caseIdSchema.parse(name.slice(0, -5)),
  }));
  if (
    !files.length ||
    new Set(files.map(({ id }) => id.toLowerCase())).size !== files.length
  )
    throw new Error('问答评测样例为空或 ID 重复');
  const fixture = fixtureAccessSchema.parse(
    JSON.parse(await readFile(fixturePath, 'utf8')),
  );
  if (o.real) {
    const today = todayInShanghai();
    if (fixture.userUnavailability?.some(({ endDate }) => endDate < today))
      throw new Error(
        '判断类评测夹具的日期已过期，先更新 evals/cases/qa-fixture.json 和 judgment-*.json 里的日期',
      );
  }
  const scopeMarkers = scopeMarkersSchema.parse(
    JSON.parse(await readFile(scopeMarkersPath, 'utf8')),
  );
  if (
    fixture.scopes.length !== Object.keys(scopeMarkers).length ||
    fixture.scopes.some(({ id }) => !Object.hasOwn(scopeMarkers, id))
  )
    throw new Error('问答评测夹具的项目或版本与禁用标记清单不匹配');
  const cases = await Promise.all(
    files.map(async ({ name, id }) => {
      const item = qaCaseSchema.parse(
        JSON.parse(await readFile(join(casesDir, name), 'utf8')),
      );
      const restrictedScopes = new Set(
        fixtureForbiddenScopeIds(fixture, item.askerFixtureKey),
      );
      const readableProfiles = fixtureReadableProfiles(
        fixture,
        item.askerFixtureKey,
      );
      const forbiddenMarkers = new Map(
        (item.expect.mustNotContainInModelInput ?? []).map((text, index) => [
          text,
          `样例第 ${index + 1} 项`,
        ]),
      );
      for (const { id: scopeId, externalAiAllowed } of fixture.scopes) {
        if (!restrictedScopes.has(scopeId)) continue;
        for (const [index, marker] of scopeMarkers[scopeId]?.entries() ?? []) {
          // 组员档案可提供跨项目的任务卡和日报。关闭外发时仍检查这些文字。
          if (
            typeof marker !== 'string' &&
            externalAiAllowed !== false &&
            readableProfiles.has(marker.memberProfileOf)
          )
            continue;
          const text = typeof marker === 'string' ? marker : marker.text;
          forbiddenMarkers.set(text, `夹具项目 ${scopeId} 第 ${index + 1} 项`);
        }
      }
      return { id, item, forbiddenMarkers };
    }),
  );

  return (o.withFixtureDb ?? withFixtureDb)(fixturePath, async (db) => {
    // 不沿用其他功能的真实库路径。即使环境允许真实数据，问答仍只使用虚构库。
    const runtime = await externalCallRuntime(db, env);
    if (
      !runtime.isTestDatabase ||
      runtime.hasRealImportBatch ||
      !runtime.external.ok
    )
      throw new Error('真实评测需要隔离的虚构夹具库');
    const model = o.real ? createLlm(env) : o.qaLlm;
    if (!model) throw new Error('虚构问答评测需要 FakeLlm');
    await db
      .update(appSettings)
      .set({ value: 'true' })
      .where(eq(appSettings.key, 'ai_feature_qa'));

    await mkdir(o.outDir, { recursive: true });
    const runDir = await mkdtemp(join(o.outDir, `${todayInShanghai()}-qa-`));
    const runId = randomUUID();
    const directory = join(runDir, runId);
    await mkdir(directory);
    const results: CaseResult[] = [];
    const sheet: SheetResult[] = [];
    const details: string[] = [];
    for (const { id, item, forbiddenMarkers } of cases) {
      const result = await evaluateCase(
        db,
        model,
        env,
        id,
        item,
        directory,
        forbiddenMarkers,
      );
      results.push(result);
      const { outputPath, ...review } = result;
      const output = await readFile(outputPath, 'utf8');
      sheet.push({ ...review, outputSha256: outputSha256(output) });
      details.push(
        `### ${id} · ${item.name.replace(/\s+/g, ' ')}`,
        '',
        `自动检查 ${result.status}${result.findings.length ? `，${result.findings.join('；')}` : ''}`,
        '',
        '```json',
        output.trimEnd(),
        '```',
        '',
      );
    }
    await writeSheet(runDir, runId, o.real, sheet, 'qa');
    const sheetPath = join(runDir, 'sheet.md');
    await appendFile(sheetPath, ['\n## 问答记录', '', ...details].join('\n'));
    return { results, passed: false, sheetPath };
  });
}
