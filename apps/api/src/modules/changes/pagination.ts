import { asc, desc, sql } from 'drizzle-orm';
import { z } from 'zod';
import { changeRequests } from './schema.js';

// 游标直接携带两列，时间保留 PostgreSQL 微秒精度。
export const changeCursor = z
  .string()
  .pipe(z.templateLiteral([z.iso.datetime({ precision: 6 }), '/', z.uuid()]));
export const cursorColumn = sql<string>`to_char(${changeRequests.createdAt} at time zone 'UTC',
  'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '/' || ${changeRequests.id}::text`;

export function changeListOrder() {
  return [desc(changeRequests.createdAt), asc(changeRequests.id)];
}

export function afterChange(cursor?: string) {
  if (!cursor) return undefined;
  const [time, id] = cursor.split('/');
  return sql`(${changeRequests.createdAt}<${time}::timestamptz or
    (${changeRequests.createdAt}=${time}::timestamptz and ${changeRequests.id}>${id}::uuid))`;
}
