import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { beforeEach, expect, test } from 'vitest';
import type { Actor } from '../../src/core/authz.js';
import { auditEvents, notifications } from '../../src/core/schema.js';
import { dependencies } from '../../src/modules/dependencies/schema.js';
import { sendReminders } from '../../src/modules/jobs/reminders.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';

let root: Actor;
let owner: Actor;
let admin: Actor;
let upstream: Awaited<ReturnType<typeof makeWorkItem>>;
let downstreamScope: string;
const caller = (actor = root) => callerFor(testDb(), actor);
beforeEach(async () => {
  const db = testDb();
  [root, owner, admin] = await Promise.all([
    makeUser(db, { mustChangePassword: false }),
    makeUser(db, { mustChangePassword: false }),
    makeUser(db, {
      roles: ['admin'],
      mustChangePassword: false,
      totpSecret: 'TESTONLY',
    }),
  ]);
  const scope = await makeProject(db, { rootOwnerId: root.userId });
  downstreamScope = (await makeProject(db, { rootOwnerId: root.userId })).id;
  upstream = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: root.userId,
    type: 'deliverable',
    plannedDue: '2026-11-10',
  });
});

async function create(
  kind: 'completion' | 'acceptance' | 'condition',
  confirmerId?: string,
) {
  const downstream = await makeWorkItem(testDb(), {
    scopeId: downstreamScope,
    ownerId: owner.userId,
  });
  return caller().dependency.create({
    upstreamId: upstream.id,
    downstreamId: downstream.id,
    kind,
    ...(kind === 'condition' && { conditionText: '样件已到货', confirmerId }),
  });
}
const submit = (label: string) =>
  caller().deliverable.submitRevision({
    deliverableId: upstream.id,
    label,
    kind: 'physical',
  });
const record = (
  revisionId: string,
  conclusion: 'pass' | 'fail',
  correctsRecordId?: string,
) =>
  caller().deliverable.recordAcceptance({
    revisionId,
    conclusion,
    correctsRecordId,
    conditionResults: [],
    ...(conclusion === 'fail' && { findings: '样件破损' }),
  });
const status = (status: 'done' | 'in_progress', expectedVersion: number) =>
  caller().workItem.setStatus({ id: upstream.id, status, expectedVersion });
async function row(id: string) {
  const [dep] = await testDb()
    .select()
    .from(dependencies)
    .where(eq(dependencies.id, id));
  if (!dep) throw new Error('缺少测试依赖');
  return dep;
}
const confirm = (
  id: string,
  expectedVersion: number,
  actor = owner,
  basis = '到货单已核实',
) => caller(actor).dependency.confirmCondition({ id, basis, expectedVersion });
const review = (
  id: string,
  expectedVersion: number,
  keep: boolean,
  actor = owner,
  basis = '下游已核对',
) =>
  caller(actor).dependency.resolveReview({ id, basis, expectedVersion, keep });
const notices = (id: string, kind: string, actor = owner) =>
  testDb()
    .select()
    .from(notifications)
    .where(
      and(
        eq(notifications.objectId, id),
        eq(notifications.kind, kind),
        eq(notifications.recipientId, actor.userId),
      ),
    );
const fails = (promise: Promise<unknown>, code: string) =>
  expect(promise).rejects.toMatchObject({ cause: { code } });

test('an active acceptance successor prevents retyping its upstream until cancelled', async () => {
  const dep = await create('acceptance');
  await create('completion');
  const retype = () =>
    caller().workItem.update({
      id: upstream.id,
      expectedVersion: upstream.version,
      type: 'task',
    });
  await fails(retype(), 'VALIDATION');
  await caller(owner).dependency.cancel({
    id: dep.id,
    expectedVersion: dep.version,
    reason: '改为跟踪执行完成',
  });
  expect(await retype()).toMatchObject({ id: upstream.id, type: 'task' });
});

test.each([
  ['acceptance', 'in_progress'],
  ['condition', 'in_progress'],
  ['acceptance', 'done'],
  ['condition', 'done'],
] as const)(
  'blocked cross-project %s with upstream %s sends one downstream reminder per interval',
  async (kind, upstreamStatus) => {
    const scheduled = await caller().workItem.update({
      id: upstream.id,
      expectedVersion: upstream.version,
      plannedDue: '2099-11-10',
    });
    const dep = await create(kind);
    await status(upstreamStatus, scheduled.version);
    const panel = () =>
      caller(owner).dependency.listFor({ workItemId: dep.downstreamId });
    expect((await panel()).upstreams).toMatchObject([
      {
        state: 'unmet',
        blocked: false,
        item: { status: upstreamStatus, canOpen: false },
      },
    ]);
    const [blocker] = await testDb()
      .insert(riskItems)
      .values({
        kind: 'blocker',
        title: '虚构上游保密问题',
        handlerId: root.userId,
      })
      .returning();
    if (!blocker) throw new Error('缺少测试阻塞事项');
    await testDb()
      .insert(riskItemLinks)
      .values({ riskItemId: blocker.id, workItemId: upstream.id });
    await fails(
      caller(owner).workItem.get({ id: upstream.id }),
      'INACCESSIBLE',
    );
    expect((await panel()).upstreams).toMatchObject([
      { state: 'unmet', blocked: true },
    ]);
    const reminders = () =>
      testDb()
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.objectId, dep.downstreamId),
            eq(notifications.kind, 'reminder'),
          ),
        );
    for (const time of [
      '2026-11-08T09:00:00+08:00',
      '2026-11-08T09:00:00+08:00',
      '2026-11-08T10:00:00+08:00',
    ]) {
      await sendReminders(testDb(), new Date(time));
    }
    expect(await reminders()).toMatchObject([
      {
        recipientId: owner.userId,
        objectType: 'work_item',
        objectId: dep.downstreamId,
        title: '待处理提醒：前置工作项逾期或受阻，请查看依赖列表',
      },
    ]);
    await sendReminders(testDb(), new Date('2026-11-09T09:00:00+08:00'));
    expect(await reminders()).toHaveLength(2);
  },
);

test('AT-17 one upstream task, three downstream kinds', async () => {
  const completion = await create('completion');
  const acceptance = await create('acceptance');
  const condition = await create('condition');
  await status('done', 1);
  expect(await row(completion.id)).toMatchObject({ state: 'met' });
  expect(await row(acceptance.id)).toMatchObject({
    state: 'unmet',
    metRevisionId: null,
  });
  const r = await submit('初版');
  await record(r.id, 'pass');
  expect(await row(acceptance.id)).toMatchObject({
    state: 'met',
    metRevisionId: r.id,
  });
  expect(await create('acceptance')).toMatchObject({
    state: 'met',
    metRevisionId: r.id,
  });
  expect(await row(condition.id)).toMatchObject({
    state: 'unmet',
    confirmerId: owner.userId,
  });
  await confirm(condition.id, 1);
  expect(await row(condition.id)).toMatchObject({
    state: 'met',
    metBasis: '到货单已核实',
  });
});

test('an older pass with the latest revision in review keeps the acceptance dependency unmet', async () => {
  const old = await submit('旧版');
  const pass = await record(old.id, 'pass');
  const latest = await submit('新版');
  await caller().deliverable.startReview({ revisionId: latest.id });
  const dep = await create('acceptance');
  const fail = await record(old.id, 'fail', pass.id);
  await record(old.id, 'pass', fail.id);
  expect(await row(dep.id)).toMatchObject({
    state: 'unmet',
    metRevisionId: null,
    version: 1,
  });
});

test('an acceptance dependency needs a deliverable upstream', async () => {
  upstream = await makeWorkItem(testDb(), {
    scopeId: upstream.scopeId,
    ownerId: root.userId,
  });
  await fails(create('acceptance'), 'VALIDATION');
});

test('a new revision after met sets review_pending and notifies the downstream owner', async () => {
  const r = await submit('初版');
  await record(r.id, 'pass');
  const dep = await create('acceptance');
  const latest = await submit('新版');
  await record(latest.id, 'pass');
  expect(await row(dep.id)).toMatchObject({
    state: 'met',
    metRevisionId: r.id,
    reviewPending: true,
  });
  expect(await notices(dep.downstreamId, 'dependency_review')).toHaveLength(1);
});

test('correcting the basis pass to fail sets review_pending', async () => {
  const old = await submit('旧版');
  const pass = await record(old.id, 'pass');
  const dep = await create('acceptance');
  const r = await submit('新版');
  await review(dep.id, 2, true);
  const latestPass = await record(r.id, 'pass');
  const other = await create('acceptance');
  await record(old.id, 'fail', pass.id);
  expect(await row(dep.id)).toMatchObject({
    state: 'met',
    reviewPending: true,
    metRevisionId: old.id,
  });
  expect(await row(other.id)).toMatchObject({
    reviewPending: false,
    metRevisionId: r.id,
  });
  await record(r.id, 'fail', latestPass.id);
  expect(await row(other.id)).toMatchObject({
    state: 'met',
    reviewPending: true,
    metRevisionId: r.id,
  });
  expect(await notices(other.downstreamId, 'dependency_review')).toHaveLength(
    1,
  );
  await review(other.id, 2, false);
  expect(await row(other.id)).toMatchObject({
    state: 'unmet',
    reviewPending: false,
    metRevisionId: null,
  });
});

test('keeping the basis clears review_pending; resetting re-evaluates against the latest revision', async () => {
  const old = await submit('初版');
  await record(old.id, 'pass');
  const dep = await create('acceptance');
  await fails(review(dep.id, 1, true), 'INVALID_STATE');
  await submit('第二版');
  await fails(review(dep.id, 2, true, root), 'INACCESSIBLE');
  await fails(review(dep.id, 1, true), 'STALE_VERSION');
  await fails(review(dep.id, 2, true, owner, '   '), 'VALIDATION');
  await review(dep.id, 2, true);
  expect(await row(dep.id)).toMatchObject({
    reviewPending: false,
    state: 'met',
    metRevisionId: old.id,
  });
  const latest = await submit('第三版');
  await record(latest.id, 'pass');
  await review(dep.id.toUpperCase(), 4, false, admin);
  expect(await row(dep.id)).toMatchObject({
    reviewPending: false,
    state: 'met',
    metRevisionId: latest.id,
  });
  const audit = await testDb()
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.objectId, dep.id),
        eq(auditEvents.action, 'dependency.resolveReview'),
      ),
    );
  expect(audit).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        actingAs: 'owner',
        reason: '下游已核对',
        after: expect.objectContaining({ keep: true }),
      }),
      expect.objectContaining({
        actingAs: 'admin',
        reason: '下游已核对',
        after: expect.objectContaining({ keep: false }),
      }),
    ]),
  );
});

test('only the confirmer confirms a condition and must give a basis', async () => {
  const dep = await create('condition');
  expect(await notices(dep.downstreamId, 'dependency_confirm')).toHaveLength(1);
  await fails(confirm(dep.id, 1, root), 'INACCESSIBLE');
  await fails(confirm(dep.id, 1, owner, '  '), 'VALIDATION');
  await confirm(dep.id.toUpperCase(), 1);
  await fails(confirm(dep.id, 2), 'INVALID_STATE');
  const outsider = await makeUser(testDb());
  await fails(create('condition', outsider.userId), 'VALIDATION');
  const departed = await makeUser(testDb(), { status: 'departed' });
  await fails(create('condition', departed.userId), 'VALIDATION');
  const viaAdmin = await create('condition', root.userId);
  expect(
    await notices(viaAdmin.downstreamId, 'dependency_confirm', root),
  ).toHaveLength(0);
  await confirm(viaAdmin.id, 1, admin);
  for (const [id, actingAs] of [
    [dep.id, 'confirmer'],
    [viaAdmin.id, 'admin'],
  ] as const) {
    expect(
      await testDb()
        .select()
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.objectId, id),
            eq(auditEvents.action, 'dependency.confirmCondition'),
          ),
        ),
    ).toMatchObject([{ actingAs }]);
  }
});

test('a cancelled dependency shows cancelled, never met', async () => {
  const dep = await create('acceptance');
  await caller(owner).dependency.cancel({
    id: dep.id,
    reason: '取消等待',
    expectedVersion: 1,
  });
  const r = await submit('初版');
  await record(r.id, 'pass');
  expect(await row(dep.id)).toMatchObject({
    state: 'cancelled',
    reviewPending: false,
    metRevisionId: null,
  });
});

test('the database enforces condition details and the basis revision foreign key', async () => {
  const dep = await create('condition');
  for (const text of [null, ' \t\n']) {
    await expect(
      testDb().execute(
        sql`update dependencies set condition_text=${text} where id=${dep.id}`,
      ),
    ).rejects.toMatchObject({
      code: '23514',
      constraint: 'dependencies_condition_check',
    });
  }
  await expect(
    testDb().execute(
      sql`update dependencies set confirmer_id=null where id=${dep.id}`,
    ),
  ).rejects.toMatchObject({
    code: '23514',
    constraint: 'dependencies_condition_check',
  });
  await expect(
    testDb().execute(
      sql`update dependencies set met_revision_id=${randomUUID()} where id=${dep.id}`,
    ),
  ).rejects.toMatchObject({
    code: '23503',
    constraint: 'dependencies_met_revision_id_revisions_id_fk',
  });
});

test('resetting a completion dependency after the upstream finishes again keeps it met', async () => {
  const dep = await create('completion');
  await status('done', 1);
  await status('in_progress', 2);
  await status('done', 3);
  await review(dep.id, 3, false);
  expect(await row(dep.id)).toMatchObject({
    state: 'met',
    reviewPending: false,
    metBasis: '上游工作项已完成',
  });
});

test('reopening, delaying or cancelling the upstream applies to all three kinds', async () => {
  const completion = await create('completion');
  const acceptance = await create('acceptance');
  const condition = await create('condition');
  const deps = [completion, acceptance, condition];
  await caller().workItem.update({
    id: upstream.id,
    expectedVersion: 1,
    plannedDue: '2026-11-12',
  });
  for (const dep of deps)
    expect(
      await notices(dep.downstreamId, 'dependency_upstream_delayed'),
    ).toHaveLength(1);
  await status('done', 2);
  const r = await submit('初版');
  const pass = await record(r.id, 'pass');
  await confirm(condition.id, 1);
  await status('in_progress', 3);
  for (const dep of deps)
    expect(await row(dep.id)).toMatchObject({
      state: 'met',
      reviewPending: true,
    });
  await record(r.id, 'fail', pass.id);
  for (const dep of deps) {
    await review(dep.id, (await row(dep.id)).version, false);
    expect(await row(dep.id)).toMatchObject({
      state: 'unmet',
      reviewPending: false,
      metBasis: null,
      metRevisionId: null,
    });
  }
  expect(
    await notices(condition.downstreamId, 'dependency_confirm'),
  ).toHaveLength(2);
  await caller().workItem.cancel({
    id: upstream.id,
    expectedVersion: 4,
    reason: '取消样件',
  });
  for (const dep of deps)
    expect(
      await notices(dep.downstreamId, 'dependency_upstream_cancelled'),
    ).toHaveLength(1);
});

test('across scopes the panel still exposes only title, owner and status', async () => {
  const r = await submit('受限修订号');
  await record(r.id, 'pass');
  const dep = await create('acceptance');
  await submit('另一个受限修订号');
  const panel = (actor: Actor) =>
    caller(actor).dependency.listFor({ workItemId: dep.downstreamId });
  const safe = await panel(owner);
  expect(safe.upstreams[0]).toMatchObject({
    item: { canOpen: false },
    kind: 'acceptance',
    metRevision: null,
    canResolveReview: true,
    canConfirm: false,
  });
  expect(JSON.stringify(safe)).not.toContain(r.id);
  expect(JSON.stringify(safe)).not.toContain('受限修订号');
  expect((await panel(root)).upstreams[0]).toMatchObject({
    metRevision: { id: r.id, label: '受限修订号' },
    canResolveReview: false,
  });
  expect(
    JSON.stringify(await notices(dep.downstreamId, 'dependency_review')),
  ).not.toContain('受限修订号');
});
