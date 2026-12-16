import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import type { ActingAs } from '../../core/authz.js';
import type { BaselineDraft } from '../baselines/content.js';
import { baselineVersions } from '../baselines/schema.js';
import { users } from '../org/schema.js';
import { scopes } from '../scopes/schema.js';
import type { Affected, ExternalTrigger } from './impact.js';
import type { ChangePayload } from './payload.js';

const id = () => uuid('id').primaryKey().defaultRandom();
const created = () =>
  timestamp('created_at', { withTimezone: true })
    .notNull()
    .default(sql`clock_timestamp()`);
export const changeRequests = pgTable(
  'change_requests',
  {
    id: id(),
    applicantId: uuid('applicant_id')
      .notNull()
      .references(() => users.id),
    title: text('title').notNull(),
    state: text('state', {
      enum: [
        'pending',
        'effective',
        'rejected',
        'withdrawn',
        'ended_baseline_changed',
      ],
    })
      .notNull()
      .default('pending'),
    currentRevisionId: uuid('current_revision_id').notNull(),
    effectiveAt: timestamp('effective_at', { withTimezone: true }),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    createdAt: created(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    check(
      'change_requests_state_check',
      sql`${t.state} in ('pending','effective','rejected','withdrawn','ended_baseline_changed')`,
    ),
    foreignKey({
      name: 'change_requests_current_fk',
      columns: [t.id, t.currentRevisionId],
      foreignColumns: [
        changeRequestRevisions.changeRequestId,
        changeRequestRevisions.id,
      ],
    }),
  ],
);
export const changeRequestRevisions = pgTable(
  'change_request_revisions',
  {
    id: id(),
    changeRequestId: uuid('change_request_id')
      .notNull()
      .references((): AnyPgColumn => changeRequests.id),
    revisionNo: integer('revision_no').notNull(),
    reason: text('reason').notNull(),
    impact: text('impact').notNull(),
    payload: jsonb('payload').$type<ChangePayload>().notNull(),
    payloadHash: text('payload_hash').notNull(),
    touchesExternalCommitment: boolean('touches_external_commitment').notNull(),
    externalTriggers: text('external_triggers')
      .array()
      .$type<ExternalTrigger[]>()
      .notNull(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: created(),
  },
  (t) => [
    unique().on(t.changeRequestId, t.revisionNo),
    unique().on(t.changeRequestId, t.id),
  ],
);
const targetFields = () => ({
  id: id(),
  revisionId: uuid('revision_id')
    .notNull()
    .references(() => changeRequestRevisions.id),
  scopeId: uuid('scope_id')
    .notNull()
    .references(() => scopes.id),
});
export const changeTargets = pgTable(
  'change_targets',
  {
    ...targetFields(),
    baseVersionId: uuid('base_version_id').references(
      () => baselineVersions.id,
    ),
    newContent: jsonb('new_content').$type<BaselineDraft>(),
  },
  (t) => [
    unique().on(t.revisionId, t.scopeId),
    index('change_targets_scope_idx').on(t.scopeId, t.revisionId),
  ],
);
export const changeDownstream = pgTable(
  'change_downstream',
  {
    ...targetFields(),
    affectedItems: jsonb('affected_items')
      .$type<Affected[number]['items']>()
      .notNull(),
    requiresConfirmation: boolean('requires_confirmation').notNull(),
    createdAt: created(),
  },
  (t) => [
    unique().on(t.revisionId, t.scopeId, t.requiresConfirmation),
    index('change_downstream_scope_idx').on(t.scopeId, t.revisionId),
  ],
);
export const decisionKinds = [
  'approve',
  'reject',
  'no_impact',
  'require_inclusion',
] as const;
export const confirmationForms = ['email', 'screenshot', 'oral'] as const;
export const changeDecisions = pgTable(
  'change_decisions',
  {
    ...targetFields(),
    kind: text('kind', { enum: decisionKinds }).notNull(),
    actorId: uuid('actor_id')
      .notNull()
      .references(() => users.id),
    actingAs: text('acting_as').$type<ActingAs>().notNull(),
    isSelfApproval: boolean('is_self_approval').notNull(),
    marksExternal: boolean('marks_external').notNull().default(false),
    comment: text('comment'),
    createdAt: created(),
  },
  (t) => [unique().on(t.revisionId, t.scopeId)],
);
export const externalConfirmations = pgTable(
  'external_confirmations',
  {
    id: id(),
    revisionId: uuid('revision_id')
      .notNull()
      .references(() => changeRequestRevisions.id),
    form: text('form', { enum: confirmationForms }).notNull(),
    confirmer: text('confirmer').notNull(),
    confirmedOn: date('confirmed_on').notNull(),
    content: text('content').notNull(),
    recordedBy: uuid('recorded_by')
      .notNull()
      .references(() => users.id),
    actingAs: text('acting_as').$type<ActingAs>().notNull(),
    createdAt: created(),
  },
  (t) => [index('external_confirmations_revision_idx').on(t.revisionId)],
);
