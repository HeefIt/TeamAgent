import { and, eq } from 'drizzle-orm';
import { type Actor, authorize } from '../../core/authz.js';
import type { Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { scopes } from '../scopes/schema.js';
import { workItems } from '../workitems/schema.js';
import { alertReceipts, alerts } from './schema.js';

export function alertRowsFor(q: Queryable, actor: Actor) {
  return q
    .select({
      alert: alerts,
      objectScopeId: workItems.scopeId,
      scope: {
        name: scopes.name,
        root: scopes.rootOwnerId,
        external: scopes.externalAiAllowed,
      },
      mine: alertReceipts,
    })
    .from(alerts)
    .innerJoin(workItems, eq(workItems.id, alerts.objectId))
    .innerJoin(scopes, eq(scopes.id, alerts.scopeId))
    .leftJoin(
      alertReceipts,
      and(
        eq(alertReceipts.alertId, alerts.id),
        eq(alertReceipts.userId, actor.userId),
      ),
    );
}

export type AlertRow = Awaited<ReturnType<typeof alertRowsFor>>[number];

export async function findAlert(
  q: Queryable,
  actor: Actor,
  id: string,
  lock = false,
): Promise<AlertRow> {
  const query = alertRowsFor(q, actor).where(eq(alerts.id, id));
  const [row] = await (lock ? query.for('update', { of: alerts }) : query);
  if (!row) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  await authorize(q, actor, async () =>
    row.scope.root === actor.userId ? 'root_owner' : row.mine ? 'self' : null,
  );
  return row;
}

export async function canOpenAlert(q: Queryable, actor: Actor, id: string) {
  try {
    await findAlert(q, actor, id);
    return true;
  } catch (error) {
    if (error instanceof AppError && error.code === 'INACCESSIBLE')
      return false;
    throw error;
  }
}
