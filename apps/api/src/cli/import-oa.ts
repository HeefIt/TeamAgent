import { parseArgs } from 'node:util';
import { eq, or, sql } from 'drizzle-orm';
import { createDb } from '../core/db.js';
import { AppError } from '../core/errors.js';
import { userRoles } from '../modules/auth/schema.js';
import { loadMapping } from '../modules/importer/mapping.js';
import { runImport } from '../modules/importer/run.js';
import { users } from '../modules/org/schema.js';

async function main() {
  const { values } = parseArgs({
    options: {
      file: { type: 'string' },
      mapping: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      synthetic: { type: 'boolean', default: false },
      actor: { type: 'string' },
    },
  });
  if (!values.file || !values.mapping)
    throw new AppError(
      'VALIDATION',
      '请提供 --file 文件路径和 --mapping 映射路径',
    );
  const mapping = await loadMapping(values.mapping);
  const db = createDb(
    process.env.DATABASE_URL ??
      'postgres://teamhub_owner:dev@localhost:54329/teamhub',
  );
  try {
    // 默认以映射中的现有根负责人执行；也可显式指定另一个现有管理员。
    const actorName = values.actor ?? mapping.defaultRootOwner;
    const [account] = await db
      .select()
      .from(users)
      .where(
        or(
          eq(users.loginName, actorName),
          sql`${users.id}::text = ${actorName}`,
        ),
      );
    if (account?.status !== 'active')
      throw new AppError('INACCESSIBLE', '导入操作者不存在或已离职');
    const roles = await db
      .select()
      .from(userRoles)
      .where(eq(userRoles.userId, account.id));
    const report = await runImport(db, {
      file: values.file,
      mapping,
      dryRun: values['dry-run'],
      synthetic: values.synthetic,
      actor: { userId: account.id, roles: roles.map((r) => r.role) },
    });
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await db.$client.end();
  }
}
main().catch((error: unknown) => {
  console.error(
    error instanceof AppError
      ? error.message
      : '导入失败，请检查文件结构、映射和本地数据库配置',
  );
  process.exitCode = 1;
});
