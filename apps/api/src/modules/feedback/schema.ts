import { sql } from 'drizzle-orm';
import {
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
import { memos } from '../memos/schema.js';
import { users } from '../org/schema.js';
import { workRecords } from '../records/schema.js';
import { riskItems } from '../risks/schema.js';

export const dayThreads = pgTable(
  'day_threads',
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
    ownerSeenAt: timestamp('owner_seen_at', { withTimezone: true }),
    sourceId: text('source_id'),
  },
  (t) => [
    uniqueIndex('day_threads_owner_date_unique').on(t.ownerId, t.workDate),
  ],
);

export const reactions = pgTable(
  'reactions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    version: integer('version').default(1).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    dayThreadId: uuid('day_thread_id')
      .notNull()
      .references(() => dayThreads.id),
    emoji: text('emoji').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
  },
  (t) => [
    uniqueIndex('reactions_thread_emoji_user_unique').on(
      t.dayThreadId,
      t.emoji,
      t.userId,
    ),
  ],
);

export const comments = pgTable(
  'comments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    version: integer('version').default(1).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    authorId: uuid('author_id')
      .notNull()
      .references(() => users.id),
    text: text('text').notNull(),
    source: text('source'),
    sourceId: text('source_id'),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    dayThreadId: uuid('day_thread_id').references(() => dayThreads.id),
    memoId: uuid('memo_id').references(() => memos.id),
    riskItemId: uuid('risk_item_id').references(() => riskItems.id),
    workRecordId: uuid('work_record_id').references(() => workRecords.id),
  },
  (t) => [
    check(
      'comments_exactly_one_target_check',
      sql`num_nonnulls(${t.riskItemId}, ${t.workRecordId}, ${t.dayThreadId}, ${t.memoId}) = 1`,
    ),
    index('comments_risk_idx').on(t.riskItemId),
    index('comments_record_idx').on(t.workRecordId),
    index('comments_day_idx').on(t.dayThreadId),
    index('comments_memo_idx').on(t.memoId),
    uniqueIndex('comments_source_unique')
      .on(t.source, t.sourceId)
      .where(sql`${t.source} is not null and ${t.sourceId} is not null`),
  ],
);
