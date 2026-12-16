import { sql } from 'drizzle-orm';
import {
  check,
  date,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { modelText } from '../../core/agent/output.js';
import { agentRuns } from '../../core/agent/schema.js';

export const audienceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('scope'), id: z.uuid() }).strict(),
  z.object({ type: z.literal('group'), id: z.uuid() }).strict(),
  z.object({ type: z.literal('team') }).strict(),
]);
export type Audience = z.infer<typeof audienceSchema>;
export type SummaryItem = { text: string; citations: string[] };
export type PlanStatus = Pick<PlanCheck, 'planItemId' | 'title' | 'completed'>;
export type Highlight = SummaryItem & {
  why: string;
  planStatuses?: PlanStatus[];
};
export type RelatedSources = {
  recordIds?: string[];
  workItemIds: string[];
  scopeIds: string[];
  riskIds: string[];
};
export type ProgressGroup = SummaryItem & {
  planStatuses?: PlanStatus[];
  title: string;
  scopeId: string | null;
};
export type StillOpenItem = SummaryItem & { openSince: string };
export type DailyAiContent = {
  done?: SummaryItem[];
  highlights?: Highlight[];
  progress?: ProgressGroup[];
  blocked: SummaryItem[];
  stillOpen: StillOpenItem[];
  decisionsNeeded: SummaryItem[];
};
export type PlanCheck = {
  planItemId: string;
  title: string;
  ownerId: string;
  completed: boolean;
};
export type WeeklyAiContent = DailyAiContent & {
  nextWeek: SummaryItem[];
  planNotes: { planItemId: string; note: string }[];
};
const itemSchema = z.object({
  text: modelText(z.string().trim().min(1).max(4000)),
  citations: z.array(z.string()).max(100),
});
// 校验非空但保留模型原文，包括标点、换行和首尾空白。
const narrative = modelText(z.string().max(4000).regex(/\S/u));
// 模型的 openSince 不可信且不必提供；save 总是用数据库登记日期覆盖。
export const dailyContentSchema = z.object({
  highlights: z.array(itemSchema.extend({ text: narrative, why: narrative })),
  progress: z
    .array(
      itemSchema.extend({
        text: narrative,
        title: modelText(z.string().trim().min(1).max(400)),
        scopeId: z.string().min(1).nullable(),
      }),
    )
    .max(100),
  blocked: z.array(itemSchema).max(100),
  stillOpen: z
    .array(itemSchema.extend({ openSince: z.string().default('') }))
    .max(100),
  decisionsNeeded: z.array(itemSchema).max(100),
});
export const weeklyContentSchema = dailyContentSchema.extend({
  nextWeek: z.array(itemSchema).max(100),
  planNotes: z
    .array(
      z.object({
        planItemId: z.string(),
        note: modelText(z.string().trim().min(1).max(4000)),
      }),
    )
    .max(100),
});
export type AiSummaryView = {
  kind: 'daily' | 'weekly';
  audience: Audience;
  periodStart: string;
  periodEnd: string;
  version: number;
  content: DailyAiContent | WeeklyAiContent;
  planChecks?: PlanCheck[];
  missing: { userId: string; name: string }[];
  lateRecordIds: string[];
  excludedScopeCount: number;
  stale: boolean;
  generatedAt: string;
  state: 'ready' | 'paused' | 'failed' | 'none';
  citations: { id: string; href: string }[];
};
// 空受众 ID 用非空哨兵，使团队的唯一键也受数据库约束。
export const teamAudienceId = '00000000-0000-0000-0000-000000000000';
export function audienceId(audience: Audience) {
  return audience.type === 'team' ? teamAudienceId : audience.id;
}
export const agentSummaries = pgTable(
  'agent_summaries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    kind: text('kind', { enum: ['daily', 'weekly'] }).notNull(),
    audienceType: text('audience_type', {
      enum: ['scope', 'group', 'team'],
    }).notNull(),
    audienceId: uuid('audience_id').notNull(),
    periodStart: date('period_start', { mode: 'string' }).notNull(),
    periodEnd: date('period_end', { mode: 'string' }).notNull(),
    version: integer('version').notNull(),
    content: jsonb('content')
      .$type<
        (
          | Omit<DailyAiContent, 'highlights' | 'progress'>
          | Omit<WeeklyAiContent, 'highlights' | 'progress'>
        ) & {
          highlights?: (Highlight & { relatedSources?: RelatedSources })[];
          progress?: (ProgressGroup & {
            relatedSources?: RelatedSources;
            themeWithoutScopeName?: boolean;
          })[];
          signalFingerprint?: string;
          sourceScopeNames?: Record<string, string>;
        }
      >()
      .notNull(),
    planChecks: jsonb('plan_checks').$type<PlanCheck[]>().default([]).notNull(),
    sourceIds: jsonb('source_ids').$type<string[]>().notNull(),
    // 保留 PostgreSQL 微秒精度，避免刚生成就被误判过期。
    sourceMaxUpdatedAt: timestamp('source_max_updated_at', {
      withTimezone: true,
      mode: 'string',
    }),
    missing: jsonb('missing')
      .$type<{ userId: string; name: string }[]>()
      .notNull(),
    lateRecordIds: jsonb('late_record_ids').$type<string[]>().notNull(),
    excludedScopeCount: integer('excluded_scope_count').notNull(),
    runId: uuid('run_id')
      .notNull()
      .references(() => agentRuns.id),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex('agent_summaries_version_unique').on(
      t.kind,
      t.audienceType,
      t.audienceId,
      t.periodStart,
      t.version,
    ),
    check('agent_summaries_kind_check', sql`${t.kind} in ('daily', 'weekly')`),
    check(
      'agent_summaries_audience_check',
      sql`${t.audienceType} in ('scope', 'group', 'team') and ((${t.audienceType} = 'team') = (${t.audienceId} = ${teamAudienceId}::uuid))`,
    ),
    check(
      'agent_summaries_period_check',
      sql`${t.periodEnd} >= ${t.periodStart} and ${t.version} > 0`,
    ),
  ],
);
