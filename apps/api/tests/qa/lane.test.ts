import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { processAgentQueue } from '../../src/core/agent/queue.js';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import type { Actor } from '../../src/core/authz.js';
import { todayInShanghai } from '../../src/core/calendar.js';
import { type ChatMessage, LlmError } from '../../src/core/llm.js';
import {
  appSettings,
  auditEvents,
  notifications,
} from '../../src/core/schema.js';
import { userRoles } from '../../src/modules/auth/schema.js';
import { groups, users } from '../../src/modules/org/schema.js';
import * as lane from '../../src/modules/qa/lane.js';
import { QA_PROMPT } from '../../src/modules/qa/prompt.js';
import { qaAnswers, qaSteps } from '../../src/modules/qa/schema.js';
import {
  registerQaTool,
  sourceTypes,
} from '../../src/modules/qa/tools/registry.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { scopeMembers, scopes } from '../../src/modules/scopes/schema.js';
import { callerFor } from '../helpers/caller.js';
import { ownerDb, testAgentDb, testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';
import { FakeLlm } from '../helpers/fakeLlm.js';

const member = () => makeUser(testDb(), { mustChangePassword: false });
const ask = (actor: Actor, text = '虚构进度如何', hintScopeId?: string) =>
  callerFor(testDb(), actor, randomUUID()).qa.ask({ text, hintScopeId });
const tick = (llm: FakeLlm, now = new Date(Date.now() + 1000)) =>
  lane.processQaLane(testDb(), testAgentDb(), llm, now);
const call = (name: string, args: unknown) => ({
  id: randomUUID(),
  name,
  arguments: JSON.stringify(args),
});
const reply = (text = '虚构结论', citations: string[] = []) => ({
  content: JSON.stringify({
    kind: 'answer',
    segments: [{ text, citations }],
    unknowns: [],
  }),
});
function model(script: NonNullable<ConstructorParameters<typeof FakeLlm>[1]>) {
  return new FakeLlm(() => new Error('不应调用 complete'), script);
}
function toolRows(messages: ChatMessage[]) {
  const last = messages.at(-1);
  if (last?.role !== 'tool') throw new Error('缺少工具结果');
  return JSON.parse(last.content).rows as { id: string }[];
}
async function result(questionId: string) {
  const db = testDb();
  const [answer] = await db
    .select()
    .from(qaAnswers)
    .where(eq(qaAnswers.questionId, questionId));
  expect.assert(answer);
  const [run] = await db
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, answer.runId));
  const steps = await db
    .select()
    .from(qaSteps)
    .where(eq(qaSteps.runId, answer.runId))
    .orderBy(qaSteps.stepNo);
  return { answer, run, steps };
}
beforeEach(async () => {
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
  await testDb()
    .update(appSettings)
    .set({ value: 'true' })
    .where(inArray(appSettings.key, ['ai_enabled', 'ai_feature_qa']));
  await testDb()
    .update(appSettings)
    .set({ value: '15000000' })
    .where(eq(appSettings.key, 'qa_daily_token_quota'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

test('the system prompt carries the Shanghai date and the asker identity without scope names', async () => {
  const db = testDb();
  const actor = await makeUser(db, {
    displayName: '虚构顾遥',
    mustChangePassword: false,
    roles: ['team_manager', 'business'],
  });
  await db.insert(groups).values([
    { name: '虚构青松组', leaderId: actor.userId },
    { name: '虚构云杉组', leaderId: actor.userId },
  ]);
  const open = await makeProject(db, {
    rootOwnerId: actor.userId,
    status: 'active',
    name: '虚构山雀项目',
  });
  const restricted = await makeProject(db, {
    rootOwnerId: actor.userId,
    status: 'active',
    externalAiAllowed: false,
    name: '虚构岩燕项目',
  });
  for (const status of ['closed', 'cancelled'] as const)
    await makeProject(db, { rootOwnerId: actor.userId, status });
  const { questionId } = await ask(actor);
  const now = new Date('2026-12-02T16:30:00Z');
  // 固定入队时间，使指定的领取时刻不依赖运行测试当天的数据库时钟。
  await ownerDb()
    .update(agentJobs)
    .set({ createdAt: now })
    .where(sql`${agentJobs.params}->>'questionId' = ${questionId}`);
  const llm = model(() => reply());
  expect(await tick(llm, now)).toBe(1);
  const messages = llm.chatCalls[0]?.messages;
  expect(messages?.[0]).toEqual({ role: 'system', content: QA_PROMPT });
  expect(messages?.[1]?.role).toBe('system');
  const lines = messages?.[1]?.content?.split('\n');
  expect(lines).toHaveLength(2);
  expect(lines?.[0]).toBe(
    '今天是 2026-12-03，星期四（上海时间）；团队工作周从周日开始',
  );
  for (const label of [
    '虚构顾遥',
    'r1',
    '团队管理者',
    '商务或市场',
    '组长（虚构青松组）',
    '组长（虚构云杉组）',
    '根负责人（2 个未结项的项目或版本）',
  ])
    expect(lines?.[1]).toContain(label);
  for (const value of [open.name, restricted.name, actor.userId])
    expect(lines?.[1]).not.toContain(value);
  expect((await result(questionId)).run?.promptVersion).toBe('qa-v2');
});

async function systemContextForGroups(
  names: string[],
  displayName = '虚构顾遥',
) {
  const db = testDb();
  const actor = await makeUser(db, { displayName, mustChangePassword: false });
  await db
    .insert(groups)
    .values(names.map((name) => ({ name, leaderId: actor.userId })));
  await ask(actor);
  const llm = model(() => reply());
  expect(await tick(llm)).toBe(1);
  const context = llm.chatCalls[0]?.messages[1];
  expect.assert(context?.role === 'system');
  return context.content;
}

test('one group containing role separators stays distinct from two groups', async () => {
  const single = await systemContextForGroups(['研发）、组长（测试']);
  const pair = await systemContextForGroups(['研发', '测试']);
  expect(single.split('\n')[1]).not.toBe(pair.split('\n')[1]);
  expect(single.match(/组长（/gu)).toHaveLength(1);
  expect(pair).toContain('组长（研发）');
  expect(pair).toContain('组长（测试）');
});

test('line separators in display and group names preserve both lines and the original names', async () => {
  const displayName = '虚构\u2028顾遥\u0085甲';
  const groupName = '研发\u2028一组\u2029二组\r\n三组\\u2028';
  const context = await systemContextForGroups([groupName], displayName);
  expect(context.split(/[\r\n\u0085\u2028\u2029]/u)).toHaveLength(2);
  const names = context.match(
    /提问人：(.+)（本次别名 .+?），身份：组长（(.+)）$/u,
  );
  expect.assert(names);
  expect(JSON.parse(names[1] ?? '')).toBe(displayName);
  expect(JSON.parse(`"${names[2]}"`)).toBe(groupName);
});

test('the prompt lists citable record types from the source registry and forbids citing people lists and dependencies', () => {
  const list = QA_PROMPT.match(/可引用的资料类型：(.+?)。/u)?.[1];
  expect(list).toBeDefined();
  expect(
    Array.from(list?.matchAll(/（([a-z_]+)）/gu) ?? [], (m) => m[1]),
  ).toEqual([...sourceTypes.keys()]);
  expect(QA_PROMPT).toContain('不要引用人员列表');
  expect(QA_PROMPT).toContain('不要引用依赖关系');
  expect(QA_PROMPT).toContain('两端的工作项');
  expect(QA_PROMPT).toContain('以上是建议，需要');
});

test('a two-tool question ends with a cited answer, steps and usage recorded', async () => {
  const actor = await member();
  const project = await makeProject(testDb(), { rootOwnerId: actor.userId });
  const item = await makeWorkItem(testDb(), {
    scopeId: project.id,
    ownerId: actor.userId,
    title: '虚构梧桐制样',
  });
  const { questionId, conversationId } = await ask(actor);
  let round = 0;
  let alias = '';
  const llm = model((messages) => {
    round++;
    const usage = { inputTokens: 10 * round, outputTokens: round };
    if (round === 1)
      return { toolCalls: [call('search', { keyword: item.title })], usage };
    if (round === 2) {
      alias = toolRows(messages)[0]?.id ?? '';
      return {
        toolCalls: [call('work_item', { action: 'get', id: alias })],
        usage,
      };
    }
    return { ...reply('虚构验收完成', [alias]), usage };
  });
  const spy = vi.spyOn(llm, 'chat');
  expect(await tick(llm)).toBe(1);
  expect(await result(questionId)).toMatchObject({
    answer: {
      kind: 'answer',
      segments: [{ text: '虚构验收完成', citations: [item.id] }],
      notices: { sourceScopes: { [item.id]: [project.id] } },
    },
    run: {
      status: 'succeeded',
      sourceIds: [item.id],
      inputTokens: 60,
      outputTokens: 6,
      promptVersion: 'qa-v2',
      model: 'fake',
    },
    steps: [
      {
        stepNo: 1,
        tool: 'search',
        argIds: [],
        resultIds: [item.id],
        inputTokens: 10,
      },
      {
        stepNo: 2,
        tool: 'work_item',
        argIds: [item.id],
        resultIds: [item.id],
        inputTokens: 20,
      },
    ],
  });
  expect(spy.mock.calls.map(([, o]) => [o.maxTokens, o.timeoutMs])).toEqual([
    [4000, 60000],
    [4000, 60000],
    [4000, 60000],
  ]);
  const follow = await callerFor(testDb(), actor).qa.ask({
    text: '虚构追问',
    conversationId,
  });
  const followLlm = model(() => reply());
  await tick(followLlm);
  expect(followLlm.chatCalls[0]?.messages.slice(2)).toEqual([
    { role: 'user', content: '虚构进度如何' },
    { role: 'assistant', content: '虚构验收完成', toolCalls: [] },
    { role: 'user', content: '虚构追问' },
  ]);
  expect((await result(follow.questionId)).answer.kind).toBe('answer');
});

test.each(['external', 'role'])(
  'occupied dates and derived answers are rechecked after a workload %s change',
  async (change) => {
    const db = testDb();
    const business = await makeUser(db, {
      roles: ['business'],
      mustChangePassword: false,
    });
    const displayName =
      change === 'external' ? '虚构白鹭排班员甲' : '虚构白鹭排班员乙';
    const person = await makeUser(db, { displayName });
    const project = await makeProject(db, { rootOwnerId: person.userId });
    const date = '2026-12-18';
    const item = await makeWorkItem(db, {
      scopeId: project.id,
      ownerId: person.userId,
      plannedDue: date,
    });
    const first = await ask(business, '白鹭何时被占用');
    const api = callerFor(db, business).qa;
    let round = 0;
    const llm = model((messages) => {
      if (++round === 1)
        return { toolCalls: [call('search', { keyword: displayName })] };
      if (round === 2)
        return {
          toolCalls: [
            call('workload', {
              userIds: [toolRows(messages)[0]?.id],
              until: date,
            }),
          ],
        };
      return reply(`占用至 ${date}`);
    });
    await tick(llm);
    const output = llm.chatCalls[2]?.messages.at(-1)?.content;
    expect(JSON.parse(output ?? '{}').rows[0].commitments).toEqual([
      { occupied: true, start: null, due: date },
    ]);
    expect(output).not.toContain(item.id);
    expect((await result(first.questionId)).answer.sourceIds).toEqual([]);
    const follow = (text: string) =>
      api.ask({ conversationId: first.conversationId, text });
    await follow('再说明白鹭的安排');
    const derived = model(() => reply('白鹭那天已经被占用'));
    await tick(derived);
    expect(derived.chatCalls[0]?.messages.slice(2)).toEqual([
      { role: 'user', content: '白鹭何时被占用' },
      { role: 'assistant', content: `占用至 ${date}`, toolCalls: [] },
      { role: 'user', content: '再说明白鹭的安排' },
    ]);
    if (change === 'external')
      await db
        .update(scopes)
        .set({ externalAiAllowed: false })
        .where(eq(scopes.id, project.id));
    else
      await db.delete(userRoles).where(eq(userRoles.userId, business.userId));
    const page = await api.conversation({ id: first.conversationId });
    expect
      .soft(page.questions.map((q) => q.answer?.segments))
      .toEqual(
        change === 'external'
          ? [
              [{ text: `占用至 ${date}`, citations: [] }],
              [{ text: '白鹭那天已经被占用', citations: [] }],
            ]
          : [[{ hidden: true }], [{ hidden: true }]],
      );
    await follow('现在能查到什么');
    const next = model(() => reply());
    await tick(next);
    expect(next.chatCalls[0]?.messages.slice(2)).toEqual([
      { role: 'user', content: '现在能查到什么' },
    ]);
  },
);

test('follow-up drops a whole turn when any of its run sources is now external-disabled', async () => {
  const db = testDb();
  const actor = await member();
  const p = await makeProject(db, {
    rootOwnerId: actor.userId,
    name: '虚构双项目甲',
  });
  const q = await makeProject(db, {
    rootOwnerId: actor.userId,
    name: '虚构双项目乙',
  });
  const api = callerFor(db, actor).qa;
  const first = await ask(actor, '两个项目的进展如何', q.id);
  await tick(
    model((messages) =>
      messages.at(-1)?.role === 'user'
        ? {
            toolCalls: [
              call('scope', { action: 'list', search: '虚构双项目' }),
            ],
          }
        : reply('甲项目的进展写在乙项目的引文中', ['r1']),
    ),
  );
  const { answer } = await result(first.questionId);
  expect(answer.sourceIds.sort()).toEqual([p.id, q.id].sort());
  expect(answer.segments).toEqual([
    { text: '甲项目的进展写在乙项目的引文中', citations: [q.id] },
  ]);
  await db
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, p.id));
  const page = await api.conversation({ id: first.conversationId });
  expect(page.questions[0]?.answer?.segments).toMatchObject([
    { text: '甲项目的进展写在乙项目的引文中', citations: [{ id: q.id }] },
  ]);
  const next = await api.ask({
    conversationId: first.conversationId,
    text: '继续查进展',
  });
  const llm = model(() => reply());
  await tick(llm);
  expect
    .soft(llm.chatCalls[0]?.messages.slice(2))
    .toEqual([{ role: 'user', content: '继续查进展' }]);
  expect((await result(next.questionId)).answer).toMatchObject({
    kind: 'answer',
    sourceIds: [],
    notices: { inheritedSourceIds: [] },
  });
});

async function checkParaphraseAfterExportDisabled(
  actor: Actor,
  conversationId: string,
  firstAnswer: string,
  projectId: string,
  expectedSources: string[],
) {
  const db = testDb();
  const qa = callerFor(db, actor).qa;
  const second = await qa.ask({ conversationId, text: '请复述首轮' });
  const paraphrase = model(() => reply('虚构青桐第二轮复述'));
  await tick(paraphrase);
  expect(paraphrase.chatCalls[0]?.messages.slice(2)).toEqual([
    { role: 'user', content: '虚构青桐首问' },
    { role: 'assistant', content: firstAnswer, toolCalls: [] },
    { role: 'user', content: '请复述首轮' },
  ]);
  const { answer } = await result(second.questionId);
  expect(answer.segments).toEqual([
    { text: '虚构青桐第二轮复述', citations: [] },
  ]);
  expect
    .soft(answer.notices.inheritedSourceIds?.slice().sort())
    .toEqual([...expectedSources].sort());

  await db
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, projectId));
  const third = await qa.ask({ conversationId, text: '继续' });
  const next = model(() => reply());
  await tick(next);
  expect
    .soft(next.chatCalls[0]?.messages.slice(2))
    .toEqual([{ role: 'user', content: '继续' }]);
  expect((await result(third.questionId)).answer).toMatchObject({
    kind: 'answer',
    sourceIds: [],
    notices: { inheritedSourceIds: [] },
  });
}

test.each(['citation', 'inheritedSourceIds'] as const)(
  'a paraphrase retains a source recorded only in %s until export is disabled',
  async (origin) => {
    const db = testDb();
    const actor = await member();
    const p = await makeProject(db, { rootOwnerId: actor.userId });
    const q = await makeProject(db, { rootOwnerId: actor.userId });
    const first = await ask(actor, '虚构青桐首问');
    await tick(model(() => reply('虚构青桐原答')));
    // 构造来源字段不齐的历史回答，后两轮通过 worker 正常生成。
    await ownerDb()
      .update(qaAnswers)
      .set({
        sourceIds: [q.id],
        segments: [
          {
            text: '虚构青桐原答',
            citations: origin === 'citation' ? [p.id] : [],
          },
        ],
        notices: {
          inheritedSourceIds: origin === 'inheritedSourceIds' ? [p.id] : [],
          sourceScopes: { [p.id]: [p.id], [q.id]: [q.id] },
          excludedScopeIds: [],
          roundLimit: false,
        },
      })
      .where(eq(qaAnswers.questionId, first.questionId));
    await checkParaphraseAfterExportDisabled(
      actor,
      first.conversationId,
      '虚构青桐原答',
      p.id,
      [p.id, q.id],
    );
  },
);

test('a paraphrased question inherits sources read before an empty failed answer', async () => {
  const db = testDb();
  const actor = await member();
  const project = await makeProject(db, {
    rootOwnerId: actor.userId,
    name: '虚构青桐项目',
  });
  const first = await ask(actor, '虚构青桐首问');
  await tick(
    model((messages) =>
      messages.at(-1)?.role === 'user'
        ? {
            toolCalls: [
              call('scope', { action: 'list', search: project.name }),
            ],
          }
        : { content: '无效输出' },
    ),
  );
  expect(await result(first.questionId)).toMatchObject({
    run: { reason: 'invalid_output' },
    answer: {
      kind: 'failed',
      segments: [],
      unknowns: [],
      sourceIds: [project.id],
    },
  });
  await checkParaphraseAfterExportDisabled(
    actor,
    first.conversationId,
    '',
    project.id,
    [project.id],
  );
});

test('citations to records not read in this run are dropped', async () => {
  const actor = await member();
  const hint = await makeProject(testDb(), { rootOwnerId: actor.userId });
  const { questionId } = await ask(actor, '虚构线索', hint.id);
  const other = randomUUID();
  const llm = model(() => reply('虚构段落', ['r1', other, '伪造引用正文']));
  await tick(llm);
  expect(llm.chatCalls[0]?.messages.at(-1)?.content).toBe(
    '虚构线索\n（提问页面：r1）',
  );
  const { answer, run } = await result(questionId);
  expect(answer.segments).toEqual([{ text: '虚构段落', citations: [] }]);
  expect(run?.sourceIds).toEqual([]);
  expect(run?.droppedCitations.sort()).toEqual([hint.id, other].sort());
});

test('the 12th call gets no tools and the answer is marked round-limited', async () => {
  const { questionId } = await ask(await member());
  const llm = model((_, tools) =>
    tools.length ? { toolCalls: [call('search', {})] } : reply(),
  );
  await tick(llm);
  expect(llm.chatCalls).toHaveLength(12);
  expect(llm.chatCalls[11]?.tools).toEqual([]);
  expect(await result(questionId)).toMatchObject({
    answer: { kind: 'answer', notices: { roundLimit: true } },
    run: { reason: 'round_limit' },
  });
});

test('when the next round would exceed 90% of the context the run stops with context_limit and no truncation', async () => {
  vi.stubEnv('AI_CONTEXT_TOKENS', '100000');
  const { questionId } = await ask(await member());
  let count = 0;
  const llm = model(() => ({
    usage: { inputTokens: ++count === 1 ? 50 : 89999, outputTokens: 3 },
    toolCalls: [call('search', {})],
  }));
  await tick(llm);
  expect(llm.chatCalls).toHaveLength(2);
  expect(llm.chatCalls[1]?.messages.at(-1)?.content).toBe(
    JSON.stringify({ error: '参数无效' }),
  );
  expect(await result(questionId)).toMatchObject({
    answer: { kind: 'context_limit', segments: [] },
    run: {
      reason: expect.stringContaining('context_limit'),
      inputTokens: 90049,
      outputTokens: 6,
    },
  });
  expect((await result(questionId)).run?.reason).toContain('context_over_half');
});

test('non-JSON, schema-invalid, timed-out and errored model calls fail without a partial answer', async () => {
  const actor = await member();
  for (const [response, reason] of [
    [{ content: '不完整' }, 'invalid_output'],
    [{ content: '{}' }, 'invalid_output'],
    [new LlmError('timeout'), 'model_timeout'],
    [new Error('虚构秘密错误'), 'model_failed'],
  ] as const) {
    const { questionId } = await ask(actor);
    await tick(model(() => response));
    expect(await result(questionId)).toMatchObject({
      answer: { kind: 'failed', segments: [], unknowns: [] },
      run: { status: 'failed', reason },
    });
  }
});

test('a failed tool records the attempted step and usage without saving its exception or partial answer', async () => {
  const unregister = registerQaTool({
    name: 'fixture_read_failure',
    description: '虚构读取失败',
    args: z.strictObject({ id: z.string() }),
    async run() {
      throw new Error('虚构异常正文');
    },
  });
  try {
    const actor = await member();
    const project = await makeProject(testDb(), { rootOwnerId: actor.userId });
    const { questionId } = await ask(actor, '虚构详情', project.id);
    await tick(
      model(() => ({
        content: '虚构半截回答',
        toolCalls: [call('fixture_read_failure', { id: 'r1' })],
        usage: { inputTokens: 8, outputTokens: 3 },
      })),
    );
    expect(await result(questionId)).toMatchObject({
      answer: { kind: 'failed', segments: [] },
      run: { reason: 'tool_failed', inputTokens: 8, outputTokens: 3 },
      steps: [
        {
          tool: 'fixture_read_failure',
          resultCount: 0,
          resultIds: [],
          argIds: [project.id],
          inputTokens: 8,
        },
      ],
    });
  } finally {
    unregister();
  }
});

test('worker shutdown cancels the current model call and immediately settles the question', async () => {
  const actor = await member();
  const { questionId } = await ask(actor);
  const stop = new AbortController();
  const llm = model(() => reply());
  let abortedDuringChat = false;
  vi.spyOn(llm, 'chat').mockImplementation(async (_messages, options) => {
    stop.abort();
    abortedDuringChat =
      'signal' in options &&
      options.signal instanceof AbortSignal &&
      options.signal.aborted;
    throw new Error('虚构中断');
  });
  await lane.processQaLane(
    testDb(),
    testAgentDb(),
    llm,
    new Date(Date.now() + 1000),
    stop.signal,
  );
  expect(abortedDuringChat).toBe(true);
  const { answer, run } = await result(questionId);
  expect(run).toMatchObject({ status: 'failed', reason: 'interrupted' });
  expect(answer).toMatchObject({ kind: 'failed', segments: [] });
  const retry = await ask(actor);
  await tick(model(() => reply()));
  expect((await result(retry.questionId)).answer.kind).toBe('answer');
});

test('shutdown settles while a read-only tool is still finishing', async () => {
  const { questionId } = await ask(await member());
  const stop = new AbortController();
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  let finish!: () => void;
  const returned = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const remove = registerQaTool({
    name: 'fixture_stop',
    description: '虚构等待',
    args: z.strictObject({}),
    async run() {
      stop.abort();
      await waiting;
      finish();
      return { rows: [], hasMore: false };
    },
  });
  try {
    const llm = model(() => ({
      toolCalls: [call('fixture_stop', {})],
      usage: { inputTokens: 6, outputTokens: 2 },
    }));
    await lane.processQaSlot(
      testDb(),
      testAgentDb(),
      llm,
      new Date(Date.now() + 1000),
      stop.signal,
    );
    expect(await result(questionId)).toMatchObject({
      answer: { kind: 'failed', segments: [] },
      run: {
        reason: 'interrupted',
        status: 'failed',
        inputTokens: 6,
        outputTokens: 2,
      },
    });
    expect(llm.chatCalls).toHaveLength(1);
  } finally {
    release();
    remove();
  }
  await returned;
});

test('the five-minute deadline discards even a valid late response', async () => {
  const { questionId } = await ask(await member());
  const now = Date.now();
  const llm = model(() => {
    vi.spyOn(Date, 'now').mockReturnValue(now + 301000);
    return reply();
  });
  await tick(llm);
  expect(await result(questionId)).toMatchObject({
    answer: { kind: 'failed', segments: [] },
    run: { reason: 'question_timeout' },
  });
});

test('a departed asker fails the run instead of querying', async () => {
  const actor = await member();
  const { questionId } = await ask(actor);
  await testDb()
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, actor.userId));
  const llm = model(() => reply());
  await tick(llm);
  expect(llm.chatCalls).toHaveLength(0);
  expect(await result(questionId)).toMatchObject({
    steps: [],
    answer: { kind: 'failed', segments: [] },
    run: { status: 'failed', reason: 'asker_inactive' },
  });
});

test('external-disabled scopes are reported in notices and never reach the model', async () => {
  const db = testDb();
  const actor = await member();
  const closed = await makeProject(db, {
    rootOwnerId: actor.userId,
    externalAiAllowed: false,
    name: '虚构雪影项目',
  });
  const item = await makeWorkItem(db, {
    scopeId: closed.id,
    ownerId: actor.userId,
  });
  await db.insert(workRecords).values({
    ownerId: actor.userId,
    workDate: '2026-11-20',
    doneText: '虚构雪影日报正文',
    workItemId: item.id,
    createdBy: actor.userId,
    updatedBy: actor.userId,
  });
  const { questionId } = await ask(actor);
  const llm = model((msgs) =>
    msgs.at(-1)?.role === 'user'
      ? {
          toolCalls: [
            call('scope', { action: 'list' }),
            call('records', {
              action: 'list',
              dateFrom: '2026-11-20',
              dateTo: '2026-11-20',
            }),
          ],
        }
      : reply(),
  );
  await tick(llm);
  expect(llm.chatCalls).toHaveLength(2);
  expect(JSON.stringify(llm.chatCalls)).not.toContain('虚构雪影');
  expect(await result(questionId)).toMatchObject({
    answer: { notices: { excludedScopeIds: [closed.id] } },
    run: { excludedScopeCount: 1 },
  });
});

test.each(['business', 'external'])(
  'derived answers inherit the original visibility after %s access changes',
  async (change) => {
    const db = testDb();
    const actor = await makeUser(db, {
      mustChangePassword: false,
      roles: ['business'],
    });
    const project = await makeProject(db, {
      rootOwnerId: (await member()).userId,
      isExternal: true,
      customerText: '虚构丁香客户',
    });
    await db
      .insert(scopeMembers)
      .values({ scopeId: project.id, userId: actor.userId });
    const api = callerFor(db, actor).qa;
    const first = await ask(actor, '虚构首问', project.id);
    await tick(
      model((msgs) =>
        msgs.at(-1)?.role === 'user'
          ? { toolCalls: [call('scope', { action: 'get', id: 'r1' })] }
          : reply('丁香原答', ['r1']),
      ),
    );
    const follow = (text: string, hintScopeId?: string) =>
      api.ask({ text, conversationId: first.conversationId, hintScopeId });
    const second = await follow('简述上一条', project.id);
    const paraphrase = model(() => reply('丁香复述', ['r1']));
    await tick(paraphrase);
    expect(
      paraphrase.chatCalls[0]?.messages.some((m) => m.content === '丁香原答'),
    ).toBe(true);
    expect.soft(await result(second.questionId)).toMatchObject({
      answer: {
        sourceIds: [project.id],
        notices: {
          inheritedSourceIds: [project.id],
          sourceScopes: { [project.id]: [project.id] },
          businessScopeIds: [project.id],
        },
        segments: [{ text: '丁香复述', citations: [] }],
      },
      run: { sourceIds: [], droppedCitations: [project.id] },
    });
    const own = await makeProject(db, { rootOwnerId: actor.userId });
    const third = await follow('结合另一个项目', own.id);
    await tick(
      model((msgs) =>
        msgs.at(-1)?.role === 'user'
          ? { toolCalls: [call('scope', { action: 'get', id: 'r1' })] }
          : {
              content: JSON.stringify({
                kind: 'answer',
                segments: [
                  { text: '丁香引文段', citations: ['r1'] },
                  { text: '丁香无引用', citations: [] },
                ],
                unknowns: ['丁香缺口'],
              }),
            },
      ),
    );
    expect(
      (await result(third.questionId)).answer.segments[0]?.citations,
    ).toEqual([own.id]);
    if (change === 'business')
      await db.delete(userRoles).where(eq(userRoles.userId, actor.userId));
    else
      await db
        .update(scopes)
        .set({ externalAiAllowed: false })
        .where(eq(scopes.id, project.id));
    const page = await api.conversation({ id: first.conversationId });
    if (change === 'business')
      expect
        .soft(page.questions.map((q) => q.answer))
        .toMatchObject([
          { segments: [{ hidden: true }] },
          { segments: [{ hidden: true }] },
          { segments: [{ hidden: true }, { hidden: true }], unknowns: [] },
        ]);
    else
      expect(page.questions[1]?.answer?.segments).toMatchObject([
        { text: '丁香复述' },
      ]);
    const last = await follow('现在还能查到什么');
    const next = model(() => reply());
    await tick(next);
    expect(JSON.stringify(next.chatCalls[0]?.messages)).not.toContain('丁香');
    expect((await result(last.questionId)).answer.sourceIds).toEqual([]);
  },
);

test('a group lead can answer from a member task card and loses the answer when leadership is revoked', async () => {
  const db = testDb(),
    lead = await member();
  const [group] = await db
    .insert(groups)
    .values({ name: '虚构桦树组', leaderId: lead.userId })
    .returning();
  expect.assert(group);
  const person = await makeUser(db, {
    groupId: group.id,
    displayName: '虚构桦树成员',
    mustChangePassword: false,
  });
  const project = await makeProject(db, { rootOwnerId: person.userId });
  const task = await makeWorkItem(db, {
    scopeId: project.id,
    ownerId: person.userId,
    title: '虚构桦树任务卡',
  });
  const q = await ask(lead);
  let round = 0;
  const llm = model((msgs) => {
    if (++round === 1)
      return {
        toolCalls: [
          call('people', { action: 'listUsers', search: '虚构桦树成员' }),
        ],
      };
    const id = toolRows(msgs)[0]?.id;
    if (round === 2)
      return {
        toolCalls: [
          call('people', {
            action: 'memberProfile',
            section: 'tasks',
            userId: id,
          }),
        ],
      };
    return reply(task.title, id ? [id] : []);
  });
  await tick(llm);
  expect(llm.chatCalls[2]?.messages.at(-1)?.content).toContain(task.title);
  expect(await result(q.questionId)).toMatchObject({
    answer: {
      sourceIds: [person.userId],
      notices: { sourceScopes: { [person.userId]: [project.id] } },
    },
  });
  const page = async () =>
    (await callerFor(db, lead).qa.conversation({ id: q.conversationId }))
      .questions[0]?.answer;
  expect((await page())?.segments).toMatchObject([{ text: task.title }]);
  const api = callerFor(db, lead).qa;
  const derive = await api.ask({
    text: '简述上一条',
    conversationId: q.conversationId,
  });
  const paraphrase = model(() => reply('虚构桦树复述'));
  await tick(paraphrase);
  expect(JSON.stringify(paraphrase.chatCalls[0]?.messages)).toContain(
    task.title,
  );
  expect(JSON.stringify(llm.chatCalls)).not.toContain(task.id);
  const closed = await makeProject(db, {
    rootOwnerId: person.userId,
    externalAiAllowed: false,
  });
  await callerFor(db, person).workItem.move({
    id: task.id,
    scopeId: closed.id,
    parentId: null,
    expectedVersion: task.version,
  });
  await api.ask({ text: '现在的情况', conversationId: q.conversationId });
  const next = model(() => reply());
  await tick(next);
  expect
    .soft(JSON.stringify(next.chatCalls[0]?.messages))
    .not.toContain(task.title);
  expect
    .soft(JSON.stringify(next.chatCalls[0]?.messages))
    .not.toContain('虚构桦树复述');
  expect((await page())?.segments).toMatchObject([{ text: task.title }]);
  expect
    .soft((await result(derive.questionId)).answer.notices)
    .toMatchObject({ sourceScopeRefs: { [person.userId]: [task.id] } });
  await db
    .update(groups)
    .set({ leaderId: null })
    .where(eq(groups.id, group.id));
  expect((await page())?.segments).toEqual([{ hidden: true }]);
});

test('several short SQL statements share one tool deadline and a late result cannot change the finished run', async () => {
  const actor = await member();
  const q = await ask(actor);
  let returned = false,
    started = false,
    notifyReturn!: () => void;
  const finishedTool = new Promise<void>((resolve) => {
    notifyReturn = resolve;
  });
  const undo = registerQaTool({
    name: 'fixture_short_sleeps',
    description: '虚构多次等待',
    args: z.strictObject({}),
    async run(_caller, _args, tx) {
      started = true;
      try {
        for (let i = 0; i < 4; i++) await tx.execute(sql`select pg_sleep(0.5)`);
        return {
          rows: [{ title: '虚构迟到结果', scopeIds: [] }],
          hasMore: false,
        };
      } finally {
        returned = true;
        notifyReturn();
      }
    },
  });
  try {
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const llm = model((msgs) => {
      if (msgs.at(-1)?.role === 'user') {
        clock.mockReturnValue(start + 299300);
        return { toolCalls: [call('fixture_short_sleeps', {})] };
      }
      return reply('虚构迟到回答');
    });
    await tick(llm);
    expect.soft(started).toBe(true);
    expect.soft(returned).toBe(false);
    const failed = await result(q.questionId);
    expect.soft(failed).toMatchObject({
      answer: { kind: 'failed', segments: [] },
      run: { status: 'failed', reason: 'question_timeout', sourceIds: [] },
      steps: [{ resultCount: 0, resultIds: [] }],
    });
    const next = await ask(actor);
    let nextStartedBeforeReturn = false;
    await tick(
      model(() => {
        nextStartedBeforeReturn = !returned;
        return reply();
      }),
    );
    expect(nextStartedBeforeReturn).toBe(true);
    expect((await result(next.questionId)).answer.kind).toBe('answer');
    if (started) await finishedTool;
    expect(await result(q.questionId)).toEqual(failed);
    expect(llm.chatCalls).toHaveLength(1);
  } finally {
    undo();
    if (started) await finishedTool;
  }
});

test('a departure committed while settlement waits for the run lock prevents a successful answer', async () => {
  const actor = await member();
  const q = await ask(actor);
  const llm = model(() => reply());
  const hold = holdFirstChat(llm);
  const pending = tick(llm);
  try {
    await hold.entered;
    await ownerDb().transaction(async (tx) => {
      const locked = await tx.execute<{ pid: number }>(
        sql`select pg_backend_pid() as pid from agent_runs where params->>'questionId'=${q.questionId} for key share`,
      );
      expect.assert(locked.rows[0]);
      const pid = locked.rows[0].pid;
      // KEY SHARE 允许写用量，但结算的 FOR UPDATE 必须等本事务提交。
      hold.release();
      await vi.waitUntil(
        async () =>
          (
            await testAgentDb().execute(
              sql`select 1 from pg_stat_activity where datname=current_database() and usename=current_user and query ilike '%for update%' and ${pid}::integer=any(pg_blocking_pids(pid))`,
            )
          ).rows.length > 0,
        { timeout: 5000, interval: 10 },
      );
      await tx
        .update(users)
        .set({ status: 'departed' })
        .where(eq(users.id, actor.userId));
    });
  } finally {
    hold.release();
    await pending;
  }
  expect(await result(q.questionId)).toMatchObject({
    answer: { kind: 'failed', segments: [], unknowns: [] },
    run: { status: 'failed', reason: 'asker_inactive' },
  });
});

test('a stop signal while settlement waits for the asker lock settles as interrupted within the grace period', async () => {
  const actor = await member();
  const q = await ask(actor);
  const stop = new AbortController();
  let pending: Promise<number> | undefined;
  try {
    await ownerDb().transaction(async (gate) => {
      const {
        rows: [blocker],
      } = await gate.execute<{ pid: number }>(
        sql`select pg_backend_pid() as pid from users where id=${actor.userId} for no key update`,
      );
      expect.assert(blocker);
      let finished = false;
      pending = lane
        .processQaSlot(
          testDb(),
          testAgentDb(),
          model(() => reply()),
          new Date(Date.now() + 1000),
          stop.signal,
        )
        .then((count) => {
          finished = true;
          return count;
        });
      await vi.waitUntil(
        async () =>
          (
            await testAgentDb().execute(sql`
          select 1 from pg_stat_activity where datname=current_database() and usename=current_user
          and query ilike '%qa_lock_asker%' and ${blocker.pid}::integer=any(pg_blocking_pids(pid))`)
          ).rows.length > 0,
        { timeout: 5000, interval: 10 },
      );
      stop.abort();
      await vi.waitUntil(() => finished, { timeout: 2000, interval: 10 });
      expect(await result(q.questionId)).toMatchObject({
        run: { status: 'failed', reason: 'interrupted' },
        answer: { kind: 'failed', segments: [], unknowns: [] },
      });
    });
  } finally {
    await pending;
  }
  const retry = await ask(actor);
  await tick(model(() => reply()));
  expect((await result(retry.questionId)).answer.kind).toBe('answer');
});

test('settlement keeps the asker row locked until its answer commits', async () => {
  const actor = await member();
  const q = await ask(actor);
  let pending: Promise<number> | undefined;
  try {
    await ownerDb().transaction(async (gate) => {
      await gate.execute(sql`lock table qa_answers in share mode`);
      const {
        rows: [session],
      } = await gate.execute<{ pid: number }>(
        sql`select pg_backend_pid() as pid`,
      );
      expect.assert(session);
      pending = tick(model(() => reply()));
      await vi.waitUntil(
        async () =>
          (
            await testAgentDb().execute(
              sql`select 1 from pg_stat_activity where datname=current_database() and usename=current_user and query ilike 'insert into %qa_answers%' and ${session.pid}::integer=any(pg_blocking_pids(pid))`,
            )
          ).rows.length > 0,
        { timeout: 5000, interval: 10 },
      );
      await expect(
        testDb().execute(
          sql`select id from users where id=${actor.userId} for no key update nowait`,
        ),
      ).rejects.toMatchObject({ code: '55P03' });
    });
  } finally {
    await pending;
  }
  expect((await result(q.questionId)).answer.kind).toBe('answer');
});

test('the first call counts history and tool definitions before sending anything', async () => {
  const actor = await member();
  const prior = await ask(actor);
  await tick(model(() => reply('史'.repeat(10000))));
  vi.stubEnv('AI_CONTEXT_TOKENS', '21000');
  const q = await callerFor(testDb(), actor).qa.ask({
    conversationId: prior.conversationId,
    text: '继续',
  });
  const llm = model(() => reply());
  await tick(llm);
  expect(llm.chatCalls).toHaveLength(0);
  expect(await result(q.questionId)).toMatchObject({
    answer: { kind: 'context_limit', segments: [] },
    run: { reason: 'context_limit' },
  });
});

test('the remaining question deadline cancels a database tool and releases its slot', async () => {
  let completed = false;
  const undo = registerQaTool({
    name: 'fixture_sleep',
    description: '虚构等待',
    args: z.strictObject({}),
    async run(_caller, _args, q) {
      await q.execute(sql`select pg_sleep(2)`);
      completed = true;
      return { rows: [], hasMore: false };
    },
  });
  try {
    const actor = await member();
    const q = await ask(actor);
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const llm = model((msgs) => {
      if (msgs.at(-1)?.role === 'user') {
        clock.mockReturnValue(start + 299900);
        return { toolCalls: [call('fixture_sleep', {})] };
      }
      return reply();
    });
    await tick(llm);
    expect.soft(completed).toBe(false);
    expect(await result(q.questionId)).toMatchObject({
      answer: { kind: 'failed', segments: [] },
      run: { reason: 'question_timeout', status: 'failed' },
      steps: [{ tool: 'fixture_sleep', resultCount: 0 }],
    });
    const next = await ask(actor);
    await tick(model(() => reply()));
    expect((await result(next.questionId)).answer.kind).toBe('answer');
  } finally {
    undo();
  }
});

test.each([1, 2])(
  'settlement of %i questions notifies on reaching quota without a later question',
  async (n) => {
    const db = testDb();
    const admin = await makeUser(db, { roles: ['admin'] });
    const day = new Date(`2092-01-0${n}T08:00:00Z`);
    await db
      .update(appSettings)
      .set({ value: String(n * 5) })
      .where(eq(appSettings.key, 'qa_daily_token_quota'));
    for (let i = 0; i < n; i++) await ask(await member());
    const llm = model(() => ({
      ...reply(),
      usage: { inputTokens: 3, outputTokens: 2 },
    }));
    const gates = Array.from({ length: n }, () => holdFirstChat(llm));
    const pending = tick(llm, day);
    try {
      await Promise.all(gates.map((g) => g.entered));
    } finally {
      for (const gate of gates) gate.release();
    }
    expect(await pending).toBe(n);
    expect(llm.chatCalls).toHaveLength(n);
    const notices = await db
      .select()
      .from(notifications)
      .where(eq(notifications.recipientId, admin.userId));
    expect(notices).toMatchObject([
      { dedupeKey: `qa_quota_exhausted:${todayInShanghai(day)}` },
    ]);
  },
);

test('interrupted recovery counts the model usage already returned while a tool is waiting', async () => {
  const db = testDb(),
    agent = testAgentDb(),
    day = new Date('2092-02-01T08:00:00Z');
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((r) => {
    enter = r;
  });
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const undo = registerQaTool({
    name: 'fixture_wait',
    description: '虚构暂停',
    args: z.strictObject({}),
    async run() {
      enter();
      await gate;
      return { rows: [], hasMore: false };
    },
  });
  const llm = model((msgs) =>
    msgs.at(-1)?.role === 'user'
      ? {
          toolCalls: [call('fixture_wait', {})],
          usage: { inputTokens: 11, outputTokens: 7 },
        }
      : reply(),
  );
  const admin = await makeUser(db, { roles: ['admin'] });
  await db
    .update(appSettings)
    .set({ value: '18' })
    .where(eq(appSettings.key, 'qa_daily_token_quota'));
  const q = await ask(await member());
  const pending = tick(llm, day);
  try {
    await entered;
    expect(await lane.qaTokensUsedToday(db, day)).toBe(0);
    await processAgentQueue(
      db,
      agent,
      llm,
      new Date(day.getTime() + 11 * 60000),
    );
    const [run] = await db
      .select()
      .from(agentRuns)
      .where(sql`${agentRuns.params}->>'questionId' = ${q.questionId}`);
    expect.soft(run).toMatchObject({
      status: 'failed',
      reason: 'interrupted',
      inputTokens: 11,
      outputTokens: 7,
    });
    expect(await lane.qaTokensUsedToday(db, day)).toBe(18);
    expect(
      await db
        .select()
        .from(notifications)
        .where(eq(notifications.recipientId, admin.userId)),
    ).toMatchObject([{ dedupeKey: 'qa_quota_exhausted:2092-02-01' }]);
  } finally {
    release();
    await pending;
    undo();
  }
  expect(llm.chatCalls).toHaveLength(1);
});

test('nothing in agent_runs, agent_jobs, qa_steps, audit or notifications contains question or answer text', async () => {
  const question = '虚构蓝晶指纹七九三';
  const answer = '虚构琥珀答复七四二';
  const { questionId } = await ask(await member(), question);
  const llm = model((msgs) =>
    msgs.at(-1)?.role === 'user'
      ? { toolCalls: [call(question, { text: question })] }
      : reply(answer, [answer]),
  );
  await tick(llm);
  expect((await result(questionId)).answer.segments).toEqual([
    { text: answer, citations: [] },
  ]);
  const db = testDb();
  const metadata = JSON.stringify(
    await Promise.all([
      db.select().from(agentRuns),
      db.select({ params: agentJobs.params }).from(agentJobs),
      db.select().from(qaSteps),
      db.select().from(auditEvents),
      db.select().from(notifications),
    ]),
  );
  for (const marker of [question, answer])
    expect(metadata).not.toContain(marker);
});

test('disabled AI and external guards skip claimed jobs before calling the model', async () => {
  for (const reason of [
    'ai_disabled',
    'external_disabled',
    'real_data_locked',
  ]) {
    const { questionId } = await ask(await member());
    if (reason === 'ai_disabled')
      await testDb()
        .update(appSettings)
        .set({ value: 'false' })
        .where(eq(appSettings.key, 'ai_feature_qa'));
    if (reason === 'external_disabled')
      vi.stubEnv('AI_EXTERNAL_ENABLED', 'false');
    if (reason === 'real_data_locked') {
      vi.stubEnv('AI_REAL_DATA_ALLOWED', 'false');
      await testDb()
        .update(appSettings)
        .set({ value: 'false' })
        .where(eq(appSettings.key, 'ai_test_database'));
    }
    const llm = model(() => reply());
    await tick(llm);
    expect(llm.chatCalls).toHaveLength(0);
    expect(await result(questionId)).toMatchObject({
      answer: { kind: 'failed', segments: [] },
      run: { status: 'skipped', reason },
    });
    vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
    await testDb()
      .update(appSettings)
      .set({ value: 'true' })
      .where(inArray(appSettings.key, ['ai_feature_qa', 'ai_test_database']));
  }
});

function holdFirstChat(llm: FakeLlm) {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const chat = FakeLlm.prototype.chat.bind(llm);
  vi.spyOn(llm, 'chat').mockImplementationOnce(async (...args) => {
    started();
    await hold;
    return chat(...args);
  });
  return { entered, release };
}

test('quota exhaustion skips queued questions, lets running ones finish and notifies admins once a day', async () => {
  const db = testDb();
  const admins = await Promise.all([
    makeUser(db, { roles: ['admin'] }),
    makeUser(db, { roles: ['admin'] }),
  ]);
  const departed = await makeUser(db, { roles: ['admin'], status: 'departed' });
  // 单独用未来的上海日期，使其他用例的真实用量不会影响边界。
  const before = new Date('2090-06-01T15:59:59.999Z');
  const after = new Date('2090-06-01T16:00:00Z');
  const [quota] = await db
    .update(appSettings)
    .set({ value: '1' })
    .where(eq(appSettings.key, 'qa_daily_token_quota'))
    .returning();
  const llm = model(() => ({
    ...reply(),
    usage: { inputTokens: 3, outputTokens: 2 },
  }));
  const { questionId: slow } = await ask(await member());
  const gate = holdFirstChat(llm);
  const pending = tick(llm, before);
  try {
    await gate.entered;
    await testAgentDb().insert(agentRuns).values({
      feature: 'qa',
      taskName: 'qa_answer',
      params: {},
      promptVersion: 'qa-v1',
      status: 'failed',
      reason: 'interrupted',
      startedAt: before,
      finishedAt: after,
      inputTokens: 2,
      outputTokens: 3,
    });
    const skipped = await Promise.all(
      [member(), member()].map(async (m) => ask(await m)),
    );
    expect(await tick(llm, before)).toBe(2);
    for (const { questionId } of skipped)
      expect(await result(questionId)).toMatchObject({
        answer: { kind: 'quota_exhausted', segments: [] },
        run: { status: 'skipped', reason: 'quota_exhausted' },
      });
    expect(await lane.qaTokensUsedToday(db, before)).toBe(5);
    expect(await lane.qaTokensUsedToday(db, after)).toBe(0);
  } finally {
    gate.release();
    await pending;
  }
  expect((await result(slow)).answer.kind).toBe('answer');
  const notices = await db
    .select()
    .from(notifications)
    .where(
      eq(
        notifications.dedupeKey,
        `qa_quota_exhausted:${todayInShanghai(before)}`,
      ),
    );
  for (const admin of admins)
    expect(notices.filter((n) => n.recipientId === admin.userId)).toMatchObject(
      [
        {
          kind: '今天的问答额度已用完',
          title: '今天的问答额度已用完',
          objectType: 'app_setting',
          objectId: quota?.id,
        },
      ],
    );
  expect(notices.map((n) => n.recipientId)).not.toContain(departed.userId);
  const next = await ask(await member());
  await tick(llm, after);
  expect((await result(next.questionId)).answer.kind).toBe('answer');
  expect(llm.chatCalls).toHaveLength(2);
});

test('the qa lane runs up to three questions at once and does not wait for the main queue', async () => {
  const db = testDb();
  const [main] = await testAgentDb()
    .insert(agentJobs)
    .values({
      feature: 'daily_summary',
      kind: 'daily_summary',
      params: {},
      status: 'running',
    })
    .returning();
  const slow = await ask(await member());
  const llm = model(() => reply());
  const gate = holdFirstChat(llm);
  const first = tick(llm);
  try {
    await gate.entered;
    const queued = [];
    for (let i = 0; i < 3; i++) queued.push(await ask(await member()));
    const blocked = holdFirstChat(llm);
    const blockedAgain = holdFirstChat(llm);
    const second = tick(llm);
    try {
      await Promise.all([blocked.entered, blockedAgain.entered]);
      expect(await tick(llm)).toBe(0);
      expect(
        await db.select().from(agentJobs).where(eq(agentJobs.status, 'queued')),
      ).toHaveLength(1);
    } finally {
      blocked.release();
      blockedAgain.release();
      await second;
    }
    expect(await tick(llm)).toBe(1);
    for (const q of queued)
      expect((await result(q.questionId)).answer.kind).toBe('answer');
  } finally {
    gate.release();
    await first;
  }
  expect((await result(slow.questionId)).answer.kind).toBe('answer');
  expect.assert(main);
  expect(
    await db.select().from(agentJobs).where(eq(agentJobs.id, main.id)),
  ).toMatchObject([{ status: 'running' }]);
});
