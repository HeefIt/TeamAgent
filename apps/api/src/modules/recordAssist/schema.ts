import { sql } from 'drizzle-orm';
import {
  check,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { agentRuns } from '../../core/agent/schema.js';
import { users } from '../org/schema.js';
import { workRecords } from '../records/schema.js';

export type { WorkRecord } from '../records/schema.js';

export type RecordAssistSuggestions = {
  link?: { workItem: string; reason: string };
  newTask?: { title: string; parent: string; reason: string };
  blocker?: { problemText: string; reason: string; blockingWorkItem?: string };
};
const statuses = ['pending', 'accepted', 'dismissed', 'superseded'] as const;

export const recordAssists = pgTable(
  'record_assists',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    recordId: uuid('record_id')
      .notNull()
      .references(() => workRecords.id),
    recordVersion: integer('record_version').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    runId: uuid('run_id')
      .notNull()
      .references(() => agentRuns.id),
    suggestions: jsonb('suggestions')
      .$type<RecordAssistSuggestions>()
      .notNull(),
    linkStatus: text('link_status', { enum: [...statuses, 'auto'] }),
    newTaskStatus: text('new_task_status', { enum: statuses }),
    blockerStatus: text('blocker_status', { enum: statuses }),
    dependencyStatus: text('dependency_status', { enum: statuses }),
    version: integer('version').default(1).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    respondedAt: timestamp('responded_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('record_assists_record_version_idx').on(
      t.recordId,
      t.recordVersion,
    ),
    check(
      'record_assists_link_status_check',
      sql`${t.linkStatus} in ('pending', 'accepted', 'dismissed', 'superseded', 'auto')`,
    ),
    ...[t.newTaskStatus, t.blockerStatus, t.dependencyStatus].map((column) =>
      check(
        `record_assists_${column.name}_check`,
        sql`${column} in ('pending', 'accepted', 'dismissed', 'superseded')`,
      ),
    ),
  ],
);
