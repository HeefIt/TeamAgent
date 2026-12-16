import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { users } from '../org/schema.js';
import { products, scopes } from '../scopes/schema.js';
import { workItems } from '../workitems/schema.js';

export const assetStatuses = [
  'recorded',
  'pending_verification',
  'reusable',
  'restricted',
  'deprecated',
] as const;
export type AssetStatus = (typeof assetStatuses)[number];

// 人工提议和挖掘任务共用；成果位置、状态及复用权限由人审核补全。
export const assetCandidateSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    category: z.string().trim().min(1).max(200),
    purpose: z.string().trim().min(1).max(20000),
    scenarios: z.string().trim().min(1).max(20000),
    sourceScopeId: z.uuid().nullable().default(null),
    sourceWorkItemId: z.uuid().nullable().default(null),
    evidenceIds: z.array(z.uuid()).max(1000).default([]),
  })
  .strict();

// 每次调用与人工提议仍受原上限约束；已合并候选的依据可来自多个批次。
export const mergedAssetCandidateSchema = assetCandidateSchema.extend({
  evidenceIds: z.array(z.uuid()).default([]),
});

export const assets = pgTable(
  'assets',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    productId: uuid('product_id').references(() => products.id),
    name: text('name').notNull(),
    category: text('category').notNull(),
    purpose: text('purpose').notNull(),
    scenarios: text('scenarios').notNull(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id),
    sourceScopeId: uuid('source_scope_id').references(() => scopes.id),
    sourceWorkItemId: uuid('source_work_item_id').references(
      () => workItems.id,
    ),
    evidenceIds: jsonb('evidence_ids').$type<string[]>().default([]).notNull(),
    locationText: text('location_text').default('').notNull(),
    status: text('status', { enum: assetStatuses })
      .default('recorded')
      .notNull(),
    verificationText: text('verification_text').default('').notNull(),
    maturity: text('maturity').default('').notNull(),
    restrictionsText: text('restrictions_text'),
    reuseText: text('reuse_text').default('').notNull(),
    replacedById: uuid('replaced_by_id').references(
      (): AnyPgColumn => assets.id,
    ),
    lastReviewedAt: timestamp('last_reviewed_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    version: integer('version').default(1).notNull(),
  },
  (t) => [
    check(
      'assets_status_check',
      sql`${t.status} in ('recorded', 'pending_verification', 'reusable', 'restricted', 'deprecated')`,
    ),
    check(
      'assets_restrictions_check',
      sql`${t.status} <> 'restricted' or length(trim(coalesce(${t.restrictionsText}, ''))) > 0`,
    ),
    check(
      'assets_replacement_check',
      sql`${t.replacedById} is null or (${t.replacedById} <> ${t.id} and ${t.status} = 'deprecated')`,
    ),
    index('assets_product_idx').on(t.productId),
    index('assets_replacement_idx').on(t.replacedById),
  ],
);
export const assetReviews = pgTable(
  'asset_reviews',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    assetId: uuid('asset_id')
      .notNull()
      .references(() => assets.id),
    reviewerId: uuid('reviewer_id')
      .notNull()
      .references(() => users.id),
    fromStatus: text('from_status', { enum: assetStatuses }),
    toStatus: text('to_status', { enum: assetStatuses }).notNull(),
    note: text('note').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    check(
      'asset_reviews_from_status_check',
      sql`${t.fromStatus} is null or ${t.fromStatus} in ('recorded', 'pending_verification', 'reusable', 'restricted', 'deprecated')`,
    ),
    check(
      'asset_reviews_to_status_check',
      sql`${t.toStatus} in ('recorded', 'pending_verification', 'reusable', 'restricted', 'deprecated')`,
    ),
    index('asset_reviews_asset_idx').on(t.assetId),
  ],
);
