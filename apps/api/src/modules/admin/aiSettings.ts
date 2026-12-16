import { asc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { externalCallRuntime } from '../../core/agent/flags.js';
import { type Actor, authorize } from '../../core/authz.js';
import { runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { appSettings } from '../../core/schema.js';
import { lockSettingForUpdate } from '../../core/settings.js';
import { authedProcedure, router } from '../../core/trpc.js';
import { assertActiveUser } from '../org/service.js';

const booleanKeys = [
  'ai_enabled',
  'ai_feature_daily_summary',
  'ai_feature_weekly_summary',
  'ai_feature_capability_mining',
  'ai_feature_intake',
  'ai_feature_next_day',
  'ai_feature_record_assist',
  'ai_feature_record_auto_link',
  'ai_feature_qa',
  'ai_feature_risk_assist',
  'ai_feature_alerts',
];
const timeKeys = [
  'summary_time',
  'record_auto_link_time',
  'risk_scan_time',
  'weekly_summary_time',
  'next_day_time',
  'mining_time',
];
const highlightKeys = ['daily_highlight_limit', 'weekly_highlight_limit'];
const priceKeys = ['ai_price_input_per_m', 'ai_price_output_per_m'];
const positiveIntegerKeys = [
  'review_cycle_days',
  'qa_daily_token_quota',
  'risk_analysis_daily_limit',
  'risk_assist_daily_token_quota',
  'alert_due_workdays',
  'alert_dependency_workdays',
  'alert_escalation_l1_workdays',
  'alert_escalation_l2_workdays',
  'alert_daily_limit_per_user',
];
const keys = [
  ...highlightKeys,
  ...booleanKeys,
  ...timeKeys,
  ...positiveIntegerKeys,
  ...priceKeys,
  'alert_delivery',
  'inventory_deadline',
  'inventory_owner_id',
];
const adminOnly = async () => null;

export async function getAiSettings(q: Queryable, actor: Actor) {
  await authorize(q, actor, adminOnly);
  return q
    .select({
      id: appSettings.id,
      key: appSettings.key,
      value: appSettings.value,
      version: appSettings.version,
    })
    .from(appSettings)
    .where(inArray(appSettings.key, keys))
    .orderBy(asc(appSettings.key));
}

export async function setAiSetting(
  db: Db,
  actor: Actor,
  input: { key: string; value: string; version: number },
  key?: string,
) {
  await authorize(db, actor, adminOnly);
  return runCommand(
    db,
    { name: 'admin.aiSettings.set', actor, input, key },
    async (c) => {
      const actingAs = await authorize(c.tx, actor, adminOnly);
      const valid = highlightKeys.includes(input.key)
        ? /^(?:[1-9]|10)$/.test(input.value)
        : input.key === 'inventory_owner_id'
          ? z.uuid().safeParse(input.value).success
          : input.key === 'inventory_deadline'
            ? input.value === '' || z.iso.date().safeParse(input.value).success
            : booleanKeys.includes(input.key)
              ? input.value === 'true' || input.value === 'false'
              : timeKeys.includes(input.key)
                ? /^([01]\d|2[0-3]):[0-5]\d$/.test(input.value)
                : priceKeys.includes(input.key)
                  ? input.value === '' ||
                    /^\d+(?:\.\d{1,4})?$/.test(input.value)
                  : input.key === 'alert_delivery'
                    ? input.value === 'trial' || input.value === 'normal'
                    : positiveIntegerKeys.includes(input.key) &&
                      /^[1-9]\d*$/.test(input.value) &&
                      Number.isSafeInteger(Number(input.value));
      if (!valid) throw new AppError('VALIDATION', '配置项或配置值不正确');
      const before = await lockSettingForUpdate(c.tx, input, 'ai');
      if (input.key === 'inventory_owner_id')
        await assertActiveUser(c.tx, input.value);
      const now = new Date();
      async function saveSetting(
        row: typeof appSettings.$inferSelect,
        value: string,
      ) {
        const [saved] = await c.tx
          .update(appSettings)
          .set({
            value,
            version: sql`${appSettings.version} + 1`,
            updatedAt: now,
          })
          .where(eq(appSettings.id, row.id))
          .returning();
        if (!saved) throw new AppError('INVALID_STATE', '保存配置失败');
        await c.audit({
          action: 'admin.aiSettings.set',
          objectType: 'app_setting',
          objectId: row.id,
          actingAs,
          before: row,
          after: saved,
        });
        return saved;
      }
      const after = await saveSetting(before, input.value);
      if (
        before.key === 'ai_feature_alerts' &&
        before.value === 'false' &&
        after.value === 'true'
      ) {
        const [since] = await c.tx
          .select()
          .from(appSettings)
          .where(eq(appSettings.key, 'alerts_enabled_since'))
          .for('update');
        if (!since) throw new AppError('INVALID_STATE', '缺少告警启用时间配置');
        await saveSetting(since, now.toISOString());
      }
      return {
        id: after.id,
        key: after.key,
        value: after.value,
        version: after.version,
      };
    },
  );
}

export const aiSettingsRouter = router({
  get: authedProcedure.query(({ ctx }) => getAiSettings(ctx.db, ctx.actor)),
  runtime: authedProcedure.query(async ({ ctx }) => {
    await authorize(ctx.db, ctx.actor, adminOnly);
    return externalCallRuntime(ctx.db, process.env);
  }),
  set: authedProcedure
    .input(
      z
        .object({
          key: z.string().min(1).max(100),
          value: z.string().max(200),
          version: z.number().int().positive(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      setAiSetting(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
});
