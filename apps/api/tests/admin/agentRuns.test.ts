import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { agentRuns } from '../../src/core/agent/schema.js';
import { qaSteps } from '../../src/modules/qa/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testAgentDb, testDb } from '../helpers/db.js';
import { makeUser } from '../helpers/factory.js';

const qaRun = {
  feature: 'qa',
  taskName: 'qa_answer',
  params: {},
  promptVersion: 'test',
  status: 'succeeded',
} as const;

async function adminCaller() {
  const db = testDb();
  return callerFor(
    db,
    await makeUser(db, {
      roles: ['admin'],
      mustChangePassword: false,
      totpSecret: 'TESTONLY',
    }),
  ).admin;
}

test('qa usage per person for today and the work week, sorted by name', async () => {
  const admin = await adminCaller();
  const bai = await makeUser(testDb(), { displayName: '白云' });
  const zhou = await makeUser(testDb(), { displayName: '周山' });
  // 上海周日零点、周四零点、周四最后一毫秒，三问中包括额度用完的一问。
  const sunday = {
    ...qaRun,
    initiatorId: zhou.userId,
    startedAt: new Date('2026-11-21T16:00:00Z'),
    finishedAt: new Date('2026-11-21T16:01:00Z'),
    inputTokens: 500_000,
    outputTokens: 50_000,
  };
  const thursday = {
    ...sunday,
    startedAt: new Date('2026-11-25T16:00:00Z'),
    finishedAt: new Date('2026-11-25T16:01:00Z'),
    inputTokens: 400_000,
    outputTokens: 82_500,
  };
  const skipped = {
    ...qaRun,
    initiatorId: bai.userId,
    startedAt: new Date('2026-11-26T15:59:59.999Z'),
    finishedAt: new Date('2026-11-26T16:00:00Z'),
    status: 'skipped' as const,
    reason: 'quota_exhausted',
  };
  await testAgentDb()
    .insert(agentRuns)
    .values([
      sunday,
      thursday,
      { ...thursday, finishedAt: null },
      skipped,
      { ...sunday, startedAt: new Date('2026-11-21T15:59:59.999Z') },
      {
        ...sunday,
        startedAt: new Date('2026-11-26T16:00:00Z'),
        finishedAt: new Date('2026-11-26T16:01:00Z'),
      },
      { ...thursday, feature: 'daily_summary', taskName: 'ai_daily_summary' },
    ]);
  const date = '2026-11-26';
  const today = [
    {
      userId: bai.userId,
      displayName: '白云',
      questions: 1,
      inputTokens: 0,
      outputTokens: 0,
      usd: null,
    },
    {
      userId: zhou.userId,
      displayName: '周山',
      questions: 1,
      inputTokens: 400_000,
      outputTokens: 82_500,
      usd: null,
    },
  ];
  const week = [
    today[0],
    { ...today[1], questions: 2, inputTokens: 900_000, outputTokens: 132_500 },
  ];
  expect(await admin.agentRuns.qaUsage({ date })).toEqual({ today, week });
  await admin.aiSettings.set({
    key: 'ai_price_input_per_m',
    value: '2',
    version: 1,
  });
  expect(await admin.agentRuns.qaUsage({ date })).toEqual({ today, week });
  await admin.aiSettings.set({
    key: 'ai_price_output_per_m',
    value: '3',
    version: 1,
  });
  expect(await admin.agentRuns.qaUsage({ date })).toEqual({
    today: [
      { ...today[0], usd: 0 },
      { ...today[1], usd: 1.05 },
    ],
    week: [
      { ...week[0], usd: 0 },
      { ...week[1], usd: 2.2 },
    ],
  });
  const friday = await admin.agentRuns.qaUsage({ date: '2026-11-27' });
  expect(friday.today).toEqual([
    { ...today[1], inputTokens: 500_000, outputTokens: 50_000, usd: 1.15 },
  ]);
  expect(friday.week).toEqual([
    { ...week[0], usd: 0 },
    { ...week[1], usd: 2.2 },
  ]);
});

test('qa usage is admin only', async () => {
  const db = testDb();
  const manager = await makeUser(db, {
    roles: ['team_manager'],
    mustChangePassword: false,
  });
  await expect(
    callerFor(db, manager).admin.agentRuns.qaUsage({ date: '2026-11-26' }),
  ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
});

test('qa run rows expose tool call counts but no source ids', async () => {
  const admin = await adminCaller();
  const agent = testAgentDb();
  const runId = randomUUID();
  const noStepsId = randomUUID();
  const otherId = randomUUID();
  const asker = await makeUser(testDb(), { displayName: '虚构发起人' });
  const sourceIds = [randomUUID()];
  const droppedCitations = [randomUUID()];
  await agent.insert(agentRuns).values([
    {
      ...qaRun,
      id: runId,
      initiatorId: asker.userId,
      sourceIds,
      droppedCitations,
    },
    { ...qaRun, id: noStepsId },
    {
      ...qaRun,
      id: otherId,
      feature: 'daily_summary',
      taskName: 'ai_daily_summary',
      sourceIds,
      droppedCitations,
    },
  ]);
  const steps = [1, 2].map((stepNo) => ({
    id: randomUUID(),
    runId,
    stepNo,
    tool: 'search',
    argIds: [randomUUID()],
    resultIds: [randomUUID()],
    resultCount: 1,
    inputTokens: 10,
  }));
  await agent.insert(qaSteps).values(steps);
  const { items } = await admin.agentRuns.list();
  const qa = items.find((row) => row.id === runId);
  expect(qa).toMatchObject({ toolCalls: 2, initiatorName: '虚构发起人' });
  expect(qa).not.toHaveProperty('sourceIds');
  expect(qa).not.toHaveProperty('droppedCitations');
  expect(items.find((row) => row.id === noStepsId)).toMatchObject({
    toolCalls: 0,
  });
  for (const step of steps) {
    for (const id of [step.id, ...step.argIds, ...step.resultIds]) {
      expect(JSON.stringify(qa)).not.toContain(id);
    }
  }
  const other = items.find((row) => row.id === otherId);
  expect(other).toMatchObject({ sourceIds, droppedCitations });
  expect(other).not.toHaveProperty('initiatorName');
  expect(other).not.toHaveProperty('toolCalls');
});
