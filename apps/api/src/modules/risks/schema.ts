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
import { projectDeliveries, releasePublications } from '../delivery/schema.js';
import { closures } from '../milestones/schema.js';
import { users } from '../org/schema.js';
import { scopes } from '../scopes/schema.js';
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

export const riskItems = pgTable(
  'risk_items',
  {
    ...metadata(),
    kind: text('kind', { enum: ['risk', 'issue', 'blocker'] }).notNull(),
    title: text('title').notNull(),
    impact: text('impact').default('').notNull(),
    level: text('level', { enum: ['L1', 'L2', 'L3'] })
      .default('L1')
      .notNull(),
    handlerId: uuid('handler_id')
      .notNull()
      .references(() => users.id),
    status: text('status', {
      enum: ['open', 'in_progress', 'deferred', 'closed'],
    })
      .default('open')
      .notNull(),
    deferredUntil: date('deferred_until', { mode: 'string' }),
    deferredFrom: text('deferred_from', { enum: ['open', 'in_progress'] }),
    response: text('response').default('').notNull(),
    occurred: boolean('occurred').default(false).notNull(),
    closeResult: text('close_result'),
    resolvedBy: uuid('resolved_by').references(() => users.id),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    blocksClosure: boolean('blocks_closure'),
    closureBasis: text('closure_basis'),
    judgedBy: uuid('judged_by').references(() => users.id),
    judgedAt: timestamp('judged_at', { withTimezone: true }),
    dueDate: date('due_date', { mode: 'string' }),
    dueReason: text('due_reason'),
    source: text('source'),
    sourceId: text('source_id'),
  },
  (t) => [
    index('risk_items_handler_idx').on(t.handlerId),
    index('risk_items_deferral_idx').on(t.status, t.deferredUntil),
    check(
      'risk_items_kind_check',
      sql`${t.kind} in ('risk', 'issue', 'blocker')`,
    ),
    check('risk_items_level_check', sql`${t.level} in ('L1', 'L2', 'L3')`),
    check(
      'risk_items_status_check',
      sql`${t.status} in ('open', 'in_progress', 'deferred', 'closed')`,
    ),
    check(
      'risk_items_deferral_check',
      sql`(${t.status} = 'deferred' and ${t.deferredUntil} is not null and ${t.deferredFrom} is not null and ${t.deferredFrom} in ('open', 'in_progress')) or (${t.status} <> 'deferred' and ${t.deferredUntil} is null and ${t.deferredFrom} is null)`,
    ),
    check(
      'risk_items_close_result_check',
      sql`${t.status} <> 'closed' or (${t.closeResult} is not null and length(trim(${t.closeResult})) > 0)`,
    ),
    check(
      'risk_items_judgment_check',
      sql`(${t.blocksClosure} is null and ${t.judgedBy} is null and ${t.judgedAt} is null) or (${t.blocksClosure} is not null and ${t.judgedBy} is not null and ${t.judgedAt} is not null)`,
    ),
    uniqueIndex('risk_items_source_unique')
      .on(t.source, t.sourceId)
      .where(sql`${t.source} is not null and ${t.sourceId} is not null`),
  ],
);

export const riskItemLinks = pgTable(
  'risk_item_links',
  {
    ...metadata(),
    riskItemId: uuid('risk_item_id')
      .notNull()
      .references(() => riskItems.id),
    // 仅直接关联项目或版本时填写；工作项归属以 work_items.scope_id 为准。
    scopeId: uuid('scope_id').references(() => scopes.id),
    workItemId: uuid('work_item_id').references(() => workItems.id),
    milestoneClosureId: uuid('milestone_closure_id').references(
      () => closures.id,
    ),
    releasePublicationId: uuid('release_publication_id').references(
      () => releasePublications.id,
    ),
    projectDeliveryId: uuid('project_delivery_id').references(
      () => projectDeliveries.id,
    ),
  },
  (t) => [
    check(
      'risk_item_links_exactly_one_target_check',
      sql`num_nonnulls(${t.scopeId}, ${t.workItemId}) = 1`,
    ),
    check(
      'risk_item_links_at_most_one_origin_check',
      sql`num_nonnulls(${t.milestoneClosureId}, ${t.releasePublicationId}, ${t.projectDeliveryId}) <= 1`,
    ),
    index('risk_item_links_milestone_closure_idx').on(t.milestoneClosureId),
    index('risk_item_links_release_publication_idx').on(t.releasePublicationId),
    index('risk_item_links_project_delivery_idx').on(t.projectDeliveryId),
    index('risk_item_links_risk_idx').on(t.riskItemId),
    index('risk_item_links_item_idx').on(t.workItemId),
    index('risk_item_links_scope_idx').on(t.scopeId),
    uniqueIndex('risk_item_links_item_unique')
      .on(t.riskItemId, t.workItemId)
      .where(sql`${t.workItemId} is not null`),
    uniqueIndex('risk_item_links_scope_unique')
      .on(t.riskItemId, t.scopeId)
      .where(sql`${t.workItemId} is null`),
  ],
);
