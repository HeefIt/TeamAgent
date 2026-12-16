import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import { appSettings, commandReceipts } from '../../src/core/schema.js';
import { processQaSlot } from '../../src/modules/qa/lane.js';
import { QA_PROMPT, QA_PROMPT_VERSION } from '../../src/modules/qa/prompt.js';
import { qaQuestions } from '../../src/modules/qa/schema.js';
import { qaToolSpecs } from '../../src/modules/qa/tools/registry.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { appRouter } from '../../src/router.js';
import { callerFor } from '../helpers/caller.js';
import { ownerDb, testAgentDb, testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';
import { FakeLlm } from '../helpers/fakeLlm.js';

const piFlag = 'AI_QA_PI_ENABLED';
const weeklyFlag = 'AI_QA_WEEKLY_MEETING_SKILL_ENABLED';
const progressFlag = 'AI_QA_PROJECT_PROGRESS_SKILL_ENABLED';
const weekly = { id: 'weekly-meeting', version: 'weekly-meeting-v1' };
const progress = { id: 'project-progress', version: 'project-progress-v1' };
const command = '/skill project-progress';
const dateFrom = '2026-12-06';
const dateTo = '2026-12-12';
const query = `回顾 ${dateFrom} 至 ${dateTo} 的项目进展\n请区分当前交付`;
const commandText = `${command}\t${query}`;
const button = { text: query, skillId: progress.id };
const enabled = {
  [piFlag]: 'true',
  [weeklyFlag]: 'true',
  [progressFlag]: 'true',
  AI_EXTERNAL_ENABLED: 'true',
  AI_REAL_DATA_ALLOWED: 'false',
};
const member = () => makeUser(testDb(), { mustChangePassword: false });
const model = (script: NonNullable<ConstructorParameters<typeof FakeLlm>[1]>) =>
  new FakeLlm(() => new Error('QA 不应调用 complete'), script);
const tick = (llm: FakeLlm, env: NodeJS.ProcessEnv = enabled) =>
  processQaSlot(
    testDb(),
    testAgentDb(),
    llm,
    new Date(Date.now() + 1000),
    undefined,
    env,
  );
const runsFor = (questionId: string) =>
  ownerDb()
    .select()
    .from(agentRuns)
    .where(sql`${agentRuns.params}->>'questionId' = ${questionId}`);
const jobsFor = (userId: string) =>
  ownerDb().select().from(agentJobs).where(eq(agentJobs.initiatorId, userId));
const appRejects = (result: Promise<unknown>, code: string) =>
  expect(result).rejects.toMatchObject({ cause: { code } });
const answer = (segments: { text: string; citations: string[] }[] = []) => ({
  content: JSON.stringify({ kind: 'answer', segments, unknowns: [] }),
});
const toolCall = (name: string, args: object) => ({
  id: name,
  name,
  arguments: JSON.stringify(args),
});

beforeEach(async () => {
  vi.stubEnv(piFlag, 'true');
  vi.stubEnv(weeklyFlag, 'true');
  vi.stubEnv(progressFlag, undefined);
  await ownerDb()
    .update(appSettings)
    .set({ value: 'true' })
    .where(inArray(appSettings.key, ['ai_enabled', 'ai_feature_qa']));
});

afterEach(() => vi.unstubAllEnvs());

test('the authenticated catalog exposes only enabled skills and public metadata', async () => {
  const db = testDb();
  const { qa } = callerFor(db, await member());
  const anonymous = appRouter.createCaller({ db, actor: null });
  const catalogItem = (id: string, command: string) => ({
    id,
    label: expect.stringMatching(/\S/),
    description: expect.stringMatching(/\S/),
    command,
  });
  const meeting = catalogItem(weekly.id, '/skill weekly-meeting');
  const review = catalogItem(progress.id, command);

  expect(await qa.skills()).toEqual({ items: [meeting] });
  vi.stubEnv(progressFlag, 'true');
  await expect(anonymous.qa.skills()).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
  const both = await qa.skills();
  expect(both).toEqual({ items: expect.arrayContaining([meeting, review]) });
  expect(both.items).toHaveLength(2);
  vi.stubEnv(weeklyFlag, 'false');
  expect(await qa.skills()).toEqual({ items: [review] });
  vi.stubEnv(piFlag, 'false');
  expect(await qa.skills()).toEqual({ items: [] });
  vi.stubEnv(piFlag, 'true');

  for (const key of ['ai_feature_qa', 'ai_enabled']) {
    await ownerDb()
      .update(appSettings)
      .set({ value: 'false' })
      .where(eq(appSettings.key, key));
    expect(await qa.skills()).toEqual({ items: [] });
    await ownerDb()
      .update(appSettings)
      .set({ value: 'true' })
      .where(eq(appSettings.key, key));
  }
});

test('rejects disabled or invalid explicit skill requests without enqueueing', async () => {
  const actor = await member();
  const key = randomUUID();
  const { qa } = callerFor(testDb(), actor, key);
  await appRejects(qa.ask(button), 'VALIDATION');
  await appRejects(qa.ask({ text: commandText }), 'VALIDATION');
  vi.stubEnv(progressFlag, 'true');
  vi.stubEnv(piFlag, 'false');
  await appRejects(qa.ask(button), 'VALIDATION');
  vi.stubEnv(piFlag, 'true');
  await appRejects(
    qa.ask({ ...button, skillId: 'missing-skill' }),
    'VALIDATION',
  );
  await appRejects(qa.ask({ ...button, text: command }), 'VALIDATION');
  await appRejects(
    qa.ask({ text: commandText, skillId: weekly.id }),
    'VALIDATION',
  );

  expect(await qa.conversations()).toMatchObject({ items: [] });
  expect(await jobsFor(actor.userId)).toEqual([]);
  expect(
    await ownerDb()
      .select()
      .from(commandReceipts)
      .where(eq(commandReceipts.key, key)),
  ).toEqual([]);
});

test('the command and button use the same project skill; later turns can switch back to plain QA', async () => {
  vi.stubEnv(progressFlag, 'true');
  const db = testDb();
  const actor = await member();
  const owner = { rootOwnerId: actor.userId };
  const project = await makeProject(db, { ...owner, status: 'active' });
  const other = await makeProject(db, owner);
  const { qa, delivery, deliverable } = callerFor(db, actor);
  const recordText = '虚构进展：银杏样件联调完成';
  const oldText = '虚构日期范围外的银杏日报';
  const otherText = '虚构另一项目的银杏日报';
  const record = (scopeId: string, workDate: string, doneText: string) => ({
    scopeId,
    workDate,
    doneText,
    ownerId: actor.userId,
    createdBy: actor.userId,
    updatedBy: actor.userId,
  });
  const [source] = await db
    .insert(workRecords)
    .values([
      record(project.id, dateFrom, recordText),
      record(project.id, '2026-12-05', oldText),
      record(other.id, dateFrom, otherText),
    ])
    .returning({ id: workRecords.id });
  expect.assert(source);
  const sourceId = source.id;
  const item = await makeWorkItem(db, {
    scopeId: project.id,
    ownerId: actor.userId,
    type: 'deliverable',
    title: '虚构银杏交付样件',
  });
  const revision = await deliverable.submitRevision({
    deliverableId: item.id,
    label: '虚构样件一版',
    kind: 'physical',
  });
  await deliverable.recordAcceptance({
    revisionId: revision.id,
    conclusion: 'pass',
    conditionResults: [],
  });
  await delivery.recordDelivery({
    projectId: project.id,
    kind: 'partial',
    items: [{ deliverableId: item.id, revisionId: revision.id }],
    customerConclusion: '虚构客户签收',
    acknowledgedWarnings: [],
    expectedVersion: project.version,
  });

  const hintScopeId = project.id;
  const currentDelivery = '当前交付：银杏样件已登记部分交付';
  async function runProgress(
    { questionId, conversationId }: Awaited<ReturnType<typeof qa.ask>>,
    rawText: string,
  ) {
    expect(
      await ownerDb()
        .select()
        .from(qaQuestions)
        .where(eq(qaQuestions.id, questionId)),
    ).toMatchObject([
      {
        text: rawText,
        skillId: progress.id,
        skillVersion: progress.version,
        skillQuery: query,
      },
    ]);
    const llm = model((messages) => {
      if (llm.chatCalls.length === 1) {
        return {
          toolCalls: [
            toolCall('records', {
              action: 'list',
              scopeId: 'r1',
              dateFrom,
              dateTo,
            }),
            toolCall('delivery', { action: 'listForProject', projectId: 'r1' }),
            toolCall('search', { keyword: '银杏' }),
          ],
        };
      }
      const results = Object.fromEntries(
        messages.flatMap((message) =>
          message.role === 'tool'
            ? [[message.toolCallId, JSON.parse(message.content)]]
            : [],
        ),
      );
      expect(results.records).toMatchObject({
        rows: [
          {
            id: expect.stringMatching(/^r\d+$/),
            doneText: recordText,
            workDate: dateFrom,
          },
        ],
        hasMore: false,
      });
      expect(results.delivery).toMatchObject({
        rows: [
          {
            section: 'delivery',
            kind: 'partial',
            deliveredItems: [
              {
                id: expect.stringMatching(/^r\d+$/),
                deliverableTitle: item.title,
              },
            ],
          },
        ],
      });
      expect(results.search).toEqual({ error: '没有这个工具' });
      return answer([
        { text: recordText, citations: [results.records.rows[0].id] },
        {
          text: currentDelivery,
          citations: [results.delivery.rows[0].deliveredItems[0].id],
        },
      ]);
    });
    // 在 Worker 第二轮模型请求前读取已落库的工具步骤，并尝试用另一技能抢占本题。
    const chat = llm.chat.bind(llm);
    let observedRunning = false;
    llm.chat = async (messages, options) => {
      if (llm.chatCalls.length === 1) {
        expect(await qa.status({ conversationId })).toMatchObject([
          {
            id: questionId,
            status: 'running',
            progress: [
              { tool: 'records', resultCount: 1 },
              { tool: 'delivery', resultCount: 1 },
              { tool: 'unknown', resultCount: 0 },
            ],
          },
        ]);
        await appRejects(
          qa.ask({ conversationId, text: query, skillId: weekly.id }),
          'OPERATION_CONFLICT',
        );
        observedRunning = true;
      }
      return chat(messages, options);
    };
    expect(await tick(llm)).toBe(1);
    expect(observedRunning).toBe(true);
    expect(llm.chatCalls).toHaveLength(2);
    const transcript = JSON.stringify(llm.chatCalls);
    for (const marker of [oldText, otherText, sourceId, item.id]) {
      expect(transcript).not.toContain(marker);
    }
    expect(await runsFor(questionId)).toMatchObject([
      {
        status: 'succeeded',
        promptVersion: `${QA_PROMPT_VERSION}+${progress.version}`,
      },
    ]);
    const [first] = llm.chatCalls;
    expect.assert(first);
    return {
      system: first.messages[0],
      user: first.messages.at(-1),
      tools: first.tools,
    };
  }

  const typed = await qa.ask({ text: ` ${commandText}\n`, hintScopeId });
  const commandCall = await runProgress(typed, commandText);
  expect(commandCall.system?.content).toContain(QA_PROMPT);
  expect(commandCall.system?.content).toContain('【项目进展回顾】');
  expect(commandCall.user).toEqual({
    role: 'user',
    content: `${query}\n（提问页面：r1）`,
  });
  expect(commandCall.tools.map(({ name }) => name).sort()).toEqual([
    'delivery',
    'records',
    'scope',
  ]);

  const meeting = await qa.ask({
    text: '/skill weekly-meeting 整理虚构周会提纲',
  });
  const { conversationId } = meeting;
  const weeklyLlm = model(() => answer());
  expect(await tick(weeklyLlm)).toBe(1);
  expect(weeklyLlm.chatCalls[0]?.messages[0]?.content).toContain(
    '【项目周会提纲】',
  );
  expect(weeklyLlm.chatCalls[0]?.tools.map(({ name }) => name).sort()).toEqual([
    'records',
    'scope',
  ]);

  const selected = await qa.ask({ ...button, conversationId, hintScopeId });
  const plainText = '还有哪些事项待确认？';
  await appRejects(
    qa.ask({ text: plainText, conversationId }),
    'OPERATION_CONFLICT',
  );
  expect(await qa.status({ conversationId })).toEqual([
    { id: selected.questionId, status: 'queued', progress: [] },
  ]);
  expect(await runProgress(selected, query)).toEqual(commandCall);
  const plain = await qa.ask({ text: plainText, conversationId });
  const plainLlm = model(() => answer());
  expect(await tick(plainLlm)).toBe(1);
  expect(plainLlm.chatCalls).toHaveLength(1);
  expect(plainLlm.chatCalls[0]?.tools).toEqual(qaToolSpecs());
  expect(plainLlm.chatCalls[0]?.messages[0]).toEqual({
    role: 'system',
    content: QA_PROMPT,
  });
  expect(plainLlm.chatCalls[0]?.messages.at(-1)).toEqual({
    role: 'user',
    content: plainText,
  });

  expect(
    (await qa.conversation({ id: conversationId })).questions,
  ).toMatchObject([
    { id: meeting.questionId, skill: weekly, answer: { kind: 'answer' } },
    {
      id: selected.questionId,
      skill: progress,
      text: query,
      answer: {
        kind: 'answer',
        segments: [
          { text: recordText, citations: [{ id: source.id, type: 'record' }] },
          {
            text: currentDelivery,
            citations: [{ id: item.id, type: 'deliverable' }],
          },
        ],
      },
    },
    { id: plain.questionId, skill: null, answer: { kind: 'answer' } },
  ]);
});

test('a replay keeps the selected skill; a worker with the skill disabled fails closed', async () => {
  vi.stubEnv(progressFlag, 'true');
  const actor = await member();
  const { qa } = callerFor(testDb(), actor, randomUUID());
  const receipt = await qa.ask(button);
  await appRejects(
    qa.ask({ ...button, skillId: weekly.id }),
    'IDEMPOTENCY_CONFLICT',
  );
  await appRejects(qa.ask({ text: button.text }), 'IDEMPOTENCY_CONFLICT');
  vi.stubEnv(progressFlag, 'false');
  expect(await qa.ask(button)).toEqual(receipt);
  expect(await jobsFor(actor.userId)).toMatchObject([
    {
      status: 'queued',
      feature: 'qa',
      params: { questionId: receipt.questionId },
    },
  ]);

  const llm = model(() => new Error('技能停用后不应调用模型'));
  expect(await tick(llm, { ...enabled, [progressFlag]: 'false' })).toBe(1);
  expect(llm.calls).toEqual([]);
  expect(llm.chatCalls).toEqual([]);
  expect(await runsFor(receipt.questionId)).toMatchObject([
    { status: 'skipped', reason: 'skill_unavailable', sourceIds: [] },
  ]);
  expect(
    (await qa.conversation({ id: receipt.conversationId })).questions,
  ).toMatchObject([
    {
      id: receipt.questionId,
      skill: progress,
      answer: { kind: 'failed', segments: [] },
    },
  ]);
});
