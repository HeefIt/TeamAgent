import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createDb } from '../core/db.js';

async function main() {
  const { DATABASE_URL, TEAMHUB_APP_PASSWORD, TEAMHUB_AGENT_PASSWORD } =
    process.env;
  if (!DATABASE_URL || !TEAMHUB_APP_PASSWORD || !TEAMHUB_AGENT_PASSWORD)
    throw new Error('缺少迁移配置');
  const db = createDb(DATABASE_URL);
  try {
    await migrate(db, {
      migrationsFolder: fileURLToPath(
        new URL('../../migrations', import.meta.url),
      ),
    });
    // pg 参数不能用于 ALTER ROLE；由 PostgreSQL 自身安全引用密码。
    for (const [role, password] of [
      ['teamhub_app', TEAMHUB_APP_PASSWORD],
      ['teamhub_agent', TEAMHUB_AGENT_PASSWORD],
    ]) {
      const result = await db.$client.query<{ statement: string }>(
        "select format('ALTER ROLE %I PASSWORD %L', $1::text, $2::text) as statement",
        [role, password],
      );
      const statement = result.rows[0]?.statement;
      if (!statement) throw new Error('无法设置运行角色');
      await db.$client.query(statement);
    }
    console.log('migrations applied');
  } finally {
    await db.$client.end();
  }
}
main().catch(() => {
  console.error('迁移失败，请检查迁移文件和数据库配置');
  process.exitCode = 1;
});
