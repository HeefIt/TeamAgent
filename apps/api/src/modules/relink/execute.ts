import { and, eq } from 'drizzle-orm';
import type { Actor } from '../../core/authz.js';
import type { Db } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { userRoles } from '../auth/schema.js';
import { users } from '../org/schema.js';
import * as records from '../records/service.js';
import { workItems } from '../workitems/schema.js';
import type { RelinkRow } from './plan.js';

type ExecutionRow = Pick<RelinkRow, 'oaReportId' | 'recordId'> & {
  result: RelinkRow['result'] | 'failed';
  error?: string;
};

export async function executeRelink(
  db: Db,
  actor: Actor,
  rows: RelinkRow[],
): Promise<ExecutionRow[]> {
  const results: ExecutionRow[] = [];
  for (const [index, row] of rows.entries()) {
    const { oaReportId, recordId, targetId, expectedVersion, result } = row;
    if (result === 'link') {
      try {
        const roles = await db
          .select({ role: userRoles.role })
          .from(users)
          .innerJoin(userRoles, eq(userRoles.userId, users.id))
          .where(and(eq(users.id, actor.userId), eq(users.status, 'active')));
        const operator: Actor = {
          userId: actor.userId,
          roles: roles.map(({ role }) => role),
        };
        if (!operator.roles.includes('admin')) {
          for (const pending of rows.slice(index)) {
            results.push({
              oaReportId: pending.oaReportId,
              recordId: pending.recordId,
              ...(pending.result === 'link'
                ? { result: 'failed' as const, error: 'INACCESSIBLE' }
                : { result: pending.result }),
            });
          }
          return results;
        }
        const [target] = await db
          .select({ status: workItems.status })
          .from(workItems)
          .where(eq(workItems.id, targetId));
        if (!target || target.status === 'cancelled') {
          results.push({
            oaReportId,
            recordId,
            result: 'failed',
            error: target ? 'TARGET_CANCELLED' : 'TARGET_NOT_FOUND',
          });
          continue;
        }
        await records.update(db, operator, {
          id: recordId,
          expectedVersion,
          workItemId: targetId,
        });
      } catch (error) {
        results.push({
          oaReportId,
          recordId,
          result: 'failed',
          error: error instanceof AppError ? error.code : '执行失败',
        });
        continue;
      }
    }
    results.push({ oaReportId, recordId, result });
  }
  return results;
}
