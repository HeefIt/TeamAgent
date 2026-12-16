import { parseArgs } from 'node:util';
import { eq, or, sql } from 'drizzle-orm';
import { createDb } from '../core/db.js';
import { AppError } from '../core/errors.js';
import { userRoles } from '../modules/auth/schema.js';
import { users } from '../modules/org/schema.js';
import {
  executePlan,
  postgresDiagnostic,
} from '../modules/restructure/execute.js';
import {
  loadPlan,
  type ResolvedPlan,
  resolvePlan,
} from '../modules/restructure/plan.js';
import { buildExecutionReport } from '../modules/restructure/report.js';

function report(
  output:
    | { dryRun: boolean; steps: ResolvedPlan['preview']; errors: string[] }
    | ReturnType<typeof buildExecutionReport>,
) {
  console.log(JSON.stringify(output, null, 2));
  if (output.errors.length > 0) process.exitCode = 1;
}

let dryRun = false;

async function main() {
  const { values } = parseArgs({
    options: {
      plan: { type: 'string' },
      actor: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
    },
  });
  dryRun = values['dry-run'];
  if (!values.plan || !values.actor) {
    throw new AppError(
      'VALIDATION',
      '请提供 --plan 文件路径和 --actor 登录名或用户 ID',
    );
  }
  const plan = loadPlan(values.plan);
  const actor = values.actor;
  const db = createDb(
    process.env.DATABASE_URL ??
      'postgres://teamhub_owner:dev@localhost:54329/teamhub',
  );
  try {
    const { actor: operator, resolved } = await db.transaction(
      async (q) => {
        const accounts = await q
          .select({ id: users.id, status: users.status })
          .from(users)
          .where(
            or(eq(users.loginName, actor), sql`${users.id}::text = ${actor}`),
          );
        const account = accounts[0];
        if (accounts.length !== 1 || account?.status !== 'active') {
          throw new AppError(
            'INACCESSIBLE',
            '重组操作者不存在、匹配不唯一或已离职',
          );
        }
        const roles = await q
          .select({ role: userRoles.role })
          .from(userRoles)
          .where(eq(userRoles.userId, account.id));
        if (!roles.some((row) => row.role === 'admin')) {
          throw new AppError('INACCESSIBLE', '重组操作者必须是管理员');
        }
        return {
          actor: { userId: account.id, roles: roles.map(({ role }) => role) },
          resolved: await resolvePlan(q, plan),
        };
      },
      { accessMode: 'read only', isolationLevel: 'repeatable read' },
    );
    if ('errors' in resolved) {
      report({ dryRun, steps: [], errors: resolved.errors });
    } else if (dryRun) {
      report({ dryRun: true, steps: resolved.preview, errors: [] });
    } else {
      const result = await executePlan(db, operator, resolved);
      report(buildExecutionReport(resolved.preview, result));
    }
  } finally {
    await db.$client.end();
  }
}

main().catch((error: unknown) => {
  report({
    dryRun,
    steps: [],
    errors:
      error instanceof AppError
        ? error.message.split('\n')
        : ['重组命令失败，请检查参数和本地数据库状态'],
    ...postgresDiagnostic(error),
  });
});
