import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { aiEnabled } from '../../src/core/agent/flags.js';
import { processAgentQueue } from '../../src/core/agent/queue.js';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import { appSettings } from '../../src/core/schema.js';
import {
  qaAnswers,
  qaConversations,
  qaQuestions,
  qaShares,
  qaSteps,
} from '../../src/db/schema.js';
import { testAgentDb, testDb } from '../helpers/db.js';
import { makeUser } from '../helpers/factory.js';
import { FakeLlm } from '../helpers/fakeLlm.js';

test('qa feature is off by default even when ai_enabled is on', async () => {
  const db = testDb();
  await db
    .update(appSettings)
    .set({ value: 'true' })
    .where(eq(appSettings.key, 'ai_enabled'));
  expect(await aiEnabled(db, 'qa')).toBe(false);
  await db
    .update(appSettings)
    .set({ value: 'true' })
    .where(eq(appSettings.key, 'ai_feature_qa'));
  expect(await aiEnabled(db, 'qa')).toBe(true);
  await db
    .update(appSettings)
    .set({ value: 'false' })
    .where(eq(appSettings.key, 'ai_enabled'));
  expect(await aiEnabled(db, 'qa')).toBe(false);
});

test.each([
  sql`select * from qa_questions`,
  sql`select * from qa_conversations`,
  sql`select * from qa_shares`,
  sql`insert into qa_questions default values`,
  sql`update qa_questions set text='' where false`,
  sql`delete from qa_questions where false`,
  sql`insert into qa_conversations default values`,
  sql`update qa_conversations set title='' where false`,
  sql`delete from qa_conversations where false`,
  sql`insert into qa_shares default values`,
  sql`update qa_shares set note='' where false`,
  sql`delete from qa_shares where false`,
])(
  'teamhub_agent cannot read or write questions, conversations or shares',
  async (query) => {
    await expect(testAgentDb().execute(query)).rejects.toThrow(
      /permission denied/,
    );
  },
);

test.each([
  sql`insert into qa_answers default values`,
  sql`insert into qa_steps default values`,
])('teamhub_app cannot insert answers or steps', async (query) => {
  await expect(testDb().execute(query)).rejects.toThrow(/permission denied/);
});

test.each([
  ['app', sql`update qa_answers set kind='failed' where false`],
  ['app', sql`update qa_steps set result_count=0 where false`],
  ['app', sql`delete from qa_steps where false`],
  ['agent', sql`update qa_answers set kind='failed' where false`],
  ['agent', sql`delete from qa_answers where false`],
  ['agent', sql`update qa_steps set result_count=0 where false`],
  ['agent', sql`delete from qa_steps where false`],
] as const)(
  '%s cannot change stored answers or steps outside its grants (%#)',
  async (role, query) => {
    await expect(
      (role === 'app' ? testDb() : testAgentDb()).execute(query),
    ).rejects.toThrow(/permission denied/);
  },
);

test('deleting a question removes its answer and share and preserves its run, job and steps', async () => {
  const app = testDb();
  const agent = testAgentDb();
  const { userId } = await makeUser(app);
  const conversation = randomUUID();
  const question = randomUUID();
  const run = randomUUID();
  const job = randomUUID();
  await agent.insert(agentRuns).values({
    id: run,
    feature: 'qa',
    taskName: 'qa_answer',
    promptVersion: 'v1',
    params: {},
    status: 'succeeded',
  });
  await app.insert(agentJobs).values({
    id: job,
    feature: 'qa',
    kind: 'qa_answer',
    params: {},
    runId: run,
    status: 'done',
  });
  await app
    .insert(qaConversations)
    .values({ id: conversation, userId, title: '虚构问题' });
  await app.insert(qaQuestions).values({
    id: question,
    conversationId: conversation,
    userId,
    text: '虚构问题',
    jobId: job,
  });
  await app.insert(qaShares).values({ questionId: question });
  await agent.insert(qaAnswers).values({
    questionId: question,
    runId: run,
    kind: 'answer',
    segments: [],
    unknowns: [],
    notices: { excludedScopeIds: [], roundLimit: false },
    sourceIds: [],
  });
  await agent.insert(qaSteps).values({
    runId: run,
    stepNo: 1,
    tool: 'search',
    argIds: [],
    resultIds: [],
    resultCount: 0,
    inputTokens: 5,
  });
  await expect(
    app.execute(sql`delete from qa_conversations where id=${conversation}`),
  ).rejects.toThrow(/foreign key/);
  expect(
    (
      await app.execute(
        sql`select channel from qa_conversations where id=${conversation}`,
      )
    ).rows,
  ).toEqual([{ channel: 'web' }]);
  expect(
    (
      await app.execute(
        sql`select * from qa_answers where question_id=${question}`,
      )
    ).rows,
  ).toHaveLength(1);
  await app.execute(sql`delete from qa_answers where false`);
  await app.execute(sql`delete from qa_questions where id=${question}`);
  expect(
    (
      await app.execute(
        sql`select * from qa_answers where question_id=${question}`,
      )
    ).rows,
  ).toHaveLength(0);
  expect(
    (
      await app.execute(
        sql`select * from qa_shares where question_id=${question}`,
      )
    ).rows,
  ).toHaveLength(0);
  expect(
    (await app.execute(sql`select * from qa_steps where run_id=${run}`)).rows,
  ).toHaveLength(1);
  expect(
    await app.select().from(agentRuns).where(eq(agentRuns.id, run)),
  ).toHaveLength(1);
  expect(
    await app.select().from(agentJobs).where(eq(agentJobs.id, job)),
  ).toHaveLength(1);
});

test('the main agent queue never claims qa jobs', async () => {
  const id = randomUUID();
  const now = new Date();
  await testDb().insert(agentJobs).values({
    id,
    feature: 'qa',
    kind: 'qa_answer',
    params: {},
    createdAt: now,
  });
  expect(
    await processAgentQueue(
      testDb(),
      testAgentDb(),
      new FakeLlm(() => '{}'),
      now,
    ),
  ).toBe(0);
  expect(
    await testDb().select().from(agentJobs).where(eq(agentJobs.id, id)),
  ).toMatchObject([{ status: 'queued', runId: null }]);
});
