import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { agentJobs } from '../../src/core/agent/schema.js';
import type { Actor } from '../../src/core/authz.js';
import type { Db } from '../../src/core/db.js';
import {
  appSettings,
  auditEvents,
  calendarExceptions,
  commandReceipts,
  notifications,
  reminderStates,
  jobRuns as runs,
} from '../../src/core/schema.js';
import { sessions } from '../../src/modules/auth/schema.js';
import * as jobFunctions from '../../src/modules/jobs/definitions.js';
import { jobDefinitions } from '../../src/modules/jobs/definitions.js';
import {
  type ReminderSource,
  registerReminderSource,
  sendReminders,
} from '../../src/modules/jobs/reminders.js';
import { rerun, runDueJobs } from '../../src/modules/jobs/runner.js';
import { groups, users } from '../../src/modules/org/schema.js';
import { riskItems } from '../../src/modules/risks/schema.js';
import { callerFor } from '../helpers/caller.js';
import { ownerDb, testDb } from '../helpers/db.js';
import { makeProject, makeUser } from '../helpers/factory.js';

let db: Db;
let handler: Actor;
const shanghai = (value: string) =>
  new Date(`${value.replace(' ', 'T')}:00+08:00`);
const sunday = shanghai('2026-11-08 09:00');

beforeEach(async () => {
  db = testDb();
  await ownerDb().execute(
    sql`truncate users, job_runs, command_receipts, calendar_exceptions cascade`,
  );
  for (const [key, value] of [
    ['reminder_interval_hours', '24'],
    ['summary_time', '08:30'],
    ['work_hours_start', '09:00'],
    ['work_hours_end', '18:00'],
  ]) {
    await db
      .update(appSettings)
      .set({ value })
      .where(eq(appSettings.key, key ?? ''));
  }
  handler = await makeUser(db, { mustChangePassword: false });
});
afterEach(() => vi.restoreAllMocks());

function jobRuns(job: string) {
  return db.select().from(runs).where(eq(runs.job, job));
}
async function risk(overrides: Partial<typeof riskItems.$inferInsert> = {}) {
  const [row] = await db
    .insert(riskItems)
    .values({
      kind: 'risk',
      title: '虚构待办',
      handlerId: handler.userId,
      createdAt: shanghai('2026-11-05 09:00'),
      ...overrides,
    })
    .returning();
  if (!row) throw new Error('缺少虚构事项');
  return row;
}
function reminders() {
  return db
    .select()
    .from(notifications)
    .where(eq(notifications.kind, 'reminder'));
}
function definition(name: string) {
  const job = jobDefinitions.find((candidate) => candidate.name === name);
  if (!job) throw new Error('缺少任务定义');
  return job;
}

test('a job runs once per run key even if called twice', async () => {
  const run = vi.spyOn(definition('summary_ready'), 'run');
  await Promise.all([runDueJobs(db, sunday), runDueJobs(db, sunday)]);
  await runDueJobs(db, sunday);
  expect(await jobRuns('summary_ready')).toHaveLength(1);
  expect(run).toHaveBeenCalledTimes(1);
  expect((await jobRuns('summary_ready'))[0]).toMatchObject({
    status: 'succeeded',
  });
  const audits = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectType, 'job_run'));
  expect(audits.length).toBeGreaterThan(0);
  expect(
    audits.every(
      (row) =>
        row.actorType === 'system' &&
        row.actorId === null &&
        row.actingAs === null,
    ),
  ).toBe(true);
});

test('两位管理员同时为收件人时，撤销后一人的管理员角色与催办均能提交', async () => {
  const options = {
    roles: ['admin' as const],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  };
  const a = await makeUser(db, {
    ...options,
    id: '00000000-0000-4000-8000-000000000001',
  });
  const b = await makeUser(db, {
    ...options,
    id: '00000000-0000-4000-8000-000000000002',
  });
  const [group] = await db
    .insert(groups)
    .values({ name: '虚构测试组' })
    .returning();
  if (!group) throw new Error('缺少测试组');
  await risk({ handlerId: a.userId });
  await risk({ handlerId: b.userId });
  const gate = await ownerDb().$client.connect();
  const tasks: Promise<PromiseSettledResult<unknown>[]>[] = [];
  let settled: PromiseSettledResult<unknown>[];
  const waiter = async (pid: number) =>
    (
      await db.$client.query<{ pid: number }>(
        'select pid from pg_stat_activity where datname=current_database() and $1::int=any(pg_blocking_pids(pid))',
        [pid],
      )
    ).rows[0]?.pid;
  try {
    await gate.query('begin');
    // 撤权锁住 B 后停在分组检查，A 此时可用。催办抵达 B 或已完成后才允许撤权去锁 A。
    await gate.query('lock table groups in access exclusive mode');
    const {
      rows: [{ pid }],
    } = await gate.query('select pg_backend_pid() as pid');
    tasks.push(
      Promise.allSettled([
        callerFor(db, a).org.updateRoles({
          userId: b.userId,
          version: 1,
          roles: [],
          groupId: group.id,
        }),
      ]),
    );
    const revoker = await vi.waitUntil(() => waiter(pid), { timeout: 5000 });
    let finished = false;
    tasks.push(
      Promise.allSettled([sendReminders(db, sunday)]).then((result) => {
        finished = true;
        return result;
      }),
    );
    await vi.waitUntil(async () => finished || (await waiter(revoker)), {
      timeout: 5000,
    });
  } finally {
    await gate.query('rollback');
    gate.release();
    settled = (await Promise.all(tasks)).flat();
  }
  for (const result of settled)
    if (result.status === 'rejected') throw result.reason;
  expect((await reminders()).map((n) => n.recipientId).sort()).toEqual([
    a.userId,
    b.userId,
  ]);
  expect(
    await db
      .execute(
        sql`select 1 from user_roles where user_id=${b.userId} and role='admin'`,
      )
      .then((r) => r.rowCount),
  ).toBe(0);
});

test('a late tick runs record_auto_link before both due daily summaries', async () => {
  const link = vi.spyOn(definition('record_auto_link'), 'run');
  const ready = vi.spyOn(definition('summary_ready'), 'run');
  const daily = vi.spyOn(definition('ai_daily_summary'), 'run');
  await runDueJobs(db, shanghai('2026-11-08 08:30'));
  expect(link).toHaveBeenCalledBefore(ready);
  expect(link).toHaveBeenCalledBefore(daily);
  expect(ready).toHaveBeenCalledOnce();
  expect(daily).toHaveBeenCalledOnce();
});

test('summary_ready fires on the next workday at 08:30, not on rest days', async () => {
  await runDueJobs(db, shanghai('2026-11-06 08:30'));
  expect(await jobRuns('summary_ready')).toHaveLength(0);
  await runDueJobs(db, shanghai('2026-11-08 08:29'));
  expect(await jobRuns('summary_ready')).toHaveLength(0);
  await runDueJobs(db, shanghai('2026-11-08 08:30'));
  expect(await jobRuns('summary_ready')).toHaveLength(1);
});

test('summary_ready notifies root owners, group leads and team managers', async () => {
  const root = await makeUser(db);
  const leader = await makeUser(db);
  const manager = await makeUser(db, { roles: ['team_manager'] });
  const departed = await makeUser(db, {
    status: 'departed',
    roles: ['team_manager'],
  });
  await makeProject(db, { rootOwnerId: root.userId });
  await makeProject(db, { rootOwnerId: root.userId });
  const [group] = await db
    .insert(groups)
    .values({ name: '虚构小组', leaderId: leader.userId })
    .returning();
  if (!group) throw new Error('缺少小组');
  await db
    .update(users)
    .set({ groupId: group.id })
    .where(eq(users.id, handler.userId));
  await runDueJobs(db, shanghai('2026-11-08 08:30'));
  await runDueJobs(db, shanghai('2026-11-08 08:30'));
  const rows = await db
    .select()
    .from(notifications)
    .where(eq(notifications.kind, 'summary_ready'));
  expect(new Set(rows.map((row) => row.recipientId))).toEqual(
    new Set([root.userId, leader.userId, manager.userId]),
  );
  expect(rows.some((row) => row.recipientId === departed.userId)).toBe(false);
  expect(rows.every((row) => row.title.includes('2026-11-05'))).toBe(true);
  expect(rows.filter((row) => row.recipientId === root.userId)).toHaveLength(1);
});

test('reminders go only to handlers of open items past the interval', async () => {
  const other = await makeUser(db);
  const old = await risk();
  const issue = await risk({ kind: 'issue', status: 'in_progress' });
  const blocker = await risk({ kind: 'blocker', handlerId: other.userId });
  await risk({ status: 'closed', closeResult: '虚构已解决' });
  await risk({ createdAt: shanghai('2026-11-08 08:00') });
  await runDueJobs(db, sunday);
  const rows = await reminders();
  expect(rows.map((row) => row.objectId).sort()).toEqual(
    [old.id, issue.id, blocker.id].sort(),
  );
  expect(rows.find((row) => row.objectId === blocker.id)?.recipientId).toBe(
    other.userId,
  );
  expect(rows.filter((row) => row.recipientId === handler.userId)).toHaveLength(
    2,
  );
});

test('reminders repeat at the interval and stop when the item closes', async () => {
  const item = await risk();
  await runDueJobs(db, sunday);
  await runDueJobs(db, shanghai('2026-11-08 10:00'));
  await runDueJobs(db, shanghai('2026-11-09 09:00'));
  expect(await reminders()).toHaveLength(2);
  await db
    .update(riskItems)
    .set({ status: 'closed', closeResult: '虚构关闭' })
    .where(eq(riskItems.id, item.id));
  await runDueJobs(db, shanghai('2026-11-10 09:00'));
  expect(await reminders()).toHaveLength(2);
  expect(await db.select().from(reminderStates)).toHaveLength(1);
});

test('reminders are not sent outside work hours', async () => {
  await risk();
  for (const time of [
    '2026-11-06 10:00',
    '2026-11-08 08:59',
    '2026-11-08 18:00',
    '2026-11-08 20:00',
  ]) {
    await runDueJobs(db, shanghai(time));
  }
  expect(await reminders()).toHaveLength(0);
  expect(await jobRuns('reminders')).toHaveLength(0);
});

test('reminders skip deferred items', async () => {
  await risk({
    status: 'deferred',
    deferredFrom: 'open',
    deferredUntil: '2026-12-01',
  });
  await runDueJobs(db, sunday);
  expect(await reminders()).toHaveLength(0);
});

test('defer_expiry runs once per workday at work start, and not on rest days', async () => {
  const item = await risk({
    status: 'deferred',
    deferredFrom: 'in_progress',
    deferredUntil: '2026-11-06',
  });
  await runDueJobs(db, shanghai('2026-11-06 09:00'));
  await runDueJobs(db, shanghai('2026-11-08 08:59'));
  expect(await jobRuns('defer_expiry')).toHaveLength(0);
  await runDueJobs(db, sunday);
  await runDueJobs(db, shanghai('2026-11-08 10:00'));
  expect(await jobRuns('defer_expiry')).toMatchObject([
    { runKey: '2026-11-08', status: 'succeeded' },
  ]);
  expect(
    await db.select().from(riskItems).where(eq(riskItems.id, item.id)),
  ).toMatchObject([{ status: 'in_progress', deferredUntil: null }]);
  expect(
    await db
      .select()
      .from(notifications)
      .where(eq(notifications.kind, 'risk.resumed')),
  ).toHaveLength(1);
  expect(await reminders()).toHaveLength(0);
  await runDueJobs(db, shanghai('2026-11-09 09:00'));
  expect(await reminders()).toHaveLength(1);
});

test('calendar exceptions and configured times are respected', async () => {
  await db.insert(calendarExceptions).values([
    { date: '2026-11-06', isWorkday: true },
    { date: '2026-11-08', isWorkday: false },
  ]);
  await db
    .update(appSettings)
    .set({ value: '10:15' })
    .where(eq(appSettings.key, 'work_hours_start'));
  await runDueJobs(db, shanghai('2026-11-06 10:14'));
  expect(await jobRuns('defer_expiry')).toHaveLength(0);
  await runDueJobs(db, shanghai('2026-11-06 10:15'));
  expect(await jobRuns('defer_expiry')).toHaveLength(1);
  await runDueJobs(db, sunday);
  expect(await jobRuns('summary_ready')).toHaveLength(1);
});

test('a failing job is recorded and does not stop the others', async () => {
  vi.spyOn(definition('summary_ready'), 'run').mockRejectedValue(
    new Error('虚构失败，不能泄露连接串'),
  );
  await runDueJobs(db, sunday);
  await runDueJobs(db, sunday);
  expect(await jobRuns('summary_ready')).toMatchObject([
    { status: 'failed', error: expect.any(String) },
  ]);
  expect(await jobRuns('cleanup')).toMatchObject([{ status: 'succeeded' }]);
  expect(await jobRuns('reminders')).toMatchObject([{ status: 'succeeded' }]);
  expect((await jobRuns('summary_ready'))[0]?.error).not.toContain('连接串');
});

test('a due-key failure is recorded and isolated too', async () => {
  vi.spyOn(definition('summary_ready'), 'dueRunKey').mockRejectedValue(
    new Error('虚构调度失败'),
  );
  await runDueJobs(db, sunday);
  expect(await jobRuns('summary_ready')).toMatchObject([
    { status: 'failed', error: expect.any(String) },
  ]);
  expect(await jobRuns('cleanup')).toMatchObject([{ status: 'succeeded' }]);
});

test('admin can rerun a failed job; others cannot', async () => {
  const admin = await makeUser(db, {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  });
  const run = vi
    .spyOn(definition('summary_ready'), 'run')
    .mockRejectedValue(new Error('虚构失败'));
  await runDueJobs(db, sunday);
  const failed = (await jobRuns('summary_ready'))[0];
  if (!failed) throw new Error('缺少失败记录');
  const input = { id: failed.id, expectedVersion: failed.version };
  await expect(callerFor(db, handler).job.list({})).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await expect(callerFor(db, handler).job.rerun(input)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  // 路由只在边界取时钟，核心调度测试显式注入；此处固定 Date 保证重跑可重复。
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(shanghai('2026-11-09 10:00'));
  try {
    run.mockRestore();
    const successfulRun = vi.spyOn(jobFunctions, 'summaryReady');
    const key = randomUUID();
    const api = callerFor(db, admin, key).job;
    await Promise.all([api.rerun(input), api.rerun(input)]);
    expect(successfulRun).toHaveBeenCalledTimes(1);
    expect(await jobRuns('summary_ready')).toMatchObject([
      { id: failed.id, status: 'succeeded', error: null },
    ]);
    await api.rerun(input);
    expect(successfulRun).toHaveBeenCalledTimes(1);
    await expect(
      callerFor(db, { userId: admin.userId, roles: [] }, key).job.rerun(input),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(callerFor(db, admin).job.rerun(input)).rejects.toMatchObject({
      cause: { code: 'STALE_VERSION' },
    });
    const page = await api.list({ limit: 2 });
    expect(page.items).toHaveLength(2);
    expect(page.nextCursor).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

test('cleanup removes expired sessions and receipts older than 30 days', async () => {
  const cutoff = new Date(sunday.getTime() - 30 * 86400_000);
  const [expired, valid] = await db
    .insert(sessions)
    .values([
      {
        userId: handler.userId,
        tokenHash: randomUUID(),
        expiresAt: new Date(sunday.getTime() - 1),
      },
      {
        userId: handler.userId,
        tokenHash: randomUUID(),
        expiresAt: new Date(sunday.getTime() + 1),
      },
    ])
    .returning();
  await db.insert(commandReceipts).values([
    {
      scope: '虚构回执',
      key: 'old',
      requestHash: 'fictional',
      statusCode: 200,
      response: {},
      createdAt: new Date(cutoff.getTime() - 1),
    },
    {
      scope: '虚构回执',
      key: 'boundary',
      requestHash: 'fictional',
      statusCode: 200,
      response: {},
      createdAt: cutoff,
    },
  ]);
  await runDueJobs(db, sunday);
  expect(await db.select().from(sessions)).toMatchObject([{ id: valid?.id }]);
  expect(
    await db
      .select()
      .from(commandReceipts)
      .where(eq(commandReceipts.scope, '虚构回执')),
  ).toMatchObject([{ key: 'boundary' }]);
  expect(
    await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.action, 'job.cleanup.session'),
          eq(auditEvents.objectId, expired?.id ?? randomUUID()),
        ),
      ),
  ).toMatchObject([{ actorType: 'system', after: null }]);
});

test('registered reminder sources share interval and deduplication rules', async () => {
  const candidate = {
    kind: 'fictional',
    objectId: randomUUID(),
    recipientId: handler.userId,
    title: '虚构扩展事项',
    objectType: 'fictional_item',
  };
  const source = vi
    .fn<ReminderSource>()
    .mockResolvedValue([])
    .mockResolvedValueOnce([candidate, candidate])
    .mockResolvedValueOnce([candidate])
    .mockResolvedValueOnce([candidate]);
  registerReminderSource(source);
  registerReminderSource(source);
  await runDueJobs(db, sunday);
  await runDueJobs(db, shanghai('2026-11-08 10:00'));
  expect(await reminders()).toHaveLength(1);
  await runDueJobs(db, shanghai('2026-11-09 09:00'));
  expect(await reminders()).toHaveLength(2);
  expect(source).toHaveBeenCalledTimes(3);
});

test('a reminder source failure rolls back both notifications and reminder clocks', async () => {
  await risk();
  const source = vi
    .fn<ReminderSource>()
    .mockResolvedValue([])
    .mockRejectedValueOnce(new Error('虚构扩展来源失败'));
  registerReminderSource(source);
  await runDueJobs(db, sunday);
  expect(await jobRuns('reminders')).toMatchObject([{ status: 'failed' }]);
  expect(await reminders()).toHaveLength(0);
  expect(await db.select().from(reminderStates)).toHaveLength(0);
  expect(await jobRuns('cleanup')).toMatchObject([{ status: 'succeeded' }]);
});

test('summary reruns reject Shanghai rest days without writes and preserve the original summary date on workdays', async () => {
  const admin = await makeUser(db, {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  });
  await makeProject(db, { rootOwnerId: handler.userId });
  const run = vi
    .spyOn(definition('summary_ready'), 'run')
    .mockRejectedValueOnce(new Error('虚构失败'));
  await runDueJobs(db, shanghai('2026-11-05 08:30'));
  run.mockRestore();
  const failed = (await jobRuns('summary_ready'))[0];
  if (!failed) throw new Error('缺少失败汇总');
  const beforeAudits = await db.select().from(auditEvents);
  const beforeReceipts = await db.select().from(commandReceipts);
  const key = randomUUID();
  const api = callerFor(db, admin, key).job;
  const input = { id: failed.id, expectedVersion: failed.version };
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    // UTC 仍是周四，上海已经进入周五休息日。
    vi.setSystemTime(shanghai('2026-11-06 00:30'));
    await expect(api.rerun(input)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      cause: {
        code: 'VALIDATION',
        message: '休息日不发送汇总通知，请在工作日重跑',
      },
    });
    expect(await jobRuns('summary_ready')).toEqual([failed]);
    expect(await db.select().from(auditEvents)).toEqual(beforeAudits);
    expect(await db.select().from(commandReceipts)).toEqual(beforeReceipts);
    expect(
      await db
        .select()
        .from(notifications)
        .where(eq(notifications.kind, 'summary_ready')),
    ).toHaveLength(0);
    const retryAt = shanghai('2026-11-08 10:00');
    vi.setSystemTime(retryAt);
    await api.rerun(input);
    expect(await jobRuns('summary_ready')).toMatchObject([
      {
        id: failed.id,
        status: 'succeeded',
        startedAt: retryAt,
        runKey: '2026-11-05',
      },
    ]);
    const sent = await db
      .select()
      .from(notifications)
      .where(eq(notifications.kind, 'summary_ready'));
    expect(sent).toMatchObject([
      { recipientId: handler.userId, title: '2026-11-04 每日汇总已就绪' },
    ]);
    await api.rerun(input);
    expect(
      await db
        .select()
        .from(notifications)
        .where(eq(notifications.kind, 'summary_ready')),
    ).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

test.each(['2026-11-08', 'schedule:2026-11-08'])(
  'next-day reruns preserve the original date for %s and reject expired advice',
  async (runKey) => {
    const admin = await makeUser(db, { roles: ['admin'] });
    const [failed] = await db
      .insert(runs)
      .values({
        job: 'ai_next_day',
        runKey,
        createdAt: sunday,
        status: 'failed',
      })
      .returning();
    if (!failed) throw new Error('缺少失败运行');
    const input = { id: failed.id, expectedVersion: failed.version };
    await expect(
      rerun(db, admin, input, undefined, shanghai('2026-11-09 09:00')),
    ).rejects.toThrow(/已过期/);
    expect(await jobRuns('ai_next_day')).toEqual([failed]);
    expect(await db.select().from(agentJobs)).toHaveLength(0);
    await db
      .update(appSettings)
      .set({ value: 'true' })
      .where(eq(appSettings.key, 'ai_enabled'));
    try {
      await rerun(db, admin, input, undefined, shanghai('2026-11-08 07:30'));
      const jobs = await db.select().from(agentJobs);
      expect(jobs.map((j) => j.params)).toEqual(
        expect.arrayContaining([
          { userId: handler.userId, forDate: '2026-11-08' },
        ]),
      );
      expect(jobs.every((j) => j.params.forDate === '2026-11-08')).toBe(true);
    } finally {
      await db
        .update(appSettings)
        .set({ value: 'false' })
        .where(eq(appSettings.key, 'ai_enabled'));
    }
  },
);

test('summary reruns respect calendar overrides for the actual execution date', async () => {
  const admin = await makeUser(db, {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  });
  const [failed] = await db
    .insert(runs)
    .values({
      job: 'summary_ready',
      runKey: '2026-11-05',
      status: 'failed',
      error: '虚构失败',
      startedAt: shanghai('2026-11-05 08:30'),
      createdAt: shanghai('2026-11-05 08:30'),
    })
    .returning();
  if (!failed) throw new Error('缺少失败汇总');
  await db.insert(calendarExceptions).values([
    { date: '2026-11-08', isWorkday: false },
    { date: '2026-11-13', isWorkday: true },
  ]);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(shanghai('2026-11-08 10:00'));
    const api = callerFor(db, admin).job;
    const input = { id: failed.id, expectedVersion: failed.version };
    await expect(api.rerun(input)).rejects.toMatchObject({
      cause: { code: 'VALIDATION' },
    });
    expect(await jobRuns('summary_ready')).toEqual([failed]);
    vi.setSystemTime(shanghai('2026-11-13 10:00'));
    await api.rerun(input);
    expect(await jobRuns('summary_ready')).toMatchObject([
      { status: 'succeeded' },
    ]);
  } finally {
    vi.useRealTimers();
  }
});

test('job pages sort by actual run time then ID with lossless cursors', async () => {
  const admin = await makeUser(db, {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  });
  const ids = [
    'ffffffff-ffff-4fff-8fff-ffffffffffff',
    '00000000-0000-4000-8000-000000000002',
    '00000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000003',
  ];
  for (const [index, id] of ids.entries()) {
    await db.insert(runs).values({
      id,
      job: 'cleanup',
      runKey: `虚构批次${index}`,
      status: index === 0 ? 'succeeded' : 'failed',
      createdAt: shanghai('2026-11-01 09:00'),
      startedAt: sql`${index === 0 ? '2026-11-07T01:00:00.000000Z' : index === 3 ? '2026-11-08T01:00:00.000002Z' : '2026-11-08T01:00:00.000001Z'}::timestamptz`,
    });
  }
  const api = callerFor(db, admin).job;
  const first = await api.list({ limit: 2 });
  expect(first.items.map((row) => row.id)).toEqual([ids[3], ids[1]]);
  expect(first.nextCursor).toEqual({
    startedAt: '2026-11-08T01:00:00.000001Z',
    id: ids[1],
  });
  const second = await api.list({
    limit: 2,
    cursor: first.nextCursor ?? undefined,
  });
  expect(second.items.map((row) => row.id)).toEqual([ids[2], ids[0]]);
  expect(second.nextCursor).toBeNull();
  const filtered = await api.list({
    limit: 2,
    status: 'failed',
    cursor: first.nextCursor ?? undefined,
  });
  expect(filtered.items.map((row) => row.id)).toEqual([ids[2]]);
});
