import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import {
  appSettings,
  auditEvents,
  commandReceipts,
} from '../../src/core/schema.js';
import { processQaSlot } from '../../src/modules/qa/lane.js';
import { QA_PROMPT, QA_PROMPT_VERSION } from '../../src/modules/qa/prompt.js';
import {
  qaAnswers,
  qaConversations,
  qaQuestions,
} from '../../src/modules/qa/schema.js';
import { qaToolSpecs } from '../../src/modules/qa/tools/registry.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { scopeMembers } from '../../src/modules/scopes/schema.js';
import { callerFor } from '../helpers/caller.js';
import { ownerDb, testAgentDb, testDb } from '../helpers/db.js';
import { makeProject, makeUser } from '../helpers/factory.js';
import { FakeLlm } from '../helpers/fakeLlm.js';

const enabled = {
  AI_QA_PI_ENABLED: 'true',
  AI_QA_WEEKLY_MEETING_SKILL_ENABLED: 'true',
  AI_EXTERNAL_ENABLED: 'true',
  AI_REAL_DATA_ALLOWED: 'false',
};
const piSwitch = 'AI_QA_PI_ENABLED';
const skillSwitch = 'AI_QA_WEEKLY_MEETING_SKILL_ENABLED';
const selection = { id: 'weekly-meeting', version: 'weekly-meeting-v1' };
const dateFrom = '2026-12-06';
const dateTo = '2026-12-12';
const meetingQuery = `整理 ${dateFrom} 至 ${dateTo} 的项目周会提纲\n请标出待确认事项`;
const meetingCommand = `/skill  weekly-meeting\t${meetingQuery}`;
const legacyCommand = `/weekly-meeting ${meetingQuery}`;
const ordinaryQuery = '还需要确认哪些事项？';
const findRecords = {
  id: 'records-1',
  name: 'records',
  arguments: JSON.stringify({
    action: 'list',
    scopeId: 'r1',
    dateFrom,
    dateTo,
  }),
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

beforeEach(async () => {
  vi.stubEnv(piSwitch, 'true');
  vi.stubEnv(skillSwitch, 'true');
  await ownerDb()
    .update(appSettings)
    .set({ value: 'true' })
    .where(inArray(appSettings.key, ['ai_enabled', 'ai_feature_qa']));
});

afterEach(() => vi.unstubAllEnvs());

async function expectStoredQuestion(
  questionId: string,
  text: string,
  skillQuery: string | null,
) {
  expect(
    await ownerDb()
      .select()
      .from(qaQuestions)
      .where(eq(qaQuestions.id, questionId)),
  ).toMatchObject([
    {
      text,
      skillId: skillQuery === null ? null : selection.id,
      skillVersion: skillQuery === null ? null : selection.version,
      skillQuery,
    },
  ]);
}

async function askEffectsFor(userId: string) {
  const db = ownerDb();
  const [conversations, questions, jobs, audits, receipts] = await Promise.all([
    db.select().from(qaConversations).where(eq(qaConversations.userId, userId)),
    db.select().from(qaQuestions).where(eq(qaQuestions.userId, userId)),
    db.select().from(agentJobs).where(eq(agentJobs.initiatorId, userId)),
    db.select().from(auditEvents).where(eq(auditEvents.actorId, userId)),
    db
      .select()
      .from(commandReceipts)
      .where(eq(commandReceipts.scope, `qa.ask:${userId}`)),
  ]);
  return { conversations, questions, jobs, audits, receipts };
}

async function record(
  scopeId: string,
  ownerId: string,
  doneText: string,
  workDate = dateFrom,
) {
  const [row] = await testDb()
    .insert(workRecords)
    .values({
      scopeId,
      ownerId,
      doneText,
      workDate,
      createdBy: ownerId,
      updatedBy: ownerId,
    })
    .returning();
  expect.assert(row);
  return row;
}

function expectMeetingPrompt(
  messages: FakeLlm['chatCalls'][number]['messages'],
  tools: FakeLlm['chatCalls'][number]['tools'],
) {
  expect(messages[0]?.content).toContain(QA_PROMPT);
  expect(messages[0]?.content).toContain('【项目周会提纲】');
  expect(messages[0]?.content).toContain('每条事实引用本次返回的日报别名');
  expect(tools.map(({ name }) => name).sort()).toEqual(['records', 'scope']);
}

function plainQa(query: string) {
  return model((messages, tools) => {
    expect(messages[0]).toEqual({ role: 'system', content: QA_PROMPT });
    expect(messages.at(-1)).toEqual({ role: 'user', content: query });
    expect(tools).toEqual(qaToolSpecs());
    return { content: emptyAnswer };
  });
}

const emptyAnswer = JSON.stringify({
  kind: 'answer',
  segments: [],
  unknowns: [],
});

test('the new command and legacy alias cite the same record; the next question is ordinary QA', async () => {
  const actor = await member();
  const project = await makeProject(testDb(), { rootOwnerId: actor.userId });
  const source = await record(
    project.id,
    actor.userId,
    '虚构进展：沙棠联调完成',
  );
  const older = await record(
    project.id,
    actor.userId,
    '虚构上周记录',
    '2026-12-05',
  );
  const qa = callerFor(testDb(), actor).qa;
  const first = await qa.ask({
    text: `  ${meetingCommand}\n  `,
    hintScopeId: project.id,
  });
  const { conversationId } = first;
  const text = '进展：沙棠联调完成。';
  const citedAnswer = {
    kind: 'answer',
    segments: [{ text, citations: [{ id: source.id, type: 'record' }] }],
  };

  async function answerMeeting(questionId: string, rawText: string) {
    await expectStoredQuestion(questionId, rawText, meetingQuery);
    expect(await qa.status({ conversationId })).toEqual([
      { id: questionId, status: 'queued', progress: [] },
    ]);
    expect(
      (await qa.conversation({ id: conversationId })).questions,
    ).toContainEqual(
      expect.objectContaining({
        id: questionId,
        text: rawText,
        skill: selection,
        answer: null,
      }),
    );
    const llm = model((messages, tools) => {
      expectMeetingPrompt(messages, tools);
      if (llm.chatCalls.length === 1) {
        expect(messages.at(-1)).toEqual({
          role: 'user',
          content: `${meetingQuery}\n（提问页面：r1）`,
        });
        return {
          toolCalls: [
            findRecords,
            { id: 'search-1', name: 'search', arguments: '{}' },
          ],
        };
      }
      const results = messages.filter((message) => message.role === 'tool');
      const { rows } = JSON.parse(results[0]?.content ?? '');
      expect(rows).toEqual([
        expect.objectContaining({
          doneText: source.doneText,
          id: expect.stringMatching(/^r\d+$/),
        }),
      ]);
      expect(JSON.parse(results[1]?.content ?? '')).toEqual({
        error: '没有这个工具',
      });
      return {
        content: JSON.stringify({
          kind: 'answer',
          segments: [{ text, citations: [rows[0].id] }],
          unknowns: ['待确认下一步时间'],
        }),
        usage: { inputTokens: 20, outputTokens: 5 },
      };
    });
    expect(await tick(llm)).toBe(1);
    expect(llm.chatCalls).toHaveLength(2);
    expect(JSON.stringify(llm.chatCalls)).not.toContain(older.doneText);
    expect(await qa.status({ conversationId })).toEqual([]);
    expect(await runsFor(questionId)).toMatchObject([
      {
        status: 'succeeded',
        promptVersion: `${QA_PROMPT_VERSION}+${selection.version}`,
        sourceIds: [source.id],
        inputTokens: 20,
        outputTokens: 5,
      },
    ]);
    return {
      id: questionId,
      text: rawText,
      skill: selection,
      status: 'done',
      progress: [
        { tool: 'records', resultCount: 1 },
        { tool: 'unknown', resultCount: 0 },
      ],
      answer: citedAnswer,
    };
  }

  const firstExpected = await answerMeeting(first.questionId, meetingCommand);
  const second = await qa.ask({
    conversationId,
    text: legacyCommand,
    hintScopeId: project.id,
  });
  const secondExpected = await answerMeeting(second.questionId, legacyCommand);
  const plain = await qa.ask({ conversationId, text: ordinaryQuery });
  await expectStoredQuestion(plain.questionId, ordinaryQuery, null);
  const llm = plainQa(ordinaryQuery);
  expect(await tick(llm)).toBe(1);
  expect(llm.chatCalls).toHaveLength(1);
  expect(await runsFor(plain.questionId)).toMatchObject([
    { status: 'succeeded', promptVersion: QA_PROMPT_VERSION },
  ]);

  const history = await qa.conversation({ id: conversationId });
  expect(history.questions.map(({ skill }) => skill)).toEqual([
    selection,
    selection,
    null,
  ]);
  expect(history.questions).toMatchObject([
    firstExpected,
    secondExpected,
    {
      id: plain.questionId,
      text: ordinaryQuery,
      skill: null,
      answer: { kind: 'answer' },
    },
  ]);
  vi.stubEnv(skillSwitch, 'false');
  expect(await qa.conversation({ id: conversationId })).toEqual(history);

  await ownerDb().delete(workRecords).where(eq(workRecords.id, source.id));
  expect(
    (await qa.conversation({ id: conversationId })).questions.slice(0, 2),
  ).toMatchObject(
    [first.questionId, second.questionId].map((id) => ({
      id,
      skill: selection,
      answer: { kind: 'answer', segments: [{ hidden: true }] },
    })),
  );
});

test.each([
  {
    label: 'new command mentioned in ordinary text',
    text: '怎样使用 /skill weekly-meeting？',
  },
  {
    label: 'old alias mentioned in ordinary text',
    text: '怎样使用 /weekly-meeting？',
  },
  { label: 'similar new prefix', text: '/skillful weekly-meeting 整理提纲' },
  { label: 'similar legacy prefix', text: '/weekly-meeting-other 整理提纲' },
])('preserves normal QA: $label', async ({ text }) => {
  const qa = callerFor(testDb(), await member()).qa;
  const { conversationId, questionId } = await qa.ask({ text });
  await expectStoredQuestion(questionId, text, null);
  const llm = plainQa(text);
  expect(await tick(llm)).toBe(1);
  expect(llm.chatCalls).toHaveLength(1);
  expect(
    (await qa.conversation({ id: conversationId })).questions,
  ).toMatchObject([
    { id: questionId, text, skill: null, answer: { kind: 'answer' } },
  ]);
});

test.each([
  { flag: skillSwitch, value: undefined, workerEnv: enabled },
  {
    flag: piSwitch,
    value: 'false',
    workerEnv: { ...enabled, [piSwitch]: 'false' },
  },
])(
  'keeps the legacy alias ordinary when $flag is off at submission',
  async ({ flag, value, workerEnv }) => {
    vi.stubEnv(flag, value);
    const qa = callerFor(testDb(), await member()).qa;
    const { conversationId, questionId } = await qa.ask({
      text: legacyCommand,
    });
    await expectStoredQuestion(questionId, legacyCommand, null);
    vi.stubEnv(flag, 'true');
    const llm = plainQa(legacyCommand);
    expect(await tick(llm, workerEnv)).toBe(1);
    expect(llm.chatCalls).toHaveLength(1);
    expect(await runsFor(questionId)).toMatchObject([
      { status: 'succeeded', promptVersion: QA_PROMPT_VERSION },
    ]);
    expect(
      (await qa.conversation({ id: conversationId })).questions,
    ).toMatchObject([
      {
        id: questionId,
        text: legacyCommand,
        skill: null,
        answer: { kind: 'answer' },
      },
    ]);
  },
);

const commandPrefix = '/skill weekly-meeting ';
const limitQuery = '𠮷'.repeat(2000 - commandPrefix.length);

test.each([
  {
    label: 'bare new command',
    text: '/skill weekly-meeting',
    query: '请根据当前项目整理本周周会提纲',
  },
  {
    label: 'bare legacy alias',
    text: '/weekly-meeting',
    query: '请根据当前项目整理本周周会提纲',
  },
  {
    label: '2000 Unicode code points including the command',
    text: commandPrefix + limitQuery,
    query: limitQuery,
  },
])('executes the accepted query: $label', async ({ text, query }) => {
  const qa = callerFor(testDb(), await member()).qa;
  const { conversationId, questionId } = await qa.ask({ text: `  ${text}\n` });
  await expectStoredQuestion(questionId, text, query);
  const llm = model((messages, tools) => {
    expectMeetingPrompt(messages, tools);
    expect(messages.at(-1)).toEqual({ role: 'user', content: query });
    return { content: emptyAnswer };
  });
  expect(await tick(llm)).toBe(1);
  expect(llm.chatCalls).toHaveLength(1);
  expect(
    (await qa.conversation({ id: conversationId })).questions,
  ).toMatchObject([
    { id: questionId, text, skill: selection, answer: { kind: 'answer' } },
  ]);
});

test.each([
  { label: 'missing ID', text: '/skill' },
  { label: 'unregistered ID', text: '/skill missing-skill 整理提纲' },
  {
    label: 'Skill switch disabled',
    text: meetingCommand,
    disabled: skillSwitch,
  },
  { label: 'PI switch disabled', text: meetingCommand, disabled: piSwitch },
  {
    label: '2001 Unicode code points including the command',
    text: `${commandPrefix}${limitQuery}𠮷`,
    tooLong: true,
  },
])(
  'rejects invalid submissions without side effects: $label',
  async ({ text, disabled, tooLong }) => {
    if (disabled) vi.stubEnv(disabled, 'false');
    const actor = await member();
    const qa = callerFor(testDb(), actor, randomUUID()).qa;
    await expect(qa.ask({ text })).rejects.toMatchObject(
      tooLong
        ? {
            code: 'BAD_REQUEST',
            message: expect.stringContaining('问题不能超过 2000 字'),
          }
        : {
            cause: { code: 'VALIDATION' },
            message: expect.stringMatching(/\S/),
          },
    );
    expect(await askEffectsFor(actor.userId)).toEqual({
      conversations: [],
      questions: [],
      jobs: [],
      audits: [],
      receipts: [],
    });
  },
);

test('idempotent replay keeps the accepted snapshot even after disabling the Skill', async () => {
  const actor = await member();
  const qa = callerFor(testDb(), actor, randomUUID()).qa;
  const freshQa = callerFor(testDb(), actor).qa;
  const query = '虚构幂等正文：雪松';
  const text = `${commandPrefix}${query}`;
  const receipt = await qa.ask({ text });
  expect(await qa.ask({ text })).toEqual(receipt);
  await expect(freshQa.ask({ text: ordinaryQuery })).rejects.toMatchObject({
    cause: { code: 'OPERATION_CONFLICT' },
  });

  vi.stubEnv(skillSwitch, 'false');
  expect(await qa.ask({ text: ` ${text}\n` })).toEqual(receipt);
  await expect(qa.ask({ text: `${text}（已修改）` })).rejects.toMatchObject({
    cause: { code: 'IDEMPOTENCY_CONFLICT' },
  });
  await expectStoredQuestion(receipt.questionId, text, query);
  const { conversations, questions, jobs, audits, receipts } =
    await askEffectsFor(actor.userId);
  expect(conversations).toMatchObject([{ id: receipt.conversationId }]);
  expect(questions).toMatchObject([
    { id: receipt.questionId, jobId: jobs[0]?.id },
  ]);
  expect(jobs).toMatchObject([
    { feature: 'qa', kind: 'qa_answer', status: 'queued' },
  ]);
  expect(jobs[0]?.params).toEqual({ questionId: receipt.questionId });
  expect(audits.map(({ action }) => action).sort()).toEqual([
    'agent.enqueue',
    'qa.ask',
  ]);
  expect(audits.find(({ action }) => action === 'qa.ask')).toMatchObject({
    objectId: receipt.questionId,
    after: { skillId: selection.id, skillVersion: selection.version },
  });
  expect(JSON.stringify(audits)).not.toContain(query);
  expect(receipts).toMatchObject([{ response: receipt }]);

  // The worker has its own, still-enabled configuration.
  const llm = model((messages, tools) => {
    expectMeetingPrompt(messages, tools);
    expect(messages.at(-1)).toEqual({ role: 'user', content: query });
    return { content: emptyAnswer };
  });
  expect(await tick(llm)).toBe(1);
  expect(llm.chatCalls).toHaveLength(1);
  const settled = await askEffectsFor(actor.userId);
  expect(await qa.ask({ text })).toEqual(receipt);
  await expect(
    freshQa.ask({ conversationId: receipt.conversationId, text }),
  ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  expect(await askEffectsFor(actor.userId)).toEqual(settled);
  expect(await tick(llm)).toBe(0);
});

const unsupportedVersion = 'weekly-meeting-v999';

test.each([
  {
    label: 'legacy alias accepted before the Skill switch was disabled',
    text: legacyCommand,
    workerEnv: { ...enabled, [skillSwitch]: 'false' },
    reason: 'skill_unavailable',
  },
  {
    label: 'new command accepted before the worker disabled PI',
    text: meetingCommand,
    workerEnv: { ...enabled, [piSwitch]: 'false' },
    reason: 'skill_unavailable',
  },
  {
    label: 'worker does not have the locked version',
    text: meetingCommand,
    workerEnv: enabled,
    reason: 'skill_version_unavailable',
    version: unsupportedVersion,
  },
])(
  'fails closed without a model request: $label',
  async ({ text, workerEnv, reason, version }) => {
    const qa = callerFor(testDb(), await member()).qa;
    const { conversationId, questionId } = await qa.ask({ text });
    await expectStoredQuestion(questionId, text, meetingQuery);
    if (version) {
      await ownerDb()
        .update(qaQuestions)
        .set({ skillVersion: version })
        .where(eq(qaQuestions.id, questionId));
    }
    const locked = { ...selection, version: version ?? selection.version };
    const llm = model(() => new Error('不应调用模型'));
    expect(await tick(llm, workerEnv)).toBe(1);
    expect(llm.calls).toHaveLength(0);
    expect(llm.chatCalls).toHaveLength(0);
    expect(await qa.status({ conversationId })).toEqual([]);
    expect(
      (await qa.conversation({ id: conversationId })).questions,
    ).toMatchObject([
      {
        id: questionId,
        text,
        skill: locked,
        progress: [],
        answer: { kind: 'failed', segments: [], unknowns: [] },
      },
    ]);
    const runs = await runsFor(questionId);
    expect(runs).toMatchObject([
      {
        status: 'skipped',
        reason,
        finishedAt: expect.any(Date),
        model: null,
        inputTokens: 0,
        outputTokens: 0,
        sourceIds: [],
      },
    ]);
    const [run] = runs;
    expect.assert(run);
    // The queue entry is settled normally; the run and answer carry the failure.
    expect(
      await ownerDb()
        .select()
        .from(agentJobs)
        .where(eq(agentJobs.runId, run.id)),
    ).toMatchObject([{ status: 'done', params: { questionId } }]);
    expect(
      await ownerDb()
        .select()
        .from(qaAnswers)
        .where(eq(qaAnswers.questionId, questionId)),
    ).toMatchObject([{ kind: 'failed', sourceIds: [] }]);
    const next = await qa.ask({ conversationId, text: ordinaryQuery });
    const plain = plainQa(ordinaryQuery);
    expect(await tick(plain, workerEnv)).toBe(1);
    expect(plain.chatCalls).toHaveLength(1);
    await expectStoredQuestion(next.questionId, ordinaryQuery, null);
  },
);

test.each(['unreadable', 'not exportable'] as const)(
  'does not send %s project records to the model',
  async (blocked) => {
    const db = testDb();
    const actor = await member();
    const owner = await member();
    const exportAllowed = blocked === 'unreadable';
    const project = await makeProject(db, {
      rootOwnerId: owner.userId,
      externalAiAllowed: exportAllowed,
    });
    await db
      .insert(scopeMembers)
      .values({ scopeId: project.id, userId: actor.userId });
    const source = await record(
      project.id,
      exportAllowed ? owner.userId : actor.userId,
      '虚构禁止外发验证指纹',
    );
    const caller = callerFor(db, actor);
    const page = await caller.record.list({
      scopeId: project.id,
      dateFrom,
      dateTo,
    });
    expect(page.items.map(({ id }) => id)).toEqual(
      exportAllowed ? [] : [source.id],
    );
    const { conversationId, questionId } = await caller.qa.ask({
      text: legacyCommand,
      hintScopeId: project.id,
    });
    const llm = model((messages) => {
      if (llm.chatCalls.length === 1) {
        expect(messages.at(-1)?.content).toContain('提问页面：r1');
        return { toolCalls: [findRecords] };
      }
      expect(messages.filter((message) => message.role === 'tool')).toEqual([
        {
          role: 'tool',
          toolCallId: findRecords.id,
          content: '{"rows":[],"hasMore":false}',
        },
      ]);
      return {
        content: JSON.stringify({
          kind: 'cannot_determine',
          segments: [],
          unknowns: ['没有可用日报'],
        }),
      };
    });
    expect(await tick(llm)).toBe(1);
    expect(llm.chatCalls).toHaveLength(2);
    expect(JSON.stringify(llm.chatCalls)).not.toContain(source.doneText);
    expect(await runsFor(questionId)).toMatchObject([
      { status: 'succeeded', sourceIds: [] },
    ]);
    expect(
      (await caller.qa.conversation({ id: conversationId })).questions[0]
        ?.answer?.kind,
    ).toBe('cannot_determine');
  },
);

test('the skill does not open the global external-call gate', async () => {
  const qa = callerFor(testDb(), await member()).qa;
  const { questionId } = await qa.ask({ text: legacyCommand });
  const llm = model(() => new Error('不应外发'));
  expect(await tick(llm, { ...enabled, AI_EXTERNAL_ENABLED: 'false' })).toBe(1);
  expect(llm.chatCalls).toHaveLength(0);
  expect(await runsFor(questionId)).toMatchObject([
    { status: 'skipped', reason: 'external_disabled' },
  ]);
});
