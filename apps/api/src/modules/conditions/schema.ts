import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from '../org/schema.js';
import { scopes } from '../scopes/schema.js';
import { workItems } from '../workitems/schema.js';

export const conditionKinds = [
  'milestone_required',
  'deliverable',
  'release',
] as const;

export const acceptanceConditionVersions = pgTable(
  'acceptance_condition_versions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    conditionId: uuid('condition_id')
      .notNull()
      .references((): AnyPgColumn => acceptanceConditions.id),
    versionNo: integer('version_no').notNull(),
    text: text('text').notNull(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    unique('condition_versions_number_unique').on(t.conditionId, t.versionNo),
    unique('condition_versions_condition_id_unique').on(t.conditionId, t.id),
  ],
);

export const acceptanceConditions = pgTable(
  'acceptance_conditions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    version: integer('version').default(1).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    scopeId: uuid('scope_id')
      .notNull()
      .references(() => scopes.id),
    workItemId: uuid('work_item_id'),
    kind: text('kind', { enum: conditionKinds }).notNull(),
    order: integer('order').notNull(),
    active: boolean('active').default(true).notNull(),
    currentVersionId: uuid('current_version_id').notNull(),
    deactivateReason: text('deactivate_reason'),
  },
  (t) => [
    check(
      'conditions_target_check',
      sql`(${t.kind} = 'release' and ${t.workItemId} is null) or (${t.kind} in ('milestone_required', 'deliverable') and ${t.workItemId} is not null)`,
    ),
    foreignKey({
      name: 'conditions_item_scope_fk',
      columns: [t.workItemId, t.scopeId],
      foreignColumns: [workItems.id, workItems.scopeId],
    }).onUpdate('cascade'),
    foreignKey({
      name: 'conditions_current_version_fk',
      columns: [t.id, t.currentVersionId],
      foreignColumns: [
        acceptanceConditionVersions.conditionId,
        acceptanceConditionVersions.id,
      ],
    }),
    index('conditions_item_order_idx').on(t.workItemId, t.order),
    index('conditions_release_order_idx')
      .on(t.scopeId, t.order)
      .where(sql`${t.workItemId} is null`),
  ],
);
