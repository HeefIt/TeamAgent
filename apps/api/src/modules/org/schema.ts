import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  date,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const users = pgTable(
  'users',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    loginName: text('login_name').notNull().unique(),
    displayName: text('display_name').notNull(),
    passwordHash: text('password_hash'),
    mustChangePassword: boolean('must_change_password').default(true).notNull(),
    status: text('status', { enum: ['active', 'departed'] })
      .default('active')
      .notNull(),
    departedAt: timestamp('departed_at', { withTimezone: true }),
    groupId: uuid('group_id').references((): AnyPgColumn => groups.id),
    color: text('color'),
    requiresDailyRecord: boolean('requires_daily_record')
      .default(true)
      .notNull(),
    totpSecret: text('totp_secret'),
    failedLogins: integer('failed_logins').default(0).notNull(),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    source: text('source'),
    sourceId: text('source_id'),
    version: integer('version').default(1).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    check('users_status_check', sql`${table.status} in ('active', 'departed')`),
    uniqueIndex('users_source_source_id_unique')
      .on(table.source, table.sourceId)
      .where(
        sql`${table.source} is not null and ${table.sourceId} is not null`,
      ),
  ],
);

export const groups = pgTable('groups', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name').notNull(),
  leaderId: uuid('leader_id').references((): AnyPgColumn => users.id),
  version: integer('version').default(1).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const domains = pgTable('domains', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name').notNull().unique(),
  version: integer('version').default(1).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const userDomains = pgTable(
  'user_domains',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    domainId: uuid('domain_id')
      .notNull()
      .references(() => domains.id),
    isPrimary: boolean('is_primary').default(false).notNull(),
    version: integer('version').default(1).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex('user_domains_user_domain_unique').on(
      table.userId,
      table.domainId,
    ),
    uniqueIndex('user_domains_primary_unique')
      .on(table.userId)
      .where(sql`${table.isPrimary}`),
  ],
);

export const userUnavailability = pgTable(
  'user_unavailability',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    startDate: date('start_date', { mode: 'string' }).notNull(),
    endDate: date('end_date', { mode: 'string' }).notNull(),
    kind: text('kind').notNull(),
    note: text('note'),
    version: integer('version').default(1).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    check(
      'user_unavailability_date_range_check',
      sql`${table.startDate} <= ${table.endDate}`,
    ),
  ],
);
