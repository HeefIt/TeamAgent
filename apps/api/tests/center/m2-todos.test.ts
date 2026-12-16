import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeEach, expect, test, vi } from 'vitest';
import {
  appSettings,
  notifications,
  reminderStates,
} from '../../src/core/schema.js';
import { revisions } from '../../src/modules/deliverables/schema.js';
import { dependencies } from '../../src/modules/dependencies/schema.js';
import { readableRecipient } from '../../src/modules/dependencies/service.js';
import { sendReminders } from '../../src/modules/jobs/reminders.js';
import { users } from '../../src/modules/org/schema.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
import { projectItemRefs, scopes } from '../../src/modules/scopes/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { ownerDb, testDb } from '../helpers/db.js';
import { makeWorkItem } from '../helpers/factory.js';
import { fixture } from '../records/fixture.js';

async function setup() {
  const db = testDb();
  const f = await fixture(db);
  const base = { scopeId: f.scope.id, ownerId: f.owner.userId };
  const milestone = await makeWorkItem(db, {
    ...base,
    type: 'milestone',
    acceptanceOwnerId: f.member.userId,
  });
  const part = await makeWorkItem(db, {
    ...base,
    type: 'work_package',
    parentId: milestone.id,
  });
  const deliverable = await makeWorkItem(db, {
    ...base,
    type: 'deliverable',
    parentId: part.id,
    title: '虚构交付物',
  });
  const revision = await f.api().deliverable.submitRevision({
    deliverableId: deliverable.id,
    kind: 'physical',
    label: '测试修订',
  });
  const [risk] = await db
    .insert(riskItems)
    .values({
      kind: 'issue',
      title: '虚构待判定事项',
      handlerId: f.owner.userId,
    })
    .returning();
  if (!risk) throw new Error('缺少测试事项');
  await db
    .insert(riskItemLinks)
    .values({ riskItemId: risk.id, workItemId: part.id });
  const closing = await makeWorkItem(db, {
    ...base,
    type: 'milestone',
    acceptanceOwnerId: f.member.userId,
  });
  const request = await f
    .api()
    .milestone.requestClose({ milestoneId: closing.id });
  const judgementRequest = await f
    .api()
    .milestone.requestClose({ milestoneId: milestone.id });
  const [review, condition] = await db
    .insert(dependencies)
    .values([
      {
        upstreamId: deliverable.id,
        downstreamId: f.task.id,
        createdBy: f.owner.userId,
        kind: 'acceptance',
        state: 'met',
        reviewPending: true,
      },
      {
        upstreamId: part.id,
        downstreamId: f.task.id,
        createdBy: f.owner.userId,
        kind: 'condition',
        confirmerId: f.member.userId,
        conditionText: '虚构条件',
      },
    ])
    .returning();
  if (!review || !condition) throw new Error('缺少测试依赖');
  const handle = async () => {
    const api = f.api(f.member);
    await api.deliverable.recordAcceptance({
      revisionId: revision.id,
      conclusion: 'pass',
      conditionResults: [],
    });
    await api.risk.judgeBlocking({
      id: risk.id,
      expectedVersion: 1,
      blocksClosure: true,
    });
    await f.api().milestone.withdrawClose({ requestId: judgementRequest.id });
    await api.milestone.decideClose({
      requestId: request.id,
      snapshotHash: request.snapshotHash,
      decision: 'confirm',
      conditionResults: [],
    });
    await f.api().dependency.resolveReview({
      id: review.id,
      keep: true,
      basis: '已复核',
      expectedVersion: 1,
    });
    await api.dependency.confirmCondition({
      id: condition.id,
      basis: '已满足',
      expectedVersion: 1,
    });
  };
  return { ...f, milestone, part, deliverable, closing, risk, request, handle };
}

beforeEach(async () => {
  await ownerDb().execute(sql`truncate users cascade`);
});

test('each new todo kind appears for the right person and moves when the owner changes', async () => {
  const f = await setup();
  const mine = async (actor: typeof f.root) =>
    (await f.api(actor).center.my()).todos.map((t) => [
      t.kind,
      t.objectId,
      t.title,
    ]);
  expect(await mine(f.member)).toEqual(
    expect.arrayContaining([
      ['acceptance', f.deliverable.id, f.deliverable.title],
      ['blocking_judgement', f.risk.id, f.risk.title],
      ['close_confirmation', f.closing.id, f.closing.title],
      ['condition_confirmation', f.task.id, f.task.title],
    ]),
  );
  expect(await mine(f.owner)).toContainEqual([
    'dependency_review',
    f.task.id,
    f.task.title,
  ]);
  expect(await mine(f.root)).toEqual(
    expect.arrayContaining([
      ['close_confirmation', f.closing.id, f.closing.title],
      ['close_confirmation', f.milestone.id, f.milestone.title],
    ]),
  );
  expect(await mine(f.admin)).toEqual([]);
  for (const id of [f.milestone.id, f.closing.id])
    await testDb()
      .update(workItems)
      .set({ acceptanceOwnerId: f.outsider.userId })
      .where(eq(workItems.id, id));
  expect(await mine(f.member)).toEqual([
    ['condition_confirmation', f.task.id, f.task.title],
  ]);
  expect((await mine(f.outsider)).map(([kind]) => kind).sort()).toEqual([
    'acceptance',
    'blocking_judgement',
    'close_confirmation',
    'close_confirmation',
  ]);
});

test.each(['closed', 'cancelled'] as const)(
  '范围进入 %s 后移除五种交付待办',
  async (status) => {
    const f = await setup();
    const kinds = async () => {
      const pages = await Promise.all(
        [f.member, f.owner, f.root].map((a) => f.api(a).center.my()),
      );
      return pages.flatMap((p) => p.todos.map((t) => t.kind));
    };
    const delivery = [
      'acceptance',
      'blocking_judgement',
      'close_confirmation',
      'dependency_review',
      'condition_confirmation',
    ];
    expect(await kinds()).toEqual(expect.arrayContaining(delivery));
    await testDb()
      .update(scopes)
      .set({ status })
      .where(eq(scopes.id, f.scope.id));
    expect((await kinds()).filter((k) => delivery.includes(k))).toEqual([]);
  },
);

test('取消交付物和申请中的里程碑后，不再待验收或待确认', async () => {
  const f = await setup();
  for (const id of [f.deliverable.id, f.closing.id]) {
    const item = await f.api().workItem.get({ id });
    await f.api().workItem.cancel({
      id,
      expectedVersion: item.version,
      reason: '虚构取消原因',
    });
  }
  const kinds = (await f.api(f.member).center.my()).todos.map((t) => t.kind);
  expect(kinds).not.toContain('acceptance');
  expect((await f.api(f.member).center.my()).todos).not.toContainEqual(
    expect.objectContaining({
      kind: 'close_confirmation',
      objectId: f.closing.id,
    }),
  );
  const page = await f.api().center.scopeOwner();
  expect(
    page.milestones.items.find((m) => m.id === f.milestone.id)?.deliverables,
  ).toEqual([]);
});

test.each(['下游完成', '下游取消', '上游取消'])(
  '%s后移除条件确认和依赖复核',
  async (change) => {
    const f = await setup();
    const upstream = change === '上游取消';
    for (const id of upstream ? [f.deliverable.id, f.part.id] : [f.task.id]) {
      await testDb()
        .update(workItems)
        .set(
          change === '下游完成'
            ? { status: 'done' }
            : { status: 'cancelled', cancelReason: '虚构取消原因' },
        )
        .where(eq(workItems.id, id));
    }
    expect(
      (await f.api(f.member).center.my()).todos.map((t) => t.kind),
    ).not.toContain('condition_confirmation');
    expect((await f.api().center.my()).todos.map((t) => t.kind)).not.toContain(
      'dependency_review',
    );
  },
);

test('关联事项仅在重新申请关闭期间进入待判定和催办', async () => {
  const f = await setup();
  const target = { milestoneId: f.closing.id };
  const decision = {
    requestId: f.request.id,
    snapshotHash: f.request.snapshotHash,
    decision: 'confirm' as const,
    conditionResults: [],
  };
  await f.api(f.member).milestone.decideClose(decision);
  await f.api(f.root).milestone.decideClose(decision);
  const [closure] = (await f.api().milestone.closeStatus(target)).history;
  if (!closure) throw new Error('缺少测试关闭记录');
  const risk = await f.api().risk.create({
    kind: 'issue',
    title: '虚构关闭后问题',
    handlerId: f.owner.userId,
    links: [{ milestoneClosureId: closure.id }],
  });
  const pending = async () =>
    (await f.api(f.member).center.my()).todos.some(
      (t) => t.kind === 'blocking_judgement' && t.objectId === risk.id,
    );
  const tick = async () => {
    await sendReminders(testDb(), new Date('2030-01-07T10:00:00+08:00'));
    const notices = await testDb()
      .select()
      .from(notifications)
      .where(eq(notifications.objectId, risk.id));
    return notices
      .filter((n) => n.dedupeKey.startsWith('reminder:blocking_judgement:'))
      .map((n) => n.recipientId);
  };
  expect(await pending()).toBe(false);
  expect(await tick()).toEqual([]);
  await f
    .api(f.root)
    .milestone.reopen({ ...target, riskItemId: risk.id, reason: '虚构复查' });
  expect(await pending()).toBe(false);
  expect(await tick()).toEqual([]);
  const next = await f.api().milestone.requestClose(target);
  expect(await pending()).toBe(true);
  expect(await tick()).toEqual([f.member.userId]);
  await f.api().milestone.withdrawClose({ requestId: next.id });
  expect(await pending()).toBe(false);
});

test('a todo disappears once handled', async () => {
  const f = await setup();
  expect((await f.api(f.member).center.my()).todos).toHaveLength(5);
  await f.handle();
  expect((await f.api(f.member).center.my()).todos).toEqual([]);
  expect((await f.api().center.my()).todos.map((t) => t.kind)).toEqual([
    'risk',
  ]);
  expect((await f.api(f.root).center.my()).todos).toMatchObject([
    { kind: 'close_confirmation' },
  ]);
  // 另一人尚未确认时，实时清单改变，先前确认的人也要重新确认。
  const added = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
    type: 'deliverable',
    parentId: f.closing.id,
  });
  await f.api().deliverable.submitRevision({
    deliverableId: added.id,
    label: '新增修订',
    kind: 'physical',
  });
  expect((await f.api(f.member).center.my()).todos).toContainEqual(
    expect.objectContaining({
      kind: 'close_confirmation',
      objectId: f.closing.id,
    }),
  );
});

test('different milestone reviewers leave a linked judgement to the administrator', async () => {
  const f = await setup();
  const other = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
    type: 'milestone',
    acceptanceOwnerId: f.root.userId,
  });
  await testDb()
    .insert(riskItemLinks)
    .values({ riskItemId: f.risk.id, workItemId: other.id });
  const decision = { id: f.risk.id, expectedVersion: 1, blocksClosure: true };
  for (const reviewer of [f.member, f.root]) {
    expect((await f.api(reviewer).center.my()).todos).not.toContainEqual(
      expect.objectContaining({
        kind: 'blocking_judgement',
        objectId: f.risk.id,
      }),
    );
    await expect(
      f.api(reviewer).risk.judgeBlocking(decision),
    ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
  }
  await sendReminders(testDb(), new Date('2030-01-07T10:00:00+08:00'));
  const notices = await testDb()
    .select()
    .from(notifications)
    .where(eq(notifications.objectId, f.risk.id));
  expect(
    notices.filter((n) =>
      n.dedupeKey.startsWith('reminder:blocking_judgement:'),
    ),
  ).toEqual([]);
  await f.api(f.admin).risk.judgeBlocking(decision);
  expect(await f.api(f.member).risk.get({ id: f.risk.id })).toMatchObject({
    blocksClosure: true,
  });
});

test.each(['验收', '更换根负责人'])(
  '候选选出后提交%s，催办在业务锁内复核后跳过旧收件人',
  async (change) => {
    const db = testDb();
    const f = await fixture(db);
    const item = await makeWorkItem(db, {
      scopeId: f.scope.id,
      ownerId: f.owner.userId,
      type: 'deliverable',
    });
    const rev = await f.api().deliverable.submitRevision({
      deliverableId: item.id,
      label: '虚构并发修订',
      kind: 'physical',
    });
    const gate = await ownerDb().$client.connect();
    const operations: Promise<PromiseSettledResult<unknown>[]>[] = [];
    let settled: PromiseSettledResult<unknown>[];
    const waiter = async (pid: number) =>
      (
        await db.$client.query<{ pid: number }>(
          'select pid from pg_stat_activity where datname=current_database() and $1::int=any(pg_blocking_pids(pid))',
          [pid],
        )
      ).rows[0]?.pid;
    try {
      await gate.query('begin');
      // 暂停真实命令的最后一次写入：业务行锁已持有，候选查询仍只能看到提交前的状态。
      await gate.query('lock table command_receipts in share mode');
      const {
        rows: [{ pid }],
      } = await gate.query('select pg_backend_pid() as pid');
      const writerApi = f.api(f.root, randomUUID());
      operations.push(
        Promise.allSettled([
          change === '验收'
            ? writerApi.deliverable.recordAcceptance({
                revisionId: rev.id,
                conclusion: 'pass',
                conditionResults: [],
              })
            : writerApi.scope.changeRootOwner({
                id: f.scope.id,
                expectedVersion: f.scope.version,
                newOwnerId: f.outsider.userId,
                reason: '虚构交接',
              }),
        ]),
      );
      const writer = await vi.waitUntil(() => waiter(pid), { timeout: 5000 });
      let finished = false;
      operations.push(
        Promise.allSettled([
          sendReminders(db, new Date('2030-01-07T10:00:00+08:00')),
        ]).then((result) => {
          finished = true;
          return result;
        }),
      );
      const observed = await vi.waitUntil(
        async () =>
          finished ? 'finished' : (await waiter(writer)) && 'waiting',
        { timeout: 5000 },
      );
      expect(observed).toBe('waiting');
    } finally {
      await gate.query('rollback');
      gate.release();
      settled = (await Promise.all(operations)).flat();
    }
    for (const result of settled) {
      if (result.status === 'rejected') throw result.reason;
    }
    const notices = await db
      .select()
      .from(notifications)
      .where(eq(notifications.objectId, item.id));
    expect(notices.filter((n) => n.kind === 'reminder')).toEqual([]);
  },
);

test.each(['引用项目根负责人交接', '撤销团队管理者角色'])(
  '%s先提交时，失去唯一读权的条件确认人不收催办',
  async (change) => {
    const db = testDb();
    const f = await fixture(db);
    const reference = change === '引用项目根负责人交接';
    const confirmer = reference ? f.refRoot : f.manager;
    const upstream = await makeWorkItem(db, {
      scopeId: f.scope.id,
      ownerId: f.owner.userId,
    });
    const [condition] = await db
      .insert(dependencies)
      .values({
        upstreamId: upstream.id,
        downstreamId: f.task.id,
        createdBy: f.owner.userId,
        kind: 'condition',
        confirmerId: confirmer.userId,
        conditionText: '虚构核验',
      })
      .returning();
    if (!condition) throw new Error('缺少测试依赖');
    const canRead = () => readableRecipient(db, confirmer.userId, f.task.id);
    expect(await canRead()).toBe(true);
    const gate = await ownerDb().$client.connect();
    let tick: Promise<void> | undefined;
    let edit: Promise<PromiseSettledResult<unknown>[]> | undefined;
    const now = new Date('2030-01-07T10:00:00+08:00');
    try {
      await gate.query('begin');
      await gate.query('lock table reminder_states in share mode');
      tick = sendReminders(db, now);
      await vi.waitUntil(
        async () =>
          (
            await gate.query(`select 1 from pg_stat_activity where datname=current_database()
       and pg_backend_pid()=any(pg_blocking_pids(pid))`)
          ).rowCount,
        { timeout: 5000 },
      );
      edit = Promise.allSettled([
        reference
          ? f.api(f.refRoot).scope.changeRootOwner({
              id: f.refProject.id,
              expectedVersion: f.refProject.version,
              newOwnerId: f.outsider.userId,
              reason: '虚构交接',
            })
          : f.api(f.admin).org.updateRoles({
              userId: confirmer.userId,
              roles: [],
              version: 1,
            }),
      ]);
      await vi.waitUntil(async () => !(await canRead()), { timeout: 5000 });
    } finally {
      await gate.query('rollback');
      gate.release();
      await tick;
      await edit;
    }
    const sent = () =>
      db.select().from(notifications).where(eq(notifications.kind, 'reminder'));
    expect(await sent()).toEqual([]);
    const clocks = await db
      .select()
      .from(reminderStates)
      .where(eq(reminderStates.objectId, condition.id));
    expect(clocks).toEqual([]);
    // 恢复唯一读权后，同一时刻即可发送。
    if (reference)
      await f.api(f.outsider).scope.changeRootOwner({
        id: f.refProject.id,
        expectedVersion: f.refProject.version + 1,
        newOwnerId: f.refRoot.userId,
        reason: '恢复测试读权',
      });
    else
      await f.api(f.admin).org.updateRoles({
        userId: confirmer.userId,
        roles: ['team_manager'],
        version: 2,
      });
    await sendReminders(db, now);
    expect(await sent()).toMatchObject([
      {
        objectId: f.task.id,
        recipientId: confirmer.userId,
        title: `待处理提醒：${f.task.title}`,
      },
    ]);
  },
);

test('pending todos are reminded at the configured interval in working hours only', async () => {
  const f = await setup();
  const db = testDb();
  await db
    .update(appSettings)
    .set({ value: '2' })
    .where(eq(appSettings.key, 'reminder_interval_hours'));
  const tick = (hour: string) =>
    sendReminders(db, new Date(`2030-01-07T${hour}:00+08:00`));
  const reminders = async () =>
    (
      await db
        .select()
        .from(notifications)
        .where(eq(notifications.kind, 'reminder'))
    ).filter((n) => !n.dedupeKey.startsWith('reminder:risk:'));
  await tick('07:00');
  expect(await reminders()).toHaveLength(0);
  await tick('10:00');
  const once = await reminders();
  expect(once.map((n) => n.dedupeKey.split(':')[1]).sort()).toEqual([
    'acceptance',
    'blocking_judgement',
    'close_confirmation',
    'close_confirmation',
    'close_confirmation',
    'close_confirmation',
    'condition_confirmation',
    'dependency_review',
  ]);
  for (const n of once) {
    expect(n.dedupeKey.split(':')).toContain(n.objectId);
    expect(n.dedupeKey).toMatch(/:\d+$/);
  }
  await tick('11:59');
  expect(await reminders()).toHaveLength(8);
  await tick('12:00');
  expect(await reminders()).toHaveLength(16);
  await f.handle();
  await db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.root.userId));
  await tick('15:00');
  expect(await reminders()).toHaveLength(16);
});

test('the milestone owner view shows deliverable acceptance states', async () => {
  const f = await setup();
  await testDb()
    .insert(projectItemRefs)
    .values({ projectId: f.refProject.id, workItemId: f.milestone.id });
  const cards = async (actor: typeof f.owner) =>
    (await f.api(actor).center.scopeOwner()).milestones.items.find(
      (w) => w.id === f.milestone.id,
    );
  const expected = {
    id: f.deliverable.id,
    title: f.deliverable.title,
    state: 'submitted',
  };
  expect(await cards(f.owner)).toMatchObject({ deliverables: [expected] });
  expect(await cards(f.root)).toMatchObject({ deliverables: [expected] });
  expect(await cards(f.refRoot)).toMatchObject({ deliverables: [] });
  await f.handle();
  expect(await cards(f.owner)).toMatchObject({
    deliverables: [{ ...expected, state: 'passed' }],
  });
});

test('a deferred issue still needs a blocking judgement but is not reminded', async () => {
  const f = await setup();
  await f.api().risk.defer({
    id: f.risk.id,
    expectedVersion: 1,
    deferredUntil: '2030-01-15',
  });
  expect((await f.api(f.member).center.my()).todos).toContainEqual(
    expect.objectContaining({
      kind: 'blocking_judgement',
      objectId: f.risk.id,
    }),
  );
  await sendReminders(testDb(), new Date('2030-01-07T10:00:00+08:00'));
  const rows = await testDb()
    .select()
    .from(notifications)
    .where(eq(notifications.kind, 'reminder'));
  expect(rows.map((n) => n.objectId)).not.toContain(f.risk.id);
});

test('legacy nonblocking judgements without a meaningful basis stay pending in the checklist and center', async () => {
  const f = await setup();
  await testDb()
    .update(riskItems)
    .set({
      blocksClosure: false,
      closureBasis: '\uFEFF',
      response: '核对后再关闭',
      dueDate: '2030-01-10',
      judgedBy: f.member.userId,
      judgedAt: new Date(),
    })
    .where(eq(riskItems.id, f.risk.id));
  const api = f.api(f.member);
  const checklist = await api.milestone.closeStatus({
    milestoneId: f.milestone.id,
  });
  expect(checklist.snapshot.risks).toMatchObject([
    { id: f.risk.id, blocksClosure: null },
  ]);
  expect((await api.center.my()).todos).toContainEqual(
    expect.objectContaining({
      kind: 'blocking_judgement',
      objectId: f.risk.id,
    }),
  );
});

test('root fallback acceptances paginate by stable UUID without omissions', async () => {
  const f = await fixture(testDb());
  const items = await testDb()
    .insert(workItems)
    .values(
      Array.from({ length: 51 }, (_, i) => ({
        type: 'deliverable' as const,
        scopeId: f.scope.id,
        ownerId: f.owner.userId,
        title: `虚构页内样件${i}`,
      })),
    )
    .returning();
  await testDb()
    .insert(revisions)
    .values(
      items.map((w) => ({
        deliverableId: w.id,
        submittedBy: f.owner.userId,
        kind: 'physical' as const,
        verifyState: 'unverified' as const,
        label: '一版',
      })),
    );
  const first = await f.api(f.root).center.my();
  expect(first.todos).toHaveLength(50);
  const cursor = first.todoCursors.acceptance;
  expect(cursor).toBeTruthy();
  const next = await f
    .api(f.root)
    .center.my({ cursors: { acceptance: cursor?.toUpperCase() } });
  expect([...first.todos, ...next.todos].map((t) => t.objectId)).toEqual(
    items.map((w) => w.id).sort(),
  );
});
