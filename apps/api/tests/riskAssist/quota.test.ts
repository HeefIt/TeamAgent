import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { agentRuns } from '../../src/core/agent/schema.js';
import { appSettings } from '../../src/core/schema.js';
import {
  analysesUsedToday,
  analysisDailyLimit,
  riskQuotaReached,
  riskTokensUsedToday,
} from '../../src/modules/riskAssist/quota.js';
import { testAgentDb, testDb } from '../helpers/db.js';
import { makeUser } from '../helpers/factory.js';

const midnight = new Date('2026-12-03T00:00:00+08:00');
const yesterday = new Date('2026-12-02T23:59:00+08:00');
const tomorrow = new Date('2026-12-04T00:00:00+08:00');

async function run(overrides: Partial<typeof agentRuns.$inferInsert> = {}) {
  await testAgentDb()
    .insert(agentRuns)
    .values({
      feature: 'risk_assist',
      taskName: 'ai_risk_analysis',
      status: 'succeeded',
      startedAt: midnight,
      finishedAt: midnight,
      params: {},
      promptVersion: 'risk-analysis-v1',
      inputTokens: 7,
      outputTokens: 3,
      ...overrides,
    });
}

test('riskTokensUsedToday counts only finished risk_assist runs of the Shanghai day', async () => {
  const db = testDb();
  await run();
  await run({
    taskName: 'ai_risk_scan',
    status: 'failed',
    inputTokens: null,
    outputTokens: 2,
  });
  await run({ startedAt: yesterday });
  await run({ startedAt: tomorrow, finishedAt: tomorrow });
  await run({ feature: 'qa', taskName: 'qa_answer' });
  await run({ status: 'failed', finishedAt: null });
  expect(await riskTokensUsedToday(db, midnight)).toBe(12);
  for (const [quota, reached] of [
    ['13', false],
    ['12', true],
    ['11', true],
  ] as const) {
    await db
      .update(appSettings)
      .set({ value: quota })
      .where(eq(appSettings.key, 'risk_assist_daily_token_quota'));
    expect(await riskQuotaReached(db, midnight)).toBe(reached);
  }
});

test("analysesUsedToday counts the initiator's succeeded and partial analyses only", async () => {
  const db = testDb();
  const { userId: initiatorId } = await makeUser(db);
  const other = await makeUser(db);
  for (const status of ['succeeded', 'partial', 'failed', 'skipped'] as const) {
    await run({ status, initiatorId });
  }
  await run({ initiatorId, startedAt: yesterday });
  await run({ initiatorId, startedAt: tomorrow, finishedAt: tomorrow });
  await run({ initiatorId: other.userId });
  await run({ initiatorId, taskName: 'ai_risk_scan' });
  expect(await analysesUsedToday(db, initiatorId, midnight)).toBe(2);
  expect(await analysesUsedToday(db, other.userId, midnight)).toBe(1);
  expect(await analysisDailyLimit(db)).toBe(20);
  await db
    .update(appSettings)
    .set({ value: '2' })
    .where(eq(appSettings.key, 'risk_analysis_daily_limit'));
  expect(await analysisDailyLimit(db)).toBe(2);
});
