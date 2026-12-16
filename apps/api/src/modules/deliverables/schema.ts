import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { ActingAs } from '../../core/authz.js';
import { baselineVersions } from '../baselines/schema.js';
import { changeRequests } from '../changes/schema.js';
import { users } from '../org/schema.js';
import { workItems } from '../workitems/schema.js';

export const revisionKinds = ['git', 'nas', 'physical', 'other'] as const;
export const conclusions = ['pass', 'fail', 'need_more'] as const;
export type ConditionResult = {
  conditionVersionId: string;
  result: 'met' | 'unmet';
  note?: string;
};
const eventTime = (name: string) =>
  timestamp(name, { withTimezone: true })
    .default(sql`clock_timestamp()`)
    .notNull();

export const revisions = pgTable(
  'revisions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    deliverableId: uuid('deliverable_id')
      .notNull()
      .references(() => workItems.id),
    label: text('label').notNull(),
    kind: text('kind', { enum: revisionKinds }).notNull(),
    location: text('location'),
    gitCommit: text('git_commit'),
    gitTag: text('git_tag'),
    fingerprint: text('fingerprint'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    verifyState: text('verify_state', {
      enum: ['fixed', 'unverified'],
    }).notNull(),
    sourceRevisionId: uuid('source_revision_id').references(
      (): AnyPgColumn => revisions.id,
    ),
    note: text('note'),
    submittedBy: uuid('submitted_by')
      .notNull()
      .references(() => users.id),
    submittedAt: eventTime('submitted_at'),
  },
  (t) => [
    uniqueIndex('revisions_label_unique').on(t.deliverableId, t.label),
    index('revisions_latest_idx').on(t.deliverableId, t.submittedAt, t.id),
    check(
      'revisions_kind_check',
      sql`${t.kind} in ('git','nas','physical','other')`,
    ),
    check(
      'revisions_verify_check',
      sql`(${t.kind}='git' and ${t.verifyState}='fixed' and ${t.gitCommit} is not null and ${t.gitCommit} ~ '^[0-9a-f]{7,40}$') or (${t.kind}<>'git' and ${t.verifyState}='unverified' and ${t.gitCommit} is null and ${t.gitTag} is null)`,
    ),
    check(
      'revisions_location_check',
      sql`${t.kind} not in ('nas','other') or nullif(trim(${t.location}),'') is not null`,
    ),
  ],
);

export const revisionReviews = pgTable('revision_reviews', {
  id: uuid('id').defaultRandom().primaryKey(),
  revisionId: uuid('revision_id')
    .notNull()
    .unique()
    .references(() => revisions.id),
  startedBy: uuid('started_by')
    .notNull()
    .references(() => users.id),
  startedAt: eventTime('started_at'),
});
export const acceptanceRecords = pgTable(
  'acceptance_records',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    revisionId: uuid('revision_id')
      .notNull()
      .references(() => revisions.id),
    conclusion: text('conclusion', { enum: conclusions }).notNull(),
    conditionResults: jsonb('condition_results')
      .$type<ConditionResult[]>()
      .notNull(),
    findings: text('findings'),
    actorId: uuid('actor_id')
      .notNull()
      .references(() => users.id),
    actingAs: text('acting_as').$type<ActingAs>().notNull(),
    correctsRecordId: uuid('corrects_record_id').references(
      (): AnyPgColumn => acceptanceRecords.id,
    ),
    createdAt: eventTime('created_at'),
  },
  (t) => [
    index('acceptance_records_latest_idx').on(t.revisionId, t.createdAt, t.id),
    check(
      'acceptance_records_conclusion_check',
      sql`${t.conclusion} in ('pass','fail','need_more')`,
    ),
  ],
);

export const acceptanceRecheckItems = pgTable(
  'acceptance_recheck_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    deliverableId: uuid('deliverable_id')
      .notNull()
      .references(() => workItems.id),
    revisionId: uuid('revision_id')
      .notNull()
      .references(() => revisions.id),
    changeRequestId: uuid('change_request_id')
      .notNull()
      .references(() => changeRequests.id),
    baselineVersionId: uuid('baseline_version_id')
      .notNull()
      .references(() => baselineVersions.id),
    state: text('state', { enum: ['pending', 'kept', 'rechecked'] })
      .notNull()
      .default('pending'),
    reason: text('reason'),
    acceptanceRecordId: uuid('acceptance_record_id').references(
      () => acceptanceRecords.id,
    ),
    decidedBy: uuid('decided_by').references(() => users.id),
    actingAs: text('acting_as').$type<ActingAs>(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    createdAt: eventTime('created_at'),
    updatedAt: eventTime('updated_at'),
  },
  (t) => [
    unique().on(t.deliverableId, t.changeRequestId),
    check(
      'acceptance_recheck_items_state_check',
      sql`${t.state} in ('pending','kept','rechecked')`,
    ),
    check(
      'acceptance_recheck_items_check',
      sql`(${t.state} <> 'pending') = (${t.decidedBy} is not null)
      and (${t.state} <> 'pending') = (${t.actingAs} is not null)
      and (${t.state} <> 'pending') = (${t.decidedAt} is not null)
      and (${t.state} = 'kept') = (${t.reason} is not null)
      and (${t.reason} is null or btrim(${t.reason}) <> '')
      and (${t.state} = 'rechecked') = (${t.acceptanceRecordId} is not null)`,
    ),
  ],
);
