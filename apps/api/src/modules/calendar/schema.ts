import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  index,
  integer,
  pgTable,
  text,
  time,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from '../org/schema.js';

const metadata = () => ({
  id: uuid('id').defaultRandom().primaryKey(),
  version: integer('version').default(1).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .defaultNow()
    .notNull(),
  source: text('source'),
  sourceId: text('source_id'),
});
export const events = pgTable(
  'events',
  {
    ...metadata(),
    title: text('title').notNull(),
    startDate: date('start_date', { mode: 'string' }).notNull(),
    startTime: time('start_time').notNull(),
    endTime: time('end_time').notNull(),
    location: text('location').default('').notNull(),
    meetingUrl: text('meeting_url').default('').notNull(),
    description: text('description').default('').notNull(),
    recurrence: text('recurrence', { enum: ['none', 'weekly'] })
      .default('none')
      .notNull(),
    recurrenceEnd: date('recurrence_end', { mode: 'string' }),
    cancelled: boolean('cancelled').default(false).notNull(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
  },
  (t) => [
    index('events_range_idx').on(t.cancelled, t.startDate, t.id),
    uniqueIndex('events_source_unique')
      .on(t.source, t.sourceId)
      .where(sql`${t.source} is not null and ${t.sourceId} is not null`),
    check('events_title_check', sql`length(trim(${t.title})) > 0`),
    check('events_time_check', sql`${t.endTime} > ${t.startTime}`),
    check(
      'events_recurrence_check',
      sql`(${t.recurrence} = 'none' and ${t.recurrenceEnd} is null) or (${t.recurrence} = 'weekly' and (${t.recurrenceEnd} is null or ${t.recurrenceEnd} >= ${t.startDate}))`,
    ),
  ],
);
export const eventParticipants = pgTable(
  'event_participants',
  {
    ...metadata(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    active: boolean('active').default(true).notNull(),
  },
  (t) => [
    uniqueIndex('event_participants_event_user_unique').on(t.eventId, t.userId),
    index('event_participants_user_idx').on(t.userId, t.active, t.eventId),
    uniqueIndex('event_participants_source_unique')
      .on(t.source, t.sourceId)
      .where(sql`${t.source} is not null and ${t.sourceId} is not null`),
  ],
);
export const eventOccurrenceStates = pgTable(
  'event_occurrence_states',
  {
    ...metadata(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    date: date('date', { mode: 'string' }).notNull(),
    state: text('state', { enum: ['done', 'dismissed'] }).notNull(),
  },
  (t) => [
    uniqueIndex('event_occurrence_states_event_user_date_unique').on(
      t.eventId,
      t.userId,
      t.date,
    ),
    uniqueIndex('event_occurrence_states_source_unique')
      .on(t.source, t.sourceId)
      .where(sql`${t.source} is not null and ${t.sourceId} is not null`),
    check(
      'event_occurrence_states_state_check',
      sql`${t.state} in ('done', 'dismissed')`,
    ),
  ],
);
