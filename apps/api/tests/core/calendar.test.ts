import { eq } from 'drizzle-orm';
import { beforeEach, expect, test } from 'vitest';
import {
  isWorkday,
  nextWorkday,
  previousWorkday,
  summaryTimeFor,
  todayInShanghai,
  weekStart,
} from '../../src/core/calendar.js';
import type { Db } from '../../src/core/db.js';
import {
  appSettings,
  calendarExceptions,
  workCalendar,
} from '../../src/core/schema.js';
import { getSetting } from '../../src/core/settings.js';
import { testDb } from '../helpers/db.js';
import { expectAppError } from '../helpers/factory.js';

let db: Db;
beforeEach(async () => {
  db = testDb();
  await db.delete(calendarExceptions);
  await db.delete(workCalendar);
  await db
    .insert(workCalendar)
    .values([0, 1, 2, 3, 4].map((weekday) => ({ weekday })));
  await db
    .update(appSettings)
    .set({ value: '08:30' })
    .where(eq(appSettings.key, 'summary_time'));
});

test('today is the Shanghai date even when the server clock is UTC', () => {
  expect(todayInShanghai(new Date('2026-11-01T16:30:00Z'))).toBe('2026-11-02');
  expect(todayInShanghai(new Date('2026-12-31T16:00:00Z'))).toBe('2027-01-01');
  expect(todayInShanghai(new Date('2026-11-01T15:59:59Z'))).toBe('2026-11-01');
});

test('week starts on Sunday', () => {
  expect(weekStart('2026-11-04')).toBe('2026-11-01');
  expect(weekStart('2026-11-01')).toBe('2026-11-01');
  expect(weekStart('2027-01-01')).toBe('2026-12-27');
});

test('Friday and Saturday are not workdays by default', async () => {
  expect(await isWorkday(db, '2026-11-06')).toBe(false);
  expect(await isWorkday(db, '2026-11-07')).toBe(false);
  expect(await isWorkday(db, '2026-11-08')).toBe(true);
});

test('the workday after Thursday is Sunday', async () => {
  expect(await nextWorkday(db, '2026-11-05')).toBe('2026-11-08');
  expect(await previousWorkday(db, '2026-11-08')).toBe('2026-11-05');
});

test('a calendar exception overrides the weekday rule', async () => {
  await db.insert(calendarExceptions).values([
    { date: '2026-11-06', isWorkday: true },
    { date: '2026-11-08', isWorkday: false },
  ]);
  expect(await isWorkday(db, '2026-11-06')).toBe(true);
  expect(await isWorkday(db, '2026-11-08')).toBe(false);
  expect(await nextWorkday(db, '2026-11-05')).toBe('2026-11-06');
  expect(await nextWorkday(db, '2026-11-06')).toBe('2026-11-09');
  expect(await previousWorkday(db, '2026-11-09')).toBe('2026-11-06');
});

test('summary for Thursday is due Sunday 08:30 Shanghai', async () => {
  expect((await summaryTimeFor(db, '2026-11-05')).toISOString()).toBe(
    '2026-11-08T00:30:00.000Z',
  );
});

test('summary uses the configured time and calendar exceptions', async () => {
  await db
    .update(appSettings)
    .set({ value: '00:15' })
    .where(eq(appSettings.key, 'summary_time'));
  await db
    .insert(calendarExceptions)
    .values({ date: '2026-11-06', isWorkday: true });
  expect((await summaryTimeFor(db, '2026-11-05')).toISOString()).toBe(
    '2026-11-05T16:15:00.000Z',
  );
  expect(await getSetting(db, 'summary_time')).toBe('00:15');
  await expectAppError(getSetting(db, 'unknown'), 'VALIDATION');
});

test('working weekdays come from the calendar rather than a fixed rule', async () => {
  await db.delete(workCalendar);
  await db.insert(workCalendar).values({ weekday: 5 });
  expect(await isWorkday(db, '2026-11-08')).toBe(false);
  expect(await nextWorkday(db, '2026-11-05')).toBe('2026-11-06');
  expect(await previousWorkday(db, '2026-11-05')).toBe('2026-10-30');
});

test('an empty weekly calendar searches exceptions or fails without looping', async () => {
  await db.delete(workCalendar);
  await db
    .insert(calendarExceptions)
    .values({ date: '2026-12-01', isWorkday: true });
  expect(await nextWorkday(db, '2026-11-05')).toBe('2026-12-01');
  expect(await previousWorkday(db, '2026-12-02')).toBe('2026-12-01');
  await expectAppError(nextWorkday(db, '2026-12-01'), 'INVALID_STATE');
  await expectAppError(previousWorkday(db, '2026-11-01'), 'INVALID_STATE');
});
