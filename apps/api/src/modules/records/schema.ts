import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  doublePrecision,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from '../org/schema.js';
import { riskItems } from '../risks/schema.js';
import { scopes } from '../scopes/schema.js';
import { workItems } from '../workitems/schema.js';

export const workRecords = pgTable(
  'work_records',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    version: integer('version').default(1).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id),
    workDate: date('work_date', { mode: 'string' }).notNull(),
    workItemId: uuid('work_item_id').references(() => workItems.id),
    // 工作项关联只存 work_item_id，读取时解析实时 scope。
    scopeId: uuid('scope_id').references(() => scopes.id),
    doneText: text('done_text').notNull(),
    progressText: text('progress_text').default('').notNull(),
    outputText: text('output_text').default('').notNull(),
    problemText: text('problem_text').default('').notNull(),
    helpText: text('help_text').default('').notNull(),
    nextText: text('next_text').default('').notNull(),
    unplanned: boolean('unplanned').default(false).notNull(),
    hours: doublePrecision('hours'),
    riskItemId: uuid('risk_item_id').references(() => riskItems.id),
    submittedAt: timestamp('submitted_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    updatedBy: uuid('updated_by')
      .notNull()
      .references(() => users.id),
    source: text('source'),
    sourceId: text('source_id'),
  },
  (t) => [
    index('work_records_owner_date_idx').on(t.ownerId, t.workDate),
    index('work_records_item_idx').on(t.workItemId),
    index('work_records_scope_idx').on(t.scopeId),
    uniqueIndex('work_records_risk_unique').on(t.riskItemId),
    uniqueIndex('work_records_source_unique')
      .on(t.source, t.sourceId)
      .where(sql`${t.source} is not null and ${t.sourceId} is not null`),
    check(
      'work_records_target_check',
      sql`num_nonnulls(${t.workItemId}, ${t.scopeId}) <= 1`,
    ),
    check('work_records_done_check', sql`length(trim(${t.doneText})) > 0`),
    check(
      'work_records_hours_check',
      sql`${t.hours} >= 0 and ${t.hours} < 'Infinity'::float8`,
    ),
  ],
);

export type WorkRecord = typeof workRecords.$inferSelect;
