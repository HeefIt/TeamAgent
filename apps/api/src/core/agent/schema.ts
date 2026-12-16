import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from '../../modules/org/schema.js';
import type { AiFeature } from './flags.js';

export const agentRuns = pgTable(
  'agent_runs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    feature: text('feature').$type<AiFeature>().notNull(),
    taskName: text('task_name').notNull(),
    initiatorId: uuid('initiator_id').references(() => users.id),
    params: jsonb('params').$type<Record<string, unknown>>().notNull(),
    sourceIds: jsonb('source_ids').$type<string[]>().default([]).notNull(),
    excludedScopeCount: integer('excluded_scope_count').default(0).notNull(),
    model: text('model'),
    promptVersion: text('prompt_version').notNull(),
    status: text('status', {
      enum: ['succeeded', 'partial', 'failed', 'skipped'],
    }).notNull(),
    reason: text('reason'),
    droppedCitations: jsonb('dropped_citations')
      .$type<string[]>()
      .default([])
      .notNull(),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    startedAt: timestamp('started_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    check(
      'agent_runs_status_check',
      sql`${t.status} in ('succeeded', 'partial', 'failed', 'skipped')`,
    ),
    index('agent_runs_started_idx').on(t.startedAt, t.id),
  ],
);

export const agentJobs = pgTable(
  'agent_jobs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    feature: text('feature').$type<AiFeature>().notNull(),
    kind: text('kind').notNull(),
    params: jsonb('params').$type<Record<string, unknown>>().notNull(),
    initiatorId: uuid('initiator_id').references(() => users.id),
    status: text('status', { enum: ['queued', 'running', 'done', 'failed'] })
      .default('queued')
      .notNull(),
    runId: uuid('run_id').references(() => agentRuns.id),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    check(
      'agent_jobs_status_check',
      sql`${t.status} in ('queued', 'running', 'done', 'failed')`,
    ),
    index('agent_jobs_queue_idx').on(t.status, t.createdAt, t.id),
  ],
);
