import { eq, sql } from 'drizzle-orm';
import { beforeEach, expect, onTestFinished, test } from 'vitest';
import { auditEvents, jobRuns, notifications } from '../../src/core/schema.js';
import { ABOUT_DATA } from '../../src/modules/aboutData/content.js';
import {
  aboutDataNoticeJob,
  sendAboutDataNotice,
} from '../../src/modules/aboutData/notice.js';
import { jobDefinitions } from '../../src/modules/jobs/definitions.js';
import { callerFor } from '../helpers/caller.js';
import { ownerDb, testDb } from '../helpers/db.js';
import { makeUser } from '../helpers/factory.js';

const now = new Date('2026-11-29T00:00:00Z');

beforeEach(async () => {
  await ownerDb().execute(sql`truncate users, job_runs cascade`);
});

test('version 1 is never due and does not send notifications', async () => {
  const db = testDb();
  expect(await aboutDataNoticeJob(1).dueRunKey(db, now)).toBeNull();
  await makeUser(db);
  await sendAboutDataNotice(db, now, 1);
  expect(await db.select().from(notifications)).toHaveLength(0);
});

test('the registered notice job uses the current notice version', async () => {
  const job = jobDefinitions.find(({ name }) => name === 'about_data_notice');
  const { version } = ABOUT_DATA;
  expect(await job?.dueRunKey(testDb(), now)).toBe(
    version >= 2 ? `v${version}` : null,
  );
});

test('a new version is due once under its version key', async () => {
  expect(await aboutDataNoticeJob(2).dueRunKey(testDb(), now)).toBe('v2');
});

test('a new version notifies every active user once and skips departed users', async () => {
  const db = testDb();
  const a = await makeUser(db, { mustChangePassword: false });
  const b = await makeUser(db, { status: 'departed' });
  const c = await makeUser(db);
  await sendAboutDataNotice(db, now, 2);
  await sendAboutDataNotice(db, now, 2);

  const expected = {
    kind: 'about_data_updated',
    title: 'AI 与数据说明已更新（第 2 版）',
    objectType: 'about_data',
    objectId: null,
    dedupeKey: 'about_data:v2',
  };
  for (const recipient of [a, c]) {
    expect(
      await db
        .select()
        .from(notifications)
        .where(eq(notifications.recipientId, recipient.userId)),
    ).toMatchObject([expected]);
  }
  expect(
    await db
      .select()
      .from(notifications)
      .where(eq(notifications.recipientId, b.userId)),
  ).toHaveLength(0);
  expect((await callerFor(db, a).notification.list({})).items).toMatchObject([
    { title: expected.title, kind: expected.kind, objectId: null },
  ]);
});

test.each([
  {
    currentVersion: 2,
    runKey: 'v2',
    alreadySent: false,
    expectedKey: 'about_data:v2',
    warning: null,
  },
  {
    currentVersion: 3,
    runKey: 'v2',
    alreadySent: true,
    expectedKey: 'about_data:v3',
    warning: '说明已有更新的版本，旧版本的通知不再补发',
  },
  {
    currentVersion: 2,
    runKey: 'schedule:2026-11-29',
    alreadySent: false,
    expectedKey: null,
    warning: '无法确定这条记录对应的说明版本，未发送通知',
  },
  {
    currentVersion: 2,
    runKey: 'v3',
    alreadySent: false,
    expectedKey: null,
    warning: '无法确定这条记录对应的说明版本，未发送通知',
  },
])(
  'admin reruns $runKey with notice version $currentVersion',
  async ({ currentVersion, runKey, alreadySent, expectedKey, warning }) => {
    const db = testDb();
    const originalVersion = ABOUT_DATA.version;
    onTestFinished(() => {
      ABOUT_DATA.version = originalVersion;
    });
    ABOUT_DATA.version = currentVersion;
    const admin = await makeUser(db, {
      roles: ['admin'],
      mustChangePassword: false,
      totpSecret: 'TESTONLY',
    });
    const member = await makeUser(db);
    await makeUser(db, { status: 'departed' });
    if (alreadySent) await sendAboutDataNotice(db, now, currentVersion);
    const [failed] = await db
      .insert(jobRuns)
      .values({
        job: 'about_data_notice',
        runKey,
        status: 'failed',
        error: '虚构失败',
      })
      .returning();
    if (!failed) throw new Error('未创建失败任务');

    const notices = () =>
      db.select().from(notifications).orderBy(notifications.recipientId);
    const sends = () =>
      db.$count(auditEvents, eq(auditEvents.action, 'job.about_data_notice'));
    const sendsBefore = await sends();
    const jobs = callerFor(db, admin).job;
    await jobs.rerun({ id: failed.id, expectedVersion: failed.version });
    expect((await jobs.list({})).items).toMatchObject([
      { id: failed.id, runKey, status: 'succeeded', error: warning },
    ]);
    // 即使 v3 已发、重复写入会被去重，仍能发现误执行的新版本发送。
    if (warning !== null) expect(await sends()).toBe(sendsBefore);
    expect(await notices()).toMatchObject(
      expectedKey
        ? [admin.userId, member.userId].sort().map((recipientId) => ({
            recipientId,
            dedupeKey: expectedKey,
          }))
        : [],
    );
  },
);
