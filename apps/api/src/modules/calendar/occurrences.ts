import { weekStart } from '../../core/calendar.js';
import { AppError } from '../../core/errors.js';

const day = 86_400_000;
export function expandOccurrences(
  e: {
    startDate: string;
    recurrence: 'none' | 'weekly';
    recurrenceEnd: string | null;
  },
  from: string,
  to: string,
): string[] {
  for (const date of [
    e.startDate,
    from,
    to,
    ...(e.recurrenceEnd ? [e.recurrenceEnd] : []),
  ])
    weekStart(date);
  if (from > to) throw new AppError('VALIDATION', '结束日期不能早于开始日期');
  if (e.recurrence === 'none')
    return e.startDate >= from && e.startDate <= to ? [e.startDate] : [];
  const end = e.recurrenceEnd && e.recurrenceEnd < to ? e.recurrenceEnd : to;
  const start = Date.parse(`${e.startDate}T00:00:00Z`);
  const lower = Date.parse(`${from}T00:00:00Z`);
  const upper = Date.parse(`${end}T00:00:00Z`);
  const result: string[] = [];
  // 直接跳到范围内的第一周，避免从多年前逐周扫描。
  for (
    let date =
      start + Math.max(0, Math.ceil((lower - start) / (7 * day))) * 7 * day;
    date <= upper;
    date += 7 * day
  )
    result.push(new Date(date).toISOString().slice(0, 10));
  return result;
}
