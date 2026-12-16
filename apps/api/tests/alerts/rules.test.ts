import { eq } from 'drizzle-orm';
import { afterEach, expect, test, vi } from 'vitest';
import { nextWorkday } from '../../src/core/calendar.js';
import { runCommand } from '../../src/core/command.js';
import { auditEvents } from '../../src/core/schema.js';
import { refreshScopeAlerts } from '../../src/modules/alerts/ruleJob.js';
import { findRuleAlerts } from '../../src/modules/alerts/rules.js';
import { alertReceipts, alerts } from '../../src/modules/alerts/schema.js';
import {
  acceptanceRecords,
  revisions,
} from '../../src/modules/deliverables/schema.js';
import { dependencies } from '../../src/modules/dependencies/schema.js';
import { systemActor } from '../../src/modules/jobs/reminders.js';
import {
  workdaysAfter,
  workdaysBefore,
} from '../../src/modules/riskAssist/sources.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
import { scopes } from '../../src/modules/scopes/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';

afterEach(() => vi.useRealTimers());

async function fixture() {
  const db = testDb();
  const root = await makeUser(db, { mustChangePassword: false });
  const ownerId = root.userId;
  const scope = await makeProject(db, {
    rootOwnerId: ownerId,
    status: 'active',
  });
  const date = await nextWorkday(db, '2026-12-05');
  const at = (day: string) => new Date(`${day}T10:00:00+08:00`);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at(date));
  const item = (values: Partial<typeof workItems.$inferInsert> = {}) =>
    makeWorkItem(db, { scopeId: scope.id, ownerId, ...values });
  const milestone = (values: Partial<typeof workItems.$inferInsert> = {}) =>
    item({
      type: 'milestone',
      acceptanceOwnerId: ownerId,
      closureState: 'open',
      plannedDue: date,
      ...values,
    });
  const condition = (id: string) =>
    callerFor(db, root).condition.create({
      scopeId: scope.id,
      workItemId: id,
      kind: 'milestone_required',
      text: '虚构签收条件',
    });
  async function risk(
    workItemId: string,
    values: Partial<typeof riskItems.$inferInsert>,
  ) {
    const [row] = await db
      .insert(riskItems)
      .values({
        handlerId: ownerId,
        kind: 'risk',
        title: '虚构事项',
        ...values,
      })
      .returning();
    if (!row) throw new Error('缺少测试事项');
    await db.insert(riskItemLinks).values({ riskItemId: row.id, workItemId });
    return row;
  }
  async function depend(upstreamId: string, downstreamId: string) {
    const [edge] = await db
      .insert(dependencies)
      .values({ upstreamId, downstreamId, createdBy: ownerId })
      .returning();
    if (!edge) throw new Error('缺少测试依赖');
    return edge;
  }
  const find = () => findRuleAlerts(db, scope.id, date);
  function refresh(day = date, scopeId = scope.id) {
    vi.setSystemTime(at(day));
    return runCommand(
      db,
      {
        name: 'job.alert_rules',
        actor: systemActor,
        actorType: 'system',
        input: { date: day },
      },
      (c) => refreshScopeAlerts(c, scopeId, day),
    );
  }
  const rows = () =>
    db
      .select()
      .from(alerts)
      .where(eq(alerts.scopeId, scope.id))
      .orderBy(alerts.createdAt, alerts.id);
  return {
    db,
    root,
    ownerId,
    scope,
    date,
    at,
    item,
    milestone,
    condition,
    risk,
    depend,
    find,
    refresh,
    rows,
  };
}

test('a milestone due within 3 workdays with unmet conditions opens an L1 key_node_schedule alert at stage due', async () => {
  const f = await fixture();
  const due = await workdaysAfter(f.db, f.date, 3);
  const m = await f.milestone({ plannedDue: due });
  await f.condition(m.id);
  expect(await f.find()).toEqual([
    {
      scenario: 'key_node_schedule',
      objectId: m.id,
      stage: 'due',
      baseLevel: 'L1',
      facts: {
        plannedDue: due,
        externalCommitment: false,
        unmetConditions: 1,
        blockingRisks: 0,
        undecidedRisks: 0,
      },
    },
  ]);
  for (const blocksClosure of [true, null]) {
    const node = await f.milestone();
    await f.risk(
      node.id,
      blocksClosure
        ? { blocksClosure, judgedBy: f.ownerId, judgedAt: f.at(f.date) }
        : {},
    );
    expect((await f.find()).find((a) => a.objectId === node.id)).toMatchObject({
      stage: 'due',
      facts: {
        unmetConditions: 0,
        blockingRisks: blocksClosure ? 1 : 0,
        undecidedRisks: blocksClosure ? 0 : 1,
      },
    });
  }
});

test('an external-commitment task due soon opens at L2 only when it has an open blocker or an unmet upstream', async () => {
  const f = await fixture();
  const task = await f.item({ plannedDue: f.date, isExternalCommitment: true });
  expect(await f.find()).toEqual([]);
  const upstream = await f.item({
    plannedDue: await workdaysBefore(f.db, f.date, 3),
  });
  const edge = await f.depend(upstream.id, task.id);
  const dueAlert = {
    scenario: 'key_node_schedule',
    objectId: task.id,
    baseLevel: 'L2',
    stage: 'due',
    facts: { openBlocker: false, unmetUpstream: 1 },
  };
  expect(await f.find()).toMatchObject([
    dueAlert,
    { scenario: 'dependency_stalled', objectId: task.id },
  ]);
  await callerFor(f.db, f.root).workItem.cancel({
    id: upstream.id,
    expectedVersion: upstream.version,
    reason: '虚构取消原因',
  });
  const afterCancel = await f.find();
  expect(
    afterCancel.filter((a) => a.scenario === 'key_node_schedule'),
  ).toMatchObject([dueAlert]);
  expect(
    afterCancel.filter((a) => a.scenario === 'dependency_stalled'),
  ).toEqual([]);
  await f.db
    .update(dependencies)
    .set({ state: 'met' })
    .where(eq(dependencies.id, edge.id));
  expect(await f.find()).toEqual([]);
  await f.risk(task.id, { kind: 'blocker' });
  expect(await f.find()).toMatchObject([
    {
      objectId: task.id,
      baseLevel: 'L2',
      facts: { openBlocker: true, unmetUpstream: 0 },
    },
  ]);
});

test.each([
  ['open', 'destination'],
  ['open', 'source'],
  ['registered', 'destination'],
  ['registered', 'source'],
] as const)(
  'preserves the %s alert and its receipt across a move when the %s scope refreshes first',
  async (state, first) => {
    const f = await fixture();
    const target = await makeProject(f.db, {
      rootOwnerId: f.ownerId,
      status: 'active',
    });
    const node = await f.item({
      isExternalCommitment: true,
      plannedDue: await workdaysBefore(f.db, f.date, 1),
    });
    await f.refresh();
    const [alert] = await f.rows();
    if (!alert) throw new Error('缺少待移动的告警');
    const riskItemId =
      state === 'registered' ? (await f.risk(node.id, {})).id : null;
    if (riskItemId)
      await f.db
        .update(alerts)
        .set({ state, riskItemId })
        .where(eq(alerts.id, alert.id));
    const receipts = await f.db
      .insert(alertReceipts)
      .values({
        alertId: alert.id,
        userId: f.ownerId,
        levelSent: 'L3',
        notifiedAt: f.at(f.date),
      })
      .returning();
    await callerFor(f.db, f.root).workItem.move({
      id: node.id,
      expectedVersion: node.version,
      scopeId: target.id,
      parentId: null,
    });
    const order =
      first === 'destination'
        ? [target.id, f.scope.id]
        : [f.scope.id, target.id];
    for (const scopeId of order) await f.refresh(f.date, scopeId);
    const rows = await f.db
      .select()
      .from(alerts)
      .where(eq(alerts.objectId, node.id));
    expect(rows).toMatchObject([
      {
        id: alert.id,
        scopeId: target.id,
        state,
        riskItemId,
        raisedAt: alert.raisedAt,
      },
    ]);
    expect(
      await f.db
        .select()
        .from(alertReceipts)
        .where(eq(alertReceipts.alertId, alert.id)),
    ).toEqual(receipts);
    const events = await f.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, alert.id));
    expect(events.filter((e) => e.action === 'alert.update')).toMatchObject([
      { before: { scopeId: f.scope.id }, after: { scopeId: target.id } },
    ]);
  },
);

test('refreshScopeAlerts resolves a moved open rule alert when the destination has closed', async () => {
  const f = await fixture();
  const target = await makeProject(f.db, {
    rootOwnerId: f.ownerId,
    status: 'active',
  });
  const overdue = {
    isExternalCommitment: true,
    plannedDue: await workdaysBefore(f.db, f.date, 1),
  };
  const moved = await f.item(overdue);
  const unscanned = await f.item({ ...overdue, scopeId: target.id });
  const modelAlerts = await f.db
    .insert(alerts)
    .values({
      objectId: unscanned.id,
      scopeId: target.id,
      origin: 'model',
      scenario: 'resource_unavailable',
      state: 'open',
      baseLevel: 'L1',
      level: 'L1',
    })
    .returning();
  await f.refresh();
  const [original] = await f.rows();
  if (!original) throw new Error('缺少待移动的告警');
  expect(original).toMatchObject({ objectId: moved.id, state: 'open' });
  await callerFor(f.db, f.root).workItem.move({
    id: moved.id,
    expectedVersion: moved.version,
    scopeId: target.id,
    parentId: null,
  });
  await f.db
    .update(scopes)
    .set({ status: 'closed' })
    .where(eq(scopes.id, target.id));
  const movedAlerts = () =>
    f.db.select().from(alerts).where(eq(alerts.objectId, moved.id));
  await f.refresh(f.date, target.id);
  const resolved = await movedAlerts();
  expect(resolved).toMatchObject([
    { id: original.id, scopeId: target.id, state: 'resolved' },
  ]);
  await f.refresh(f.date, target.id);
  expect(await movedAlerts()).toEqual(resolved);
  expect(
    await f.db.select().from(alerts).where(eq(alerts.objectId, unscanned.id)),
  ).toEqual(modelAlerts);
});

test('a milestone due in 4 workdays or with everything met opens nothing', async () => {
  const f = await fixture();
  await f.milestone();
  const later = await f.milestone({
    plannedDue: await workdaysAfter(f.db, f.date, 4),
  });
  await f.condition(later.id);
  expect(await f.find()).toEqual([]);
  await f.db
    .update(workItems)
    .set({ plannedDue: f.date })
    .where(eq(workItems.id, later.id));
  expect(await f.find()).toMatchObject([{ objectId: later.id, stage: 'due' }]);
});

test('the same alert moves from due to overdue, raises its base level and raised_at, and no second alert appears', async () => {
  const f = await fixture();
  const m = await f.milestone();
  await f.condition(m.id);
  await f.refresh();
  const [before] = await f.rows();
  expect(before).toMatchObject({
    baseLevel: 'L1',
    level: 'L1',
    raisedAt: f.at(f.date),
  });
  const tomorrow = await nextWorkday(f.db, f.date);
  await f.refresh(tomorrow);
  expect(await f.rows()).toMatchObject([
    {
      id: before?.id,
      version: 2,
      stage: 'overdue',
      baseLevel: 'L2',
      level: 'L2',
      raisedAt: f.at(tomorrow),
      ruleFacts: { overdueWorkdays: 1 },
    },
  ]);
});

test('an overdue external-commitment milestone is L3', async () => {
  const f = await fixture();
  const values = {
    isExternalCommitment: true,
    plannedDue: await workdaysBefore(f.db, f.date, 1),
  };
  const m = await f.milestone(values);
  await f.milestone({ ...values, status: 'done' });
  await f.milestone({
    ...values,
    status: 'cancelled',
    cancelReason: '虚构取消原因',
  });
  const closed = await f.milestone(values);
  await f.db
    .update(workItems)
    .set({ closureState: 'closed' })
    .where(eq(workItems.id, closed.id));
  expect(await f.find()).toMatchObject([
    {
      objectId: m.id,
      stage: 'overdue',
      baseLevel: 'L3',
      facts: { overdueWorkdays: 1 },
    },
  ]);
});

test('an unmet dependency whose upstream is 3 workdays overdue opens L2 dependency_stalled on the downstream item only under a key node', async () => {
  const f = await fixture();
  const key = await f.item({ isExternalCommitment: true });
  const child = await f.item({ parentId: key.id });
  const downstream = await f.item({ parentId: child.id });
  const other = await makeProject(f.db, { rootOwnerId: f.ownerId });
  const upstream = await f.item({
    scopeId: other.id,
    plannedDue: await workdaysBefore(f.db, f.date, 3),
  });
  const edge = await f.depend(upstream.id, downstream.id);
  await f.depend(upstream.id, (await f.item()).id);
  const recent = await f.item({
    plannedDue: await workdaysBefore(f.db, f.date, 2),
  });
  await f.depend(recent.id, downstream.id);
  expect(await f.find()).toEqual([
    {
      scenario: 'dependency_stalled',
      objectId: downstream.id,
      stage: null,
      baseLevel: 'L2',
      facts: {
        keyNodeId: key.id,
        upstream: [
          { itemId: upstream.id, dependencyId: edge.id, overdueWorkdays: 3 },
        ],
      },
    },
  ]);
  await f.db
    .update(dependencies)
    .set({ state: 'met' })
    .where(eq(dependencies.id, edge.id));
  expect(await f.find()).toEqual([]);
});

test('a failed latest acceptance on a deliverable under a milestone opens L2 acceptance_failed; a new revision resolves it', async () => {
  const f = await fixture();
  const m = await f.milestone();
  const d = await f.item({ type: 'deliverable', parentId: m.id });
  const revision = {
    deliverableId: d.id,
    label: '初稿',
    kind: 'physical',
    verifyState: 'unverified',
    submittedBy: f.ownerId,
  } as const;
  const [first] = await f.db.insert(revisions).values(revision).returning();
  if (!first) throw new Error('缺少测试修订');
  const [record] = await f.db
    .insert(acceptanceRecords)
    .values({
      revisionId: first.id,
      actorId: f.ownerId,
      actingAs: 'self',
      conditionResults: [],
      conclusion: 'fail',
    })
    .returning();
  await f.refresh();
  const [alert] = await f.rows();
  expect(alert).toMatchObject({
    objectId: d.id,
    scenario: 'acceptance_failed',
    stage: null,
    level: 'L2',
    ruleFacts: {
      keyNodeId: m.id,
      revisionId: first.id,
      acceptanceRecordId: record?.id,
    },
  });
  await f.db.insert(revisions).values({ ...revision, label: '修订稿' });
  await f.refresh();
  expect(await f.rows()).toMatchObject([{ id: alert?.id, state: 'resolved' }]);
});

test('an alert whose condition clears is resolved, and a later recurrence opens a new alert', async () => {
  const f = await fixture();
  const m = await f.milestone();
  await f.condition(m.id);
  await f.refresh();
  const [first] = await f.rows();
  await f.db
    .update(workItems)
    .set({ plannedDue: null })
    .where(eq(workItems.id, m.id));
  await f.refresh();
  expect(await f.rows()).toMatchObject([{ id: first?.id, state: 'resolved' }]);
  await f.db
    .update(workItems)
    .set({ plannedDue: f.date })
    .where(eq(workItems.id, m.id));
  await f.refresh();
  const rows = await f.rows();
  expect(rows).toHaveLength(2);
  expect(rows.find((a) => a.id !== first?.id)).toMatchObject({
    objectId: m.id,
    state: 'open',
  });
});

test('a false alarm suppresses the key while the condition holds and reopens only when the base level rises above the marked level', async () => {
  const f = await fixture();
  const m = await f.milestone();
  await f.condition(m.id);
  await f.refresh();
  const [alert] = await f.rows();
  if (!alert) throw new Error('缺少待判误报告警');
  const marked = {
    state: 'false_alarm',
    falseAlarmBy: f.ownerId,
    falseAlarmAt: f.at(f.date),
    falseAlarmReason: '虚构原因',
    falseAlarmLevel: 'L2',
    level: 'L2',
  } as const;
  await f.db.update(alerts).set(marked).where(eq(alerts.id, alert.id));
  const tomorrow = await nextWorkday(f.db, f.date);
  await f.refresh(tomorrow);
  expect(await f.rows()).toMatchObject([
    {
      ...marked,
      stage: 'overdue',
      baseLevel: 'L2',
      ruleFacts: { overdueWorkdays: 1 },
    },
  ]);
  await f.db
    .update(workItems)
    .set({ isExternalCommitment: true })
    .where(eq(workItems.id, m.id));
  await f.refresh(tomorrow);
  expect(await f.rows()).toMatchObject([
    {
      id: alert.id,
      state: 'open',
      level: 'L3',
      baseLevel: 'L3',
      raisedAt: f.at(tomorrow),
      falseAlarmBy: null,
      falseAlarmAt: null,
      falseAlarmReason: null,
      falseAlarmLevel: null,
    },
  ]);
  await f.db
    .update(alerts)
    .set({ ...marked, falseAlarmLevel: 'L3', level: 'L3' })
    .where(eq(alerts.id, alert.id));
  await f.db
    .update(workItems)
    .set({ plannedDue: null })
    .where(eq(workItems.id, m.id));
  await f.refresh(tomorrow);
  expect(await f.rows()).toMatchObject([
    { state: 'false_alarm', conditionClearedAt: f.at(tomorrow) },
  ]);
  await f.db
    .update(workItems)
    .set({ plannedDue: f.date })
    .where(eq(workItems.id, m.id));
  await f.refresh(tomorrow);
  const rows = await f.rows();
  expect(rows).toHaveLength(2);
  expect(rows.find((a) => a.id !== alert.id)).toMatchObject({
    state: 'open',
    level: 'L3',
  });
});
