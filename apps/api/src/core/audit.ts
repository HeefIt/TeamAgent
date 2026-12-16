import type { ActingAs, Actor } from './authz.js';
import type { Tx } from './db.js';
import { auditEvents } from './schema.js';

export type AuditInput = {
  action: string;
  objectType: string;
  objectId: string;
  actingAs: ActingAs;
  before?: unknown;
  after?: unknown;
  reason?: string;
};

export async function audit(
  tx: Tx,
  actor: Actor,
  e: AuditInput,
  actorType: 'user' | 'system' = 'user',
): Promise<void> {
  await tx.insert(auditEvents).values({
    ...e,
    actorId: actorType === 'system' ? null : actor.userId,
    actingAs: actorType === 'system' ? null : e.actingAs,
    actorType,
  });
}
