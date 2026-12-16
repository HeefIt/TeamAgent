import { asc, desc, eq, gt, lt } from 'drizzle-orm';
import type { Queryable } from './db.js';
import { AppError } from './errors.js';
import { calendarExceptions, workCalendar } from './schema.js';
import { getSetting } from './settings.js';

const shanghaiDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function todayInShanghai(now: Date = new Date()): string {
  return shanghaiDate.format(now);
}

function utcDate(date: string): Date {
  const value = new Date(`${date}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !Number.isFinite(value.getTime()) ||
    value.toISOString().slice(0, 10) !== date
  ) {
    throw new AppError('VALIDATION', '日期格式不正确');
  }
  return value;
}

export function weekStart(date: string): string {
  const value = utcDate(date);
  value.setUTCDate(value.getUTCDate() - value.getUTCDay());
  return value.toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  const value = utcDate(date);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export async function lastWorkdayOfWeek(
  q: Queryable,
  weekStartDate: string,
): Promise<string | null> {
  const start = weekStart(weekStartDate);
  for (let offset = 6; offset >= 0; offset--) {
    const date = addDays(start, offset);
    if (await isWorkday(q, date)) return date;
  }
  return null;
}

export async function isWorkday(q: Queryable, date: string): Promise<boolean> {
  const weekday = utcDate(date).getUTCDay();
  const [exception] = await q
    .select()
    .from(calendarExceptions)
    .where(eq(calendarExceptions.date, date));
  if (exception) return exception.isWorkday;
  const [rule] = await q
    .select()
    .from(workCalendar)
    .where(eq(workCalendar.weekday, weekday));
  return rule !== undefined;
}

async function adjacentWorkday(
  q: Queryable,
  date: string,
  direction: 1 | -1,
): Promise<string> {
  const value = utcDate(date);
  const weekdays = await q.select().from(workCalendar);
  const exceptions = await q
    .select()
    .from(calendarExceptions)
    .where(
      direction === 1
        ? gt(calendarExceptions.date, date)
        : lt(calendarExceptions.date, date),
    )
    .orderBy(
      direction === 1
        ? asc(calendarExceptions.date)
        : desc(calendarExceptions.date),
    );
  if (weekdays.length === 0) {
    const next = exceptions.find((exception) => exception.isWorkday);
    if (next) return next.date;
    throw new AppError('INVALID_STATE', '日历中没有可用的工作日');
  }
  const workingWeekdays = new Set(weekdays.map((rule) => rule.weekday));
  const overrides = new Map(
    exceptions.map((exception) => [exception.date, exception.isWorkday]),
  );
  // 至少有一个每周工作日；有限的例外不可能让搜索永远持续。
  for (;;) {
    value.setUTCDate(value.getUTCDate() + direction);
    const candidate = value.toISOString().slice(0, 10);
    if (overrides.get(candidate) ?? workingWeekdays.has(value.getUTCDay())) {
      return candidate;
    }
  }
}

export function nextWorkday(q: Queryable, date: string): Promise<string> {
  return adjacentWorkday(q, date, 1);
}

export function previousWorkday(q: Queryable, date: string): Promise<string> {
  return adjacentWorkday(q, date, -1);
}

export async function summaryTimeFor(
  q: Queryable,
  date: string,
): Promise<Date> {
  const next = await nextWorkday(q, date);
  const time = await getSetting(q, 'summary_time');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw new AppError('VALIDATION', '汇总时间格式不正确');
  }
  // 业务日期的时刻明确带上海偏移，不受服务器 TZ 影响。
  return new Date(`${next}T${time}:00+08:00`);
}
