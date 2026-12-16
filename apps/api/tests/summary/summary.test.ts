import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { beforeEach, expect, test } from 'vitest';
import { auditEvents, calendarExceptions } from '../../src/core/schema.js';
import { summaryReady } from '../../src/modules/jobs/definitions.js';
import { userUnavailability } from '../../src/modules/org/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
import {
  projectItemRefs,
  projectReleaseLinks,
} from '../../src/modules/scopes/schema.js';
import {
  resourceNeeds,
  workItems,
} from '../../src/modules/workitems/schema.js';
import { testDb } from '../helpers/db.js';
import { makeUser, makeWorkItem } from '../helpers/factory.js';
import { fixture } from '../records/fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
const date = '2026-11-01';
beforeEach(async () => {
  f = await fixture(testDb());
});
const forTeam = (date: string) => f.api(f.manager).summary.forTeam({ date });
const ids = (summary: Awaited<ReturnType<typeof forTeam>>) =>
  summary.records.flatMap((owner) => owner.items.map((item) => item.id));
const forbidden = (result: Promise<unknown>) =>
  expect(result).rejects.toMatchObject({
    code: 'FORBIDDEN',
    cause: { code: 'INACCESSIBLE' },
  });

async function record(patch: Partial<typeof workRecords.$inferInsert> = {}) {
  const [row] = await testDb()
    .insert(workRecords)
    .values({
      ownerId: f.owner.userId,
      createdBy: f.owner.userId,
      updatedBy: f.owner.userId,
      workDate: date,
      workItemId: f.task.id,
      doneText: '虚构完成内容',
      submittedAt: new Date('2026-11-01T18:00:00+08:00'),
      ...patch,
    })
    .returning();
  if (!row) throw new Error('未创建记录');
  return row;
}

test('AT-01: a record across projects appears only in the matching project summary', async () => {
  const a = await record();
  const b = await record({ workItemId: null, scopeId: f.unrelated.id });
  const own = await f
    .api(f.root)
    .summary.forScope({ scopeId: f.scope.id, date });
  const other = await f
    .api(f.unrelatedRoot)
    .summary.forScope({ scopeId: f.unrelated.id, date });
  expect(ids(own)).toEqual([a.id]);
  expect(ids(other)).toEqual([b.id]);
});

test('group summary is for the lead; team summary is for team managers', async () => {
  const row = await record();
  expect(
    ids(await f.api(f.leader).summary.forGroup({ groupId: f.group.id, date })),
  ).toEqual([row.id]);
  expect(ids(await forTeam(date))).toContain(row.id);
  await forbidden(f.api().summary.forGroup({ groupId: f.group.id, date }));
  await forbidden(
    f.api(f.root).summary.forGroup({ groupId: f.group.id, date }),
  );
  await forbidden(f.api(f.leader).summary.forTeam({ date }));
  await forbidden(f.api().summary.forTeam({ date }));
});

test('a project summary is for its root owner; other project members get INACCESSIBLE', async () => {
  await f.api(f.member).scope.get({ id: f.scope.id });
  await forbidden(
    f.api(f.member).summary.forScope({ scopeId: f.scope.id, date }),
  );
  await expect(
    f.api(f.root).summary.forScope({ scopeId: f.scope.id, date }),
  ).resolves.toMatchObject({ date });
  await expect(
    f.api(f.manager).summary.forScope({ scopeId: f.scope.id, date }),
  ).resolves.toMatchObject({ date });
  await expect(
    f.api(f.admin).summary.forScope({ scopeId: f.scope.id, date }),
  ).resolves.toMatchObject({ date });
  await forbidden(
    f.api(f.admin).summary.forScope({ scopeId: randomUUID(), date }),
  );
  await forbidden(
    f.api(f.admin).summary.forGroup({ groupId: randomUUID(), date }),
  );
});

test('a root owner cannot see records of other projects through any summary', async () => {
  const row = await record({
    workItemId: null,
    scopeId: f.unrelated.id,
    helpText: '其他项目的协助',
  });
  const own = await f
    .api(f.root)
    .summary.forScope({ scopeId: f.scope.id, date });
  expect(ids(own)).not.toContain(row.id);
  expect(own.helpNeeds.fromRecords).toEqual([]);
  await forbidden(
    f.api(f.root).summary.forScope({ scopeId: f.unrelated.id, date }),
  );
  await forbidden(
    f.api(f.root).summary.forGroup({ groupId: f.group.id, date }),
  );
  await forbidden(f.api(f.root).summary.forTeam({ date }));
});

test('a record added after the summary time is included and marked late', async () => {
  // 周四的记录，周日 09:00 才写。
  await record({
    workDate: '2026-11-05',
    submittedAt: new Date('2026-11-08T09:00:00+08:00'),
  });
  // biome-ignore lint/style/noNonNullAssertion: 保留任务 brief 指定的断言。
  expect((await forTeam('2026-11-05')).records[0]!.items[0]!.late).toBe(true);
});

test('a Thursday record written Friday evening before the summary time is not late', async () => {
  const row = await record({
    workDate: '2026-11-05',
    submittedAt: new Date('2026-11-06T20:00:00+08:00'),
  });
  const summary = await forTeam('2026-11-05');
  expect(
    summary.records.flatMap((r) => r.items).find((r) => r.id === row.id)?.late,
  ).toBe(false);
  const listed = await f
    .api()
    .record.list({ dateFrom: '2026-11-05', dateTo: '2026-11-05' });
  expect(listed.items[0]?.late).toBe(false);
});

test('missing people are listed and the summary is marked incomplete', async () => {
  const summary = await f
    .api(f.leader)
    .summary.forGroup({ groupId: f.group.id, date });
  expect(summary.incomplete).toBe(true);
  expect(summary.missing).toEqual([
    { userId: f.owner.userId, name: '虚构成员' },
  ]);
  await record({ workItemId: null, scopeId: f.unrelated.id });
  expect(
    (await f.api(f.root).summary.forScope({ scopeId: f.scope.id, date }))
      .missing,
  ).not.toContainEqual(expect.objectContaining({ userId: f.owner.userId }));
});

test('nobody is listed as missing for a rest day', async () => {
  const row = await record({ workDate: '2026-11-06' });
  const summary = await forTeam('2026-11-06');
  expect(summary.missing).toEqual([]);
  expect(summary.incomplete).toBe(false);
  expect(ids(summary)).toContain(row.id);
});

test('deferred risks stay in pending with their review date', async () => {
  const [risk] = await testDb()
    .insert(riskItems)
    .values({
      title: '虚构暂缓风险',
      kind: 'risk',
      handlerId: f.owner.userId,
      status: 'deferred',
      deferredFrom: 'open',
      deferredUntil: '2026-12-01',
    })
    .returning();
  if (!risk) throw new Error('未创建风险');
  await testDb()
    .insert(riskItemLinks)
    .values({ riskItemId: risk.id, workItemId: f.task.id });
  const summary = await f
    .api(f.refRoot)
    .summary.forScope({ scopeId: f.refProject.id, date });
  expect(summary.pending.risks).toEqual([
    expect.objectContaining({ id: risk.id, deferredUntil: '2026-12-01' }),
  ]);
});

test('summary output has no per-person totals or rankings', async () => {
  await record({ hours: 2 });
  expect(JSON.stringify(await forTeam(date))).not.toMatch(
    /totalHours|rank|count/,
  );
});

test('status changes come from audit events on that date', async () => {
  const events = [
    { at: '2026-10-31T15:59:59Z', from: 'todo', to: 'in_progress' },
    { at: '2026-10-31T16:00:00Z', from: 'todo', to: 'in_progress' },
    { at: '2026-11-01T15:59:59Z', from: 'in_progress', to: 'done' },
    { at: '2026-11-01T16:00:00Z', from: 'done', to: 'todo' },
  ];
  for (const event of events) {
    await testDb()
      .insert(auditEvents)
      .values({
        actorId: f.owner.userId,
        actorType: 'user',
        actingAs: 'owner',
        action: 'workItem.update',
        objectType: 'work_item',
        objectId: f.task.id,
        before: { status: event.from, description: '不应返回的完整快照' },
        after: { status: event.to },
        createdAt: new Date(event.at),
      });
  }
  await testDb()
    .insert(auditEvents)
    .values({
      actorId: f.owner.userId,
      actorType: 'user',
      action: 'workItem.update',
      objectType: 'work_item',
      objectId: f.task.id,
      before: { status: 'todo' },
      after: { status: 'todo', title: '只改标题' },
      createdAt: new Date('2026-11-01T03:00:00Z'),
    });
  const summary = await f
    .api(f.root)
    .summary.forScope({ scopeId: f.scope.id, date });
  expect(
    summary.statusChanges.map((event) => [
      event.beforeStatus,
      event.afterStatus,
    ]),
  ).toEqual([
    ['todo', 'in_progress'],
    ['in_progress', 'done'],
  ]);
  expect(JSON.stringify(summary)).not.toContain('不应返回的完整快照');
});

test('one output is not counted twice for a referenced item', async () => {
  const row = await record({
    outputText: '虚构同一成果',
    helpText: '请协助复核',
  });
  await testDb()
    .insert(projectReleaseLinks)
    .values({ projectId: f.unrelated.id, releaseId: f.scope.id });
  await testDb()
    .insert(projectItemRefs)
    .values({ projectId: f.unrelated.id, workItemId: f.task.id });
  expect(ids(await forTeam(date)).filter((id) => id === row.id)).toHaveLength(
    1,
  );
  const summary = await f
    .api(f.refRoot)
    .summary.forScope({ scopeId: f.refProject.id, date });
  expect(ids(summary)).toEqual([row.id]);
  expect(summary.helpNeeds.fromRecords.map((r) => r.id)).toEqual([row.id]);
});

test('moving an item removes stale project references and follows its current scope', async () => {
  const row = await record();
  await testDb()
    .update(workItems)
    .set({ scopeId: f.unrelated.id })
    .where(eq(workItems.id, f.task.id));
  expect(
    ids(await f.api(f.root).summary.forScope({ scopeId: f.scope.id, date })),
  ).toEqual([]);
  expect(
    ids(
      await f
        .api(f.refRoot)
        .summary.forScope({ scopeId: f.refProject.id, date }),
    ),
  ).toEqual([]);
  const summary = await f
    .api(f.unrelatedRoot)
    .summary.forScope({ scopeId: f.unrelated.id, date });
  expect(summary.records[0]?.items[0]).toMatchObject({
    id: row.id,
    scopeId: f.unrelated.id,
  });
});

test('due soon uses the next three workdays; completed and cancelled items are excluded', async () => {
  const due = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
    plannedDue: '2026-11-10',
  });
  const today = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
    plannedDue: '2026-11-05',
  });
  const overdue = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
    plannedDue: '2026-11-04',
  });
  for (const patch of [
    { plannedDue: '2026-11-11' },
    { plannedDue: '2026-11-04', status: 'done' as const },
    {
      plannedDue: '2026-11-04',
      status: 'cancelled' as const,
      cancelReason: '虚构取消原因',
    },
  ])
    await makeWorkItem(testDb(), {
      scopeId: f.scope.id,
      ownerId: f.owner.userId,
      ...patch,
    });
  const summary = await f
    .api(f.root)
    .summary.forScope({ scopeId: f.scope.id, date: '2026-11-05' });
  expect(summary.dueAndOverdue.dueSoon.map((r) => r.id).sort()).toEqual(
    [due.id, today.id].sort(),
  );
  expect(summary.dueAndOverdue.overdue.map((r) => r.id)).toEqual([overdue.id]);
});

test('leave, departed members and calendar exceptions affect missing records', async () => {
  const departed = await makeUser(testDb(), {
    groupId: f.group.id,
    status: 'departed',
  });
  await testDb().insert(userUnavailability).values({
    userId: f.owner.userId,
    startDate: date,
    endDate: date,
    kind: 'leave',
  });
  const summary = await f
    .api(f.leader)
    .summary.forGroup({ groupId: f.group.id, date });
  expect(summary.missing).toEqual([]);
  expect(summary.missing.map((r) => r.userId)).not.toContain(departed.userId);
  await testDb()
    .insert(calendarExceptions)
    .values({ date: '2026-11-13', isWorkday: true });
  expect(
    (
      await f
        .api(f.leader)
        .summary.forGroup({ groupId: f.group.id, date: '2026-11-13' })
    ).missing.map((r) => r.userId),
  ).toEqual([f.owner.userId]);
});

test('risks and resource needs are scoped and risk closures use the audit date', async () => {
  const [risk] = await testDb()
    .insert(riskItems)
    .values({
      title: '虚构已关闭问题',
      kind: 'issue',
      handlerId: f.owner.userId,
      status: 'closed',
      closeResult: '已修复',
      createdAt: new Date('2026-11-01T00:00:00+08:00'),
    })
    .returning();
  if (!risk) throw new Error('未创建风险');
  await testDb()
    .insert(riskItemLinks)
    .values([
      { riskItemId: risk.id, workItemId: f.task.id },
      { riskItemId: risk.id, scopeId: f.unrelated.id },
    ]);
  await testDb()
    .insert(auditEvents)
    .values({
      actorId: f.owner.userId,
      actorType: 'user',
      action: 'risk.close',
      objectType: 'risk_item',
      objectId: risk.id,
      before: { status: 'open' },
      after: { status: 'closed' },
      createdAt: new Date('2026-11-01T15:59:59Z'),
    });
  await testDb().insert(resourceNeeds).values({
    workItemId: f.task.id,
    kind: '虚构设备',
    description: '需要测试设备',
  });
  const other = await makeWorkItem(testDb(), {
    scopeId: f.unrelated.id,
    ownerId: f.owner.userId,
  });
  await testDb()
    .insert(resourceNeeds)
    .values({ workItemId: other.id, kind: '不可见需求' });
  const summary = await f
    .api(f.refRoot)
    .summary.forScope({ scopeId: f.refProject.id, date });
  expect(summary.risks.opened.map((r) => r.id)).toEqual([risk.id]);
  expect(summary.risks.closed.map((r) => r.id)).toEqual([risk.id]);
  expect(summary.pending.risks).toEqual([]);
  expect(summary.helpNeeds.resourceNeeds).toEqual([
    expect.objectContaining({ workItemId: f.task.id, kind: '虚构设备' }),
  ]);
  expect(JSON.stringify(summary)).not.toContain(f.unrelated.id);
});

test('group summaries do not include records from other groups', async () => {
  await record();
  const outsider = await record({ ownerId: f.outsider.userId });
  const summary = await f
    .api(f.leader)
    .summary.forGroup({ groupId: f.group.id, date });
  expect(ids(summary)).not.toContain(outsider.id);
  expect(summary.records.map((r) => r.ownerId)).toEqual([f.owner.userId]);
});

test('summary notification resolves the original date, including reruns', async () => {
  await summaryReady(
    testDb(),
    new Date('2026-11-16T09:00:00+08:00'),
    '2026-11-05',
  );
  const result = await f.api(f.root).notification.list();
  expect(result.items.find((r) => r.kind === 'summary_ready')).toMatchObject({
    summaryDate: '2026-11-05',
  });
});

test('summary target choices expose only authorized scopes and groups with pagination', async () => {
  const root = await f.api(f.root).summary.targets({ kind: 'scope', limit: 1 });
  expect(root.items).toEqual([{ id: f.scope.id, name: f.scope.name }]);
  expect(
    (await f.api(f.member).summary.targets({ kind: 'scope' })).items,
  ).toEqual([]);
  const leader = await f.api(f.leader).summary.targets({ kind: 'group' });
  expect(leader.items).toEqual([{ id: f.group.id, name: '虚构记录小组' }]);
  expect(
    (await f.api(f.owner).summary.targets({ kind: 'group' })).items,
  ).toEqual([]);
  const first = await f
    .api(f.admin)
    .summary.targets({ kind: 'scope', limit: 1 });
  expect(first.nextCursor).toBeTruthy();
  const second = await f.api(f.admin).summary.targets({
    kind: 'scope',
    limit: 1,
    cursor: first.nextCursor ?? undefined,
  });
  expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
});
