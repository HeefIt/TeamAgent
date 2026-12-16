import { eq, sql } from 'drizzle-orm';
import type { Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { loadDailySnapshot } from './daily.js';
import { type Audience, agentSummaries } from './schema.js';
import { fingerprintWithGroupScopes } from './signals.js';
import { loadWeeklySnapshot } from './weekly.js';

export function rowAudience(row: typeof agentSummaries.$inferSelect): Audience {
  return row.audienceType === 'team'
    ? { type: 'team' }
    : { type: row.audienceType, id: row.audienceId };
}
export async function isStale(
  q: Queryable,
  summaryId: string,
): Promise<boolean> {
  const [row] = await q
    .select()
    .from(agentSummaries)
    .where(eq(agentSummaries.id, summaryId));
  if (!row) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  const current = await (row.kind === 'weekly'
    ? loadWeeklySnapshot
    : loadDailySnapshot)(q, rowAudience(row), row.periodStart);
  const previous = new Set(row.sourceIds);
  const fingerprint = row.content.signalFingerprint?.startsWith('v2:')
    ? fingerprintWithGroupScopes(current, row.content.progress ?? [])
    : current.signalFingerprint;
  if (
    (row.content.signalFingerprint !== undefined &&
      row.content.signalFingerprint !== fingerprint) ||
    current.sourceIds.length !== previous.size ||
    current.sourceIds.some((id) => !previous.has(id))
  )
    return true;
  // 比较数据库时间精度，不通过 JS Date 截断微秒。
  const [result] = (
    await q.execute<{ changed: boolean }>(
      sql`select ${current.sourceMaxUpdatedAt}::timestamptz is distinct from ${row.sourceMaxUpdatedAt}::timestamptz as changed`,
    )
  ).rows;
  return result?.changed ?? false;
}
