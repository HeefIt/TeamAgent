import { sql } from 'drizzle-orm';
import { expect, onTestFinished, test } from 'vitest';
import { createDb } from '../src/core/db.js';

test('connects to postgres 17', async () => {
  // biome-ignore lint/style/noNonNullAssertion: Vitest 配置保证测试连接串存在，保留 brief 的调用方式。
  const db = createDb(process.env.DATABASE_URL!);
  onTestFinished(() => db.$client.end());
  const r = await db.execute(
    sql`select current_setting('server_version_num')::int as v`,
  );
  if (!r.rows[0]) {
    throw new Error('数据库未返回版本号');
  }
  expect(r.rows[0].v).toBeGreaterThanOrEqual(170000);
});
