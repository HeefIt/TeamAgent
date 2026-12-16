import { eq, inArray, sql } from 'drizzle-orm';
import { beforeAll, expect, test } from 'vitest';
import { agentJobs } from '../../src/core/agent/schema.js';
import { appSettings, auditEvents, jobRuns } from '../../src/core/schema.js';
import { jobDefinitions } from '../../src/modules/jobs/definitions.js';
import { rerun } from '../../src/modules/jobs/runner.js';
import { aiRiskScan } from '../../src/modules/riskAssist/job.js';
import { agentSuggestions } from '../../src/modules/suggestions/schema.js';
import { testAgentDb, testDb } from '../helpers/db.js';
import { makeProject, makeRelease, makeUser } from '../helpers/factory.js';

async function fixture() {
  const db = testDb();
  const admin = await makeUser(db, { roles: ['admin'] });
  const options = { rootOwnerId: admin.userId, status: 'active' } as const;
  const project = await makeProject(db, options);
  const release = await makeRelease(db, {
    ...options,
    externalAiAllowed: false,
  });
  const inactive = await makeProject(db, { ...options, status: 'closed' });
  await db
    .update(appSettings)
    .set({ value: 'true' })
    .where(inArray(appSettings.key, ['ai_enabled', 'ai_feature_risk_assist']));
  await db
    .update(appSettings)
    .set({ value: '09:15' })
    .where(eq(appSettings.key, 'risk_scan_time'));
  return { db, admin, project, release, inactive };
}
let f: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  f = await fixture();
});

function schedule() {
  const job = jobDefinitions.find((j) => j.name === 'ai_risk_scan');
  if (!job) throw new Error('缺少风险扫描定时任务');
  return job;
}
const at = (date: string, time = '09:15') =>
  new Date(`${date}T${time}:00+08:00`);
const jobs = (date: string) =>
  f.db
    .select()
    .from(agentJobs)
    .where(
      sql`${agentJobs.kind} = 'ai_risk_scan' and ${agentJobs.params}->>'date' = ${date}`,
    );

test('enqueues one ai_risk_scan job per active project and release after risk_scan_time on a workday', async () => {
  const date = '2026-12-06';
  expect(await schedule().dueRunKey(f.db, at(date))).toBe(date);
  await schedule().run(f.db, at(date));
  const queued = await jobs(date);
  expect(queued.map((j) => j.params)).toEqual(
    expect.arrayContaining(
      [f.project, f.release].map((s) => ({ scopeId: s.id, date })),
    ),
  );
  expect(queued).toHaveLength(2);
  for (const row of queued)
    expect(row).toMatchObject({
      feature: 'risk_assist',
      status: 'queued',
      initiatorId: null,
    });
});

test('does nothing when the feature is off, on a rest day, or before risk_scan_time', async () => {
  const date = '2026-12-07';
  const restDay = '2026-12-05';
  await f.db
    .update(appSettings)
    .set({ value: 'false' })
    .where(eq(appSettings.key, 'ai_feature_risk_assist'));
  try {
    await schedule().run(f.db, at(date));
    expect(await jobs(date)).toEqual([]);
  } finally {
    await f.db
      .update(appSettings)
      .set({ value: 'true' })
      .where(eq(appSettings.key, 'ai_feature_risk_assist'));
  }
  for (const instant of [at(restDay), at(date, '09:14')]) {
    expect(await schedule().dueRunKey(f.db, instant)).toBeNull();
    await schedule().run(f.db, instant);
  }
  expect(await jobs(date)).toEqual([]);
  expect(await jobs(restDay)).toEqual([]);
});

async function failedSchedule(date: string) {
  const [failed] = await f.db
    .insert(jobRuns)
    .values({
      job: 'ai_risk_scan',
      runKey: `schedule:${date}`,
      status: 'failed',
      createdAt: at(date),
    })
    .returning();
  if (!failed) throw new Error('缺少失败的定时任务');
  return { id: failed.id, expectedVersion: failed.version };
}

test('running again the same day enqueues no duplicates', async () => {
  const date = '2026-12-08';
  const failed = await failedSchedule(date);
  expect(await jobs(date)).toEqual([]);
  await rerun(f.db, f.admin, failed, undefined, at(date));
  const [retried] = await f.db
    .select()
    .from(jobRuns)
    .where(eq(jobRuns.id, failed.id));
  expect(retried?.status).toBe('succeeded');
  const original = await jobs(date);
  expect(original).toHaveLength(2);
  await Promise.all([
    aiRiskScan(f.db, at(date), date),
    schedule().run(f.db, at(date)),
  ]);
  expect((await jobs(date)).map((j) => j.id).sort()).toEqual(
    original.map((j) => j.id).sort(),
  );
});

test.each([
  ['the original date has passed', '2026-12-13', '2026-12-14', '09:15'],
  ['today is a rest day', '2026-12-12', '2026-12-12', '10:00'],
  ['the scan time has not arrived', '2026-12-15', '2026-12-15', '09:14'],
])(
  'a manual rerun rejects an empty queue when %s',
  async (_, originalDate, today, time) => {
    const failed = await failedSchedule(originalDate);
    const now = at(today, time);
    const error = {
      code: 'VALIDATION',
      message: '风险扫描只补跑当天，较早的日子不再补跑',
    };
    expect(await jobs(originalDate)).toEqual([]);
    await expect(
      rerun(f.db, f.admin, failed, undefined, now),
    ).rejects.toMatchObject(error);
    await expect(aiRiskScan(f.db, now, originalDate)).rejects.toMatchObject(
      error,
    );
    expect(await jobs(originalDate)).toEqual([]);
    expect(await jobs(today)).toEqual([]);
    const [unchanged] = await f.db
      .select()
      .from(jobRuns)
      .where(eq(jobRuns.id, failed.id));
    expect(unchanged).toMatchObject({
      status: 'failed',
      version: failed.expectedVersion,
    });
  },
);

test('expires old pending candidates, long-deferred ones and candidates of inactive scopes, with an audit each', async () => {
  const date = '2026-12-10';
  const cutoff = at('2026-11-26', '00:00');
  const old = new Date(cutoff.getTime() - 1);
  async function seed(
    subjectId: string,
    createdAt: Date,
    status: 'pending' | 'deferred' | 'rejected',
    deferUntil: string | null = null,
    kind: 'risk_candidate' | 'asset_candidate' = 'risk_candidate',
  ) {
    const [row] = await testAgentDb()
      .insert(agentSuggestions)
      .values({
        kind,
        subjectId,
        subjectType: 'scope',
        createdAt,
        evidenceIds: [],
        content: { title: '虚构候选' },
      })
      .returning();
    if (!row) throw new Error('缺少测试候选');
    if (status !== 'pending')
      await f.db
        .update(agentSuggestions)
        .set({ status, deferUntil, version: 2 })
        .where(eq(agentSuggestions.id, row.id));
    return {
      id: row.id,
      status,
      deferUntil,
      version: status === 'pending' ? 1 : 2,
    };
  }
  const expire = [
    await seed(f.project.id, old, 'pending'),
    await seed(f.project.id, at(date), 'deferred', '2026-11-25'),
    await seed(f.inactive.id, at(date), 'pending'),
    await seed(f.inactive.id, at(date), 'deferred', '2026-12-25'),
  ];
  const keep = [
    await seed(f.project.id, cutoff, 'pending'),
    await seed(f.project.id, old, 'deferred', '2026-11-26'),
    await seed(f.inactive.id, old, 'rejected'),
    await seed(f.inactive.id, old, 'pending', null, 'asset_candidate'),
  ];
  await schedule().run(f.db, at(date));
  await schedule().run(f.db, at(date));
  const results = await f.db.select().from(agentSuggestions);
  const audits = await f.db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.action, 'suggestion.stale'));
  expect(audits).toHaveLength(expire.length);
  for (const { id, ...before } of expire) {
    const after = {
      status: 'stale',
      version: before.version + 1,
      deferUntil: null,
    };
    expect(results.find((s) => s.id === id)).toMatchObject(after);
    expect(audits.find((a) => a.objectId === id)).toMatchObject({
      objectType: 'agent_suggestion',
      actorType: 'system',
      before,
      after,
    });
  }
  for (const unchanged of keep)
    expect(results.find((s) => s.id === unchanged.id)).toMatchObject(unchanged);
});
