import { sql } from 'drizzle-orm';
import {
  check,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { agentJobs, agentRuns } from '../../core/agent/schema.js';
import { users } from '../org/schema.js';
import { scopes } from '../scopes/schema.js';

export const qaConversations = pgTable(
  'qa_conversations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    title: varchar('title', { length: 40 }).notNull(),
    channel: text('channel', { enum: ['web', 'feishu'] })
      .default('web')
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastAskedAt: timestamp('last_asked_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    check(
      'qa_conversations_channel_check',
      sql`${t.channel} in ('web', 'feishu')`,
    ),
  ],
);

export const qaQuestions = pgTable(
  'qa_questions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => qaConversations.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    text: text('text').notNull(),
    skillId: text('skill_id'),
    skillVersion: text('skill_version'),
    skillQuery: text('skill_query'),
    hintScopeId: uuid('hint_scope_id').references(() => scopes.id),
    jobId: uuid('job_id').references(() => agentJobs.id),
    askedAt: timestamp('asked_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    check(
      'qa_questions_skill_snapshot_check',
      sql`num_nonnulls(${t.skillId}, ${t.skillVersion}, ${t.skillQuery}) in (0, 3)`,
    ),
  ],
);

export type WorkloadRead = {
  userIds: string[];
  itemIds: string[];
  occupiedItemScopes: Record<string, string[]>;
};

export const qaAnswers = pgTable(
  'qa_answers',
  {
    questionId: uuid('question_id')
      .primaryKey()
      .references(() => qaQuestions.id, { onDelete: 'cascade' }),
    runId: uuid('run_id')
      .notNull()
      .references(() => agentRuns.id),
    kind: text('kind', {
      enum: [
        'answer',
        'refusal',
        'cannot_determine',
        'context_limit',
        'quota_exhausted',
        'failed',
      ],
    }).notNull(),
    segments: jsonb('segments')
      .$type<{ text: string; citations: string[] }[]>()
      .notNull(),
    unknowns: jsonb('unknowns').$type<string[]>().notNull(),
    notices: jsonb('notices')
      .$type<{
        excludedScopeIds: string[];
        roundLimit: boolean;
        businessScopeIds?: string[];
        inheritedSourceIds?: string[];
        sourceScopeRefs?: Record<string, string[]>;
        sourceScopes?: Record<string, string[]>;
        workloadReads?: (WorkloadRead & { inherited?: boolean })[];
      }>()
      .notNull(),
    sourceIds: jsonb('source_ids').$type<string[]>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    check(
      'qa_answers_kind_check',
      sql`${t.kind} in ('answer', 'refusal', 'cannot_determine', 'context_limit', 'quota_exhausted', 'failed')`,
    ),
  ],
);

export const qaShares = pgTable('qa_shares', {
  questionId: uuid('question_id')
    .primaryKey()
    .references(() => qaQuestions.id, { onDelete: 'cascade' }),
  note: varchar('note', { length: 500 }),
  sharedAt: timestamp('shared_at', { withTimezone: true })
    .defaultNow()
    .notNull(),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  reviewedBy: uuid('reviewed_by').references(() => users.id),
});

export const qaSteps = pgTable(
  'qa_steps',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    runId: uuid('run_id')
      .notNull()
      .references(() => agentRuns.id),
    stepNo: integer('step_no').notNull(),
    tool: text('tool').notNull(),
    argIds: jsonb('arg_ids').$type<string[]>().notNull(),
    resultIds: jsonb('result_ids').$type<string[]>().notNull(),
    resultCount: integer('result_count').notNull(),
    inputTokens: integer('input_tokens').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [unique('qa_steps_run_step_unique').on(t.runId, t.stepNo)],
);
