import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { ActingAs } from '../../core/authz.js';
import type { ConditionResult } from '../deliverables/schema.js';
import { users } from '../org/schema.js';
import { riskItems } from '../risks/schema.js';
import { workItems } from '../workitems/schema.js';
import type { CloseSnapshot } from './snapshot.js';

export const roles = ['acceptance_owner', 'root_owner'] as const;
export const decisions = ['confirm', 'return', 'reject'] as const;
export type CloseRole = (typeof roles)[number];
const id = () => uuid('id').defaultRandom().primaryKey();
const time = (name: string) =>
  timestamp(name, { withTimezone: true })
    .notNull()
    .default(sql`clock_timestamp()`);
const milestoneId = () =>
  uuid('milestone_id')
    .notNull()
    .references(() => workItems.id);
export const closeRequests = pgTable(
  'milestone_close_requests',
  {
    id: id(),
    milestoneId: milestoneId(),
    requesterId: uuid('requester_id')
      .notNull()
      .references(() => users.id),
    state: text('state', {
      enum: ['pending', 'returned', 'closed', 'withdrawn'],
    }).notNull(),
    snapshot: jsonb('snapshot').$type<CloseSnapshot>().notNull(),
    snapshotHash: text('snapshot_hash').notNull(),
    snapshotVersion: integer('snapshot_version').notNull().default(1),
    createdAt: time('created_at'),
  },
  (t) => [
    uniqueIndex('milestone_pending_unique')
      .on(t.milestoneId)
      .where(sql`${t.state}='pending'`),
    index('milestone_requests_history').on(t.milestoneId, t.createdAt),
    check(
      'milestone_close_requests_state_check',
      sql`${t.state} in ('pending','returned','closed','withdrawn')`,
    ),
  ],
);
export const closeDecisions = pgTable(
  'milestone_close_decisions',
  {
    id: id(),
    requestId: uuid('request_id')
      .notNull()
      .references(() => closeRequests.id),
    snapshotHash: text('snapshot_hash').notNull(),
    snapshotVersion: integer('snapshot_version').notNull(),
    role: text('role', { enum: roles }).notNull(),
    decision: text('decision', { enum: decisions }).notNull(),
    isException: boolean('is_exception').notNull().default(false),
    reason: text('reason'),
    conditionResults: jsonb('condition_results').$type<ConditionResult[]>(),
    actorId: uuid('actor_id')
      .notNull()
      .references(() => users.id),
    actingAs: text('acting_as').$type<ActingAs>().notNull(),
    createdAt: time('created_at'),
  },
  (t) => [
    index('milestone_decisions_latest').on(
      t.requestId,
      t.snapshotVersion,
      t.role,
      t.createdAt,
    ),
    check(
      'milestone_close_decisions_role_check',
      sql`${t.role} in ('acceptance_owner','root_owner')`,
    ),
    check(
      'milestone_close_decisions_decision_check',
      sql`${t.decision} in ('confirm','return','reject')`,
    ),
  ],
);
export const closures = pgTable(
  'milestone_closures',
  {
    id: id(),
    milestoneId: milestoneId(),
    requestId: uuid('request_id')
      .unique()
      .notNull()
      .references(() => closeRequests.id),
    basis: jsonb('basis')
      .$type<
        {
          deliverableId: string;
          revisionId: string | null;
          recordId: string | null;
        }[]
      >()
      .notNull(),
    closedAt: time('closed_at'),
    leftoverRiskIds: uuid('leftover_risk_ids').array().notNull(),
    reopenedAt: timestamp('reopened_at', { withTimezone: true }),
    reopenReason: text('reopen_reason'),
    riskItemId: uuid('risk_item_id').references(() => riskItems.id),
  },
  (t) => [
    uniqueIndex('milestone_closed_unique')
      .on(t.milestoneId)
      .where(sql`${t.reopenedAt} is null`),
    index('milestone_active_leftovers_idx')
      .using('gin', t.leftoverRiskIds)
      .where(sql`${t.reopenedAt} is null`),
  ],
);
