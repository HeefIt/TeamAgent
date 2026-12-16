import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  check,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { changeRequests } from '../changes/schema.js';
import { users } from '../org/schema.js';
import { scopes } from '../scopes/schema.js';
import type { BaselineContent } from './content.js';

export const baselineVersions = pgTable(
  'baseline_versions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    scopeId: uuid('scope_id')
      .notNull()
      .references(() => scopes.id),
    versionNo: integer('version_no').notNull(),
    parentVersionId: uuid('parent_version_id').references(
      (): AnyPgColumn => baselineVersions.id,
    ),
    content: jsonb('content').$type<BaselineContent>().notNull(),
    contentHash: text('content_hash').notNull(),
    kind: text('kind', {
      enum: ['initial', 'change', 'text_correction'],
    }).notNull(),
    changeRequestId: uuid('change_request_id').references(
      (): AnyPgColumn => changeRequests.id,
    ),
    reason: text('reason'),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    effectiveAt: timestamp('effective_at', { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (t) => [
    unique('baseline_versions_scope_number_unique').on(t.scopeId, t.versionNo),
    check(
      'baseline_versions_kind_check',
      sql`${t.kind} in ('initial','change','text_correction')`,
    ),
  ],
);
