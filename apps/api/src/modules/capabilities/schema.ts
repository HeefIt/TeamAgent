import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { domains, users } from '../org/schema.js';

export const capabilityStatuses = [
  'independent',
  'collaborative',
  'practicing',
  'insufficient',
  'needs_recheck',
] as const;
export type CapabilityStatus = (typeof capabilityStatuses)[number];
export const reviewerStatuses = [
  'independent',
  'collaborative',
  'practicing',
  'insufficient',
] as const;

export type EvidenceView =
  | { kind: 'work_record' | 'work_item'; id: string; title: string }
  | { restricted: true; text: '依据来自一条你无权查看的记录' };
export type CapabilitySearchHit = {
  userId: string;
  name: string;
  departed: boolean;
  capability: string;
  description: string;
  evidenceCount: number;
  evidenceKinds: string[];
};

export const capabilities = pgTable(
  'capabilities',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    name: text('name').notNull(),
    domainId: uuid('domain_id').references(() => domains.id),
    scopeText: text('scope_text').notNull(),
    experienceText: text('experience_text').notNull(),
    // 候选的独立承担范围需要原样保留，供人工审核与后续复核。
    independentScope: text('independent_scope_text').notNull(),
    limitsText: text('limits_text').notNull(),
    status: text('status', { enum: capabilityStatuses }).notNull(),
    lastVerifiedAt: timestamp('last_verified_at', {
      withTimezone: true,
    }).notNull(),
    confirmedBy: uuid('confirmed_by')
      .notNull()
      .references(() => users.id),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }).notNull(),
    version: integer('version').default(1).notNull(),
  },
  (t) => [
    uniqueIndex('capabilities_user_name_unique').on(
      t.userId,
      sql`lower(regexp_replace(${t.name}, '\\s', '', 'g'))`,
    ),
    index('capabilities_recheck_idx').on(t.lastVerifiedAt),
    check(
      'capabilities_status_check',
      sql`${t.status} in ('independent', 'collaborative', 'practicing', 'insufficient', 'needs_recheck')`,
    ),
    check('capabilities_name_check', sql`length(trim(${t.name})) > 0`),
  ],
);

export const capabilityEvidence = pgTable(
  'capability_evidence',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    capabilityId: uuid('capability_id')
      .notNull()
      .references(() => capabilities.id),
    sourceKind: text('source_kind', {
      enum: ['work_record', 'work_item'],
    }).notNull(),
    sourceId: uuid('source_id').notNull(),
  },
  (t) => [
    uniqueIndex('capability_evidence_source_unique').on(
      t.capabilityId,
      t.sourceKind,
      t.sourceId,
    ),
    check(
      'capability_evidence_kind_check',
      sql`${t.sourceKind} in ('work_record', 'work_item')`,
    ),
  ],
);

export const capabilityCorrections = pgTable(
  'capability_corrections',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    capabilityId: uuid('capability_id')
      .notNull()
      .references(() => capabilities.id),
    requesterId: uuid('requester_id')
      .notNull()
      .references(() => users.id),
    text: text('text').notNull(),
    status: text('status', { enum: ['pending', 'handled'] })
      .default('pending')
      .notNull(),
    handledBy: uuid('handled_by').references(() => users.id),
    result: text('result'),
  },
  (t) => [
    index('capability_corrections_capability_idx').on(t.capabilityId),
    check(
      'capability_corrections_status_check',
      sql`${t.status} in ('pending', 'handled')`,
    ),
    check(
      'capability_corrections_handled_check',
      sql`(${t.status} = 'pending' and ${t.handledBy} is null and ${t.result} is null) or (${t.status} = 'handled' and ${t.handledBy} is not null and ${t.result} is not null and length(trim(${t.result})) > 0)`,
    ),
  ],
);
