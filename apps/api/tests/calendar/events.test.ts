import { randomUUID } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Actor } from '../../src/core/authz.js';
import type { Db } from '../../src/core/db.js';
import { auditEvents, notifications } from '../../src/core/schema.js';
import { expandOccurrences } from '../../src/modules/calendar/occurrences.js';
import {
  eventOccurrenceStates,
  eventParticipants,
  events,
} from '../../src/modules/calendar/schema.js';
import { users } from '../../src/modules/org/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import { makeUser } from '../helpers/factory.js';

let db: Db;
let author: Actor;
let member: Actor;
let other: Actor;
let departed: Actor;
let admin: Actor;
const fields = () => ({
  title: '虚构周会',
  startDate: '2026-11-01',
  startTime: '09:00',
  endTime: '10:00',
  location: '虚构会议室',
  meetingUrl: 'https://example.com/meeting',
  description: '虚构会议说明',
  recurrence: 'weekly' as const,
  recurrenceEnd: '2026-11-15',
  participantUserIds: [member.userId],
});
const range = { from: '2026-11-01', to: '2026-11-30' };
const api = (actor = author, key?: string) => callerFor(db, actor, key).event;
const error = (p: Promise<unknown>, code: string) =>
  expect(p).rejects.toMatchObject({ cause: { code } });
beforeEach(async () => {
  db = testDb();
  author = await makeUser(db, { mustChangePassword: false });
  member = await makeUser(db, { mustChangePassword: false });
  other = await makeUser(db, { mustChangePassword: false });
  departed = await makeUser(db, {
    status: 'departed',
    mustChangePassword: false,
  });
  admin = await makeUser(db, {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  });
});
afterEach(() => vi.useRealTimers());

test('weekly events repeat until the end date, inclusive', () => {
  expect(
    expandOccurrences(
      {
        startDate: '2026-11-01',
        recurrence: 'weekly',
        recurrenceEnd: '2026-11-15',
      },
      '2026-11-01',
      '2026-12-31',
    ),
  ).toEqual(['2026-11-01', '2026-11-08', '2026-11-15']);
  expect(
    expandOccurrences(
      { startDate: '2020-01-05', recurrence: 'weekly', recurrenceEnd: null },
      '2026-11-02',
      '2026-11-15',
    ),
  ).toEqual(['2026-11-08', '2026-11-15']);
});

test('a one-off event occurs once', () => {
  const event = {
    startDate: '2026-11-01',
    recurrence: 'none' as const,
    recurrenceEnd: null,
  };
  expect(expandOccurrences(event, '2026-11-01', '2026-12-31')).toEqual([
    '2026-11-01',
  ]);
  expect(expandOccurrences(event, '2026-11-02', '2026-12-31')).toEqual([]);
});

test('participants are notified when added, not when unchanged', async () => {
  const key = randomUUID();
  const input = {
    ...fields(),
    participantUserIds: [member.userId, member.userId],
  };
  const [created, replay] = await Promise.all([
    api(author, key).create(input),
    api(author, key).create(input),
  ]);
  expect(replay).toEqual(created);
  await api().update({
    id: created.id,
    expectedVersion: 1,
    title: '虚构改标题',
  });
  await api().update({
    id: created.id,
    expectedVersion: 2,
    participantUserIds: [member.userId, other.userId],
  });
  await api().update({
    id: created.id,
    expectedVersion: 3,
    participantUserIds: [other.userId, member.userId],
  });
  const notices = await db
    .select()
    .from(notifications)
    .where(eq(notifications.objectId, created.id));
  expect(notices.map((n) => n.recipientId).sort()).toEqual(
    [member.userId, other.userId].sort(),
  );
  expect(
    await db.select().from(events).where(eq(events.id, created.id)),
  ).toHaveLength(1);
  expect(
    await db
      .select()
      .from(eventOccurrenceStates)
      .where(eq(eventOccurrenceStates.eventId, created.id)),
  ).toEqual([]);
  await api().update({
    id: created.id,
    expectedVersion: 4,
    participantUserIds: [other.userId],
  });
  await api().update({
    id: created.id,
    expectedVersion: 5,
    participantUserIds: [member.userId, other.userId],
  });
  expect(
    await db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.objectId, created.id),
          eq(notifications.recipientId, member.userId),
        ),
      ),
  ).toHaveLength(2);
});

test('marking one occurrence done leaves other dates untouched', async () => {
  const event = await api().create({
    ...fields(),
    participantUserIds: [member.userId, other.userId],
  });
  const input = {
    eventId: event.id,
    date: '2026-11-08',
    state: 'done' as const,
    expectedVersion: 0,
  };
  const key = randomUUID();
  const [first, replay] = await Promise.all([
    api(member, key).setOccurrenceState(input),
    api(member, key).setOccurrenceState(input),
  ]);
  expect(replay).toEqual(first);
  const mine = (await api(member).listRange({ ...range, id: event.id }))
    .items[0];
  expect(mine?.occurrences).toEqual([
    { date: '2026-11-01', state: 'pending', version: 0 },
    { date: '2026-11-08', state: 'done', version: 1 },
    { date: '2026-11-15', state: 'pending', version: 0 },
  ]);
  expect(
    (
      await api(other).listRange({ ...range, id: event.id })
    ).items[0]?.occurrences.every((o) => o.state === 'pending'),
  ).toBe(true);
  await api(member).setOccurrenceState({
    ...input,
    expectedVersion: 1,
    state: 'dismissed',
  });
  await error(api(member).setOccurrenceState(input), 'STALE_VERSION');
  await error(api(author).setOccurrenceState(input), 'INACCESSIBLE');
  await error(api(admin).setOccurrenceState(input), 'INACCESSIBLE');
  await error(
    api(member).setOccurrenceState({ ...input, date: '2026-11-09' }),
    'VALIDATION',
  );
  await error(
    api(member).setOccurrenceState({ ...input, date: '2026-11-22' }),
    'VALIDATION',
  );
  const audits = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectId, first.id))
    .orderBy(asc(auditEvents.createdAt));
  expect(audits).toEqual([
    expect.objectContaining({
      actorId: member.userId,
      actingAs: 'member',
      before: null,
      after: expect.objectContaining({ state: 'done' }),
    }),
    expect.objectContaining({
      before: expect.objectContaining({ state: 'done' }),
      after: expect.objectContaining({ state: 'dismissed' }),
    }),
  ]);
});

test('today lists my events for the Shanghai date', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-14T16:30:00Z'));
  const mine = await api().create(fields());
  await api().create({ ...fields(), participantUserIds: [other.userId] });
  await api().create({
    ...fields(),
    startDate: '2026-11-14',
    recurrence: 'none',
    recurrenceEnd: null,
  });
  const today = await api(member).today({});
  expect(today.date).toBe('2026-11-15');
  expect(today.items).toEqual([
    expect.objectContaining({
      id: mine.id,
      occurrences: [{ date: '2026-11-15', state: 'pending', version: 0 }],
    }),
  ]);
  await api(member).setOccurrenceState({
    eventId: mine.id,
    date: today.date,
    expectedVersion: 0,
    state: 'done',
  });
  expect((await api(member).today({})).items[0]?.occurrences[0]?.state).toBe(
    'done',
  );
});

test('a departed user cannot be added as a participant', async () => {
  for (const actor of [author, admin]) {
    await error(
      api(actor).create({ ...fields(), participantUserIds: [departed.userId] }),
      'INVALID_OWNER',
    );
    await error(
      api(actor).create({ ...fields(), participantUserIds: [randomUUID()] }),
      'INVALID_OWNER',
    );
  }
  const event = await api().create(fields());
  await error(
    api().update({
      id: event.id,
      expectedVersion: 1,
      participantUserIds: [member.userId, departed.userId],
    }),
    'INVALID_OWNER',
  );
  await db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, member.userId));
  await api().update({
    id: event.id,
    expectedVersion: 1,
    title: '保留历史参与人',
    participantUserIds: [member.userId],
  });
  expect(
    (await api().listRange({ ...range, id: event.id })).items[0]?.participants,
  ).toEqual([
    expect.objectContaining({ userId: member.userId, displayName: '虚构成员' }),
  ]);
});

test('team visibility, creator editing, cancellation and optimistic concurrency', async () => {
  const event = await api().create(fields());
  expect(
    (await api(other).listRange({ ...range, id: event.id })).items[0]?.title,
  ).toBe('虚构周会');
  await error(
    api(other).update({ id: event.id, expectedVersion: 1, title: '无权改' }),
    'INACCESSIBLE',
  );
  await error(
    api(other).cancel({ id: event.id, expectedVersion: 1 }),
    'INACCESSIBLE',
  );
  await expect(
    api().listRange({ ...range, id: randomUUID() }),
  ).rejects.toMatchObject({
    code: 'FORBIDDEN',
    cause: { code: 'INACCESSIBLE' },
  });
  await expect(api(departed).today({})).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
  const results = await Promise.allSettled([
    api().update({ id: event.id, expectedVersion: 1, title: '虚构并发甲' }),
    api().update({ id: event.id, expectedVersion: 1, title: '虚构并发乙' }),
  ]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.find((r) => r.status === 'rejected')).toMatchObject({
    reason: { cause: { code: 'STALE_VERSION' } },
  });
  await error(
    api().cancel({ id: event.id, expectedVersion: 1 }),
    'STALE_VERSION',
  );
  await api(admin).cancel({ id: event.id, expectedVersion: 2 });
  expect(
    (await api(member).listRange(range)).items.some((e) => e.id === event.id),
  ).toBe(false);
  await error(
    api(member).setOccurrenceState({
      eventId: event.id,
      date: '2026-11-08',
      expectedVersion: 0,
      state: 'done',
    }),
    'INVALID_STATE',
  );
  await error(
    api(admin).update({ id: event.id, expectedVersion: 3, title: '不能复活' }),
    'INVALID_STATE',
  );
  const audits = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectId, event.id));
  expect(audits).toContainEqual(
    expect.objectContaining({
      action: 'event.cancel',
      actorId: admin.userId,
      actingAs: 'admin',
      before: expect.objectContaining({ cancelled: false }),
      after: expect.objectContaining({ cancelled: true }),
    }),
  );
});

test('invalid ranges, times, recurrence and unsafe links are rejected', async () => {
  for (const patch of [
    { startTime: '10:00', endTime: '09:00' },
    { startTime: '10:00', endTime: '10:00' },
    { recurrenceEnd: '2026-10-31' },
    { recurrence: 'none', recurrenceEnd: '2026-11-15' },
    { meetingUrl: 'javascript:alert(1)' },
    { title: ' ' },
  ]) {
    await expect(
      api().create({ ...fields(), ...patch } as Parameters<
        ReturnType<typeof api>['create']
      >[0]),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  }
  await expect(
    api().listRange({ from: '2026-11-15', to: '2026-11-01' }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await expect(
    api().listRange({ from: '2026-01-01', to: '2026-12-31' }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  const event = await api().create(fields());
  // 数据库读取的是 10:00:00；只改开始时间时也必须拒绝零时长。
  await error(
    api().update({ id: event.id, expectedVersion: 1, startTime: '10:00' }),
    'VALIDATION',
  );
  expect(
    (await api().listRange({ ...range, id: event.id })).items[0],
  ).toMatchObject({ version: 1, startTime: '09:00:00' });
});

test('range pagination is bounded and states cannot be changed after removal', async () => {
  const range = { from: '2027-01-03', to: '2027-01-31' };
  const ids = [];
  for (let i = 0; i < 3; i++)
    ids.push(
      (
        await api().create({
          ...fields(),
          startDate: range.from,
          recurrenceEnd: range.to,
        })
      ).id,
    );
  const first = await api().listRange({ ...range, limit: 2 });
  const second = await api().listRange({
    ...range,
    limit: 2,
    cursor: first.nextCursor ?? undefined,
  });
  expect(first.items).toHaveLength(2);
  expect(second.items).toHaveLength(1);
  expect([...first.items, ...second.items].map((e) => e.id).sort()).toEqual(
    ids.sort(),
  );
  expect(second.nextCursor).toBeNull();
  const id = ids[0] as string;
  await api().update({ id, expectedVersion: 1, participantUserIds: [] });
  await error(
    api(member).setOccurrenceState({
      eventId: id,
      date: range.from,
      expectedVersion: 0,
      state: 'done',
    }),
    'INACCESSIBLE',
  );
  expect(
    await db
      .select()
      .from(eventParticipants)
      .where(eq(eventParticipants.eventId, id)),
  ).toEqual([
    expect.objectContaining({ userId: member.userId, active: false }),
  ]);
});
