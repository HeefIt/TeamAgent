import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { calendarExceptions } from '../../src/core/schema.js';
import {
  domains,
  groups,
  userUnavailability,
} from '../../src/modules/org/schema.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
import {
  projectItemRefs,
  projectReleaseLinks,
  scopeMembers,
  scopes,
} from '../../src/modules/scopes/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { progressOf } from '../../src/modules/workitems/service.js';
import { testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';
import { fixture } from '../records/fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture(testDb());
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-08T00:30:00+08:00'));
});
afterEach(() => vi.useRealTimers());
const my = async (date = '2026-11-08') => {
  vi.setSystemTime(new Date(`${date}T00:30:00+08:00`));
  return f.api().center.my();
};
const forbidden = (result: Promise<unknown>) =>
  expect(result).rejects.toMatchObject({
    code: 'FORBIDDEN',
    cause: { code: 'INACCESSIBLE' },
  });
async function risk(patch: Partial<typeof riskItems.$inferInsert> = {}) {
  const [row] = await testDb()
    .insert(riskItems)
    .values({
      title: '虚构待处理阻塞',
      kind: 'blocker',
      handlerId: f.owner.userId,
      dueDate: '2026-11-09',
      ...patch,
    })
    .returning();
  if (!row) throw new Error('未创建事项');
  await testDb()
    .insert(riskItemLinks)
    .values({ riskItemId: row.id, workItemId: f.task.id });
  return row;
}

test('my center shows tasks, today plan, blockers, todos, week plan, events, mentions and new feedback', async () => {
  await testDb()
    .update(workItems)
    .set({ needsRecheck: true })
    .where(eq(workItems.id, f.task.id));
  const record = await f.create({
    workDate: '2026-11-05',
    nextText: '周四写的下一步',
  });
  const blocker = await risk();
  await f
    .api()
    .plan.create({ weekStart: '2026-11-08', detail: '虚构本周计划' });
  await f.api(f.member).event.create({
    title: '虚构当天会议',
    startDate: '2026-11-08',
    startTime: '09:00',
    endTime: '10:00',
    participantUserIds: [f.owner.userId],
  });
  await f.api(f.member).memo.create({
    kind: 'long_term',
    text: '虚构提及内容',
    mentionUserIds: [f.owner.userId],
  });
  await f.api(f.leader).feedback.commentDay({
    ownerId: f.owner.userId,
    date: '2026-11-05',
    text: '虚构反馈',
  });
  const result = await my();
  expect(result.date).toBe('2026-11-08');
  expect(result.tasks.items).toContainEqual(
    expect.objectContaining({ id: f.task.id, hasOpenBlocker: true }),
  );
  expect(result.todayPlan).toContainEqual(
    expect.objectContaining({
      id: record.id,
      text: '周四写的下一步',
      version: record.version,
      scopeId: f.scope.id,
    }),
  );
  expect(result.blockers.items).toContainEqual(
    expect.objectContaining({ id: blocker.id }),
  );
  expect(result.todos).toContainEqual({
    kind: 'risk',
    objectType: 'risk_item',
    objectId: blocker.id,
    title: blocker.title,
    dueDate: '2026-11-09',
  });
  expect(result.todos).toContainEqual({
    kind: 'needs_recheck',
    objectType: 'work_item',
    objectId: f.task.id,
    title: f.task.title,
    dueDate: null,
  });
  expect(result.weekPlan.items[0]?.detail).toBe('虚构本周计划');
  expect(result.events.items[0]?.title).toBe('虚构当天会议');
  expect(result.mentions.items[0]?.text).toBe('虚构提及内容');
  expect(result.feedback.items[0]?.date).toBe('2026-11-05');
});

test('today plan comes from the previous workday, skipping rest days', async () => {
  await f.create({ workDate: '2026-11-05', nextText: '周四写的下一步' });
  await f.create({ workDate: '2026-11-06', nextText: '休息日填写的计划' });
  // biome-ignore lint/style/noNonNullAssertion: 保留 brief 指定的断言。
  expect((await my('2026-11-08')).todayPlan[0]!.text).toBe('周四写的下一步');
  await testDb()
    .insert(calendarExceptions)
    .values({ date: '2026-11-05', isWorkday: false });
  await f.create({ workDate: '2026-11-04', nextText: '调休前的计划' });
  expect((await my()).todayPlan[0]?.text).toBe('调休前的计划');
});

test('record reminder appears only when today is a workday and nothing is written', async () => {
  expect((await my()).recordReminder).toBe(true);
  expect((await my('2026-11-06')).recordReminder).toBe(false);
  await f.create({ workDate: '2026-11-08' });
  expect((await my()).recordReminder).toBe(false);
  await testDb().insert(userUnavailability).values({
    userId: f.owner.userId,
    kind: 'leave',
    startDate: '2026-11-09',
    endDate: '2026-11-09',
  });
  expect((await my('2026-11-09')).recordReminder).toBe(false);
});

test('deferred items are left out of todos until they resume, but deferred blockers still show as blockers', async () => {
  const row = await risk({
    status: 'deferred',
    deferredFrom: 'open',
    deferredUntil: '2026-11-10',
  });
  expect((await my()).todos).not.toContainEqual(
    expect.objectContaining({ objectId: row.id }),
  );
  expect((await my()).blockers.items).toContainEqual(
    expect.objectContaining({ id: row.id, status: 'deferred' }),
  );
  expect((await my()).tasks.items[0]?.hasOpenBlocker).toBe(true);
  await f.api().risk.undefer({ id: row.id, expectedVersion: row.version });
  expect((await my()).todos).toContainEqual(
    expect.objectContaining({ objectId: row.id }),
  );
});

test('a group lead sees task cards of their group even without project membership', async () => {
  const result = await f
    .api(f.leader)
    .center.groupLead({ groupId: f.group.id });
  expect(result.tasks.items).toEqual([
    {
      title: f.task.title,
      owner: { id: f.owner.userId, name: '虚构成员' },
      status: 'todo',
    },
  ]);
  expect(JSON.stringify(result.tasks.items)).not.toContain(f.scope.id);
  await forbidden(f.api(f.leader).scope.get({ id: f.scope.id }));
});

test('another group lead sees nothing of this group', async () => {
  await testDb()
    .insert(groups)
    .values({ name: '其他虚构小组', leaderId: f.outsider.userId });
  await forbidden(f.api(f.outsider).center.groupLead({ groupId: f.group.id }));
  await forbidden(f.api(f.admin).center.groupLead({ groupId: randomUUID() }));
});

test('member profile is limited to self, direct lead, team manager and admin', async () => {
  for (const actor of [f.owner, f.leader, f.manager, f.admin])
    await expect(
      f.api(actor).org.memberProfile({ userId: f.owner.userId }),
    ).resolves.toMatchObject({ member: { id: f.owner.userId } });
  for (const actor of [f.member, f.root, f.outsider, f.refRoot])
    await forbidden(f.api(actor).org.memberProfile({ userId: f.owner.userId }));
  await forbidden(f.api(f.admin).org.memberProfile({ userId: randomUUID() }));
  await testDb()
    .update(groups)
    .set({ leaderId: null })
    .where(eq(groups.id, f.group.id));
  await forbidden(
    f.api(f.leader).org.memberProfile({ userId: f.owner.userId }),
  );
  await expect(
    f.api(f.manager).org.memberProfile({ userId: f.owner.userId }),
  ).resolves.toBeDefined();
});

test('member profile shows work info and availability but no capability conclusion', async () => {
  await f.create();
  await f.api().plan.create({ weekStart: '2026-11-08', detail: '虚构周安排' });
  await testDb().insert(userUnavailability).values({
    userId: f.owner.userId,
    kind: 'leave',
    startDate: '2026-11-09',
    endDate: '2026-11-10',
    note: '虚构请假',
  });
  const profile = await f
    .api(f.leader)
    .org.memberProfile({ userId: f.owner.userId });
  expect(profile.tasks.items[0]?.title).toBe(f.task.title);
  expect(profile.availability.items[0]?.startDate).toBe('2026-11-09');
  expect(profile.availability.items[0]?.userName).toBe('虚构成员');
  expect(profile.records.items[0]?.doneText).toBe('虚构已完成内容');
  expect(profile.weekPlan.items[0]?.detail).toBe('虚构周安排');
  expect(profile.member).not.toHaveProperty('passwordHash');
  expect(profile).not.toHaveProperty('capability');
  expect(profile).not.toHaveProperty('capabilityConclusion');
});

test('role overviews enforce access and use the current scope of moved work items and risks', async () => {
  const row = await risk({
    level: 'L3',
    status: 'deferred',
    deferredFrom: 'open',
    deferredUntil: '2026-12-01',
  });
  await testDb()
    .update(workItems)
    .set({ scopeId: f.unrelated.id })
    .where(eq(workItems.id, f.task.id));
  const old = await f.api(f.root).center.scopeOwner();
  expect(old.risks.items.map((r) => r.id)).not.toContain(row.id);
  const current = await f.api(f.unrelatedRoot).center.scopeOwner();
  expect(current.risks.items.map((r) => r.id)).toContain(row.id);
  expect(current.pending.items.map((r) => r.id)).toContain(row.id);
  await forbidden(f.api().center.teamManager());
  const team = await f.api(f.manager).center.teamManager();
  expect(team.majorRisks.items.map((r) => r.id)).toContain(row.id);
  expect(team.pending.items.map((r) => r.id)).toContain(row.id);
  expect((await f.api().center.scopeOwner()).scopes.items).toEqual([]);
  await testDb()
    .update(scopes)
    .set({ plannedEnd: '2026-11-20' })
    .where(eq(scopes.id, f.scope.id));
  expect(
    (await f.api(f.root).center.scopeOwner()).scopes.items[0]?.plannedEnd,
  ).toBe('2026-11-20');
});

test('group tasks include collaborators without leaking project fields', async () => {
  const outsider = await makeUser(testDb());
  const item = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: outsider.userId,
    title: '虚构协作任务',
  });
  const { workItemCollaborators } = await import(
    '../../src/modules/workitems/schema.js'
  );
  await testDb()
    .insert(workItemCollaborators)
    .values({ workItemId: item.id, userId: f.owner.userId });
  const result = await f
    .api(f.leader)
    .center.groupLead({ groupId: f.group.id });
  expect(result.tasks.items).toContainEqual({
    title: '虚构协作任务',
    owner: { id: outsider.userId, name: '虚构成员' },
    status: 'todo',
  });
});

test('my center only lists blockers affecting my work or assigned to me and rechecks I can handle', async () => {
  const other = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: f.member.userId,
    needsRecheck: true,
  });
  const { workItemCollaborators } = await import(
    '../../src/modules/workitems/schema.js'
  );
  await testDb()
    .insert(workItemCollaborators)
    .values({ workItemId: other.id, userId: f.owner.userId });
  const unrelated = await risk({ handlerId: f.member.userId });
  await testDb()
    .update(riskItemLinks)
    .set({ workItemId: null, scopeId: f.scope.id })
    .where(eq(riskItemLinks.riskItemId, unrelated.id));
  const child = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: f.member.userId,
    parentId: f.task.id,
  });
  const affected = await risk({ handlerId: f.member.userId });
  await testDb()
    .update(riskItemLinks)
    .set({ workItemId: child.id })
    .where(eq(riskItemLinks.riskItemId, affected.id));
  const result = await my();
  expect(result.todos.map((t) => t.objectId)).not.toContain(other.id);
  expect(result.blockers.items.map((r) => r.id)).not.toContain(unrelated.id);
  expect(result.blockers.items.map((r) => r.id)).toContain(affected.id);
});

test('group cards and member lists are bounded and can be paged without duplicates', async () => {
  const bulk = Array.from({ length: 52 }, (_, index) => ({
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
    type: 'task' as const,
    title: `虚构分页任务${index}`,
  }));
  await testDb().insert(workItems).values(bulk);
  const first = await f.api(f.leader).center.groupLead({ groupId: f.group.id });
  expect(first.tasks.items).toHaveLength(50);
  expect(first.tasks.nextCursor).toEqual(expect.any(String));
  const second = await f.api(f.leader).center.groupLead({
    groupId: f.group.id,
    cursors: { tasks: first.tasks.nextCursor ?? undefined },
  });
  expect(second.tasks.items).toHaveLength(3);
  expect(
    new Set([...first.tasks.items, ...second.tasks.items].map((t) => t.title))
      .size,
  ).toBe(53);
  expect(second.tasks.nextCursor).toBeNull();
});

test('group records and plans identify their owners even when the member list is on another page', async () => {
  await f.create({ workDate: '2026-11-08' });
  await f
    .api()
    .plan.create({ weekStart: '2026-11-08', detail: '虚构有归属的计划' });
  const result = await f.api(f.leader).center.groupLead({
    groupId: f.group.id,
    cursors: { members: f.owner.userId },
  });
  expect(result.members.items).toEqual([]);
  expect(result.records.items[0]?.ownerName).toBe('虚构成员');
  expect(result.weekPlan.items[0]?.ownerName).toBe('虚构成员');
});

test('group overview preserves visible membership and uses resolved record scopes and lateness for all authorized roles', async () => {
  const onTime = await f.create({ workDate: '2026-11-08' });
  // 次一工作日汇总时间之后提交，再回看该业务日的总览投影。
  vi.setSystemTime(new Date('2026-11-09T23:59:00+08:00'));
  const late = await f.create({ workDate: '2026-11-08' });
  vi.setSystemTime(new Date('2026-11-08T00:30:00+08:00'));
  const plan = await f.api().plan.create({
    weekStart: '2026-11-08',
    detail: '虚构本组计划',
  });
  await f.api(f.outsider).record.create({
    workDate: '2026-11-08',
    doneText: '虚构外组记录',
  });
  await f.api(f.outsider).plan.create({
    weekStart: '2026-11-08',
    detail: '虚构外组计划',
  });
  for (const actor of [f.leader, f.manager, f.admin]) {
    const result = await f.api(actor).center.groupLead({ groupId: f.group.id });
    expect(result.records.items).toHaveLength(2);
    expect(result.records.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: onTime.id,
          scopeId: f.scope.id,
          late: false,
        }),
        expect.objectContaining({
          id: late.id,
          scopeId: f.scope.id,
          late: true,
        }),
      ]),
    );
    expect(result.weekPlan.items.map((p) => p.id)).toEqual([plan.id]);
  }
});

test('scope overview includes valid exact references and their deferred blockers once without opening the release or descendants', async () => {
  const milestone = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
    type: 'milestone',
    acceptanceOwnerId: f.root.userId,
    title: '虚构引用里程碑',
  });
  const child = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
    parentId: milestone.id,
    type: 'milestone',
    acceptanceOwnerId: f.root.userId,
    title: '不可扩大可见的子里程碑',
  });
  const secondProject = await makeProject(testDb(), {
    rootOwnerId: f.refRoot.userId,
  });
  await testDb()
    .insert(projectReleaseLinks)
    .values({ projectId: secondProject.id, releaseId: f.scope.id });
  await testDb()
    .insert(projectItemRefs)
    .values([
      { projectId: f.refProject.id, workItemId: milestone.id },
      { projectId: secondProject.id, workItemId: milestone.id },
    ]);
  const blocker = await risk({
    status: 'deferred',
    deferredFrom: 'open',
    deferredUntil: '2026-12-01',
  });
  await testDb()
    .update(riskItemLinks)
    .set({ workItemId: milestone.id })
    .where(eq(riskItemLinks.riskItemId, blocker.id));
  await testDb()
    .insert(riskItemLinks)
    .values({ riskItemId: blocker.id, scopeId: f.scope.id });
  await expect(
    f.api(f.refRoot).workItem.get({ id: milestone.id }),
  ).resolves.toMatchObject({ id: milestone.id });
  await expect(
    f.api(f.refRoot).risk.get({ id: blocker.id }),
  ).resolves.toMatchObject({ id: blocker.id });
  await forbidden(f.api(f.refRoot).scope.get({ id: f.scope.id }));
  await forbidden(f.api(f.refRoot).workItem.get({ id: child.id }));
  const overview = await f.api(f.refRoot).center.scopeOwner();
  expect(overview.milestones.items.map((w) => w.id)).toEqual([milestone.id]);
  expect([f.refProject.id, secondProject.id]).toContain(
    overview.milestones.items[0]?.viewScopeId,
  );
  expect(overview.risks.items.map((r) => r.id)).toEqual([blocker.id]);
  expect(overview.pending.items.map((r) => r.id)).toEqual([blocker.id]);
  const team = await f.api(f.manager).center.teamManager();
  expect(
    team.milestones.items.filter((w) => w.id === milestone.id),
  ).toHaveLength(1);
  expect(team.risks.items.filter((r) => r.id === blocker.id)).toHaveLength(1);
  // 引用项移出关联版本后，旧引用立即失效。
  await testDb()
    .update(workItems)
    .set({ scopeId: f.unrelated.id })
    .where(eq(workItems.id, milestone.id));
  const moved = await f.api(f.refRoot).center.scopeOwner();
  expect(moved.milestones.items).toEqual([]);
  expect(moved.risks.items).toEqual([]);
  expect(moved.pending.items).toEqual([]);
});

test('domain progress uses the same effective leaves as work item progress and excludes cancelled work', async () => {
  const [domain] = await testDb()
    .insert(domains)
    .values({ name: `虚构叶子领域-${randomUUID()}` })
    .returning();
  if (!domain) throw new Error('未创建领域');
  await testDb()
    .update(workItems)
    .set({ domainId: domain.id })
    .where(eq(workItems.id, f.task.id));
  await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
    parentId: f.task.id,
    domainId: domain.id,
    status: 'done',
  });
  await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
    parentId: f.task.id,
    domainId: domain.id,
    status: 'cancelled',
    cancelReason: '虚构取消',
  });
  expect(await progressOf(testDb(), f.task.id)).toBe(100);
  for (const overview of [
    await f.api(f.root).center.scopeOwner(),
    await f.api(f.manager).center.teamManager(),
  ]) {
    expect(overview.domainProgress.items).toContainEqual({
      id: domain.id,
      name: domain.name,
      total: 1,
      done: 1,
    });
  }
});

test('member profile includes current joined projects without tasks and filters them by the reader permission', async () => {
  const joined = await makeProject(testDb(), {
    rootOwnerId: f.root.userId,
    name: '虚构加入但暂无任务的项目',
  });
  await testDb()
    .insert(scopeMembers)
    .values({ scopeId: joined.id, userId: f.owner.userId });
  const self = await f.api().org.memberProfile({ userId: f.owner.userId });
  expect(self.projects.items).toContainEqual(
    expect.objectContaining({ id: joined.id, name: joined.name }),
  );
  const leader = await f
    .api(f.leader)
    .org.memberProfile({ userId: f.owner.userId });
  expect(leader.projects.items).toEqual([]);
  await testDb()
    .insert(scopeMembers)
    .values({ scopeId: joined.id, userId: f.leader.userId });
  expect(
    (
      await f.api(f.leader).org.memberProfile({ userId: f.owner.userId })
    ).projects.items.map((s) => s.id),
  ).toEqual([joined.id]);
  for (const reader of [f.manager, f.admin]) {
    const result = await f
      .api(reader)
      .org.memberProfile({ userId: f.owner.userId });
    expect(result.projects.items.map((s) => s.id)).toContain(joined.id);
    expect(result.projects.items.map((s) => s.id)).not.toContain(
      f.refProject.id,
    );
  }
  await testDb()
    .update(scopes)
    .set({ status: 'closed' })
    .where(eq(scopes.id, joined.id));
  expect(
    (
      await f.api().org.memberProfile({ userId: f.owner.userId })
    ).projects.items.map((s) => s.id),
  ).not.toContain(joined.id);
});
