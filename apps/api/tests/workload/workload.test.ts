import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { calendarExceptions } from '../../src/core/schema.js';
import { groups, userUnavailability } from '../../src/modules/org/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { workItemCollaborators } from '../../src/modules/workitems/schema.js';
import {
  availableWorkdays,
  type Commitment,
  commitmentsUntil,
  historicalHours,
  redactFor,
  timeConflicts,
} from '../../src/modules/workload/service.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';

test('commitments include owned and collaborating unfinished items up to the date', async () => {
  const db = testDb();
  const owner = await makeUser(db);
  const collaborator = await makeUser(db);
  const other = await makeUser(db);
  const scope = await makeProject(db, { rootOwnerId: owner.userId });
  const fields = { scopeId: scope.id, ownerId: owner.userId };
  const shared = await makeWorkItem(db, {
    ...fields,
    status: 'in_progress',
    plannedStart: '2026-12-01',
    plannedDue: '2026-12-20',
    estimateHours: 3.5,
  });
  const undated = await makeWorkItem(db, fields);
  const done = await makeWorkItem(db, { ...fields, status: 'done' });
  await makeWorkItem(db, {
    ...fields,
    status: 'cancelled',
    cancelReason: '虚构取消原因',
  });
  await makeWorkItem(db, { ...fields, plannedStart: '2026-12-02' });
  await makeWorkItem(db, { ...fields, ownerId: other.userId });
  await makeWorkItem(db, {
    ...fields,
    ownerId: other.userId,
    type: 'milestone',
    acceptanceOwnerId: collaborator.userId,
  });
  await db.insert(workItemCollaborators).values([
    { workItemId: shared.id, userId: owner.userId },
    { workItemId: shared.id, userId: collaborator.userId },
    { workItemId: done.id, userId: collaborator.userId },
  ]);

  const result = await commitmentsUntil(
    db,
    [owner.userId.toUpperCase(), collaborator.userId],
    '2026-12-01',
  );
  expect(
    result
      .get(owner.userId.toUpperCase())
      ?.map((item) => item.workItemId)
      .sort(),
  ).toEqual([shared.id, undated.id].sort());
  expect(result.get(collaborator.userId)).toEqual([
    {
      workItemId: shared.id,
      scopeId: scope.id,
      title: shared.title,
      start: '2026-12-01',
      due: '2026-12-20',
      estimateHours: 3.5,
    },
  ]);
});

test('items in scopes the viewer cannot read come back as occupied only', async () => {
  const db = testDb();
  const owner = await makeUser(db);
  const viewer = await makeUser(db, {
    roles: ['business'],
    mustChangePassword: false,
  });
  const scope = await makeProject(db, {
    rootOwnerId: owner.userId,
    isExternal: false,
  });
  const item = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
    plannedStart: '2026-12-01',
    plannedDue: '2026-12-20',
    estimateHours: 12,
  });
  const commitment = {
    workItemId: item.id,
    scopeId: scope.id,
    title: item.title,
    start: '2026-12-01',
    due: '2026-12-20',
    estimateHours: 12,
  };
  const view = await redactFor(db, viewer, [commitment]);
  expect(view).toEqual([
    { occupied: true, start: '2026-12-01', due: '2026-12-20' },
  ]);
  expect(await redactFor(db, owner, [commitment])).toEqual([commitment]);

  const res = await callerFor(db, viewer).workload.forUsers({
    userIds: [owner.userId],
    until: '2026-12-20',
  });
  expect(res[0]?.commitments).toEqual(view);
});

test('time conflicts include overlapping endpoints and use a sole known date as a point', () => {
  const fields = {
    workItemId: '虚构工作项',
    scopeId: '虚构项目',
    title: '虚构任务',
    estimateHours: null,
  };
  const items: Commitment[] = [
    { ...fields, start: '2026-12-01', due: '2026-12-10' },
    { ...fields, start: '2026-12-12', due: '2026-12-20' },
    { ...fields, start: null, due: '2026-12-11' },
    { ...fields, start: '2026-12-11', due: null },
    { ...fields, start: '2026-12-01', due: '2026-12-09' },
    { ...fields, start: '2026-12-13', due: null },
    { ...fields, start: null, due: null },
  ];
  expect(
    timeConflicts(items, { from: '2026-12-10', to: '2026-12-12' }),
  ).toEqual(items.slice(0, 4));
  expect(
    timeConflicts(items, { from: '2026-12-12', to: '2026-12-10' }),
  ).toEqual([]);
});

test('available workdays skip rest days, holidays and unavailability', async () => {
  const db = testDb();
  const member = await makeUser(db);
  const other = await makeUser(db);
  await db.insert(calendarExceptions).values([
    { date: '2026-12-08', isWorkday: false },
    { date: '2026-12-11', isWorkday: true },
  ]);
  await db.insert(userUnavailability).values([
    {
      userId: member.userId,
      startDate: '2026-12-06',
      endDate: '2026-12-07',
      kind: 'leave',
    },
    {
      userId: member.userId,
      startDate: '2026-12-07',
      endDate: '2026-12-07',
      kind: 'unavailable',
    },
    {
      userId: member.userId,
      startDate: '2026-12-10',
      endDate: '2026-12-10',
      kind: 'unavailable',
    },
    {
      userId: other.userId,
      startDate: '2026-12-09',
      endDate: '2026-12-09',
      kind: 'leave',
    },
  ]);
  // 12 月 9 日是工作日，11 日是调休补班，12 日照常休息。
  expect(
    await availableWorkdays(db, member.userId, '2026-12-07', '2026-12-12'),
  ).toBe(2);
  expect(
    await availableWorkdays(db, member.userId, '2026-12-11', '2026-12-11'),
  ).toBe(1);
});

test('historical hours sum record hours per item, including imported OA records', async () => {
  const db = testDb();
  const owner = await makeUser(db);
  const collaborator = await makeUser(db);
  const scope = await makeProject(db, { rootOwnerId: owner.userId });
  const itemFields = { scopeId: scope.id, ownerId: owner.userId };
  const first = await makeWorkItem(db, itemFields);
  const second = await makeWorkItem(db, itemFields);
  const withoutHours = await makeWorkItem(db, itemFields);
  const unrequested = await makeWorkItem(db, itemFields);
  const fields = {
    ownerId: owner.userId,
    createdBy: owner.userId,
    updatedBy: owner.userId,
    workDate: '2026-12-01',
    doneText: '虚构记录',
  };
  await db.insert(workRecords).values([
    { ...fields, workItemId: first.id, hours: 1.5 },
    {
      ...fields,
      ownerId: collaborator.userId,
      workItemId: first.id,
      hours: 2.25,
      source: 'oa',
      sourceId: '虚构导入记录',
    },
    { ...fields, workItemId: second.id, hours: 0 },
    { ...fields, workItemId: withoutHours.id, hours: null },
    { ...fields, workItemId: unrequested.id, hours: 8 },
    { ...fields, scopeId: scope.id, hours: 12 },
  ]);

  expect(
    await historicalHours(db, [first.id, second.id, withoutHours.id]),
  ).toEqual(
    new Map([
      [first.id, 3.75],
      [second.id, 0],
    ]),
  );
  expect(await historicalHours(db, [])).toEqual(new Map());
});

function responseKeys(value: unknown): string[] {
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, nested]) => [
    key,
    ...responseKeys(nested),
  ]);
}

test('the response has no totals, rankings or per-person comparisons', async () => {
  const db = testDb();
  const manager = await makeUser(db, {
    roles: ['team_manager'],
    mustChangePassword: false,
  });
  const zhang = await makeUser(db, { displayName: '张明' });
  const bai = await makeUser(db, { displayName: '白宁' });
  const scope = await makeProject(db, { rootOwnerId: manager.userId });
  const item = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: bai.userId,
    title: '虚构设备检查',
  });
  const res = await callerFor(db, manager).workload.forUsers({
    userIds: [zhang.userId, bai.userId, bai.userId.toUpperCase()],
    until: '2026-12-20',
  });
  expect(JSON.stringify(res)).not.toMatch(/rank|score|total/i);
  expect(responseKeys(res)).not.toContainEqual(
    expect.stringMatching(/rank|score|total/i),
  );
  expect(res).toEqual([
    {
      userId: bai.userId,
      name: '白宁',
      commitments: [
        {
          workItemId: item.id,
          scopeId: scope.id,
          title: '虚构设备检查',
          start: null,
          due: null,
          estimateHours: null,
        },
      ],
    },
    { userId: zhang.userId, name: '张明', commitments: [] },
  ]);
});

test('visible workload preserves member names and work item titles verbatim', async () => {
  const db = testDb();
  const manager = await makeUser(db, {
    roles: ['team_manager'],
    mustChangePassword: false,
  });
  const member = await makeUser(db, { displayName: '虚构成员 Rank' });
  const scope = await makeProject(db, { rootOwnerId: manager.userId });
  const item = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: member.userId,
    title: 'Total station 校准',
  });

  const res = await callerFor(db, manager).workload.forUsers({
    userIds: [member.userId],
    until: '2026-12-20',
  });
  expect(res).toMatchObject([
    {
      userId: member.userId,
      name: '虚构成员 Rank',
      commitments: [{ workItemId: item.id, title: 'Total station 校准' }],
    },
  ]);
});

test('group leaders can query only members of groups they lead', async () => {
  const db = testDb();
  const lead = await makeUser(db, { mustChangePassword: false });
  const [group] = await db
    .insert(groups)
    .values({
      name: '虚构组',
      leaderId: lead.userId,
    })
    .returning();
  const member = await makeUser(db, { groupId: group?.id });
  const outsider = await makeUser(db, { mustChangePassword: false });
  const admin = await makeUser(db, {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  });
  const input = { userIds: [member.userId], until: '2026-12-20' };
  const inaccessible = { code: 'FORBIDDEN', cause: { code: 'INACCESSIBLE' } };
  const leadCaller = callerFor(db, lead).workload;
  expect(await leadCaller.forUsers(input)).toMatchObject([
    { userId: member.userId },
  ]);
  await expect(
    leadCaller.forUsers({
      ...input,
      userIds: [member.userId, outsider.userId],
    }),
  ).rejects.toMatchObject(inaccessible);
  await expect(
    callerFor(db, outsider).workload.forUsers({
      ...input,
      userIds: [outsider.userId],
    }),
  ).rejects.toMatchObject(inaccessible);
  const adminCaller = callerFor(db, admin).workload;
  expect(
    await adminCaller.forUsers({ ...input, userIds: [outsider.userId] }),
  ).toMatchObject([{ userId: outsider.userId }]);
  await expect(
    adminCaller.forUsers({ ...input, userIds: [randomUUID()] }),
  ).rejects.toMatchObject(inaccessible);
});

test('estimate_hours is optional', async () => {
  const db = testDb();
  const owner = await makeUser(db, { mustChangePassword: false });
  const scope = await makeProject(db, { rootOwnerId: owner.userId });
  const caller = callerFor(db, owner).workItem;
  const item = await caller.create({
    scopeId: scope.id,
    ownerId: owner.userId,
    type: 'task',
    title: '虚构未估算事项',
  });
  expect(item.estimateHours).toBeNull();
  const estimated = await caller.update({
    id: item.id,
    expectedVersion: item.version,
    estimateHours: 2.5,
  });
  const updated = await caller.update({
    id: item.id,
    expectedVersion: estimated.version,
    title: '虚构事项新标题',
  });
  expect(updated.estimateHours).toBe(2.5);
});
