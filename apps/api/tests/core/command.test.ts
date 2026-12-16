import { randomUUID } from 'node:crypto';
import { and, eq, count as rowCount, sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { beforeEach, expect, test, vi } from 'vitest';
import type { AuditInput } from '../../src/core/audit.js';
import { type Actor, authorize } from '../../src/core/authz.js';
import { runCommand } from '../../src/core/command.js';
import type { Db } from '../../src/core/db.js';
import { AppError } from '../../src/core/errors.js';
import type { NotificationInput } from '../../src/core/notify.js';
import {
  auditEvents,
  commandReceipts,
  notifications,
} from '../../src/core/schema.js';
import { users } from '../../src/modules/org/schema.js';
import { testDb } from '../helpers/db.js';
import { expectAppError, makeUser } from '../helpers/factory.js';

let db: Db;
let actor: Actor;
let auditInput: AuditInput;
let note: NotificationInput;

beforeEach(async () => {
  db = testDb();
  actor = await makeUser(db);
  auditInput = {
    action: 'user.renamed',
    objectType: 'user',
    objectId: actor.userId,
    actingAs: 'self',
    before: { displayName: '虚构成员' },
    after: { displayName: '虚构新姓名' },
    reason: '虚构测试原因',
  };
  note = {
    recipientId: actor.userId,
    kind: 'test',
    title: '虚构通知',
    objectType: 'user',
    objectId: actor.userId,
    dedupeKey: 'test-note',
  };
});

async function count(database: Db, table: PgTable) {
  const [row] = await database.select({ n: rowCount() }).from(table);
  return row?.n;
}

test('failure rolls back business write, audit and notification', async () => {
  await expectAppError(
    runCommand(db, { name: 't', actor, input: {} }, async (c) => {
      await c.tx
        .update(users)
        .set({ displayName: '虚构新姓名' })
        .where(eq(users.id, actor.userId));
      await c.audit(auditInput);
      await c.notify([note]);
      throw new AppError('INVALID_STATE', 'x');
    }),
    'INVALID_STATE',
  );
  expect(await count(db, auditEvents)).toBe(0);
  expect(await count(db, notifications)).toBe(0);
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.id, actor.userId));
  expect(user?.displayName).toBe('虚构成员');
});

test('same key and same input returns the first result without running again', async () => {
  let runs = 0;
  const run = () =>
    runCommand(
      db,
      { name: 't', actor, key: 'k1', input: { a: 1 } },
      async (c) => {
        const n = ++runs;
        await c.tx.execute(sql`select pg_sleep(0.05)`);
        await c.audit(auditInput);
        await c.notify([note]);
        return { n };
      },
    );
  const [a, b] = await Promise.all([run(), run()]);
  expect(a).toEqual(b);
  expect(runs).toBe(1);
  expect(a).toEqual({ n: 1 });
  expect(await run()).toEqual(a);
  expect(runs).toBe(1);
  expect(
    await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.actorId, actor.userId)),
  ).toHaveLength(1);
  expect(
    await db
      .select()
      .from(notifications)
      .where(eq(notifications.recipientId, actor.userId)),
  ).toHaveLength(1);
  const receipts = await db
    .select()
    .from(commandReceipts)
    .where(eq(commandReceipts.scope, `t:${actor.userId}`));
  expect(receipts).toHaveLength(1);
  expect(receipts[0]).toMatchObject({
    key: 'k1',
    requestHash:
      '015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862',
    statusCode: 200,
    response: { n: 1 },
  });
});

test('same key with different input is rejected', async () => {
  await runCommand(
    db,
    { name: 't', actor, key: 'k2', input: { a: 1 } },
    async () => ({}),
  );
  await expectAppError(
    runCommand(
      db,
      { name: 't', actor, key: 'k2', input: { a: 2 } },
      async () => {
        throw new Error('冲突请求不应执行');
      },
    ),
    'IDEMPOTENCY_CONFLICT',
  );
});

test('duplicate dedupeKey for one recipient produces one notification', async () => {
  const other = await makeUser(db);
  await runCommand(db, { name: 't', actor, input: {} }, async (c) => {
    await c.audit(auditInput);
    await c.notify([]);
    await c.notify([note, note]);
    await c.notify([{ ...note, title: '不应覆盖原通知' }]);
    await c.notify([{ ...note, recipientId: other.userId }]);
  });
  const own = await db
    .select()
    .from(notifications)
    .where(eq(notifications.recipientId, actor.userId));
  expect(own).toHaveLength(1);
  expect(own[0]).toMatchObject(note);
  expect(
    await db
      .select()
      .from(notifications)
      .where(eq(notifications.recipientId, other.userId)),
  ).toHaveLength(1);
});

test('success commits business write, audit identity and notification together', async () => {
  const admin = await makeUser(db, { roles: ['admin'] });
  const result = await runCommand(
    db,
    { name: 't', actor: admin, input: {} },
    async (c) => {
      const actingAs = await authorize(c.tx, c.actor, async () => null);
      await c.tx
        .update(users)
        .set({ displayName: '虚构新姓名' })
        .where(eq(users.id, actor.userId));
      await c.audit({ ...auditInput, actingAs });
      await c.notify([note]);
      return { changed: true };
    },
  );
  expect(result).toEqual({ changed: true });
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.id, actor.userId));
  expect(user?.displayName).toBe('虚构新姓名');
  const events = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.actorId, admin.userId));
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    ...auditInput,
    actorId: admin.userId,
    actorType: 'user',
    actingAs: 'admin',
  });
  expect(
    await db
      .select()
      .from(notifications)
      .where(eq(notifications.recipientId, actor.userId)),
  ).toHaveLength(1);
});

test('failed keyed command leaves no receipt and can be retried', async () => {
  const options = { name: 't', actor, key: 'retry', input: {} };
  await expectAppError(
    runCommand(db, options, async (c) => {
      await c.audit(auditInput);
      await c.notify([note]);
      throw new AppError('INVALID_STATE', 'x');
    }),
    'INVALID_STATE',
  );
  expect(
    await db
      .select()
      .from(commandReceipts)
      .where(eq(commandReceipts.scope, `t:${actor.userId}`)),
  ).toEqual([]);
  expect(
    await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.actorId, actor.userId)),
  ).toEqual([]);
  expect(
    await db
      .select()
      .from(notifications)
      .where(eq(notifications.recipientId, actor.userId)),
  ).toEqual([]);
  expect(
    await runCommand(db, options, async (c) => {
      await c.audit(auditInput);
      await c.notify([note]);
      return { retried: true };
    }),
  ).toEqual({ retried: true });
});

test('notification failure rolls back business write and audit', async () => {
  await expect(
    runCommand(
      db,
      { name: 't', actor, key: 'bad-note', input: {} },
      async (c) => {
        await c.tx
          .update(users)
          .set({ displayName: '虚构新姓名' })
          .where(eq(users.id, actor.userId));
        await c.audit(auditInput);
        await c.notify([note, { ...note, recipientId: randomUUID() }]);
        return {};
      },
    ),
  ).rejects.toThrow();
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.id, actor.userId));
  expect(user?.displayName).toBe('虚构成员');
  expect(
    await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.actorId, actor.userId)),
  ).toEqual([]);
  expect(
    await db
      .select()
      .from(notifications)
      .where(eq(notifications.recipientId, actor.userId)),
  ).toEqual([]);
  expect(
    await db
      .select()
      .from(commandReceipts)
      .where(eq(commandReceipts.scope, `t:${actor.userId}`)),
  ).toEqual([]);
});

test('canonical JSON ignores nested object key order but preserves array order', async () => {
  const options = { name: 't', actor, key: 'canonical' };
  const first = { z: [{ b: 2, a: 1 }], a: { d: 4, c: 3 }, list: [1, 2] };
  const reordered = { list: [1, 2], a: { c: 3, d: 4 }, z: [{ a: 1, b: 2 }] };
  let runs = 0;
  const execute = async () => ({ n: ++runs });
  const result = await runCommand(db, { ...options, input: first }, execute);
  expect(
    await runCommand(db, { ...options, input: reordered }, execute),
  ).toEqual(result);
  await expectAppError(
    runCommand(
      db,
      { ...options, input: { ...reordered, list: [2, 1] } },
      execute,
    ),
    'IDEMPOTENCY_CONFLICT',
  );
  expect(runs).toBe(1);
});

test('idempotency is scoped to the command name and actor', async () => {
  const other = await makeUser(db);
  let runs = 0;
  for (const options of [
    { name: 't', actor },
    { name: 'other', actor },
    { name: 't', actor: other },
  ]) {
    expect(
      await runCommand(
        db,
        { ...options, key: 'same', input: {} },
        async () => ++runs,
      ),
    ).toBe(runs);
  }
  expect(runs).toBe(3);
});

test('without a key every command runs and no receipt is written', async () => {
  let runs = 0;
  const options = { name: 't', actor, input: {} };
  expect(await runCommand(db, options, async () => ++runs)).toBe(1);
  expect(await runCommand(db, options, async () => ++runs)).toBe(2);
  expect(
    await db
      .select()
      .from(commandReceipts)
      .where(eq(commandReceipts.scope, `t:${actor.userId}`)),
  ).toEqual([]);
});

test('an empty provided key still replays the receipt', async () => {
  let runs = 0;
  const run = () =>
    runCommand(db, { name: 't', actor, key: '', input: null }, async () => ({
      n: ++runs,
    }));
  expect(await run()).toEqual({ n: 1 });
  expect(await run()).toEqual({ n: 1 });
  expect(runs).toBe(1);
  expect(
    await db
      .select()
      .from(commandReceipts)
      .where(
        and(
          eq(commandReceipts.scope, `t:${actor.userId}`),
          eq(commandReceipts.key, ''),
        ),
      ),
  ).toHaveLength(1);
});

test('a JSON null result is persisted and replayed without running again', async () => {
  let runs = 0;
  const run = () =>
    runCommand(
      db,
      { name: 't', actor, key: 'null-result', input: {} },
      async () => {
        runs++;
        return null;
      },
    );
  expect(await run()).toBeNull();
  expect(await run()).toBeNull();
  expect(runs).toBe(1);
  const receipts = await db
    .select()
    .from(commandReceipts)
    .where(eq(commandReceipts.scope, `t:${actor.userId}`));
  expect(receipts).toHaveLength(1);
  expect(receipts[0]?.response).toBeNull();
});

test.each(['40P01', '40001'])(
  'database conflict %s rolls back all writes and permits an explicit keyed retry',
  async (state) => {
    const options = { name: 'conflict', actor, input: {}, key: randomUUID() };
    await expect(
      runCommand(db, options, async (c) => {
        await c.tx
          .update(users)
          .set({ displayName: '不应保留' })
          .where(eq(users.id, actor.userId));
        await c.audit(auditInput);
        await c.notify([note]);
        // 由测试数据库抛出真实 SQLSTATE，验证 Drizzle 包装和事务回滚。
        await c.tx.execute(
          sql.raw(
            `do $$ begin raise exception '测试事务冲突' using errcode = '${state}'; end $$`,
          ),
        );
      }),
    ).rejects.toMatchObject({
      code: 'OPERATION_CONFLICT',
      message: '操作冲突，请重试',
      sqlState: state,
    });
    expect(
      (await db.select().from(users).where(eq(users.id, actor.userId)))[0]
        ?.displayName,
    ).toBe('虚构成员');
    expect(
      await db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.actorId, actor.userId)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(notifications)
        .where(eq(notifications.recipientId, actor.userId)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(commandReceipts)
        .where(eq(commandReceipts.scope, `conflict:${actor.userId}`)),
    ).toEqual([]);
    expect(
      await runCommand(db, options, async () => ({ retried: true })),
    ).toEqual({ retried: true });
  },
);

test.each(['40P01', '40001'])(
  'outer transaction failure %s is normalized without rerunning the command',
  async (state) => {
    const failure = new Error('事务提交失败', {
      cause: new Error('查询失败', {
        cause: Object.assign(new Error('数据库冲突'), { code: state }),
      }),
    });
    const transaction = vi
      .spyOn(db, 'transaction')
      .mockRejectedValueOnce(failure);
    try {
      await expect(
        runCommand(db, { name: 'outer', actor, input: {} }, async () => ({})),
      ).rejects.toMatchObject({
        code: 'OPERATION_CONFLICT',
        message: '操作冲突，请重试',
      });
    } finally {
      transaction.mockRestore();
    }
  },
);
