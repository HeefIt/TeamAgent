import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeEach, expect, test, vi } from 'vitest';
import type { Actor } from '../../src/core/authz.js';
import type { Db } from '../../src/core/db.js';
import { auditEvents, notifications } from '../../src/core/schema.js';
import { dayThreads } from '../../src/modules/feedback/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import { makeUser } from '../helpers/factory.js';

let db: Db;
let user: Actor;
let other: Actor;
beforeEach(async () => {
  db = testDb();
  user = await makeUser(db, { mustChangePassword: false });
  other = await makeUser(db, { mustChangePassword: false });
});
async function notification(recipientId = user.userId) {
  const [row] = await db
    .insert(notifications)
    .values({
      recipientId,
      kind: 'reminder',
      title: '<img onerror=alert(1)>虚构通知',
      objectType: 'risk_item',
      objectId: randomUUID(),
      dedupeKey: randomUUID(),
      createdAt: new Date('2026-11-08T01:00:00Z'),
      updatedAt: new Date('2026-11-08T01:00:00Z'),
    })
    .returning();
  if (!row) throw new Error('缺少通知');
  return row;
}

test('a user sees only their own notifications', async () => {
  const own = await notification();
  const foreign = await notification(other.userId);
  const api = callerFor(db, user).notification;
  expect((await api.list({})).items.map((row) => row.id)).toEqual([own.id]);
  expect(await api.unreadCount()).toBe(1);
  await expect(
    api.markRead({ id: foreign.id, expectedVersion: 1 }),
  ).rejects.toMatchObject({
    code: 'FORBIDDEN',
    cause: { code: 'INACCESSIBLE' },
  });
  await expect(
    api.markRead({ id: randomUUID(), expectedVersion: 1 }),
  ).rejects.toMatchObject({
    code: 'FORBIDDEN',
    cause: { code: 'INACCESSIBLE' },
  });
  const admin = await makeUser(db, {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  });
  expect((await callerFor(db, admin).notification.list({})).items).toEqual([]);
  await expect(
    callerFor(db, admin).notification.markRead({
      id: own.id,
      expectedVersion: 1,
    }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('markRead is versioned, audited and idempotent', async () => {
  const row = await notification();
  const api = callerFor(db, user, randomUUID()).notification;
  const now = new Date('2026-11-08T01:00:00Z');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  try {
    const input = { id: row.id, expectedVersion: 1 };
    await Promise.all([api.markRead(input), api.markRead(input)]);
    expect(await api.unreadCount()).toBe(0);
    expect(
      await db.select().from(notifications).where(eq(notifications.id, row.id)),
    ).toMatchObject([{ version: 2, readAt: now }]);
    expect(
      await db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.objectId, row.id)),
    ).toMatchObject([
      {
        actorId: user.userId,
        actingAs: 'self',
        before: { readAt: null },
        after: { version: 2 },
      },
    ]);
    await expect(
      callerFor(db, user).notification.markRead(input),
    ).rejects.toMatchObject({ cause: { code: 'STALE_VERSION' } });
  } finally {
    vi.useRealTimers();
  }
});

test('notification pages are bounded and unread filtering is private', async () => {
  await Promise.all([
    notification(),
    notification(),
    notification(),
    notification(other.userId),
  ]);
  const api = callerFor(db, user).notification;
  const first = await api.list({ limit: 2 });
  expect(first.items).toHaveLength(2);
  const next = await api.list({
    limit: 2,
    cursor: first.nextCursor ?? undefined,
  });
  expect(next.items).toHaveLength(1);
  expect(
    new Set([...first.items, ...next.items].map((row) => row.id)).size,
  ).toBe(3);
  const row = first.items[0];
  if (!row) throw new Error('缺少通知');
  await api.markRead({ id: row.id, expectedVersion: row.version });
  expect((await api.list({ unreadOnly: true })).items).toHaveLength(2);
  await expect(api.list({ limit: 101 })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
});

test('pagination preserves sub-millisecond timestamps without skipping rows', async () => {
  const rows = await Promise.all([
    notification(),
    notification(),
    notification(),
  ]);
  for (const [index, row] of rows.entries()) {
    await db
      .update(notifications)
      .set({
        createdAt: sql`${`2026-11-08T01:00:00.00000${index + 1}Z`}::timestamptz`,
      })
      .where(eq(notifications.id, row.id));
  }
  const api = callerFor(db, user).notification;
  const first = await api.list({ limit: 2 });
  const second = await api.list({
    limit: 2,
    cursor: first.nextCursor ?? undefined,
  });
  expect([...first.items, ...second.items].map((row) => row.id)).toEqual(
    rows.reverse().map((row) => row.id),
  );
});

test('historical feedback targets resolve for both unread and read notifications', async () => {
  const [record] = await db
    .insert(workRecords)
    .values({
      ownerId: user.userId,
      createdBy: user.userId,
      updatedBy: user.userId,
      workDate: '2026-11-02',
      doneText: '虚构历史工作',
    })
    .returning();
  const [thread] = await db
    .insert(dayThreads)
    .values({
      ownerId: user.userId,
      workDate: '2026-11-03',
    })
    .returning();
  if (!record || !thread) throw new Error('缺少反馈对象');
  for (const [objectType, objectId] of [
    ['work_record', record.id],
    ['day_thread', thread.id],
  ]) {
    await db.insert(notifications).values({
      recipientId: user.userId,
      kind: 'feedback.commentDay',
      title: '虚构历史反馈',
      objectType,
      objectId,
      dedupeKey: randomUUID(),
    });
  }
  const api = callerFor(db, user).notification;
  const before = (await api.list({})).items;
  expect(before.find((row) => row.objectId === record.id)).toMatchObject({
    feedbackTarget: {
      ownerId: user.userId,
      date: '2026-11-02',
      recordId: record.id,
    },
  });
  expect(before.find((row) => row.objectId === thread.id)).toMatchObject({
    feedbackTarget: {
      ownerId: user.userId,
      date: '2026-11-03',
      recordId: null,
    },
  });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-16T01:00:00Z'));
  try {
    for (const row of before)
      await api.markRead({ id: row.id, expectedVersion: row.version });
  } finally {
    vi.useRealTimers();
  }
  const after = (await api.list({})).items;
  expect(after.map((row) => row.feedbackTarget)).toEqual(
    before.map((row) => row.feedbackTarget),
  );
  expect((await callerFor(db, user).feedback.unseenForMe({})).items).toEqual(
    [],
  );
});

test('feedback targets do not expose missing or other members objects', async () => {
  const [record] = await db
    .insert(workRecords)
    .values({
      ownerId: other.userId,
      createdBy: other.userId,
      updatedBy: other.userId,
      workDate: '2026-11-02',
      doneText: '虚构不可访问记录',
    })
    .returning();
  const [thread] = await db
    .insert(dayThreads)
    .values({ ownerId: other.userId, workDate: '2026-11-03' })
    .returning();
  if (!record || !thread) throw new Error('缺少反馈对象');
  for (const [objectType, objectId] of [
    ['work_record', record.id],
    ['day_thread', thread.id],
    ['work_record', randomUUID()],
  ]) {
    await db.insert(notifications).values({
      recipientId: user.userId,
      kind: 'feedback.commentDay',
      title: '虚构历史反馈',
      objectType,
      objectId,
      dedupeKey: randomUUID(),
    });
  }
  expect((await callerFor(db, user).notification.list({})).items).toMatchObject(
    [
      { feedbackTarget: null },
      { feedbackTarget: null },
      { feedbackTarget: null },
    ],
  );
});
