import { randomUUID } from 'node:crypto';
import type { ErrorCode } from '@teamhub/shared';
import { eq, sql } from 'drizzle-orm';
import { beforeEach, expect, test, vi } from 'vitest';
import type { Actor } from '../../src/core/authz.js';
import { todayInShanghai } from '../../src/core/calendar.js';
import type { Db } from '../../src/core/db.js';
import { auditEvents } from '../../src/core/schema.js';
import { users } from '../../src/modules/org/schema.js';
import {
  projectReleaseLinks,
  scopeMembers,
} from '../../src/modules/scopes/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import {
  makeProject,
  makeRelease as makeReleaseFixture,
  makeUser,
  makeWorkItem,
} from '../helpers/factory.js';

let db: Db;
let admin: Actor;
let manager: Actor;
let member: Actor;
let stranger: Actor;
let rootOwner: Actor;
let business: Actor;
let input: {
  kind: 'project';
  name: string;
  rootOwnerId: string;
  customerText: string;
};

beforeEach(async () => {
  db = testDb();
  [admin, manager, member, stranger, rootOwner, business] = await Promise.all([
    makeUser(db, {
      roles: ['admin'],
      mustChangePassword: false,
      totpSecret: 'TESTONLY',
    }),
    makeUser(db, { roles: ['team_manager'], mustChangePassword: false }),
    makeUser(db, { mustChangePassword: false }),
    makeUser(db, { mustChangePassword: false }),
    makeUser(db, { mustChangePassword: false }),
    makeUser(db, { roles: ['business'], mustChangePassword: false }),
  ]);
  input = {
    kind: 'project',
    name: `虚构项目-${randomUUID()}`,
    rootOwnerId: rootOwner.userId,
    customerText: '客户甲',
  };
});

async function expectAppError(promise: Promise<unknown>, code: ErrorCode) {
  await expect(promise).rejects.toMatchObject({
    ...(code === 'INACCESSIBLE' ? { code: 'FORBIDDEN' } : {}),
    cause: { code },
  });
}

async function makeProduct() {
  return callerFor(db, manager).product.create({
    name: `虚构产品-${randomUUID()}`,
    description: '手工构造的产品',
  });
}

async function makeRelease() {
  const product = await makeProduct();
  return callerFor(db, manager).scope.create({
    kind: 'release',
    name: `虚构版本-${randomUUID()}`,
    rootOwnerId: rootOwner.userId,
    productId: product.id,
    customerText: '版本商务资料',
    isExternal: true,
  });
}

test('only team managers and admin create projects', async () => {
  await expectAppError(
    callerFor(db, member).scope.create(input),
    'INACCESSIBLE',
  );
  await expectAppError(
    callerFor(db, business).scope.create(input),
    'INACCESSIBLE',
  );
  expect((await callerFor(db, manager).scope.create(input)).status).toBe(
    'draft',
  );
  expect((await callerFor(db, admin).scope.create(input)).status).toBe('draft');
});

test('a non-member gets the same error for a real and a missing project', async () => {
  const project = await makeProject(db, input);
  await expectAppError(
    callerFor(db, stranger).scope.get({ id: project.id }),
    'INACCESSIBLE',
  );
  await expectAppError(
    callerFor(db, stranger).scope.get({ id: randomUUID() }),
    'INACCESSIBLE',
  );
  await expectAppError(
    callerFor(db, admin).scope.get({ id: randomUUID() }),
    'INACCESSIBLE',
  );
});

test('list returns only readable scopes', async () => {
  const own = await callerFor(db, manager).scope.create(input);
  const joined = await callerFor(db, manager).scope.create({
    ...input,
    rootOwnerId: manager.userId,
  });
  const hidden = await callerFor(db, manager).scope.create({
    ...input,
    rootOwnerId: manager.userId,
  });
  await callerFor(db, manager).scope.addMember({
    scopeId: joined.id,
    userId: rootOwner.userId,
  });
  const first = await callerFor(db, rootOwner).scope.list({ limit: 1 });
  expect(first.items).toHaveLength(1);
  expect(first.nextCursor).not.toBeNull();
  const second = await callerFor(db, rootOwner).scope.list({
    limit: 1,
    cursor: first.nextCursor ?? undefined,
  });
  expect(second.items).toHaveLength(1);
  expect(second.nextCursor).toBeNull();
  expect(
    new Set([...first.items, ...second.items].map((row) => row.id)),
  ).toEqual(new Set([own.id, joined.id]));
  expect(JSON.stringify([first, second])).not.toContain(hidden.id);
  expect(await callerFor(db, stranger).scope.list()).toEqual({
    items: [],
    nextCursor: null,
  });
});

test('a departed user cannot be root owner', async () => {
  await db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, member.userId));
  for (const actor of [manager, admin]) {
    await expectAppError(
      callerFor(db, actor).scope.create({
        ...input,
        rootOwnerId: member.userId,
      }),
      'INVALID_OWNER',
    );
    await expectAppError(
      callerFor(db, actor).scope.create({
        ...input,
        rootOwnerId: randomUUID(),
      }),
      'INVALID_OWNER',
    );
  }
});

test('customer_text is hidden from readers without business access', async () => {
  const project = await callerFor(db, manager).scope.create(input);
  await callerFor(db, rootOwner).scope.addMember({
    scopeId: project.id,
    userId: member.userId,
  });
  const memberOfProject = member;
  const seen = await callerFor(db, memberOfProject).scope.get({
    id: project.id,
  });
  expect(seen.customerText).toBeUndefined();
  expect(seen).not.toHaveProperty('customerText');
  const listed = await callerFor(db, memberOfProject).scope.list();
  expect(listed.items[0]).not.toHaveProperty('customerText');
  expect(JSON.stringify(listed)).not.toContain('客户甲');
  for (const actor of [rootOwner, manager, admin]) {
    expect(
      (await callerFor(db, actor).scope.get({ id: project.id })).customerText,
    ).toBe('客户甲');
  }
});

test('business can read external projects but not internal projects or unrelated releases', async () => {
  const internal = await callerFor(db, manager).scope.create(input);
  const external = await callerFor(db, manager).scope.create({
    ...input,
    isExternal: true,
  });
  const release = await makeRelease();
  expect(
    await callerFor(db, business).scope.get({ id: external.id }),
  ).toMatchObject({
    customerText: '客户甲',
  });
  for (const scope of [internal, release]) {
    await expectAppError(
      callerFor(db, business).scope.get({ id: scope.id }),
      'INACCESSIBLE',
    );
  }
  expect(
    (await callerFor(db, business).scope.list()).items.map((row) => row.id),
  ).toEqual([external.id]);
  await callerFor(db, rootOwner).scope.addMember({
    scopeId: internal.id,
    userId: business.userId,
  });
  expect(
    (await callerFor(db, business).scope.get({ id: internal.id })).customerText,
  ).toBe('客户甲');
});

test('stale expectedVersion is rejected', async () => {
  const project = await callerFor(db, manager).scope.create(input);
  const changed = await callerFor(db, rootOwner).scope.update({
    id: project.id,
    expectedVersion: project.version,
    name: '虚构修改后项目',
  });
  expect(changed).toMatchObject({ name: '虚构修改后项目', version: 2 });
  await expectAppError(
    callerFor(db, rootOwner).scope.update({
      id: project.id,
      expectedVersion: project.version,
      name: '不应覆盖',
    }),
    'STALE_VERSION',
  );
  expect(
    (await callerFor(db, rootOwner).scope.get({ id: project.id })).name,
  ).toBe('虚构修改后项目');
});

test('concurrent metadata edits keep one result and reject the stale edit', async () => {
  const project = await callerFor(db, manager).scope.create(input);
  const update = { id: project.id, expectedVersion: 1, goal: '虚构目标' };
  const results = await Promise.allSettled([
    callerFor(db, rootOwner).scope.update(update),
    callerFor(db, rootOwner).scope.update(update),
  ]);
  expect(
    results.filter((result) => result.status === 'fulfilled'),
  ).toHaveLength(1);
  expect(results.find((result) => result.status === 'rejected')).toMatchObject({
    reason: { code: 'CONFLICT', cause: { code: 'STALE_VERSION' } },
  });
});

test('only the root owner manages a scope and inaccessible writes reveal no existence', async () => {
  const project = await callerFor(db, manager).scope.create(input);
  for (const id of [project.id, randomUUID()]) {
    for (const actor of [member, manager, business]) {
      await expectAppError(
        callerFor(db, actor).scope.update({
          id,
          expectedVersion: 999,
          name: '无权修改',
        }),
        'INACCESSIBLE',
      );
      await expectAppError(
        callerFor(db, actor).scope.activate({ id, expectedVersion: 999 }),
        'INACCESSIBLE',
      );
      await expectAppError(
        callerFor(db, actor).scope.addMember({
          scopeId: id,
          userId: stranger.userId,
        }),
        'INACCESSIBLE',
      );
    }
  }
});

test('scope.members lists members by name with their status for anyone who can read the scope', async () => {
  const { id: scopeId } = await makeProject(db, input);
  const owner = callerFor(db, rootOwner).scope;
  const b = await makeUser(db, { displayName: 'B组成员' });
  const joined = await owner.addMember({ scopeId, userId: member.userId });
  const left = await owner.addMember({ scopeId, userId: b.userId });
  await db
    .update(users)
    .set({ displayName: 'Z组成员' })
    .where(eq(users.id, member.userId));
  await db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, b.userId));
  const lowerId = '10000000-0000-4000-8000-000000000001';
  const higherId = '10000000-0000-4000-8000-000000000002';
  const sameName = 'M组成员';
  await makeUser(db, { id: lowerId, displayName: sameName });
  await makeUser(db, { id: higherId, displayName: sameName });
  // 插入顺序和用户 ID 顺序都与成员关系 ID 升序相反。
  await db.insert(scopeMembers).values([
    { id: higherId, userId: lowerId, scopeId },
    { id: lowerId, userId: higherId, scopeId },
  ]);
  const items = [
    {
      id: left.id,
      version: left.version,
      userId: b.userId,
      displayName: 'B组成员',
      status: 'departed',
    },
    {
      id: lowerId,
      userId: higherId,
      version: 1,
      displayName: sameName,
      status: 'active',
    },
    {
      id: higherId,
      userId: lowerId,
      version: 1,
      displayName: sameName,
      status: 'active',
    },
    {
      id: joined.id,
      version: joined.version,
      userId: member.userId,
      displayName: 'Z组成员',
      status: 'active',
    },
  ];
  for (const [actor, canManage] of [
    [member, false],
    [rootOwner, true],
    [admin, true],
    [manager, false],
  ] as const) {
    expect(await callerFor(db, actor).scope.members({ scopeId })).toEqual({
      canManage,
      items,
    });
  }
});

test('scope.members gives a non-reader the same error for a real and a missing scope', async () => {
  const project = await makeProject(db, input);
  for (const scopeId of [project.id, randomUUID()]) {
    await expectAppError(
      callerFor(db, stranger).scope.members({ scopeId }),
      'INACCESSIBLE',
    );
  }
  await expectAppError(
    callerFor(db, admin).scope.members({ scopeId: randomUUID() }),
    'INACCESSIBLE',
  );
});

test('a root owner can still add and remove members after the scope is closed or cancelled', async () => {
  const release = await makeReleaseFixture(db, {
    rootOwnerId: rootOwner.userId,
    status: 'published',
  });
  const project = await makeProject(db, {
    rootOwnerId: rootOwner.userId,
    status: 'active',
  });
  const owner = callerFor(db, rootOwner);
  const delegate = callerFor(db, stranger);
  const today = todayInShanghai();

  for (const { id: scopeId, version, kind } of [release, project]) {
    await owner.delegation.create({
      scopeId,
      delegateId: stranger.userId,
      validFrom: today,
      validTo: today,
    });
    // 结项或取消会结束代理，先验证代理有效时的成员访问权限。
    expect(await delegate.scope.members({ scopeId })).toEqual({
      canManage: false,
      items: [],
    });
    const finishInput = { id: scopeId, expectedVersion: version };
    if (kind === 'release') {
      expect(await owner.scope.close(finishInput)).toMatchObject({
        status: 'closed',
      });
    } else {
      expect(
        await owner.scope.cancel({ ...finishInput, reason: '虚构项目取消' }),
      ).toMatchObject({ status: 'cancelled' });
    }

    const pair = { scopeId, userId: member.userId };
    const membership = await owner.scope.addMember(pair);
    await expect(
      owner.scope.removeMember({
        ...pair,
        id: membership.id,
        expectedVersion: membership.version,
      }),
    ).resolves.toEqual({ id: membership.id });
    expect(await owner.scope.members({ scopeId })).toEqual({
      canManage: true,
      items: [],
    });

    const events = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, membership.id))
      .orderBy(auditEvents.action);
    const actor = { actorId: rootOwner.userId, actingAs: 'root_owner' };
    expect(events).toMatchObject([
      { ...actor, action: 'scope.addMember', before: {}, after: pair },
      { ...actor, action: 'scope.removeMember', before: pair, after: {} },
    ]);
  }
});

test('adding someone who is already a member says so', async () => {
  const { id: scopeId } = await makeProject(db, input);
  const owner = callerFor(db, rootOwner).scope;
  const pair = { scopeId, userId: member.userId };
  await owner.addMember(pair);
  await expect(owner.addMember(pair)).rejects.toMatchObject({
    cause: { code: 'VALIDATION', message: '他已经是成员' },
  });
});

test('a removed member who still owns a work item in the scope can still read it', async () => {
  const { id: scopeId } = await makeProject(db, input);
  const owner = callerFor(db, rootOwner).scope;
  const pair = { scopeId, userId: member.userId };
  const membership = await owner.addMember(pair);
  await makeWorkItem(db, { scopeId, ownerId: member.userId });
  await owner.removeMember({
    ...pair,
    id: membership.id,
    expectedVersion: membership.version,
  });
  const reader = callerFor(db, member).scope;
  expect(await reader.get({ id: scopeId })).toMatchObject({ id: scopeId });
  expect(await reader.members({ scopeId })).toEqual({
    canManage: false,
    items: [],
  });
});

test('memberships are unique, versioned and independent of scope metadata', async () => {
  const project = await callerFor(db, manager).scope.create(input);
  const caller = callerFor(db, rootOwner);
  const membership = await caller.scope.addMember({
    scopeId: project.id,
    userId: member.userId,
  });
  await expectAppError(
    caller.scope.addMember({ scopeId: project.id, userId: member.userId }),
    'VALIDATION',
  );
  await expectAppError(
    caller.scope.removeMember({
      id: membership.id,
      scopeId: project.id,
      userId: member.userId,
      expectedVersion: membership.version + 1,
    }),
    'STALE_VERSION',
  );
  await caller.scope.removeMember({
    id: membership.id,
    scopeId: project.id,
    userId: member.userId,
    expectedVersion: membership.version,
  });
  await expectAppError(
    callerFor(db, member).scope.get({ id: project.id }),
    'INACCESSIBLE',
  );
  expect((await caller.scope.get({ id: project.id })).version).toBe(
    project.version,
  );
});

test('an old member removal cannot delete a recreated membership with the same version', async () => {
  const project = await callerFor(db, manager).scope.create(input);
  const caller = callerFor(db, rootOwner);
  const pair = { scopeId: project.id, userId: member.userId };
  const original = await caller.scope.addMember(pair);
  const oldRequest = {
    ...pair,
    id: original.id,
    expectedVersion: original.version,
  };
  await caller.scope.removeMember(oldRequest);
  const recreated = await caller.scope.addMember(pair);
  expect(recreated.id).not.toBe(original.id);
  expect(recreated.version).toBe(original.version);

  await expectAppError(caller.scope.removeMember(oldRequest), 'STALE_VERSION');

  expect(
    await db
      .select()
      .from(scopeMembers)
      .where(eq(scopeMembers.id, recreated.id)),
  ).toMatchObject([{ id: recreated.id, version: recreated.version, ...pair }]);
  expect(
    await callerFor(db, member).scope.get({ id: project.id }),
  ).toMatchObject({
    id: project.id,
  });
  const events = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectId, recreated.id));
  expect(events.map((event) => event.action)).toEqual(['scope.addMember']);
  await caller.scope.removeMember({
    ...pair,
    id: recreated.id,
    expectedVersion: recreated.version,
  });
});

test('departed users cannot be added as members even by admin', async () => {
  const project = await callerFor(db, manager).scope.create(input);
  await db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, member.userId));
  await expectAppError(
    callerFor(db, admin).scope.addMember({
      scopeId: project.id,
      userId: member.userId,
    }),
    'INVALID_OWNER',
  );
});

test('activation is versioned, only accepts a draft and validates its owner', async () => {
  const project = await callerFor(db, manager).scope.create(input);
  const caller = callerFor(db, rootOwner);
  const active = await caller.scope.activate({
    id: project.id,
    expectedVersion: 1,
  });
  expect(active).toMatchObject({ status: 'active', version: 2 });
  await expectAppError(
    caller.scope.activate({ id: project.id, expectedVersion: 1 }),
    'STALE_VERSION',
  );
  await expectAppError(
    caller.scope.activate({ id: project.id, expectedVersion: 2 }),
    'INVALID_STATE',
  );
  const departedOwnerProject = await callerFor(db, manager).scope.create(input);
  await db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, rootOwner.userId));
  await expectAppError(
    callerFor(db, admin).scope.activate({
      id: departedOwnerProject.id,
      expectedVersion: 1,
    }),
    'INVALID_OWNER',
  );
});

test('releases require a real product and projects cannot be assigned a product', async () => {
  await expectAppError(
    callerFor(db, manager).scope.create({
      kind: 'release',
      name: '虚构版本',
      rootOwnerId: rootOwner.userId,
      productId: randomUUID(),
    }),
    'INACCESSIBLE',
  );
  await expectAppError(
    callerFor(db, manager).scope.create({
      kind: 'release',
      name: '虚构版本',
      rootOwnerId: rootOwner.userId,
    }),
    'VALIDATION',
  );
  const product = await makeProduct();
  await expectAppError(
    callerFor(db, manager).scope.create({ ...input, productId: product.id }),
    'VALIDATION',
  );
  expect(await makeRelease()).toMatchObject({
    kind: 'release',
    status: 'draft',
    externalAiAllowed: true,
  });
});

test('release links validate both access and kinds without granting access to release content', async () => {
  const project = await callerFor(db, manager).scope.create(input);
  const release = await makeRelease();
  const caller = callerFor(db, rootOwner);
  const link = await caller.scope.linkRelease({
    projectId: project.id,
    releaseId: release.id,
  });
  await expectAppError(
    caller.scope.linkRelease({ projectId: project.id, releaseId: release.id }),
    'VALIDATION',
  );
  await expectAppError(
    caller.scope.linkRelease({ projectId: release.id, releaseId: project.id }),
    'INVALID_STATE',
  );
  await expectAppError(
    caller.scope.linkRelease({
      projectId: project.id,
      releaseId: randomUUID(),
    }),
    'INACCESSIBLE',
  );
  await caller.scope.addMember({ scopeId: project.id, userId: member.userId });
  await expectAppError(
    callerFor(db, member).scope.get({ id: release.id }),
    'INACCESSIBLE',
  );
  await expectAppError(
    caller.scope.unlinkRelease({
      id: link.id,
      projectId: project.id,
      releaseId: release.id,
      expectedVersion: link.version + 1,
    }),
    'STALE_VERSION',
  );
  await caller.scope.unlinkRelease({
    id: link.id,
    projectId: project.id,
    releaseId: release.id,
    expectedVersion: link.version,
  });
  expect((await caller.scope.get({ id: project.id })).version).toBe(1);
});

test('an old unlink request cannot delete a recreated release link with the same version', async () => {
  const project = await callerFor(db, manager).scope.create(input);
  const release = await makeRelease();
  const caller = callerFor(db, rootOwner);
  const pair = { projectId: project.id, releaseId: release.id };
  const original = await caller.scope.linkRelease(pair);
  const oldRequest = {
    ...pair,
    id: original.id,
    expectedVersion: original.version,
  };
  await caller.scope.unlinkRelease(oldRequest);
  const recreated = await caller.scope.linkRelease(pair);
  expect(recreated.id).not.toBe(original.id);
  expect(recreated.version).toBe(original.version);

  await expectAppError(caller.scope.unlinkRelease(oldRequest), 'STALE_VERSION');

  expect(
    await db
      .select()
      .from(projectReleaseLinks)
      .where(eq(projectReleaseLinks.id, recreated.id)),
  ).toMatchObject([{ id: recreated.id, version: recreated.version, ...pair }]);
  const events = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectId, recreated.id));
  expect(events.map((event) => event.action)).toEqual(['scope.linkRelease']);
  await caller.scope.unlinkRelease({
    ...pair,
    id: recreated.id,
    expectedVersion: recreated.version,
  });
});

test('an unreadable release and a missing release are indistinguishable when linking', async () => {
  const project = await callerFor(db, manager).scope.create(input);
  const hidden = await makeReleaseFixture(db, {
    name: '保密虚构版本',
    rootOwnerId: stranger.userId,
  });
  for (const releaseId of [hidden.id, randomUUID()]) {
    await expectAppError(
      callerFor(db, rootOwner).scope.linkRelease({
        projectId: project.id,
        releaseId,
      }),
      'INACCESSIBLE',
    );
  }
});

test('every change writes an audit event with before and after', async () => {
  const project = await callerFor(db, manager).scope.create(input);
  const caller = callerFor(db, rootOwner);
  const updated = await caller.scope.update({
    id: project.id,
    expectedVersion: 1,
    goal: '虚构新目标',
  });
  const membership = await caller.scope.addMember({
    scopeId: project.id,
    userId: member.userId,
  });
  await caller.scope.removeMember({
    id: membership.id,
    scopeId: project.id,
    userId: member.userId,
    expectedVersion: membership.version,
  });
  const release = await makeRelease();
  const link = await caller.scope.linkRelease({
    projectId: project.id,
    releaseId: release.id,
  });
  await caller.scope.unlinkRelease({
    id: link.id,
    projectId: project.id,
    releaseId: release.id,
    expectedVersion: link.version,
  });
  await callerFor(db, admin).scope.activate({
    id: project.id,
    expectedVersion: updated.version,
  });
  const events = await db.select().from(auditEvents);
  for (const [action, objectId, actorId, actingAs] of [
    ['scope.create', project.id, manager.userId, 'team_manager'],
    ['scope.update', project.id, rootOwner.userId, 'root_owner'],
    ['scope.addMember', membership.id, rootOwner.userId, 'root_owner'],
    ['scope.removeMember', membership.id, rootOwner.userId, 'root_owner'],
    ['scope.linkRelease', link.id, rootOwner.userId, 'root_owner'],
    ['scope.unlinkRelease', link.id, rootOwner.userId, 'root_owner'],
    ['scope.activate', project.id, admin.userId, 'admin'],
    ['product.create', release.productId, manager.userId, 'team_manager'],
  ] as const) {
    const matching = events.filter(
      (event) => event.action === action && event.objectId === objectId,
    );
    expect(matching, action).toHaveLength(1);
    const event = matching[0];
    expect(event?.before).toBeTypeOf('object');
    expect(event?.before).not.toBeNull();
    expect(event?.after).toBeTypeOf('object');
    expect(event?.after).not.toBeNull();
    expect(event).toMatchObject({ actorId, actingAs });
  }
  expect(
    events.find(
      (event) =>
        event.action === 'scope.update' && event.objectId === project.id,
    ),
  ).toMatchObject({
    actorId: rootOwner.userId,
    actingAs: 'root_owner',
    before: { goal: '', version: 1 },
    after: { goal: '虚构新目标', version: 2 },
  });
  expect(
    events.find(
      (event) =>
        event.action === 'scope.activate' && event.objectId === project.id,
    ),
  ).toMatchObject({
    actorId: admin.userId,
    actingAs: 'admin',
    before: { status: 'draft' },
    after: { status: 'active' },
  });
});

test('duplicate command retries create one scope, membership and audit each', async () => {
  const creator = callerFor(db, manager, randomUUID());
  const project = await creator.scope.create(input);
  expect((await creator.scope.create(input)).id).toBe(project.id);
  const caller = callerFor(db, rootOwner, randomUUID());
  const membershipInput = { scopeId: project.id, userId: member.userId };
  const first = await caller.scope.addMember(membershipInput);
  expect((await caller.scope.addMember(membershipInput)).id).toBe(first.id);
  const events = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectId, project.id));
  expect(
    events.filter((event) => event.action === 'scope.create'),
  ).toHaveLength(1);
  const memberships = await db.execute(
    sql`select * from scope_members where scope_id = ${project.id}`,
  );
  expect(memberships.rows).toHaveLength(1);
});

test('product creation is restricted and product listing is paginated', async () => {
  await expectAppError(
    callerFor(db, member).product.create({ name: '虚构产品' }),
    'INACCESSIBLE',
  );
  const prefix = `虚构目录-${randomUUID()}`;
  const firstProduct = await callerFor(db, admin).product.create({
    name: `${prefix}甲`,
  });
  const secondProduct = await callerFor(db, manager).product.create({
    name: `${prefix}乙`,
  });
  const caller = callerFor(db, member);
  const first = await caller.product.list({ search: prefix, limit: 1 });
  const second = await caller.product.list({
    search: prefix,
    limit: 1,
    cursor: first.nextCursor ?? undefined,
  });
  expect(
    new Set([...first.items, ...second.items].map((row) => row.id)),
  ).toEqual(new Set([firstProduct.id, secondProduct.id]));
  expect(second.nextCursor).toBeNull();
});

test('invalid date ranges and empty updates are rejected without audit changes', async () => {
  await expectAppError(
    callerFor(db, admin).scope.create({
      ...input,
      plannedStart: '2026-11-10',
      plannedEnd: '2026-11-01',
    }),
    'VALIDATION',
  );
  const project = await callerFor(db, manager).scope.create(input);
  await expectAppError(
    callerFor(db, rootOwner).scope.update({
      id: project.id,
      expectedVersion: 1,
    }),
    'VALIDATION',
  );
  const events = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectId, project.id));
  expect(events).toHaveLength(1);
});

test.each(['40P01', '40001'])(
  'scope database conflict %s uses the shared business error',
  async (state) => {
    const project = await makeProject(db, input);
    const release = await makeRelease();
    const transaction = vi.spyOn(db, 'transaction').mockRejectedValueOnce(
      new Error('数据库查询失败', {
        cause: Object.assign(new Error('数据库事务冲突'), { code: state }),
      }),
    );
    try {
      await expect(
        callerFor(db, rootOwner).scope.linkRelease({
          projectId: project.id,
          releaseId: release.id,
        }),
      ).rejects.toMatchObject({
        code: 'CONFLICT',
        message: '操作冲突，请重试',
        cause: { code: 'OPERATION_CONFLICT' },
      });
    } finally {
      transaction.mockRestore();
    }
  },
);
