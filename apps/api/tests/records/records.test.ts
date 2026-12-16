import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { and, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  appSettings,
  calendarExceptions,
  notifications,
} from '../../src/core/schema.js';
import { comments } from '../../src/modules/feedback/schema.js';
import { users, userUnavailability } from '../../src/modules/org/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { missingRecords } from '../../src/modules/records/service.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
import { scopeMembers } from '../../src/modules/scopes/schema.js';
import { workItemCollaborators } from '../../src/modules/workitems/schema.js';
import { ownerDb, testDb } from '../helpers/db.js';
import { makeUser, makeWorkItem } from '../helpers/factory.js';
import { fixture } from './fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture(testDb());
});
afterEach(() => vi.useRealTimers());
const version = (r: { id: string; version: number }) => ({
  id: r.id,
  expectedVersion: r.version,
});

// 只以真实数据库锁等待为屏障，不用固定延时推测业务执行到哪一步。
async function waitForBlockedBy(blocker: number) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = await testDb().$client.query<{ pid: number }>(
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

test.each(['create', 'update'] as const)(
  'controlled record %s with a problem and item move complete without a lock-order deadlock',
  async (operation) => {
    const record = operation === 'update' ? await f.create() : undefined;
    const gate = await testDb().$client.connect();
    const gateKey = Number.parseInt(randomUUID().slice(0, 7), 16);
    const gateName = `test_record_gate_${randomUUID().replaceAll('-', '')}`;
    const pending: Promise<PromiseSettledResult<unknown>[]>[] = [];
    try {
      const pid = (
        await gate.query<{ pid: number }>('select pg_backend_pid() as pid')
      ).rows[0]?.pid;
      if (!pid) throw new Error('未取得测试连接标识');
      await gate.query('select pg_advisory_lock(11, $1::int)', [gateKey]);
      // 记录已锁定工作项，在实际写入时暂停；旧实现尚未取得 scope 锁。
      await ownerDb().$client.query(`
        create function ${gateName}() returns trigger language plpgsql as $$
        begin perform pg_advisory_xact_lock(11, ${gateKey}); return new; end $$;
        create trigger ${gateName} before insert or update on work_records
          for each row when (new.work_item_id = '${f.task.id}') execute function ${gateName}();
      `);
      pending.push(
        Promise.allSettled([
          record
            ? f.api().record.update({
                ...version(record),
                problemText: '并发补充问题',
              })
            : f
                .api()
                .record.create({ ...f.fields(), problemText: '并发新建问题' }),
        ]),
      );
      const savingPid = await waitForBlockedBy(pid);
      pending.push(
        Promise.allSettled([
          f.api(f.admin).workItem.move({
            id: f.task.id,
            expectedVersion: 1,
            scopeId: f.unrelated.id,
            parentId: null,
          }),
        ]),
      );
      await waitForBlockedBy(savingPid);
      await gate.query('select pg_advisory_unlock(11, $1::int)', [gateKey]);
      const outcomes = (await Promise.all(pending)).flat();
      expect(
        outcomes.filter((o) => o.status === 'rejected').map((o) => o.reason),
      ).toEqual([]);
      expect(outcomes).toMatchObject([
        { status: 'fulfilled' },
        { status: 'fulfilled' },
      ]);
      const page = await f.api().record.list({ ownerId: f.owner.userId });
      expect(page.items).toHaveLength(1);
      const saved = page.items[0];
      expect(saved).toMatchObject({
        workItemId: f.task.id,
        scopeId: f.unrelated.id,
      });
      expect(saved?.riskItemId).toBeTruthy();
      const issue = await f.api().risk.get({ id: saved?.riskItemId as string });
      expect(issue.links).toEqual([
        expect.objectContaining({
          workItemId: f.task.id,
          scopeId: f.unrelated.id,
        }),
      ]);
      expect(
        (await f.api().record.history({ id: saved?.id as string })).items,
      ).toHaveLength(record ? 2 : 1);
    } finally {
      await gate.query('select pg_advisory_unlock(11, $1::int)', [gateKey]);
      await Promise.all(pending);
      await ownerDb().$client.query(
        `drop trigger if exists ${gateName} on work_records; drop function if exists ${gateName}();`,
      );
      gate.release();
    }
  },
  15_000,
);

test.each(['create', 'update'] as const)(
  'record %s rechecks target permission after waiting for scope locks',
  async (operation) => {
    const record = operation === 'update' ? await f.create() : undefined;
    // 作者只通过项目成员身份读取工作项，不再通过工作项负责人身份读取。
    await testDb().$client.query(
      'update work_items set owner_id = $1 where id = $2',
      [f.member.userId, f.task.id],
    );
    const gate = await testDb().$client.connect();
    const pending: Promise<PromiseSettledResult<unknown>[]>[] = [];
    try {
      await gate.query('begin');
      const pid = (
        await gate.query<{ pid: number }>('select pg_backend_pid() as pid')
      ).rows[0]?.pid;
      if (!pid) throw new Error('未取得测试连接标识');
      await gate.query('select id from scopes where id = $1 for update', [
        f.scope.id,
      ]);
      pending.push(
        Promise.allSettled([
          record
            ? f.api().record.update({
                ...version(record),
                problemText: '权限撤销后不能登记',
              })
            : f.api().record.create({
                ...f.fields(),
                problemText: '权限撤销后不能登记',
              }),
        ]),
      );
      await waitForBlockedBy(pid);
      await testDb()
        .delete(scopeMembers)
        .where(
          and(
            eq(scopeMembers.scopeId, f.scope.id),
            eq(scopeMembers.userId, f.owner.userId),
          ),
        );
      await gate.query('commit');
      expect((await Promise.all(pending)).flat()).toMatchObject([
        {
          status: 'rejected',
          reason: { code: 'FORBIDDEN', cause: { code: 'INACCESSIBLE' } },
        },
      ]);
      expect(
        (await f.api().record.list({ ownerId: f.owner.userId })).items,
      ).toHaveLength(record ? 1 : 0);
      expect(
        await testDb()
          .select()
          .from(riskItems)
          .where(eq(riskItems.handlerId, f.owner.userId)),
      ).toEqual([]);
    } finally {
      await gate.query('rollback');
      await Promise.all(pending);
      gate.release();
    }
  },
  15_000,
);

test('record update locks scopes before its row and rechecks the version after waiting', async () => {
  const record = await f.create();
  const gate = await testDb().$client.connect();
  const pending: Promise<PromiseSettledResult<unknown>[]>[] = [];
  try {
    await gate.query('begin');
    const pid = (
      await gate.query<{ pid: number }>('select pg_backend_pid() as pid')
    ).rows[0]?.pid;
    if (!pid) throw new Error('未取得测试连接标识');
    await gate.query('select id from scopes where id = $1 for update', [
      f.scope.id,
    ]);
    pending.push(
      Promise.allSettled([
        f
          .api()
          .record.update({ ...version(record), problemText: '过时版本的问题' }),
      ]),
    );
    await waitForBlockedBy(pid);
    // 同一持锁事务完成一次有版本变化的写入，保存者随后必须重读，而非使用锁前快照。
    await gate.query(
      'update work_records set done_text = $1, version = version + 1 where id = $2',
      ['并发保存的内容', record.id],
    );
    await gate.query('commit');
    expect((await Promise.all(pending)).flat()).toMatchObject([
      { status: 'rejected', reason: { cause: { code: 'STALE_VERSION' } } },
    ]);
    expect(
      (await f.api().record.list({ ownerId: f.owner.userId })).items,
    ).toEqual([
      expect.objectContaining({
        id: record.id,
        version: 2,
        doneText: '并发保存的内容',
        problemText: '',
        riskItemId: null,
      }),
    ]);
  } finally {
    await gate.query('rollback');
    await Promise.all(pending);
    gate.release();
  }
}, 15_000);

test.each(['create', 'update'] as const)(
  'record %s rechecks item scope after waiting for a move that locked scopes first',
  async (operation) => {
    const record = operation === 'update' ? await f.create() : undefined;
    const gate = await testDb().$client.connect();
    const pending: Promise<PromiseSettledResult<unknown>[]>[] = [];
    try {
      await gate.query('begin');
      const pid = (
        await gate.query<{ pid: number }>('select pg_backend_pid() as pid')
      ).rows[0]?.pid;
      if (!pid) throw new Error('未取得测试连接标识');
      await gate.query('select id from work_items where id = $1 for update', [
        f.task.id,
      ]);
      pending.push(
        Promise.allSettled([
          f.api(f.admin).workItem.move({
            id: f.task.id,
            expectedVersion: 1,
            scopeId: f.unrelated.id,
            parentId: null,
          }),
        ]),
      );
      const movingPid = await waitForBlockedBy(pid);
      pending.push(
        Promise.allSettled([
          record
            ? f.api().record.update({
                ...version(record),
                problemText: '等待后补充问题',
              })
            : f.api().record.create({
                ...f.fields(),
                problemText: '等待后新建问题',
              }),
        ]),
      );
      await waitForBlockedBy(movingPid);
      await gate.query('commit');
      expect((await Promise.all(pending)).flat()).toMatchObject([
        { status: 'fulfilled' },
        {
          status: 'rejected',
          reason: { cause: { code: 'OPERATION_CONFLICT' } },
        },
      ]);
      expect(
        (await f.api().record.list({ ownerId: f.owner.userId })).items,
      ).toHaveLength(record ? 1 : 0);
      expect(
        await testDb()
          .select()
          .from(riskItems)
          .where(eq(riskItems.handlerId, f.owner.userId)),
      ).toEqual([]);
      if (record) {
        expect(
          (await f.api().record.history({ id: record.id })).items,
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

test('a person can have many records in one day, including the same task twice', async () => {
  for (let i = 0; i < 18; i++) await f.api().record.create(f.fields());
  expect(
    (
      await f
        .api()
        .record.listDay({ ownerId: f.owner.userId, workDate: '2026-11-01' })
    ).items,
  ).toHaveLength(18);
});
test('a record can have no work item', async () => {
  expect(
    await f.create({ workItemId: null, unplanned: true, hours: 0.5 }),
  ).toMatchObject({
    workItemId: null,
    scopeId: null,
    unplanned: true,
    hours: 0.5,
  });
});
test('a problem creates an issue handled by the author at L1', async () => {
  const r = await f.create({ problemText: '虚构问题' });
  expect(r.riskItemId).toBeTruthy();
  expect(await f.api().risk.get({ id: r.riskItemId as string })).toMatchObject({
    kind: 'issue',
    level: 'L1',
    handlerId: f.owner.userId,
    title: '虚构问题',
    impact: '虚构问题',
  });
});
test('editing the problem text later does not overwrite the issue', async () => {
  const r = await f.create({ problemText: '原始问题' });
  await f.api().record.update({ ...version(r), problemText: '后改问题' });
  expect(await f.api().risk.get({ id: r.riskItemId as string })).toMatchObject({
    title: '原始问题',
    impact: '原始问题',
  });
  const [stored] = await testDb()
    .select()
    .from(workRecords)
    .where(eq(workRecords.id, r.id));
  expect(stored?.riskItemId).toBe(r.riskItemId);
});
test('adding a problem on update creates exactly one issue', async () => {
  const r = await f.create();
  const after = await f
    .api()
    .record.update({ ...version(r), problemText: '补充问题' });
  expect(after.riskItemId).toBeTruthy();
  await f.api().record.update({ ...version(after), problemText: '' });
  const final = await f.api().record.update({
    id: r.id,
    expectedVersion: after.version + 1,
    problemText: '再次描述',
  });
  expect(final.riskItemId).toBe(after.riskItemId);
  expect(
    await testDb().select().from(riskItems).where(eq(riskItems.sourceId, r.id)),
  ).toHaveLength(1);
});
test('members of the linked project see the issue from a record but not the record itself', async () => {
  const r = await f.create({ problemText: '公开问题' });
  expect(
    (await f.api(f.member).risk.list({ scopeId: f.scope.id })).items.map(
      (x) => x.id,
    ),
  ).toContain(r.riskItemId);
  expect(
    (await f.api(f.member).record.list({ ownerId: f.owner.userId })).items,
  ).toEqual([]);
});
test('an issue from a record links to the record work item and its scope', async () => {
  const r = await f.create({ problemText: '关联问题' });
  expect(
    await testDb()
      .select()
      .from(riskItemLinks)
      .where(eq(riskItemLinks.riskItemId, r.riskItemId as string)),
  ).toEqual([
    expect.objectContaining({ workItemId: f.task.id, scopeId: null }),
  ]);
  expect(
    (await f.api().risk.get({ id: r.riskItemId as string })).links,
  ).toEqual([
    expect.objectContaining({ workItemId: f.task.id, scopeId: f.scope.id }),
  ]);
  const none = await f.create({ workItemId: null, problemText: '无关联问题' });
  expect(
    (await f.api().risk.get({ id: none.riskItemId as string })).links,
  ).toEqual([]);
  const scope = await f.create({
    workItemId: null,
    scopeId: f.scope.id,
    problemText: '项目问题',
  });
  expect(
    (await f.api().risk.get({ id: scope.riskItemId as string })).links,
  ).toEqual([
    expect.objectContaining({ scopeId: f.scope.id, workItemId: null }),
  ]);
});
test('people who can read the source record can read its issue', async () => {
  const r = await f.create({ problemText: '来源问题' });
  for (const actor of [f.leader, f.refRoot]) {
    expect((await f.api(actor).risk.list()).items.map((x) => x.id)).toContain(
      r.riskItemId,
    );
    expect(
      await f.api(actor).risk.get({ id: r.riskItemId as string }),
    ).toMatchObject({ sourceRecordId: r.id });
  }
  await expect(
    f.api(f.outsider).risk.get({ id: r.riskItemId as string }),
  ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
});
test('an issue from a record without a work item is visible only to the record readers and the handler', async () => {
  const r = await f.create({ workItemId: null, problemText: '非项目问题' });
  await f.api().risk.assign({
    id: r.riskItemId as string,
    expectedVersion: 1,
    handlerId: f.outsider.userId,
  });
  for (const actor of [f.owner, f.leader, f.manager, f.admin, f.outsider]) {
    expect((await f.api(actor).risk.list()).items.map((x) => x.id)).toContain(
      r.riskItemId,
    );
  }
  for (const actor of [f.root, f.refRoot, f.member, f.unrelatedRoot]) {
    expect(
      (await f.api(actor).risk.list()).items.map((x) => x.id),
    ).not.toContain(r.riskItemId);
  }
  expect(
    await f.api(f.outsider).risk.get({ id: r.riskItemId as string }),
  ).not.toHaveProperty('sourceRecordId');
});
test('an issue from a record carries only the problem text', async () => {
  const r = await f.create({
    doneText: '私密正文',
    progressText: '私密进展',
    outputText: '私密成果',
    helpText: '私密协助',
    nextText: '私密计划',
    hours: 7.5,
    problemText: '可以公开的问题',
  });
  await testDb()
    .insert(comments)
    .values({ workRecordId: r.id, authorId: f.owner.userId, text: '私密留言' });
  const id = r.riskItemId as string;
  const issue = await f.api(f.member).risk.get({ id });
  expect(issue).toMatchObject({
    title: '可以公开的问题',
    impact: '可以公开的问题',
    comments: [],
  });
  expect(issue).not.toHaveProperty('sourceRecordId');
  const outputs = [
    issue,
    await f.api(f.member).risk.list(),
    await f.api(f.member).risk.history({ id }),
    await testDb()
      .select()
      .from(notifications)
      .where(eq(notifications.objectId, id)),
  ];
  for (const output of outputs) {
    const text = JSON.stringify(output);
    for (const secret of [
      '私密',
      'doneText',
      'progressText',
      'outputText',
      'hours',
      r.id,
    ])
      expect(text).not.toContain(secret);
  }
  expect(await f.api().risk.get({ id })).toMatchObject({
    sourceRecordId: r.id,
  });
});
test('a late record keeps its work date and real submit time', async () => {
  const now = new Date('2026-11-04T03:00:00Z');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  const r = await f.create({ workDate: '2026-11-01' });
  expect(r.workDate).toBe('2026-11-01');
  expect(r.submittedAt.toISOString()).toBe(now.toISOString());
});
test.each([
  ['2026-11-13T21:00:00+08:00', false],
  ['2026-11-15T08:30:00+08:00', false],
  ['2026-11-15T08:30:00.001+08:00', true],
  ['2026-11-15T09:00:00+08:00', true],
])(
  'list and listDay classify Thursday records submitted at %s as late=%s',
  async (submittedAt, late) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(submittedAt));
    const record = await f.create({ workDate: '2026-11-12' });
    expect(record).toMatchObject({ late });
    for (const result of [
      await f.api().record.list({
        ownerId: f.owner.userId,
        dateFrom: '2026-11-12',
        dateTo: '2026-11-12',
      }),
      await f
        .api()
        .record.listDay({ ownerId: f.owner.userId, workDate: '2026-11-12' }),
    ]) {
      expect(result.items).toEqual([
        expect.objectContaining({ id: record.id, late }),
      ]);
    }
  },
);
test.each([
  ['2026-11-13', true, '2026-11-13T09:00:00+08:00', true],
  ['2026-11-15', false, '2026-11-15T09:00:00+08:00', false],
])(
  'record lateness follows the calendar exception on %s',
  async (date, isWorkday, submittedAt, late) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(submittedAt));
    const [exception] = await testDb()
      .insert(calendarExceptions)
      .values({ date, isWorkday })
      .returning();
    if (!exception) throw new Error('未创建测试日历例外');
    try {
      const record = await f.create({ workDate: '2026-11-12' });
      expect(record).toMatchObject({ late });
      expect(
        (
          await f.api().record.listDay({
            ownerId: f.owner.userId,
            workDate: '2026-11-12',
          })
        ).items,
      ).toEqual([expect.objectContaining({ id: record.id, late })]);
    } finally {
      await testDb()
        .delete(calendarExceptions)
        .where(eq(calendarExceptions.id, exception.id));
    }
  },
);
test('record lateness uses configured summary time and is recomputed on each read', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-15T09:00:00+08:00'));
  const record = await f.create({ workDate: '2026-11-12' });
  expect(record).toMatchObject({ late: true });
  const [setting] = await testDb()
    .select()
    .from(appSettings)
    .where(eq(appSettings.key, 'summary_time'));
  if (!setting) throw new Error('缺少测试汇总时间');
  try {
    await testDb()
      .update(appSettings)
      .set({ value: '09:30' })
      .where(eq(appSettings.id, setting.id));
    expect(
      (
        await f.api().record.listDay({
          ownerId: f.owner.userId,
          workDate: '2026-11-12',
        })
      ).items,
    ).toEqual([expect.objectContaining({ id: record.id, late: false })]);
  } finally {
    await testDb()
      .update(appSettings)
      .set({ value: setting.value })
      .where(eq(appSettings.id, setting.id));
  }
});
test('editing after the deadline keeps the original on-time classification', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-13T21:00:00+08:00'));
  const record = await f.create({ workDate: '2026-11-12' });
  vi.setSystemTime(new Date('2026-11-15T09:00:00+08:00'));
  await f.api().record.update({ ...version(record), doneText: '截止后编辑' });
  expect(
    (
      await f.api().record.listDay({
        ownerId: f.owner.userId,
        workDate: '2026-11-12',
      })
    ).items,
  ).toEqual([
    expect.objectContaining({
      id: record.id,
      late: false,
      submittedAt: record.submittedAt,
    }),
  ]);
});
test('a record may be written on a rest day', async () => {
  expect((await f.create({ workDate: '2026-11-06' })).workDate).toBe(
    '2026-11-06',
  );
});
test('editing keeps history and rejects a stale version', async () => {
  const r = await f.create();
  const after = await f
    .api()
    .record.update({ ...version(r), doneText: '修改后内容' });
  expect(after.version).toBe(2);
  expect(after.submittedAt).toEqual(r.submittedAt);
  await expect(
    f.api().record.update({ ...version(r), doneText: '过时内容' }),
  ).rejects.toMatchObject({ cause: { code: 'STALE_VERSION' } });
  const events = (await f.api().record.history({ id: r.id })).items;
  expect(events).toHaveLength(2);
  expect(events[1]).toMatchObject({
    actorId: f.owner.userId,
    actingAs: 'self',
    before: { doneText: '虚构已完成内容' },
    after: { doneText: '修改后内容' },
  });
});
test('only the author can edit unless admin', async () => {
  const r = await f.create();
  for (const actor of [f.leader, f.manager, f.root, f.member]) {
    await expect(
      f.api(actor).record.update({ ...version(r), doneText: '他人修改' }),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: { code: 'INACCESSIBLE' },
    });
  }
  await f.api(f.admin).record.update({ ...version(r), doneText: '管理员修改' });
  expect((await f.api().record.history({ id: r.id })).items[1]).toMatchObject({
    actorId: f.admin.userId,
    actingAs: 'admin',
    after: { ownerId: f.owner.userId, updatedBy: f.admin.userId },
  });
});
test('missing excludes rest days, leave, departed users and requires_daily_record=false', async () => {
  const db = testDb();
  const exempt = await makeUser(db, { requiresDailyRecord: false });
  const departed = await makeUser(db, { status: 'departed' });
  const leave = await makeUser(db);
  await db.insert(userUnavailability).values({
    userId: leave.userId,
    startDate: '2026-11-01',
    endDate: '2026-11-04',
    kind: 'leave',
  });
  const ids = [f.owner.userId, exempt.userId, departed.userId, leave.userId];
  expect(await missingRecords(db, '2026-11-01', ids)).toEqual([f.owner.userId]);
  expect(await missingRecords(db, '2026-11-06', ids)).toEqual([]);
  await f.create();
  expect(await missingRecords(db, '2026-11-01', ids)).toEqual([]);
  expect(await missingRecords(db, '2026-11-01', [])).toEqual([]);
  const [exception] = await db
    .insert(calendarExceptions)
    .values({ date: '2026-11-06', isWorkday: true, reason: '虚构调班' })
    .returning();
  if (!exception) throw new Error('未创建日历例外');
  try {
    expect(await missingRecords(db, '2026-11-06', [f.owner.userId])).toEqual([
      f.owner.userId,
    ]);
  } finally {
    await db
      .delete(calendarExceptions)
      .where(eq(calendarExceptions.id, exception.id));
  }
  expect(await missingRecords(db, '2026-11-04')).not.toContain(leave.userId);
});
test('repeated saves are idempotent and concurrent edits have one winner', async () => {
  const api = f.api(f.owner, randomUUID());
  const input = { ...f.fields(), problemText: '幂等问题' };
  const [a, b] = await Promise.all([
    api.record.create(input),
    api.record.create(input),
  ]);
  expect(a.id).toBe(b.id);
  expect(
    (await f.api().record.list({ ownerId: f.owner.userId })).items,
  ).toHaveLength(1);
  expect(
    await testDb().select().from(riskItems).where(eq(riskItems.sourceId, a.id)),
  ).toHaveLength(1);
  const outcomes = await Promise.allSettled([
    f
      .api()
      .record.update({ id: a.id, expectedVersion: 1, doneText: '手机修改' }),
    f
      .api()
      .record.update({ id: a.id, expectedVersion: 1, doneText: '电脑修改' }),
  ]);
  expect(outcomes.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  expect(outcomes.find((x) => x.status === 'rejected')).toMatchObject({
    reason: { cause: { code: 'STALE_VERSION' } },
  });
});

test('unavailability that is not leave does not waive daily records', async () => {
  await testDb().insert(userUnavailability).values({
    userId: f.owner.userId,
    startDate: '2026-11-01',
    endDate: '2026-11-04',
    kind: 'unavailable',
  });
  expect(
    await missingRecords(testDb(), '2026-11-01', [f.owner.userId]),
  ).toEqual([f.owner.userId]);
});
test('list and history paginate without duplication and apply filters before pagination', async () => {
  const a = await f.create();
  const b = await f.create({ workDate: '2026-11-02' });
  const c = await f.create({ workItemId: null, scopeId: f.unrelated.id });
  const first = await f
    .api()
    .record.list({ ownerId: f.owner.userId, limit: 2 });
  expect(first.items).toHaveLength(2);
  const second = await f.api().record.list({
    ownerId: f.owner.userId,
    limit: 2,
    cursor: first.nextCursor as string,
  });
  expect(new Set([...first.items, ...second.items].map((r) => r.id))).toEqual(
    new Set([a.id, b.id, c.id]),
  );
  expect(second.nextCursor).toBeNull();
  const filtered = await f.api().record.list({
    ownerId: f.owner.userId,
    workItemId: f.task.id,
    dateFrom: '2026-11-02',
    dateTo: '2026-11-02',
  });
  expect(filtered.items.map((r) => r.id)).toEqual([b.id]);
  await f.api().record.update({ ...version(a), nextText: '下一步' });
  const h1 = await f.api().record.history({ id: a.id, limit: 1 });
  const h2 = await f
    .api()
    .record.history({ id: a.id, limit: 1, cursor: h1.nextCursor as string });
  expect(h1.items[0]?.id).not.toBe(h2.items[0]?.id);
  expect(h2.nextCursor).toBeNull();
});
test('today suggestions use Shanghai today and the previous calendar workday with bounded pages', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-07T16:30:00Z')); // 上海周日 00:30
  await f.create({ workDate: '2026-11-05', nextText: '上个工作日计划' });
  await f.create({ workDate: '2026-11-06', nextText: '休息日不取' });
  const collab = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: f.member.userId,
  });
  await testDb()
    .insert(workItemCollaborators)
    .values({ workItemId: collab.id, userId: f.owner.userId });
  const done = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
    status: 'done',
  });
  const result = await f.api().record.todaySuggestions({ limit: 1 });
  expect(result.previousWorkDate).toBe('2026-11-05');
  expect(result.previousRecords.items).toEqual([
    expect.objectContaining({ nextText: '上个工作日计划' }),
  ]);
  expect(result.tasks.items).toHaveLength(1);
  const more = await f.api().record.todaySuggestions({
    limit: 1,
    taskCursor: result.tasks.nextCursor as string,
  });
  expect(
    new Set([...result.tasks.items, ...more.tasks.items].map((r) => r.id)),
  ).toEqual(new Set([f.task.id, collab.id]));
  expect(
    [...result.tasks.items, ...more.tasks.items].map((r) => r.id),
  ).not.toContain(done.id);
});
test('invalid and inaccessible targets leave no record, issue or audit', async () => {
  const before = await f.api().record.list({ ownerId: f.owner.userId });
  await expect(
    f.api().record.create({
      ...f.fields(),
      workItemId: randomUUID(),
      problemText: '无效目标',
    }),
  ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
  await expect(
    f
      .api(f.outsider)
      .record.create({ ...f.fields(), problemText: '不可读目标' }),
  ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
  await expect(
    f.api().record.create({ ...f.fields(), scopeId: f.unrelated.id }),
  ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  await expect(
    f.api().record.create({ ...f.fields(), doneText: ' ' }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await expect(
    f.api().record.create({ ...f.fields(), hours: -1 }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(await f.api().record.list({ ownerId: f.owner.userId })).toEqual(
    before,
  );
  expect(
    await testDb()
      .select()
      .from(riskItems)
      .where(eq(riskItems.title, '无效目标')),
  ).toEqual([]);
});
test('comments require exactly one target and records do not persist a duplicate scope', async () => {
  const r = await f.create({ scopeId: f.scope.id, problemText: '测试约束' });
  const [stored] = await testDb()
    .select()
    .from(workRecords)
    .where(eq(workRecords.id, r.id));
  expect(stored?.scopeId).toBeNull();
  await expect(
    testDb()
      .insert(comments)
      .values({ authorId: f.owner.userId, text: '无目标' }),
  ).rejects.toThrow();
  await expect(
    testDb().insert(comments).values({
      authorId: f.owner.userId,
      text: '双目标',
      riskItemId: r.riskItemId,
      workRecordId: r.id,
    }),
  ).rejects.toThrow();
  const counts = await testDb()
    .select({ count: sql<number>`count(*)::int` })
    .from(comments)
    .where(
      and(
        eq(comments.authorId, f.owner.userId),
        eq(comments.workRecordId, r.id),
      ),
    );
  expect(counts[0]?.count).toBe(0);
  await testDb()
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.owner.userId));
  await expect(f.api().record.list()).rejects.toMatchObject({
    cause: { code: 'UNAUTHENTICATED' },
  });
});
