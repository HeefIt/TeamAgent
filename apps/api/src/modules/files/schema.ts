import {
  bigint,
  boolean,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { Anomaly } from '../importer/oa-schema.js';
import { users } from '../org/schema.js';

export const attachments = pgTable('attachments', {
  id: uuid('id').defaultRandom().primaryKey(),
  storageKey: text('storage_key').notNull().unique(),
  filename: text('filename').notNull(),
  mime: text('mime').notNull(),
  size: bigint('size', { mode: 'number' }).notNull(),
  sha256: text('sha256').notNull(),
  uploadedBy: uuid('uploaded_by')
    .notNull()
    .references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true })
    .defaultNow()
    .notNull(),
});

// 只存导入后行的指纹，不把账号凭据或业务正文复制进批次或审计。
export type RowState = { id: string; fingerprint: string; importedAt: string };
export const importBatches = pgTable(
  'import_batches',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    sourceFileSha256: text('source_file_sha256').notNull(),
    mappingSha256: text('mapping_sha256').notNull(),
    attachmentId: uuid('attachment_id')
      .notNull()
      .references(() => attachments.id),
    counts: jsonb('counts').$type<Record<string, number>>().notNull(),
    perOwner: jsonb('per_owner')
      .$type<Record<string, Record<string, number>>>()
      .notNull(),
    anomalies: jsonb('anomalies').$type<Anomaly[]>().notNull(),
    rowStates: jsonb('row_states').$type<Record<string, RowState>>().notNull(),
    defaultScopeId: uuid('default_scope_id'),
    isSynthetic: boolean('is_synthetic').default(false).notNull(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex('import_batches_file_mapping_unique').on(
      t.sourceFileSha256,
      t.mappingSha256,
    ),
  ],
);
