import { eq, inArray } from 'drizzle-orm';
import { afterEach, expect, test, vi } from 'vitest';
import { nextWorkday, previousWorkday } from '../../src/core/calendar.js';
import { appSettings, auditEvents, jobRuns } from '../../src/core/schema.js';
import { runAlertRules } from '../../src/modules/alerts/ruleJob.js';
import { alerts } from '../../src/modules/alerts/schema.js';
import { dependencies } from '../../src/modules/dependencies/schema.js';
import { jobDefinitions } from '../../src/modules/jobs/definitions.js';
import { rerun } from '../../src/modules/jobs/runner.js';
import { riskItems } from '../../src/modules/risks/schema.js';
import { scopes } from '../../src/modules/scopes/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';

afterEach(() => vi.useRealTimers());

async function fixture() {
  const db = testDb();
  const admin = await makeUser(db, { roles: ['admin'] });
  const scope = await makeProject(db, {
    rootOwnerId: admin.userId,
    status: 'active',
    externalAiAllowed: false,
  });
  const date = await nextWorkday(db, '2026-12-05');
  const now = new Date(`${date}T10:00:00+08:00`);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  const due = await previousWorkday(db, date);
  const item = await makeWorkItem(db, {
    ownerId: admin.userId,
    scopeId: scope.id,
    isExternalCommitment: true,
    plannedDue: due,
  });
  await db
    .update(appSettings)
    .set({ value: 'true' })
    .where(inArray(appSettings.key, ['ai_enabled', 'ai_feature_alerts']));
  await db
    .update(appSettings)
    .set({ value: 'false' })
    .where(eq(appSettings.key, 'ai_feature_risk_assist'));
  const rows = () =>
    db.select().from(alerts).where(eq(alerts.scopeId, scope.id));
  return { db, scope, admin, item, date, now, rows };
}

test('a registered alert keeps tracking facts and stays registered until its risk is closed', async () => {
  const f = await fixture();
  const [risk] = await f.db
    .insert(riskItems)
    .values({ handlerId: f.admin.userId, title: '虚构登记事项', kind: 'risk' })
    .returning();
  if (!risk) throw new Error('缺少登记事项');
  const [registered] = await f.db
    .insert(alerts)
    .values({
      scopeId: f.scope.id,
      objectId: f.item.id,
      scenario: 'key_node_schedule',
      origin: 'rule',
      stage: 'due',
      baseLevel: 'L2',
      level: 'L3',
      state: 'registered',
      riskItemId: risk.id,
      raisedAt: new Date(f.now.getTime() - 86400_000),
    })
    .returning();
  await runAlertRules(f.db, f.now);
  expect(await f.rows()).toMatchObject([
    {
      id: registered?.id,
      state: 'registered',
      stage: 'overdue',
      level: 'L3',
      raisedAt: f.now,
      ruleFacts: { overdueWorkdays: 1 },
    },
  ]);
  await f.db
    .update(workItems)
    .set({ status: 'done' })
    .where(eq(workItems.id, f.item.id));
  await runAlertRules(f.db, f.now);
  expect(await f.rows()).toMatchObject([{ state: 'registered', version: 2 }]);
  await f.db
    .update(riskItems)
    .set({ status: 'closed', closeResult: '虚构处理结果' })
    .where(eq(riskItems.id, risk.id));
  await runAlertRules(f.db, f.now);
  expect(await f.rows()).toMatchObject([
    { id: registered?.id, state: 'resolved', version: 3 },
  ]);
});

async function closeLinkedRisk(f: Awaited<ReturnType<typeof fixture>>) {
  const [alert] = await f.rows();
  if (!alert) throw new Error('缺少待登记的告警');
  const [risk] = await f.db
    .insert(riskItems)
    .values({ handlerId: f.admin.userId, title: '虚构登记事项', kind: 'risk' })
    .returning();
  if (!risk) throw new Error('缺少登记事项');
  await f.db
    .update(alerts)
    .set({ state: 'registered', riskItemId: risk.id })
    .where(eq(alerts.id, alert.id));
  await f.db
    .update(riskItems)
    .set({ status: 'closed', closeResult: '虚构处理结果' })
    .where(eq(riskItems.id, risk.id));
  return { alert, risk };
}

test('a closed registration suppresses an ongoing overdue condition until it clears and recurs', async () => {
  const f = await fixture();
  await runAlertRules(f.db, f.now);
  const { alert, risk } = await closeLinkedRisk(f);
  await runAlertRules(f.db, f.now);
  const closed = await f.rows();
  expect(closed).toMatchObject([
    {
      id: alert.id,
      state: 'resolved',
      riskItemId: risk.id,
      conditionClearedAt: null,
    },
  ]);
  await runAlertRules(f.db, f.now);
  expect(await f.rows()).toEqual(closed);
  const next = new Date(`${await nextWorkday(f.db, f.date)}T10:00:00+08:00`);
  vi.setSystemTime(next);
  await runAlertRules(f.db, next);
  expect(await f.rows()).toMatchObject([
    {
      id: alert.id,
      state: 'resolved',
      ruleFacts: { overdueWorkdays: 2 },
      raisedAt: alert.raisedAt,
      conditionClearedAt: null,
    },
  ]);
  await f.db
    .update(workItems)
    .set({ plannedDue: null })
    .where(eq(workItems.id, f.item.id));
  await runAlertRules(f.db, next);
  expect(await f.rows()).toMatchObject([
    { id: alert.id, conditionClearedAt: next },
  ]);
  await f.db
    .update(workItems)
    .set({ plannedDue: f.item.plannedDue })
    .where(eq(workItems.id, f.item.id));
  await runAlertRules(f.db, next);
  const rows = await f.rows();
  expect(rows).toHaveLength(2);
  expect(rows.find((a) => a.id !== alert.id)).toMatchObject({
    state: 'open',
    riskItemId: null,
  });
});

test.each(['L2', 'L3'] as const)(
  'a due registration closed at %s only opens another alert if overdue exceeds its closing level',
  async (level) => {
    const f = await fixture();
    await f.db
      .update(workItems)
      .set({ plannedDue: f.date })
      .where(eq(workItems.id, f.item.id));
    const upstream = await makeWorkItem(f.db, {
      ownerId: f.admin.userId,
      scopeId: f.scope.id,
    });
    await f.db.insert(dependencies).values({
      upstreamId: upstream.id,
      downstreamId: f.item.id,
      createdBy: f.admin.userId,
    });
    await runAlertRules(f.db, f.now);
    await f.db
      .update(alerts)
      .set({ level })
      .where(eq(alerts.objectId, f.item.id));
    const { alert, risk } = await closeLinkedRisk(f);
    await runAlertRules(f.db, f.now);
    expect(await f.rows()).toMatchObject([
      { id: alert.id, stage: 'due', level, state: 'resolved' },
    ]);
    const next = new Date(`${await nextWorkday(f.db, f.date)}T10:00:00+08:00`);
    vi.setSystemTime(next);
    await runAlertRules(f.db, next);
    await runAlertRules(f.db, next);
    const rows = await f.rows();
    expect(rows.find((a) => a.id === alert.id)).toMatchObject({
      state: 'resolved',
      level,
      stage: 'due',
      baseLevel: 'L2',
      riskItemId: risk.id,
      ruleFacts: { overdueWorkdays: 1 },
    });
    expect(rows.filter((a) => a.id !== alert.id)).toMatchObject(
      level === 'L2'
        ? [{ state: 'open', stage: 'overdue', level: 'L3', riskItemId: null }]
        : [],
    );
  },
);

test('moving into an inactive scope resolves the open alert using its object’s current scope', async () => {
  const f = await fixture();
  await runAlertRules(f.db, f.now);
  const [alert] = await f.rows();
  const target = await makeProject(f.db, {
    rootOwnerId: f.admin.userId,
    status: 'active',
  });
  await f.db
    .update(workItems)
    .set({ scopeId: target.id })
    .where(eq(workItems.id, f.item.id));
  await f.db
    .update(scopes)
    .set({ status: 'closed' })
    .where(eq(scopes.id, target.id));
  await runAlertRules(f.db, f.now);
  expect(
    await f.db.select().from(alerts).where(eq(alerts.objectId, f.item.id)),
  ).toMatchObject([{ id: alert?.id, scopeId: target.id, state: 'resolved' }]);
});

test('runAlertRules does nothing on a Friday, with the feature off, or for an earlier date', async () => {
  const f = await fixture();
  await runAlertRules(f.db, new Date('2026-12-04T10:00:00+08:00'));
  await runAlertRules(f.db, new Date(`${f.date}T00:00:00+08:00`));
  expect(await f.rows()).toEqual([]);
  const earlier = await previousWorkday(f.db, f.date);
  const [failed] = await f.db
    .insert(jobRuns)
    .values({
      job: 'alert_rules',
      status: 'failed',
      runKey: `schedule:${earlier}`,
    })
    .returning();
  if (!failed) throw new Error('缺少失败的任务');
  await expect(runAlertRules(f.db, f.now, earlier)).rejects.toMatchObject({
    code: 'VALIDATION',
  });
  await expect(
    rerun(
      f.db,
      f.admin,
      { id: failed.id, expectedVersion: failed.version },
      undefined,
      f.now,
    ),
  ).rejects.toMatchObject({ code: 'VALIDATION' });
  expect(
    await f.db.select().from(jobRuns).where(eq(jobRuns.id, failed.id)),
  ).toMatchObject([{ status: 'failed', version: failed.version }]);
  await f.db
    .update(appSettings)
    .set({ value: 'false' })
    .where(eq(appSettings.key, 'ai_feature_alerts'));
  await runAlertRules(f.db, f.now);
  expect(await f.rows()).toEqual([]);
});

test('model alerts untouched for 14 days become stale; open alerts of a closed scope are resolved', async () => {
  const f = await fixture();
  const cutoff = new Date(f.now.getTime() - 14 * 86400_000);
  const old = new Date(cutoff.getTime() - 1);
  const closed = await makeProject(f.db, {
    rootOwnerId: f.admin.userId,
    status: 'closed',
  });
  const closedItem = await makeWorkItem(f.db, {
    scopeId: closed.id,
    ownerId: f.admin.userId,
  });
  const values = {
    scopeId: f.scope.id,
    objectId: f.item.id,
    origin: 'model',
    state: 'open',
    baseLevel: 'L1',
    level: 'L1',
    scenario: 'root_decision',
  } as const;
  const seeded = await f.db
    .insert(alerts)
    .values([
      { ...values, updatedAt: old },
      { ...values, scenario: 'resource_unavailable', updatedAt: cutoff },
      {
        ...values,
        scopeId: closed.id,
        objectId: closedItem.id,
        updatedAt: old,
      },
    ])
    .returning({ id: alerts.id });
  await runAlertRules(f.db, f.now);
  const found = await f.db
    .select()
    .from(alerts)
    .where(
      inArray(
        alerts.id,
        seeded.map((a) => a.id),
      ),
    );
  expect(seeded.map((s) => found.find((a) => a.id === s.id)?.state)).toEqual([
    'stale',
    'open',
    'resolved',
  ]);
});

test('alert_rules runs before ai_risk_scan in the job list', () => {
  const names = jobDefinitions.map((j) => j.name);
  expect(names).toContain('alert_rules');
  expect(names.indexOf('alert_rules')).toBeLessThan(
    names.indexOf('ai_risk_scan'),
  );
});

test('a scope that disallows outbound AI still gets rule alerts', async () => {
  const f = await fixture();
  await runAlertRules(f.db, f.now, f.date);
  expect(await f.rows()).toMatchObject([
    { objectId: f.item.id, origin: 'rule', stage: 'overdue', state: 'open' },
  ]);
});

test('rerunning the job the same day changes nothing', async () => {
  const f = await fixture();
  await Promise.all([runAlertRules(f.db, f.now), runAlertRules(f.db, f.now)]);
  const rows = await f.rows();
  const [alert] = rows;
  if (!alert) throw new Error('缺少规则告警');
  expect(rows).toHaveLength(1);
  const later = new Date(f.now.getTime() + 60_000);
  vi.setSystemTime(later);
  await runAlertRules(f.db, later);
  expect(await f.rows()).toEqual(rows);
  const events = await f.db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectId, alert.id));
  expect(events).toMatchObject([
    {
      action: 'alert.create',
      actorType: 'system',
      objectType: 'alert',
      before: null,
    },
  ]);
  expect(
    Object.keys(events[0]?.after ?? {}).every((k) =>
      [
        'id',
        'scopeId',
        'objectId',
        'scenario',
        'stage',
        'baseLevel',
        'level',
        'state',
      ].includes(k),
    ),
  ).toBe(true);
});

test.each(['open', 'registered', 'false_alarm'] as const)(
  'the rule job moves a %s model alert to its current scope with an audit',
  async (state) => {
    const f = await fixture();
    const destination = await makeProject(f.db, {
      rootOwnerId: f.admin.userId,
      status: 'active',
    });
    const [risk] = await f.db
      .insert(riskItems)
      .values({ handlerId: f.admin.userId, title: '虚构事项', kind: 'risk' })
      .returning();
    expect.assert(risk);
    const [alert] = await f.db
      .insert(alerts)
      .values({
        scopeId: f.scope.id,
        objectId: f.item.id,
        scenario: 'root_decision',
        origin: 'model',
        level: 'L2',
        baseLevel: 'L2',
        state,
        updatedAt: f.now,
        ...(state === 'registered' && { riskItemId: risk.id }),
        ...(state === 'false_alarm' && {
          falseAlarmBy: f.admin.userId,
          falseAlarmReason: '已核实',
          falseAlarmAt: f.now,
          falseAlarmLevel: 'L2' as const,
        }),
      })
      .returning();
    expect.assert(alert);
    await f.db
      .update(workItems)
      .set({ scopeId: destination.id })
      .where(eq(workItems.id, f.item.id));
    await runAlertRules(f.db, f.now);
    expect(
      await f.db.select().from(alerts).where(eq(alerts.id, alert.id)),
    ).toMatchObject([{ scopeId: destination.id, state, version: 2 }]);
    expect(
      await f.db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.objectId, alert.id)),
    ).toMatchObject([
      { before: { scopeId: f.scope.id }, after: { scopeId: destination.id } },
    ]);
  },
);
