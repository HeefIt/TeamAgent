import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterEach, expect, test, vi } from 'vitest';
import { agentJobs } from '../../src/core/agent/schema.js';
import { nextWorkday } from '../../src/core/calendar.js';
import { runCommand } from '../../src/core/command.js';
import {
  appSettings,
  auditEvents,
  notifications,
} from '../../src/core/schema.js';
import { runAlertRules } from '../../src/modules/alerts/ruleJob.js';
import { alertReceipts, alerts } from '../../src/modules/alerts/schema.js';
import { dependencies } from '../../src/modules/dependencies/schema.js';
import { jobDefinitions } from '../../src/modules/jobs/definitions.js';
import { systemActor } from '../../src/modules/jobs/reminders.js';
import { users } from '../../src/modules/org/schema.js';
import { scopes } from '../../src/modules/scopes/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';

const scopeIds: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  if (scopeIds.length)
    await testDb()
      .update(alerts)
      .set({ state: 'resolved' })
      .where(inArray(alerts.scopeId, scopeIds.splice(0)));
});

function job() {
  const definition = jobDefinitions.find((j) => j.name === 'alert_dispatch');
  if (!definition) throw new Error('应注册 alert_dispatch');
  return definition;
}

async function setting(key: string, value: string) {
  await testDb()
    .update(appSettings)
    .set({ value })
    .where(eq(appSettings.key, key));
}

async function fixture() {
  const db = testDb();
  const date = await nextWorkday(db, '2026-12-05');
  const now = new Date(`${date}T10:00:00+08:00`);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  const root = await makeUser(db);
  const owner = await makeUser(db);
  const scope = await makeProject(db, {
    rootOwnerId: root.userId,
    externalAiAllowed: true,
  });
  scopeIds.push(scope.id);
  const item = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
  });
  await db
    .update(appSettings)
    .set({ value: 'true' })
    .where(
      inArray(appSettings.key, [
        'ai_enabled',
        'ai_feature_alerts',
        'ai_feature_risk_assist',
      ]),
    );
  await setting('alert_delivery', 'trial');
  await setting('alert_daily_limit_per_user', '5');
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
      raisedAt: values.createdAt ?? now,
      ...values,
    });
    return id;
  }
  async function scan(scopeId = scope.id, scanDate = date) {
    const id = randomUUID();
    await db.insert(agentJobs).values({
      id,
      feature: 'risk_assist',
      kind: 'ai_risk_scan',
      params: { scopeId, date: scanDate },
    });
    return id;
  }
  const notices = (id: string) =>
    db.select().from(notifications).where(eq(notifications.objectId, id));
  const receipts = (id: string) =>
    db.select().from(alertReceipts).where(eq(alertReceipts.alertId, id));
  const run = (at = now) => job().run(db, at);
  return {
    db,
    date,
    now,
    root,
    owner,
    scope,
    item,
    alert,
    scan,
    notices,
    receipts,
    run,
  };
}

test('a new rule alert waits for the scope scan of the day and goes out once the scan finishes', async () => {
  const f = await fixture();
  const alert = await f.alert();
  const scan = await f.scan();
  await f.scan(randomUUID());
  await f.scan(f.scope.id, '2026-12-03');
  for (const status of ['queued', 'running', 'done'] as const) {
    await f.db.update(agentJobs).set({ status }).where(eq(agentJobs.id, scan));
    await f.run();
    const count = status === 'done' ? 1 : 0;
    expect(await f.notices(alert)).toHaveLength(count);
    expect(await f.receipts(alert)).toHaveLength(count);
  }
});

test('a new rule alert goes out at base level after 120 minutes if the scan is still queued', async () => {
  const f = await fixture();
  const alert = await f.alert({
    createdAt: new Date(f.now.getTime() - 120 * 60_000 + 1),
  });
  await f.scan();
  await f.run();
  expect(await f.receipts(alert)).toEqual([]);
  await f.run(new Date(f.now.getTime() + 1));
  expect(await f.receipts(alert)).toMatchObject([
    { levelSent: 'L1', capped: false },
  ]);
  expect(await f.notices(alert)).toMatchObject([{ kind: 'alert.new' }]);
});

test('there is no wait when risk assist is off or the scope disallows outbound AI', async () => {
  const f = await fixture();
  await f.scan();
  await setting('ai_feature_risk_assist', 'false');
  const first = await f.alert();
  await f.run();
  expect(await f.notices(first)).toHaveLength(1);
  await setting('ai_feature_risk_assist', 'true');
  await f.db
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.scope.id));
  const second = await f.alert({ scenario: 'dependency_stalled', stage: null });
  await f.run();
  expect(await f.notices(second)).toHaveLength(1);
});

test('trial mode sends rule alerts to the root owner only; normal mode follows the level table', async () => {
  const f = await fixture();
  const first = await f.alert();
  await f.run();
  expect(await f.notices(first)).toMatchObject([
    {
      recipientId: f.root.userId,
      title: `（试运行）告警 L1：${f.item.title} 关键节点临近截止，完成条件未满足`,
    },
  ]);
  await setting('alert_delivery', 'normal');
  const second = await f.alert({
    scenario: 'acceptance_failed',
    stage: null,
    baseLevel: 'L2',
    level: 'L2',
  });
  await f.run();
  expect(await f.notices(second)).toMatchObject([
    {
      recipientId: f.owner.userId,
      title: `告警 L2：${f.item.title} 交付物验收不通过`,
    },
  ]);
  expect(await f.notices(first)).toHaveLength(1);
});

test('a raised level re-notifies everyone at the new level, including earlier recipients, with the raised title', async () => {
  const f = await fixture();
  await setting('alert_delivery', 'normal');
  const alert = await f.alert();
  await f.run();
  await f.scan();
  await f.db
    .update(alerts)
    .set({ level: 'L3', stage: 'overdue' })
    .where(eq(alerts.id, alert));
  const later = new Date(f.now.getTime() + 3600_000);
  await f.run(later);
  const rows = (await f.notices(alert)).filter(
    (n) => n.dedupeKey === `alert:${alert}:level:L3`,
  );
  expect(rows).toHaveLength(2);
  expect(rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        recipientId: f.owner.userId,
        kind: 'alert.raised',
        title: `告警等级提高到 L3：${f.item.title} 关键节点已逾期`,
      }),
      expect.objectContaining({
        recipientId: f.root.userId,
        kind: 'alert.new',
        title: `告警 L3：${f.item.title} 关键节点已逾期`,
      }),
    ]),
  );
  expect(await f.receipts(alert)).toMatchObject([
    { levelSent: 'L3', notifiedAt: later },
    { levelSent: 'L3', notifiedAt: later },
  ]);
});

test.each(['sent', 'capped'] as const)(
  'normal L1 → trial L2 (%s) → normal L2 sends nothing until normal L3',
  async (trialResult) => {
    const f = await fixture();
    await setting('alert_delivery', 'normal');
    const id = await f.alert();
    await f.run();
    expect(await f.notices(id)).toMatchObject([
      { recipientId: f.owner.userId, dedupeKey: `alert:${id}:level:L1` },
    ]);

    await setting('alert_delivery', 'trial');
    if (trialResult === 'capped') {
      await f.db.insert(notifications).values(
        Array.from({ length: 5 }, () => ({
          recipientId: f.root.userId,
          kind: 'risk.escalated',
          title: '虚构事项升级',
          dedupeKey: randomUUID(),
          createdAt: f.now,
        })),
      );
    }
    await f.db.update(alerts).set({ level: 'L2' }).where(eq(alerts.id, id));
    await f.run();
    const notices = await f.notices(id);
    const receipts = await f.receipts(id);
    expect(notices).toHaveLength(2);
    expect(notices.find((n) => n.recipientId === f.root.userId)).toMatchObject({
      kind: trialResult === 'capped' ? 'alert.digest' : 'alert.new',
    });
    expect(receipts).toHaveLength(2);
    expect(receipts.find((r) => r.userId === f.root.userId)).toMatchObject({
      levelSent: 'L2',
      capped: trialResult === 'capped',
    });
    expect(receipts.find((r) => r.userId === f.owner.userId)?.levelSent).toBe(
      'L1',
    );

    await setting('alert_delivery', 'normal');
    await f.run();
    expect(new Set(await f.notices(id))).toEqual(new Set(notices));
    expect(new Set(await f.receipts(id))).toEqual(new Set(receipts));

    const tomorrow = await nextWorkday(f.db, f.date);
    const next = new Date(`${tomorrow}T10:00:00+08:00`);
    await f.db.update(alerts).set({ level: 'L3' }).where(eq(alerts.id, id));
    await f.run(next);
    const raised = (await f.notices(id)).filter(
      (n) => n.dedupeKey === `alert:${id}:level:L3`,
    );
    expect(new Set(raised.map((n) => [n.recipientId, n.kind]))).toEqual(
      new Set([
        [f.owner.userId, 'alert.raised'],
        [f.root.userId, 'alert.raised'],
      ]),
    );
    expect(await f.receipts(id)).toMatchObject([
      { levelSent: 'L3', capped: false, notifiedAt: next },
      { levelSent: 'L3', capped: false, notifiedAt: next },
    ]);
  },
);

test('rerunning the dispatch sends nothing new', async () => {
  const f = await fixture();
  const alert = await f.alert();
  await Promise.all([f.run(), f.run()]);
  const before = await f.receipts(alert);
  expect(before).toHaveLength(1);
  const [receipt] = before;
  if (!receipt) throw new Error('缺少告警收件记录');
  await f.run(new Date(f.now.getTime() + 3600_000));
  expect(await f.receipts(alert)).toEqual(before);
  expect(await f.notices(alert)).toMatchObject([
    { dedupeKey: `alert:${alert}:level:L1` },
  ]);
  expect(
    await f.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, receipt.id)),
  ).toMatchObject([{ actorType: 'system', before: null }]);
});

test('the sixth alert notice of the day is capped and produces one digest; the next day counts from zero', async () => {
  const f = await fixture();
  const midnight = new Date(`${f.date}T00:00:00+08:00`);
  for (const [kind, createdAt] of [
    ['alert.new', midnight],
    ['alert.raised', midnight],
    ['alert.escalated', midnight],
    ['risk.escalated', midnight],
    ['reminder', midnight],
    ['alert.digest', midnight],
    ['alert.new', new Date(midnight.getTime() - 1)],
  ] as const) {
    await f.db.insert(notifications).values({
      recipientId: f.root.userId,
      kind,
      createdAt,
      title: '虚构通知',
      dedupeKey: randomUUID(),
    });
  }
  const fifth = await f.alert();
  await f.run();
  expect(await f.notices(fifth)).toMatchObject([
    { kind: 'alert.new', createdAt: f.now },
  ]);
  const sixth = await f.alert({ scenario: 'acceptance_failed', stage: null });
  await f.run();
  expect(await f.notices(sixth)).toMatchObject([
    {
      kind: 'alert.digest',
      objectType: 'alert',
      dedupeKey: `alert:digest:${f.date}`,
      title: '今天的告警通知已达上限，其余的请到告警页查看',
    },
  ]);
  expect(await f.receipts(sixth)).toMatchObject([
    { capped: true, levelSent: 'L1' },
  ]);
  const seventh = await f.alert({
    scenario: 'dependency_stalled',
    stage: null,
  });
  await f.run();
  expect(await f.notices(seventh)).toEqual([]);
  expect(await f.receipts(seventh)).toMatchObject([{ capped: true }]);
  const next = new Date(`${await nextWorkday(f.db, f.date)}T10:00:00+08:00`);
  vi.setSystemTime(next);
  const newItem = await makeWorkItem(f.db, {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
  });
  const eighth = await f.alert({ objectId: newItem.id, createdAt: next });
  await f.run(next);
  expect(await f.notices(eighth)).toMatchObject([
    { kind: 'alert.new', createdAt: next },
  ]);
  expect(await f.notices(seventh)).toEqual([]);
});

test('a downstream root owner who cannot read the object gets the generic sentence and no object title', async () => {
  const f = await fixture();
  await setting('alert_delivery', 'normal');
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
  const alert = await f.alert({ level: 'L3' });
  await f.run();
  expect(
    (await f.notices(alert)).find((n) => n.recipientId === other.userId)?.title,
  ).toBe('你负责的工作受一项 L3 告警影响');
});

test('titles never contain model text', async () => {
  const f = await fixture();
  const marker = '虚构的模型正文标记';
  const model = await f.alert({
    origin: 'model',
    scenario: 'root_decision',
    stage: null,
    content: { reason: marker },
    aiSourceIds: [f.item.id],
  });
  const rule = await f.alert({ content: { reason: marker } });
  await f.run();
  expect(await f.notices(model)).toMatchObject([
    {
      recipientId: f.root.userId,
      title: `（试运行）告警 L1：${f.item.title} 需要根负责人决策`,
    },
  ]);
  expect(await f.notices(rule)).toHaveLength(1);
  expect((await f.notices(rule))[0]?.title).not.toContain(marker);
});

test('nothing is sent outside work hours, on rest days, or with the feature off', async () => {
  const f = await fixture();
  const alert = await f.alert();
  for (const at of [
    new Date(`${f.date}T08:59:00+08:00`),
    new Date(`${f.date}T18:00:00+08:00`),
    new Date('2026-12-04T10:00:00+08:00'),
  ]) {
    expect(await job().dueRunKey(f.db, at)).toBeNull();
    await f.run(at);
  }
  expect(await job().dueRunKey(f.db, f.now)).toBe(`${f.date}T10`);
  await setting('ai_feature_alerts', 'false');
  await f.run();
  expect(await f.notices(alert)).toEqual([]);
  expect(await f.receipts(alert)).toEqual([]);
});

test('a model alert is not sent when the root owner fails the AI check', async () => {
  const f = await fixture();
  const scope = await makeProject(f.db, { rootOwnerId: f.owner.userId });
  const hidden = await makeWorkItem(f.db, {
    scopeId: scope.id,
    ownerId: f.owner.userId,
  });
  const alert = await f.alert({
    origin: 'model',
    scenario: 'resource_unavailable',
    stage: null,
    content: { reason: '虚构的资源变更' },
    aiSourceIds: [f.item.id, hidden.id],
  });
  for (const mode of ['trial', 'normal']) {
    await setting('alert_delivery', mode);
    await f.run();
    expect(await f.notices(alert)).toEqual([]);
    expect(await f.receipts(alert)).toEqual([]);
  }
});

test('a model alert with readable evidence keeps a moved object title private', async () => {
  const f = await fixture();
  const target = await makeWorkItem(f.db, {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
  });
  const id = await f.alert({
    origin: 'model',
    scenario: 'resource_unavailable',
    stage: null,
    objectId: target.id,
    content: { reason: '虚构依据' },
    aiSourceIds: [f.item.id],
  });
  const other = await makeProject(f.db, { rootOwnerId: f.owner.userId });
  await f.db
    .update(workItems)
    .set({ scopeId: other.id })
    .where(eq(workItems.id, target.id));
  await f.run();
  expect(await f.notices(id)).toMatchObject([
    {
      recipientId: f.root.userId,
      title: '（试运行）你负责的工作受一项 L1 告警影响',
    },
  ]);
});

test('risk escalation uses the configured shared cap, keeps the triggering object, and skips departed recipients', async () => {
  const f = await fixture();
  await setting('alert_daily_limit_per_user', '1');
  const alert = await f.alert();
  await f.run();
  const { deliverAlertNotice } = await import(
    '../../src/modules/alerts/dispatch.js'
  );
  const notice = {
    recipientId: f.root.userId,
    kind: 'risk.escalated',
    objectType: 'risk_item',
    objectId: randomUUID(),
    title: '虚构事项',
    dedupeKey: randomUUID(),
  } as const;
  const deliver = (recipientId: string) =>
    runCommand(
      f.db,
      {
        name: 'job.alert_dispatch',
        actor: systemActor,
        actorType: 'system',
        input: {},
      },
      (c) => deliverAlertNotice(c, { ...notice, recipientId }, f.now),
    );
  expect(await deliver(f.root.userId)).toBe('capped');
  expect(await f.notices(notice.objectId)).toMatchObject([
    { kind: 'alert.digest', objectType: 'risk_item' },
  ]);
  // 工作项负责人恰好达到上限，当天还没有汇总；错误发送不会被已有的去重键挡住。
  await f.db.insert(notifications).values({
    ...notice,
    recipientId: f.owner.userId,
    dedupeKey: randomUUID(),
    createdAt: f.now,
  });
  const ownerNotices = () =>
    f.db
      .select()
      .from(notifications)
      .where(eq(notifications.recipientId, f.owner.userId));
  const before = await ownerNotices();
  expect(before).toMatchObject([{ kind: 'risk.escalated' }]);
  await f.db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.owner.userId));
  expect(await deliver(f.owner.userId)).toBe('inactive');
  expect(await ownerNotices()).toEqual(before);
  expect(await f.notices(alert)).toHaveLength(1);
});

test.each([false, true])(
  'a rule raise at 08:45 waits at 09:00 and sends only the final level (previous receipt: %s)',
  async (received) => {
    const f = await fixture();
    await setting('alert_delivery', 'normal');
    await f.db
      .update(scopes)
      .set({ status: 'active' })
      .where(eq(scopes.id, f.scope.id));
    await f.db
      .update(workItems)
      .set({
        type: 'milestone',
        closureState: 'open',
        acceptanceOwnerId: f.owner.userId,
        plannedDue: '2026-12-03',
      })
      .where(eq(workItems.id, f.item.id));
    const earlier = new Date(
      `${await nextWorkday(f.db, '2026-11-28')}T10:00:00+08:00`,
    );
    const id = await f.alert({ createdAt: earlier, raisedAt: earlier });
    if (received)
      await f.db.insert(alertReceipts).values({
        alertId: id,
        userId: f.owner.userId,
        levelSent: 'L1',
        notifiedAt: earlier,
        createdAt: earlier,
      });
    const scan = await f.scan();
    await runAlertRules(f.db, new Date(`${f.date}T08:45:00+08:00`));
    expect(
      await f.db.select().from(alerts).where(eq(alerts.id, id)),
    ).toMatchObject([{ level: 'L2', stage: 'overdue' }]);
    await f.run(new Date(`${f.date}T09:00:00+08:00`));
    expect(await f.notices(id)).toEqual([]);
    await f.db.update(alerts).set({ level: 'L3' }).where(eq(alerts.id, id));
    await f.db
      .update(agentJobs)
      .set({ status: 'done' })
      .where(eq(agentJobs.id, scan));
    await f.run();
    await f.run();
    expect(
      new Set(
        (await f.notices(id)).map((n) => [n.kind, n.recipientId, n.dedupeKey]),
      ),
    ).toEqual(
      new Set([
        [
          received ? 'alert.raised' : 'alert.new',
          f.owner.userId,
          `alert:${id}:level:L3`,
        ],
        ['alert.new', f.root.userId, `alert:${id}:level:L3`],
      ]),
    );
    expect(await f.notices(id)).toHaveLength(2);
  },
);

test('concurrent rule and dispatch commands queue on the same transaction lock and both finish', async () => {
  const f = await fixture();
  let jobs: Promise<unknown>[] = [];
  try {
    await f.db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext('alert-jobs'))`,
      );
      jobs = [runAlertRules(f.db, f.now), f.run()];
      await vi.waitUntil(
        async () => {
          const waiting = await tx.execute(
            sql`select pid from pg_locks where locktype='advisory' and not granted and database=(select oid from pg_database where datname=current_database()) and pg_backend_pid()=any(pg_blocking_pids(pid))`,
          );
          return waiting.rows.length === 2;
        },
        { timeout: 5000, interval: 25 },
      );
    });
  } finally {
    await Promise.all(jobs);
  }
});
