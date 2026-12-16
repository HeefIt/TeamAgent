import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from '../org/schema.js';
import { workItems } from '../workitems/schema.js';

export const weeklyPlanItems = pgTable(
  'weekly_plan_items',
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
    weekStart: date('week_start', { mode: 'string' }).notNull(),
    workItemId: uuid('work_item_id').references(() => workItems.id),
    detail: text('detail').notNull(),
    completed: boolean('completed').default(false).notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    confirmed: boolean('confirmed').default(false).notNull(),
    reviewComment: text('review_comment').default('').notNull(),
    reviewedBy: uuid('reviewed_by').references(() => users.id),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    source: text('source'),
    sourceId: text('source_id'),
  },
  (t) => [
    index('weekly_plan_owner_week_idx').on(t.ownerId, t.weekStart, t.id),
    index('weekly_plan_item_idx').on(t.workItemId),
    uniqueIndex('weekly_plan_source_unique')
      .on(t.source, t.sourceId)
      .where(sql`${t.source} is not null and ${t.sourceId} is not null`),
    check('weekly_plan_detail_check', sql`length(trim(${t.detail})) > 0`),
    check(
      'weekly_plan_sunday_check',
      sql`extract(dow from ${t.weekStart}) = 0`,
    ),
    check(
      'weekly_plan_state_check',
      sql`${t.completed} = (${t.completedAt} is not null) and not (${t.completed} and ${t.cancelledAt} is not null)`,
    ),
  ],
);
