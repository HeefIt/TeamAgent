import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { and, eq, inArray, ne } from 'drizzle-orm';
import { beforeEach, expect, test } from 'vitest';
import type { Actor } from '../../src/core/authz.js';
import { buildServer } from '../../src/core/http.js';
import { auditEvents, notifications } from '../../src/core/schema.js';
import { sessions, userRoles } from '../../src/modules/auth/schema.js';
import { SESSION_COOKIE, tokenHash } from '../../src/modules/auth/service.js';
import { groups, users } from '../../src/modules/org/schema.js';
import { markDeparted } from '../../src/modules/org/service.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
import { scopeMembers, scopes } from '../../src/modules/scopes/schema.js';
import { changeRootOwner } from '../../src/modules/scopes/service.js';
import {
  workItemCollaborators,
  workItems,
} from '../../src/modules/workitems/schema.js';
import { changeAcceptanceOwner } from '../../src/modules/workitems/service.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import {
  makeProject,
  makeRelease,
  makeUser,
  makeWorkItem,
} from '../helpers/factory.js';

let f: Awaited<ReturnType<typeof fixture>>;
async function fixture() {
  const db = testDb();
  const member = () => makeUser(db, { mustChangePassword: false });
  const root = await member();
  const lead = await member();
  const user = await makeUser(db, {
    displayName: '虚构原作者',
    mustChangePassword: false,
  });
  const next = await member();
  const other = await member();
  const manager = await makeUser(db, {
    roles: ['team_manager'],
    mustChangePassword: false,
  });
  const admin = await makeUser(db, {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  });
  const [group] = await db
    .insert(groups)
    .values({ name: `虚构移交组-${randomUUID()}`, leaderId: lead.userId })
    .returning();
  if (!group) throw new Error('未创建小组');
  await db
    .update(users)
    .set({ groupId: group.id })
    .where(eq(users.id, user.userId));
  const scope = await makeProject(db, { rootOwnerId: root.userId });
  const item = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: user.userId,
  });
  const milestone = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: user.userId,
    type: 'milestone',
    acceptanceOwnerId: user.userId,
  });
  const api = (actor: Actor = admin, key?: string) => callerFor(db, actor, key);
  const departure = () => ({
    userId: user.userId,
    expectedVersion: 1,
    transfers: { workItemsTo: next.userId, risksTo: other.userId },
    reason: '虚构离职移交原因',
  });
  return {
    db,
    root,
    lead,
    user,
    next,
    other,
    manager,
    admin,
    group,
    scope,
    item,
    milestone,
    api,
    departure,
  };
}
beforeEach(async () => {
  f = await fixture();
});
async function denied(p: Promise<unknown>) {
  await expect(p).rejects.toMatchObject({
    code: 'FORBIDDEN',
    cause: { code: 'INACCESSIBLE' },
  });
}

test('root owner can be changed by current root owner, team manager or admin only', async () => {
  for (const actor of [f.other, f.lead, f.user]) {
    await denied(
      f.api(actor).scope.changeRootOwner({
        id: f.scope.id,
        expectedVersion: f.scope.version,
        newOwnerId: f.next.userId,
        reason: '调整',
      }),
    );
  }
  await expect(
    f.api().scope.changeRootOwner({
      id: f.scope.id,
      expectedVersion: f.scope.version,
      newOwnerId: f.next.userId,
      reason: ' ',
    }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  for (const actor of [f.root, f.manager, f.admin]) {
    const scope = await makeProject(f.db, { rootOwnerId: f.root.userId });
    await f.api(actor).scope.changeRootOwner({
      id: scope.id,
      expectedVersion: scope.version,
      newOwnerId: f.next.userId,
      reason: '调整',
    });
    expect(
      await f.db.select().from(scopes).where(eq(scopes.id, scope.id)),
    ).toMatchObject([{ rootOwnerId: f.next.userId, version: 2 }]);
  }
  await denied(
    f.api().scope.changeRootOwner({
      id: randomUUID(),
      expectedVersion: 1,
      newOwnerId: f.next.userId,
      reason: '调整',
    }),
  );
});

test('acceptance owner can be changed by root owner or admin only', async () => {
  for (const actor of [f.lead, f.manager, f.user, f.other]) {
    await denied(
      f.api(actor).workItem.changeAcceptanceOwner({
        id: f.milestone.id,
        expectedVersion: f.milestone.version,
        newOwnerId: f.next.userId,
        reason: '调整',
      }),
    );
  }
  let expectedVersion = f.milestone.version;
  for (const actor of [f.root, f.admin]) {
    await f.api(actor).workItem.changeAcceptanceOwner({
      id: f.milestone.id,
      expectedVersion: expectedVersion++,
      newOwnerId: actor.userId,
      reason: '调整',
    });
  }
  await expect(
    f.api().workItem.changeAcceptanceOwner({
      id: f.item.id,
      expectedVersion: f.item.version,
      newOwnerId: f.next.userId,
      reason: '调整',
    }),
  ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  await expect(
    f.api().workItem.changeAcceptanceOwner({
      id: f.milestone.id,
      expectedVersion,
      newOwnerId: f.next.userId,
      reason: '',
    }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await denied(
    f.api().workItem.changeAcceptanceOwner({
      id: randomUUID(),
      expectedVersion: 1,
      newOwnerId: f.next.userId,
      reason: '调整',
    }),
  );
});

test('the new owner is notified and the change is audited with old and new', async () => {
  const rootInput = {
    id: f.scope.id,
    expectedVersion: f.scope.version,
    newOwnerId: f.next.userId,
    reason: '虚构根负责人调整',
  };
  const acceptanceInput = {
    id: f.milestone.id,
    expectedVersion: f.milestone.version,
    newOwnerId: f.next.userId,
    reason: '虚构验收负责人调整',
  };
  await f.api(f.admin, 'root-once').scope.changeRootOwner(rootInput);
  await f.api(f.admin, 'root-once').scope.changeRootOwner(rootInput);
  await f
    .api(f.admin, 'acceptance-once')
    .workItem.changeAcceptanceOwner(acceptanceInput);
  await f
    .api(f.admin, 'acceptance-once')
    .workItem.changeAcceptanceOwner(acceptanceInput);
  const events = await f.db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.actorId, f.admin.userId));
  expect(events).toHaveLength(2);
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        action: 'scope.changeRootOwner',
        actingAs: 'admin',
        reason: rootInput.reason,
        before: expect.objectContaining({ rootOwnerId: f.root.userId }),
        after: expect.objectContaining({ rootOwnerId: f.next.userId }),
      }),
      expect.objectContaining({
        action: 'workItem.changeAcceptanceOwner',
        actingAs: 'admin',
        reason: acceptanceInput.reason,
        before: expect.objectContaining({ acceptanceOwnerId: f.user.userId }),
        after: expect.objectContaining({ acceptanceOwnerId: f.next.userId }),
      }),
    ]),
  );
  const notices = await f.db
    .select()
    .from(notifications)
    .where(eq(notifications.recipientId, f.next.userId));
  expect(notices).toHaveLength(2);
  expect(notices.map((n) => n.objectId).sort()).toEqual(
    [f.scope.id, f.milestone.id].sort(),
  );
});

test('a departed user cannot be the new owner', async () => {
  const departed = await makeUser(f.db, { status: 'departed' });
  for (const newOwnerId of [departed.userId, randomUUID()]) {
    await expect(
      f.api().scope.changeRootOwner({
        id: f.scope.id,
        expectedVersion: f.scope.version,
        newOwnerId,
        reason: '调整',
      }),
    ).rejects.toMatchObject({ cause: { code: 'INVALID_OWNER' } });
    await expect(
      f.api().workItem.changeAcceptanceOwner({
        id: f.milestone.id,
        expectedVersion: f.milestone.version,
        newOwnerId,
        reason: '调整',
      }),
    ).rejects.toMatchObject({ cause: { code: 'INVALID_OWNER' } });
    await expect(
      f.api().org.markDeparted({
        ...f.departure(),
        transfers: { workItemsTo: newOwnerId, risksTo: f.next.userId },
      }),
    ).rejects.toMatchObject({ cause: { code: 'INVALID_OWNER' } });
    await expect(
      f.api().org.markDeparted({
        ...f.departure(),
        transfers: { workItemsTo: f.next.userId, risksTo: newOwnerId },
      }),
    ).rejects.toMatchObject({ cause: { code: 'INVALID_OWNER' } });
  }
  await expect(
    f.api().org.markDeparted({
      ...f.departure(),
      transfers: { workItemsTo: f.user.userId, risksTo: f.next.userId },
    }),
  ).rejects.toMatchObject({ cause: { code: 'INVALID_OWNER' } });
  expect(
    await f.db.select().from(users).where(eq(users.id, f.user.userId)),
  ).toMatchObject([{ status: 'active', version: 1 }]);
});

test('departure revokes sessions immediately', async () => {
  const token = randomUUID();
  await f.db.insert(sessions).values(
    [token, randomUUID()].map((value) => ({
      userId: f.user.userId,
      tokenHash: tokenHash(value),
      expiresAt: new Date(Date.now() + 600_000),
    })),
  );
  const server = buildServer(f.db);
  const authedRequest = {
    method: 'GET' as const,
    url: '/trpc/auth.me',
    headers: { cookie: `${SESSION_COOKIE}=${token}` },
  };
  try {
    expect((await server.inject(authedRequest)).statusCode).toBe(200);
    for (const [path, input] of [
      ['scope.changeRootOwner', { id: f.scope.id, newOwnerId: f.next.userId }],
      [
        'workItem.changeAcceptanceOwner',
        { id: f.milestone.id, newOwnerId: f.next.userId },
      ],
      [
        'org.markDeparted',
        { userId: f.user.userId, transfers: f.departure().transfers },
      ],
    ] as const) {
      const invalid = await server.inject({
        method: 'POST',
        url: `/trpc/${path}`,
        headers: { ...authedRequest.headers, 'x-teamhub-csrf': '1' },
        payload: { ...input, expectedVersion: 1 },
      });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json().error.data.appCode).toBe('VALIDATION');
    }
    await f.api(f.lead).org.markDeparted(f.departure());
    const res = await server.inject(authedRequest);
    expect(res.statusCode).toBe(401);
    const revoked = await f.db
      .select()
      .from(sessions)
      .where(eq(sessions.userId, f.user.userId));
    expect(revoked).toHaveLength(2);
    expect(revoked.every((s) => s.revokedAt !== null)).toBe(true);
    await expect(
      f.api(f.user).workItem.setStatus({
        id: f.item.id,
        expectedVersion: 1,
        status: 'done',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  } finally {
    await server.close();
  }
});

test('nobody can mark themself departed through being their own direct lead', async () => {
  await f.db
    .update(users)
    .set({ groupId: f.group.id })
    .where(eq(users.id, f.lead.userId));
  for (const actor of [f.lead, f.manager, f.admin]) {
    const api = f.api(actor).org;
    await denied(api.markDeparted({ ...f.departure(), userId: actor.userId }));
    const page = await api.listUsers({ id: actor.userId });
    expect(page.items).toMatchObject([
      { status: 'active', canMarkDeparted: false },
    ]);
  }
});

test('direct lead, team manager and admin can mark departure; others cannot', async () => {
  for (const actor of [f.user, f.other, f.root])
    await denied(f.api(actor).org.markDeparted(f.departure()));
  for (const actor of [f.lead, f.manager, f.admin]) {
    const target = await makeUser(f.db, { groupId: f.group.id });
    await f
      .api(actor)
      .org.markDeparted({ ...f.departure(), userId: target.userId });
  }
  await denied(
    f.api().org.markDeparted({ ...f.departure(), userId: randomUUID() }),
  );
  await expect(
    f.api().org.markDeparted({ ...f.departure(), reason: '' }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test('unfinished items and open risks move to the chosen people; finished ones do not', async () => {
  const release = await makeRelease(f.db, { rootOwnerId: f.root.userId });
  const doing = await makeWorkItem(f.db, {
    scopeId: release.id,
    ownerId: f.user.userId,
    status: 'in_progress',
  });
  const done = await makeWorkItem(f.db, {
    scopeId: f.scope.id,
    ownerId: f.user.userId,
    status: 'done',
    doneAt: new Date(),
  });
  const cancelled = await makeWorkItem(f.db, {
    scopeId: f.scope.id,
    ownerId: f.user.userId,
    status: 'cancelled',
    cancelReason: '虚构取消',
  });
  await f.db
    .insert(workItemCollaborators)
    .values({ workItemId: done.id, userId: f.user.userId });
  const risks = await f.db
    .insert(riskItems)
    .values([
      { title: '虚构开放风险', kind: 'risk', handlerId: f.user.userId },
      {
        title: '虚构暂缓事项',
        kind: 'issue',
        handlerId: f.user.userId,
        status: 'deferred',
        deferredUntil: '2026-12-01',
        deferredFrom: 'in_progress',
      },
      {
        title: '虚构已关闭风险',
        kind: 'risk',
        handlerId: f.user.userId,
        status: 'closed',
        closeResult: '已解决',
      },
    ])
    .returning();
  await f.db.insert(riskItemLinks).values(
    risks.flatMap((risk) => [
      { riskItemId: risk.id, scopeId: f.scope.id },
      { riskItemId: risk.id, workItemId: doing.id },
    ]),
  );
  const first = await f
    .api(f.lead, 'depart-once')
    .org.markDeparted(f.departure());
  expect(
    await f.api(f.lead, 'depart-once').org.markDeparted(f.departure()),
  ).toEqual(first);
  const items = await f.db
    .select()
    .from(workItems)
    .where(
      inArray(workItems.id, [
        f.item.id,
        f.milestone.id,
        doing.id,
        done.id,
        cancelled.id,
      ]),
    );
  for (const item of items) {
    expect(item.ownerId).toBe(
      ['done', 'cancelled'].includes(item.status)
        ? f.user.userId
        : f.next.userId,
    );
    expect(item.version).toBe(
      ['done', 'cancelled'].includes(item.status) ? 1 : 2,
    );
  }
  for (const before of risks) {
    const [after] = await f.db
      .select()
      .from(riskItems)
      .where(eq(riskItems.id, before.id));
    expect(after).toMatchObject({
      ...before,
      handlerId: before.status === 'closed' ? f.user.userId : f.other.userId,
      version: before.status === 'closed' ? 1 : 2,
      updatedAt: expect.any(Date),
    });
  }
  expect(await f.api(f.next).workItem.mine({})).toMatchObject({
    items: expect.arrayContaining([expect.objectContaining({ id: f.item.id })]),
  });
  const events = await f.db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.actorId, f.lead.userId));
  expect(events.filter((e) => e.action === 'org.markDeparted')).toHaveLength(1);
  expect(events.filter((e) => e.objectType === 'work_item')).toHaveLength(3);
  expect(events.filter((e) => e.objectType === 'risk_item')).toHaveLength(2);
  expect(
    events.every(
      (e) => e.actingAs === 'group_leader' && e.reason === f.departure().reason,
    ),
  ).toBe(true);
});

test('AT-20: a lead without the right cannot appoint the new acceptance owner; the root owner is notified', async () => {
  await f.api(f.lead).org.markDeparted(f.departure());
  expect(
    await f.db.select().from(workItems).where(eq(workItems.id, f.milestone.id)),
  ).toMatchObject([{ acceptanceOwnerId: f.user.userId }]);
  await denied(
    f.api(f.lead).workItem.changeAcceptanceOwner({
      id: f.milestone.id,
      expectedVersion: 2,
      newOwnerId: f.next.userId,
      reason: '移交',
    }),
  );
  expect(
    await f.db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.objectId, f.milestone.id),
          eq(notifications.recipientId, f.root.userId),
        ),
      ),
  ).toHaveLength(1);
  await f.api(f.root).workItem.changeAcceptanceOwner({
    id: f.milestone.id,
    expectedVersion: 2,
    newOwnerId: f.next.userId,
    reason: '离职后任命',
  });
});

test('a departing root owner notifies team managers and admins', async () => {
  const scope = await makeProject(f.db, { rootOwnerId: f.user.userId });
  const departedManager = await makeUser(f.db, {
    roles: ['team_manager'],
    status: 'departed',
  });
  await f.api(f.lead).org.markDeparted(f.departure());
  const notices = await f.db
    .select()
    .from(notifications)
    .where(eq(notifications.objectId, scope.id));
  expect(notices.map((n) => n.recipientId)).toEqual(
    expect.arrayContaining([f.manager.userId, f.admin.userId]),
  );
  expect(notices.map((n) => n.recipientId)).not.toEqual(
    expect.arrayContaining([departedManager.userId]),
  );
  expect(notices.map((n) => n.recipientId)).not.toContain(f.lead.userId);
  expect(
    await f.db.select().from(scopes).where(eq(scopes.id, scope.id)),
  ).toMatchObject([{ rootOwnerId: f.user.userId, version: 1 }]);
});

test('records keep their author after departure', async () => {
  const record = await f.api(f.user).record.create({
    workDate: '2026-11-01',
    workItemId: f.item.id,
    doneText: '虚构历史成果',
  });
  const before = await f.api().record.list({ ownerId: f.user.userId });
  await f.api().org.markDeparted(f.departure());
  const after = await f.api().record.list({ ownerId: f.user.userId });
  expect(after).toEqual(before);
  expect(after.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: record.id, ownerId: f.user.userId }),
    ]),
  );
  const authors = await f.api().org.listUsers({ search: '虚构原作者' });
  expect(authors.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: f.user.userId,
        displayName: '虚构原作者',
        status: 'departed',
      }),
    ]),
  );
});

test('the existing update route also notifies on acceptance changes and denies appointment by item owners', async () => {
  await denied(
    f.api(f.user).workItem.update({
      id: f.milestone.id,
      expectedVersion: 1,
      acceptanceOwnerId: f.next.userId,
      reason: '调整',
    }),
  );
  await f.api(f.root).workItem.update({
    id: f.milestone.id,
    expectedVersion: 1,
    acceptanceOwnerId: f.next.userId,
    reason: '调整',
  });
  expect(
    await f.db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.objectId, f.milestone.id),
          eq(notifications.recipientId, f.next.userId),
        ),
      ),
  ).toHaveLength(1);
});

async function waitForBlockedBy(pid: number) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = await f.db.$client.query<{ pid: number }>(
      `select pid from pg_stat_activity where datname = current_database()
       and wait_event_type = 'Lock' and $1::int = any(pg_blocking_pids(pid))`,
      [pid],
    );
    if (result.rows[0]) return result.rows[0].pid;
    await delay(10);
  }
  throw new Error('未观察到预期的数据库锁等待');
}

test('after revoking another admin, a manager can only depart the remaining admin once a replacement is active', async () => {
  const adminIds = f.db
    .select({ id: userRoles.userId })
    .from(userRoles)
    .where(eq(userRoles.role, 'admin'));
  const previous = await f.db
    .update(users)
    .set({ status: 'departed' })
    .where(
      and(
        inArray(users.id, adminIds),
        eq(users.status, 'active'),
        ne(users.id, f.admin.userId),
      ),
    )
    .returning({ id: users.id });
  try {
    await f.db
      .insert(userRoles)
      .values({ userId: f.user.userId, role: 'admin' });
    const revoked = await f.api(f.admin).org.updateRoles({
      userId: f.user.userId,
      roles: [],
      version: 1,
    });
    const depart = () =>
      f
        .api(f.manager)
        .org.markDeparted({ ...f.departure(), userId: f.admin.userId });
    await expect(depart()).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      cause: { code: 'INVALID_STATE', message: '至少要保留一名在职管理员' },
    });
    expect(
      (await f.api(f.manager).org.listUsers({ id: f.admin.userId })).items,
    ).toMatchObject([{ status: 'active', version: 1 }]);
    await f.api(f.admin).org.updateRoles({
      userId: f.user.userId,
      roles: ['admin'],
      version: revoked.version,
    });
    await depart();
    expect(
      (await f.api(f.manager).org.listUsers({ id: f.admin.userId })).items,
    ).toMatchObject([{ status: 'departed', version: 2 }]);
  } finally {
    if (previous.length)
      await f.db
        .update(users)
        .set({ status: 'active' })
        .where(
          inArray(
            users.id,
            previous.map(({ id }) => id),
          ),
        );
  }
});

test('admin role removal rechecks the other admin after a concurrent departure commits', async () => {
  const adminIds = f.db
    .select({ id: userRoles.userId })
    .from(userRoles)
    .where(eq(userRoles.role, 'admin'));
  await f.db
    .update(users)
    .set({ status: 'departed' })
    .where(and(inArray(users.id, adminIds), ne(users.id, f.admin.userId)));
  await f.db.insert(userRoles).values({ userId: f.user.userId, role: 'admin' });
  await f.db.insert(sessions).values({
    userId: f.admin.userId,
    tokenHash: tokenHash(randomUUID()),
    expiresAt: new Date(Date.now() + 600_000),
  });

  const gate = await f.db.$client.connect();
  const pending: Promise<PromiseSettledResult<unknown>[]>[] = [];
  try {
    await gate.query('begin');
    const { rows } = await gate.query<{ pid: number }>(
      'select pg_backend_pid() as pid',
    );
    // 离职已写入 status，在撤销会话处等待，其他事务此时仍可读到旧的在职状态。
    await gate.query('select id from sessions where user_id = $1 for update', [
      f.admin.userId,
    ]);
    const departure = Promise.allSettled([
      f
        .api(f.manager)
        .org.markDeparted({ ...f.departure(), userId: f.admin.userId }),
    ]);
    pending.push(departure);
    const departurePid = await waitForBlockedBy(rows[0]?.pid ?? 0);
    const removal = Promise.allSettled([
      f
        .api(f.admin)
        .org.updateRoles({ userId: f.user.userId, roles: [], version: 1 }),
    ]);
    pending.push(removal);
    await waitForBlockedBy(departurePid);
    await gate.query('commit');
    expect(await departure).toMatchObject([{ status: 'fulfilled' }]);
    expect(await removal).toMatchObject([
      {
        status: 'rejected',
        reason: {
          cause: { code: 'INVALID_STATE', message: '至少要保留一名在职管理员' },
        },
      },
    ]);
    expect(
      await f.db
        .select({ id: users.id })
        .from(users)
        .where(and(inArray(users.id, adminIds), eq(users.status, 'active'))),
    ).toEqual([{ id: f.user.userId }]);
  } finally {
    await gate.query('rollback');
    gate.release();
    await Promise.all(pending);
  }
});

test.each(['record', 'risk', 'workItem'] as const)(
  'controlled %s creation waits for departure scope locks before locking users',
  async (kind) => {
    await f.db.insert(scopeMembers).values({
      scopeId: f.scope.id,
      userId: f.user.userId,
    });
    const gate = await f.db.$client.connect();
    const pending: Promise<PromiseSettledResult<unknown>[]>[] = [];
    const title = `虚构离职并发-${randomUUID()}`;
    try {
      await gate.query('begin');
      const pid = (
        await gate.query<{ pid: number }>('select pg_backend_pid() as pid')
      ).rows[0]?.pid;
      if (!pid) throw new Error('未取得测试连接标识');
      // 离职已持有 scope 锁，在工作项行锁处暂停，尚未锁成员。
      await gate.query('select id from work_items where id = $1 for update', [
        f.item.id,
      ]);
      pending.push(
        Promise.allSettled([f.api(f.lead).org.markDeparted(f.departure())]),
      );
      const departurePid = await waitForBlockedBy(pid);
      pending.push(
        Promise.allSettled([
          kind === 'record'
            ? f.api(f.user).record.create({
                scopeId: f.scope.id,
                workDate: '2026-11-01',
                doneText: title,
              })
            : kind === 'risk'
              ? f.api(f.root).risk.create({
                  kind: 'issue',
                  title,
                  handlerId: f.user.userId,
                  links: [{ scopeId: f.scope.id }],
                })
              : f.api(f.root).workItem.create({
                  scopeId: f.scope.id,
                  type: 'task',
                  title,
                  ownerId: f.user.userId,
                }),
        ]),
      );
      await waitForBlockedBy(departurePid);
      await gate.query('commit');
      expect((await Promise.all(pending)).flat()).toMatchObject([
        { status: 'fulfilled' },
        { status: 'rejected', reason: { cause: { code: 'INVALID_OWNER' } } },
      ]);
      expect(
        await f.db.select().from(users).where(eq(users.id, f.user.userId)),
      ).toMatchObject([{ status: 'departed' }]);
      expect(
        await f.db.select().from(workItems).where(eq(workItems.id, f.item.id)),
      ).toMatchObject([{ ownerId: f.next.userId }]);
      expect(
        await f.db.select().from(workItems).where(eq(workItems.title, title)),
      ).toEqual([]);
      expect(
        await f.db.select().from(riskItems).where(eq(riskItems.title, title)),
      ).toEqual([]);
      expect(
        await f.db
          .select()
          .from(workRecords)
          .where(eq(workRecords.doneText, title)),
      ).toEqual([]);
    } finally {
      await gate.query('rollback');
      gate.release();
      await Promise.all(pending);
    }
  },
  20_000,
);

test('owner appointment rechecks current root authority after waiting for the scope lock', async () => {
  for (const kind of ['root', 'acceptance']) {
    const gate = await f.db.$client.connect();
    let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await gate.query('begin');
      const { rows } = await gate.query<{ pid: number }>(
        'select pg_backend_pid() as pid',
      );
      await gate.query('select id from scopes where id = $1 for update', [
        f.scope.id,
      ]);
      pending = Promise.allSettled([
        kind === 'root'
          ? f.api(f.root).scope.changeRootOwner({
              id: f.scope.id,
              expectedVersion: f.scope.version,
              newOwnerId: f.next.userId,
              reason: '虚构并发任命',
            })
          : f.api(f.root).workItem.changeAcceptanceOwner({
              id: f.milestone.id,
              expectedVersion: f.milestone.version,
              newOwnerId: f.next.userId,
              reason: '虚构并发任命',
            }),
      ]);
      await waitForBlockedBy(rows[0]?.pid ?? 0);
      await gate.query('update scopes set root_owner_id = $1 where id = $2', [
        f.other.userId,
        f.scope.id,
      ]);
      await gate.query('commit');
      expect(await pending).toMatchObject([
        {
          status: 'rejected',
          reason: { code: 'FORBIDDEN', cause: { code: 'INACCESSIBLE' } },
        },
      ]);
    } finally {
      await gate.query('rollback');
      gate.release();
      await pending;
    }
    await f.db
      .update(scopes)
      .set({ rootOwnerId: f.root.userId })
      .where(eq(scopes.id, f.scope.id));
  }
}, 20_000);

test('departure detects a work item moved to another scope while waiting and rolls back', async () => {
  const destination = await makeRelease(f.db, { rootOwnerId: f.root.userId });
  const gate = await f.db.$client.connect();
  let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
  try {
    await gate.query('begin');
    const { rows } = await gate.query<{ pid: number }>(
      'select pg_backend_pid() as pid',
    );
    await gate.query('select id from scopes where id = $1 for update', [
      f.scope.id,
    ]);
    pending = Promise.allSettled([
      f.api(f.lead).org.markDeparted(f.departure()),
    ]);
    await waitForBlockedBy(rows[0]?.pid ?? 0);
    await gate.query(
      'update work_items set scope_id = $1, version = version + 1 where id = $2',
      [destination.id, f.item.id],
    );
    await gate.query('commit');
    expect(await pending).toMatchObject([
      {
        status: 'rejected',
        reason: { code: 'CONFLICT', cause: { code: 'OPERATION_CONFLICT' } },
      },
    ]);
    expect(
      await f.db.select().from(users).where(eq(users.id, f.user.userId)),
    ).toMatchObject([{ status: 'active', version: 1 }]);
    expect(
      await f.db
        .select()
        .from(workItems)
        .where(eq(workItems.id, f.milestone.id)),
    ).toMatchObject([{ ownerId: f.user.userId, version: 1 }]);
    expect(
      await f.db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.actorId, f.lead.userId)),
    ).toHaveLength(0);
  } finally {
    await gate.query('rollback');
    gate.release();
    await pending;
  }
  await f.api(f.lead).org.markDeparted(f.departure());
  expect(
    await f.db.select().from(workItems).where(eq(workItems.id, f.item.id)),
  ).toMatchObject([{ scopeId: destination.id, ownerId: f.next.userId }]);
}, 20_000);

test('departure rechecks the direct lead and recipient active status after waiting for user locks', async () => {
  const newLead = await makeUser(f.db);
  for (const changed of ['lead', 'recipient']) {
    const gate = await f.db.$client.connect();
    let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await gate.query('begin');
      const { rows } = await gate.query<{ pid: number }>(
        'select pg_backend_pid() as pid',
      );
      await gate.query('select id from users where id = $1 for update', [
        f.next.userId,
      ]);
      pending = Promise.allSettled([
        f.api(f.lead).org.markDeparted(f.departure()),
      ]);
      await waitForBlockedBy(rows[0]?.pid ?? 0);
      if (changed === 'lead')
        await gate.query('update groups set leader_id = $1 where id = $2', [
          newLead.userId,
          f.group.id,
        ]);
      else
        await gate.query("update users set status = 'departed' where id = $1", [
          f.next.userId,
        ]);
      await gate.query('commit');
      expect(await pending).toMatchObject([
        {
          status: 'rejected',
          reason: {
            cause: {
              code: changed === 'lead' ? 'INACCESSIBLE' : 'INVALID_OWNER',
            },
          },
        },
      ]);
      expect(
        await f.db.select().from(users).where(eq(users.id, f.user.userId)),
      ).toMatchObject([{ status: 'active', version: 1 }]);
    } finally {
      await gate.query('rollback');
      gate.release();
      await pending;
    }
    await f.db
      .update(groups)
      .set({ leaderId: f.lead.userId })
      .where(eq(groups.id, f.group.id));
  }
}, 20_000);

test('member list exposes departure eligibility without extending profile visibility', async () => {
  for (const actor of [f.lead, f.manager, f.admin]) {
    expect(
      (await f.api(actor).org.listUsers({ id: f.user.userId })).items,
    ).toMatchObject([{ id: f.user.userId, canMarkDeparted: true }]);
  }
  for (const actor of [f.user, f.root, f.other]) {
    const list = await f.api(actor).org.listUsers({ id: f.user.userId });
    expect(list.items).toMatchObject([{ canMarkDeparted: false }]);
    if (actor !== f.user) expect(list.items[0]).not.toHaveProperty('domains');
  }
  await f.api(f.lead).org.markDeparted(f.departure());
  expect(
    (await f.api().org.listUsers({ id: f.user.userId })).items,
  ).toMatchObject([{ canMarkDeparted: false, status: 'departed' }]);
});

const versionedKinds = ['root', 'acceptance', 'departure'] as const;
type VersionedKind = (typeof versionedKinds)[number];
function versionedInput(kind: VersionedKind, expectedVersion = 1) {
  return kind === 'departure'
    ? { ...f.departure(), expectedVersion }
    : {
        id: kind === 'root' ? f.scope.id : f.milestone.id,
        newOwnerId: f.next.userId,
        reason: '虚构版本检查',
        expectedVersion,
      };
}
function versionedCommand(kind: VersionedKind, expectedVersion = 1) {
  const input = versionedInput(kind, expectedVersion);
  if ('userId' in input) return markDeparted(f.db, f.admin, input);
  return kind === 'root'
    ? changeRootOwner(f.db, f.admin, input)
    : changeAcceptanceOwner(f.db, f.admin, input);
}

test.each(versionedKinds)(
  '%s requires expectedVersion to be a positive integer',
  async (kind) => {
    const token = randomUUID();
    await f.db.insert(sessions).values({
      userId: f.admin.userId,
      tokenHash: tokenHash(token),
      expiresAt: new Date(Date.now() + 600_000),
    });
    const server = buildServer(f.db);
    const path =
      kind === 'root'
        ? 'scope.changeRootOwner'
        : kind === 'acceptance'
          ? 'workItem.changeAcceptanceOwner'
          : 'org.markDeparted';
    try {
      for (const expectedVersion of [undefined, 0, -1, 1.5, '1', null]) {
        const response = await server.inject({
          method: 'POST',
          url: `/trpc/${path}`,
          headers: {
            cookie: `${SESSION_COOKIE}=${token}`,
            'x-teamhub-csrf': '1',
          },
          payload: { ...versionedInput(kind), expectedVersion },
        });
        expect(response.statusCode).toBe(400);
        expect(response.json().error.data.appCode).toBe('VALIDATION');
      }
    } finally {
      await server.close();
    }
  },
);

test.each(versionedKinds)(
  '%s rejects a version changed during lock waiting without side effects',
  async (kind) => {
    const gate = await f.db.$client.connect();
    const [risk] = await f.db
      .insert(riskItems)
      .values({
        title: '虚构版本冲突风险',
        kind: 'risk',
        handlerId: f.user.userId,
      })
      .returning();
    if (!risk) throw new Error('未创建风险');
    await f.db.insert(sessions).values({
      userId: f.user.userId,
      tokenHash: tokenHash(randomUUID()),
      expiresAt: new Date(Date.now() + 600_000),
    });
    let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await gate.query('begin');
      const { rows } = await gate.query<{ pid: number }>(
        'select pg_backend_pid() as pid',
      );
      if (kind === 'root')
        await gate.query(
          'update scopes set version = version + 1 where id = $1',
          [f.scope.id],
        );
      else if (kind === 'acceptance')
        await gate.query(
          'update work_items set version = version + 1 where id = $1',
          [f.milestone.id],
        );
      else
        await gate.query(
          'update users set version = version + 1 where id = $1',
          [f.user.userId],
        );
      pending = Promise.allSettled([versionedCommand(kind)]);
      await waitForBlockedBy(rows[0]?.pid ?? 0);
      await gate.query('commit');
      expect(await pending).toMatchObject([
        { status: 'rejected', reason: { code: 'STALE_VERSION' } },
      ]);
      expect(
        await f.db.select().from(scopes).where(eq(scopes.id, f.scope.id)),
      ).toMatchObject([{ rootOwnerId: f.root.userId }]);
      expect(
        await f.db
          .select()
          .from(workItems)
          .where(eq(workItems.id, f.milestone.id)),
      ).toMatchObject([
        { ownerId: f.user.userId, acceptanceOwnerId: f.user.userId },
      ]);
      expect(
        await f.db.select().from(users).where(eq(users.id, f.user.userId)),
      ).toMatchObject([{ status: 'active' }]);
      expect(
        await f.db.select().from(riskItems).where(eq(riskItems.id, risk.id)),
      ).toMatchObject([{ handlerId: f.user.userId, version: 1 }]);
      expect(
        await f.db
          .select()
          .from(sessions)
          .where(eq(sessions.userId, f.user.userId)),
      ).toMatchObject([{ revokedAt: null }]);
      expect(
        await f.db
          .select()
          .from(auditEvents)
          .where(eq(auditEvents.actorId, f.admin.userId)),
      ).toHaveLength(0);
      expect(
        await f.db
          .select()
          .from(notifications)
          .where(
            inArray(notifications.objectId, [
              f.scope.id,
              f.milestone.id,
              f.item.id,
              risk.id,
            ]),
          ),
      ).toHaveLength(0);
    } finally {
      await gate.query('rollback');
      gate.release();
      await pending;
    }
    await versionedCommand(kind, 2);
  },
  20_000,
);

test.each(versionedKinds)(
  '%s accepts only one of two commands with the same editing-start version',
  async (kind) => {
    const outcomes = await Promise.allSettled([
      versionedCommand(kind),
      versionedCommand(kind),
    ]);
    expect(
      outcomes.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(
      outcomes.filter((result) => result.status === 'rejected'),
    ).toMatchObject([{ reason: { code: 'STALE_VERSION' } }]);
  },
);
