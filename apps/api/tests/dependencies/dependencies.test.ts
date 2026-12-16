import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { beforeEach, expect, test } from 'vitest';
import type { Actor } from '../../src/core/authz.js';
import type { Db } from '../../src/core/db.js';
import {
  appSettings,
  auditEvents,
  notifications,
} from '../../src/core/schema.js';
import {
  unmetUpstreams,
  waitingDownstreams,
} from '../../src/modules/dependencies/service.js';
import { sendReminders } from '../../src/modules/jobs/reminders.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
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

let db: Db;
let root: Actor;
let owner: Actor;
let other: Actor;
let upstream: typeof workItems.$inferSelect;
let downstream: typeof workItems.$inferSelect;

beforeEach(async () => {
  db = testDb();
  [root, owner, other] = await Promise.all([
    makeUser(db, { mustChangePassword: false }),
    makeUser(db, { mustChangePassword: false }),
    makeUser(db, { mustChangePassword: false }),
  ]);
  const scope = await makeProject(db, { rootOwnerId: root.userId });
  await db
    .insert(scopeMembers)
    .values({ scopeId: scope.id, userId: owner.userId });
  upstream = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: root.userId,
    title: '虚构前置任务',
    plannedDue: '2026-11-07',
    description: '不应外露的虚构说明',
  });
  downstream = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
    title: '虚构后续任务',
  });
});

const caller = (actor = owner, key?: string) => callerFor(db, actor, key);
const create = (actor = owner, key?: string) =>
  caller(actor, key).dependency.create({
    upstreamId: upstream.id,
    downstreamId: downstream.id,
  });
async function failure(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toMatchObject({
    ...(code === 'INACCESSIBLE' ? { code: 'FORBIDDEN' } : {}),
    cause: { code },
  });
}
async function dependency(id: string) {
  const result = await db.execute(
    sql`select * from dependencies where id = ${id}`,
  );
  return result.rows[0];
}
function notices(kind: string) {
  return db
    .select()
    .from(notifications)
    .where(
      and(
        eq(notifications.recipientId, owner.userId),
        eq(notifications.kind, kind),
      ),
    );
}

test('数据库拒绝未知的依赖类型', async () => {
  const row = await create();
  await expect(
    db.execute(sql`update dependencies set kind='unknown' where id=${row.id}`),
  ).rejects.toMatchObject({
    code: '23514',
    constraint: 'dependencies_kind_check',
  });
});

test('the downstream editor creates a completion dependency', async () => {
  await failure(create(other), 'INACCESSIBLE');
  const result = await create();
  expect(result).toMatchObject({
    upstreamId: upstream.id,
    downstreamId: downstream.id,
    kind: 'completion',
    state: 'unmet',
    version: 1,
  });
  expect(await dependency(result.id)).toMatchObject({
    created_by: owner.userId,
    met_revision_id: null,
    condition_text: null,
    confirmer_id: null,
  });
  expect(
    await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, result.id)),
  ).toMatchObject([
    {
      action: 'dependency.create',
      actorId: owner.userId,
      before: {},
      after: { state: 'unmet' },
    },
  ]);
  await failure(
    caller(other).dependency.listFor({ workItemId: downstream.id }),
    'INACCESSIBLE',
  );
  await failure(
    caller().dependency.listFor({ workItemId: randomUUID() }),
    'INACCESSIBLE',
  );
});

test('a cycle is rejected', async () => {
  const third = await makeWorkItem(db, {
    scopeId: upstream.scopeId,
    ownerId: root.userId,
  });
  await create(root);
  await caller(root).dependency.create({
    upstreamId: downstream.id,
    downstreamId: third.id,
  });
  await failure(
    caller(root).dependency.create({
      upstreamId: third.id,
      downstreamId: upstream.id,
    }),
    'INVALID_STATE',
  );
  await failure(
    caller(root).dependency.create({
      upstreamId: upstream.id,
      downstreamId: upstream.id,
    }),
    'INVALID_STATE',
  );
});

test('concurrent opposite edges cannot both pass the cycle check', async () => {
  const results = await Promise.allSettled([
    create(root),
    caller(root).dependency.create({
      upstreamId: downstream.id,
      downstreamId: upstream.id,
    }),
  ]);
  expect(
    results.filter((result) => result.status === 'fulfilled'),
  ).toHaveLength(1);
  expect(results.find((result) => result.status === 'rejected')).toMatchObject({
    reason: { cause: { code: 'INVALID_STATE' } },
  });
});

test('the cycle check reads the graph after acquiring the global lock', async () => {
  const reverse = await caller(root).dependency.create({
    upstreamId: downstream.id,
    downstreamId: upstream.id,
  });
  let pending: ReturnType<typeof create> | undefined;
  await ownerDb().transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext('dependencies'))`,
    );
    const pid = await tx.execute<{ pid: number }>(
      sql`select pg_backend_pid() as pid`,
    );
    pending = create(root);
    void pending.catch(() => undefined);
    await expect
      .poll(async () => {
        const waiting = await db.execute(sql`
        select 1 from pg_locks waiter join pg_locks holder
          on waiter.locktype = holder.locktype and waiter.database = holder.database
          and waiter.classid = holder.classid and waiter.objid = holder.objid
        where holder.pid = ${pid.rows[0]?.pid} and holder.granted
          and not waiter.granted and waiter.locktype = 'advisory'`);
        return waiting.rows.length;
      })
      .toBeGreaterThan(0);
    await tx.execute(
      sql`update dependencies set state = 'cancelled', cancel_reason = '虚构取消反向边' where id = ${reverse.id}`,
    );
  });
  expect(await pending).toMatchObject({ state: 'unmet' });
});

test('a task upstream and a missing condition text fail the respective kind validations', async () => {
  for (const kind of ['acceptance', 'condition'] as const) {
    await failure(
      caller().dependency.create({
        upstreamId: upstream.id,
        downstreamId: downstream.id,
        kind,
      }),
      'VALIDATION',
    );
  }
});

test('upstream done marks the dependency met in the same transaction', async () => {
  const relation = await create();
  await caller(root).workItem.setStatus({
    id: upstream.id,
    expectedVersion: 1,
    status: 'done',
  });
  expect(await dependency(relation.id)).toMatchObject({
    state: 'met',
    version: 2,
    review_pending: false,
    met_revision_id: null,
  });
  await failure(create(root), 'INVALID_STATE');
  const next = await makeWorkItem(db, {
    scopeId: upstream.scopeId,
    ownerId: root.userId,
  });
  expect(
    await caller(root).dependency.create({
      upstreamId: upstream.id,
      downstreamId: next.id,
    }),
  ).toMatchObject({ state: 'met' });
});

test('failure during dependency audit rolls back the upstream completion', async () => {
  const relation = await create();
  await ownerDb().execute(sql`
    create function reject_dependency_audit() returns trigger language plpgsql as $$
    begin
      if NEW.action = 'dependency.met' then raise exception 'synthetic dependency audit failure'; end if;
      return NEW;
    end $$;
    create trigger reject_dependency_audit before insert on audit_events
    for each row execute function reject_dependency_audit()`);
  try {
    await expect(
      caller(root).workItem.setStatus({
        id: upstream.id,
        expectedVersion: 1,
        status: 'done',
      }),
    ).rejects.toThrow();
    expect(await dependency(relation.id)).toMatchObject({
      state: 'unmet',
      version: 1,
    });
    expect(
      await db.select().from(workItems).where(eq(workItems.id, upstream.id)),
    ).toMatchObject([{ status: 'todo', version: 1 }]);
  } finally {
    await ownerDb().execute(
      sql`drop trigger reject_dependency_audit on audit_events; drop function reject_dependency_audit()`,
    );
  }
});

test('reopening a done upstream sets review_pending and notifies the downstream owner', async () => {
  const relation = await create();
  await caller(root).workItem.setStatus({
    id: upstream.id,
    expectedVersion: 1,
    status: 'done',
  });
  await caller(root, '虚构重新打开').workItem.setStatus({
    id: upstream.id,
    expectedVersion: 2,
    status: 'in_progress',
  });
  await caller(root, '虚构重新打开').workItem.setStatus({
    id: upstream.id,
    expectedVersion: 2,
    status: 'in_progress',
  });
  expect(await dependency(relation.id)).toMatchObject({
    state: 'met',
    review_pending: true,
    version: 3,
  });
  expect(await notices('dependency_review')).toMatchObject([
    { objectType: 'work_item', objectId: downstream.id },
  ]);
  await caller(root).workItem.setStatus({
    id: upstream.id,
    expectedVersion: 3,
    status: 'done',
  });
  expect(await dependency(relation.id)).toMatchObject({
    state: 'met',
    review_pending: true,
    version: 3,
  });
});

test('cancelling notifies the downstream owner', async () => {
  const relation = await create();
  await failure(
    caller(other).dependency.cancel({
      id: relation.id,
      expectedVersion: 1,
      reason: '虚构原因',
    }),
    'INACCESSIBLE',
  );
  await expect(
    caller().dependency.cancel({
      id: relation.id,
      expectedVersion: 1,
      reason: '  ',
    }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await failure(
    caller().dependency.cancel({
      id: relation.id,
      expectedVersion: 2,
      reason: '虚构原因',
    }),
    'STALE_VERSION',
  );
  await caller(owner, '虚构取消').dependency.cancel({
    id: relation.id,
    expectedVersion: 1,
    reason: '虚构不再等待',
  });
  await caller(owner, '虚构取消').dependency.cancel({
    id: relation.id,
    expectedVersion: 1,
    reason: '虚构不再等待',
  });
  expect(await dependency(relation.id)).toMatchObject({
    state: 'cancelled',
    cancel_reason: '虚构不再等待',
    version: 2,
  });
  expect(await notices('dependency_cancelled')).toHaveLength(1);
  await caller(root).workItem.setStatus({
    id: upstream.id,
    expectedVersion: 1,
    status: 'done',
  });
  expect(await dependency(relation.id)).toMatchObject({
    state: 'cancelled',
    version: 2,
  });
  // 已取消边不再参与防环。
  await caller(root).dependency.create({
    upstreamId: downstream.id,
    downstreamId: upstream.id,
  });
});

test('across scopes the other side shows only title, owner and status', async () => {
  const foreign = await makeProject(db, { rootOwnerId: other.userId });
  const secret = await makeWorkItem(db, {
    scopeId: foreign.id,
    ownerId: other.userId,
    title: '虚构外部前置',
    description: '不可外露的虚构详情',
  });
  const admin = await makeUser(db, {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  });
  await caller(admin).dependency.create({
    upstreamId: secret.id,
    downstreamId: downstream.id,
  });
  const result = await caller().dependency.listFor({
    workItemId: downstream.id,
  });
  expect(result.upstreams[0]?.item).toEqual({
    id: secret.id,
    title: '虚构外部前置',
    ownerName: '虚构成员',
    status: 'todo',
    canOpen: false,
  });
  const reverse = await caller(other).dependency.listFor({
    workItemId: secret.id,
  });
  expect(reverse.downstreams[0]?.item).toEqual({
    id: downstream.id,
    title: '虚构后续任务',
    ownerName: '虚构成员',
    status: 'todo',
    canOpen: false,
  });
  expect(result.upstreams[0]).not.toHaveProperty('description');
  await failure(caller().workItem.get({ id: secret.id }), 'INACCESSIBLE');
});

test('an overdue unmet upstream reminds the downstream owner at the reminder interval', async () => {
  const relation = await create();
  await db
    .update(appSettings)
    .set({ value: '24' })
    .where(eq(appSettings.key, 'reminder_interval_hours'));
  for (const time of [
    '2026-11-08T09:00:00+08:00',
    '2026-11-08T10:00:00+08:00',
    '2026-11-09T09:00:00+08:00',
  ]) {
    await sendReminders(db, new Date(time));
  }
  expect(
    (await notices('reminder')).filter((row) =>
      row.dedupeKey.includes(relation.id),
    ),
  ).toMatchObject([
    { objectId: downstream.id, objectType: 'work_item' },
    { objectId: downstream.id, objectType: 'work_item' },
  ]);
  await caller(root).workItem.setStatus({
    id: upstream.id,
    expectedVersion: 1,
    status: 'done',
  });
  await sendReminders(db, new Date('2026-11-10T09:00:00+08:00'));
  expect(
    (await notices('reminder')).filter((row) =>
      row.dedupeKey.includes(relation.id),
    ),
  ).toHaveLength(2);
});

test('unmet refs exclude satisfied and cancelled dependencies and never imply open access', async () => {
  const relation = await create();
  expect(await unmetUpstreams(db, downstream.id)).toEqual([
    {
      id: upstream.id,
      title: '虚构前置任务',
      ownerName: '虚构成员',
      status: 'todo',
      canOpen: false,
    },
  ]);
  expect(await waitingDownstreams(db, upstream.id)).toEqual([
    {
      id: downstream.id,
      title: '虚构后续任务',
      ownerName: '虚构成员',
      status: 'todo',
      canOpen: false,
    },
  ]);
  await caller(root).workItem.setStatus({
    id: upstream.id,
    expectedVersion: 1,
    status: 'done',
  });
  expect(await unmetUpstreams(db, downstream.id)).toEqual([]);
  expect(await waitingDownstreams(db, upstream.id)).toEqual([]);
  await caller().dependency.cancel({
    id: relation.id,
    expectedVersion: 2,
    reason: '虚构取消',
  });
  expect(await waitingDownstreams(db, upstream.id)).toEqual([]);
});

test('cancelling an upstream keeps met state for review without sending an unmet-dependency cancellation notice', async () => {
  const relation = await create();
  await caller(root).workItem.setStatus({
    id: upstream.id,
    expectedVersion: 1,
    status: 'done',
  });
  await caller(root).workItem.cancel({
    id: upstream.id,
    expectedVersion: 2,
    reason: '虚构上游取消',
  });
  expect(await dependency(relation.id)).toMatchObject({
    state: 'met',
    review_pending: true,
  });
  expect(await notices('dependency_upstream_cancelled')).toEqual([]);
});

test('ordinary ancestors and scope root owners can create but cannot cancel dependencies', async () => {
  const parent = await makeWorkItem(db, {
    scopeId: downstream.scopeId,
    type: 'work_package',
    ownerId: other.userId,
  });
  await db
    .update(workItems)
    .set({ parentId: parent.id })
    .where(eq(workItems.id, downstream.id));
  const relation = await create(other);
  for (const actor of [other, root]) {
    expect(
      await caller(actor).dependency.listFor({ workItemId: downstream.id }),
    ).toMatchObject({
      canCreate: true,
      upstreams: [{ canCancel: false }],
    });
    await failure(
      caller(actor).dependency.cancel({
        id: relation.id,
        expectedVersion: 1,
        reason: '虚构越权取消',
      }),
      'INACCESSIBLE',
    );
  }
  expect(await dependency(relation.id)).toMatchObject({
    state: 'unmet',
    version: 1,
  });
});

test.each(['milestone_owner', 'admin'] as const)(
  'the %s can cancel a dependency',
  async (role) => {
    const milestone = await makeWorkItem(db, {
      scopeId: downstream.scopeId,
      type: 'milestone',
      ownerId: other.userId,
      acceptanceOwnerId: root.userId,
    });
    const parent = await makeWorkItem(db, {
      scopeId: downstream.scopeId,
      parentId: milestone.id,
      type: 'work_package',
      ownerId: root.userId,
    });
    await db
      .update(workItems)
      .set({ parentId: parent.id })
      .where(eq(workItems.id, downstream.id));
    const actor =
      role === 'admin'
        ? await makeUser(db, {
            roles: ['admin'],
            mustChangePassword: false,
            totpSecret: 'TESTONLY',
          })
        : other;
    const relation = await create();
    expect(
      (await caller(actor).dependency.listFor({ workItemId: downstream.id }))
        .upstreams[0],
    ).toMatchObject({ canCancel: true });
    await caller(actor).dependency.cancel({
      id: relation.id,
      expectedVersion: 1,
      reason: '虚构授权取消',
    });
    expect(await dependency(relation.id)).toMatchObject({ state: 'cancelled' });
  },
);

async function acrossScope(kind: 'project' | 'release' = 'project') {
  const scope = await (kind === 'project' ? makeProject : makeRelease)(db, {
    rootOwnerId: root.userId,
  });
  upstream = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: root.userId,
    title: '虚构跨范围前置',
    plannedDue: '2026-11-10',
  });
}

test.each([
  { due: null, status: 'open' as const },
  { due: null, status: 'deferred' as const },
  { due: '2026-11-20', status: 'open' as const },
  { due: '2026-11-20', status: 'deferred' as const },
])(
  'a blocked upstream reminds at the interval with due=$due and blocker=$status',
  async ({ due, status }) => {
    await acrossScope();
    await db
      .update(workItems)
      .set({ plannedDue: due })
      .where(eq(workItems.id, upstream.id));
    const relation = await create(root);
    // 暂缓分支同时覆盖子树内被判定阻断的 issue，与 hasOpenBlocker 保持一致。
    const target =
      status === 'deferred'
        ? await makeWorkItem(db, {
            scopeId: upstream.scopeId,
            parentId: upstream.id,
            ownerId: root.userId,
          })
        : upstream;
    const [blocker] = await db
      .insert(riskItems)
      .values({
        kind: status === 'deferred' ? 'issue' : 'blocker',
        title: '虚构未关闭阻塞',
        handlerId: root.userId,
        status,
        ...(status === 'deferred'
          ? {
              deferredUntil: '2026-12-01',
              deferredFrom: 'open' as const,
              blocksClosure: true,
              judgedBy: root.userId,
              judgedAt: new Date(),
            }
          : {}),
      })
      .returning();
    if (!blocker) throw new Error('缺少虚构阻塞');
    await db
      .insert(riskItemLinks)
      .values({ riskItemId: blocker.id, workItemId: target.id });
    for (const time of [
      '2026-11-08T09:00:00+08:00',
      '2026-11-08T10:00:00+08:00',
      '2026-11-09T09:00:00+08:00',
    ]) {
      await sendReminders(db, new Date(time));
    }
    const reminders = () =>
      notices('reminder').then((rows) =>
        rows.filter((row) => row.dedupeKey.includes(relation.id)),
      );
    expect(await reminders()).toMatchObject([
      { objectType: 'work_item', objectId: downstream.id },
      { objectType: 'work_item', objectId: downstream.id },
    ]);
    await db
      .update(riskItems)
      .set({
        status: 'closed',
        deferredUntil: null,
        deferredFrom: null,
        closeResult: '虚构阻塞已解除',
      })
      .where(eq(riskItems.id, blocker.id));
    await sendReminders(db, new Date('2026-11-10T09:00:00+08:00'));
    expect(await reminders()).toHaveLength(2);
  },
);

test.each([
  { action: 'delay', scope: 'same' },
  { action: 'delay', scope: 'project' },
  { action: 'delay', scope: 'release' },
  { action: 'cancel', scope: 'same' },
  { action: 'cancel', scope: 'project' },
  { action: 'cancel', scope: 'release' },
] as const)(
  '$action immediately notifies unmet downstreams only across scopes ($scope)',
  async ({ action, scope }) => {
    if (scope !== 'same') await acrossScope(scope);
    await create(root);
    const input = { id: upstream.id, expectedVersion: 1 };
    for (let attempt = 0; attempt < 2; attempt++) {
      const commands = caller(root, '虚构幂等上游变化');
      if (action === 'delay')
        await commands.workItem.update({ ...input, plannedDue: '2026-11-12' });
      else await commands.workItem.cancel({ ...input, reason: '虚构上游取消' });
    }
    const kind =
      action === 'delay'
        ? 'dependency_upstream_delayed'
        : 'dependency_upstream_cancelled';
    const expected = scope === 'same' ? 0 : 1;
    const rows = await notices(kind);
    expect(rows).toHaveLength(expected);
    if (expected) {
      expect(rows[0]).toMatchObject({
        objectType: 'work_item',
        objectId: downstream.id,
      });
      expect(rows[0]?.dedupeKey).toBeTruthy();
      expect(rows[0]?.title).not.toContain('虚构跨范围前置');
    }
    if (action === 'delay') {
      await caller(root).workItem.update({
        id: upstream.id,
        expectedVersion: 2,
        plannedDue: '2026-11-12',
        title: '虚构只改标题',
      });
      await caller(root).workItem.update({
        id: upstream.id,
        expectedVersion: 3,
        plannedDue: '2026-11-11',
      });
      expect(await notices(kind)).toHaveLength(expected);
      await caller(root).workItem.update({
        id: upstream.id,
        expectedVersion: 4,
        plannedDue: '2026-11-13',
      });
      expect(await notices(kind)).toHaveLength(expected * 2);
    }
  },
);

test.each([
  { action: 'delay', state: 'met' },
  { action: 'delay', state: 'cancelled' },
  { action: 'cancel', state: 'met' },
  { action: 'cancel', state: 'cancelled' },
] as const)(
  '$action does not send an unmet-dependency change notification for a $state dependency',
  async ({ action, state }) => {
    await acrossScope();
    const relation = await create(root);
    let version = 1;
    if (state === 'met') {
      await caller(root).workItem.setStatus({
        id: upstream.id,
        expectedVersion: version++,
        status: 'done',
      });
    } else {
      await caller().dependency.cancel({
        id: relation.id,
        expectedVersion: 1,
        reason: '虚构取消依赖',
      });
    }
    if (action === 'delay')
      await caller(root).workItem.update({
        id: upstream.id,
        expectedVersion: version,
        plannedDue: '2026-11-12',
      });
    else
      await caller(root).workItem.cancel({
        id: upstream.id,
        expectedVersion: version,
        reason: '虚构取消上游',
      });
    expect(
      await notices(
        action === 'delay'
          ? 'dependency_upstream_delayed'
          : 'dependency_upstream_cancelled',
      ),
    ).toEqual([]);
  },
);

test.each(['delay', 'cancel'] as const)(
  'a failed $action notification rolls back the work item, dependency and audit',
  async (action) => {
    await acrossScope();
    const relation = await create(root);
    await ownerDb().execute(sql`
    create function reject_upstream_notice() returns trigger language plpgsql as $$
    begin
      if NEW.kind in ('dependency_upstream_delayed', 'dependency_upstream_cancelled') then
        raise exception 'synthetic upstream notification failure';
      end if;
      return NEW;
    end $$;
    create trigger reject_upstream_notice before insert on notifications
    for each row execute function reject_upstream_notice()`);
    try {
      const commands = caller(root);
      await expect(
        action === 'delay'
          ? commands.workItem.update({
              id: upstream.id,
              expectedVersion: 1,
              plannedDue: '2026-11-12',
            })
          : commands.workItem.cancel({
              id: upstream.id,
              expectedVersion: 1,
              reason: '虚构上游取消',
            }),
      ).rejects.toThrow();
      expect(
        await db.select().from(workItems).where(eq(workItems.id, upstream.id)),
      ).toMatchObject([
        { status: 'todo', plannedDue: '2026-11-10', version: 1 },
      ]);
      expect(await dependency(relation.id)).toMatchObject({
        state: 'unmet',
        version: 1,
      });
      expect(
        await db
          .select()
          .from(auditEvents)
          .where(eq(auditEvents.objectId, upstream.id)),
      ).toEqual([]);
    } finally {
      await ownerDb().execute(
        sql`drop trigger reject_upstream_notice on notifications; drop function reject_upstream_notice()`,
      );
    }
  },
);

test('unmet dependencies show a computed blocker for overdue or deferred blockers only while unmet', async () => {
  const relation = await create();
  expect(
    (await caller().dependency.listFor({ workItemId: downstream.id }))
      .upstreams[0],
  ).toMatchObject({ blocked: true });
  await db
    .update(workItems)
    .set({ plannedDue: null })
    .where(eq(workItems.id, upstream.id));
  expect(
    (await caller().dependency.listFor({ workItemId: downstream.id }))
      .upstreams[0],
  ).toMatchObject({ blocked: false });
  const [blocker] = await db
    .insert(riskItems)
    .values({
      kind: 'blocker',
      title: '虚构暂缓阻塞',
      handlerId: root.userId,
      status: 'deferred',
      deferredUntil: '2026-12-01',
      deferredFrom: 'open',
    })
    .returning();
  if (!blocker) throw new Error('缺少虚构阻塞');
  await db
    .insert(riskItemLinks)
    .values({ riskItemId: blocker.id, workItemId: upstream.id });
  expect(
    (await caller().dependency.listFor({ workItemId: downstream.id }))
      .upstreams[0],
  ).toMatchObject({ blocked: true });
  await caller().dependency.cancel({
    id: relation.id,
    expectedVersion: 1,
    reason: '虚构取消',
  });
  expect(
    (await caller().dependency.listFor({ workItemId: downstream.id }))
      .upstreams[0],
  ).toMatchObject({ blocked: false });
});
