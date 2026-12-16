import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeEach, expect, test } from 'vitest';
import type { Actor } from '../../src/core/authz.js';
import { addDays, todayInShanghai } from '../../src/core/calendar.js';
import type { Db } from '../../src/core/db.js';
import { auditEvents, notifications } from '../../src/core/schema.js';
import {
  approverIds,
  canApproveFor,
  isEffectiveDelegate,
} from '../../src/modules/delegations/rules.js';
import { create as createDelegation } from '../../src/modules/delegations/service.js';
import { users } from '../../src/modules/org/schema.js';
import {
  canReadBusiness,
  canReadScope,
} from '../../src/modules/scopes/rules.js';
import { scopes } from '../../src/modules/scopes/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import { makeProject, makeRelease, makeUser } from '../helpers/factory.js';

let db: Db;
let root: Actor;
let delegate: Actor;
let manager: Actor;
let admin: Actor;
let scope: typeof scopes.$inferSelect;
let today: string;
let grant: {
  scopeId: string;
  delegateId: string;
  validFrom: string;
  validTo: string;
};

const api = (actor = root, key?: string) => callerFor(db, actor, key);

beforeEach(async () => {
  db = testDb();
  const active = { mustChangePassword: false };
  [root, delegate, manager, admin] = await Promise.all([
    makeUser(db, { ...active, id: `a${randomUUID().slice(1)}` }),
    makeUser(db, active),
    makeUser(db, { ...active, roles: ['team_manager'] }),
    makeUser(db, { ...active, roles: ['admin'], totpSecret: 'TESTONLY' }),
  ]);
  scope = await makeProject(db, {
    rootOwnerId: root.userId,
    customerText: '虚构客户',
  });
  today = todayInShanghai();
  grant = {
    scopeId: scope.id,
    delegateId: delegate.userId,
    validFrom: today,
    validTo: today,
  };
});

test('the root owner names a delegate with a validity window and the delegate is notified', async () => {
  for (const actor of [root, admin]) {
    const caller = api(actor, randomUUID());
    const input = {
      ...grant,
      scopeId: scope.id.toUpperCase(),
      delegateId: delegate.userId.toUpperCase(),
    };
    const row = await caller.delegation.create(input);
    expect(await caller.delegation.create(input)).toEqual(row);
    expect(
      await api(delegate).delegation.list({ scopeId: scope.id }),
    ).toContainEqual(
      expect.objectContaining({
        ...grant,
        delegatorId: root.userId,
        id: row.id,
        status: 'active',
      }),
    );
    const [event] = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, row.id));
    expect(event).toMatchObject({
      action: 'delegation.create',
      actingAs: actor === admin ? 'admin' : 'root_owner',
      actorId: actor.userId,
    });
    await api().delegation.end({ id: row.id, expectedVersion: row.version });
  }
  const inbox = await db
    .select()
    .from(notifications)
    .where(eq(notifications.recipientId, delegate.userId));
  expect(inbox.filter((n) => n.kind === 'delegation_granted')).toMatchObject([
    { objectType: 'scope', objectId: scope.id },
    { objectType: 'scope', objectId: scope.id },
  ]);
  expect(inbox.filter((n) => n.kind === 'delegation_ended')).toMatchObject([
    { objectType: 'scope', objectId: scope.id },
    { objectType: 'scope', objectId: scope.id },
  ]);
  const tomorrow = addDays(today, 1);
  await api().delegation.create({
    ...grant,
    validFrom: tomorrow,
    validTo: tomorrow,
  });
  expect((await api(delegate).notification.list()).items).toHaveLength(4);
});

test('a delegate counts only inside the window, while the delegator is root owner and the delegate is active', async () => {
  const row = await api().delegation.create(grant);
  async function check(effective: boolean, owner: Actor | null = root) {
    expect(await isEffectiveDelegate(db, scope.id, delegate.userId)).toBe(
      effective,
    );
    expect(await canApproveFor(scope.id)(db, delegate)).toBe(
      effective ? 'delegate' : null,
    );
    expect(new Set(await approverIds(db, scope.id))).toEqual(
      new Set([
        ...(owner ? [owner.userId] : []),
        ...(effective ? [delegate.userId] : []),
      ]),
    );
  }
  expect(await canApproveFor(scope.id)(db, root)).toBe('root_owner');
  await check(true);
  for (const [offset, status] of [
    [1, 'upcoming'],
    [-1, 'expired'],
  ] as const) {
    const day = addDays(today, offset);
    await db.execute(
      sql`update delegations set valid_from=${day}, valid_to=${day} where id=${row.id}`,
    );
    expect(await api().delegation.list({ scopeId: scope.id })).toMatchObject([
      { status },
    ]);
    await check(false);
  }
  await db.execute(
    sql`update delegations set valid_from=${today}, valid_to=${today} where id=${row.id}`,
  );
  await db
    .update(scopes)
    .set({ rootOwnerId: manager.userId })
    .where(eq(scopes.id, scope.id));
  await check(false, manager);
  await db
    .update(scopes)
    .set({ rootOwnerId: root.userId })
    .where(eq(scopes.id, scope.id));
  await db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, delegate.userId));
  await check(false);
  await db
    .update(users)
    .set({ status: 'active' })
    .where(eq(users.id, delegate.userId));
  await db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, root.userId));
  await check(true, null);
  expect(await canApproveFor(scope.id)(db, root)).toBeNull();
  await api(admin).delegation.end({ id: row.id, expectedVersion: row.version });
  await check(false, null);
});

test('an effective delegate reads the scope and its business data, and loses both when the delegation lapses', async () => {
  const row = await api().delegation.create(grant);
  const target = { id: scope.id };
  expect(await canReadScope(scope.id)(db, delegate)).toBe('delegate');
  expect(await canReadBusiness(scope.id)(db, delegate)).toBe('delegate');
  expect(await api(delegate).scope.get(target)).toMatchObject({
    customerText: '虚构客户',
  });
  expect((await api(delegate).scope.list()).items).toMatchObject([
    { ...target, customerText: '虚构客户' },
  ]);
  await expect(
    api(delegate).baseline.confirm({
      scopeId: scope.id,
      expectedVersion: 1,
      externalItemIds: [],
      resources: [],
      externalCommitments: [],
    }),
  ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
  const yesterday = addDays(today, -1);
  await db.execute(
    sql`update delegations set valid_from=${yesterday}, valid_to=${yesterday} where id=${row.id}`,
  );
  expect(await canReadBusiness(scope.id)(db, delegate)).toBeNull();
  await expect(api(delegate).scope.get(target)).rejects.toMatchObject({
    cause: { code: 'INACCESSIBLE' },
  });
  await expect(
    api(delegate).delegation.list({ scopeId: scope.id }),
  ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
  expect((await api(delegate).scope.list()).items).toEqual([]);
});

test('delegation does not widen work record visibility', async () => {
  await api().scope.addMember({ scopeId: scope.id, userId: manager.userId });
  const record = await api(manager).record.create({
    scopeId: scope.id,
    workDate: today,
    doneText: '虚构项目日报',
  });
  await api().delegation.create(grant);
  const filter = { scopeId: scope.id, ownerId: manager.userId };
  expect((await api().record.list(filter)).items).toMatchObject([
    { id: record.id },
  ]);
  expect((await api(delegate).record.list(filter)).items).toEqual([]);
  await expect(
    api(delegate).record.history({ id: record.id }),
  ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
});

test('changing only the case of the root owner UUID preserves the delegation without an end audit or notification', async () => {
  const row = await api().delegation.create(grant);
  await expect(
    api(manager).scope.changeRootOwner({
      id: scope.id,
      newOwnerId: root.userId.toUpperCase(),
      expectedVersion: scope.version,
      reason: '虚构负责人核对',
    }),
  ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  expect(await api(delegate).scope.get({ id: scope.id })).toMatchObject({
    rootOwnerId: root.userId,
    version: scope.version,
  });
  expect(
    await api(delegate).delegation.list({ scopeId: scope.id }),
  ).toMatchObject([
    { id: row.id, version: row.version, status: 'active', endedAt: null },
  ]);
  expect(await canApproveFor(scope.id)(db, delegate)).toBe('delegate');
  const history = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectId, row.id));
  expect(history.map((event) => event.action)).toEqual(['delegation.create']);
  expect(
    (await api(delegate).notification.list()).items.map((n) => n.kind),
  ).toEqual(['delegation_granted']);
});

test('changing the root owner ends the delegations of that scope with an audit', async () => {
  const active = await api().delegation.create(grant);
  const later = addDays(today, 1);
  const future = await api().delegation.create({
    ...grant,
    validFrom: later,
    validTo: later,
  });
  const other = await makeRelease(db, { rootOwnerId: root.userId });
  await api().delegation.create({ ...grant, scopeId: other.id });
  await api(manager).scope.changeRootOwner({
    id: scope.id,
    newOwnerId: manager.userId,
    expectedVersion: 1,
    reason: '虚构移交',
  });
  for (const row of [active, future]) {
    const history = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, row.id));
    expect(history.filter((e) => e.action === 'delegation.end')).toMatchObject([
      {
        actingAs: 'team_manager',
        before: { endedAt: null, version: 1 },
        after: { endedAt: expect.any(String), version: 2 },
        reason: expect.any(String),
      },
    ]);
  }
  expect(
    await api(manager).delegation.list({ scopeId: scope.id }),
  ).toMatchObject([{ status: 'ended' }, { status: 'ended' }]);
  await expect(api(delegate).scope.get({ id: scope.id })).rejects.toMatchObject(
    {
      cause: { code: 'INACCESSIBLE' },
    },
  );
  expect(
    await api(delegate).delegation.list({ scopeId: other.id }),
  ).toMatchObject([{ status: 'active' }]);
  expect(
    (await api(delegate).notification.list()).items.filter(
      (n) => n.kind === 'delegation_ended',
    ),
  ).toMatchObject([{ objectId: scope.id }, { objectId: scope.id }]);
});

test('marking the delegate departed ends their delegations', async () => {
  const first = await api().delegation.create(grant);
  const release = await makeRelease(db, { rootOwnerId: root.userId });
  const second = await api().delegation.create({
    ...grant,
    scopeId: release.id,
  });
  const own = await makeProject(db, { rootOwnerId: delegate.userId });
  await api(delegate).delegation.create({
    ...grant,
    scopeId: own.id,
    delegateId: root.userId,
  });
  await api(manager).org.markDeparted({
    userId: delegate.userId,
    expectedVersion: 1,
    transfers: { workItemsTo: root.userId, risksTo: root.userId },
    reason: '虚构离职',
  });
  for (const [id, scopeId] of [
    [first.id, scope.id],
    [second.id, release.id],
  ] as const) {
    expect(await api().delegation.list({ scopeId })).toMatchObject([
      { id, status: 'ended', endReason: expect.any(String) },
    ]);
    const history = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, id));
    expect(history.filter((e) => e.action === 'delegation.end')).toMatchObject([
      {
        actingAs: 'team_manager',
        before: { version: 1 },
        after: { version: 2 },
      },
    ]);
  }
  expect(await api().delegation.list({ scopeId: own.id })).toMatchObject([
    { status: 'active' },
  ]);
  const inbox = await db
    .select()
    .from(notifications)
    .where(eq(notifications.recipientId, delegate.userId));
  expect(inbox.filter((n) => n.kind === 'delegation_ended')).toEqual([]);
});

test('bad windows, self delegation, overlapping duplicates and finished scopes are rejected', async () => {
  const departed = await makeUser(db, { status: 'departed' });
  await expect(
    api(admin).delegation.create({ ...grant, delegateId: departed.userId }),
  ).rejects.toMatchObject({ cause: { code: 'INVALID_OWNER' } });
  const later = addDays(today, 1);
  for (const input of [
    { ...grant, validFrom: later },
    { ...grant, delegateId: root.userId.toUpperCase() },
  ])
    await expect(api(admin).delegation.create(input)).rejects.toMatchObject({
      cause: { code: 'VALIDATION' },
    });
  const concurrent = await Promise.allSettled([
    api().delegation.create(grant),
    api().delegation.create({ ...grant, validTo: later }),
  ]);
  expect(concurrent.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(concurrent.find((r) => r.status === 'rejected')).toMatchObject({
    reason: { cause: { code: 'VALIDATION' } },
  });
  for (const status of ['closed', 'cancelled'] as const) {
    const release = await makeRelease(db, { rootOwnerId: root.userId });
    const row = await api().delegation.create({
      ...grant,
      scopeId: release.id,
    });
    await db.update(scopes).set({ status }).where(eq(scopes.id, release.id));
    await expect(
      api(admin).delegation.create({
        ...grant,
        delegateId: manager.userId,
        scopeId: release.id,
      }),
    ).rejects.toMatchObject({ cause: { code: 'INVALID_STATE' } });
    await api().delegation.end({ id: row.id, expectedVersion: row.version });
    expect(await api().delegation.list({ scopeId: release.id })).toMatchObject([
      { status: 'ended' },
    ]);
  }
});

test('the delegation service compares UUID values for self delegation and overlapping windows', async () => {
  // 直接调用服务，避免路由预先转小写掩盖业务校验的问题。
  await expect(
    createDelegation(db, admin, {
      ...grant,
      delegateId: root.userId.toUpperCase(),
    }),
  ).rejects.toMatchObject({ code: 'VALIDATION' });
  await api().delegation.create(grant);
  await expect(
    createDelegation(db, root, {
      ...grant,
      scopeId: scope.id.toUpperCase(),
      delegateId: delegate.userId.toUpperCase(),
    }),
  ).rejects.toMatchObject({ code: 'VALIDATION' });
  expect(await api().delegation.list({ scopeId: scope.id })).toMatchObject([
    { ...grant, status: 'active' },
  ]);
});

test('only the root owner or an admin creates and ends delegations', async () => {
  const row = await api().delegation.create(grant);
  const end = { id: row.id, expectedVersion: row.version };
  for (const actor of [manager, delegate]) {
    await expect(api(actor).delegation.create(grant)).rejects.toMatchObject({
      cause: { code: 'INACCESSIBLE' },
    });
    await expect(api(actor).delegation.end(end)).rejects.toMatchObject({
      cause: { code: 'INACCESSIBLE' },
    });
  }
  await expect(
    api(admin).delegation.list({ scopeId: randomUUID() }),
  ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
  await expect(
    api(admin).delegation.end({ ...end, expectedVersion: 9 }),
  ).rejects.toMatchObject({ cause: { code: 'STALE_VERSION' } });
  const caller = api(admin, randomUUID());
  expect(await caller.delegation.end(end)).toEqual(
    await caller.delegation.end(end),
  );
  expect(
    await api(manager).delegation.list({ scopeId: scope.id }),
  ).toMatchObject([{ status: 'ended', version: 2 }]);
});
