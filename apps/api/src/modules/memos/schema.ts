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

export const memos = pgTable(
  'memos',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    version: integer('version').default(1).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    kind: text('kind', { enum: ['weekly', 'long_term'] }).notNull(),
    weekStart: date('week_start', { mode: 'string' }),
    text: text('text').notNull(),
    color: text('color').default('#fff3cd').notNull(),
    priority: text('priority', { enum: ['low', 'normal', 'high'] })
      .default('normal')
      .notNull(),
    mentionAll: boolean('mention_all').default(false).notNull(),
    completed: boolean('completed').default(false).notNull(),
    completedBy: uuid('completed_by').references(() => users.id),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    source: text('source'),
    sourceId: text('source_id'),
  },
  (t) => [
    index('memos_week_idx').on(t.kind, t.weekStart, t.id),
    uniqueIndex('memos_source_unique')
      .on(t.source, t.sourceId)
      .where(sql`${t.source} is not null and ${t.sourceId} is not null`),
    check(
      'memos_kind_check',
      sql`(${t.kind} = 'weekly' and ${t.weekStart} is not null and extract(dow from ${t.weekStart}) = 0) or (${t.kind} = 'long_term' and ${t.weekStart} is null)`,
    ),
    check('memos_text_check', sql`length(trim(${t.text})) > 0`),
    check(
      'memos_priority_check',
      sql`${t.priority} in ('low', 'normal', 'high')`,
    ),
    check('memos_color_check', sql`${t.color} ~ '^#[0-9a-fA-F]{6}$'`),
    check(
      'memos_completed_check',
      sql`(${t.completed} and ${t.completedBy} is not null and ${t.completedAt} is not null) or (not ${t.completed} and ${t.completedBy} is null and ${t.completedAt} is null)`,
    ),
  ],
);

export const memoMentions = pgTable(
  'memo_mentions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    version: integer('version').default(1).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    memoId: uuid('memo_id')
      .notNull()
      .references(() => memos.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    state: text('state', { enum: ['pending', 'done', 'dismissed'] })
      .default('pending')
      .notNull(),
    source: text('source'),
    sourceId: text('source_id'),
  },
  (t) => [
    uniqueIndex('memo_mentions_memo_user_unique').on(t.memoId, t.userId),
    index('memo_mentions_user_state_idx').on(t.userId, t.state, t.memoId),
    uniqueIndex('memo_mentions_source_unique')
      .on(t.source, t.sourceId)
      .where(sql`${t.source} is not null and ${t.sourceId} is not null`),
    check(
      'memo_mentions_state_check',
      sql`${t.state} in ('pending', 'done', 'dismissed')`,
    ),
  ],
);
