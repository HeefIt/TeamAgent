import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import {
  auditEvents,
  calendarExceptions,
  jobRuns,
} from '../../src/core/schema.js';
import { jobDefinitions } from '../../src/modules/jobs/definitions.js';
import { runDueJobs } from '../../src/modules/jobs/runner.js';
import { purgeExpiredQa } from '../../src/modules/qa/retention.js';
import {
  qaAnswers,
  qaConversations,
  qaQuestions,
  qaShares,
  qaSteps,
} from '../../src/modules/qa/schema.js';
import { testAgentDb, testDb } from '../helpers/db.js';
import { makeUser } from '../helpers/factory.js';

async function answered(
  userId: string,
  conversationId: string,
  text: string,
  askedAt: string,
) {
  const db = testDb(),
    agent = testAgentDb();
  const questionId = randomUUID(),
    runId = randomUUID(),
    jobId = randomUUID();
  await agent.insert(agentRuns).values({
    id: runId,
    feature: 'qa',
    taskName: 'qa_answer',
    params: { questionId },
    promptVersion: '测试',
    status: 'succeeded',
  });
  await db.insert(agentJobs).values({
    id: jobId,
    feature: 'qa',
    kind: 'qa_answer',
    params: { questionId },
    runId,
    status: 'done',
  });
  await db.insert(qaQuestions).values({
    id: questionId,
    userId,
    conversationId,
    text,
    askedAt: new Date(askedAt),
    jobId,
  });
  await agent.insert(qaAnswers).values({
    questionId,
    runId,
    kind: 'answer',
    segments: [{ text: '虚构过期回答', citations: [] }],
    unknowns: [],
    sourceIds: [],
    notices: { excludedScopeIds: [], roundLimit: false },
  });
  await db.insert(qaShares).values({ questionId, note: '虚构交出说明' });
  await agent.insert(qaSteps).values({
    runId,
    stepNo: 1,
    tool: 'search',
    argIds: [],
    resultIds: [],
    resultCount: 0,
    inputTokens: 4,
  });
  return { questionId, runId, jobId };
}

test('questions are purged exactly 30 days after asking, with their answers and shares', async () => {
  const db = testDb();
  const { userId } = await makeUser(db);
  const mixed = randomUUID(),
    old = randomUUID();
  await db
    .insert(qaConversations)
    .values([mixed, old].map((id) => ({ id, userId, title: '虚构过期首问' })));
  const boundary = '2026-10-30T07:24:32.678Z';
  await answered(userId, mixed, '虚构过期首问', boundary);
  await answered(userId, old, '虚构过期首问', boundary);
  const keep = await answered(
    userId,
    mixed,
    '虚构保留追问',
    '2026-10-30T08:24:32.678Z',
  );
  const now = new Date('2026-11-29T07:24:32.678Z');
  const counts = { questions: 2, conversations: 1 };
  expect(await purgeExpiredQa(db, now)).toEqual(counts);
  expect(await db.select({ id: qaQuestions.id }).from(qaQuestions)).toEqual([
    { id: keep.questionId },
  ]);
  for (const table of [qaAnswers, qaShares]) {
    expect(await db.select({ id: table.questionId }).from(table)).toEqual([
      { id: keep.questionId },
    ]);
  }
  expect(
    await db
      .select({ id: qaConversations.id, title: qaConversations.title })
      .from(qaConversations),
  ).toEqual([{ id: mixed, title: '虚构保留追问' }]);
  expect(
    await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectType, 'qa_retention')),
  ).toMatchObject([{ actorType: 'system', before: null, after: counts }]);
  expect(await purgeExpiredQa(db, now)).toEqual({
    questions: 0,
    conversations: 0,
  });
});

test('purging keeps agent_runs and qa_steps', async () => {
  const db = testDb();
  const { userId } = await makeUser(db);
  const id = randomUUID();
  await db
    .insert(qaConversations)
    .values({ id, userId, title: '虚构过期会话' });
  const { questionId, runId, jobId } = await answered(
    userId,
    id,
    '虚构过期问题',
    '2026-10-01T00:00:00Z',
  );
  const counts = () =>
    Promise.all([
      db.$count(agentJobs),
      db.$count(agentRuns),
      db.$count(qaSteps),
    ]);
  const before = await counts();
  await purgeExpiredQa(db, new Date('2026-11-01T00:00:00Z'));
  expect(await db.$count(qaQuestions, eq(qaQuestions.id, questionId))).toBe(0);
  expect(await counts()).toEqual(before);
  expect(await db.$count(agentJobs, eq(agentJobs.id, jobId))).toBe(1);
  expect(await db.$count(agentRuns, eq(agentRuns.id, runId))).toBe(1);
  expect(await db.$count(qaSteps, eq(qaSteps.runId, runId))).toBe(1);
});

test('the retention job runs daily including rest days', async () => {
  const db = testDb();
  const job = jobDefinitions.find((j) => j.name === 'qa_retention');
  expect.assert(job);
  await db
    .insert(calendarExceptions)
    .values({ date: '2026-11-29', isWorkday: false })
    .onConflictDoUpdate({
      target: calendarExceptions.date,
      set: { isWorkday: false },
    });
  expect(await job.dueRunKey(db, new Date('2026-11-28T18:59:59Z'))).toBeNull();
  const due = new Date('2026-11-28T19:00:00Z');
  expect(await job.dueRunKey(db, due)).toBe('2026-11-29');
  expect(await job.dueRunKey(db, new Date('2026-11-29T19:00:00Z'))).toBe(
    '2026-11-30',
  );
  const auditCount = () =>
    db.$count(auditEvents, eq(auditEvents.objectType, 'qa_retention'));
  const before = await auditCount();
  await runDueJobs(db, due);
  await runDueJobs(db, due);
  expect(
    await db.select().from(jobRuns).where(eq(jobRuns.job, 'qa_retention')),
  ).toMatchObject([{ runKey: '2026-11-29', status: 'succeeded' }]);
  expect(await auditCount()).toBe(before + 1);
});
