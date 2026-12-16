import {
  index,
  integer,
  jsonb,
  pgTable,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { agentRuns } from '../../core/agent/schema.js';
import { users } from '../org/schema.js';
import { riskItems } from '../risks/schema.js';
import { scopes } from '../scopes/schema.js';

export const riskAnalyses = pgTable(
  'risk_analyses',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    riskItemId: uuid('risk_item_id')
      .notNull()
      .references(() => riskItems.id),
    initiatorId: uuid('initiator_id')
      .notNull()
      .references(() => users.id),
    runId: uuid('run_id')
      .notNull()
      .unique()
      .references(() => agentRuns.id),
    content: jsonb('content').notNull(),
    evidenceIds: jsonb('evidence_ids').$type<string[]>().notNull(),
    excludedScopeCount: integer('excluded_scope_count').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index('risk_analyses_item_initiator_created_idx').on(
      t.riskItemId,
      t.initiatorId,
      t.createdAt.desc(),
    ),
  ],
);

export const riskScanStates = pgTable('risk_scan_states', {
  scopeId: uuid('scope_id')
    .primaryKey()
    .references(() => scopes.id),
  scannedAt: timestamp('scanned_at', { withTimezone: true }).notNull(),
  dueKeys: jsonb('due_keys').$type<string[]>().notNull(),
  runId: uuid('run_id')
    .notNull()
    .references(() => agentRuns.id),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .defaultNow()
    .notNull(),
});
