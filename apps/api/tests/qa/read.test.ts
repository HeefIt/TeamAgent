import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import pg from 'pg';
import { beforeAll, expect, test, vi } from 'vitest';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import type { Actor } from '../../src/core/authz.js';
import { appSettings } from '../../src/core/schema.js';
import { assets } from '../../src/modules/assets/schema.js';
import { userRoles } from '../../src/modules/auth/schema.js';
import { capabilities } from '../../src/modules/capabilities/schema.js';
import {
  groups,
  users,
  userUnavailability,
} from '../../src/modules/org/schema.js';
import {
  canReadSource,
  modelAnswerSchema,
} from '../../src/modules/qa/answer.js';
import { createAnswerNotices } from '../../src/modules/qa/notices.js';
import {
  qaAnswers,
  qaConversations,
  qaQuestions,
  qaShares,
  qaSteps,
} from '../../src/modules/qa/schema.js';
import { followUpContext } from '../../src/modules/qa/service.js';
import {
  createAliasMap,
  executeQaTool,
  type ToolOutcome,
} from '../../src/modules/qa/tools/registry.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { riskItems } from '../../src/modules/risks/schema.js';
import {
  projectItemRefs,
  projectReleaseLinks,
  scopeMembers,
  scopes,
} from '../../src/modules/scopes/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testAgentDb, testDb } from '../helpers/db.js';
import {
  makeProject,
  makeRelease,
  makeUser,
  makeWorkItem,
} from '../helpers/factory.js';

beforeAll(async () => {
  await testDb()
    .update(appSettings)
    .set({ value: 'true' })
    .where(inArray(appSettings.key, ['ai_enabled', 'ai_feature_qa']));
});

async function conversation(actor: Actor) {
  const id = randomUUID();
  await testDb()
    .insert(qaConversations)
    .values({ id, userId: actor.userId, title: '虚构会话' });
  return id;
}

async function answerFixture(
  actor: Actor,
  conversationId: string,
  text: string,
  askedAt: Date,
  fields: Partial<typeof qaAnswers.$inferInsert> = {},
) {
  const questionId = randomUUID(),
    runId = randomUUID();
  await testDb().insert(qaQuestions).values({
    id: questionId,
    conversationId,
    userId: actor.userId,
    text,
    askedAt,
  });
  await testAgentDb().insert(agentRuns).values({
    id: runId,
    feature: 'qa',
    taskName: 'qa_answer',
    params: { questionId },
    promptVersion: '测试',
    status: 'succeeded',
  });
  await testAgentDb()
    .insert(qaAnswers)
    .values({
      questionId,
      runId,
      kind: 'answer',
      sourceIds: [],
      segments: [],
      unknowns: [],
      notices: { excludedScopeIds: [], roundLimit: false },
      ...fields,
    });
  return questionId;
}

test('only the asker can list or read a conversation, admins included', async () => {
  const db = testDb();
  const actor = await makeUser(db, { mustChangePassword: false });
  const id = await conversation(actor);
  const api = callerFor(db, actor);
  await api.qa.ask({ conversationId: id, text: '虚构追问' });
  expect(await api.qa.conversation({ id })).toMatchObject({
    id,
    questions: [
      {
        text: '虚构追问',
        status: 'queued',
        shared: false,
        progress: [],
        answer: null,
      },
    ],
  });
  for (const roles of [[], ['admin']] as const) {
    const other = await makeUser(db, {
      mustChangePassword: false,
      roles: [...roles],
      totpSecret: '虚构值',
    });
    const own = await conversation(other);
    const stranger = callerFor(db, other);
    expect(
      (await stranger.qa.conversations({})).items.map((row) => row.id),
    ).toEqual([own]);
    for (const target of [id, randomUUID()]) {
      await expect(
        stranger.qa.conversation({ id: target }),
      ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
      await expect(
        stranger.qa.status({ conversationId: target }),
      ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
      await expect(
        stranger.qa.ask({ conversationId: target, text: '虚构越权追问' }),
      ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
    }
  }
});

async function sourcesFixture() {
  const db = testDb();
  const reader = await makeUser(db, { mustChangePassword: false });
  const owner = await makeUser(db, { mustChangePassword: false });
  const scope = await makeProject(db, { rootOwnerId: owner.userId });
  const own = await makeProject(db, { rootOwnerId: reader.userId });
  const item = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
  });
  await db
    .insert(scopeMembers)
    .values({ scopeId: scope.id, userId: reader.userId });
  const id = await conversation(reader);
  const read = async () =>
    (await callerFor(db, reader).qa.conversation({ id })).questions[0]?.answer;
  const revoke = () =>
    db.delete(scopeMembers).where(eq(scopeMembers.scopeId, scope.id));
  return { reader, id, item, own, scope, read, revoke };
}

test('a twelve-turn conversation checks each distinct work item once per snapshot and status checks none', async () => {
  const { reader, scope, id } = await sourcesFixture();
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) {
    const inheritedSourceIds = [...ids];
    for (let n = 0; n < 2; n++)
      ids.push(
        (
          await makeWorkItem(testDb(), {
            scopeId: scope.id,
            ownerId: reader.userId,
          })
        ).id,
      );
    await answerFixture(reader, id, '虚构历史问题', new Date(i + 1), {
      sourceIds: [...ids],
      segments: [{ text: '虚构历史回答', citations: ids.slice(-2) }],
      notices: {
        inheritedSourceIds,
        sourceScopes: Object.fromEntries(ids.map((item) => [item, [scope.id]])),
        excludedScopeIds: [],
        roundLimit: false,
      },
    });
  }
  const qa = callerFor(testDb(), reader).qa;
  const pending = await qa.ask({ conversationId: id, text: '虚构追问' });
  const queries = vi.spyOn(pg.Client.prototype, 'query');
  const queryCount = (fragment: string) =>
    queries.mock.calls.filter(([input]) => {
      const query: unknown = input;
      return (
        typeof query === 'string' ? query : (query as { text: string }).text
      ).includes(fragment);
    }).length;
  const sourceReads = () => queryCount('select type, title as label');
  try {
    expect((await qa.conversation({ id })).questions).toHaveLength(13);
    expect(sourceReads()).toBe(ids.length);
    queries.mockClear();
    expect(
      await followUpContext(testDb(), reader, id, pending.questionId),
    ).toHaveLength(10);
    expect(sourceReads()).toBe(ids.length);
    // 追问依据保存在回答里，读取历史不依赖运行步骤。
    expect(queryCount('"qa_steps"')).toBe(0);
    queries.mockClear();
    expect(await qa.status({ conversationId: id })).toEqual([
      { id: pending.questionId, status: 'queued', progress: [] },
    ]);
    expect(sourceReads()).toBe(0);
  } finally {
    queries.mockRestore();
  }
});

test('qa.status returns only queued and running questions', async () => {
  const db = testDb(),
    agent = testAgentDb();
  const actor = await makeUser(db, { mustChangePassword: false });
  const id = await conversation(actor);
  const qa = callerFor(db, actor).qa;
  for (const status of ['done', 'failed', 'running'] as const) {
    const { questionId } = await qa.ask({
      conversationId: id,
      text: '虚构状态问题',
    });
    if (status === 'running')
      expect(await qa.status({ conversationId: id })).toEqual([
        { id: questionId, status: 'queued', progress: [] },
      ]);
    const [question] = await db
      .select()
      .from(qaQuestions)
      .where(eq(qaQuestions.id, questionId));
    expect.assert(question?.jobId);
    const runId = randomUUID();
    await agent.insert(agentRuns).values({
      id: runId,
      feature: 'qa',
      taskName: 'qa_answer',
      params: { questionId },
      promptVersion: '测试',
      status: status === 'done' ? 'succeeded' : 'failed',
    });
    await agent
      .update(agentJobs)
      .set({ runId, status })
      .where(eq(agentJobs.id, question.jobId));
    await agent.insert(qaSteps).values({
      runId,
      stepNo: 1,
      tool: `虚构工具-${status}`,
      resultCount: 1,
      inputTokens: 1,
      argIds: [],
      resultIds: [],
    });
    if (status === 'running')
      expect(await qa.status({ conversationId: id })).toEqual([
        {
          id: questionId,
          status: 'running',
          progress: [{ tool: '虚构工具-running', resultCount: 1 }],
        },
      ]);
  }
});

function toolSession(actor: Actor) {
  const aliases = createAliasMap();
  return {
    alias: aliases.toAlias,
    run: (name: string, args: unknown) =>
      executeQaTool(
        {
          db: testDb(),
          askerId: actor.userId,
          aliases,
          excludedScopeIds: new Set(),
        },
        { id: '查询', name, arguments: JSON.stringify(args) },
      ),
  };
}

async function savedTurn(
  reader: Actor,
  out: ToolOutcome,
  segments: typeof qaAnswers.$inferSelect.segments,
  unknowns: string[] = [],
) {
  const db = testDb(),
    id = await conversation(reader);
  const notices = createAnswerNotices();
  notices.addTool(out);
  await answerFixture(reader, id, '虚构提问', new Date(1), {
    segments,
    unknowns,
    sourceIds: out.resultIds,
    notices: notices.snapshot(false),
  });
  const before = await answerFixture(reader, id, '继续', new Date(2));
  return {
    read: async () =>
      (await callerFor(db, reader).qa.conversation({ id })).questions[0]
        ?.answer,
    context: () => followUpContext(db, reader, id, before),
  };
}

async function movingItem() {
  const db = testDb();
  const owner = await makeUser(db, { mustChangePassword: false });
  const reader = await makeUser(db, {
    mustChangePassword: false,
    roles: ['business'],
  });
  const a = await makeProject(db, {
    rootOwnerId: owner.userId,
    customerText: '虚构客户寒鸦',
  });
  const b = await makeProject(db, { rootOwnerId: owner.userId });
  await db
    .insert(scopeMembers)
    .values([a, b].map((s) => ({ scopeId: s.id, userId: reader.userId })));
  const item = await makeWorkItem(db, { scopeId: a.id, ownerId: owner.userId });
  const move = () =>
    callerFor(db, owner).workItem.move({
      id: item.id,
      expectedVersion: item.version,
      scopeId: b.id,
      parentId: null,
    });
  return { reader, a, b, item, move };
}

test('moving one requested member out of the led group revokes the saved workload, including empty rows', async () => {
  const db = testDb();
  const lead = await makeUser(db, { mustChangePassword: false });
  const [group, other] = await db
    .insert(groups)
    .values([
      { name: '虚构排班甲组', leaderId: lead.userId },
      { name: '虚构排班乙组' },
    ])
    .returning();
  expect.assert(group && other);
  const empty = await makeUser(db, { groupId: group.id });
  const busy = await makeUser(db, { groupId: group.id });
  const scope = await makeProject(db, { rootOwnerId: lead.userId });
  const item = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: busy.userId,
  });
  const s = toolSession(lead);
  const input = { userIds: [empty.userId, busy.userId], until: '2026-12-01' };
  const out = await s.run('workload', {
    ...input,
    userIds: input.userIds.map(s.alias),
  });
  expect(JSON.parse(out.content).rows).toContainEqual({
    userId: s.alias(empty.userId),
    name: '虚构成员',
    commitments: [],
  });
  const segments = [
    { text: '第一位成员没有任务', citations: [] },
    { text: '另一位成员有排期', citations: [item.id] },
  ];
  const turn = await savedTurn(lead, out, segments, ['后续安排待确认']);
  expect((await turn.read())?.segments).toMatchObject([
    { text: segments[0]?.text },
    { citations: [{ id: item.id }] },
  ]);
  expect(await turn.context()).toHaveLength(1);
  await db
    .update(users)
    .set({ groupId: other.id })
    .where(eq(users.id, empty.userId));
  await expect(
    callerFor(db, lead).workload.forUsers(input),
  ).rejects.toMatchObject({
    cause: { code: 'INACCESSIBLE' },
  });
  expect.soft(await turn.read()).toMatchObject({
    segments: [{ hidden: true }, { hidden: true }],
    unknowns: [],
  });
  expect(await turn.context()).toEqual([]);
});

test('a move cited only by its work item inherits every target of the change', async () => {
  const db = testDb();
  const reader = await makeUser(db, { mustChangePassword: false });
  const a = await makeProject(db, { rootOwnerId: reader.userId });
  const b = await makeProject(db, { rootOwnerId: reader.userId });
  const item = await makeWorkItem(db, {
    scopeId: a.id,
    ownerId: reader.userId,
  });
  const parent = await makeWorkItem(db, {
    scopeId: a.id,
    ownerId: reader.userId,
  });
  const api = callerFor(db, reader);
  const targets = [];
  for (const scope of [a, b]) {
    const version = await api.baseline.confirm({
      scopeId: scope.id,
      expectedVersion: scope.version,
      externalItemIds: [],
      externalCommitments: [],
      resources: [],
    });
    const base = await api.baseline.version({ versionId: version.id });
    targets.push({
      scopeId: scope.id,
      draft: { ...base.content, goal: '虚构联合调整' },
    });
  }
  const change = await api.changeRequest.submit({
    title: '虚构双项目调整',
    reason: '虚构调整原因',
    impact: '虚构调整影响',
    marksExternal: false,
    payload: {
      targets,
      moves: [{ workItemId: item.id, toScopeId: a.id, toParentId: parent.id }],
      outstandingRemovals: [],
    },
  });
  const s = toolSession(reader);
  const get = () =>
    s.run('baseline', { action: 'get', id: s.alias(change.id) });
  const out = await get();
  expect(JSON.parse(out.content).rows[0].moves).toMatchObject([
    {
      toScopeId: s.alias(a.id),
      toParentId: s.alias(parent.id),
      citation: { id: s.alias(item.id) },
    },
  ]);
  const text = '双项目申请将虚构工作项移到新父项下';
  const turn = await savedTurn(reader, out, [{ text, citations: [item.id] }]);
  expect((await turn.context())[0]?.answer).toBe(text);

  await db
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, b.id));
  expect(JSON.parse((await get()).content).rows[0].moves).toEqual([]);
  expect((await turn.read())?.segments).toMatchObject([{ text }]);
  expect.soft(await turn.context()).toEqual([]);
  expect(out.sourceScopes[item.id]?.slice().sort()).toEqual(
    [a.id, b.id].sort(),
  );
});

test('a moved item still protects business content from its original project', async () => {
  const { reader, a, b, item, move } = await movingItem();
  const s = toolSession(reader);
  const detail = await s.run('scope', { action: 'get', id: s.alias(a.id) });
  const work = await s.run('work_item', {
    action: 'get',
    id: s.alias(item.id),
  });
  const secret = JSON.parse(detail.content).rows[0].customerText;
  expect(secret).toBe(a.customerText);
  const turn = await savedTurn(
    reader,
    {
      ...work,
      resultIds: [...detail.resultIds, ...work.resultIds],
      businessScopeIds: detail.businessScopeIds,
      sourceScopes: { ...detail.sourceScopes, ...work.sourceScopes },
    },
    [{ text: secret, citations: [item.id] }],
  );
  await move();
  expect((await turn.context())[0]?.answer).toBe(secret);
  await testDb().delete(userRoles).where(eq(userRoles.userId, reader.userId));
  expect(await canReadSource(testDb(), reader, item.id)).toMatchObject({
    scopeIds: [b.id],
  });
  expect.soft((await turn.read())?.segments).toEqual([{ hidden: true }]);
  expect.soft(await turn.context()).toEqual([]);
  expect(work.sourceScopes).toEqual({ [item.id]: [a.id] });
});

test('a move history citation retains both audit scopes when only the old project stops export', async () => {
  const { reader, a, b, item, move } = await movingItem();
  await move();
  const s = toolSession(reader);
  const history = () =>
    s.run('work_item', { action: 'history', id: s.alias(item.id) });
  const out = await history();
  expect(JSON.parse(out.content).rows).toMatchObject([
    { action: 'workItem.move' },
  ]);
  expect(out.resultIds).toEqual([item.id]);
  const turn = await savedTurn(
    reader,
    out,
    [
      { text: '移动记录', citations: [item.id] },
      { text: '无引用结论', citations: [] },
    ],
    ['待核实'],
  );
  expect((await turn.context())[0]?.answer).toBe(
    '移动记录\n无引用结论\n待核实',
  );
  const page = await turn.read();
  await testDb()
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, a.id));
  expect((await history()).resultIds).toEqual([]);
  expect(await turn.read()).toEqual(page);
  expect.soft(await turn.context()).toEqual([]);
  expect(out.sourceScopes?.[item.id]?.slice().sort()).toEqual(
    [a.id, b.id].sort(),
  );
});

test('citing a member profile retains the project of a summary-only task card', async () => {
  const db = testDb(),
    lead = await makeUser(db, { mustChangePassword: false });
  const [group] = await db
    .insert(groups)
    .values({ name: '虚构鹤组', leaderId: lead.userId })
    .returning();
  expect.assert(group);
  const member = await makeUser(db, { groupId: group.id });
  const project = await makeProject(db, { rootOwnerId: member.userId });
  const task = await makeWorkItem(db, {
    scopeId: project.id,
    ownerId: member.userId,
    title: '虚构任务卡标题',
  });
  expect(await canReadSource(db, lead, task.id)).toBeNull();
  const s = toolSession(lead);
  const out = await s.run('people', {
    action: 'memberProfile',
    section: 'tasks',
    userId: s.alias(member.userId),
  });
  expect(JSON.parse(out.content).rows[0]).toMatchObject({
    id: s.alias(member.userId),
    tasks: [{ title: task.title }],
  });
  const turn = await savedTurn(lead, out, [
    { text: task.title, citations: [member.userId] },
  ]);
  expect((await turn.context())[0]?.answer).toBe(task.title);
  await db
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, project.id));
  expect((await turn.read())?.segments).toMatchObject([{ text: task.title }]);
  expect.soft(await turn.context()).toEqual([]);
  expect(out.sourceScopes).toEqual({
    [member.userId]: [project.id],
  });
});

test('a missing task-card scope reference hides the history from export while the member page stays readable', async () => {
  const actor = await makeUser(testDb(), { mustChangePassword: false });
  const id = await conversation(actor);
  const scope = await makeProject(testDb(), { rootOwnerId: actor.userId });
  const marker = '虚构待核对任务卡';
  for (const refs of [{ [actor.userId]: [randomUUID()] }, undefined]) {
    await answerFixture(actor, id, '任务卡', new Date(refs ? 1 : 2), {
      sourceIds: [actor.userId],
      segments: [{ text: marker, citations: [actor.userId] }],
      notices: {
        roundLimit: false,
        excludedScopeIds: [],
        sourceScopes: { [actor.userId]: [scope.id] },
        sourceScopeRefs: refs,
      },
    });
  }
  const before = await answerFixture(actor, id, '继续', new Date(3));
  const page = await callerFor(testDb(), actor).qa.conversation({ id });
  expect(
    page.questions.slice(0, 2).map((q) => q.answer?.segments),
  ).toMatchObject([[{ text: marker }], [{ text: marker }]]);
  expect(await followUpContext(testDb(), actor, id, before)).toEqual([]);
});

test('a missing historical scope entry cannot authorize restricted business text or export', async () => {
  const f = await sourcesFixture();
  const before = new Date(2);
  // 旧记录没有来源范围；新格式中的空数组则明确表示没有项目归属。
  await answerFixture(f.reader, f.id, '旧问题', new Date(1), {
    sourceIds: [f.own.id],
    segments: [{ text: '无法核对的范围', citations: [f.own.id] }],
    notices: {
      businessScopeIds: [f.scope.id],
      excludedScopeIds: [],
      roundLimit: false,
    },
  });
  const cutoff = await answerFixture(f.reader, f.id, '继续', before);
  expect((await f.read())?.segments).toEqual([{ hidden: true }]);
  await testDb()
    .insert(userRoles)
    .values({ userId: f.reader.userId, role: 'business' });
  expect((await f.read())?.segments).toMatchObject([
    { text: '无法核对的范围' },
  ]);
  await testDb()
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.scope.id));
  expect(await followUpContext(testDb(), f.reader, f.id, cutoff)).toEqual([]);
});

test('follow-up drops a whole turn when the reader lost access to one of its sources', async () => {
  const f = await sourcesFixture();
  await answerFixture(f.reader, f.id, '虚构问题', new Date(1), {
    sourceIds: [f.own.id, f.item.id],
    notices: {
      excludedScopeIds: [],
      roundLimit: false,
      sourceScopes: { [f.own.id]: [f.own.id], [f.item.id]: [f.scope.id] },
    },
    segments: [
      { text: '虚构综合结论', citations: [f.own.id, f.item.id] },
      { text: '虚构独立结论', citations: [f.own.id] },
    ],
  });
  expect((await f.read())?.segments[0]).toMatchObject({
    text: '虚构综合结论',
    citations: [
      { id: f.own.id, title: f.own.name },
      { id: f.item.id, title: f.item.title },
    ],
  });
  await f.revoke();
  expect((await f.read())?.segments).toMatchObject([
    { hidden: true },
    { text: '虚构独立结论' },
  ]);
  expect((await f.read())?.segments[0]).toEqual({ hidden: true });
  const before = await answerFixture(f.reader, f.id, '继续', new Date(2));
  expect(await followUpContext(testDb(), f.reader, f.id, before)).toEqual([]);
});

test('follow-up drops a turn whose inherited sources are now excluded', async () => {
  const f = await sourcesFixture();
  const notices = {
    excludedScopeIds: [],
    roundLimit: false,
    sourceScopes: { [f.scope.id]: [f.scope.id] },
  };
  await answerFixture(f.reader, f.id, '虚构首问', new Date(1), {
    sourceIds: [f.scope.id],
    segments: [{ text: '虚构原答', citations: [f.scope.id] }],
    notices,
  });
  await answerFixture(f.reader, f.id, '请复述', new Date(2), {
    segments: [{ text: '虚构复述', citations: [] }],
    notices: { ...notices, inheritedSourceIds: [f.scope.id] },
  });
  const before = await answerFixture(f.reader, f.id, '继续', new Date(3));
  const context = () => followUpContext(testDb(), f.reader, f.id, before);
  expect(await context()).toEqual([
    { question: '虚构首问', answer: '虚构原答' },
    { question: '请复述', answer: '虚构复述' },
  ]);
  await testDb()
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.scope.id));
  expect(await context()).toEqual([]);
});

test('a citation omitted from stored sourceIds still excludes its turn from follow-up', async () => {
  const f = await sourcesFixture();
  await answerFixture(f.reader, f.id, '虚构引用问题', new Date(1), {
    sourceIds: [f.own.id],
    segments: [
      { text: '虚构引用段', citations: [f.item.id] },
      { text: '虚构独立段', citations: [f.own.id] },
    ],
    notices: {
      excludedScopeIds: [],
      roundLimit: false,
      sourceScopes: { [f.item.id]: [f.scope.id], [f.own.id]: [f.own.id] },
    },
  });
  const before = await answerFixture(f.reader, f.id, '继续', new Date(2));
  await f.revoke();
  expect((await f.read())?.segments).toMatchObject([
    { hidden: true },
    { text: '虚构独立段' },
  ]);
  expect(await followUpContext(testDb(), f.reader, f.id, before)).toEqual([]);
});

test('an uncited segment is hidden when any source read in that run became unreadable', async () => {
  const f = await sourcesFixture();
  await answerFixture(f.reader, f.id, '虚构问题', new Date(), {
    sourceIds: [f.item.id, f.own.id],
    segments: [{ text: '虚构无引用结论', citations: [] }],
    unknowns: ['虚构信息缺口'],
  });
  expect(await f.read()).toMatchObject({
    segments: [{ text: '虚构无引用结论', citations: [] }],
    unknowns: ['虚构信息缺口'],
  });
  await f.revoke();
  expect(await f.read()).toMatchObject({
    segments: [{ hidden: true }],
    unknowns: [],
  });
});

test('excluded scope notices only name scopes the reader can see', async () => {
  const f = await sourcesFixture();
  await answerFixture(f.reader, f.id, '虚构问题', new Date(), {
    notices: { excludedScopeIds: [f.scope.id, f.own.id], roundLimit: true },
  });
  await f.revoke();
  expect((await f.read())?.notices).toMatchObject({
    excludedScopes: [{ id: f.own.id, name: f.own.name }],
    excludedScopeCount: 2,
    roundLimit: true,
  });
});

test('follow-up checks the last 10 turns and leaves gaps for excluded turns', async () => {
  const f = await sourcesFixture();
  const base = Date.now();
  const ids = [];
  for (let i = 1; i <= 13; i++) {
    const source = i === 6 ? f.item.id : f.own.id;
    ids.push(
      await answerFixture(f.reader, f.id, `第${i}问`, new Date(base + i), {
        sourceIds: [source],
        notices: {
          excludedScopeIds: [],
          roundLimit: false,
          sourceScopes: { [f.item.id]: [f.scope.id], [f.own.id]: [f.own.id] },
        },
        segments: [{ text: `第${i}答`, citations: [source] }],
      }),
    );
  }
  await f.revoke();
  // 方案甲：第 12 问只核对第 2～11 轮，排除第 6 轮后不补第 1 轮。
  const before = ids[11];
  expect.assert(before);
  expect(await followUpContext(testDb(), f.reader, f.id, before)).toEqual(
    [2, 3, 4, 5, 7, 8, 9, 10, 11].map((i) => ({
      question: `第${i}问`,
      answer: `第${i}答`,
    })),
  );
});

test('business access is rechecked for cited and uncited text even while project membership remains', async () => {
  const f = await sourcesFixture(),
    db = testDb();
  await db
    .insert(userRoles)
    .values({ userId: f.reader.userId, role: 'business' });
  const secret = '虚构客户鹭鸶';
  await db
    .update(scopes)
    .set({ customerText: secret })
    .where(eq(scopes.id, f.scope.id));
  const ownerApi = callerFor(db, { userId: f.scope.rootOwnerId, roles: [] });
  const version = await ownerApi.baseline.confirm({
    scopeId: f.scope.id,
    expectedVersion: f.scope.version,
    externalItemIds: [],
    externalCommitments: [{ text: secret, customer: secret, dueDate: null }],
    resources: [],
  });
  const base = await ownerApi.baseline.version({ versionId: version.id });
  const change = await ownerApi.changeRequest.submit({
    title: '虚构调整',
    reason: '虚构原因',
    impact: '虚构影响',
    marksExternal: false,
    payload: {
      targets: [
        { scopeId: f.scope.id, draft: { ...base.content, goal: '虚构新目标' } },
      ],
      moves: [],
      outstandingRemovals: [],
    },
  });
  await answerFixture(f.reader, f.id, '虚构提问', new Date(1), {
    sourceIds: [f.scope.id, f.item.id, version.id, change.id, f.own.id],
    segments: [
      { text: secret, citations: [f.scope.id] },
      { text: secret, citations: [f.item.id] },
      { text: secret, citations: [version.id] },
      { text: secret, citations: [change.id] },
      { text: secret, citations: [] },
      { text: '可见结论', citations: [f.own.id] },
    ],
    unknowns: [secret],
    notices: {
      businessScopeIds: [f.scope.id],
      sourceScopes: {
        [f.scope.id]: [f.scope.id],
        [f.item.id]: [f.scope.id],
        [version.id]: [f.scope.id],
        [change.id]: [f.scope.id],
        [f.own.id]: [f.own.id],
      },
      excludedScopeIds: [],
      roundLimit: false,
    },
  });
  const before = await answerFixture(f.reader, f.id, '继续', new Date(2));
  const context = () => followUpContext(db, f.reader, f.id, before);
  expect((await f.read())?.segments).toMatchObject([
    { text: secret },
    { text: secret },
    { text: secret },
    { text: secret },
    { text: secret },
    { text: '可见结论' },
  ]);
  expect(JSON.stringify(await context())).toContain(secret);
  await db.delete(userRoles).where(eq(userRoles.userId, f.reader.userId));
  expect(
    await callerFor(db, f.reader).scope.get({ id: f.scope.id }),
  ).not.toHaveProperty('customerText');
  expect(await f.read()).toMatchObject({
    segments: [
      { hidden: true },
      { hidden: true },
      { hidden: true },
      { hidden: true },
      { hidden: true },
      { text: '可见结论' },
    ],
    unknowns: [],
  });
  expect(await context()).toEqual([]);
});

test('a newly excluded project removes its referenced release item from follow-up only', async () => {
  const f = await sourcesFixture(),
    db = testDb();
  const release = await makeRelease(db, { rootOwnerId: f.reader.userId });
  const item = await makeWorkItem(db, {
    scopeId: release.id,
    ownerId: f.reader.userId,
  });
  await db
    .insert(projectReleaseLinks)
    .values({ projectId: f.scope.id, releaseId: release.id });
  await answerFixture(f.reader, f.id, '虚构提问', new Date(1), {
    sourceIds: [item.id, f.own.id],
    notices: {
      sourceScopes: { [item.id]: [release.id], [f.own.id]: [f.own.id] },
      excludedScopeIds: [],
      roundLimit: false,
    },
    segments: [
      { text: '跨项目内容', citations: [item.id] },
      { text: '综合内容', citations: [] },
      { text: '独立内容', citations: [f.own.id] },
    ],
    unknowns: ['综合缺口'],
  });
  const before = await answerFixture(f.reader, f.id, '继续', new Date(2));
  const context = () => followUpContext(db, f.reader, f.id, before);
  const page = await f.read();
  expect((await context())[0]?.answer).toBe(
    '跨项目内容\n综合内容\n独立内容\n综合缺口',
  );
  await db
    .insert(projectItemRefs)
    .values({ projectId: f.scope.id, workItemId: item.id });
  await db
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.scope.id));
  expect(await f.read()).toEqual(page);
  // 方案甲：版本工作项关联的项目关闭外发后，追问排除整轮。
  expect(await context()).toEqual([]);
});

test('availability alone records the profile and both history paths hide it after revocation', async () => {
  const db = testDb();
  const reader = await makeUser(db, { mustChangePassword: false });
  const [group] = await db
    .insert(groups)
    .values({ leaderId: reader.userId, name: '虚构档案组' })
    .returning();
  expect.assert(group);
  const member = await makeUser(db, { groupId: group.id });
  const note = '虚构档案请假说明';
  await db.insert(userUnavailability).values({
    userId: member.userId,
    startDate: '2099-01-01',
    endDate: '2099-01-02',
    kind: '请假',
    note,
  });
  const aliases = createAliasMap();
  const run = (args: unknown) =>
    executeQaTool(
      { db, askerId: reader.userId, aliases, excludedScopeIds: new Set() },
      { id: '测试', name: 'people', arguments: JSON.stringify(args) },
    );
  const userId = aliases.toAlias(member.userId);
  const directory = await run({ action: 'listUsers', id: userId });
  expect(directory.resultIds).toEqual([]);
  expect.soft(directory.content).not.toContain('domains');
  const out = await run({
    action: 'memberProfile',
    userId,
    section: 'availability',
  });
  expect(out.content).toContain(note);
  const id = await conversation(reader);
  await answerFixture(reader, id, '虚构提问', new Date(1), {
    sourceIds: out.resultIds,
    notices: {
      sourceScopes: out.sourceScopes,
      excludedScopeIds: [],
      roundLimit: false,
    },
    segments: [{ text: note, citations: [] }],
    unknowns: [note],
  });
  const before = await answerFixture(reader, id, '继续', new Date(2));
  const read = async () =>
    (await callerFor(db, reader).qa.conversation({ id })).questions[0]?.answer;
  const context = () => followUpContext(db, reader, id, before);
  expect(JSON.stringify(await read())).toContain(note);
  expect(JSON.stringify(await context())).toContain(note);
  await db
    .update(groups)
    .set({ leaderId: null })
    .where(eq(groups.id, group.id));
  expect
    .soft(await read())
    .toMatchObject({ segments: [{ hidden: true }], unknowns: [] });
  expect.soft(await context()).toEqual([]);
  expect(out.resultIds).toEqual([member.userId]);
  // 真正未读取受限资料的轮次仍可说明没有找到记录。
  await answerFixture(reader, id, '目录查询', new Date(3), {
    sourceIds: [],
    segments: [{ text: '未找到资料', citations: [] }],
  });
  const last = await answerFixture(reader, id, '继续', new Date(4));
  expect((await followUpContext(db, reader, id, last)).at(-1)?.answer).toBe(
    '未找到资料',
  );
});

test('citations resolve each tool source, scope ownership and profile permission', async () => {
  const db = testDb();
  const owner = await makeUser(db, { mustChangePassword: false });
  const other = await makeUser(db, { mustChangePassword: false });
  const admin = await makeUser(db, {
    roles: ['admin'],
    totpSecret: '虚构值',
    mustChangePassword: false,
  });
  const api = callerFor(db, owner);
  const userId = owner.userId;
  const project = await makeProject(db, { rootOwnerId: userId });
  const release = await makeRelease(db, { rootOwnerId: userId });
  const milestone = await makeWorkItem(db, {
    scopeId: project.id,
    ownerId: userId,
    type: 'milestone',
    acceptanceOwnerId: userId,
  });
  const deliverable = await makeWorkItem(db, {
    scopeId: project.id,
    ownerId: userId,
    parentId: milestone.id,
    type: 'deliverable',
  });
  const version = await api.baseline.confirm({
    scopeId: release.id,
    expectedVersion: release.version,
    externalItemIds: [],
    externalCommitments: [],
    resources: [],
  });
  const base = await api.baseline.version({ versionId: version.id });
  const change = await api.changeRequest.submit({
    title: '虚构范围变更',
    reason: '虚构原因',
    impact: '虚构影响',
    marksExternal: false,
    payload: {
      targets: [
        { scopeId: release.id, draft: { ...base.content, goal: '虚构新目标' } },
      ],
      moves: [],
      outstandingRemovals: [],
    },
  });
  const day = '2026-11-22';
  const plan = await api.plan.create({
    weekStart: day,
    detail: '虚构周计划',
    workItemId: milestone.id,
  });
  const event = await api.event.create({
    title: '虚构日程',
    startDate: day,
    startTime: '09:00',
    endTime: '10:00',
  });
  const memo = await api.memo.create({ kind: 'long_term', text: '虚构备忘' });
  const [record] = await db
    .insert(workRecords)
    .values({
      ownerId: userId,
      workDate: day,
      doneText: '虚构日报',
      scopeId: project.id,
      createdBy: userId,
      updatedBy: userId,
    })
    .returning();
  const [risk] = await db
    .insert(riskItems)
    .values({ kind: 'issue', handlerId: userId, title: '虚构问题' })
    .returning();
  const [cap] = await db
    .insert(capabilities)
    .values({
      userId,
      name: '虚构能力',
      scopeText: '虚构',
      experienceText: '虚构',
      independentScope: '虚构',
      limitsText: '虚构',
      status: 'independent',
      lastVerifiedAt: new Date(),
      confirmedAt: new Date(),
      confirmedBy: userId,
    })
    .returning();
  const [asset] = await db
    .insert(assets)
    .values({
      name: '虚构资产',
      category: '方案',
      purpose: '虚构',
      scenarios: '虚构',
      sourceWorkItemId: deliverable.id,
      ownerId: userId,
    })
    .returning();
  expect.assert(record && risk && cap && asset);
  for (const [id, type, title, publicToMembers] of [
    [project.id, 'project', project.name, false],
    [release.id, 'release', release.name, false],
    [milestone.id, 'milestone', milestone.title, false],
    [deliverable.id, 'deliverable', deliverable.title, false],
    [record.id, 'record', `${day} 日报`, false],
    [risk.id, 'risk', risk.title, false],
    [version.id, 'baseline_version', '第 1 版', false],
    [change.id, 'change_request', '虚构范围变更', false],
    [plan.id, 'weekly_plan', `${day} 周计划`, false],
    [event.id, 'calendar_event', '虚构日程', true],
    [memo.id, 'memo', '虚构备忘', true],
    [cap.id, 'capability', cap.name, false],
    [asset.id, 'asset', asset.name, true],
  ] as const) {
    const scopeIds = [
      project.id,
      milestone.id,
      deliverable.id,
      plan.id,
      record.id,
      asset.id,
    ].includes(id)
      ? [project.id]
      : [release.id, version.id, change.id].includes(id)
        ? [release.id]
        : [];
    expect(await canReadSource(db, owner, id)).toEqual({
      type,
      title,
      scopeIds,
    });
    expect(await canReadSource(db, admin, id)).toEqual({
      type,
      title,
      scopeIds,
    });
    expect(await canReadSource(db, other, id)).toEqual(
      publicToMembers ? { type, title, scopeIds } : null,
    );
  }
  expect(await canReadSource(db, admin, userId)).toMatchObject({
    type: 'member_profile',
    scopeIds: [],
  });
  expect(await canReadSource(db, other, userId)).toBeNull();
});

test('the model cannot emit failure states reserved for code', () => {
  for (const kind of [
    'answer',
    'refusal',
    'cannot_determine',
    'failed',
    'quota_exhausted',
    'context_limit',
  ]) {
    expect(
      modelAnswerSchema.safeParse({
        kind,
        segments: [{ text: '虚构正文', citations: ['r1'] }],
        unknowns: [],
      }).success,
    ).toBe(['answer', 'refusal', 'cannot_determine'].includes(kind));
  }
});

test('conversation pages keep stable order for tied timestamps and stay within the asker', async () => {
  const db = testDb();
  const actor = await makeUser(db, { mustChangePassword: false });
  const lastAskedAt = new Date();
  const rows = Array.from({ length: 51 }, (_, i) => ({
    id: randomUUID(),
    title: `虚构${i}`,
    userId: actor.userId,
    lastAskedAt,
  }));
  await db.insert(qaConversations).values(rows);
  const api = callerFor(db, actor);
  const first = await api.qa.conversations({});
  expect.assert(first.nextCursor);
  const last = await api.qa.conversations({ cursor: first.nextCursor });
  expect(last.nextCursor).toBeNull();
  expect([...first.items, ...last.items].map((r) => r.id)).toEqual(
    rows
      .map((r) => r.id)
      .sort()
      .reverse(),
  );
});

test('read-time checks observe a revoked role even with the previous actor', async () => {
  const f = await sourcesFixture();
  const db = testDb();
  const reader = await makeUser(db, {
    mustChangePassword: false,
    roles: ['team_manager'],
  });
  const id = await conversation(reader);
  await answerFixture(reader, id, '虚构角色测试', new Date(), {
    sourceIds: [f.item.id],
    segments: [{ text: '虚构限制资料', citations: [f.item.id] }],
  });
  const api = callerFor(db, reader);
  expect(
    (await api.qa.conversation({ id })).questions[0]?.answer?.segments[0],
  ).toMatchObject({ text: '虚构限制资料' });
  await db.delete(userRoles).where(eq(userRoles.userId, reader.userId));
  expect(
    (await api.qa.conversation({ id })).questions[0]?.answer?.segments[0],
  ).toEqual({ hidden: true });
});

test('progress follows the job run and a stored answer always wins over the job status', async () => {
  const db = testDb(),
    agent = testAgentDb();
  const actor = await makeUser(db, { mustChangePassword: false });
  const api = callerFor(db, actor);
  const { conversationId: id, questionId } = await api.qa.ask({
    text: '虚构状态',
  });
  const [job] = await db
    .select()
    .from(agentJobs)
    .where(eq(agentJobs.initiatorId, actor.userId));
  expect.assert(job);
  const runId = randomUUID();
  await agent.insert(agentRuns).values({
    id: runId,
    feature: 'qa',
    taskName: 'qa_answer',
    params: {},
    promptVersion: '测试',
    status: 'failed',
  });
  await agent
    .update(agentJobs)
    .set({ runId, status: 'running' })
    .where(eq(agentJobs.id, job.id));
  await agent.insert(qaSteps).values(
    [2, 1].map((i) => ({
      runId,
      stepNo: i,
      tool: `工具${i}`,
      resultCount: i,
      inputTokens: 5,
      argIds: [id],
      resultIds: [id],
    })),
  );
  const read = async () => (await api.qa.conversation({ id })).questions[0];
  expect((await read())?.status).toBe('running');
  expect((await read())?.progress).toEqual([
    { tool: '工具1', resultCount: 1 },
    { tool: '工具2', resultCount: 2 },
  ]);
  await agent
    .update(agentJobs)
    .set({ status: 'failed' })
    .where(eq(agentJobs.id, job.id));
  expect((await read())?.status).toBe('failed');
  await agent.insert(qaAnswers).values({
    runId,
    questionId,
    kind: 'failed',
    segments: [],
    sourceIds: [],
    unknowns: [],
    notices: { excludedScopeIds: [], roundLimit: false },
  });
  await db.insert(qaShares).values({ questionId });
  expect(await read()).toMatchObject({
    status: 'done',
    shared: true,
    answer: { kind: 'failed' },
  });
});
