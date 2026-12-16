import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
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
import { domains, users } from '../org/schema.js';
import { scopes } from '../scopes/schema.js';

function metadata() {
  return {
    id: uuid('id').defaultRandom().primaryKey(),
    version: integer('version').default(1).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  };
}

export const workItems = pgTable(
  'work_items',
  {
    ...metadata(),
    scopeId: uuid('scope_id')
      .notNull()
      .references(() => scopes.id),
    parentId: uuid('parent_id').references((): AnyPgColumn => workItems.id),
    type: text('type', {
      enum: ['work_package', 'task', 'milestone', 'deliverable'],
    }).notNull(),
    title: text('title').notNull(),
    description: text('description').default('').notNull(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id),
    domainId: uuid('domain_id').references(() => domains.id),
    status: text('status', {
      enum: ['todo', 'in_progress', 'done', 'cancelled'],
    })
      .default('todo')
      .notNull(),
    priority: integer('priority').default(0).notNull(),
    plannedStart: date('planned_start', { mode: 'string' }),
    plannedDue: date('planned_due', { mode: 'string' }),
    estimateHours: doublePrecision('estimate_hours'),
    acceptanceOwnerId: uuid('acceptance_owner_id').references(() => users.id),
    isExternalCommitment: boolean('is_external_commitment')
      .default(false)
      .notNull(),
    closureState: text('closure_state', {
      enum: ['open', 'pending', 'closed'],
    }),
    needsRecheck: boolean('needs_recheck').default(false).notNull(),
    cancelReason: text('cancel_reason'),
    replacedById: uuid('replaced_by_id').references(
      (): AnyPgColumn => workItems.id,
    ),
    doneAt: timestamp('done_at', { withTimezone: true }),
    source: text('source'),
    sourceId: text('source_id'),
  },
  (table) => [
    index('work_items_scope_idx').on(table.scopeId),
    uniqueIndex('work_items_id_scope_unique').on(table.id, table.scopeId),
    index('work_items_parent_idx').on(table.parentId),
    index('work_items_owner_idx').on(table.ownerId),
    index('work_items_acceptance_owner_idx').on(table.acceptanceOwnerId),
    uniqueIndex('work_items_source_source_id_unique')
      .on(table.source, table.sourceId)
      .where(
        sql`${table.source} is not null and ${table.sourceId} is not null`,
      ),
    check(
      'work_items_type_check',
      sql`${table.type} in ('work_package', 'task', 'milestone', 'deliverable')`,
    ),
    check(
      'work_items_status_check',
      sql`${table.status} in ('todo', 'in_progress', 'done', 'cancelled')`,
    ),
    check(
      'work_items_acceptance_owner_check',
      sql`
    (${table.type} = 'milestone' and ${table.acceptanceOwnerId} is not null)
    or (${table.type} <> 'milestone' and ${table.acceptanceOwnerId} is null)`,
    ),
    check(
      'work_items_closure_check',
      sql`
    (${table.type} = 'milestone' and ${table.closureState} is not null and ${table.closureState} in ('open', 'pending', 'closed'))
    or (${table.type} <> 'milestone' and ${table.closureState} is null)`,
    ),
    check(
      'work_items_date_range_check',
      sql`${table.plannedStart} <= ${table.plannedDue}`,
    ),
    check('work_items_estimate_check', sql`${table.estimateHours} >= 0`),
    check('work_items_parent_check', sql`${table.id} <> ${table.parentId}`),
    check(
      'work_items_replacement_check',
      sql`${table.id} <> ${table.replacedById}`,
    ),
    check(
      'work_items_cancel_reason_check',
      sql`${table.status} <> 'cancelled' or (${table.cancelReason} is not null and length(trim(${table.cancelReason})) > 0)`,
    ),
  ],
);

export const workItemCollaborators = pgTable(
  'work_item_collaborators',
  {
    ...metadata(),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
  },
  (table) => [
    uniqueIndex('work_item_collaborators_item_user_unique').on(
      table.workItemId,
      table.userId,
    ),
    index('work_item_collaborators_user_idx').on(table.userId),
  ],
);

export const resourceNeeds = pgTable(
  'resource_needs',
  {
    ...metadata(),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id),
    kind: text('kind').notNull(),
    description: text('description'),
  },
  (table) => [index('resource_needs_item_idx').on(table.workItemId)],
);
