import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { beforeEach, expect, test } from 'vitest';
import { auditEvents } from '../../src/core/schema.js';
import { users } from '../../src/modules/org/schema.js';
import { testDb } from '../helpers/db.js';
import { fixture } from '../records/fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture(testDb());
});
const version = (row: { id: string; version: number }) => ({
  id: row.id,
  expectedVersion: row.version,
});
const create = (detail = '虚构周计划', weekStart = '2026-11-08') =>
  f.api().plan.create({ detail, weekStart, workItemId: f.task.id });
const listWeek = async (weekStart: string) =>
  (await f.api().plan.listWeek({ weekStart, ownerId: f.owner.userId })).items;

test('unfinished items from earlier weeks show in this week', async () => {
  await create('上周未完成', '2026-11-01');
  const done = await create('上周已完成', '2026-11-01');
  const cancelled = await create('上周已取消', '2026-11-01');
  await f.api().plan.complete(version(done));
  await f.api().plan.cancel(version(cancelled));
  await create('本周新增');
  await create('下周计划', '2026-11-15');
  const items = await listWeek('2026-11-08');
  expect(items.map((i) => i.detail)).toEqual(['上周未完成', '本周新增']);
});

test('unfinished items persist across multiple weeks without being copied', async () => {
  const old = await create('更早的计划', '2026-10-25');
  for (const date of ['2026-11-01', '2026-11-08', '2026-11-15']) {
    expect(await listWeek(date)).toEqual([
      expect.objectContaining({ id: old.id, weekStart: '2026-10-25' }),
    ]);
  }
  const done = await f.api().plan.complete(version(old));
  expect(done).toMatchObject({ completed: true, confirmed: false });
  expect(done.completedAt).toBeTruthy();
  expect(await listWeek('2026-11-15')).toEqual([]);
  expect(await listWeek('2026-10-25')).toHaveLength(1);
});

test('the direct lead can comment and confirm; others cannot', async () => {
  const item = await create();
  for (const actor of [
    f.owner,
    f.root,
    f.refRoot,
    f.member,
    f.outsider,
    f.manager,
  ]) {
    await expect(
      f.api(actor).plan.review({
        ...version(item),
        reviewComment: '越权批注',
        confirmed: true,
      }),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: { code: 'INACCESSIBLE' },
    });
  }
  const reviewed = await f.api(f.leader).plan.review({
    ...version(item),
    reviewComment: '先处理接口',
    confirmed: true,
  });
  expect(reviewed).toMatchObject({
    confirmed: true,
    reviewComment: '先处理接口',
    reviewedBy: f.leader.userId,
    version: 2,
  });
  expect(reviewed.reviewedAt).toBeTruthy();
});

test('an unconfirmed plan does not block anything', async () => {
  const item = await create();
  expect(await f.api().plan.complete(version(item))).toMatchObject({
    completed: true,
    confirmed: false,
  });
});

test('visibility matches work records', async () => {
  const linked = await create('关联计划');
  const plain = await f
    .api()
    .plan.create({ weekStart: '2026-11-08', detail: '个人计划' });
  await f.create();
  await f.create({ workItemId: null });
  for (const [actor, linkedVisible, plainVisible] of [
    [f.owner, true, true],
    [f.leader, true, true],
    [f.manager, true, true],
    [f.admin, true, true],
    [f.root, true, false],
    [f.refRoot, true, false],
    [f.unrelatedRoot, false, false],
    [f.member, false, false],
    [f.outsider, false, false],
  ] as const) {
    const plans = (
      await f.api(actor).plan.listWeek({
        weekStart: '2026-11-08',
        ownerId: f.owner.userId,
      })
    ).items;
    expect(plans.some((r) => r.id === linked.id)).toBe(linkedVisible);
    expect(plans.some((r) => r.id === plain.id)).toBe(plainVisible);
    const records = (
      await f.api(actor).record.list({ ownerId: f.owner.userId })
    ).items;
    expect(records.some((r) => r.workItemId === f.task.id)).toBe(linkedVisible);
    expect(records.some((r) => r.workItemId === null)).toBe(plainVisible);
  }
});

test('visibility and projected scope follow the current work item scope and valid project references', async () => {
  const item = await create();
  await f.api(f.admin).workItem.move({
    id: f.task.id,
    expectedVersion: 1,
    scopeId: f.unrelated.id,
    parentId: null,
  });
  for (const actor of [f.root, f.refRoot]) {
    expect(
      (await f.api(actor).plan.listWeek({ weekStart: '2026-11-08' })).items,
    ).toEqual([]);
  }
  expect(
    (await f.api(f.unrelatedRoot).plan.listWeek({ weekStart: '2026-11-08' }))
      .items,
  ).toEqual([
    expect.objectContaining({ id: item.id, scopeId: f.unrelated.id }),
  ]);
});

test('only the owner can edit, complete or cancel; admin is audited through authorize', async () => {
  const item = await create();
  for (const actor of [f.leader, f.manager, f.root, f.member, f.outsider]) {
    for (const operation of ['update', 'complete', 'cancel'] as const) {
      await expect(
        f.api(actor).plan[operation]({
          ...version(item),
          ...(operation === 'update' ? { detail: '越权' } : {}),
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
  }
  await f.api(f.admin).plan.update({ ...version(item), detail: '管理员修正' });
  const events = await testDb()
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.objectId, item.id),
        eq(auditEvents.action, 'plan.update'),
      ),
    );
  expect(events).toEqual([
    expect.objectContaining({
      actorId: f.admin.userId,
      actingAs: 'admin',
      before: expect.objectContaining({ detail: '虚构周计划' }),
      after: expect.objectContaining({ detail: '管理员修正' }),
    }),
  ]);
});

test('idempotent creation and concurrent edits do not duplicate or overwrite', async () => {
  const api = f.api(f.owner, randomUUID());
  const input = { weekStart: '2026-11-08', detail: '幂等计划' };
  const [a, b] = await Promise.all([
    api.plan.create(input),
    api.plan.create(input),
  ]);
  expect(a.id).toBe(b.id);
  const results = await Promise.allSettled([
    f.api().plan.update({ ...version(a), detail: '手机草稿' }),
    f.api(f.leader).plan.review({
      ...version(a),
      reviewComment: '电脑批注',
      confirmed: true,
    }),
  ]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.find((r) => r.status === 'rejected')).toMatchObject({
    reason: { cause: { code: 'STALE_VERSION' } },
  });
  expect(await listWeek('2026-11-08')).toHaveLength(1);
});

test('listMine is bounded, only returns the actor and paginates carryovers in week order', async () => {
  const a = await create('旧计划', '2026-10-25');
  const b = await create('上周计划', '2026-11-01');
  const c = await create('本周计划');
  await f
    .api(f.leader)
    .plan.create({ detail: '他人计划', weekStart: '2026-11-08' });
  const first = await f
    .api()
    .plan.listMine({ weekStart: '2026-11-08', limit: 2 });
  const second = await f.api().plan.listMine({
    weekStart: '2026-11-08',
    limit: 2,
    cursor: first.nextCursor as string,
  });
  expect(first.items.map((r) => r.id)).toEqual([a.id, b.id]);
  expect(second.items.map((r) => r.id)).toEqual([c.id]);
  expect(second.nextCursor).toBeNull();
});

test('dates use Sunday week start and invalid or inaccessible targets leave no plan', async () => {
  const item = await f
    .api()
    .plan.create({ weekStart: '2026-11-12', detail: '周内日期' });
  expect(item.weekStart).toBe('2026-11-08');
  expect(await listWeek('2026-11-14')).toHaveLength(1);
  for (const input of [
    { weekStart: '2026-11-08', detail: ' ' },
    { weekStart: '2026-02-30', detail: '无效日期' },
  ]) {
    await expect(f.api().plan.create(input)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  }
  await expect(
    f.api().plan.create({
      weekStart: '2026-11-08',
      detail: '错误目标',
      workItemId: randomUUID(),
    }),
  ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
  await expect(
    f.api(f.outsider).plan.create({
      weekStart: '2026-11-08',
      detail: '不可见目标',
      workItemId: f.task.id,
    }),
  ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
  expect(await listWeek('2026-11-08')).toHaveLength(1);
});

test('completed and cancelled are terminal even for administrators', async () => {
  const done = await f.api().plan.complete(version(await create()));
  const cancelled = await f.api().plan.cancel(version(await create()));
  for (const row of [done, cancelled]) {
    for (const operation of ['complete', 'cancel'] as const) {
      await expect(
        f.api(f.admin).plan[operation](version(row)),
      ).rejects.toMatchObject({ cause: { code: 'INVALID_STATE' } });
    }
  }
});

test('review falls back to active team managers without an active group leader', async () => {
  const item = await create();
  await testDb()
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.leader.userId));
  await expect(
    f.api(f.leader).plan.review({
      ...version(item),
      confirmed: true,
      reviewComment: '离职批注',
    }),
  ).rejects.toMatchObject({ cause: { code: 'UNAUTHENTICATED' } });
  expect(
    await f.api(f.manager).plan.review({
      ...version(item),
      confirmed: true,
      reviewComment: '团队负责人批注',
    }),
  ).toMatchObject({ reviewedBy: f.manager.userId, confirmed: true });
});
