import { parseArgs } from 'node:util';
import { eq, or, sql } from 'drizzle-orm';
import { createDb, type Queryable } from '../core/db.js';
import { AppError } from '../core/errors.js';
import { userRoles } from '../modules/auth/schema.js';
import { users } from '../modules/org/schema.js';
import { executeRelink } from '../modules/relink/execute.js';
import { loadRelinkPlan, resolveRelinkPlan } from '../modules/relink/plan.js';

async function resolveAdmin(q: Queryable, actor: string) {
  const accounts = await q
    .select({ id: users.id, status: users.status })
    .from(users)
    .where(or(eq(users.loginName, actor), sql`${users.id}::text = ${actor}`));
  const account = accounts[0];
  if (accounts.length !== 1 || account?.status !== 'active')
    throw new AppError('INACCESSIBLE', 'INACCESSIBLE');
  const roles = await q
    .select({ role: userRoles.role })
    .from(userRoles)
    .where(eq(userRoles.userId, account.id));
  if (!roles.some(({ role }) => role === 'admin'))
    throw new AppError('INACCESSIBLE', 'INACCESSIBLE');
  return { userId: account.id, roles: roles.map(({ role }) => role) };
}

let dryRun = false;

function report(
  rows: Awaited<ReturnType<typeof executeRelink>>,
  errors: string[],
) {
  const counts = {
    link: 0,
    already: 0,
    drifted: 0,
    would_create_issue: 0,
    failed: 0,
  };
  for (const { result } of rows) counts[result]++;
  console.log(JSON.stringify({ dryRun, counts, rows, errors }, null, 2));
  if (errors.length || counts.failed) process.exitCode = 1;
}

async function main() {
  const { values } = parseArgs({
    options: {
      plan: { type: 'string' },
      actor: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
    },
  });
  dryRun = values['dry-run'];
  const { plan: file, actor } = values;
  if (!file || !actor)
    throw new AppError('VALIDATION', 'MISSING_PLAN_OR_ACTOR');
  const plan = loadRelinkPlan(file);
  const db = createDb(
    process.env.DATABASE_URL ??
      'postgres://teamhub_owner:dev@localhost:54329/teamhub',
  );
  try {
    const { operator, resolved } = await db.transaction(
      async (q) => ({
        operator: await resolveAdmin(q, actor),
        resolved: await resolveRelinkPlan(q, plan),
      }),
      { accessMode: 'read only', isolationLevel: 'repeatable read' },
    );
    if ('errors' in resolved) report([], resolved.errors);
    else if (dryRun)
      report(
        resolved.rows.map(({ oaReportId, recordId, targetId, result }) => ({
          oaReportId,
          recordId,
          targetId,
          result,
        })),
        [],
      );
    else report(await executeRelink(db, operator, resolved.rows), []);
  } finally {
    await db.$client.end();
  }
}

main().catch((error: unknown) => {
  report(
    [],
    error instanceof AppError ? error.message.split('\n') : ['执行失败'],
  );
});
