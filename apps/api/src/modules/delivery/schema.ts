import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import type { ActingAs } from '../../core/authz.js';
import { changeRequests } from '../changes/schema.js';
import type { ConditionResult } from '../deliverables/schema.js';
import { users } from '../org/schema.js';
import { scopes } from '../scopes/schema.js';

type PublishedCondition = ConditionResult & { text: string; versionNo: number };

export const releasePublications = pgTable(
  'release_publications',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    releaseId: uuid('release_id')
      .notNull()
      .references(() => scopes.id),
    conditionResults: jsonb('condition_results')
      .$type<PublishedCondition[]>()
      .notNull(),
    note: text('note'),
    actorId: uuid('actor_id')
      .notNull()
      .references(() => users.id),
    actingAs: text('acting_as').$type<ActingAs>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (t) => [
    index('release_publications_release_idx').on(t.releaseId, t.createdAt),
  ],
);

export type DeliveredItem = {
  deliverableId: string;
  revisionId: string;
  deliverableTitle: string;
  revisionLabel: string;
};
export const projectDeliveries = pgTable(
  'project_deliveries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => scopes.id),
    kind: text('kind', { enum: ['partial', 'complete'] }).notNull(),
    deliveredItems: jsonb('delivered_items').$type<DeliveredItem[]>().notNull(),
    customerConclusion: text('customer_conclusion').notNull(),
    warnings: jsonb('warnings').$type<string[]>().notNull(),
    warningItemIds: uuid('warning_item_ids').array().notNull(),
    actorId: uuid('actor_id')
      .notNull()
      .references(() => users.id),
    actingAs: text('acting_as').$type<ActingAs>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (t) => [index('project_deliveries_project_idx').on(t.projectId, t.createdAt)],
);
export const deliveryOutstandingItems = pgTable(
  'delivery_outstanding_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => scopes.id),
    text: text('text').notNull(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id),
    plan: text('plan').notNull(),
    state: text('state', { enum: ['open', 'fulfilled', 'removed'] })
      .default('open')
      .notNull(),
    createdByDeliveryId: uuid('created_by_delivery_id')
      .notNull()
      .references(() => projectDeliveries.id),
    removedChangeRequestId: uuid('removed_change_request_id').references(
      () => changeRequests.id,
    ),
    fulfilledByDeliveryId: uuid('fulfilled_by_delivery_id').references(
      () => projectDeliveries.id,
    ),
    metadata: jsonb('metadata')
      .$type<Record<string, unknown>>()
      .default({})
      .notNull(),
    version: integer('version').default(1).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (t) => [
    index('delivery_outstanding_project_idx').on(t.projectId, t.state),
    check(
      'delivery_outstanding_items_removed_check',
      sql`(${t.state} = 'removed') = (${t.removedChangeRequestId} is not null)`,
    ),
  ],
);
