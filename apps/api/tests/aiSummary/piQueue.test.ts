import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { processAgentQueue } from '../../src/core/agent/queue.js';
import { agentRuns } from '../../src/core/agent/schema.js';
import { fixedTaskClients } from '../../src/core/fixedTaskClients.js';
import { createLlm, type LlmMessage } from '../../src/core/llm.js';
import { appSettings } from '../../src/core/schema.js';
import '../../src/modules/aiSummary/daily.js';
import { scopes } from '../../src/modules/scopes/schema.js';
import { ownerDb, testAgentDb, testDb } from '../helpers/db.js';
import { FakeLlm } from '../helpers/fakeLlm.js';
import { fixture } from '../records/fixture.js';

const date = '2026-11-01';
const params = { kind: 'daily', date, audience: { type: 'team' } } as const;
const empty = {
  highlights: [],
  progress: [],
  blocked: [],
  stillOpen: [],
  decisionsNeeded: [],
};
const env = {
  AI_BASE_URL: 'http://127.0.0.1:1/v1',
  AI_MODEL: 'fixture',
  AI_API_KEY: 'test-only',
};
let f: Awaited<ReturnType<typeof fixture>>;
let requests: { stream?: boolean; messages: LlmMessage[]; tools?: unknown }[];
let status: number;
let foreignCitation: boolean;
function dispatch(flag?: string) {
  const legacy = createLlm(env);
  return processAgentQueue(
    testDb(),
    testAgentDb(),
    legacy,
    new Date(Date.now() + 1000),
    undefined,
    fixedTaskClients({ ...env, AI_DAILY_SUMMARY_PI_ENABLED: flag }, legacy),
  );
}
const regenerate = () =>
  f.api(f.manager, randomUUID()).aiSummary.regenerate(params);
const get = (version?: number) =>
  f.api(f.manager).aiSummary.get({ ...params, version });

beforeEach(async () => {
  await ownerDb().execute(sql`truncate users, agent_runs cascade`);
  f = await fixture(testDb());
  await testDb()
    .update(appSettings)
    .set({ value: 'true' })
    .where(
      inArray(appSettings.key, [
        'ai_enabled',
        'ai_feature_daily_summary',
        'ai_feature_weekly_summary',
      ]),
    );
  // 保存种子日报也会触发 AI 提醒员；只隔离这一独立功能，不过滤捕获的网络请求。
  await testDb()
    .update(appSettings)
    .set({ value: 'false' })
    .where(eq(appSettings.key, 'ai_feature_record_assist'));
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
  vi.stubEnv('AI_REAL_DATA_ALLOWED', 'false');
  requests = [];
  status = 200;
  foreignCitation = false;
  // 模型行为使用 FakeLlm；只替换 HTTP 边界，两个真实客户端各自序列化、解析回包。
  const fake = new FakeLlm((messages) => {
    const user = messages.find((m) => m.role === 'user');
    const data = JSON.parse(user?.content.split('\n')[1] ?? '{}');
    const record = data.records[0];
    return JSON.stringify({
      ...empty,
      highlights: record
        ? [
            {
              text: '已联调',
              why: '虚构验收',
              citations: foreignCitation ? [record.id, 'r999999'] : [record.id],
            },
          ]
        : [],
      ...(messages.some((m) => m.content.includes('planNotes'))
        ? { nextWeek: [], planNotes: [] }
        : {}),
    });
  });
  vi.stubGlobal(
    'fetch',
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      expect(req.url).toBe(`${env.AI_BASE_URL}/chat/completions`);
      const body = JSON.parse(await req.text());
      requests.push(body);
      if (status !== 200)
        return Response.json(
          { error: { message: 'fixture only' } },
          { status },
        );
      const result = await fake.complete(body.messages, {
        timeoutMs: 1000,
        maxTokens: 4096,
      });
      const usage = {
        prompt_tokens: 11,
        completion_tokens: 3,
        total_tokens: 14,
      };
      if (!body.stream)
        return Response.json({
          model: 'fixture',
          usage,
          choices: [{ message: { content: result.text } }],
        });
      const part = (delta: object, end: string | null, used?: typeof usage) =>
        `data: ${JSON.stringify({ id: 'fixture-call', object: 'chat.completion.chunk', model: 'fixture', created: 1, choices: [{ index: 0, delta, finish_reason: end }], usage: used })}\n\n`;
      return new Response(
        part({ role: 'assistant', content: result.text }, null) +
          part({}, 'stop', usage) +
          'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    },
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test('PI team daily summary uses only authorized aliases; rollback reads PI history and the next job uses legacy', async () => {
  const row = await f.create();
  await testDb()
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.unrelated.id));
  const hidden = await f.create({
    workItemId: null,
    scopeId: f.unrelated.id,
    doneText: '虚构禁外发标记',
  });
  const job = await regenerate();
  await dispatch('true');
  const done = await f.api(f.manager).agent.jobStatus(job);
  expect(done.status).toBe('done');
  if (!done.runId) throw new Error('完成的作业缺少 runId');
  expect(
    await testDb().select().from(agentRuns).where(eq(agentRuns.id, done.runId)),
  ).toMatchObject([{ status: 'succeeded', inputTokens: 11, outputTokens: 3 }]);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.stream).toBe(true);
  expect(requests[0]?.tools).toBeUndefined();
  expect(JSON.stringify(requests)).not.toContain('虚构禁外发标记');
  expect(JSON.stringify(requests)).not.toContain(hidden.id);
  expect(JSON.stringify(requests)).not.toContain(row.id);
  const first = await get();
  expect(first).toMatchObject({
    state: 'ready',
    version: 1,
    excludedScopeCount: 1,
    content: { highlights: [{ citations: [row.id] }] },
  });
  await expect(f.api(f.outsider).aiSummary.get(params)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await regenerate();
  await dispatch('false');
  expect(requests.map((r) => !!r.stream)).toEqual([true, false]);
  expect((await get()).version).toBe(2);
  expect((await get(1)).content).toEqual(first.content);
});

test('PI failure does not retry through legacy or save a new version; later external denial sends nothing', async () => {
  await f.create();
  await regenerate();
  await dispatch();
  const before = await get();
  expect(before.version).toBe(1);
  status = 503;
  const failed = await regenerate();
  await dispatch('true');
  expect(await f.api(f.manager).agent.jobStatus(failed)).toMatchObject({
    status: 'failed',
    reason: 'model_http',
  });
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'false');
  const skipped = await regenerate();
  await dispatch('true');
  expect(await f.api(f.manager).agent.jobStatus(skipped)).toMatchObject({
    status: 'done',
    reason: 'external_disabled',
  });
  expect(requests.map((r) => !!r.stream)).toEqual([false, true]);
  expect(
    (await f.api(f.manager).aiSummary.versions(params)).map((v) => v.version),
  ).toEqual([1]);
  expect((await get(1)).content).toEqual(before.content);
});

test('PI does not bypass citation cleaning; enabling the daily switch does not route weekly to PI', async () => {
  const row = await f.create();
  foreignCitation = true;
  const job = await regenerate();
  await dispatch('true');
  const done = await f.api(f.manager).agent.jobStatus(job);
  expect(done).toMatchObject({ status: 'done' });
  if (!done.runId) throw new Error('完成的作业缺少 runId');
  expect(
    await testDb().select().from(agentRuns).where(eq(agentRuns.id, done.runId)),
  ).toMatchObject([{ status: 'partial' }]);
  expect((await get()).content.highlights?.[0]?.citations).toEqual([row.id]);
  foreignCitation = false;
  const weekly = await f
    .api(f.manager, randomUUID())
    .aiSummary.regenerate({ ...params, kind: 'weekly' });
  await dispatch('true');
  expect(await f.api(f.manager).agent.jobStatus(weekly)).toMatchObject({
    status: 'done',
  });
  expect(requests.map((r) => !!r.stream)).toEqual([true, false]);
});
