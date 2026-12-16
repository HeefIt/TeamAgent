import { and, desc, eq, inArray, isNull, notExists, sql } from 'drizzle-orm';
import { todayInShanghai } from '../../core/calendar.js';
import type { CommandContext } from '../../core/command.js';
import type { Queryable } from '../../core/db.js';
import { auditEvents } from '../../core/schema.js';
import { getSetting } from '../../core/settings.js';
import { workdaysAfter } from '../riskAssist/sources.js';
import { canReadRisk } from '../risks/rules.js';
import { riskItems } from '../risks/schema.js';
import {
  activeRecipientActors,
  ancestry,
  levelRecipientIds,
  linksFor,
  readable,
} from '../risks/service.js';
import { workItems } from '../workitems/schema.js';
import {
  deliverAlertNotice,
  recordAlertReceipt,
  scenarioLabel,
  waitsForScan,
} from './dispatch.js';
import { alertRecipients, rootOwnerOf } from './recipients.js';
import {
  type Alert,
  alertReceipts,
  alerts,
  maxLevel,
  riskEscalations,
} from './schema.js';

const nextLevel = { L1: 'L2', L2: 'L3' } as const;
async function waitDays(q: Queryable, level: keyof typeof nextLevel) {
  return Number(
    await getSetting(q, `alert_escalation_${level.toLowerCase()}_workdays`),
  );
}

async function isDue(q: Queryable, start: Date, days: number, now: Date) {
  const startDate = todayInShanghai(start);
  const today = todayInShanghai(now);
  const elapsedDays = (Date.parse(today) - Date.parse(startDate)) / 86_400_000;
  if (elapsedDays < days) return false;
  return today >= (await workdaysAfter(q, startDate, days));
}

async function sendAlertEscalation(
  c: CommandContext,
  alert: Alert,
  to: 'L2' | 'L3',
  objectTitle: string,
  receipts: (typeof alertReceipts.$inferSelect)[],
  days: number,
  now: Date,
) {
  const current = new Set(
    (await alertRecipients(c.tx, alert, alert.level)).map((r) => r.userId),
  );
  for (const { userId, canReadObject } of await alertRecipients(
    c.tx,
    alert,
    to,
  )) {
    if (current.has(userId)) continue;
    const title = canReadObject
      ? `告警 ${alert.level} 已 ${days} 个工作日无人响应：${objectTitle} ${scenarioLabel(alert.scenario, alert.stage)}`
      : `你负责的工作受一项 ${alert.level} 告警影响`;
    const result = await deliverAlertNotice(
      c,
      {
        recipientId: userId,
        kind: 'alert.escalated',
        objectType: 'alert',
        objectId: alert.id,
        title,
        dedupeKey: `alert:${alert.id}:escalated`,
      },
      now,
    );
    if (result === 'inactive') continue;
    const before = receipts.find((r) => r.userId === userId);
    await recordAlertReceipt(
      c,
      before,
      {
        alertId: alert.id,
        userId,
        notifiedAt: now,
        capped: result === 'capped',
        viaEscalation: true,
        levelSent: before
          ? maxLevel(before.levelSent, alert.level)
          : alert.level,
      },
      false,
    );
  }
}

export async function escalateAlerts(
  c: CommandContext,
  now: Date,
  pendingAlerts: ReadonlySet<string>,
): Promise<void> {
  const trial = (await getSetting(c.tx, 'alert_delivery')) === 'trial';
  const candidates = await c.tx
    .select({ alert: alerts, objectTitle: workItems.title })
    .from(alerts)
    .innerJoin(workItems, eq(workItems.id, alerts.objectId))
    .where(
      and(
        eq(alerts.origin, 'rule'),
        eq(alerts.state, 'open'),
        inArray(alerts.level, ['L1', 'L2']),
        isNull(alerts.escalatedAt),
      ),
    )
    .orderBy(alerts.id)
    .for('update', { of: alerts });
  for (const { alert, objectTitle } of candidates) {
    if (alert.level === 'L3') continue;
    const receipts = await c.tx
      .select()
      .from(alertReceipts)
      .where(eq(alertReceipts.alertId, alert.id))
      .orderBy(alertReceipts.createdAt);
    const first = receipts[0];
    if (!first || receipts.some((r) => r.acknowledgedAt)) continue;
    if (pendingAlerts.has(alert.id) && waitsForScan(alert, receipts, now))
      continue;
    const days = await waitDays(c.tx, alert.level);
    if (!(await isDue(c.tx, first.createdAt, days, now))) continue;
    const to = nextLevel[alert.level];
    if (!trial)
      await sendAlertEscalation(c, alert, to, objectTitle, receipts, days, now);
    const mark = { escalatedAt: now, escalatedTo: to };
    await c.tx
      .update(alerts)
      .set({ ...mark, updatedAt: now, version: alert.version + 1 })
      .where(eq(alerts.id, alert.id));
    await c.audit({
      action: 'job.alert_dispatch',
      objectType: 'alert',
      objectId: alert.id,
      actingAs: 'self',
      before: {
        escalatedAt: alert.escalatedAt,
        escalatedTo: alert.escalatedTo,
      },
      after: mark,
    });
  }
}

type RiskLinks = Awaited<ReturnType<typeof linksFor>>;

async function impactAlert(q: Queryable, links: RiskLinks, baseline: string) {
  const itemIds = links.flatMap((link) =>
    link.workItemId ? [link.workItemId] : [],
  );
  if (!itemIds.length) return;
  const ancestors = await ancestry(q, itemIds);
  const [impact] = await q
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.origin, 'rule'),
        inArray(alerts.state, ['open', 'registered']),
        inArray(
          alerts.objectId,
          ancestors.map((a) => a.id),
        ),
        sql`${alerts.raisedAt} > ${baseline}::timestamptz`,
      ),
    )
    .orderBy(desc(alerts.raisedAt), alerts.id)
    .limit(1);
  return impact;
}

async function riskEscalationRecipients(
  q: Queryable,
  links: RiskLinks,
  level: keyof typeof nextLevel,
  handlerId: string,
  trial: boolean,
) {
  if (trial) {
    const roots = new Set<string>();
    for (const scopeId of new Set(links.map((l) => l.scopeId)))
      roots.add(await rootOwnerOf(q, scopeId));
    roots.delete(handlerId);
    return activeRecipientActors(q, roots);
  }
  const ids = await levelRecipientIds(q, links, nextLevel[level]);
  for (const id of await levelRecipientIds(q, links, level)) ids.delete(id);
  ids.delete(handlerId);
  return activeRecipientActors(q, ids);
}

export async function escalateRisks(
  c: CommandContext,
  now: Date,
): Promise<void> {
  const since = await getSetting(c.tx, 'alerts_enabled_since');
  if (!since) return;
  const trial = (await getSetting(c.tx, 'alert_delivery')) === 'trial';
  const lastChange = c.tx
    .select({ at: sql`max(${auditEvents.createdAt})` })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.objectType, 'risk_item'),
        eq(auditEvents.objectId, riskItems.id),
        eq(auditEvents.action, 'risk.setLevel'),
      ),
    );
  const baseline = sql`greatest(${riskItems.createdAt}, (${lastChange}))`;
  const marked = c.tx
    .select({ id: riskEscalations.id })
    .from(riskEscalations)
    .where(
      and(
        eq(riskEscalations.riskItemId, riskItems.id),
        eq(riskEscalations.level, riskItems.level),
      ),
    );
  // 在数据库里比较完整时间戳；仅计算工作日时转为上海日期。
  const candidates = await c.tx
    .select({
      id: riskItems.id,
      version: riskItems.version,
      baseline: sql<string>`${baseline}::text`,
    })
    .from(riskItems)
    .where(
      and(
        inArray(riskItems.level, ['L1', 'L2']),
        inArray(riskItems.status, ['open', 'in_progress']),
        sql`${baseline} > ${since}::timestamptz`,
        notExists(marked),
      ),
    )
    .orderBy(riskItems.id);
  for (const candidate of candidates) {
    // 用户在筛选后处理或调级时，旧基准随版本失效，留到下一轮按新状态判断。
    const [risk] = await c.tx
      .select()
      .from(riskItems)
      .where(
        and(
          eq(riskItems.id, candidate.id),
          eq(riskItems.version, candidate.version),
        ),
      )
      .for('no key update');
    if (!risk || risk.level === 'L3') continue;
    const links = await linksFor(c.tx, risk.id);
    const impact = await impactAlert(c.tx, links, candidate.baseline);
    const days = await waitDays(c.tx, risk.level);
    if (
      !impact &&
      (risk.status !== 'open' ||
        !(await isDue(c.tx, new Date(candidate.baseline), days, now)))
    )
      continue;
    const reason = impact ? 'impact' : 'unhandled';
    const [mark] = await c.tx
      .insert(riskEscalations)
      .values({
        riskItemId: risk.id,
        level: risk.level,
        alertId: impact?.id,
        reason,
        createdAt: now,
      })
      .onConflictDoNothing({
        target: [riskEscalations.riskItemId, riskEscalations.level],
      })
      .returning();
    if (!mark) continue;
    await c.audit({
      action: 'job.alert_dispatch',
      objectType: 'risk_escalation',
      objectId: mark.id,
      actingAs: 'self',
      before: null,
      after: mark,
    });
    const detail = impact
      ? `${risk.level} 事项影响扩大：${risk.title}`
      : `${risk.level} 事项已 ${days} 个工作日未处理：${risk.title}`;
    for (const actor of await riskEscalationRecipients(
      c.tx,
      links,
      risk.level,
      risk.handlerId,
      trial,
    )) {
      const title = (await readable(c.tx, actor, canReadRisk(risk.id)))
        ? detail
        : `你的项目受一项 ${risk.level} 事项影响`;
      await deliverAlertNotice(
        c,
        {
          recipientId: actor.userId,
          kind: 'risk.escalated',
          objectType: 'risk_item',
          objectId: risk.id,
          title: (trial ? '（试运行）' : '') + title,
          dedupeKey: `risk:${risk.id}:escalated:${risk.level}`,
        },
        now,
      );
    }
  }
}
