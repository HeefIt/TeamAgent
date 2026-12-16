import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import pg from 'pg';
import { afterEach, expect, test, vi } from 'vitest';
import { nextWorkday } from '../../src/core/calendar.js';
import {
  appSettings,
  auditEvents,
  notifications,
} from '../../src/core/schema.js';
import { dispatchAlerts } from '../../src/modules/alerts/dispatch.js';
import {
  alertReceipts,
  alerts,
  riskEscalations,
} from '../../src/modules/alerts/schema.js';
import { dependencies } from '../../src/modules/dependencies/schema.js';
import { workdaysAfter } from '../../src/modules/riskAssist/sources.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
import { testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';

const alertIds: string[] = [];
const riskIds: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  const db = testDb();
  await db
    .update(alerts)
    .set({ state: 'resolved' })
    .where(inArray(alerts.id, alertIds.splice(0)));
  await db
    .update(riskItems)
    .set({
      status: 'closed',
      closeResult: '用例结束',
      deferredFrom: null,
      deferredUntil: null,
    })
    .where(inArray(riskItems.id, riskIds.splice(0)));
});

function setting(key: string, value: string) {
  return testDb()
    .update(appSettings)
    .set({ value })
    .where(eq(appSettings.key, key));
}

async function fixture() {
  const db = testDb();
  const date = await nextWorkday(db, '2026-12-08');
  const at = async (days: number) =>
    new Date(`${await workdaysAfter(db, date, days)}T10:00:00+08:00`);
  const now = await at(0);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  const since = new Date(now.getTime() - 1).toISOString();
  await setting('ai_enabled', 'true');
  await setting('ai_feature_alerts', 'true');
  await setting('alerts_enabled_since', since);
  await setting('alert_delivery', 'normal');
  await setting('alert_escalation_l2_workdays', '2');
  const root = await makeUser(db);
  const owner = await makeUser(db);
  const lead = await makeUser(db);
  const scope = await makeProject(db, { rootOwnerId: root.userId });
  const milestone = await makeWorkItem(db, {
    scopeId: scope.id,
    type: 'milestone',
    ownerId: lead.userId,
    acceptanceOwnerId: lead.userId,
  });
  const item = await makeWorkItem(db, {
    scopeId: scope.id,
    parentId: milestone.id,
    ownerId: owner.userId,
  });
  async function alert(values: Partial<typeof alerts.$inferInsert> = {}) {
    const id = randomUUID();
    await db.insert(alerts).values({
      id,
      scopeId: scope.id,
      objectId: item.id,
      origin: 'rule',
      scenario: 'key_node_schedule',
      stage: 'due',
      baseLevel: 'L1',
      level: 'L1',
      state: 'open',
      createdAt: now,
      raisedAt: now,
      ...values,
    });
    alertIds.push(id);
    return id;
  }
  async function risk(values: Partial<typeof riskItems.$inferInsert> = {}) {
    const id = randomUUID();
    await db.insert(riskItems).values({
      id,
      kind: 'risk',
      title: '虚构联调事项',
      handlerId: owner.userId,
      createdAt: now,
      ...values,
    });
    await db
      .insert(riskItemLinks)
      .values({ riskItemId: id, workItemId: item.id });
    riskIds.push(id);
    return id;
  }
  async function run(days: number) {
    const time = await at(days);
    vi.setSystemTime(time);
    await dispatchAlerts(db, time);
  }
  const notices = (id: string) =>
    db.select().from(notifications).where(eq(notifications.objectId, id));
  const marks = (id: string) =>
    db
      .select()
      .from(riskEscalations)
      .where(eq(riskEscalations.riskItemId, id))
      .orderBy(riskEscalations.level);
  const alertRow = async (id: string) =>
    (await db.select().from(alerts).where(eq(alerts.id, id)))[0];
  return {
    db,
    date,
    now,
    since,
    at,
    root,
    owner,
    lead,
    scope,
    milestone,
    item,
    alert,
    risk,
    run,
    notices,
    marks,
    alertRow,
  };
}

test('an unacknowledged L1 rule alert widens to milestone owners after 3 workdays, once', async () => {
  const f = await fixture();
  const id = await f.alert({ createdAt: new Date('2026-11-01T00:00:00Z') });
  await f.run(0);
  await f.run(2);
  expect((await f.alertRow(id))?.escalatedAt).toBeNull();
  await Promise.all([f.run(3), f.run(3)]);
  expect(await f.alertRow(id)).toMatchObject({
    level: 'L1',
    escalatedTo: 'L2',
    escalatedAt: await f.at(3),
  });
  expect(
    (await f.notices(id)).filter((n) => n.kind === 'alert.escalated'),
  ).toMatchObject([
    {
      recipientId: f.lead.userId,
      objectType: 'alert',
      dedupeKey: `alert:${id}:escalated`,
      title: `告警 L1 已 3 个工作日无人响应：${f.item.title} 关键节点临近截止，完成条件未满足`,
    },
  ]);
  const receipts = await f.db
    .select()
    .from(alertReceipts)
    .where(eq(alertReceipts.alertId, id));
  expect(receipts.find((r) => r.viaEscalation)).toMatchObject({
    userId: f.lead.userId,
    levelSent: 'L1',
    capped: false,
  });
  await f.db.update(alerts).set({ level: 'L2' }).where(eq(alerts.id, id));
  await f.run(4);
  expect(
    (await f.notices(id))
      .filter((n) => n.kind === 'alert.raised')
      .map((n) => n.recipientId)
      .sort(),
  ).toEqual([f.owner.userId, f.lead.userId].sort());
});

test('an L2 rule alert widens to the root owner after 2 workdays', async () => {
  const f = await fixture();
  const id = await f.alert({ level: 'L2' });
  await f.run(0);
  // 后加入的收件人不能延后整条告警的等待起点。
  const later = await f.at(1);
  await f.db
    .update(alertReceipts)
    .set({ createdAt: later, notifiedAt: later })
    .where(eq(alertReceipts.userId, f.lead.userId));
  await f.run(1);
  expect((await f.alertRow(id))?.escalatedTo).toBeNull();
  await f.run(2);
  expect((await f.alertRow(id))?.escalatedTo).toBe('L3');
  expect(
    (await f.notices(id)).filter((n) => n.kind === 'alert.escalated'),
  ).toMatchObject([
    {
      recipientId: f.root.userId,
      title: `告警 L2 已 2 个工作日无人响应：${f.item.title} 关键节点临近截止，完成条件未满足`,
    },
  ]);
});

test('raising L1 to L2 keeps the first notification as the escalation start', async () => {
  const f = await fixture();
  const id = await f.alert();
  await f.run(0);
  await f.db.update(alerts).set({ level: 'L2' }).where(eq(alerts.id, id));
  await f.run(1);
  expect((await f.alertRow(id))?.escalatedAt).toBeNull();
  expect(
    (await f.notices(id)).filter((n) => n.kind === 'alert.raised'),
  ).toMatchObject([{ recipientId: f.owner.userId, createdAt: await f.at(1) }]);
  await f.run(2);
  expect(
    (await f.notices(id)).filter((n) => n.kind === 'alert.escalated'),
  ).toMatchObject([{ recipientId: f.root.userId, createdAt: await f.at(2) }]);
});

test('a 365-workday wait skips calendar traversal and allows new alerts through', async () => {
  const f = await fixture();
  await setting('alert_escalation_l2_workdays', '365');
  const previous = await f.alert({ level: 'L2' });
  await f.run(0);
  const risk = await f.risk({ level: 'L2' });
  const tomorrow = await f.at(1);
  const other = await makeWorkItem(f.db, {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
  });
  const fresh = await f.alert({
    objectId: other.id,
    createdAt: tomorrow,
    raisedAt: tomorrow,
  });
  vi.setSystemTime(tomorrow);
  const queries = vi.spyOn(pg.Client.prototype, 'query');
  try {
    await dispatchAlerts(f.db, tomorrow);
    const calendarReads = queries.mock.calls.filter(([input]) => {
      const query: unknown = input;
      const text =
        typeof query === 'string' ? query : (query as { text: string }).text;
      return /from "(work_calendar|calendar_exceptions)"/.test(text);
    });
    // 当天是否上班最多查两张日历表。刚通知的告警和刚登记的事项都无需逐日推算。
    expect(calendarReads.length).toBeLessThanOrEqual(2);
  } finally {
    queries.mockRestore();
  }
  expect((await f.alertRow(previous))?.escalatedAt).toBeNull();
  expect(await f.marks(risk)).toEqual([]);
  expect(await f.notices(fresh)).toMatchObject([
    { kind: 'alert.new', recipientId: f.owner.userId },
  ]);
});

test('one acknowledgement or a registration stops the escalation', async () => {
  const f = await fixture();
  const ack = await f.alert({ level: 'L2' });
  const registered = await f.alert({
    scenario: 'acceptance_failed',
    stage: null,
  });
  await f.run(0);
  await f.db
    .update(alertReceipts)
    .set({ acknowledgedAt: f.now })
    .where(eq(alertReceipts.userId, f.lead.userId));
  await f.db
    .update(alerts)
    .set({ state: 'registered', riskItemId: await f.risk() })
    .where(eq(alerts.id, registered));
  await f.run(3);
  for (const id of [ack, registered]) {
    expect((await f.alertRow(id))?.escalatedAt).toBeNull();
    expect(
      (await f.notices(id)).filter((n) => n.kind === 'alert.escalated'),
    ).toEqual([]);
  }
});

test('model alerts never escalate; trial mode records the mark without sending', async () => {
  const f = await fixture();
  await setting('alert_delivery', 'trial');
  const model = await f.alert({
    origin: 'model',
    scenario: 'root_decision',
    stage: null,
    content: {},
    aiSourceIds: [f.item.id],
  });
  const rule = await f.alert();
  await f.run(0);
  await f.run(3);
  await setting('alert_delivery', 'normal');
  await f.run(4);
  expect((await f.alertRow(rule))?.escalatedTo).toBe('L2');
  expect((await f.alertRow(model))?.escalatedTo).toBeNull();
  for (const id of [model, rule])
    expect(await f.notices(id)).toMatchObject([
      { kind: 'alert.new', recipientId: f.root.userId },
    ]);
});

test('normal escalation can update a capped trial recipient without replaying that level', async () => {
  const f = await fixture();
  await setting('alert_delivery', 'trial');
  const id = await f.alert({ level: 'L2' });
  await f.run(0);
  await setting('alert_delivery', 'normal');
  const due = await f.at(2);
  await f.db.insert(notifications).values(
    Array.from({ length: 5 }, () => ({
      recipientId: f.root.userId,
      title: '虚构事项升级',
      kind: 'risk.escalated',
      dedupeKey: randomUUID(),
      createdAt: due,
    })),
  );
  await f.run(2);
  expect(
    await f.db
      .select()
      .from(alertReceipts)
      .where(eq(alertReceipts.alertId, id)),
  ).toMatchObject([
    {
      userId: f.root.userId,
      viaEscalation: true,
      levelSent: 'L2',
      capped: true,
      notifiedAt: due,
    },
  ]);
  await f.run(3);
  expect((await f.notices(id)).map((n) => n.kind).sort()).toEqual([
    'alert.digest',
    'alert.new',
  ]);
});

test('an open L1 risk registered after the switch was turned on widens after 3 workdays; one registered before does not', async () => {
  const f = await fixture();
  const old = await f.risk({ createdAt: new Date(f.now.getTime() - 1000) });
  const boundary = await f.risk({ createdAt: new Date(f.since) });
  const id = await f.risk();
  await f.run(2);
  expect(await f.marks(id)).toEqual([]);
  await setting('alerts_enabled_since', '');
  await f.run(3);
  expect(await f.marks(id)).toEqual([]);
  await setting('alerts_enabled_since', f.since);
  await f.run(3);
  expect(await f.marks(id)).toMatchObject([
    { level: 'L1', reason: 'unhandled', alertId: null },
  ]);
  expect(await f.notices(id)).toMatchObject([
    {
      recipientId: f.lead.userId,
      objectType: 'risk_item',
      kind: 'risk.escalated',
      dedupeKey: `risk:${id}:escalated:L1`,
      title: 'L1 事项已 3 个工作日未处理：虚构联调事项',
    },
  ]);
  for (const excluded of [old, boundary]) {
    expect(await f.marks(excluded)).toEqual([]);
    expect(await f.notices(excluded)).toEqual([]);
  }
});

test('in_progress, deferred and closed risks do not escalate; L3 never escalates', async () => {
  const f = await fixture();
  const pending = await f.risk({ status: 'in_progress' });
  const excluded = [
    await f.risk({
      status: 'deferred',
      deferredFrom: 'open',
      deferredUntil: f.date,
    }),
    await f.risk({ status: 'closed', closeResult: '已解决' }),
    await f.risk({ level: 'L3' }),
  ];
  await f.run(3);
  for (const id of [pending, ...excluded])
    expect(await f.marks(id)).toEqual([]);
  const alertId = await f.alert({ raisedAt: await f.at(3) });
  await f.run(3);
  expect(await f.marks(pending)).toMatchObject([{ reason: 'impact', alertId }]);
  for (const id of excluded) expect(await f.marks(id)).toEqual([]);
});

test('a risk whose linked milestone alert moves to overdue escalates for impact even when the risk came from that alert', async () => {
  const f = await fixture();
  const alertId = await f.alert({ objectId: f.milestone.id });
  const risk = await f.risk({ source: 'agent_alert', sourceId: alertId });
  await f.db
    .update(alerts)
    .set({ state: 'registered', riskItemId: risk })
    .where(eq(alerts.id, alertId));
  await f.run(0);
  expect(await f.marks(risk)).toEqual([]);
  await f.db
    .update(alerts)
    .set({ stage: 'overdue', level: 'L2', raisedAt: await f.at(1) })
    .where(eq(alerts.id, alertId));
  await f.run(1);
  expect(await f.marks(risk)).toMatchObject([
    { level: 'L1', reason: 'impact', alertId },
  ]);
  expect(await f.notices(risk)).toMatchObject([
    { title: 'L1 事项影响扩大：虚构联调事项', recipientId: f.lead.userId },
  ]);
  expect(await f.notices(alertId)).toEqual([]);
});

test('a risk escalates at most once per level and again after its handler raises the level', async () => {
  const f = await fixture();
  const id = await f.risk();
  await Promise.all([f.run(3), f.run(3)]);
  expect(await f.marks(id)).toMatchObject([{ level: 'L1' }]);
  const changedAt = await f.at(4);
  await f.db.update(riskItems).set({ level: 'L2' }).where(eq(riskItems.id, id));
  await f.db.insert(auditEvents).values(
    [f.now, changedAt].map((createdAt) => ({
      actorType: 'user' as const,
      actorId: f.owner.userId,
      objectType: 'risk_item',
      objectId: id,
      action: 'risk.setLevel',
      createdAt,
    })),
  );
  await setting('alerts_enabled_since', (await f.at(1)).toISOString());
  await setting('alert_escalation_l2_workdays', '1');
  await f.run(4);
  expect(await f.marks(id)).toHaveLength(1);
  await f.run(5);
  await f.run(6);
  expect(await f.marks(id)).toMatchObject([{ level: 'L1' }, { level: 'L2' }]);
  expect(
    (await f.notices(id)).filter((n) => n.recipientId === f.root.userId),
  ).toMatchObject([
    {
      title: 'L2 事项已 1 个工作日未处理：虚构联调事项',
      dedupeKey: `risk:${id}:escalated:L2`,
    },
  ]);
});

test('a recipient who cannot read the risk gets the generic sentence', async () => {
  const f = await fixture();
  const other = await makeUser(f.db);
  const scope = await makeProject(f.db, { rootOwnerId: other.userId });
  const downstream = await makeWorkItem(f.db, {
    scopeId: scope.id,
    ownerId: other.userId,
  });
  await f.db.insert(dependencies).values({
    upstreamId: f.item.id,
    downstreamId: downstream.id,
    createdBy: f.root.userId,
    state: 'unmet',
  });
  const id = await f.risk({ level: 'L2' });
  await f.run(2);
  expect(
    (await f.notices(id)).find((n) => n.recipientId === other.userId)?.title,
  ).toBe('你的项目受一项 L2 事项影响');
});

test('normal risk escalation excludes the handler who owns the parent milestone', async () => {
  const f = await fixture();
  const id = await f.risk({ handlerId: f.lead.userId });
  await f.run(3);
  expect(await f.marks(id)).toMatchObject([
    { level: 'L1', reason: 'unhandled' },
  ]);
  expect(await f.notices(id)).toEqual([]);
});

test('trial risk escalation sends once to each linked root owner except the handler', async () => {
  const f = await fixture();
  await setting('alert_delivery', 'trial');
  const other = await makeUser(f.db);
  const scope = await makeProject(f.db, { rootOwnerId: other.userId });
  const id = await f.risk({ handlerId: f.root.userId });
  await f.db
    .insert(riskItemLinks)
    .values(
      [scope.id, f.scope.id].map((scopeId) => ({ riskItemId: id, scopeId })),
    );
  await f.run(3);
  expect(
    (await f.notices(id)).map((n) => [n.recipientId, n.title]).sort(),
  ).toEqual(
    [other]
      .map((actor) => [
        actor.userId,
        '（试运行）L1 事项已 3 个工作日未处理：虚构联调事项',
      ])
      .sort(),
  );
});

test('trial risk escalation only records the mark when the sole root handles the risk', async () => {
  const f = await fixture();
  await setting('alert_delivery', 'trial');
  const id = await f.risk({ handlerId: f.root.userId });
  await f.run(3);
  expect(await f.marks(id)).toMatchObject([
    { level: 'L1', reason: 'unhandled' },
  ]);
  expect(await f.notices(id)).toEqual([]);
});
