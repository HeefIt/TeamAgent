import { parseArgs } from 'node:util';
import { createDb } from '../core/db.js';
import { AppError } from '../core/errors.js';
import { createFirstAdmin } from '../modules/auth/service.js';

async function main() {
  const { values } = parseArgs({
    options: {
      'login-name': { type: 'string' },
      'display-name': { type: 'string' },
    },
  });
  if (
    !values['login-name'] ||
    !values['display-name'] ||
    !process.env.DATABASE_URL
  ) {
    console.error(
      '请设置 DATABASE_URL，并提供 --login-name 登录名 --display-name 姓名',
    );
    process.exitCode = 1;
    return;
  }
  const db = createDb(process.env.DATABASE_URL);
  try {
    const result = await createFirstAdmin(db, {
      loginName: values['login-name'],
      displayName: values['display-name'],
    });
    console.log(`一次性密码（仅显示本次）：${result.password}`);
  } finally {
    await db.$client.end();
  }
}

main().catch((error: unknown) => {
  console.error(
    error instanceof AppError
      ? error.message
      : '创建管理员失败，请检查参数和数据库配置',
  );
  process.exitCode = 1;
});
