import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { beforeEach, expect, test, vi } from 'vitest';
import { callerFor } from '../helpers/caller.js';
import { ownerDb, testDb } from '../helpers/db.js';
import {
  makeProject,
  makeRelease,
  makeUser,
  makeWorkItem,
} from '../helpers/factory.js';

async function fixture() {
  const db = testDb();
  const root = await makeUser(db, { mustChangePassword: false });
  const owner = await makeUser(db, { mustChangePassword: false });
  const reader = await makeUser(db, { mustChangePassword: false });
  const scope = await makeRelease(db, { rootOwnerId: root.userId });
  const fields = { scopeId: scope.id, ownerId: owner.userId };
  const milestone = await makeWorkItem(db, {
    ...fields,
    type: 'milestone',
    acceptanceOwnerId: reader.userId,
  });
  const deliverable = await makeWorkItem(db, {
    ...fields,
    type: 'deliverable',
  });
  const api = (actor = owner, key?: string) => callerFor(db, actor, key);
  const required = {
    scopeId: scope.id,
    workItemId: milestone.id,
    kind: 'milestone_required' as const,
    text: '虚构样件已核对',
  };
  const release = { ...required, workItemId: null, kind: 'release' as const };
  return {
    db,
    root,
    owner,
    reader,
    api,
    milestone,
    deliverable,
    scope,
    required,
    release,
  };
}
let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture();
});

const fails = (request: Promise<unknown>, code: string) =>
  expect(request).rejects.toMatchObject({ cause: { code } });

async function waitForBlockedBy(blocker: number) {
  return vi.waitFor(
    async () => {
      const {
        rows: [waiter],
      } = await f.db.execute<{ pid: number }>(sql`
      select pid from pg_stat_activity where datname = current_database()
      and wait_event_type = 'Lock' and ${blocker}::int = any(pg_blocking_pids(pid))`);
      if (!waiter) throw new Error('尚未观察到预期的锁等待');
      return waiter.pid;
    },
    { timeout: 5000, interval: 10 },
  );
}

test('a milestone editor adds a required condition and each revision appends a version', async () => {
  const api = f.api().condition;
  const first = await api.create(f.required);
  const input = {
    id: first.id,
    expectedVersion: first.version,
    text: '虚构样件与清单一致',
  };
  const key = randomUUID();
  const second = await f.api(f.root, key).condition.revise(input);
  expect(await f.api(f.root, key).condition.revise(input)).toMatchObject({
    currentVersionId: second.currentVersionId,
  });
  await fails(api.revise(input), 'STALE_VERSION');
  expect(second.currentVersionId).not.toBe(first.currentVersionId);
  const { versions } = await api.history({ id: first.id });
  expect(versions).toEqual([
    expect.objectContaining({
      id: first.currentVersionId,
      versionNo: 1,
      text: f.required.text,
      createdBy: f.owner.userId,
      createdAt: expect.any(Date),
    }),
    expect.objectContaining({
      id: second.currentVersionId,
      versionNo: 2,
      text: input.text,
      createdBy: f.root.userId,
      createdAt: expect.any(Date),
    }),
  ]);
  const { activeConditions } = await import(
    '../../src/modules/conditions/service.js'
  );
  expect(await activeConditions(f.db, { workItemId: f.milestone.id })).toEqual([
    {
      id: first.id,
      versionId: second.currentVersionId,
      versionNo: 2,
      text: input.text,
      order: 1,
    },
  ]);
});

test('a work item condition can be created with an uppercase scope ID', async () => {
  const row = await f.api().condition.create({
    ...f.required,
    scopeId: f.scope.id.toUpperCase(),
    workItemId: f.milestone.id.toUpperCase(),
  });
  expect(row).toMatchObject({
    scopeId: f.scope.id,
    workItemId: f.milestone.id,
  });
});

test('kinds attach only to their target', async () => {
  const api = f.api(f.root).condition;
  const project = await makeProject(f.db, { rootOwnerId: f.root.userId });
  const task = await makeWorkItem(f.db, {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
  });
  for (const input of [
    { ...f.required, workItemId: f.deliverable.id },
    { ...f.required, workItemId: task.id },
    { ...f.required, workItemId: null },
    { ...f.required, kind: 'deliverable' as const },
    { ...f.required, kind: 'deliverable' as const, workItemId: null },
    { ...f.release, workItemId: f.milestone.id },
    { ...f.release, scopeId: project.id },
    { ...f.required, scopeId: project.id },
  ])
    await fails(api.create(input), 'VALIDATION');
  const d = await api.create({
    ...f.required,
    kind: 'deliverable',
    workItemId: f.deliverable.id,
  });
  expect(
    (await api.list({ workItemId: f.deliverable.id })).items,
  ).toMatchObject([{ id: d.id }]);
  expect((await api.list({ releaseId: f.scope.id })).items).toEqual([]);
});

test('release conditions are maintained by the release root owner only', async () => {
  const api = f.api().condition;
  await fails(api.create(f.release), 'INACCESSIBLE');
  const row = await f.api(f.root).condition.create(f.release);
  const versioned = { id: row.id, expectedVersion: row.version };
  await fails(api.revise({ ...versioned, text: '改变要求' }), 'INACCESSIBLE');
  await fails(
    api.deactivate({ ...versioned, reason: '停止使用' }),
    'INACCESSIBLE',
  );
  expect(await api.list({ releaseId: f.scope.id })).toMatchObject({
    canEdit: false,
    items: [{ id: row.id }],
  });
});

test('a deactivated condition leaves activeConditions but keeps its versions', async () => {
  const api = f.api().condition;
  const row = await api.create(f.required);
  const versioned = { id: row.id, expectedVersion: row.version };
  await expect(
    api.deactivate({ ...versioned, reason: '   ' }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await api.deactivate({ ...versioned, reason: '样件已替换' });
  await fails(
    api.deactivate({ ...versioned, reason: '重复停用' }),
    'STALE_VERSION',
  );
  const { activeConditions } = await import(
    '../../src/modules/conditions/service.js'
  );
  expect(await activeConditions(f.db, { workItemId: f.milestone.id })).toEqual(
    [],
  );
  expect(await api.history({ id: row.id })).toMatchObject({
    versions: [{ id: row.currentVersionId, text: f.required.text }],
    deactivations: [
      {
        actorId: f.owner.userId,
        reason: '样件已替换',
        createdAt: expect.any(Date),
      },
    ],
  });
});

test('condition versions are append-only for teamhub_app', async () => {
  const row = await f.api().condition.create(f.required);
  for (const statement of [
    sql`update acceptance_condition_versions set text = '改写' where id = ${row.currentVersionId}`,
    sql`delete from acceptance_condition_versions where id = ${row.currentVersionId}`,
  ])
    await expect(f.db.execute(statement)).rejects.toThrow(/permission denied/);
});

test('readers of the work item can list conditions; others get INACCESSIBLE', async () => {
  const row = await f.api().condition.create(f.required);
  const target = { workItemId: f.milestone.id };
  expect(await f.api(f.reader).condition.list(target)).toMatchObject({
    canEdit: false,
    items: [{ id: row.id, text: f.required.text }],
  });
  await fails(f.api(f.reader).condition.create(f.required), 'INACCESSIBLE');
  const stranger = f.api(
    await makeUser(f.db, { mustChangePassword: false }),
  ).condition;
  await fails(stranger.list(target), 'INACCESSIBLE');
  await fails(stranger.history({ id: row.id }), 'INACCESSIBLE');
  await fails(stranger.history({ id: randomUUID() }), 'INACCESSIBLE');
});

test.each(['published', 'closed', 'cancelled'] as const)(
  '%s 时按版本状态冻结发布条件和工作项条件',
  async (status) => {
    const api = f.api(f.root).condition;
    const first = await api.create(f.release);
    const required = await api.create(f.required);
    const root = f.api(f.root);
    const target = { id: f.scope.id, expectedVersion: f.scope.version };
    if (status === 'cancelled') {
      await root.scope.cancel({ ...target, reason: '虚构取消原因' });
    } else {
      const active = await root.scope.activate(target);
      await root.delivery.publishRelease({
        releaseId: f.scope.id,
        expectedVersion: active.version,
        conditionResults: [
          { conditionVersionId: first.currentVersionId, result: 'met' },
        ],
      });
      if (status === 'closed')
        await root.scope.close({
          ...target,
          expectedVersion: active.version + 1,
        });
    }
    const admin = f.api(
      await makeUser(f.db, {
        mustChangePassword: false,
        roles: ['admin'],
        totpSecret: 'synthetic',
      }),
    ).condition;
    const versioned = { id: first.id, expectedVersion: first.version };
    await fails(api.create(f.release), 'INVALID_STATE');
    await fails(
      admin.revise({ ...versioned, text: '新版标准' }),
      'INVALID_STATE',
    );
    await fails(
      admin.deactivate({ ...versioned, reason: '撤回' }),
      'INVALID_STATE',
    );
    expect(await api.list({ releaseId: f.scope.id })).toMatchObject({
      canEdit: false,
      items: [{ id: first.id }],
    });
    if (status === 'published') {
      await api.create(f.required);
    } else {
      const v = { id: required.id, expectedVersion: required.version };
      await fails(admin.create(f.required), 'INVALID_STATE');
      await fails(admin.revise({ ...v, text: '修订标准' }), 'INVALID_STATE');
      await fails(admin.deactivate({ ...v, reason: '撤回' }), 'INVALID_STATE');
      expect(
        await api.list({ workItemId: f.required.workItemId }),
      ).toMatchObject({ canEdit: false, items: [{ id: required.id }] });
    }
  },
);

test('conditions follow a moved work item and keep its target type', async () => {
  const api = f.api(f.root);
  const project = await makeProject(f.db, { rootOwnerId: f.root.userId });
  const item = f.deliverable;
  const row = await api.condition.create({
    ...f.required,
    kind: 'deliverable',
    workItemId: item.id,
  });
  await fails(
    api.workItem.update({
      id: item.id,
      expectedVersion: item.version,
      type: 'task',
    }),
    'VALIDATION',
  );
  await api.workItem.move({
    id: item.id,
    expectedVersion: item.version,
    scopeId: project.id,
    parentId: null,
  });
  const result = await f.db.execute(
    sql`select scope_id from acceptance_conditions where id = ${row.id}`,
  );
  expect(result.rows).toEqual([{ scope_id: project.id }]);
});

test.each(['create', 'move'] as const)(
  'concurrent condition creation and item move when %s locks first',
  async (first) => {
    const project = await makeProject(f.db, { rootOwnerId: f.root.userId });
    const item = f.milestone;
    const create = () => f.api().condition.create(f.required);
    const move = () =>
      f.api(f.root).workItem.move({
        id: item.id,
        scopeId: project.id,
        expectedVersion: item.version,
        parentId: null,
      });
    const pending: Promise<PromiseSettledResult<unknown>[]>[] = [];
    try {
      await ownerDb().transaction(async (gate) => {
        const {
          rows: [session],
        } = await gate.execute<{ pid: number }>(
          sql`select pg_backend_pid() as pid`,
        );
        if (!session) throw new Error('未取得测试连接标识');
        if (first === 'create') {
          // 允许读取排序，在新增已锁住工作项、尚未检查 INSERT 外键时暂停。
          await gate.execute(
            sql`lock table acceptance_conditions in share mode`,
          );
        } else {
          // 移动取得范围锁后，在锁工作项时暂停。
          await gate.execute(
            sql`select id from work_items where id = ${item.id} for update`,
          );
        }
        pending.push(
          Promise.allSettled([first === 'create' ? create() : move()]),
        );
        const firstPid = await waitForBlockedBy(session.pid);
        pending.push(
          Promise.allSettled([first === 'create' ? move() : create()]),
        );
        await waitForBlockedBy(firstPid);
      });
      const outcomes = (await Promise.all(pending)).flat();
      for (const result of first === 'create'
        ? outcomes
        : outcomes.slice(0, 1)) {
        if (result.status === 'rejected') throw result.reason;
      }
      const stored = await f.db.execute(sql`
        select scope_id from acceptance_conditions where work_item_id = ${item.id}`);
      if (first === 'create') {
        expect(stored.rows).toEqual([{ scope_id: project.id }]);
      } else {
        expect(outcomes[1]).toMatchObject({
          status: 'rejected',
          reason: { cause: { code: 'VALIDATION' } },
        });
        expect(stored.rows).toEqual([]);
      }
      expect(await f.api(f.root).workItem.get({ id: item.id })).toMatchObject({
        scopeId: project.id,
      });
    } finally {
      await Promise.all(pending);
    }
  },
);
