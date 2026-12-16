import { eq, inArray } from 'drizzle-orm';
import { afterEach, expect, test, vi } from 'vitest';
import { runAgentTask } from '../../src/core/agent/run.js';
import { appSettings, auditEvents } from '../../src/core/schema.js';
import { dailySummaryDef } from '../../src/modules/aiSummary/daily.js';
import {
  acceptanceRecords,
  revisions,
} from '../../src/modules/deliverables/schema.js';
import { scopes } from '../../src/modules/scopes/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { testAgentDb, testDb } from '../helpers/db.js';
import { makeWorkItem } from '../helpers/factory.js';
import { FakeLlm } from '../helpers/fakeLlm.js';
import { fixture } from '../records/fixture.js';

const date = '2026-11-01';
async function setup() {
  const f = await fixture(testDb());
  const w = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
    type: 'deliverable',
    title: '虚构交付样件',
  });
  async function submit(label: string, time: string) {
    const [r] = await testDb()
      .insert(revisions)
      .values({
        label,
        deliverableId: w.id,
        kind: 'physical',
        verifyState: 'unverified',
        submittedBy: f.owner.userId,
        submittedAt: new Date(time),
      })
      .returning();
    if (!r) throw new Error('缺少修订');
    return r;
  }
  async function conclude(
    revisionId: string,
    time: string,
    correctsRecordId?: string,
  ) {
    const [a] = await testDb()
      .insert(acceptanceRecords)
      .values({
        revisionId,
        actorId: f.root.userId,
        actingAs: 'root_owner',
        conditionResults: [],
        conclusion: correctsRecordId ? 'need_more' : 'pass',
        findings: correctsRecordId ? '虚构更正依据' : null,
        correctsRecordId,
        createdAt: new Date(time),
      })
      .returning();
    if (!a) throw new Error('缺少验收记录');
    return a;
  }
  async function changes() {
    const old = await submit('旧版', '2026-10-31T15:59:59Z');
    const pass = await conclude(old.id, '2026-10-31T16:00:00Z');
    const correction = await conclude(old.id, '2026-11-01T04:00:00Z', pass.id);
    const pending = await submit('虚构待验收修订', '2026-11-01T15:59:59Z');
    await conclude(pending.id, '2026-11-01T16:00:00Z');
    await submit('次日修订', '2026-11-01T16:00:01Z');
    return { old, pass, correction, pending };
  }
  const summary = () =>
    f.api(f.root).summary.forScope({ scopeId: f.scope.id, date });
  return { ...f, w, changes, summary };
}

test('the daily summary lists submissions and conclusions of the day and pending acceptances', async () => {
  const f = await setup();
  const { old, pass, correction, pending } = await f.changes();
  const report = await f.summary();
  const item = { deliverableId: f.w.id, title: f.w.title };
  expect(report.deliveries).toEqual({
    submitted: [
      {
        ...item,
        revisionId: pending.id,
        label: pending.label,
        submittedAt: pending.submittedAt,
      },
    ],
    concluded: [
      {
        ...item,
        recordId: pass.id,
        label: old.label,
        conclusion: 'pass',
        createdAt: pass.createdAt,
        isCorrection: false,
      },
      {
        ...item,
        recordId: correction.id,
        label: old.label,
        conclusion: 'need_more',
        createdAt: correction.createdAt,
        isCorrection: true,
      },
    ],
  });
  expect(report.pending.acceptances).toEqual([
    { ...item, revisionLabel: pending.label, submittedAt: pending.submittedAt },
  ]);
});

test.each(['交付物取消', '版本取消', '版本结项'])(
  '%s 从上海业务日当天移出待验收，保留前一日待办和办理历史',
  async (change) => {
    const f = await setup();
    await f.changes();
    const item = change === '交付物取消';
    const status = change === '版本结项' ? 'closed' : 'cancelled';
    const db = testDb();
    if (item)
      await db
        .update(workItems)
        .set({ status: 'cancelled', cancelReason: '虚构取消原因' })
        .where(eq(workItems.id, f.w.id));
    else
      await db.update(scopes).set({ status }).where(eq(scopes.id, f.scope.id));
    await db.insert(auditEvents).values({
      objectType: item ? 'work_item' : 'scope',
      objectId: item ? f.w.id : f.scope.id,
      actorType: 'user',
      actorId: f.root.userId,
      action: item
        ? 'workItem.cancel'
        : status === 'closed'
          ? 'scope.close'
          : 'scope.cancel',
      before: {
        status: item ? 'todo' : status === 'closed' ? 'published' : 'active',
      },
      after: { status },
      createdAt: new Date('2026-11-01T16:00:00Z'),
    });
    const before = await f.summary();
    expect(before.pending.acceptances).toMatchObject([
      { deliverableId: f.w.id },
    ]);
    expect(before.deliveries.submitted).toHaveLength(1);
    expect(before.deliveries.concluded).toHaveLength(2);
    const after = await f
      .api(f.root)
      .summary.forScope({ scopeId: f.scope.id, date: '2026-11-02' });
    expect(after.pending.acceptances).toEqual([]);
    expect(after.deliveries.submitted).toHaveLength(1);
    expect(after.deliveries.concluded).toHaveLength(1);
  },
);

test('summary entries follow the existing visibility: an unrelated project root owner sees none', async () => {
  const f = await setup();
  await f.changes();
  for (const [actor, scopeId] of [
    [f.unrelatedRoot, f.unrelated.id],
    [f.refRoot, f.refProject.id],
  ] as const) {
    const summary = await f.api(actor).summary.forScope({ scopeId, date });
    expect(summary.deliveries).toEqual({ submitted: [], concluded: [] });
    expect(summary.pending.acceptances).toEqual([]);
  }
});

afterEach(() => vi.unstubAllEnvs());
test('the AI summary input is unchanged by the new summary fields', async () => {
  const f = await setup();
  await f.create();
  await testDb()
    .update(appSettings)
    .set({ value: 'true' })
    .where(
      inArray(appSettings.key, ['ai_enabled', 'ai_feature_daily_summary']),
    );
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
  vi.stubEnv('AI_REAL_DATA_ALLOWED', 'false');
  const audience = { type: 'scope' as const, id: f.scope.id };
  async function messages() {
    const llm = new FakeLlm(() =>
      JSON.stringify({
        highlights: [],
        progress: [],
        blocked: [],
        stillOpen: [],
        decisionsNeeded: [],
      }),
    );
    const result = await runAgentTask(
      testDb(),
      testAgentDb(),
      llm,
      dailySummaryDef(audience, date),
      { initiatorId: null, params: { kind: 'daily', audience, date } },
    );
    expect(result.status).toBe('succeeded');
    expect(llm.calls).toHaveLength(1);
    return llm.calls[0];
  }
  const before = await messages();
  await f.changes();
  expect((await f.summary()).deliveries?.concluded).toHaveLength(2);
  const after = await messages();
  expect(after).toEqual(before);
  expect(JSON.stringify(after)).not.toMatch(
    /虚构待验收修订|虚构更正依据|need_more|isCorrection|revisionLabel/,
  );
});
