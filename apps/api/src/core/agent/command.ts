import type { AuditInput } from '../audit.js';
import type { Db, Tx } from '../db.js';
import { type NotificationInput, notify } from '../notify.js';
import { auditEvents } from '../schema.js';
import { withTransaction } from './txContext.js';

export type AgentCommandContext = {
  tx: Tx;
  runId: string;
  audit(e: Omit<AuditInput, 'actingAs'>): Promise<void>;
  notify(n: NotificationInput[]): Promise<void>;
};

export function runAgentCommand<T>(
  agent: Db,
  o: { name: string; runId: string },
  fn: (c: AgentCommandContext) => Promise<T>,
): Promise<T> {
  return agent.transaction((tx) =>
    withTransaction(() =>
      fn({
        tx,
        runId: o.runId,
        async audit(e) {
          await tx.insert(auditEvents).values({
            ...e,
            actorType: 'agent',
            actorId: null,
            actingAs: null,
            reason: o.runId,
          });
        },
        notify: (n) => notify(tx, n),
      }),
    ),
  );
}
