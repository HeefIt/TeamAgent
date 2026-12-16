import { sql } from 'drizzle-orm';
import {
  check,
  date,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { modelText } from '../../core/agent/output.js';
import { agentRuns } from '../../core/agent/schema.js';
import { users } from '../org/schema.js';

export const decisions = ['accept', 'conditional', 'decline'] as const;
// 引用字段容许模型误填字符串，任务保存前逐条核验和纠正。
const citationIds = z.array(z.string()).max(200);
const words = modelText(z.string().trim().min(1).max(4000));
const summaryItem = z.object({ text: words, citations: citationIds });
export const contentSchema = z.object({
  breakdown: z.array(
    z.object({
      title: words,
      notes: modelText(z.string().max(4000)),
      referenceIds: citationIds,
    }),
  ),
  candidates: z.array(
    z.object({
      breakdownIndex: z.number().int().nonnegative(),
      userId: z.string(),
      reason: words,
      evidenceIds: citationIds,
    }),
  ),
  conflicts: z.array(z.object({ userId: z.string(), text: words })),
  reusableAssets: z.array(
    z.object({
      assetId: z.string(),
      how: z.enum(['direct', 'modify', 'pending', 'cannot']),
      note: modelText(z.string().max(4000)),
    }),
  ),
  conclusion: z.enum([...decisions, 'insufficient']),
  risks: z.array(summaryItem),
  gaps: z.array(summaryItem),
  adjustments: z.array(z.object({ text: words, affectedUserIds: citationIds })),
});
export type IntakeDraftContent = z.infer<typeof contentSchema>;
export type IntakeConclusion = IntakeDraftContent['conclusion'];
export const intakeAssessments = pgTable(
  'intake_assessments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    title: text('title').notNull(),
    requirementsText: text('requirements_text').notNull(),
    deadline: date('deadline'),
    customerText: text('customer_text').notNull(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    decision: text('decision', { enum: decisions }),
    decisionNote: text('decision_note'),
    decidedBy: uuid('decided_by').references(() => users.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    version: integer('version').default(1).notNull(),
  },
  (t) => [
    check(
      'intake_decision_check',
      sql`${t.decision} in ('accept','conditional','decline')`,
    ),
  ],
);
export const intakeDrafts = pgTable(
  'intake_drafts',
  {
    assessmentId: uuid('assessment_id')
      .notNull()
      .references(() => intakeAssessments.id),
    version: integer('version').notNull(),
    runId: uuid('run_id')
      .notNull()
      .unique()
      .references(() => agentRuns.id),
    content: jsonb('content').$type<IntakeDraftContent>().notNull(),
    corrections: jsonb('corrections').$type<string[]>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.assessmentId, t.version] })],
);
