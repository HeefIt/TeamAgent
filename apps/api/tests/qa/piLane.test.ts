import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import {
  type ChatMessage,
  type LlmClient,
  LlmError,
} from '../../src/core/llm.js';
import {
  appSettings,
  auditEvents,
  notifications,
} from '../../src/core/schema.js';
import { processQaSlot } from '../../src/modules/qa/lane.js';
import * as legacy from '../../src/modules/qa/loopHost.js';
import * as pi from '../../src/modules/qa/piLoop.js';
import {
  qaAnswers,
  qaQuestions,
  qaSteps,
} from '../../src/modules/qa/schema.js';
import { registerQaTool } from '../../src/modules/qa/tools/registry.js';
import { scopeMembers, scopes } from '../../src/modules/scopes/schema.js';
import { callerFor } from '../helpers/caller.js';
import { ownerDb, testAgentDb, testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';
import { FakeLlm } from '../helpers/fakeLlm.js';

let env: NodeJS.ProcessEnv;
beforeEach(async () => {
  env = {
    AI_QA_PI_ENABLED: 'true',
    AI_EXTERNAL_ENABLED: 'true',
    AI_REAL_DATA_ALLOWED: 'false',
  };
  await ownerDb()
    .update(appSettings)
    .set({ value: 'true' })
    .where(inArray(appSettings.key, ['ai_enabled', 'ai_feature_qa']));
});
afterEach(() => vi.restoreAllMocks());

const member = () => makeUser(testDb(), { mustChangePassword: false });
const model = (script: NonNullable<ConstructorParameters<typeof FakeLlm>[1]>) =>
  new FakeLlm(() => new Error('虚构问答不应调用 complete'), script);
const tick = (llm: FakeLlm, signal?: AbortSignal) =>
  processQaSlot(
    testDb(),
    testAgentDb(),
    llm,
    new Date(Date.now() + 1000),
    signal,
    env,
  );
const call = (name: string, args: object) => ({
  id: randomUUID(),
  name,
  arguments: JSON.stringify(args),
});
const reply = (text: string, citations: string[] = []) => ({
  content: JSON.stringify({
    kind: 'answer',
    segments: [{ text, citations }],
    unknowns: [],
  }),
});
const results = (messages: ChatMessage[]) =>
  messages
    .filter((message) => message.role === 'tool')
    .map((message) => JSON.parse(message.content));

async function settled(questionId: string) {
  const db = ownerDb();
  const [row] = await db
    .select({ answer: qaAnswers, run: agentRuns, job: agentJobs })
    .from(qaAnswers)
    .innerJoin(agentRuns, eq(agentRuns.id, qaAnswers.runId))
    .innerJoin(qaQuestions, eq(qaQuestions.id, qaAnswers.questionId))
    .innerJoin(agentJobs, eq(agentJobs.id, qaQuestions.jobId))
    .where(eq(qaAnswers.questionId, questionId));
  expect.assert(row);
  const steps = await db
    .select()
    .from(qaSteps)
    .where(eq(qaSteps.runId, row.run.id))
    .orderBy(qaSteps.stepNo);
  return { ...row, steps };
}

test('PI drives all 13 read-only tools over multiple rounds, then answers with a cited source', async () => {
  const db = testDb();
  const actorName = '虚构枫叶问答员';
  const actor = await makeUser(db, {
    displayName: actorName,
    roles: ['business'],
    mustChangePassword: false,
  });
  const project = await makeProject(db, { rootOwnerId: actor.userId });
  const item = await makeWorkItem(db, {
    scopeId: project.id,
    ownerId: actor.userId,
    title: '虚构枫叶工具资料',
  });
  const qa = callerFor(db, actor).qa;
  const text = '虚构枫叶首问';
  const answerText = '虚构枫叶已核验';
  const asked = await qa.ask({ text, hintScopeId: project.id });
  const date = '2026-12-10';
  const first = [
    call('search', { keyword: item.title }),
    call('scope', { action: 'get', id: 'r1' }),
  ];
  const rest = (itemAlias: string, userAlias: string) => [
    call('work_item', { action: 'get', id: itemAlias }),
    call('people', { action: 'listUsers', search: actorName }),
    call('records', { action: 'list', scopeId: 'r1' }),
    call('risks', { action: 'list', scopeId: 'r1' }),
    call('delivery', { action: 'listForProject', projectId: 'r1' }),
    call('baseline', { action: 'versions', scopeId: 'r1' }),
    call('todos', { action: 'my' }),
    call('calendar', { action: 'listRange', from: date, to: date }),
    call('summary', { action: 'forScope', scopeId: 'r1', date }),
    call('knowledge', { action: 'list', q: '虚构枫叶' }),
    call('workload', { userIds: [userAlias], until: date }),
  ];
  const allTools = [...first, ...rest('rFixtureItem', 'rFixtureUser')].map(
    (tool) => tool.name,
  );
  let alias = '';
  const llm = model((messages, tools) => {
    expect(tools.map((tool) => tool.name).sort()).toEqual([...allTools].sort());
    const rows = results(messages);
    const round = llm.chatCalls.length;
    const usage = { inputTokens: round * 10, outputTokens: round };
    if (round === 1) return { toolCalls: first, usage };
    if (round === 2) {
      expect(rows).toHaveLength(2);
      expect(rows[0]?.rows[0]?.title).toBe(item.title);
      alias = rows[0]?.rows[0]?.id;
      expect(alias).toMatch(/^r\d+$/);
      const userAlias = messages[1]?.content?.match(/本次别名 (r\d+)/)?.[1];
      expect.assert(userAlias);
      return { toolCalls: rest(alias, userAlias), usage };
    }
    expect(rows).toHaveLength(13);
    for (const row of rows) expect(row.rows).toBeInstanceOf(Array);
    expect(rows[2]?.rows[0]).toMatchObject({ id: alias, title: item.title });
    return { ...reply(answerText, [alias]), usage };
  });
  const piDriver = vi.spyOn(pi, 'runPiQaLoop');
  const legacyDriver = vi.spyOn(legacy, 'runLegacyQaLoop');
  expect(await tick(llm)).toBe(1);
  expect(piDriver).toHaveBeenCalledTimes(1);
  expect(legacyDriver).not.toHaveBeenCalled();
  expect(llm.chatCalls).toHaveLength(3);
  expect(llm.calls).toHaveLength(0);
  const { steps, ...result } = await settled(asked.questionId);
  expect(steps.map((step) => step.tool)).toEqual(allTools);
  expect(result).toMatchObject({
    job: { status: 'done' },
    run: {
      status: 'succeeded',
      reason: null,
      model: 'fake',
      inputTokens: 60,
      outputTokens: 6,
    },
    answer: {
      kind: 'answer',
      segments: [{ text: answerText, citations: [item.id] }],
    },
  });

  const followText = '虚构枫叶追问';
  const follow = await qa.ask({
    conversationId: asked.conversationId,
    text: followText,
  });
  const followLlm = model(() => reply('虚构枫叶追答'));
  expect(await tick(followLlm)).toBe(1);
  expect(followLlm.chatCalls[0]?.messages.slice(2)).toEqual([
    { role: 'user', content: text },
    { role: 'assistant', content: answerText, toolCalls: [] },
    { role: 'user', content: followText },
  ]);
  expect((await settled(follow.questionId)).answer.kind).toBe('answer');
});

test('PI does not expose an unreadable work item, accept raw IDs, or run unknown tools', async () => {
  const db = testDb();
  const actor = await member();
  const owner = await member();
  const project = await makeProject(db, { rootOwnerId: owner.userId });
  const item = await makeWorkItem(db, {
    scopeId: project.id,
    ownerId: owner.userId,
    title: '虚构月痕私有工作项',
  });
  const { questionId } = await callerFor(db, actor).qa.ask({
    text: '虚构权限验证',
  });
  const unknown = 'fixture_unregistered_secret';
  const llm = model((messages, tools) => {
    expect(tools.map((tool) => tool.name)).not.toContain(unknown);
    if (llm.chatCalls.length === 1)
      return {
        toolCalls: [
          call('search', { keyword: '虚构月痕' }),
          call('work_item', { action: 'get', id: item.id }),
          call(unknown, { id: item.id }),
        ],
      };
    expect(results(messages)).toEqual([
      { rows: [], hasMore: false },
      { error: '无权访问或对象不存在' },
      { error: '没有这个工具' },
    ]);
    return reply('虚构查无资料');
  });
  expect(await tick(llm)).toBe(1);
  expect(llm.chatCalls).toHaveLength(2);
  expect(JSON.stringify(llm.chatCalls)).not.toContain(item.title);
  expect(await settled(questionId)).toMatchObject({
    run: { status: 'succeeded', sourceIds: [] },
    steps: ['search', 'work_item', 'unknown'].map((tool) => ({
      tool,
      argIds: [],
      resultIds: [],
      resultCount: 0,
    })),
  });
});

test.each(['global', 'project'] as const)(
  'PI rechecks %s export before sending the second turn',
  async (change) => {
    const db = testDb();
    const actor = await member();
    const project = await makeProject(db, { rootOwnerId: actor.userId });
    const item = await makeWorkItem(db, {
      scopeId: project.id,
      ownerId: actor.userId,
      title: '虚构沙棠在途资料',
    });
    const { questionId } = await callerFor(db, actor).qa.ask({
      text: '虚构沙棠外发撤销',
    });
    const revoke = 'fixture_revoke_export';
    const undo = registerQaTool({
      name: revoke,
      description: '在搜索返回来源后模拟异步撤销',
      args: z.strictObject({}),
      async run() {
        if (change === 'global') env.AI_EXTERNAL_ENABLED = 'false';
        else
          await ownerDb()
            .update(scopes)
            .set({ externalAiAllowed: false })
            .where(eq(scopes.id, project.id));
        return { rows: [], hasMore: false };
      },
    });
    try {
      const llm = model(() => ({
        // 排在搜索之后；来源已取得，但下一次 chat 尚未发送。
        toolCalls: [call('search', { keyword: item.title }), call(revoke, {})],
        usage: { inputTokens: 17, outputTokens: 3 },
      }));
      expect(await tick(llm)).toBe(1);
      expect(llm.chatCalls).toHaveLength(1);
      expect(await settled(questionId)).toMatchObject({
        job: { status: 'done' },
        run: {
          status: 'skipped',
          reason:
            change === 'global' ? 'external_disabled' : 'source_access_changed',
          inputTokens: 17,
          outputTokens: 3,
        },
        answer: { kind: 'failed', segments: [], unknowns: [] },
        steps: [
          { tool: 'search', resultIds: [item.id] },
          { tool: revoke, resultIds: [] },
        ],
      });
    } finally {
      undo();
    }
  },
);

test('PI history hides answers after membership removal; no extra private text is persisted in run metadata', async () => {
  const db = testDb();
  const actor = await member();
  const owner = await member();
  const project = await makeProject(db, { rootOwnerId: owner.userId });
  await db
    .insert(scopeMembers)
    .values({ scopeId: project.id, userId: actor.userId });
  const item = await makeWorkItem(db, {
    scopeId: project.id,
    ownerId: owner.userId,
    title: '虚构榆钱资料指纹甲',
  });
  const question = '虚构榆钱问题指纹乙';
  const body = '虚构榆钱回答指纹丙';
  const intermediate = '虚构榆钱模型半截正文丁';
  const qa = callerFor(db, actor).qa;
  const asked = await qa.ask({ text: question });
  const llm = model((messages) => {
    if (llm.chatCalls.length === 1)
      return {
        content: intermediate,
        toolCalls: [call('search', { keyword: item.title })],
      };
    return reply(body, [results(messages)[0]?.rows[0]?.id]);
  });
  expect(await tick(llm)).toBe(1);
  expect((await settled(asked.questionId)).answer.segments).toEqual([
    { text: body, citations: [item.id] },
  ]);
  const conversation = () => qa.conversation({ id: asked.conversationId });
  expect((await conversation()).questions[0]?.answer?.segments).toMatchObject([
    { text: body },
  ]);
  await db.delete(scopeMembers).where(eq(scopeMembers.scopeId, project.id));
  const hidden = await conversation();
  expect(hidden.questions[0]?.answer?.segments).toEqual([{ hidden: true }]);
  expect(JSON.stringify(hidden)).not.toContain(body);
  const follow = '虚构权限收回后追问';
  await qa.ask({ text: follow, conversationId: asked.conversationId });
  const next = model(() => reply('虚构已无来源'));
  expect(await tick(next)).toBe(1);
  expect(next.chatCalls[0]?.messages.slice(2)).toEqual([
    { role: 'user', content: follow },
  ]);
  const ownerConnection = ownerDb();
  const metadata = JSON.stringify(
    await Promise.all([
      ownerConnection.select().from(agentRuns),
      ownerConnection.select().from(agentJobs),
      ownerConnection.select().from(qaSteps),
      ownerConnection.select().from(auditEvents),
      ownerConnection.select().from(notifications),
    ]),
  );
  for (const marker of [question, body, intermediate, item.title])
    expect(metadata).not.toContain(marker);
});

test.each(['interrupted', 'model_timeout', 'question_timeout'] as const)(
  'PI settles %s without a partial answer; the next question can use legacy',
  async (reason) => {
    const actor = await member();
    const qa = callerFor(testDb(), actor).qa;
    const asked = await qa.ask({ text: '虚构停止条件' });
    const stop = new AbortController();
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now');
    const llm = model(() => {
      if (reason === 'model_timeout') return new LlmError('timeout');
      clock.mockReturnValue(start + 301_000);
      return reply('虚构超时正文');
    });
    let callSignal: AbortSignal | undefined;
    if (reason === 'interrupted')
      vi.spyOn(llm, 'chat').mockImplementationOnce(
        async (_messages, options: Parameters<LlmClient['chat']>[1]) => {
          callSignal = options.signal;
          const aborted = new Promise<never>((_, reject) => {
            options.signal?.addEventListener(
              'abort',
              () => reject(options.signal?.reason),
              { once: true },
            );
          });
          expect.assert(callSignal);
          stop.abort();
          return aborted;
        },
      );
    const legacyDriver = vi.spyOn(legacy, 'runLegacyQaLoop');
    const piDriver = vi.spyOn(pi, 'runPiQaLoop');
    try {
      expect(await tick(llm, stop.signal)).toBe(1);
    } finally {
      clock.mockRestore();
    }
    if (reason === 'interrupted') expect(callSignal?.aborted).toBe(true);
    else expect(llm.chatCalls).toHaveLength(1);
    expect(piDriver).toHaveBeenCalledTimes(1);
    expect(legacyDriver).not.toHaveBeenCalled();
    expect(await settled(asked.questionId)).toMatchObject({
      job: { status: 'failed' },
      run: { status: 'failed', reason },
      answer: { kind: 'failed', segments: [], unknowns: [] },
      steps: [],
    });
    // Only the exact lowercase value 'true' opts in. No worker restart or data repair here.
    env.AI_QA_PI_ENABLED = 'TRUE';
    const next = await qa.ask({
      text: '虚构回退后的新题',
      conversationId: asked.conversationId,
    });
    const legacyLlm = model(() => reply('虚构旧循环回答'));
    expect(await tick(legacyLlm)).toBe(1);
    expect(legacyDriver).toHaveBeenCalledTimes(1);
    expect(piDriver).toHaveBeenCalledTimes(1);
    expect(legacyLlm.chatCalls).toHaveLength(1);
    expect(await settled(next.questionId)).toMatchObject({
      job: { status: 'done' },
      run: { status: 'succeeded' },
      answer: { segments: [{ text: '虚构旧循环回答', citations: [] }] },
    });
  },
);
