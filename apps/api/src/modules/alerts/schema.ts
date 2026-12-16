import { and, eq, gte, isNotNull, isNull, or, sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { agentRuns } from '../../core/agent/schema.js';
import { users } from '../org/schema.js';
import { riskItems } from '../risks/schema.js';
import { scopes } from '../scopes/schema.js';
import { workItems } from '../workitems/schema.js';

const levels = ['L1', 'L2', 'L3'] as const;
export const ALERT_MODEL_DAYS = 14;
export type Level = (typeof levels)[number];
export type AlertScenario =
  | 'key_node_schedule'
  | 'dependency_stalled'
  | 'acceptance_failed'
  | 'resource_unavailable'
  | 'root_decision';
export type RuleScenario = Extract<
  AlertScenario,
  'key_node_schedule' | 'dependency_stalled' | 'acceptance_failed'
>;
export type AlertStage = 'due' | 'overdue';
export type AlertState =
  | 'open'
  | 'registered'
  | 'resolved'
  | 'false_alarm'
  | 'stale';
export type AlertOrigin = 'rule' | 'model';

export function maxLevel(a: Level, b: Level): Level {
  return a >= b ? a : b;
}

export function clampLevel(level: Level, min: Level, max: Level): Level {
  return level > max ? max : maxLevel(level, min);
}

const time = (name: string) => timestamp(name, { withTimezone: true });
function metadata() {
  return {
    id: uuid('id').defaultRandom().primaryKey(),
    createdAt: time('created_at').defaultNow().notNull(),
    updatedAt: time('updated_at').defaultNow().notNull(),
    version: integer('version').default(1).notNull(),
  };
}

export const alerts = pgTable(
  'alerts',
  {
    ...metadata(),
    scopeId: uuid('scope_id')
      .notNull()
      .references(() => scopes.id),
    scenario: text('scenario').$type<AlertScenario>().notNull(),
    objectId: uuid('object_id')
      .notNull()
      .references(() => workItems.id),
    origin: text('origin').$type<AlertOrigin>().notNull(),
    stage: text('stage').$type<AlertStage>(),
    baseLevel: text('base_level', { enum: levels }).notNull(),
    level: text('level', { enum: levels }).notNull(),
    state: text('state').$type<AlertState>().notNull(),
    ruleFacts: jsonb('rule_facts')
      .$type<Record<string, unknown>>()
      .default({})
      .notNull(),
    content: jsonb('content'),
    evidenceIds: jsonb('evidence_ids').$type<string[]>().default([]).notNull(),
    aiSourceIds: jsonb('ai_source_ids').$type<string[]>().default([]).notNull(),
    runId: uuid('run_id').references(() => agentRuns.id),
    riskItemId: uuid('risk_item_id').references(() => riskItems.id),
    raisedAt: time('raised_at').defaultNow().notNull(),
    escalatedAt: time('escalated_at'),
    escalatedTo: text('escalated_to', { enum: ['L2', 'L3'] }),
    falseAlarmBy: uuid('false_alarm_by').references(() => users.id),
    falseAlarmReason: text('false_alarm_reason'),
    falseAlarmLevel: text('false_alarm_level', { enum: levels }),
    falseAlarmAt: time('false_alarm_at'),
    conditionClearedAt: time('condition_cleared_at'),
  },
  (t) => [
    check(
      'alerts_scenario_check',
      sql`${t.scenario} in ('key_node_schedule', 'dependency_stalled', 'acceptance_failed', 'resource_unavailable', 'root_decision')`,
    ),
    check('alerts_origin_check', sql`${t.origin} in ('rule', 'model')`),
    check('alerts_stage_check', sql`${t.stage} in ('due', 'overdue')`),
    check(
      'alerts_scenario_stage_check',
      sql`(${t.scenario} = 'key_node_schedule') = (${t.stage} is not null)`,
    ),
    check('alerts_base_level_check', sql`${t.baseLevel} in ('L1', 'L2', 'L3')`),
    check('alerts_level_check', sql`${t.level} in ('L1', 'L2', 'L3')`),
    check('alerts_level_floor_check', sql`${t.level} >= ${t.baseLevel}`),
    check(
      'alerts_state_check',
      sql`${t.state} in ('open', 'registered', 'resolved', 'false_alarm', 'stale')`,
    ),
    check(
      'alerts_registered_check',
      sql`${t.state} <> 'registered' or ${t.riskItemId} is not null`,
    ),
    check('alerts_escalated_to_check', sql`${t.escalatedTo} in ('L2', 'L3')`),
    check(
      'alerts_false_alarm_level_check',
      sql`${t.falseAlarmLevel} in ('L1', 'L2', 'L3')`,
    ),
    check(
      'alerts_false_alarm_check',
      sql`num_nonnulls(${t.falseAlarmBy}, ${t.falseAlarmReason}, ${t.falseAlarmLevel}, ${t.falseAlarmAt}) = case when ${t.state} = 'false_alarm' then 4 else 0 end`,
    ),
    uniqueIndex('alerts_active_key_unique')
      .on(t.scenario, t.objectId)
      .where(sql`${t.state} in ('open', 'registered')`),
    index('alerts_scope_state_idx').on(t.scopeId, t.state),
  ],
);

export type Alert = typeof alerts.$inferSelect;

export const suppressingClosedRegistration = and(
  eq(alerts.origin, 'rule'),
  eq(alerts.state, 'resolved'),
  isNotNull(alerts.riskItemId),
  isNull(alerts.conditionClearedAt),
);

export function suppressingFalseAlarm(now: Date) {
  const cutoff = new Date(now.getTime() - ALERT_MODEL_DAYS * 86_400_000);
  return and(
    eq(alerts.state, 'false_alarm'),
    or(
      and(eq(alerts.origin, 'rule'), isNull(alerts.conditionClearedAt)),
      and(eq(alerts.origin, 'model'), gte(alerts.falseAlarmAt, cutoff)),
    ),
  );
}

export const alertReceipts = pgTable(
  'alert_receipts',
  {
    ...metadata(),
    alertId: uuid('alert_id')
      .notNull()
      .references(() => alerts.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    levelSent: text('level_sent', { enum: levels }).notNull(),
    notifiedAt: time('notified_at').notNull(),
    capped: boolean('capped').default(false).notNull(),
    viaEscalation: boolean('via_escalation').default(false).notNull(),
    acknowledgedAt: time('acknowledged_at'),
  },
  (t) => [
    check(
      'alert_receipts_level_sent_check',
      sql`${t.levelSent} in ('L1', 'L2', 'L3')`,
    ),
    unique('alert_receipts_alert_user_unique').on(t.alertId, t.userId),
  ],
);

export const riskEscalations = pgTable(
  'risk_escalations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    riskItemId: uuid('risk_item_id')
      .notNull()
      .references(() => riskItems.id),
    level: text('level', { enum: levels }).notNull(),
    reason: text('reason', { enum: ['unhandled', 'impact'] }).notNull(),
    alertId: uuid('alert_id').references(() => alerts.id),
    createdAt: time('created_at').defaultNow().notNull(),
  },
  (t) => [
    check(
      'risk_escalations_level_check',
      sql`${t.level} in ('L1', 'L2', 'L3')`,
    ),
    check(
      'risk_escalations_reason_check',
      sql`${t.reason} in ('unhandled', 'impact')`,
    ),
    unique('risk_escalations_risk_level_unique').on(t.riskItemId, t.level),
  ],
);
