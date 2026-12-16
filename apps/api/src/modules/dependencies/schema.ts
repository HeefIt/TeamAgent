import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { revisions } from '../deliverables/schema.js';
import { users } from '../org/schema.js';
import { workItems } from '../workitems/schema.js';

export const dependencies = pgTable(
  'dependencies',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    version: integer('version').default(1).notNull(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    upstreamId: uuid('upstream_id')
      .notNull()
      .references(() => workItems.id),
    downstreamId: uuid('downstream_id')
      .notNull()
      .references(() => workItems.id),
    kind: text('kind', { enum: ['completion', 'acceptance', 'condition'] })
      .default('completion')
      .notNull(),
    conditionText: text('condition_text'),
    confirmerId: uuid('confirmer_id').references(() => users.id),
    state: text('state', { enum: ['unmet', 'met', 'cancelled'] })
      .default('unmet')
      .notNull(),
    metRevisionId: uuid('met_revision_id').references(() => revisions.id),
    metBasis: text('met_basis'),
    reviewPending: boolean('review_pending').default(false).notNull(),
    cancelReason: text('cancel_reason'),
  },
  (table) => [
    index('dependencies_upstream_idx').on(table.upstreamId),
    index('dependencies_downstream_idx').on(table.downstreamId),
    uniqueIndex('dependencies_active_pair_unique')
      .on(table.upstreamId, table.downstreamId)
      .where(sql`${table.state} <> 'cancelled'`),
    check(
      'dependencies_kind_check',
      sql`${table.kind} in ('completion', 'acceptance', 'condition')`,
    ),
    check(
      'dependencies_condition_check',
      sql`${table.kind} <> 'condition' or (${table.conditionText} is not null and ${table.conditionText} ~ '[^[:space:]]' and ${table.confirmerId} is not null)`,
    ),
    check(
      'dependencies_state_check',
      sql`${table.state} in ('unmet', 'met', 'cancelled')`,
    ),
    check(
      'dependencies_self_check',
      sql`${table.upstreamId} <> ${table.downstreamId}`,
    ),
    check(
      'dependencies_cancel_reason_check',
      sql`${table.state} <> 'cancelled' or (${table.cancelReason} is not null and length(trim(${table.cancelReason})) > 0)`,
    ),
  ],
);
