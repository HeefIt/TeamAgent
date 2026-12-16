import { eq } from 'drizzle-orm';
import type { Actor } from '../../core/authz.js';
import type { Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { canReadSources } from '../riskAssist/sources.js';
import {
  activeRecipientActors,
  levelRecipientIds,
  readable,
} from '../risks/service.js';
import { scopes } from '../scopes/schema.js';
import { canReadItem } from '../workitems/rules.js';
import type { Alert, Level } from './schema.js';

export async function rootOwnerOf(
  q: Queryable,
  scopeId: string,
): Promise<string> {
  const [scope] = await q
    .select({ rootOwnerId: scopes.rootOwnerId })
    .from(scopes)
    .where(eq(scopes.id, scopeId));
  if (!scope) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  return scope.rootOwnerId;
}

export async function canSeeAlertRules(
  q: Queryable,
  actor: Actor,
  alert: Pick<Alert, 'objectId'>,
): Promise<boolean> {
  return readable(q, actor, canReadItem(alert.objectId));
}

export async function canSeeAlertAi(
  q: Queryable,
  actor: Actor,
  alert: Pick<Alert, 'content' | 'aiSourceIds'>,
): Promise<boolean> {
  return (
    alert.content !== null &&
    alert.aiSourceIds.length > 0 &&
    canReadSources(q, actor, alert.aiSourceIds)
  );
}

export async function alertRecipients(
  q: Queryable,
  alert: Pick<
    Alert,
    'scopeId' | 'objectId' | 'origin' | 'content' | 'aiSourceIds'
  >,
  level: Level,
): Promise<{ userId: string; canReadObject: boolean }[]> {
  if (alert.origin === 'model') {
    const root = await rootOwnerOf(q, alert.scopeId);
    const [actor] = await activeRecipientActors(q, new Set([root]));
    return actor && (await canSeeAlertAi(q, actor, alert))
      ? [{ userId: root, canReadObject: true }]
      : [];
  }
  const ids = await levelRecipientIds(
    q,
    [{ workItemId: alert.objectId, scopeId: alert.scopeId }],
    level,
  );
  const recipients = [];
  for (const actor of await activeRecipientActors(q, ids)) {
    recipients.push({
      userId: actor.userId,
      canReadObject: await canSeeAlertRules(q, actor, alert),
    });
  }
  return recipients;
}
