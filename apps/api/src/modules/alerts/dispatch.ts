import { and, count, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { aiEnabled } from '../../core/agent/flags.js';
import { agentJobs } from '../../core/agent/schema.js';
import { addDays, todayInShanghai } from '../../core/calendar.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { auditEvents, notifications } from '../../core/schema.js';
import { getSetting } from '../../core/settings.js';
import { systemActor, withinWorkHours } from '../jobs/reminders.js';
import { users } from '../org/schema.js';
import { activeRecipientActors } from '../risks/service.js';
import { scopes } from '../scopes/schema.js';
import { workItems } from '../workitems/schema.js';
import { escalateAlerts, escalateRisks } from './escalation.js';
import {
  alertRecipients,
  canSeeAlertRules,
  rootOwnerOf,
} from './recipients.js';
import {
  type Alert,
  type AlertScenario,
  type AlertStage,
  alertReceipts,
  alerts,
} from './schema.js';

export const ALERT_SCAN_HOLD_MINUTES = 120;

const noticeKinds = [
  'alert.new',
  'alert.raised',
  'alert.escalated',
  'risk.escalated',
] as const;
export type AlertNotice = {
  recipientId: string;
  kind: (typeof noticeKinds)[number];
  objectType: 'alert' | 'risk_item';
  objectId: string;
  title: string;
  dedupeKey: string;
};

export function scenarioLabel(
  scenario: AlertScenario,
  stage: AlertStage | null,
): string {
  switch (scenario) {
    case 'key_node_schedule':
      return stage === 'overdue'
        ? '关键节点已逾期'
        : '关键节点临近截止，完成条件未满足';
    case 'acceptance_failed':
      return '交付物验收不通过';
    case 'dependency_stalled':
      return '前置依赖长时间未完成';
    case 'resource_unavailable':
      return '关键资源不可用';
    case 'root_decision':
      return '需要根负责人决策';
  }
}

export async function deliverAlertNotice(
  c: CommandContext,
  notice: AlertNotice,
  now: Date,
): Promise<'sent' | 'capped' | 'inactive'> {
  // 同一人的在职核对、额度计数和通知插入串行，告警与事项共用这把锁。
  const [active] = await c.tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, notice.recipientId), eq(users.status, 'active')))
    .for('no key update');
  if (!active) return 'inactive';
  const date = todayInShanghai(now);
  const limit = Number(await getSetting(c.tx, 'alert_daily_limit_per_user'));
  const [usage] = await c.tx
    .select({ total: count() })
    .from(notifications)
    .where(
      and(
        eq(notifications.recipientId, notice.recipientId),
        inArray(notifications.kind, noticeKinds),
        gte(notifications.createdAt, new Date(`${date}T00:00:00+08:00`)),
        lt(
          notifications.createdAt,
          new Date(`${addDays(date, 1)}T00:00:00+08:00`),
        ),
      ),
    );
  const capped = (usage?.total ?? 0) >= limit;
  const notification = {
    ...notice,
    ...(capped && {
      kind: 'alert.digest',
      title: '今天的告警通知已达上限，其余的请到告警页查看',
      dedupeKey: `alert:digest:${date}`,
    }),
    createdAt: now,
    updatedAt: now,
  };
  await c.notify([notification]);
  return capped ? 'capped' : 'sent';
}

async function recipients(q: Queryable, alert: Alert, trial: boolean) {
  if (!trial && alert.origin === 'rule')
    return alertRecipients(q, alert, alert.level);
  // 模型告警先核对全部 AI 依据。对象可能已移出范围，标题另按对象当前权限判断。
  const root =
    alert.origin === 'model'
      ? (await alertRecipients(q, alert, alert.level))[0]?.userId
      : await rootOwnerOf(q, alert.scopeId);
  if (!root) return [];
  const [actor] = await activeRecipientActors(q, new Set([root]));
  return actor
    ? [{ userId: root, canReadObject: await canSeeAlertRules(q, actor, alert) }]
    : [];
}

export async function recordAlertReceipt(
  c: CommandContext,
  before: typeof alertReceipts.$inferSelect | undefined,
  receipt: Pick<
    typeof alertReceipts.$inferInsert,
    | 'alertId'
    | 'userId'
    | 'notifiedAt'
    | 'capped'
    | 'levelSent'
    | 'viaEscalation'
  >,
  trial: boolean,
) {
  const change = { ...receipt, updatedAt: receipt.notifiedAt };
  const [after] = before
    ? await c.tx
        .update(alertReceipts)
        .set({ ...change, version: before.version + 1 })
        .where(eq(alertReceipts.id, before.id))
        .returning()
    : await c.tx
        .insert(alertReceipts)
        .values({ ...change, createdAt: receipt.notifiedAt })
        .returning();
  if (!after) throw new Error('未写入告警收件记录');
  await c.audit({
    action: 'job.alert_dispatch',
    objectType: 'alert_receipt',
    objectId: after.id,
    actingAs: 'self',
    before: before ?? null,
    after: { ...after, trial },
  });
}

export function waitsForScan(
  alert: Alert,
  receipts: ReadonlyArray<Pick<typeof alertReceipts.$inferSelect, 'levelSent'>>,
  now: Date,
) {
  if (alert.origin !== 'rule') return false;
  const cutoff = now.getTime() - ALERT_SCAN_HOLD_MINUTES * 60_000;
  if (!receipts.length && alert.createdAt.getTime() > cutoff) return true;
  // 当天升档单独从 raisedAt 起算，也涵盖尚无收件记录的旧告警。
  return (
    alert.raisedAt.getTime() > cutoff &&
    todayInShanghai(alert.raisedAt) === todayInShanghai(now) &&
    receipts.every((r) => r.levelSent < alert.baseLevel)
  );
}

async function dispatchOpenAlert(
  c: CommandContext,
  alert: Alert,
  objectTitle: string,
  now: Date,
  trial: boolean,
  scanPending: boolean,
) {
  const receipts = await c.tx
    .select()
    .from(alertReceipts)
    .where(eq(alertReceipts.alertId, alert.id));
  if (scanPending && waitsForScan(alert, receipts, now)) return;
  const byUser = new Map(receipts.map((r) => [r.userId, r]));
  const pending = (await recipients(c.tx, alert, trial)).filter(
    ({ userId }) => {
      const before = byUser.get(userId);
      return !before || before.levelSent < alert.level;
    },
  );
  if (!pending.length) return;
  // 已按试运行发过或计入上限的等级，切到正式后也不补发。等级提高后重新按等级表发送。
  const atLevel = receipts.filter((r) => r.levelSent === alert.level);
  if (!trial && atLevel.length) {
    const [trialEvent] = await c.tx
      .select({ id: auditEvents.id })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.objectType, 'alert_receipt'),
          inArray(
            auditEvents.objectId,
            atLevel.map((r) => r.id),
          ),
          eq(auditEvents.action, 'job.alert_dispatch'),
          sql`${auditEvents.after} @> ${JSON.stringify({ trial: true, levelSent: alert.level })}::jsonb`,
        ),
      )
      .limit(1);
    if (trialEvent) return;
  }
  for (const { userId, canReadObject } of pending) {
    const before = byUser.get(userId);
    const prefix = trial ? '（试运行）' : '';
    const title = canReadObject
      ? `${before ? '告警等级提高到' : '告警'} ${alert.level}：${objectTitle} ${scenarioLabel(alert.scenario, alert.stage)}`
      : `你负责的工作受一项 ${alert.level} 告警影响`;
    const result = await deliverAlertNotice(
      c,
      {
        recipientId: userId,
        kind: before ? 'alert.raised' : 'alert.new',
        objectType: 'alert',
        objectId: alert.id,
        title: prefix + title,
        dedupeKey: `alert:${alert.id}:level:${alert.level}`,
      },
      now,
    );
    if (result === 'inactive') continue;
    await recordAlertReceipt(
      c,
      before,
      {
        alertId: alert.id,
        userId,
        notifiedAt: now,
        levelSent: alert.level,
        capped: result === 'capped',
      },
      trial,
    );
  }
}

export async function dispatchAlerts(db: Db, now: Date): Promise<void> {
  await runCommand(
    db,
    {
      name: 'job.alert_dispatch',
      actor: systemActor,
      actorType: 'system',
      input: { now: now.toISOString() },
    },
    async (c) => {
      await c.tx.execute(
        sql`select pg_advisory_xact_lock(hashtext('alert-jobs'))`,
      );
      if (
        !(await withinWorkHours(c.tx, now)) ||
        !(await aiEnabled(c.tx, 'alerts'))
      )
        return;
      const trial = (await getSetting(c.tx, 'alert_delivery')) === 'trial';
      const date = todayInShanghai(now);
      const riskAssist = await aiEnabled(c.tx, 'risk_assist');
      const pending = riskAssist
        ? await c.tx
            .select({ scopeId: sql<string>`${agentJobs.params}->>'scopeId'` })
            .from(agentJobs)
            .where(
              and(
                eq(agentJobs.kind, 'ai_risk_scan'),
                inArray(agentJobs.status, ['queued', 'running']),
                sql`${agentJobs.params}->>'date' = ${date}`,
              ),
            )
        : [];
      const pendingScopes = new Set(pending.map((row) => row.scopeId));
      const open = await c.tx
        .select({
          alert: alerts,
          objectTitle: workItems.title,
          externalAiAllowed: scopes.externalAiAllowed,
        })
        .from(alerts)
        .innerJoin(workItems, eq(workItems.id, alerts.objectId))
        .innerJoin(scopes, eq(scopes.id, alerts.scopeId))
        .where(eq(alerts.state, 'open'))
        .orderBy(alerts.id)
        .for('update', { of: alerts });
      const pendingAlerts = new Set(
        open
          .filter(
            ({ alert, externalAiAllowed }) =>
              externalAiAllowed && pendingScopes.has(alert.scopeId),
          )
          .map(({ alert }) => alert.id),
      );
      await escalateAlerts(c, now, pendingAlerts);
      await escalateRisks(c, now);
      for (const { alert, objectTitle } of open) {
        await dispatchOpenAlert(
          c,
          alert,
          objectTitle,
          now,
          trial,
          pendingAlerts.has(alert.id),
        );
      }
    },
  );
}
