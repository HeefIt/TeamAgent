import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';
import { nextWorkday } from '../../src/core/calendar.js';
import { runCommand } from '../../src/core/command.js';
import { buildServer } from '../../src/core/http.js';
import { auditEvents, notifications } from '../../src/core/schema.js';
import { refreshScopeAlerts } from '../../src/modules/alerts/ruleJob.js';
import {
  alertReceipts,
  alerts,
  riskEscalations,
} from '../../src/modules/alerts/schema.js';
import { sessions } from '../../src/modules/auth/schema.js';
import { tokenHash } from '../../src/modules/auth/service.js';
import { riskItems } from '../../src/modules/risks/schema.js';
import { scopes } from '../../src/modules/scopes/schema.js';
import {
  workItemCollaborators,
  workItems,
} from '../../src/modules/workitems/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';

async function fixture(scopeId?: string) {
  const db = testDb();
  const root = await makeUser(db, {
    mustChangePassword: false,
    displayName: '虚构登记人',
  });
  const handler = await makeUser(db, { mustChangePassword: false });
  const scope = await makeProject(db, {
    id: scopeId,
    rootOwnerId: root.userId,
  });
  const item = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: root.userId,
  });
  const [alert] = await db
    .insert(alerts)
    .values({
      origin: 'rule',
      scenario: 'dependency_stalled',
      objectId: item.id,
      scopeId: scope.id,
      state: 'open',
      baseLevel: 'L2',
      level: 'L2',
    })
    .returning();
  if (!alert) throw new Error('缺少测试告警');
  const risk = {
    kind: 'blocker' as const,
    title: '虚构登记事项',
    impact: '影响集成测试',
    level: 'L2' as const,
    handlerId: handler.userId,
    response: '排查依赖',
    links: [{ workItemId: item.id, scopeId: scope.id }],
  };
  return {
    db,
    root,
    handler,
    item,
    api: callerFor(db, root),
    input: { id: alert.id, expectedVersion: 1, risk },
  };
}

test.each(['receipt only', 'stale version', 'current version'] as const)(
  'register returns identical client errors for unreadable and absent link scopes (%s)',
  async (mode) => {
    const f = await fixture();
    const reader =
      mode === 'receipt only'
        ? await makeUser(f.db, { mustChangePassword: false })
        : f.root;
    if (mode === 'receipt only')
      await f.db.insert(alertReceipts).values({
        alertId: f.input.id,
        userId: reader.userId,
        levelSent: 'L3',
        notifiedAt: new Date(),
      });
    const secret = await makeProject(f.db, { rootOwnerId: f.handler.userId });
    const item = await makeWorkItem(f.db, {
      scopeId: secret.id,
      ownerId: f.handler.userId,
    });
    const token = randomUUID();
    await f.db.insert(sessions).values({
      userId: reader.userId,
      tokenHash: tokenHash(token),
      expiresAt: new Date(Date.now() + 60_000),
    });
    const server = buildServer(f.db);
    try {
      const send = async (scopeId: string) => {
        const res = await server.inject({
          method: 'POST',
          url: '/trpc/alert.register',
          headers: { 'x-teamhub-csrf': '1' },
          cookies: { teamhub_session: token },
          payload: {
            ...f.input,
            expectedVersion: mode === 'stale version' ? 2 : 1,
            risk: {
              ...f.input.risk,
              links: [...f.input.risk.links, { workItemId: item.id, scopeId }],
            },
          },
        });
        const { message, data } = res.json().error;
        return {
          http: res.statusCode,
          code: data.code,
          appCode: data.appCode,
          message,
        };
      };
      const expected = {
        http: 403,
        code: 'FORBIDDEN',
        appCode: 'INACCESSIBLE',
        message: '无权访问或对象不存在',
      };
      expect([await send(secret.id), await send(randomUUID())]).toEqual([
        expected,
        expected,
      ]);
    } finally {
      await server.close();
    }
  },
);

async function waitForScopeLock(pid: number) {
  await vi.waitUntil(
    async () => {
      const waiting = await testDb().execute(
        sql`select 1 from pg_stat_activity where datname=current_database() and ${pid}::int=any(pg_blocking_pids(pid))`,
      );
      return waiting.rows.length > 0;
    },
    { timeout: 5000, interval: 10 },
  );
}

test.each(['handed over', 'removed'] as const)(
  'register conceals a link scope %s after preflight',
  async (change) => {
    // 让登记先锁住告警范围，再等待测试持有的关联范围锁。
    const [alertScopeId, linkedScopeId] = [randomUUID(), randomUUID()].sort();
    const f = await fixture(alertScopeId);
    const linked = await makeProject(f.db, {
      id: linkedScopeId,
      rootOwnerId: f.root.userId,
    });
    const item = await makeWorkItem(f.db, {
      scopeId: linked.id,
      ownerId: f.handler.userId,
    });
    const moveTo =
      change === 'removed'
        ? await makeProject(f.db, { rootOwnerId: f.root.userId })
        : undefined;
    const input = {
      ...f.input,
      expectedVersion: 2,
      risk: {
        ...f.input.risk,
        links: [{ scopeId: linked.id, workItemId: item.id }],
      },
    };
    const { pending } = await f.db.transaction(async (tx) => {
      const [blocker] = await tx
        .select({ pid: sql<number>`pg_backend_pid()` })
        .from(scopes)
        .where(eq(scopes.id, linked.id))
        .for('update');
      expect.assert(blocker);
      const pending = Promise.allSettled([f.api.alert.register(input)]);
      await waitForScopeLock(blocker.pid);
      if (moveTo) {
        // 外键检查只需锁这次登记未涉及的项目。
        await tx
          .update(workItems)
          .set({ scopeId: moveTo.id })
          .where(eq(workItems.id, item.id));
        await tx.delete(scopes).where(eq(scopes.id, linked.id));
      } else {
        await tx
          .update(scopes)
          .set({ rootOwnerId: f.handler.userId })
          .where(eq(scopes.id, linked.id));
      }
      return { pending };
    });
    expect(await pending).toMatchObject([
      {
        status: 'rejected',
        reason: {
          code: 'FORBIDDEN',
          message: '无权访问或对象不存在',
          cause: { code: 'INACCESSIBLE' },
        },
      },
    ]);
  },
);

test('registration waits for a rule refresh at the scope and checks the refreshed alert version', async () => {
  const f = await fixture();
  const date = await nextWorkday(f.db, '2026-12-05');
  await f.db
    .update(scopes)
    .set({ status: 'active' })
    .where(eq(scopes.id, f.item.scopeId));
  let registration:
    | Promise<PromiseSettledResult<{ riskItemId: string }>[]>
    | undefined;
  try {
    await runCommand(
      f.db,
      { name: 'test.refresh', actor: f.root, input: { date } },
      async (c) => {
        const [blocker] = await c.tx
          .select({ pid: sql<number>`pg_backend_pid()` })
          .from(scopes)
          .where(eq(scopes.id, f.item.scopeId))
          .for('share');
        expect.assert(blocker);
        registration = Promise.allSettled([f.api.alert.register(f.input)]);
        await waitForScopeLock(blocker.pid);
        // 测试告警已无未满足的依赖，真实刷新会解除它并递增版本。
        await refreshScopeAlerts(c, f.item.scopeId, date);
      },
    );
  } finally {
    await registration;
  }
  expect(await registration).toMatchObject([
    { status: 'rejected', reason: { cause: { code: 'STALE_VERSION' } } },
  ]);
  expect(await f.api.alert.get({ id: f.input.id })).toMatchObject({
    state: 'resolved',
    version: 2,
    risk: null,
  });
  expect(
    await f.db
      .select()
      .from(riskItems)
      .where(eq(riskItems.sourceId, f.input.id)),
  ).toHaveLength(0);
});

test('registering creates a risk with source agent_alert, marks the alert registered, and a second register fails', async () => {
  const f = await fixture();
  const { riskItemId } = await f.api.alert.register(f.input);
  const [risk] = await f.db
    .select()
    .from(riskItems)
    .where(eq(riskItems.id, riskItemId));
  expect(risk).toMatchObject({
    source: 'agent_alert',
    sourceId: f.input.id,
    handlerId: f.handler.userId,
  });
  expect(await f.api.alert.get({ id: f.input.id })).toMatchObject({
    state: 'registered',
    version: 2,
    risk: { id: riskItemId, status: 'open' },
  });
  await expect(
    f.api.alert.register({ ...f.input, expectedVersion: 2 }),
  ).rejects.toMatchObject({
    cause: { code: 'INVALID_STATE', message: '这条告警已经登记过' },
  });
  const events = await f.db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectId, f.input.id));
  expect(events).toMatchObject([
    {
      actorId: f.root.userId,
      action: 'alert.register',
      before: { state: 'open' },
      after: { state: 'registered' },
    },
  ]);
  expect(JSON.stringify(events)).not.toContain(f.input.risk.title);
});

test('register and markFalseAlarm with a stale expectedVersion get STALE_VERSION', async () => {
  const f = await fixture();
  await expect(
    f.api.alert.register({ ...f.input, expectedVersion: 2 }),
  ).rejects.toMatchObject({ cause: { code: 'STALE_VERSION' } });
  await expect(
    f.api.alert.markFalseAlarm({
      id: f.input.id,
      expectedVersion: 2,
      reason: '已调查',
    }),
  ).rejects.toMatchObject({ cause: { code: 'STALE_VERSION' } });
  expect(
    await f.db
      .select()
      .from(riskItems)
      .where(eq(riskItems.sourceId, f.input.id)),
  ).toHaveLength(0);
});

test('two concurrent registrations commit exactly one risk and the winning key can replay', async () => {
  const f = await fixture();
  const calls = ['确认甲', '确认乙'].map(
    (key) => callerFor(f.db, f.root, key).alert,
  );
  const results = await Promise.allSettled(
    calls.map((api) => api.register(f.input)),
  );
  expect(results.filter((r) => r.status === 'rejected')).toMatchObject([
    { reason: { cause: { code: 'INVALID_STATE' } } },
  ]);
  const [risk] = await f.db
    .select()
    .from(riskItems)
    .where(eq(riskItems.sourceId, f.input.id));
  expect(results.filter((r) => r.status === 'fulfilled')).toEqual([
    { status: 'fulfilled', value: { riskItemId: risk?.id } },
  ]);
  const winner = calls[results.findIndex((r) => r.status === 'fulfilled')];
  expect(await winner?.register(f.input)).toEqual({ riskItemId: risk?.id });
});

test('the level notification of a registered risk skips users who already got the alert at that level or higher and still notifies a new handler', async () => {
  const f = await fixture();
  const equal = await makeUser(f.db);
  const lower = await makeUser(f.db);
  const capped = await makeUser(f.db);
  await f.db.insert(workItemCollaborators).values(
    [equal, lower, capped].map((a) => ({
      workItemId: f.item.id,
      userId: a.userId,
    })),
  );
  await f.db.insert(alertReceipts).values(
    [
      { userId: f.root.userId, levelSent: 'L3' as const },
      { userId: equal.userId, levelSent: 'L2' as const },
      { userId: capped.userId, levelSent: 'L2' as const, capped: true },
      { userId: lower.userId, levelSent: 'L1' as const },
    ].map((r) => ({ ...r, alertId: f.input.id, notifiedAt: new Date() })),
  );
  const { riskItemId } = await f.api.alert.register(f.input);
  const rows = await f.db
    .select()
    .from(notifications)
    .where(
      and(
        eq(notifications.objectId, riskItemId),
        eq(notifications.kind, 'risk.level'),
      ),
    );
  expect(new Set(rows.map((r) => r.recipientId))).toEqual(
    new Set([lower.userId, capped.userId, f.handler.userId]),
  );
});

test('risk.get reports whether the reader can open the source alert and shows the escalation history', async () => {
  const f = await fixture();
  const { riskItemId } = await f.api.alert.register(f.input);
  const createdAt = new Date('2026-12-06T10:00:00+08:00');
  await f.db
    .insert(riskEscalations)
    .values({ riskItemId, level: 'L2', reason: 'impact', createdAt });
  expect(await f.api.risk.get({ id: riskItemId })).toMatchObject({
    fromAlert: {
      id: f.input.id,
      registeredByName: '虚构登记人',
      canOpen: true,
    },
    escalations: [
      { level: 'L2', reason: 'impact', createdAt: createdAt.toISOString() },
    ],
  });
  const handler = callerFor(f.db, f.handler);
  await expect(handler.alert.get({ id: f.input.id })).rejects.toMatchObject({
    cause: { code: 'INACCESSIBLE' },
  });
  expect((await handler.risk.get({ id: riskItemId })).fromAlert).toEqual({
    id: f.input.id,
    registeredByName: '虚构登记人',
    canOpen: false,
  });
  await f.db.insert(alertReceipts).values({
    alertId: f.input.id,
    userId: f.handler.userId,
    levelSent: 'L2',
    notifiedAt: createdAt,
  });
  await expect(handler.alert.get({ id: f.input.id })).resolves.toMatchObject({
    id: f.input.id,
  });
  expect((await handler.risk.get({ id: riskItemId })).fromAlert?.canOpen).toBe(
    true,
  );
});
