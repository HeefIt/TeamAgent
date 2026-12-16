import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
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
import { baselineVersions } from '../baselines/schema.js';
import { users } from '../org/schema.js';
import { workItems } from '../workitems/schema.js';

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

export const products = pgTable('products', {
  ...metadata(),
  name: text('name').notNull(),
  description: text('description').default('').notNull(),
});

export const scopes = pgTable(
  'scopes',
  {
    ...metadata(),
    kind: text('kind', { enum: ['project', 'release'] }).notNull(),
    name: text('name').notNull(),
    goal: text('goal').default('').notNull(),
    scopeText: text('scope_text').default('').notNull(),
    rootOwnerId: uuid('root_owner_id')
      .notNull()
      .references(() => users.id),
    status: text('status', {
      enum: [
        'draft',
        'active',
        'delivered',
        'published',
        'closed',
        'cancelled',
      ],
    })
      .default('draft')
      .notNull(),
    priority: integer('priority').default(0).notNull(),
    plannedStart: date('planned_start', { mode: 'string' }),
    plannedEnd: date('planned_end', { mode: 'string' }),
    isExternal: boolean('is_external').default(false).notNull(),
    customerText: text('customer_text'),
    cancelReason: text('cancel_reason'),
    acceptanceRequirements: text('acceptance_requirements')
      .default('')
      .notNull(),
    currentBaselineVersionId: uuid('current_baseline_version_id').references(
      (): AnyPgColumn => baselineVersions.id,
    ),
    productId: uuid('product_id').references(() => products.id),
    externalAiAllowed: boolean('external_ai_allowed').default(true).notNull(),
  },
  (table) => [
    check('scopes_kind_check', sql`${table.kind} in ('project', 'release')`),
    check(
      'scopes_status_check',
      sql`
      (${table.kind} = 'project' and ${table.status} in ('draft', 'active', 'delivered', 'closed', 'cancelled'))
      or (${table.kind} = 'release' and ${table.status} in ('draft', 'active', 'published', 'closed', 'cancelled'))
    `,
    ),
    check(
      'scopes_product_check',
      sql`
      (${table.kind} = 'project' and ${table.productId} is null)
      or (${table.kind} = 'release' and ${table.productId} is not null)
    `,
    ),
    check(
      'scopes_date_range_check',
      sql`${table.plannedStart} <= ${table.plannedEnd}`,
    ),
    index('scopes_root_owner_idx').on(table.rootOwnerId),
  ],
);

export const scopeMembers = pgTable(
  'scope_members',
  {
    ...metadata(),
    scopeId: uuid('scope_id')
      .notNull()
      .references(() => scopes.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
  },
  (table) => [
    uniqueIndex('scope_members_scope_user_unique').on(
      table.scopeId,
      table.userId,
    ),
    index('scope_members_user_idx').on(table.userId),
  ],
);

export const projectReleaseLinks = pgTable(
  'project_release_links',
  {
    ...metadata(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => scopes.id),
    releaseId: uuid('release_id')
      .notNull()
      .references(() => scopes.id),
  },
  (table) => [
    uniqueIndex('project_release_links_project_release_unique').on(
      table.projectId,
      table.releaseId,
    ),
    check(
      'project_release_links_distinct_check',
      sql`${table.projectId} <> ${table.releaseId}`,
    ),
  ],
);

export const projectItemRefs = pgTable(
  'project_item_refs',
  {
    ...metadata(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => scopes.id),
    workItemId: uuid('work_item_id')
      .notNull()
      .references((): AnyPgColumn => workItems.id),
  },
  (table) => [
    uniqueIndex('project_item_refs_project_work_item_unique').on(
      table.projectId,
      table.workItemId,
    ),
  ],
);
