import { sql } from 'drizzle-orm';
import {
  check,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { agentRuns } from '../../core/agent/schema.js';
import { users } from '../org/schema.js';

export const suggestionKinds = [
  'capability_candidate',
  'asset_candidate',
  'intake_adjustment',
  'risk_candidate',
] as const;
export type SuggestionKind = (typeof suggestionKinds)[number];
export const suggestionStatuses = [
  'pending',
  'accepted',
  'accepted_adjusted',
  'rejected',
  'deferred',
  'stale',
] as const;
export type SuggestionStatus = (typeof suggestionStatuses)[number];

export const agentSuggestions = pgTable(
  'agent_suggestions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    version: integer('version').default(1).notNull(),
    kind: text('kind', { enum: suggestionKinds }).notNull(),
    subjectType: text('subject_type').notNull(),
    subjectId: uuid('subject_id').notNull(),
    content: jsonb('content').$type<unknown>().notNull(),
    evidenceIds: jsonb('evidence_ids').$type<string[]>().notNull(),
    runId: uuid('run_id').references(() => agentRuns.id),
    proposedBy: uuid('proposed_by').references(() => users.id),
    status: text('status', { enum: suggestionStatuses })
      .default('pending')
      .notNull(),
    decidedBy: uuid('decided_by').references(() => users.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    reason: text('reason'),
    adjustedContent: jsonb('adjusted_content').$type<unknown>(),
    memberNote: text('member_note'),
    memberNoteKind: text('member_note_kind', { enum: ['confirm', 'correct'] }),
    deferUntil: date('defer_until', { mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    check(
      'agent_suggestions_kind_check',
      sql`${t.kind} in ('capability_candidate', 'asset_candidate', 'intake_adjustment', 'risk_candidate')`,
    ),
    check(
      'agent_suggestions_status_check',
      sql`${t.status} in ('pending', 'accepted', 'accepted_adjusted', 'rejected', 'deferred', 'stale')`,
    ),
    check(
      'agent_suggestions_note_kind_check',
      sql`${t.memberNoteKind} in ('confirm', 'correct')`,
    ),
    check(
      'agent_suggestions_defer_check',
      sql`(${t.status} = 'deferred') = (${t.deferUntil} is not null)`,
    ),
    index('agent_suggestions_pending_idx').on(t.status, t.deferUntil, t.id),
  ],
);

export type SuggestionRow = typeof agentSuggestions.$inferSelect;
