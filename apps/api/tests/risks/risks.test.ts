import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { and, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Actor } from '../../src/core/authz.js';
import { todayInShanghai } from '../../src/core/calendar.js';
import type { Db } from '../../src/core/db.js';
import {
  auditEvents,
  notifications,
  reminderStates,
} from '../../src/core/schema.js';
import { groups, users } from '../../src/modules/org/schema.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
import {
  hasOpenBlocker,
  resumeDueDeferrals,
  riskRecipients,
} from '../../src/modules/risks/service.js';
import {
  projectItemRefs,
  projectReleaseLinks,
  scopeMembers,
} from '../../src/modules/scopes/schema.js';
import { workItemCollaborators } from '../../src/modules/workitems/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import {
  makeProject,
  makeRelease,
  makeUser,
  makeWorkItem,
} from '../helpers/factory.js';

let db: Db;
let root: Actor;
let registrant: Actor;
let handler: Actor;
let owner: Actor;
let collaborator: Actor;
let milestoneOwner: Actor;
let acceptanceOwner: Actor;
let otherProjectOwner: Actor;
let outsider: Actor;
let manager: Actor;
let admin: Actor;
let leader: Actor;
let scope: Awaited<ReturnType<typeof makeRelease>>;
let task: Awaited<ReturnType<typeof makeWorkItem>>;
let milestone: Awaited<ReturnType<typeof makeWorkItem>>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-08T00:30:00+08:00'));
  db = testDb();
  [
    root,
    registrant,
    handler,
    owner,
    collaborator,
    milestoneOwner,
    acceptanceOwner,
    otherProjectOwner,
    outsider,
    manager,
    admin,
    leader,
  ] = await Promise.all([
    makeUser(db, { mustChangePassword: false }),
    makeUser(db, { mustChangePassword: false }),
    makeUser(db, { mustChangePassword: false }),
    makeUser(db, { mustChangePassword: false }),
    makeUser(db, { mustChangePassword: false }),
    makeUser(db, { mustChangePassword: false }),
    makeUser(db, { mustChangePassword: false }),
    makeUser(db, { mustChangePassword: false }),
    makeUser(db, { mustChangePassword: false }),
    makeUser(db, { mustChangePassword: false, roles: ['team_manager'] }),
    makeUser(db, {
      mustChangePassword: false,
      roles: ['admin'],
      totpSecret: 'TESTONLY',
    }),
    makeUser(db, { mustChangePassword: false }),
  ]);
  const [group] = await db
    .insert(groups)
    .values({ name: '虚构小组', leaderId: leader.userId })
    .returning();
  if (!group) throw new Error('未创建虚构小组');
  await db
    .update(users)
    .set({ groupId: group.id })
    .where(eq(users.id, registrant.userId));
  scope = await makeRelease(db, { rootOwnerId: root.userId });
  await db
    .insert(scopeMembers)
    .values({ scopeId: scope.id, userId: registrant.userId });
  milestone = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: milestoneOwner.userId,
    type: 'milestone',
    acceptanceOwnerId: acceptanceOwner.userId,
  });
  task = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
    parentId: milestone.id,
  });
  await db
    .insert(workItemCollaborators)
    .values({ workItemId: task.id, userId: collaborator.userId });
  // 引用里程碑：下游根负责人受子任务风险影响，但不能读取该子任务。
  const project = await makeProject(db, {
    rootOwnerId: otherProjectOwner.userId,
  });
  await db
    .insert(projectReleaseLinks)
    .values({ projectId: project.id, releaseId: scope.id });
  await db
    .insert(projectItemRefs)
    .values({ projectId: project.id, workItemId: milestone.id });
});
afterEach(() => vi.useRealTimers());

function api(actor = registrant, key?: string) {
  return callerFor(db, actor, key).risk;
}
function fields() {
  return {
    kind: 'blocker' as const,
    title: '虚构供应问题',
    impact: '虚构交付影响',
    level: 'L1' as const,
    handlerId: handler.userId,
    links: [{ scopeId: scope.id, workItemId: task.id }],
  };
}
async function create(
  overrides: Partial<ReturnType<typeof fields>> = {},
): ReturnType<ReturnType<typeof api>['update']> {
  const result = await api().create({ ...fields(), ...overrides });
  return api().get(result);
}
async function notificationsFor(actor: Actor, id: string, kind?: string) {
  return db
    .select()
    .from(notifications)
    .where(
      and(
        eq(notifications.recipientId, actor.userId),
        eq(notifications.objectId, id),
        kind ? eq(notifications.kind, kind) : undefined,
      ),
    );
}
async function failure(p: Promise<unknown>, code = 'INACCESSIBLE') {
  await expect(p).rejects.toMatchObject({
    ...(code === 'INACCESSIBLE' ? { code: 'FORBIDDEN' } : {}),
    cause: { code },
  });
}
function version(r: { id: string; version: number }) {
  return { id: r.id, expectedVersion: r.version };
}
function tomorrow() {
  return todayInShanghai(new Date(Date.now() + 86400000));
}
async function deferred(status: 'open' | 'in_progress' = 'open') {
  let r = await create();
  if (status === 'in_progress')
    r = await api(handler).update({ ...version(r), status });
  return api(handler).defer({ ...version(r), deferredUntil: tomorrow() });
}

test('authorized risk edits and unchanged assignments retain a departed handler but new assignments require active users', async () => {
  let r = await create();
  await db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, handler.userId));
  r = await api(admin).update({
    ...version(r),
    response: '虚构历史问题后续说明',
  });
  expect(r).toMatchObject({
    handlerId: handler.userId,
    response: '虚构历史问题后续说明',
  });
  expect(
    await api(admin).assign({ ...version(r), handlerId: handler.userId }),
  ).toEqual(r);
  const departed = await makeUser(db, { status: 'departed' });
  await failure(
    api(admin).assign({ ...version(r), handlerId: departed.userId }),
    'INVALID_OWNER',
  );
  expect(
    await api(admin).assign({ ...version(r), handlerId: owner.userId }),
  ).toMatchObject({ handlerId: owner.userId, version: r.version + 1 });
});

test('AT-15: register, link, assign, track, close and query history without any AGENT', async () => {
  let r = await create({ links: [] });
  r = await api().update({ ...version(r), addLinks: fields().links });
  r = await api().assign({ ...version(r), handlerId: owner.userId });
  r = await api(owner).update({
    ...version(r),
    status: 'in_progress',
    response: '虚构应对措施',
    occurred: true,
  });
  r = await api(owner).addComment({ ...version(r), text: '虚构处理进展' });
  const closed = await api(owner).close({
    ...version(r),
    closeResult: '虚构解决结果',
  });
  expect(closed.status).toBe('closed');
  if (!('comments' in closed)) throw new Error('可读事项的关闭响应缺少详情');
  expect(closed.comments.map((c) => c.text)).toEqual(['虚构处理进展']);
  const history = await api(owner).history({ id: r.id });
  expect(history.items.map((e) => e.action).sort()).toEqual(
    [
      'risk.create',
      'risk.update',
      'risk.assign',
      'risk.update',
      'risk.addComment',
      'risk.close',
    ].sort(),
  );
  expect(
    history.items.every(
      (e) => e.actorType === 'user' && e.actorId && e.actingAs,
    ),
  ).toBe(true);
});

test('the assignee is notified', async () => {
  const r = await create();
  expect(await notificationsFor(handler, r.id, 'risk.assigned')).toHaveLength(
    1,
  );
  await api().assign({ ...version(r), handlerId: owner.userId });
  expect(await notificationsFor(owner, r.id, 'risk.assigned')).toHaveLength(1);
});

test('L1 notifies related members and the task owner', async () => {
  const r = await create();
  const recipients = await riskRecipients(db, r.id, 'L1');
  expect(recipients.map((x) => x.userId).sort()).toEqual(
    [handler, owner, collaborator].map((x) => x.userId).sort(),
  );
  const sent = await db
    .select()
    .from(notifications)
    .where(
      and(
        eq(notifications.objectId, r.id),
        eq(notifications.kind, 'risk.level'),
      ),
    );
  expect(sent.map((x) => x.recipientId).sort()).toEqual(
    recipients.map((x) => x.userId).sort(),
  );
});
test('L2 adds the milestone owner', async () => {
  const r = await create();
  expect(
    (await riskRecipients(db, r.id, 'L2')).map((x) => x.userId).sort(),
  ).toEqual(
    [handler, owner, collaborator, milestoneOwner].map((x) => x.userId).sort(),
  );
});
test('L3 adds the root owner, and root owners of projects referencing the item', async () => {
  const r = await create();
  expect(
    (await riskRecipients(db, r.id, 'L3')).map((x) => x.userId).sort(),
  ).toEqual(
    [handler, owner, collaborator, milestoneOwner, root, otherProjectOwner]
      .map((x) => x.userId)
      .sort(),
  );
});
test('raising the level notifies again; an unchanged level does not', async () => {
  let r = await create();
  r = await api().setLevel({ ...version(r), level: 'L2' });
  expect(await notificationsFor(handler, r.id, 'risk.level')).toHaveLength(2);
  r = await api().setLevel({ ...version(r), level: 'L2' });
  expect(await notificationsFor(handler, r.id, 'risk.level')).toHaveLength(2);
  await api().setLevel({ ...version(r), level: 'L3' });
  expect(await notificationsFor(handler, r.id, 'risk.level')).toHaveLength(3);
});
test('a recipient who cannot read the item gets a generic title', async () => {
  const risk = await create();
  await api().setLevel({ ...version(risk), level: 'L3' });
  const [n] = await notificationsFor(otherProjectOwner, risk.id);
  expect(n?.title).toBe('你的项目受一项严重风险影响');
  expect(n?.title).not.toContain(risk.title);
});
test('closing requires a result; reopening keeps history', async () => {
  let r = await create();
  await expect(
    api(handler).close({ ...version(r), closeResult: ' ' }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  const closed = await api(handler).close({
    ...version(r),
    closeResult: '已处理',
  });
  r = await api(handler).reopen(version(closed));
  expect(r.status).toBe('open');
  expect(
    (await api().history({ id: r.id })).items.some(
      (e) => e.action === 'risk.close' && e.after?.closeResult === '已处理',
    ),
  ).toBe(true);
});
test('an open blocker makes hasOpenBlocker true; closing makes it false', async () => {
  const r = await create();
  expect(await hasOpenBlocker(db, task.id)).toBe(true);
  expect(await hasOpenBlocker(db, milestone.id)).toBe(true);
  await api(handler).close({ ...version(r), closeResult: '已处理' });
  expect(await hasOpenBlocker(db, task.id)).toBe(false);
});
test('judging blocking is limited to the milestone acceptance owner', async () => {
  let r = await create();
  await failure(
    api(milestoneOwner).judgeBlocking({ ...version(r), blocksClosure: true }),
  );
  r = await api(acceptanceOwner).judgeBlocking({
    ...version(r),
    blocksClosure: true,
  });
  expect(r.judgedBy).toBe(acceptanceOwner.userId);
  r = await api(handler).update({
    ...version(r),
    dueReason: '等待样件',
    response: '持续跟踪',
  });
  r = await api(admin).judgeBlocking({
    ...version(r),
    blocksClosure: false,
    basis: '已安排复查',
  });
  expect(r.judgedBy).toBe(admin.userId);
  expect(r.closureBasis).toBe('已安排复查');
  r = await api(acceptanceOwner).judgeBlocking({
    ...version(r),
    blocksClosure: true,
  });
  expect(r.closureBasis).toBeNull();
});
test('only the handler can defer an open item, with a review date after today', async () => {
  let r = await create();
  await failure(api().defer({ ...version(r), deferredUntil: tomorrow() }));
  await expect(api(handler).defer(version(r) as never)).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
  for (const actor of [handler, admin]) {
    await failure(
      api(actor).defer({ ...version(r), deferredUntil: todayInShanghai() }),
      'VALIDATION',
    );
  }
  r = await api(admin).defer({ ...version(r), deferredUntil: tomorrow() });
  const closed = await api(handler).close({
    ...version(r),
    closeResult: '已解决',
  });
  await failure(
    api(handler).defer({ ...version(closed), deferredUntil: tomorrow() }),
    'VALIDATION',
  );
});
test('a deferred blocker still makes hasOpenBlocker true', async () => {
  await deferred();
  expect(await hasOpenBlocker(db, task.id)).toBe(true);
});
test('undefer, a level raise and expiry all restore the previous status and reset the reminder clock', async () => {
  for (const action of ['undefer', 'level', 'expiry']) {
    let r = await deferred('in_progress');
    await db.insert(reminderStates).values({
      kind: 'risk',
      objectId: r.id,
      recipientId: handler.userId,
      lastSentAt: new Date(0),
    });
    const now = new Date();
    if (action === 'undefer') r = await api(handler).undefer(version(r));
    if (action === 'level') {
      r = await api().setLevel({ ...version(r), level: 'L2' });
      expect(
        await notificationsFor(handler, r.id, 'risk.resumed'),
      ).toHaveLength(0);
      expect(await notificationsFor(handler, r.id, 'risk.level')).toHaveLength(
        2,
      );
    }
    if (action === 'expiry') {
      await db
        .update(riskItems)
        .set({ deferredUntil: todayInShanghai(now) })
        .where(eq(riskItems.id, r.id));
      await resumeDueDeferrals(db, now);
      r = await api().get({ id: r.id });
    }
    expect(r).toMatchObject({
      status: 'in_progress',
      deferredFrom: null,
      deferredUntil: null,
    });
    const [clock] = await db
      .select()
      .from(reminderStates)
      .where(eq(reminderStates.objectId, r.id));
    expect(clock?.lastSentAt?.getTime()).toBeGreaterThanOrEqual(now.getTime());
  }
});
test('resumeDueDeferrals restores items due today or earlier and notifies the handler once', async () => {
  const today = await deferred();
  const past = await deferred();
  const future = await deferred();
  await db
    .update(riskItems)
    .set({ deferredUntil: todayInShanghai() })
    .where(eq(riskItems.id, today.id));
  await db
    .update(riskItems)
    .set({ deferredUntil: '2020-01-01' })
    .where(eq(riskItems.id, past.id));
  const counts = await Promise.all([
    resumeDueDeferrals(db, new Date()),
    resumeDueDeferrals(db, new Date()),
  ]);
  expect(counts.reduce((a, b) => a + b, 0)).toBe(2);
  expect(await resumeDueDeferrals(db, new Date())).toBe(0);
  for (const r of [today, past]) {
    expect(await notificationsFor(handler, r.id, 'risk.resumed')).toHaveLength(
      1,
    );
    const [event] = await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.objectId, r.id),
          eq(auditEvents.action, 'risk.resumeDueDeferral'),
        ),
      );
    expect(event).toMatchObject({ actorType: 'system', actorId: null });
  }
  expect((await api().get({ id: future.id })).status).toBe('deferred');
});
test('deferring an L3 item notifies root owners of linked scopes; L1 and L2 do not', async () => {
  for (const level of ['L1', 'L2', 'L3'] as const) {
    let r = await create();
    r = await api().setLevel({ ...version(r), level });
    await api(handler).defer({ ...version(r), deferredUntil: tomorrow() });
    expect(await notificationsFor(root, r.id, 'risk.deferred')).toHaveLength(
      level === 'L3' ? 1 : 0,
    );
    expect(
      await notificationsFor(otherProjectOwner, r.id, 'risk.deferred'),
    ).toHaveLength(0);
  }
});
test('a deferred item can be closed directly; reassigning keeps the deferral', async () => {
  let r = await deferred();
  r = await api().assign({ ...version(r), handlerId: owner.userId });
  expect(r).toMatchObject({
    status: 'deferred',
    deferredUntil: tomorrow(),
    deferredFrom: 'open',
  });
  const closed = await api(owner).close({
    ...version(r),
    closeResult: '已解决',
  });
  expect(closed).toMatchObject({
    status: 'closed',
    deferredFrom: null,
    deferredUntil: null,
  });
});

test.each([
  ['a member of the linked project', true],
  ['the handler outside the project', true],
  ['a member of an unrelated project', false],
  ['team manager', true],
  ['admin', true],
] as const)('%s sees a linked risk item: %s', async (who, expected) => {
  const r = await create();
  const actor = {
    'a member of the linked project': registrant,
    'the handler outside the project': handler,
    'a member of an unrelated project': outsider,
    'team manager': manager,
    admin,
  }[who];
  const list = await api(actor).list();
  expect(list.items.some((x) => x.id === r.id)).toBe(expected);
  if (expected) expect((await api(actor).get({ id: r.id })).id).toBe(r.id);
  else {
    await failure(api(actor).get({ id: r.id }));
    await failure(api(actor).history({ id: r.id }));
  }
});
test.each([
  ['the registrant', true],
  ['the registrant group leader', true],
  ['the handler', true],
  ['team manager', true],
  ['another member', false],
  ['root owner of a project the registrant also works on', false],
] as const)('%s sees an unlinked risk item: %s', async (who, expected) => {
  const r = await create({ links: [] });
  const actor = {
    'the registrant': registrant,
    'the registrant group leader': leader,
    'the handler': handler,
    'team manager': manager,
    'another member': outsider,
    'root owner of a project the registrant also works on': root,
  }[who];
  expect((await api(actor).list()).items.some((x) => x.id === r.id)).toBe(
    expected,
  );
  if (expected) expect((await api(actor).get({ id: r.id })).id).toBe(r.id);
  else await failure(api(actor).get({ id: r.id }));
});
test('risk.get, risk.list and history return only the risk item fields', async () => {
  let r = await create();
  await db
    .update(riskItems)
    .set({ source: 'private-record', sourceId: 'private-source' })
    .where(eq(riskItems.id, r.id));
  // 历史按白名单投影，防止将来来源模块误带额外字段。
  await db.insert(auditEvents).values({
    actorId: registrant.userId,
    actorType: 'user',
    actingAs: 'self',
    action: 'risk.update',
    objectType: 'risk_item',
    objectId: r.id,
    after: {
      title: r.title,
      hours: 999,
      workRecord: '机密',
      sourceId: 'private-source',
    },
  });
  r = await api().get({ id: r.id });
  const allowed = [
    'id',
    'version',
    'createdAt',
    'updatedAt',
    'kind',
    'title',
    'impact',
    'level',
    'handlerId',
    'status',
    'deferredUntil',
    'deferredFrom',
    'response',
    'occurred',
    'closeResult',
    'blocksClosure',
    'closureBasis',
    'judgedBy',
    'judgedAt',
    'dueDate',
    'dueReason',
    'links',
    'comments',
  ];
  expect(Object.keys(r).sort()).toEqual(
    [...allowed, 'fromSuggestion', 'fromAlert', 'escalations'].sort(),
  );
  expect(r).toMatchObject({ fromAlert: null, escalations: [] });
  const list = await api().list();
  const listed = list.items.find((x) => x.id === r.id);
  expect(listed).toBeDefined();
  expect(Object.keys(listed ?? {}).every((k) => allowed.includes(k))).toBe(
    true,
  );
  const history = await api().history({ id: r.id });
  for (const event of history.items)
    for (const snapshot of [event.before, event.after]) {
      expect(
        Object.keys(snapshot ?? {}).every((k) => allowed.includes(k)),
      ).toBe(true);
    }
  expect(JSON.stringify([r, list, history])).not.toMatch(
    /private-source|private-record|机密|hours/,
  );
});
test('writes check versions, permissions, active handlers and idempotency', async () => {
  const key = randomUUID();
  const input = fields();
  const [a, b] = await Promise.all([
    api(registrant, key).create(input),
    api(registrant, key).create(input),
  ]);
  expect(a.id).toBe(b.id);
  const before = await api().get(a);
  await failure(api(outsider).update({ ...version(before), title: '非法' }));
  const r = await api(handler).update({ ...version(before), response: '处理' });
  await failure(
    api(handler).update({ id: r.id, expectedVersion: 1, response: '过期' }),
    'STALE_VERSION',
  );
  await db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, outsider.userId));
  await failure(
    api().assign({ ...version(r), handlerId: outsider.userId }),
    'INVALID_OWNER',
  );
  expect(
    await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.objectId, r.id),
          eq(auditEvents.action, 'risk.create'),
        ),
      ),
  ).toHaveLength(1);
});
test('link removal requires the relation ID and version, and validates scope membership', async () => {
  let r = await create();
  const link = r.links[0];
  if (!link) throw new Error('缺少虚构关联');
  await failure(
    api().update({
      ...version(r),
      removeLinks: [{ id: link.id, expectedVersion: link.version + 1 }],
    }),
    'STALE_VERSION',
  );
  r = await api().update({
    ...version(r),
    removeLinks: [{ id: link.id, expectedVersion: link.version }],
  });
  expect(r.links).toHaveLength(0);
  const other = await makeProject(db, { rootOwnerId: registrant.userId });
  await failure(
    api().update({
      ...version(r),
      addLinks: [{ scopeId: other.id, workItemId: task.id }],
    }),
    'VALIDATION',
  );
});
test('deferred list filter and scoped pagination never include hidden risks', async () => {
  const r = await deferred();
  await create();
  const list = await api().list({ status: 'deferred', limit: 1 });
  expect(list.items.map((x) => x.id)).toEqual([r.id]);
  expect(await api(outsider).list({ limit: 1 })).toMatchObject({
    items: [],
    nextCursor: null,
  });
  expect(await db.execute(sql`select 1`)).toBeDefined();
});

test('history pagination preserves database timestamp precision and never repeats a row', async () => {
  let r = await create();
  for (let i = 0; i < 3; i++)
    r = await api().update({ ...version(r), response: `虚构进展${i}` });
  const ids = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await api().history({ id: r.id, limit: 1, cursor });
    for (const event of page.items) {
      expect(ids.has(event.id)).toBe(false);
      ids.add(event.id);
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  expect(ids.size).toBe(4);
});

async function moveMilestoneSubtree() {
  const destination = await makeProject(db, { rootOwnerId: outsider.userId });
  await db
    .insert(scopeMembers)
    .values({ scopeId: destination.id, userId: leader.userId });
  await callerFor(db, admin).workItem.move({
    id: milestone.id,
    expectedVersion: milestone.version,
    scopeId: destination.id,
    parentId: null,
  });
  return destination;
}

test('subtree moves transfer linked risk list/get/history permissions and scope filters', async () => {
  const childRisk = await create();
  const milestoneRisk = await create({
    links: [{ scopeId: scope.id, workItemId: milestone.id }],
  });
  const directRisk = await api().create({
    ...fields(),
    links: [{ scopeId: scope.id }],
  });
  const destination = await moveMilestoneSubtree();

  for (const risk of [childRisk, milestoneRisk]) {
    await api(handler).addComment({
      ...version(risk),
      text: '移入新项目后的留言',
    });
    expect((await api().list()).items.some((r) => r.id === risk.id)).toBe(
      false,
    );
    await failure(api().get({ id: risk.id }));
    await failure(api().history({ id: risk.id }));
    expect(
      (await api(leader).list({ scopeId: destination.id })).items.some(
        (r) => r.id === risk.id,
      ),
    ).toBe(true);
    const current = await api(leader).get({ id: risk.id });
    expect(current.links[0]?.scopeId).toBe(destination.id);
    expect(current.comments[0]?.text).toBe('移入新项目后的留言');
    expect(
      (await api(leader).history({ id: risk.id })).items.map((e) => e.action),
    ).toContain('risk.addComment');
    expect(
      (await api(admin).list({ scopeId: scope.id })).items.some(
        (r) => r.id === risk.id,
      ),
    ).toBe(false);
    // 根负责人权限同样必须跟着工作项走。
    await failure(
      api(root).update({ ...version(current), response: '旧根负责人不能修改' }),
    );
    await api(outsider).update({
      ...version(current),
      response: '由新根负责人处理',
    });
  }
  expect((await api().get(directRisk)).links[0]?.scopeId).toBe(scope.id);
  await failure(api(leader).get(directRisk));
});

test('L3 level and deferral notifications follow current scope after a subtree move', async () => {
  const risk = await create();
  await moveMilestoneSubtree();
  expect(
    (await riskRecipients(db, risk.id, 'L3')).map((r) => r.userId).sort(),
  ).toEqual(
    [handler, owner, collaborator, milestoneOwner, outsider]
      .map((a) => a.userId)
      .sort(),
  );
  const raised = await api(handler).setLevel({ ...version(risk), level: 'L3' });
  await api(handler).defer({ ...version(raised), deferredUntil: tomorrow() });
  for (const kind of ['risk.level', 'risk.deferred']) {
    const [sent] = await notificationsFor(outsider, risk.id, kind);
    expect(sent?.title).toContain(risk.title);
    expect(await notificationsFor(root, risk.id, kind)).toHaveLength(0);
    expect(
      await notificationsFor(otherProjectOwner, risk.id, kind),
    ).toHaveLength(0);
  }
});

test('risk links store only a work item or a direct scope, never a redundant item scope', async () => {
  const risk = await create();
  const [itemLink] = await db
    .select()
    .from(riskItemLinks)
    .where(eq(riskItemLinks.riskItemId, risk.id));
  expect(itemLink).toMatchObject({ workItemId: task.id, scopeId: null });
  const direct = await api().create({
    ...fields(),
    links: [{ scopeId: scope.id }],
  });
  const [scopeLink] = await db
    .select()
    .from(riskItemLinks)
    .where(eq(riskItemLinks.riskItemId, direct.id));
  expect(scopeLink).toMatchObject({ workItemId: null, scopeId: scope.id });
  const empty = await create({ links: [] });
  await expect(
    db.execute(sql`insert into risk_item_links (risk_item_id, scope_id, work_item_id)
    values (${empty.id}, ${scope.id}, ${task.id})`),
  ).rejects.toThrow('risk_item_links_exactly_one_target_check');
  await expect(
    db.execute(sql`insert into risk_item_links (risk_item_id)
    values (${empty.id})`),
  ).rejects.toThrow('risk_item_links_exactly_one_target_check');
});

test('the link target migration preserves legacy associations and removes only redundant scope values', async () => {
  const migration = await readFile(
    new URL('../../migrations/0005_risk_link_targets.sql', import.meta.url),
    'utf8',
  );
  await db.transaction(async (tx) => {
    // 临时同名表遮蔽 public 表，测试真实迁移 SQL；事务结束自动移除。
    await tx.execute(sql`create temporary table risk_item_links (
      risk_item_id uuid not null, scope_id uuid not null, work_item_id uuid
    ) on commit drop`);
    const linkedRisk = randomUUID();
    const directRisk = randomUUID();
    await tx.execute(sql`insert into risk_item_links values
      (${linkedRisk}, ${scope.id}, ${task.id}), (${directRisk}, ${scope.id}, null)`);
    for (const statement of migration.split('--> statement-breakpoint')) {
      if (statement.trim()) await tx.execute(sql.raw(statement));
    }
    const result = await tx.execute(
      sql`select risk_item_id, scope_id, work_item_id from risk_item_links`,
    );
    expect(result.rows).toEqual(
      expect.arrayContaining([
        { risk_item_id: linkedRisk, scope_id: null, work_item_id: task.id },
        { risk_item_id: directRisk, scope_id: scope.id, work_item_id: null },
      ]),
    );
    expect(result.rows).toHaveLength(2);
  });
});
