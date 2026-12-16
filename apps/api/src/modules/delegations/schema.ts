import { sql } from 'drizzle-orm';
import {
  check,
  date,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from '../org/schema.js';
import { scopes } from '../scopes/schema.js';

export const delegations = pgTable(
  'delegations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    scopeId: uuid('scope_id')
      .notNull()
      .references(() => scopes.id),
    delegatorId: uuid('delegator_id')
      .notNull()
      .references(() => users.id),
    delegateId: uuid('delegate_id')
      .notNull()
      .references(() => users.id),
    validFrom: date('valid_from').notNull(),
    validTo: date('valid_to').notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endReason: text('end_reason'),
    version: integer('version').default(1).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    check('delegations_window_check', sql`${t.validFrom} <= ${t.validTo}`),
    check(
      'delegations_distinct_users_check',
      sql`${t.delegatorId} <> ${t.delegateId}`,
    ),
    index('delegations_scope_delegate_idx').on(t.scopeId, t.delegateId),
    index('delegations_open_delegate_idx')
      .on(t.delegateId)
      .where(sql`${t.endedAt} is null`),
  ],
);
