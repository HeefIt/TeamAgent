import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { beforeEach, expect, test } from 'vitest';
import { agentJobs } from '../../src/core/agent/schema.js';
import { appSettings, auditEvents } from '../../src/core/schema.js';
import { users } from '../../src/modules/org/schema.js';
import { qaConversations, qaQuestions } from '../../src/modules/qa/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testAgentDb, testDb } from '../helpers/db.js';
import { makeProject, makeUser } from '../helpers/factory.js';

beforeEach(async () => {
  await testDb()
    .update(appSettings)
    .set({ value: 'true' })
    .where(inArray(appSettings.key, ['ai_enabled', 'ai_feature_qa']));
});

test('asking stores the question and queues a qa job whose params hold only the question id', async () => {
  const db = testDb();
  const actor = await makeUser(db, { mustChangePassword: false });
  const project = await makeProject(db, { rootOwnerId: actor.userId });
  const api = callerFor(db, actor, randomUUID());
  const marker = '虚构紫杉核验专用词';
  const title = `${marker.padEnd(39, '月')}🌙`;
  const text = `${title}后续正文`;
  const input = { text: `  ${text}\n`, hintScopeId: project.id };
  const result = await api.qa.ask(input);
  expect(await api.qa.ask(input)).toEqual(result);
  expect(
    await db
      .select()
      .from(qaConversations)
      .where(eq(qaConversations.id, result.conversationId)),
  ).toMatchObject([{ title, userId: actor.userId, channel: 'web' }]);
  const [question] = await db
    .select()
    .from(qaQuestions)
    .where(eq(qaQuestions.id, result.questionId));
  expect(question).toMatchObject({
    text,
    conversationId: result.conversationId,
    hintScopeId: project.id,
  });
  const jobs = await db.select().from(agentJobs);
  expect(jobs.filter((j) => j.initiatorId === actor.userId)).toMatchObject([
    {
      id: question?.jobId,
      feature: 'qa',
      kind: 'qa_answer',
      status: 'queued',
    },
  ]);
  expect(jobs.find((j) => j.id === question?.jobId)?.params).toEqual({
    questionId: result.questionId,
  });
  const audits = await db.select().from(auditEvents);
  expect(
    audits
      .filter((a) => a.actorId === actor.userId)
      .map((a) => a.action)
      .sort(),
  ).toEqual(['agent.enqueue', 'qa.ask']);
  expect(JSON.stringify([audits, jobs])).not.toContain(marker);
});

test('asking is rejected while qa is paused or the asker already has a question running', async () => {
  const db = testDb();
  const actor = await makeUser(db, { mustChangePassword: false });
  const ask = () =>
    callerFor(db, actor, randomUUID()).qa.ask({ text: '虚构并发提问' });
  await db
    .update(appSettings)
    .set({ value: 'false' })
    .where(eq(appSettings.key, 'ai_feature_qa'));
  await expect(ask()).rejects.toMatchObject({
    message: '问答已暂停',
    cause: { code: 'VALIDATION' },
  });
  await db
    .update(appSettings)
    .set({ value: 'true' })
    .where(eq(appSettings.key, 'ai_feature_qa'));
  const results = await Promise.allSettled([ask(), ask()]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter((r) => r.status === 'rejected')).toMatchObject([
    { reason: { cause: { code: 'OPERATION_CONFLICT' } } },
  ]);
  const [job] = await db
    .select()
    .from(agentJobs)
    .where(eq(agentJobs.initiatorId, actor.userId));
  expect.assert(job);
  await testAgentDb()
    .update(agentJobs)
    .set({ status: 'running' })
    .where(eq(agentJobs.id, job.id));
  await expect(ask()).rejects.toMatchObject({
    cause: { code: 'OPERATION_CONFLICT' },
  });
  expect(
    await db
      .select()
      .from(qaQuestions)
      .where(eq(qaQuestions.userId, actor.userId)),
  ).toHaveLength(1);
});

test('an unreadable hint scope is silently dropped', async () => {
  const db = testDb();
  const actor = await makeUser(db, { mustChangePassword: false });
  const owner = await makeUser(db);
  const scope = await makeProject(db, { rootOwnerId: owner.userId });
  const { questionId } = await callerFor(db, actor).qa.ask({
    text: '虚构线索',
    hintScopeId: scope.id,
  });
  expect(
    await db.select().from(qaQuestions).where(eq(qaQuestions.id, questionId)),
  ).toMatchObject([{ hintScopeId: null }]);
});

test('question length is checked after trimming and departed users cannot ask', async () => {
  const db = testDb();
  const actor = await makeUser(db, { mustChangePassword: false });
  const api = callerFor(db, actor);
  for (const text of [' \n ', '字'.repeat(2001)]) {
    await expect(api.qa.ask({ text })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  }
  await api.qa.ask({ text: ` ${'🌙'.repeat(2000)} ` });
  await db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, actor.userId));
  await expect(api.qa.ask({ text: '离职后提问' })).rejects.toMatchObject({
    cause: { code: 'UNAUTHENTICATED' },
  });
});
