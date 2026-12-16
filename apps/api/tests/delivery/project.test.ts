import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeEach, expect, test, vi } from 'vitest';
import { auditEvents } from '../../src/core/schema.js';
import { scopeMembers } from '../../src/modules/scopes/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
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
  const root = await makeUser(db, {
    displayName: '虚构负责人',
    mustChangePassword: false,
  });
  const project = await makeProject(db, {
    rootOwnerId: root.userId,
    status: 'active',
  });
  const target = { projectId: project.id };
  const api = callerFor(db, root);
  async function item(title: string, scopeId = project.id) {
    const row = await makeWorkItem(db, {
      title,
      ownerId: root.userId,
      scopeId,
      type: 'deliverable',
    });
    const revision = await api.deliverable.submitRevision({
      deliverableId: row.id,
      label: '样件一版',
      kind: 'physical',
    });
    await api.deliverable.recordAcceptance({
      revisionId: revision.id,
      conclusion: 'pass',
      conditionResults: [],
    });
    return { deliverableId: row.id, revisionId: revision.id };
  }
  const first = await item('交付物一');
  const partial = {
    ...target,
    kind: 'partial' as const,
    items: [first],
    customerConclusion: '客户签收',
    acknowledgedWarnings: [],
    expectedVersion: 1,
  };
  const complete = { ...partial, kind: 'complete' as const, items: [] };
  const training = { text: '现场培训', ownerId: root.userId, plan: '下周培训' };
  const history = () => api.delivery.listForProject(target);
  return {
    db,
    api,
    project,
    root,
    first,
    target,
    partial,
    complete,
    item,
    training,
    history,
  };
}
let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture();
});
const fails = (p: Promise<unknown>, code: string) =>
  expect(p).rejects.toMatchObject({ cause: { code } });

test('AT-22 a partial delivery lists D1 with its revision and customer conclusion and D2 as outstanding', async () => {
  await f.item('交付物二');
  const { id } = await f.api.delivery.recordDelivery({
    ...f.partial,
    outstanding: [{ ...f.training, text: '交付物二' }],
  });
  expect(await f.history()).toMatchObject({
    deliveries: [
      {
        id,
        kind: 'partial',
        customerConclusion: '客户签收',
        actorName: '虚构负责人',
        deliveredItems: [
          {
            ...f.first,
            deliverableTitle: '交付物一',
            revisionLabel: '样件一版',
          },
        ],
      },
    ],
    outstanding: [
      {
        text: '交付物二',
        ownerName: '虚构负责人',
        state: 'open',
        createdByDeliveryId: id,
        fulfilledByDeliveryId: null,
      },
    ],
  });
  expect(await f.api.scope.get({ id: f.project.id })).toMatchObject({
    status: 'active',
    hasPartialDelivery: true,
  });
  await fails(
    f.api.scope.close({ id: f.project.id, expectedVersion: 2 }),
    'INVALID_STATE',
  );
});
test('complete delivery needs every project deliverable covered and no open outstanding item', async () => {
  const second = await f.item('交付物二');
  await f.api.delivery.recordDelivery({
    ...f.partial,
    outstanding: [f.training],
  });
  const [open] = (await f.history()).outstanding;
  expect.assert(open);
  expect(
    await f.api.delivery.previewDelivery({
      ...f.target,
      kind: 'complete',
      items: [],
    }),
  ).toMatchObject({
    uncovered: [{ id: second.deliverableId, canOpen: true }],
    openOutstanding: [{ id: open.id, text: '现场培训' }],
  });
  await fails(
    f.api.delivery.recordDelivery({
      ...f.complete,
      expectedVersion: 2,
      fulfilledOutstandingIds: [open.id],
    }),
    'INVALID_STATE',
  );
  await fails(
    f.api.delivery.recordDelivery({
      ...f.complete,
      expectedVersion: 2,
      items: [second],
    }),
    'INVALID_STATE',
  );
  expect((await f.history()).deliveries).toHaveLength(1);
});
test('a later delivery fulfils the outstanding item and completes the project; the partial record stays', async () => {
  const partial = await f.api.delivery.recordDelivery({
    ...f.partial,
    outstanding: [f.training],
  });
  const [open] = (await f.history()).outstanding;
  expect.assert(open);
  const input = {
    ...f.complete,
    expectedVersion: 2,
    fulfilledOutstandingIds: [open.id.toUpperCase()],
  };
  const api = callerFor(f.db, f.root, randomUUID());
  const complete = await api.delivery.recordDelivery(input);
  expect(await api.delivery.recordDelivery(input)).toEqual(complete);
  expect(await f.history()).toMatchObject({
    deliveries: [{ id: complete.id, kind: 'complete' }, { id: partial.id }],
    outstanding: [
      {
        state: 'fulfilled',
        createdByDeliveryId: partial.id,
        fulfilledByDeliveryId: complete.id,
      },
    ],
  });
  expect(await f.api.scope.get({ id: f.project.id })).toMatchObject({
    status: 'delivered',
  });
});
test('a newer revision or a non-pass delivered revision is warned and the warning is kept on the record', async () => {
  await f.api.delivery.recordDelivery(f.partial);
  const preview = { ...f.target, kind: 'complete' as const, items: [] };
  expect((await f.api.delivery.previewDelivery(preview)).warnings).toEqual([]);
  const newer = await f.api.deliverable.submitRevision({
    deliverableId: f.first.deliverableId,
    label: '第二版',
    kind: 'physical',
  });
  const warnOld = '「交付物一」有比所交付修订更新的修订';
  const warnPass = '「交付物一」所交付修订的最新结论不是验收通过';
  expect((await f.api.delivery.previewDelivery(preview)).warnings).toEqual([
    warnOld,
  ]);
  await fails(
    f.api.delivery.recordDelivery({ ...f.complete, expectedVersion: 2 }),
    'VALIDATION',
  );
  const items = [{ ...f.first, revisionId: newer.id.toUpperCase() }];
  expect(
    (await f.api.delivery.previewDelivery({ ...preview, items })).warnings,
  ).toEqual([warnPass]);
  await f.api.delivery.recordDelivery({
    ...f.partial,
    items,
    expectedVersion: 2,
    acknowledgedWarnings: [warnPass],
  });
  await f.api.delivery.recordDelivery({
    ...f.complete,
    expectedVersion: 3,
    acknowledgedWarnings: [warnPass],
  });
  expect((await f.history()).deliveries.map((r) => r.warnings)).toEqual([
    [warnPass],
    [warnPass],
    [],
  ]);
});
test('outstanding items need an owner and a plan and need not map to a deliverable', async () => {
  const record = f.api.delivery.recordDelivery;
  for (const bad of [{ plan: ' ' }, { text: ' ' }, { ownerId: '' }])
    await expect(
      record({ ...f.partial, outstanding: [{ ...f.training, ...bad }] }),
    ).rejects.toThrow();
  const departed = await makeUser(f.db, { status: 'departed' });
  await fails(
    record({
      ...f.partial,
      outstanding: [{ ...f.training, ownerId: departed.userId }],
    }),
    'INVALID_OWNER',
  );
  await fails(record({ ...f.partial, items: [] }), 'VALIDATION');
  await fails(
    record({ ...f.complete, items: [f.first], outstanding: [f.training] }),
    'VALIDATION',
  );
  await expect(
    record({ ...f.partial, customerConclusion: ' ' }),
  ).rejects.toThrow();
  await record({ ...f.partial, outstanding: [f.training] });
  expect((await f.history()).outstanding).toMatchObject([
    { text: '现场培训', plan: '下周培训' },
  ]);
});
test('a project closes only after complete delivery; a release only after publishing', async () => {
  const release = await makeRelease(f.db, {
    rootOwnerId: f.root.userId,
    status: 'active',
  });
  for (const s of [f.project, release])
    await fails(
      f.api.scope.close({ id: s.id, expectedVersion: 1 }),
      'INVALID_STATE',
    );
  await f.api.delivery.publishRelease({
    releaseId: release.id,
    expectedVersion: 1,
    conditionResults: [],
  });
  await f.api.delivery.recordDelivery({ ...f.complete, items: [f.first] });
  for (const s of [f.project, release]) {
    await f.api.scope.close({ id: s.id.toUpperCase(), expectedVersion: 2 });
    expect((await f.api.scope.get({ id: s.id })).status).toBe('closed');
  }
});
test('项目结项后仍可登记问题并关联到原交付记录', async () => {
  const delivery = await f.api.delivery.recordDelivery({
    ...f.complete,
    items: [f.first],
  });
  await f.api.scope.close({ id: f.project.id, expectedVersion: 2 });
  const issue = await f.api.risk.create({
    kind: 'issue',
    title: '虚构交付后问题',
    handlerId: f.root.userId,
    links: [{ projectDeliveryId: delivery.id }],
  });
  expect((await f.history()).deliveries).toMatchObject([
    { id: delivery.id, linkedRisks: [{ id: issue.id }] },
  ]);
});
test('cancelling needs a reason and works from draft or active only', async () => {
  for (const status of [
    'draft',
    'active',
    'delivered',
    'closed',
    'cancelled',
  ] as const) {
    const scope = await makeProject(f.db, {
      rootOwnerId: f.root.userId,
      status,
    });
    const input = { id: scope.id, expectedVersion: 1, reason: '客户取消' };
    if (status === 'draft' || status === 'active') {
      await expect(
        f.api.scope.cancel({ ...input, reason: ' ' }),
      ).rejects.toThrow();
      await f.api.scope.cancel(input);
      expect(await f.api.scope.get({ id: scope.id })).toMatchObject({
        status: 'cancelled',
        cancelReason: '客户取消',
      });
    } else await fails(f.api.scope.cancel(input), 'INVALID_STATE');
  }
  await expect(
    f.api.scope.update({
      id: f.project.id,
      expectedVersion: 1,
      // @ts-expect-error 普通编辑不能写生命周期状态。
      status: 'closed',
    }),
  ).rejects.toThrow();
});
test('project deliveries are append-only for teamhub_app', async () => {
  const { id } = await f.api.delivery.recordDelivery(f.partial);
  for (const stmt of [
    sql`update project_deliveries set warnings='[]' where id=${id}`,
    sql`delete from project_deliveries where id=${id}`,
  ])
    await expect(f.db.execute(stmt)).rejects.toThrow(/permission denied/);
});
test('delivery validates ownership, revision pairing and outstanding IDs', async () => {
  const other = await makeProject(f.db, {
    rootOwnerId: f.root.userId,
    status: 'active',
  });
  const foreign = await f.item('外部样件', other.id);
  for (const items of [
    [foreign],
    [{ ...f.first, revisionId: foreign.revisionId }],
    [f.first, f.first],
  ])
    await fails(
      f.api.delivery.recordDelivery({ ...f.partial, items }),
      'VALIDATION',
    );
  await f.api.delivery.recordDelivery({
    ...f.partial,
    projectId: other.id,
    items: [foreign],
    outstanding: [f.training],
  });
  const [out] = (await f.api.delivery.listForProject({ projectId: other.id }))
    .outstanding;
  expect.assert(out);
  await fails(
    f.api.delivery.recordDelivery({
      ...f.partial,
      fulfilledOutstandingIds: [out.id],
    }),
    'VALIDATION',
  );
  await f.db
    .update(workItems)
    .set({ status: 'cancelled', cancelReason: '客户取消' })
    .where(eq(workItems.id, f.first.deliverableId));
  await fails(f.api.delivery.recordDelivery(f.partial), 'VALIDATION');
  await f.api.delivery.recordDelivery(f.complete);
});
test('history projects warning and item snapshots through current read access, including inherited warnings', async () => {
  const reader = await makeUser(f.db, { mustChangePassword: false });
  const readerApi = callerFor(f.db, reader);
  await fails(readerApi.delivery.listForProject(f.target), 'INACCESSIBLE');
  await f.db
    .insert(scopeMembers)
    .values({ scopeId: f.project.id, userId: reader.userId });
  await fails(readerApi.delivery.recordDelivery(f.partial), 'INACCESSIBLE');
  const future = await makeProject(f.db, { rootOwnerId: f.root.userId });
  await f.api.deliverable.submitRevision({
    deliverableId: f.first.deliverableId,
    label: '更新版',
    kind: 'physical',
  });
  const warnings = ['「交付物一」有比所交付修订更新的修订'];
  await f.api.delivery.recordDelivery({
    ...f.partial,
    acknowledgedWarnings: warnings,
  });
  await f.api.delivery.recordDelivery({
    ...f.complete,
    expectedVersion: 2,
    acknowledgedWarnings: warnings,
  });
  await f.db
    .update(workItems)
    .set({ scopeId: future.id })
    .where(eq(workItems.id, f.first.deliverableId));
  expect(
    (await readerApi.delivery.listForProject(f.target)).deliveries,
  ).toMatchObject([
    { deliveredItems: [], warnings: [] },
    { deliveredItems: [], warnings: [] },
  ]);
  expect((await f.history()).deliveries[0]?.warnings).toEqual(warnings);
});

test('partial warnings use only this delivery while completion checks the latest delivered revision per item', async () => {
  const newer = await f.api.deliverable.submitRevision({
    deliverableId: f.first.deliverableId,
    label: '更新修订',
    kind: 'physical',
  });
  const history = await f.api.deliverable.get({
    deliverableId: f.first.deliverableId,
  });
  const firstDecision = history.revisions.find(
    (r) => r.id === f.first.revisionId,
  )?.records[0];
  expect.assert(firstDecision);
  await f.api.deliverable.recordAcceptance({
    revisionId: f.first.revisionId,
    correctsRecordId: firstDecision.id,
    conclusion: 'fail',
    findings: '更正尺寸判断',
    conditionResults: [],
  });
  await f.api.deliverable.recordAcceptance({
    revisionId: newer.id,
    conclusion: 'pass',
    conditionResults: [],
  });
  const warnings = [
    '「交付物一」有比所交付修订更新的修订',
    '「交付物一」所交付修订的最新结论不是验收通过',
  ];
  const partial = { ...f.target, kind: 'partial' as const, items: [f.first] };
  expect((await f.api.delivery.previewDelivery(partial)).warnings).toEqual(
    warnings,
  );
  await fails(
    f.api.delivery.recordDelivery({
      ...f.partial,
      acknowledgedWarnings: [...warnings].reverse(),
    }),
    'VALIDATION',
  );
  await f.api.delivery.recordDelivery({
    ...f.partial,
    acknowledgedWarnings: warnings,
  });
  const second = await f.item('交付物二');
  expect(
    (await f.api.delivery.previewDelivery({ ...partial, items: [second] }))
      .warnings,
  ).toEqual([]);
  expect(
    (
      await f.api.delivery.previewDelivery({
        ...partial,
        kind: 'complete',
        items: [second],
      })
    ).warnings,
  ).toEqual(warnings);
});

test('members can read but only root owners or admins can operate, and admin decisions are audited', async () => {
  const member = await makeUser(f.db, { mustChangePassword: false });
  await f.db
    .insert(scopeMembers)
    .values({ scopeId: f.project.id, userId: member.userId });
  const reader = callerFor(f.db, member);
  const target = { id: f.project.id, expectedVersion: 1 };
  await fails(
    reader.delivery.previewDelivery({
      ...f.target,
      kind: 'partial',
      items: [f.first],
    }),
    'INACCESSIBLE',
  );
  await fails(reader.scope.close(target), 'INACCESSIBLE');
  await fails(
    reader.scope.cancel({ ...target, reason: '客户撤销' }),
    'INACCESSIBLE',
  );
  const admin = await makeUser(f.db, {
    roles: ['admin'],
    totpSecret: 'synthetic',
    mustChangePassword: false,
  });
  const api = callerFor(f.db, admin);
  const release = await makeRelease(f.db, {
    rootOwnerId: f.root.userId,
    status: 'published',
  });
  await fails(
    api.scope.cancel({ id: release.id, reason: '撤销', expectedVersion: 1 }),
    'INVALID_STATE',
  );
  await fails(
    api.delivery.recordDelivery({ ...f.partial, projectId: release.id }),
    'VALIDATION',
  );
  const partial = await api.delivery.recordDelivery(f.partial);
  await fails(api.delivery.recordDelivery(f.partial), 'STALE_VERSION');
  expect(
    (await reader.delivery.listForProject(f.target)).deliveries,
  ).toMatchObject([
    { id: partial.id, actorId: admin.userId, actingAs: 'admin' },
  ]);
  await api.scope.cancel({
    ...target,
    expectedVersion: 2,
    reason: '客户取消剩余安排',
  });
  await fails(
    api.delivery.previewDelivery({
      ...f.target,
      kind: 'partial',
      items: [f.first],
    }),
    'INVALID_STATE',
  );
  expect(
    await f.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, f.project.id))
      .orderBy(auditEvents.createdAt),
  ).toMatchObject([
    {
      action: 'delivery.recordDelivery',
      actingAs: 'admin',
      before: { version: 1 },
      after: { deliveryId: partial.id, version: 2 },
    },
    {
      action: 'scope.cancel',
      actingAs: 'admin',
      before: { status: 'active' },
      after: { status: 'cancelled' },
    },
  ]);
  expect(
    (await reader.workItem.get({ id: f.first.deliverableId })).status,
  ).toBe('todo');
});

// 只在本测试库暂停 INSERT：交付记录在覆盖检查后写入，审计在改型后写入。
async function observeAtInsert(
  table: 'project_deliveries' | 'audit_events',
  first: () => Promise<unknown>,
  second: () => Promise<unknown>,
) {
  const gate = await ownerDb().$client.connect();
  const pending: Promise<PromiseSettledResult<unknown>[]>[] = [];
  let outcome: 'finished' | 'waiting';
  let settled: PromiseSettledResult<unknown>[];
  async function blockedBy(pid: number) {
    const result = await f.db.$client.query<{ pid: number }>(
      `select pid from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and $1::int=any(pg_blocking_pids(pid))`,
      [pid],
    );
    return result.rows[0]?.pid;
  }
  try {
    await gate.query('begin');
    await gate.query(`lock table ${table} in share mode`);
    const {
      rows: [{ pid }],
    } = await gate.query('select pg_backend_pid() as pid');
    pending.push(Promise.allSettled([first()]));
    const writer = await vi.waitUntil(() => blockedBy(pid), { timeout: 5000 });
    let finished = false;
    pending.push(
      Promise.allSettled([second()]).then((result) => {
        finished = true;
        return result;
      }),
    );
    outcome = await vi.waitUntil(
      async () => {
        if (finished) return 'finished';
        if (await blockedBy(writer)) return 'waiting';
      },
      { timeout: 5000 },
    );
  } finally {
    await gate.query('rollback');
    gate.release();
    settled = (await Promise.all(pending)).flat();
  }
  for (const result of settled)
    if (result.status === 'rejected') throw result.reason;
  return outcome;
}

test('completion checks coverage before a concurrent task conversion can take effect', async () => {
  const task = await makeWorkItem(f.db, {
    scopeId: f.project.id,
    ownerId: f.root.userId,
  });
  const result = await observeAtInsert(
    'project_deliveries',
    () => f.api.delivery.recordDelivery({ ...f.complete, items: [f.first] }),
    () =>
      f.api.workItem.update({
        id: task.id,
        expectedVersion: task.version,
        type: 'deliverable',
      }),
  );
  expect(result).toBe('waiting');
  expect((await f.history()).deliveries).toMatchObject([
    { kind: 'complete', deliveredItems: [f.first] },
  ]);
});

test.each(['title', 'revision'] as const)(
  'a partial delivery of A allows a concurrent %s edit of B to commit',
  async (edit) => {
    const b = await f.item('交付物二');
    const result = await observeAtInsert(
      'project_deliveries',
      () => f.api.delivery.recordDelivery(f.partial),
      () =>
        edit === 'title'
          ? f.api.workItem.update({
              id: b.deliverableId,
              expectedVersion: 1,
              title: '更新后的标题',
            })
          : f.api.deliverable.submitRevision({
              deliverableId: b.deliverableId,
              label: '二版',
              kind: 'physical',
            }),
    );
    expect(result).toBe('finished');
  },
);

test('a conversion that takes the project lock first makes completion reject the uncovered item', async () => {
  const task = await makeWorkItem(f.db, {
    scopeId: f.project.id,
    ownerId: f.root.userId,
  });
  const result = await observeAtInsert(
    'audit_events',
    () =>
      f.api.workItem.update({
        id: task.id,
        expectedVersion: task.version,
        type: 'deliverable',
      }),
    () =>
      fails(
        f.api.delivery.recordDelivery({ ...f.complete, items: [f.first] }),
        'INVALID_STATE',
      ),
  );
  expect(result).toBe('waiting');
  expect((await f.history()).deliveries).toHaveLength(0);
  expect((await f.api.scope.get({ id: f.project.id })).status).toBe('active');
});
