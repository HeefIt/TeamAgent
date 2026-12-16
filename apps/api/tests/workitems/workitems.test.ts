import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ErrorCode } from '@teamhub/shared';
import { eq, sql } from 'drizzle-orm';
import { beforeEach, expect, test, vi } from 'vitest';
import type { Actor } from '../../src/core/authz.js';
import type { Db } from '../../src/core/db.js';
import { auditEvents } from '../../src/core/schema.js';
import { users } from '../../src/modules/org/schema.js';
import {
  projectItemRefs,
  scopeMembers,
} from '../../src/modules/scopes/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { progressOf } from '../../src/modules/workitems/service.js';
import { callerFor } from '../helpers/caller.js';
import { ownerDb, testDb } from '../helpers/db.js';
import {
  makeProject,
  makeRelease,
  makeUser,
  makeWorkItem,
} from '../helpers/factory.js';

let db: Db;
let root: Actor;
let owner: Actor;
let other: Actor;
let admin: Actor;
let scope: Awaited<ReturnType<typeof makeProject>>;

beforeEach(async () => {
  db = testDb();
  [root, owner, other, admin] = await Promise.all([
    makeUser(db, { mustChangePassword: false }),
    makeUser(db, { mustChangePassword: false }),
    makeUser(db, { mustChangePassword: false }),
    makeUser(db, {
      roles: ['admin'],
      mustChangePassword: false,
      totpSecret: 'TESTONLY',
    }),
  ]);
  scope = await makeProject(db, { rootOwnerId: root.userId });
});

function caller(actor = root, key?: string) {
  return callerFor(db, actor, key);
}

function fields() {
  return {
    scopeId: scope.id,
    type: 'task' as const,
    title: `虚构工作-${randomUUID()}`,
    ownerId: owner.userId,
  };
}

async function failure(promise: Promise<unknown>, code: ErrorCode) {
  await expect(promise).rejects.toMatchObject({
    ...(code === 'INACCESSIBLE' ? { code: 'FORBIDDEN' } : {}),
    cause: { code },
  });
}

test('owner is required and must be active', async () => {
  for (const actor of [root, admin]) {
    await expect(
      caller(actor).workItem.create({ ...fields(), ownerId: '' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await failure(
      caller(actor).workItem.create({ ...fields(), ownerId: randomUUID() }),
      'INVALID_OWNER',
    );
  }
  await db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, owner.userId));
  await failure(caller().workItem.create(fields()), 'INVALID_OWNER');
  await failure(caller(admin).workItem.create(fields()), 'INVALID_OWNER');
});

test('a milestone requires an acceptance owner; other types must not have one', async () => {
  await failure(
    caller().workItem.create({ ...fields(), type: 'milestone' }),
    'VALIDATION',
  );
  await failure(
    caller(admin).workItem.create({
      ...fields(),
      acceptanceOwnerId: other.userId,
    }),
    'VALIDATION',
  );
  const milestone = await caller().workItem.create({
    ...fields(),
    type: 'milestone',
    acceptanceOwnerId: other.userId,
  });
  expect(milestone.closureState).toBe('open');
  await failure(
    caller().workItem.update({
      id: milestone.id,
      expectedVersion: 1,
      type: 'task',
    }),
    'VALIDATION',
  );
});

test.each(['omitted', 'unchanged'] as const)(
  'an authorized editor can edit other fields with an %s departed owner but cannot appoint a different departed owner',
  async (mode) => {
    const item = await caller().workItem.create({
      ...fields(),
      collaboratorIds: [other.userId],
    });
    await db
      .update(users)
      .set({ status: 'departed' })
      .where(eq(users.id, owner.userId));
    const updated = await caller().workItem.update({
      id: item.id,
      expectedVersion: item.version,
      title: '虚构历史事项新标题',
      ...(mode === 'unchanged' ? { ownerId: owner.userId } : {}),
    });
    expect(updated).toMatchObject({
      ownerId: owner.userId,
      title: '虚构历史事项新标题',
      version: 2,
    });
    const departed = await makeUser(db, { status: 'departed' });
    await failure(
      caller().workItem.update({
        id: item.id,
        expectedVersion: updated.version,
        ownerId: departed.userId,
      }),
      'INVALID_OWNER',
    );
    expect(
      await caller().workItem.update({
        id: item.id,
        expectedVersion: updated.version,
        ownerId: other.userId,
      }),
    ).toMatchObject({ ownerId: other.userId, version: 3 });
  },
);

test('an unchanged departed acceptance owner does not prevent authorized edits', async () => {
  const item = await caller().workItem.create({
    ...fields(),
    type: 'milestone',
    acceptanceOwnerId: other.userId,
  });
  await db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, other.userId));
  expect(
    await caller().workItem.update({
      id: item.id,
      expectedVersion: item.version,
      title: '虚构里程碑新标题',
      acceptanceOwnerId: other.userId,
    }),
  ).toMatchObject({ acceptanceOwnerId: other.userId, version: 2 });
});

test('a child must be in the same scope as its parent', async () => {
  const parent = await caller().workItem.create(fields());
  const another = await makeProject(db, { rootOwnerId: root.userId });
  await failure(
    caller().workItem.create({
      ...fields(),
      scopeId: another.id,
      parentId: parent.id,
    }),
    'VALIDATION',
  );
  const child = await caller().workItem.create({
    ...fields(),
    scopeId: another.id,
  });
  await failure(
    caller().workItem.update({
      id: child.id,
      expectedVersion: 1,
      parentId: parent.id,
    }),
    'VALIDATION',
  );
});

test.each(['omitted', 'unchanged'] as const)(
  'a child owner can edit a title with an %s parentId without parent edit permission',
  async (parentInput) => {
    const parent = await makeWorkItem(db, {
      scopeId: scope.id,
      ownerId: other.userId,
      status: 'done',
    });
    const child = await makeWorkItem(db, {
      scopeId: scope.id,
      parentId: parent.id,
      ownerId: owner.userId,
      title: '虚构子任务原标题',
    });
    const input = {
      id: child.id,
      expectedVersion: child.version,
      title: '虚构子任务新标题',
      ...(parentInput === 'unchanged' ? { parentId: parent.id } : {}),
    };
    const updated = await caller(owner).workItem.update(input);
    expect(updated).toMatchObject({
      title: '虚构子任务新标题',
      parentId: parent.id,
      version: 2,
    });
    expect(await caller().workItem.get({ id: parent.id })).toMatchObject({
      version: parent.version,
      needsRecheck: false,
    });
    expect((await caller().workItem.history({ id: child.id })).items).toEqual([
      expect.objectContaining({
        action: 'workItem.update',
        actorId: owner.userId,
        actingAs: 'owner',
        before: expect.objectContaining({
          title: '虚构子任务原标题',
          parentId: parent.id,
          version: 1,
        }),
        after: expect.objectContaining({
          title: '虚构子任务新标题',
          parentId: parent.id,
          version: 2,
        }),
      }),
    ]);
    await failure(caller(owner).workItem.update(input), 'STALE_VERSION');
  },
);

test('a child owner still needs edit permission on an actual new parent', async () => {
  const parent = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: other.userId,
  });
  const forbiddenParent = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: other.userId,
  });
  const allowedParent = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
  });
  const child = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
    parentId: parent.id,
    title: '虚构未变标题',
  });
  await failure(
    caller(owner).workItem.update({
      id: child.id,
      expectedVersion: child.version,
      parentId: forbiddenParent.id,
      title: '虚构不应保存的标题',
    }),
    'INACCESSIBLE',
  );
  expect(await caller().workItem.get({ id: child.id })).toMatchObject({
    title: child.title,
    parentId: parent.id,
    version: child.version,
  });
  expect((await caller().workItem.history({ id: child.id })).items).toEqual([]);
  expect(
    await caller(owner).workItem.update({
      id: child.id,
      expectedVersion: child.version,
      parentId: allowedParent.id,
    }),
  ).toMatchObject({ parentId: allowedParent.id, version: 2 });
});

test('re-parenting cannot create a cycle', async () => {
  const a = await caller().workItem.create(fields());
  const b = await caller().workItem.create({ ...fields(), parentId: a.id });
  const c = await caller().workItem.create({ ...fields(), parentId: b.id });
  for (const parentId of [a.id, b.id, c.id]) {
    await failure(
      caller().workItem.update({
        id: a.id,
        expectedVersion: 1,
        parentId,
      }),
      'VALIDATION',
    );
  }
  const moved = await caller().workItem.update({
    id: c.id,
    expectedVersion: 1,
    parentId: a.id,
  });
  expect(moved.parentId).toBe(a.id);
});

test('progress counts done leaves and ignores cancelled ones', async () => {
  const parent = await caller().workItem.create(fields());
  const branch = await caller().workItem.create({
    ...fields(),
    parentId: parent.id,
  });
  const done = await caller().workItem.create({
    ...fields(),
    parentId: branch.id,
  });
  const todo = await caller().workItem.create({
    ...fields(),
    parentId: parent.id,
  });
  const cancelled = await caller().workItem.create({
    ...fields(),
    parentId: parent.id,
  });
  await caller().workItem.setStatus({
    id: done.id,
    expectedVersion: 1,
    status: 'done',
  });
  await caller().workItem.cancel({
    id: cancelled.id,
    expectedVersion: 1,
    reason: '虚构取消原因',
  });
  expect(await progressOf(db, parent.id)).toBe(50);
  expect(await progressOf(db, done.id)).toBe(100);
  expect(await progressOf(db, todo.id)).toBe(0);
  expect(await progressOf(db, cancelled.id)).toBeNull();
  expect(await progressOf(db, randomUUID())).toBeNull();
  const tree = await caller().workItem.tree({ scopeId: scope.id });
  expect(tree.find((item) => item.id === parent.id)?.progress).toBe(50);
  const onlyCancelled = await caller().workItem.create(fields());
  const leaf = await caller().workItem.create({
    ...fields(),
    parentId: onlyCancelled.id,
  });
  await caller().workItem.cancel({
    id: leaf.id,
    expectedVersion: 1,
    reason: '无剩余工作',
  });
  expect(await progressOf(db, onlyCancelled.id)).toBeNull();
});

test('marking all children done does not close a milestone', async () => {
  const milestone = await caller().workItem.create({
    ...fields(),
    type: 'milestone',
    acceptanceOwnerId: other.userId,
  });
  const child = await caller().workItem.create({
    ...fields(),
    parentId: milestone.id,
  });
  await caller().workItem.setStatus({
    id: child.id,
    expectedVersion: 1,
    status: 'done',
  });
  expect(await caller().workItem.get({ id: milestone.id })).toMatchObject({
    progress: 100,
    closureState: 'open',
    status: 'todo',
  });
});

test('only owner, ancestor owner or root owner can change status', async () => {
  const parent = await caller().workItem.create(fields());
  const child = await caller().workItem.create({
    ...fields(),
    parentId: parent.id,
    ownerId: other.userId,
  });
  const reader = await makeUser(db, {
    mustChangePassword: false,
    roles: ['team_manager'],
  });
  await failure(
    caller(reader).workItem.setStatus({
      id: child.id,
      expectedVersion: 1,
      status: 'done',
    }),
    'INACCESSIBLE',
  );
  let version = 1;
  for (const [actor, actingAs] of [
    [other, 'owner'],
    [owner, 'ancestor_owner'],
    [root, 'root_owner'],
    [admin, 'admin'],
  ] as const) {
    await caller(actor).workItem.setStatus({
      id: child.id,
      expectedVersion: version++,
      status: version % 2 ? 'done' : 'in_progress',
    });
    const events = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, child.id));
    expect(
      events.find(
        (e) => e.action === 'workItem.setStatus' && e.actorId === actor.userId,
      ),
    ).toMatchObject({ actingAs });
  }
});

test('changing scope of a done item sets needs_recheck; confirming clears it', async () => {
  const item = await caller().workItem.create(fields());
  const done = await caller().workItem.setStatus({
    id: item.id,
    expectedVersion: 1,
    status: 'done',
  });
  expect(done.doneAt).not.toBeNull();
  const changed = await caller().workItem.update({
    id: item.id,
    expectedVersion: done.version,
    description: '虚构新要求',
  });
  expect(changed).toMatchObject({ status: 'done', needsRecheck: true });
  await failure(
    caller().workItem.confirmRecheck({
      id: item.id,
      expectedVersion: changed.version,
      stillDone: true,
    }),
    'INACCESSIBLE',
  );
  const confirmed = await caller(owner).workItem.confirmRecheck({
    id: item.id,
    expectedVersion: changed.version,
    stillDone: true,
  });
  expect(confirmed).toMatchObject({ needsRecheck: false, status: 'done' });
  const destination = await makeProject(db, { rootOwnerId: root.userId });
  const moved = await caller().workItem.move({
    id: item.id,
    expectedVersion: confirmed.version,
    scopeId: destination.id,
    parentId: null,
  });
  expect(moved.needsRecheck).toBe(true);
  const reopened = await caller(owner).workItem.confirmRecheck({
    id: item.id,
    expectedVersion: moved.version,
    stillDone: false,
  });
  expect(reopened).toMatchObject({
    needsRecheck: false,
    status: 'in_progress',
    doneAt: null,
  });
});

test('cancel requires a reason and can record a replacement', async () => {
  const item = await caller().workItem.create(fields());
  const replacement = await caller().workItem.create(fields());
  await expect(
    caller().workItem.cancel({
      id: item.id,
      expectedVersion: 1,
      reason: ' ',
    }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await failure(
    caller().workItem.cancel({
      id: item.id,
      expectedVersion: 1,
      reason: '虚构原因',
      replacedById: item.id,
    }),
    'VALIDATION',
  );
  expect(
    await caller().workItem.cancel({
      id: item.id,
      expectedVersion: 1,
      reason: '虚构原因',
      replacedById: replacement.id,
    }),
  ).toMatchObject({
    status: 'cancelled',
    cancelReason: '虚构原因',
    replacedById: replacement.id,
  });
  await expect(
    caller().workItem.setStatus({
      id: replacement.id,
      expectedVersion: 1,
      status: 'cancelled' as 'done',
    }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test('moving moves the whole subtree and drops references from the old release', async () => {
  const release = await makeRelease(db, { rootOwnerId: root.userId });
  await caller().scope.linkRelease({
    projectId: scope.id,
    releaseId: release.id,
  });
  const parent = await caller().workItem.create({
    ...fields(),
    scopeId: release.id,
  });
  const child = await caller().workItem.create({
    ...fields(),
    scopeId: release.id,
    parentId: parent.id,
  });
  const done = await caller().workItem.setStatus({
    id: child.id,
    expectedVersion: 1,
    status: 'done',
  });
  const refs = await Promise.all(
    [parent, child].map((item) =>
      caller().scope.addItemRef({ projectId: scope.id, workItemId: item.id }),
    ),
  );
  const destination = await makeRelease(db, { rootOwnerId: root.userId });
  await caller().workItem.move({
    id: parent.id,
    expectedVersion: 1,
    scopeId: destination.id,
    parentId: null,
  });
  expect(await caller().workItem.get({ id: child.id })).toMatchObject({
    scopeId: destination.id,
    parentId: parent.id,
    needsRecheck: true,
    version: done.version + 1,
  });
  expect(await caller().scope.items({ id: scope.id })).toEqual([]);
  for (const ref of refs) {
    expect(
      await db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.objectId, ref.id)),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'scope.removeItemRef',
          before: expect.objectContaining({ id: ref.id }),
          after: {},
        }),
      ]),
    );
  }
  expect((await caller().scope.get({ id: release.id })).version).toBe(1);
});

test('a referenced item shows the same owner, progress and status in both views and is not copied', async () => {
  const relOwner = root;
  const projOwner = other;
  const rel = await makeRelease(db, { rootOwnerId: relOwner.userId });
  const proj = await makeProject(db, { rootOwnerId: projOwner.userId });
  await caller().scope.addMember({ scopeId: rel.id, userId: projOwner.userId });
  await caller(projOwner).scope.linkRelease({
    projectId: proj.id,
    releaseId: rel.id,
  });
  const w = await caller().workItem.create({ ...fields(), scopeId: rel.id });
  const hiddenChild = await caller().workItem.create({
    ...fields(),
    scopeId: rel.id,
    parentId: w.id,
  });
  await caller().workItem.setStatus({
    id: hiddenChild.id,
    expectedVersion: 1,
    status: 'done',
  });
  await caller(projOwner).scope.addItemRef({
    projectId: proj.id,
    workItemId: w.id,
  });
  const fromRelease = (
    await callerFor(db, relOwner).scope.items({ id: rel.id })
  ).find((i) => i.id === w.id);
  const fromProject = (
    await callerFor(db, projOwner).scope.items({ id: proj.id })
  ).find((i) => i.id === w.id);
  expect(fromProject).toMatchObject({
    ownerId: fromRelease?.ownerId,
    status: fromRelease?.status,
    progress: 100,
    referenced: true,
  });
  expect(
    (await caller(projOwner).scope.items({ id: proj.id })).map((i) => i.id),
  ).toEqual([w.id]);
  const result = await db.execute<{ count: number }>(
    sql`select count(*)::int as count from work_items where title = ${w.title}`,
  );
  expect(result.rows[0]?.count).toBe(1);
});

test('a reference requires the release to be linked to the project', async () => {
  const rel = await makeRelease(db, { rootOwnerId: root.userId });
  const item = await caller().workItem.create({ ...fields(), scopeId: rel.id });
  await failure(
    caller().scope.addItemRef({ projectId: scope.id, workItemId: item.id }),
    'VALIDATION',
  );
  const local = await caller().workItem.create(fields());
  await failure(
    caller().scope.addItemRef({ projectId: scope.id, workItemId: local.id }),
    'VALIDATION',
  );
});

test('history lists every change with before and after', async () => {
  const item = await caller().workItem.create(fields());
  await caller().workItem.update({
    id: item.id,
    expectedVersion: 1,
    title: '虚构新标题',
  });
  await caller(owner).workItem.setStatus({
    id: item.id,
    expectedVersion: 2,
    status: 'done',
  });
  const first = await caller().workItem.history({ id: item.id, limit: 2 });
  const second = await caller().workItem.history({
    id: item.id,
    limit: 2,
    cursor: first.nextCursor ?? undefined,
  });
  const events = [...first.items, ...second.items];
  expect(events).toHaveLength(3);
  expect(new Set(events.map((e) => e.action))).toEqual(
    new Set(['workItem.create', 'workItem.update', 'workItem.setStatus']),
  );
  expect(events.find((e) => e.action === 'workItem.update')).toMatchObject({
    actorId: root.userId,
    actingAs: 'root_owner',
    before: { title: item.title, version: 1 },
    after: { title: '虚构新标题', version: 2 },
  });
  expect(second.nextCursor).toBeNull();
  for (const event of events) {
    expect(event.before).not.toBeNull();
    expect(event.after).not.toBeNull();
  }
});

test('resource needs may be empty or listed on any item', async () => {
  for (const type of [
    'work_package',
    'task',
    'milestone',
    'deliverable',
  ] as const) {
    const item = await caller().workItem.create({
      ...fields(),
      type,
      acceptanceOwnerId: type === 'milestone' ? other.userId : null,
      resourceNeeds: [
        { kind: '设备', description: '虚构测试设备' },
        { kind: '协助' },
      ],
    });
    expect(
      (await caller().workItem.get({ id: item.id })).resourceNeeds,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: '协助', description: null }),
      ]),
    );
    await caller().workItem.update({
      id: item.id,
      expectedVersion: 1,
      resourceNeeds: [],
    });
    expect(
      (await caller().workItem.get({ id: item.id })).resourceNeeds,
    ).toEqual([]);
  }
});

test('item participants can read scopes without gaining edit or business access', async () => {
  const collaborator = await makeUser(db, { mustChangePassword: false });
  const item = await caller().workItem.create({
    ...fields(),
    type: 'milestone',
    acceptanceOwnerId: other.userId,
    collaboratorIds: [collaborator.userId],
  });
  for (const actor of [owner, other, collaborator]) {
    expect(await caller(actor).scope.get({ id: scope.id })).not.toHaveProperty(
      'customerText',
    );
    expect((await caller(actor).scope.list()).items.map((s) => s.id)).toContain(
      scope.id,
    );
    expect(
      (await caller(actor).workItem.mine()).items.map((i) => i.id),
    ).toContain(item.id);
    expect((await caller(actor).workItem.get({ id: item.id })).id).toBe(
      item.id,
    );
  }
  for (const actor of [other, collaborator]) {
    await failure(
      caller(actor).workItem.update({
        id: item.id,
        expectedVersion: 1,
        title: '不应修改',
      }),
      'INACCESSIBLE',
    );
  }
});

test('stale writes and duplicate commands do not overwrite or duplicate changes', async () => {
  const input = fields();
  const writer = caller(root, randomUUID());
  const item = await writer.workItem.create(input);
  expect((await writer.workItem.create(input)).id).toBe(item.id);
  const outcomes = await Promise.allSettled([
    caller().workItem.update({
      id: item.id,
      expectedVersion: 1,
      title: '虚构修改甲',
    }),
    caller().workItem.update({
      id: item.id,
      expectedVersion: 1,
      title: '虚构修改乙',
    }),
  ]);
  expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(outcomes.find((r) => r.status === 'rejected')).toMatchObject({
    reason: { cause: { code: 'STALE_VERSION' } },
  });
  expect((await caller().workItem.history({ id: item.id })).items).toHaveLength(
    2,
  );
});

test('concurrent re-parenting cannot create a cycle', async () => {
  const a = await caller().workItem.create(fields());
  const b = await caller().workItem.create(fields());
  const results = await Promise.allSettled([
    caller().workItem.update({ id: a.id, expectedVersion: 1, parentId: b.id }),
    caller().workItem.update({ id: b.id, expectedVersion: 1, parentId: a.id }),
  ]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.find((r) => r.status === 'rejected')).toMatchObject({
    reason: { cause: { code: 'VALIDATION' } },
  });
});

test('removing a reference from a missing project is inaccessible even for an admin', async () => {
  await failure(
    caller(admin).scope.removeItemRef({
      id: randomUUID(),
      projectId: randomUUID(),
      workItemId: randomUUID(),
      expectedVersion: 1,
    }),
    'INACCESSIBLE',
  );
});

test('an old reference removal cannot remove a recreated relation', async () => {
  const rel = await makeRelease(db, { rootOwnerId: root.userId });
  await caller().scope.linkRelease({ projectId: scope.id, releaseId: rel.id });
  const item = await caller().workItem.create({ ...fields(), scopeId: rel.id });
  const pair = { projectId: scope.id, workItemId: item.id };
  const ref = await caller().scope.addItemRef(pair);
  await failure(caller().scope.addItemRef(pair), 'VALIDATION');
  const removal = { ...pair, id: ref.id, expectedVersion: ref.version };
  await failure(
    caller().scope.removeItemRef({ ...removal, expectedVersion: 2 }),
    'STALE_VERSION',
  );
  await caller().scope.removeItemRef(removal);
  const recreated = await caller().scope.addItemRef(pair);
  await failure(caller().scope.removeItemRef(removal), 'STALE_VERSION');
  expect(recreated.id).not.toBe(ref.id);
  expect(
    (await caller().scope.items({ id: scope.id })).map((i) => i.id),
  ).toContain(item.id);
});

test('inaccessible and missing items have identical errors and moves require destination authority', async () => {
  const item = await caller().workItem.create(fields());
  for (const id of [item.id, randomUUID()]) {
    await failure(caller(other).workItem.get({ id }), 'INACCESSIBLE');
    await failure(caller(other).workItem.history({ id }), 'INACCESSIBLE');
    await failure(
      caller(other).workItem.update({
        id,
        expectedVersion: 1,
        title: '不应修改',
      }),
      'INACCESSIBLE',
    );
  }
  await failure(
    caller(admin).workItem.get({ id: randomUUID() }),
    'INACCESSIBLE',
  );
  const hidden = await makeProject(db, { rootOwnerId: other.userId });
  await failure(
    caller().workItem.move({
      id: item.id,
      expectedVersion: 1,
      scopeId: hidden.id,
      parentId: null,
    }),
    'INACCESSIBLE',
  );
});

test('project references reveal only the referenced node, not its release or relatives', async () => {
  const rel = await makeRelease(db, { rootOwnerId: root.userId });
  const link = await caller().scope.linkRelease({
    projectId: scope.id,
    releaseId: rel.id,
  });
  const item = await caller().workItem.create({ ...fields(), scopeId: rel.id });
  const child = await caller().workItem.create({
    ...fields(),
    scopeId: rel.id,
    parentId: item.id,
  });
  await caller().scope.addItemRef({ projectId: scope.id, workItemId: item.id });
  await caller().scope.addMember({ scopeId: scope.id, userId: other.userId });
  expect(
    (await caller(other).scope.items({ id: scope.id })).map((i) => i.id),
  ).toEqual([item.id]);
  expect((await caller(other).workItem.get({ id: item.id })).id).toBe(item.id);
  await failure(caller(other).scope.get({ id: rel.id }), 'INACCESSIBLE');
  await failure(caller(other).workItem.get({ id: child.id }), 'INACCESSIBLE');
  await failure(
    caller(other).workItem.tree({ scopeId: rel.id }),
    'INACCESSIBLE',
  );
  await caller().scope.unlinkRelease({
    ...link,
    expectedVersion: link.version,
  });
  expect(await caller(other).scope.items({ id: scope.id })).toEqual([]);
  await failure(caller(other).workItem.get({ id: item.id }), 'INACCESSIBLE');
});

test('migration enforces work item foreign keys and preserves source identities', async () => {
  const item = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
    source: 'synthetic',
    sourceId: randomUUID(),
  });
  expect((await caller().workItem.get({ id: item.id })).sourceId).toBe(
    item.sourceId,
  );
  await expect(
    db.insert(projectItemRefs).values({
      projectId: scope.id,
      workItemId: randomUUID(),
    }),
  ).rejects.toMatchObject({ cause: { code: '23503' } });
  await expect(
    db.insert(workItems).values({
      scopeId: scope.id,
      ownerId: owner.userId,
      title: '虚构重复来源',
      type: 'task',
      source: item.source,
      sourceId: item.sourceId,
    }),
  ).rejects.toMatchObject({ cause: { code: '23505' } });
});

test('invalid participants and dates roll back the item and its audit', async () => {
  const departed = await makeUser(db, { status: 'departed' });
  const input = fields();
  await failure(
    caller(admin).workItem.create({
      ...input,
      collaboratorIds: [departed.userId],
    }),
    'INVALID_OWNER',
  );
  await failure(
    caller(admin).workItem.create({
      ...input,
      type: 'milestone',
      acceptanceOwnerId: departed.userId,
    }),
    'INVALID_OWNER',
  );
  await failure(
    caller().workItem.create({
      ...input,
      plannedStart: '2026-11-16',
      plannedDue: '2026-11-15',
    }),
    'VALIDATION',
  );
  await failure(
    caller().workItem.create({
      ...input,
      collaboratorIds: [other.userId, other.userId],
    }),
    'VALIDATION',
  );
  expect(
    await db.select().from(workItems).where(eq(workItems.title, input.title)),
  ).toEqual([]);
  const item = await caller().workItem.create(input);
  await failure(
    caller().workItem.update({
      id: item.id,
      expectedVersion: 1,
      ownerId: departed.userId,
    }),
    'INVALID_OWNER',
  );
  expect((await caller().workItem.history({ id: item.id })).items).toHaveLength(
    1,
  );
});

test('acceptance owner changes require the root owner and a reason', async () => {
  const item = await caller().workItem.create({
    ...fields(),
    type: 'milestone',
    acceptanceOwnerId: other.userId,
  });
  await failure(
    caller(owner).workItem.update({
      id: item.id,
      expectedVersion: 1,
      acceptanceOwnerId: owner.userId,
      reason: '虚构交接',
    }),
    'INACCESSIBLE',
  );
  await failure(
    caller().workItem.update({
      id: item.id,
      expectedVersion: 1,
      acceptanceOwnerId: owner.userId,
    }),
    'VALIDATION',
  );
  await caller().workItem.update({
    id: item.id,
    expectedVersion: 1,
    acceptanceOwnerId: owner.userId,
    reason: '虚构交接',
  });
  expect(
    (await caller().workItem.history({ id: item.id })).items.find(
      (e) => e.action === 'workItem.update',
    ),
  ).toMatchObject({
    reason: '虚构交接',
    before: { acceptanceOwnerId: other.userId },
    after: { acceptanceOwnerId: owner.userId },
  });
});

test('mine paginates only personal items and can filter pending rechecks', async () => {
  const one = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
    status: 'done',
    needsRecheck: true,
  });
  const two = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
  });
  await makeWorkItem(db, { scopeId: scope.id, ownerId: other.userId });
  const first = await caller(owner).workItem.mine({ limit: 1 });
  const second = await caller(owner).workItem.mine({
    limit: 1,
    cursor: first.nextCursor ?? undefined,
  });
  expect(new Set([...first.items, ...second.items].map((i) => i.id))).toEqual(
    new Set([one.id, two.id]),
  );
  expect(second.nextCursor).toBeNull();
  expect(
    (await caller(owner).workItem.mine({ needsRecheck: true })).items.map(
      (i) => i.id,
    ),
  ).toEqual([one.id]);
});

test('moving into a descendant is rejected and concurrent moves preserve the entire subtree', async () => {
  const a = await caller().workItem.create(fields());
  const b = await caller().workItem.create({ ...fields(), parentId: a.id });
  await failure(
    caller().workItem.move({
      id: a.id,
      expectedVersion: 1,
      scopeId: scope.id,
      parentId: b.id,
    }),
    'VALIDATION',
  );
  const destinations = await Promise.all(
    [1, 2].map(() => makeProject(db, { rootOwnerId: root.userId })),
  );
  const outcomes = await Promise.allSettled(
    destinations.map((destination) =>
      caller().workItem.move({
        id: a.id,
        expectedVersion: 1,
        scopeId: destination.id,
        parentId: null,
      }),
    ),
  );
  expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(outcomes.find((r) => r.status === 'rejected')).toMatchObject({
    reason: { cause: { code: 'STALE_VERSION' } },
  });
  const parent = await caller().workItem.get({ id: a.id });
  expect(await caller().workItem.get({ id: b.id })).toMatchObject({
    scopeId: parent.scopeId,
    parentId: a.id,
  });
});

test('re-linking a release does not restore previously removed references', async () => {
  const rel = await makeRelease(db, { rootOwnerId: root.userId });
  const link = await caller().scope.linkRelease({
    projectId: scope.id,
    releaseId: rel.id,
  });
  const item = await caller().workItem.create({ ...fields(), scopeId: rel.id });
  await caller().scope.addItemRef({ projectId: scope.id, workItemId: item.id });
  await caller().scope.unlinkRelease({
    ...link,
    expectedVersion: link.version,
  });
  await caller().scope.linkRelease({ projectId: scope.id, releaseId: rel.id });
  expect(await caller().scope.items({ id: scope.id })).toEqual([]);
});

test('replaying an item command after edit access is revoked stays inaccessible', async () => {
  const item = await caller().workItem.create(fields());
  const writer = caller(owner, randomUUID());
  const input = { id: item.id, expectedVersion: 1, description: '虚构更新' };
  const changed = await writer.workItem.update(input);
  await caller().workItem.update({
    id: item.id,
    expectedVersion: changed.version,
    ownerId: other.userId,
  });
  await failure(writer.workItem.update(input), 'INACCESSIBLE');
});

async function expectRecheck(
  item: typeof workItems.$inferSelect,
  version = item.version + 1,
) {
  expect(await caller().workItem.get({ id: item.id })).toMatchObject({
    status: 'done',
    needsRecheck: true,
    version,
  });
  const events = (await caller().workItem.history({ id: item.id })).items;
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        action: 'workItem.requireRecheck',
        actorId: root.userId,
        actingAs: 'root_owner',
        before: expect.objectContaining({
          version: version - 1,
          status: 'done',
        }),
        after: expect.objectContaining({
          version,
          status: 'done',
          needsRecheck: true,
        }),
      }),
    ]),
  );
}

test('creating a child invalidates completed ancestors through unfinished nodes and versions pending rechecks', async () => {
  const grandparent = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
    status: 'done',
  });
  const middle = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
    parentId: grandparent.id,
  });
  const parent = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
    parentId: middle.id,
    status: 'done',
  });
  const input = { ...fields(), parentId: parent.id };
  const writer = caller(root, randomUUID());
  const child = await writer.workItem.create(input);
  expect((await writer.workItem.create(input)).id).toBe(child.id);
  await expectRecheck(parent);
  await expectRecheck(grandparent);
  expect(await caller().workItem.get({ id: middle.id })).toMatchObject({
    needsRecheck: false,
    version: 1,
  });
  expect(
    new Set(
      (await caller(owner).workItem.mine({ needsRecheck: true })).items.map(
        (i) => i.id,
      ),
    ),
  ).toEqual(new Set([parent.id, grandparent.id]));
  await caller().workItem.create({ ...fields(), parentId: parent.id });
  await expectRecheck(parent, 3);
  await expectRecheck(grandparent, 3);
  await failure(
    caller(owner).workItem.confirmRecheck({
      id: parent.id,
      expectedVersion: 2,
      stillDone: true,
    }),
    'STALE_VERSION',
  );
});

test('re-parenting rechecks both parent chains and their shared completed ancestor only once', async () => {
  const common = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
    status: 'done',
  });
  const left = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
    parentId: common.id,
    status: 'done',
  });
  const right = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
    parentId: common.id,
    status: 'done',
  });
  const child = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
    parentId: left.id,
  });
  const moved = await caller().workItem.update({
    id: child.id,
    expectedVersion: 1,
    parentId: right.id,
  });
  for (const item of [left, right, common]) await expectRecheck(item);
  expect(
    (await caller().workItem.history({ id: common.id })).items,
  ).toHaveLength(1);
  await caller().workItem.update({
    id: child.id,
    expectedVersion: moved.version,
    parentId: right.id,
  });
  for (const item of [left, right, common]) {
    expect((await caller().workItem.get({ id: item.id })).version).toBe(2);
  }
});

test('moving a subtree rechecks completed source and destination parent chains', async () => {
  const release = await makeRelease(db, { rootOwnerId: root.userId });
  const oldAncestor = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
    status: 'done',
  });
  const oldParent = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
    parentId: oldAncestor.id,
    status: 'done',
  });
  const child = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
    parentId: oldParent.id,
  });
  const descendant = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
    parentId: child.id,
  });
  const newAncestor = await makeWorkItem(db, {
    scopeId: release.id,
    ownerId: owner.userId,
    status: 'done',
  });
  const newParent = await makeWorkItem(db, {
    scopeId: release.id,
    ownerId: owner.userId,
    parentId: newAncestor.id,
    status: 'done',
  });
  await caller().workItem.move({
    id: child.id,
    expectedVersion: 1,
    scopeId: release.id,
    parentId: newParent.id,
  });
  for (const item of [oldAncestor, oldParent, newAncestor, newParent])
    await expectRecheck(item);
  expect(await caller().workItem.get({ id: descendant.id })).toMatchObject({
    scopeId: release.id,
    parentId: child.id,
  });
});

test.each(['update', 'move'] as const)(
  'detaching with %s rechecks the old completed parent chain',
  async (operation) => {
    const ancestor = await makeWorkItem(db, {
      scopeId: scope.id,
      ownerId: owner.userId,
      status: 'done',
    });
    const parent = await makeWorkItem(db, {
      scopeId: scope.id,
      ownerId: owner.userId,
      parentId: ancestor.id,
      status: 'done',
    });
    const child = await makeWorkItem(db, {
      scopeId: scope.id,
      ownerId: owner.userId,
      parentId: parent.id,
    });
    if (operation === 'update') {
      await caller().workItem.update({
        id: child.id,
        expectedVersion: 1,
        parentId: null,
      });
    } else {
      await caller().workItem.move({
        id: child.id,
        expectedVersion: 1,
        scopeId: scope.id,
        parentId: null,
      });
    }
    await expectRecheck(parent);
    await expectRecheck(ancestor);
  },
);

// 屏障只使用本测试库连接池和数据库真实锁，不靠固定 sleep 猜测事务进度。
async function waitForBlockedBy(blocker: number) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = await db.$client.query<{ pid: number }>(
      `select pid from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock'
         and $1::int = any(pg_blocking_pids(pid))`,
      [blocker],
    );
    if (result.rows[0]) return result.rows[0].pid;
    await delay(10);
  }
  throw new Error('未观察到预期的数据库锁等待');
}

test('controlled reference insertion and move into its project complete without a lock-order deadlock', async () => {
  const release = await makeRelease(db, { rootOwnerId: root.userId });
  await caller().scope.linkRelease({
    projectId: scope.id,
    releaseId: release.id,
  });
  const item = await makeWorkItem(db, {
    scopeId: release.id,
    ownerId: owner.userId,
  });
  const gate = await db.$client.connect();
  const gateKey = Number.parseInt(randomUUID().slice(0, 7), 16);
  const gateName = `test_ref_gate_${randomUUID().replaceAll('-', '')}`;
  const pending: Promise<PromiseSettledResult<unknown>[]>[] = [];
  try {
    const pid = (
      await gate.query<{ pid: number }>('select pg_backend_pid() as pid')
    ).rows[0]?.pid;
    if (!pid) throw new Error('未取得测试连接标识');
    await gate.query('select pg_advisory_lock(8, $1::int)', [gateKey]);
    // BEFORE INSERT 在 FK 检查之前暂停实际引用写入；屏障不进入产品代码或迁移。
    await ownerDb().$client.query(`
      create function ${gateName}() returns trigger language plpgsql as $$
      begin perform pg_advisory_xact_lock(8, ${gateKey}); return new; end $$;
      create trigger ${gateName} before insert on project_item_refs
        for each row when (new.work_item_id = '${item.id}') execute function ${gateName}();
    `);
    pending.push(
      Promise.allSettled([
        caller().scope.addItemRef({ projectId: scope.id, workItemId: item.id }),
      ]),
    );
    const addingPid = await waitForBlockedBy(pid);
    pending.push(
      Promise.allSettled([
        caller().workItem.move({
          id: item.id,
          expectedVersion: 1,
          scopeId: scope.id,
          parentId: null,
        }),
      ]),
    );
    await waitForBlockedBy(addingPid);
    await gate.query('select pg_advisory_unlock(8, $1::int)', [gateKey]);
    const outcomes = (await Promise.all(pending)).flat();
    expect(
      outcomes.filter((o) => o.status === 'rejected').map((o) => o.reason),
    ).toEqual([]);
    expect(outcomes).toMatchObject([
      { status: 'fulfilled' },
      { status: 'fulfilled' },
    ]);
    expect(await caller().workItem.get({ id: item.id })).toMatchObject({
      scopeId: scope.id,
    });
    expect(
      await db
        .select()
        .from(projectItemRefs)
        .where(eq(projectItemRefs.workItemId, item.id)),
    ).toEqual([]);
    expect(
      (await caller().scope.items({ id: scope.id })).find(
        (i) => i.id === item.id,
      )?.referenced,
    ).toBe(false);
  } finally {
    await gate.query('select pg_advisory_unlock(8, $1::int)', [gateKey]);
    await Promise.all(pending);
    await ownerDb().$client.query(
      `drop trigger if exists ${gateName} on project_item_refs; drop function if exists ${gateName}();`,
    );
    gate.release();
  }
}, 15_000);

test('reference insertion rechecks scope after waiting for a move that acquired locks first', async () => {
  const release = await makeRelease(db, { rootOwnerId: root.userId });
  await caller().scope.linkRelease({
    projectId: scope.id,
    releaseId: release.id,
  });
  const item = await makeWorkItem(db, {
    scopeId: release.id,
    ownerId: owner.userId,
  });
  const gate = await db.$client.connect();
  const pending: Promise<PromiseSettledResult<unknown>[]>[] = [];
  try {
    await gate.query('begin');
    const pid = (
      await gate.query<{ pid: number }>('select pg_backend_pid() as pid')
    ).rows[0]?.pid;
    if (!pid) throw new Error('未取得测试连接标识');
    await gate.query('select id from work_items where id = $1 for update', [
      item.id,
    ]);
    pending.push(
      Promise.allSettled([
        caller().workItem.move({
          id: item.id,
          expectedVersion: 1,
          scopeId: scope.id,
          parentId: null,
        }),
      ]),
    );
    const movingPid = await waitForBlockedBy(pid);
    pending.push(
      Promise.allSettled([
        caller().scope.addItemRef({ projectId: scope.id, workItemId: item.id }),
      ]),
    );
    await waitForBlockedBy(movingPid);
    await gate.query('commit');
    expect((await Promise.all(pending)).flat()).toMatchObject([
      { status: 'fulfilled' },
      {
        status: 'rejected',
        reason: { code: 'CONFLICT', cause: { code: 'STALE_VERSION' } },
      },
    ]);
    expect(
      await db
        .select()
        .from(projectItemRefs)
        .where(eq(projectItemRefs.workItemId, item.id)),
    ).toEqual([]);
  } finally {
    await gate.query('rollback');
    await Promise.all(pending);
    gate.release();
  }
}, 15_000);

test('reference insertion rechecks read permission after waiting for its scope locks', async () => {
  const release = await makeRelease(db, { rootOwnerId: other.userId });
  const membership = await caller(other).scope.addMember({
    scopeId: release.id,
    userId: root.userId,
  });
  await caller().scope.linkRelease({
    projectId: scope.id,
    releaseId: release.id,
  });
  const item = await makeWorkItem(db, {
    scopeId: release.id,
    ownerId: owner.userId,
  });
  const gate = await db.$client.connect();
  const pending: Promise<PromiseSettledResult<unknown>[]>[] = [];
  try {
    await gate.query('begin');
    const pid = (
      await gate.query<{ pid: number }>('select pg_backend_pid() as pid')
    ).rows[0]?.pid;
    if (!pid) throw new Error('未取得测试连接标识');
    await gate.query('select id from scopes where id = $1 for update', [
      scope.id,
    ]);
    pending.push(
      Promise.allSettled([
        caller().scope.addItemRef({ projectId: scope.id, workItemId: item.id }),
      ]),
    );
    await waitForBlockedBy(pid);
    await db.delete(scopeMembers).where(eq(scopeMembers.id, membership.id));
    await gate.query('commit');
    expect((await Promise.all(pending)).flat()).toMatchObject([
      {
        status: 'rejected',
        reason: { code: 'FORBIDDEN', cause: { code: 'INACCESSIBLE' } },
      },
    ]);
    expect(
      await db
        .select()
        .from(projectItemRefs)
        .where(eq(projectItemRefs.workItemId, item.id)),
    ).toEqual([]);
  } finally {
    await gate.query('rollback');
    await Promise.all(pending);
    gate.release();
  }
}, 15_000);

test.each([
  ['40P01', false],
  ['40P01', true],
  ['40001', false],
  ['40001', true],
] as const)(
  'work item database conflict has the shared business error (state=%s, wrapped=%s)',
  async (state, wrapped) => {
    // 单独验证数据库错误转换；实际反向锁序由上面的真实事务屏障测试覆盖。
    const deadlock = Object.assign(new Error('deadlock detected'), {
      code: state,
    });
    const transaction = vi
      .spyOn(db, 'transaction')
      .mockRejectedValueOnce(
        wrapped ? new Error('数据库查询失败', { cause: deadlock }) : deadlock,
      );
    try {
      await expect(caller().workItem.create(fields())).rejects.toMatchObject({
        code: 'CONFLICT',
        message: '操作冲突，请重试',
        cause: { code: 'OPERATION_CONFLICT' },
      });
    } finally {
      transaction.mockRestore();
    }
  },
);

test('controlled release linking and item referencing obey the same scope lock order when release sorts first', async () => {
  const release = await makeRelease(db, {
    id: `10000000-0000-4000-8000-${randomUUID().slice(-12)}`,
    rootOwnerId: root.userId,
  });
  const project = await makeProject(db, {
    id: `f0000000-0000-4000-8000-${randomUUID().slice(-12)}`,
    rootOwnerId: root.userId,
  });
  const item = await makeWorkItem(db, {
    scopeId: release.id,
    ownerId: owner.userId,
  });
  const gate = await db.$client.connect();
  const pending: Promise<PromiseSettledResult<unknown>[]>[] = [];
  try {
    await gate.query('begin');
    const pid = (
      await gate.query<{ pid: number }>('select pg_backend_pid() as pid')
    ).rows[0]?.pid;
    if (!pid) throw new Error('未取得测试连接标识');
    // 允许旧 linkRelease 的项目 FK KEY SHARE，但阻塞 addItemRef 的 UPDATE 锁。
    await gate.query('select id from scopes where id = $1 for no key update', [
      project.id,
    ]);
    pending.push(
      Promise.allSettled([
        caller().scope.addItemRef({
          projectId: project.id,
          workItemId: item.id,
        }),
      ]),
    );
    const addingPid = await waitForBlockedBy(pid);
    pending.push(
      Promise.allSettled([
        caller().scope.linkRelease({
          projectId: project.id,
          releaseId: release.id,
        }),
      ]),
    );
    await waitForBlockedBy(addingPid);
    await gate.query('commit');
    // 引用请求先持有 scope 锁：尚未关联只能返回业务校验错误；关联随后成功。
    // 任意一方被死锁回滚（即使转换成业务冲突）都不算修好锁序。
    expect((await Promise.all(pending)).flat()).toMatchObject([
      {
        status: 'rejected',
        reason: { code: 'BAD_REQUEST', cause: { code: 'VALIDATION' } },
      },
      { status: 'fulfilled' },
    ]);
    await caller().scope.addItemRef({
      projectId: project.id,
      workItemId: item.id,
    });
    expect(
      await db
        .select()
        .from(projectItemRefs)
        .where(eq(projectItemRefs.projectId, project.id)),
    ).toHaveLength(1);
  } finally {
    await gate.query('rollback');
    await Promise.all(pending);
    gate.release();
  }
}, 15_000);

test.each(['linkRelease', 'unlinkRelease', 'removeItemRef'] as const)(
  '%s waits for scope locks and rechecks management permission before changing relations',
  async (operation) => {
    const release = await makeRelease(db, { rootOwnerId: root.userId });
    const item = await makeWorkItem(db, {
      scopeId: release.id,
      ownerId: owner.userId,
    });
    const link =
      operation === 'linkRelease'
        ? undefined
        : await caller().scope.linkRelease({
            projectId: scope.id,
            releaseId: release.id,
          });
    const ref =
      operation === 'removeItemRef'
        ? await caller().scope.addItemRef({
            projectId: scope.id,
            workItemId: item.id,
          })
        : undefined;
    const gate = await db.$client.connect();
    const pending: Promise<PromiseSettledResult<unknown>[]>[] = [];
    try {
      await gate.query('begin');
      const pid = (
        await gate.query<{ pid: number }>('select pg_backend_pid() as pid')
      ).rows[0]?.pid;
      if (!pid) throw new Error('未取得测试连接标识');
      await gate.query('select id from scopes where id = $1 for update', [
        scope.id,
      ]);
      const request =
        operation === 'linkRelease'
          ? caller().scope.linkRelease({
              projectId: scope.id,
              releaseId: release.id,
            })
          : operation === 'unlinkRelease' && link
            ? caller().scope.unlinkRelease({
                ...link,
                expectedVersion: link.version,
              })
            : ref
              ? caller().scope.removeItemRef({
                  id: ref.id,
                  projectId: ref.projectId,
                  workItemId: ref.workItemId,
                  expectedVersion: ref.version,
                })
              : Promise.reject(new Error('缺少测试关联'));
      const outcome = Promise.allSettled([request]);
      pending.push(outcome);
      await waitForBlockedBy(pid);
      await gate.query('update scopes set root_owner_id = $1 where id = $2', [
        other.userId,
        scope.id,
      ]);
      await gate.query('commit');
      expect(await outcome).toMatchObject([
        {
          status: 'rejected',
          reason: { code: 'FORBIDDEN', cause: { code: 'INACCESSIBLE' } },
        },
      ]);
      if (ref) {
        expect(
          await db
            .select()
            .from(projectItemRefs)
            .where(eq(projectItemRefs.id, ref.id)),
        ).toHaveLength(1);
      }
    } finally {
      await gate.query('rollback');
      await Promise.all(pending);
      gate.release();
    }
  },
  15_000,
);

test('cross-scope replacement cancellation waits for scopes before locking work items', async () => {
  const release = await makeRelease(db, { rootOwnerId: root.userId });
  const item = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
  });
  const replacement = await makeWorkItem(db, {
    scopeId: release.id,
    ownerId: owner.userId,
  });
  const gate = await db.$client.connect();
  const pending: Promise<PromiseSettledResult<unknown>[]>[] = [];
  try {
    await gate.query('begin');
    const pid = (
      await gate.query<{ pid: number }>('select pg_backend_pid() as pid')
    ).rows[0]?.pid;
    if (!pid) throw new Error('未取得测试连接标识');
    await gate.query('select id from scopes where id = $1 for update', [
      scope.id,
    ]);
    pending.push(
      Promise.allSettled([
        caller().workItem.cancel({
          id: item.id,
          expectedVersion: 1,
          reason: '虚构替换',
          replacedById: replacement.id,
        }),
      ]),
    );
    await waitForBlockedBy(pid);
    await gate.query('update scopes set root_owner_id = $1 where id = $2', [
      other.userId,
      scope.id,
    ]);
    await gate.query('commit');
    expect((await Promise.all(pending)).flat()).toMatchObject([
      {
        status: 'rejected',
        reason: { code: 'FORBIDDEN', cause: { code: 'INACCESSIBLE' } },
      },
    ]);
    expect(
      (await db.select().from(workItems).where(eq(workItems.id, item.id)))[0]
        ?.status,
    ).toBe('todo');
  } finally {
    await gate.query('rollback');
    await Promise.all(pending);
    gate.release();
  }
}, 15_000);
