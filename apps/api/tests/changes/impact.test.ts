import { sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { dependencies } from '../../src/modules/dependencies/schema.js';
import { projectItemRefs } from '../../src/modules/scopes/schema.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';
import { fails, fixture } from './fixture.js';

async function network() {
  const f = await fixture();
  const { db, user, root, scopeId, m } = f;
  const aRoot = await user(),
    bRoot = await user();
  const a = await makeProject(db, { rootOwnerId: aRoot.userId }),
    b = await makeProject(db, { rootOwnerId: bRoot.userId });
  const w = await makeWorkItem(db, {
    scopeId,
    parentId: m.id,
    ownerId: root.userId,
  });
  const ma = await makeWorkItem(db, {
    scopeId: a.id,
    type: 'milestone',
    ownerId: aRoot.userId,
    acceptanceOwnerId: aRoot.userId,
    plannedDue: '2027-05-01',
    description: '内部细节',
  });
  const edge = (upstreamId: string, downstreamId: string) =>
    db
      .insert(dependencies)
      .values({ upstreamId, downstreamId, createdBy: root.userId });
  await edge(w.id, ma.id);
  await db
    .insert(projectItemRefs)
    .values({ projectId: b.id, workItemId: w.id });
  return { ...f, a, b, aRoot, bRoot, w, ma, edge };
}
test('AT-13 the change lists M_A in project A as needing confirmation and project B as reference only', async () => {
  const { api, input, a, b, w, ma } = await network();
  const { affected } = await api().changeRequest.preview(input);
  expect(affected).toHaveLength(2);
  expect(affected).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        scope: expect.objectContaining({ id: a.id }),
        requiresConfirmation: true,
        items: [expect.objectContaining({ id: ma.id, via: 'dependency' })],
      }),
      expect.objectContaining({
        scope: expect.objectContaining({ id: b.id }),
        requiresConfirmation: false,
        items: [expect.objectContaining({ id: w.id, via: 'reference' })],
      }),
    ]),
  );
});
test('impact follows dependencies transitively and skips cancelled ones', async () => {
  const { db, api, input, ma, b, bRoot, edge } = await network();
  const end = await makeWorkItem(db, { scopeId: b.id, ownerId: bRoot.userId });
  await edge(ma.id, end.id);
  const read = async () =>
    (await api().changeRequest.preview(input)).affected.find(
      (row) => row.scope.id === b.id,
    );
  expect(await read()).toMatchObject({ requiresConfirmation: true });
  await db.execute(
    sql`update dependencies set state='cancelled',cancel_reason='取消' where downstream_id=${end.id}`,
  );
  expect(await read()).toMatchObject({ requiresConfirmation: false });
});
test('moved subtrees count, and project references that the move invalidates are listed', async () => {
  const { db, api, root, payload, input, m, draft, b, w } = await network();
  const dest = await makeProject(db, { rootOwnerId: root.userId });
  payload.targets.push({ scopeId: dest.id, draft: null });
  draft.milestones = [];
  payload.moves.push({
    workItemId: m.id,
    toScopeId: dest.id,
    toParentId: null,
  });
  const { affected } = await api().changeRequest.preview(input);
  expect(affected.find((row) => row.scope.id === b.id)).toMatchObject({
    requiresConfirmation: false,
    items: [{ id: w.id, via: 'moved_reference' }],
  });
});
test('targets are never listed as downstream', async () => {
  const { a, aRoot, api, root, input, payload } = await network();
  await api(aRoot).scope.addMember({ scopeId: a.id, userId: root.userId });
  await api(aRoot).baseline.confirm({
    scopeId: a.id,
    expectedVersion: 1,
    externalItemIds: [],
    resources: [],
    externalCommitments: [],
  });
  const base = await api().baseline.current({ scopeId: a.id });
  payload.targets.push({ scopeId: a.id, draft: base?.content ?? null });
  const { affected } = await api().changeRequest.preview(input);
  expect(affected.some((row) => row.scope.id === a.id)).toBe(false);
});
test('readers see what their access allows', async () => {
  const { db, a, ma, aRoot, api, member, user, root, scopeId, input, payload } =
    await network();
  const { id } = await api().changeRequest.submit(input);
  const get = async (actor: typeof root) =>
    api(actor).changeRequest.get({ id });
  const party = await get(aRoot);
  expect(party.currentRevision.targets[0]?.scope.name).toBeTruthy();
  expect(JSON.stringify(party)).not.toContain('虚构客户甲');
  expect(party.currentRevision.targets[0]?.diff).not.toHaveProperty(
    'externalCommitments',
  );
  const item = party.affected
    .flatMap((r) => r.items)
    .find((r) => r.id === ma.id);
  expect(Object.keys(item ?? {}).sort()).toEqual([
    'canOpen',
    'id',
    'ownerName',
    'status',
    'title',
    'via',
  ]);
  await fails(get(await user()), 'INACCESSIBLE');
  await api(aRoot).scope.addMember({ scopeId: a.id, userId: root.userId });
  await api(aRoot).baseline.confirm({
    scopeId: a.id,
    expectedVersion: 1,
    resources: [],
    externalItemIds: [],
    externalCommitments: [],
  });
  payload.targets.push({
    scopeId: a.id,
    draft: (await api().baseline.current({ scopeId: a.id }))?.content ?? null,
  });
  await api().changeRequest.revise({ ...input, id, expectedRevisionNo: 1 });
  const limited = await get(member);
  expect(
    limited.currentRevision.targets.find((t) => t.scope.id === a.id),
  ).toMatchObject({
    scope: { name: null, canOpen: false },
    base: null,
    draft: null,
    diff: null,
  });
  expect(JSON.stringify(limited)).not.toContain(a.name);
  const business = await makeUser(db, {
    mustChangePassword: false,
    roles: ['business'],
  });
  await api().scope.addMember({ scopeId, userId: business.userId });
  expect(JSON.stringify(await get(business))).toContain('虚构客户甲');
});

test('a reader of one target sees its own moves when another target is hidden', async () => {
  const {
    api,
    member,
    payload,
    root,
    input,
    db,
    draft,
    milestone,
    deliverable,
    scopeId,
    d,
  } = await fixture();
  const remote = await makeProject(db, { rootOwnerId: root.userId });
  await api().baseline.confirm({
    scopeId: remote.id,
    expectedVersion: 1,
    resources: [],
    externalItemIds: [],
    externalCommitments: [],
  });
  const base = await api().baseline.current({ scopeId: remote.id });
  payload.targets.push({ scopeId: remote.id, draft: base?.content ?? null });
  milestone.deliverables = [];
  draft.deliverables = [deliverable];
  payload.moves = [{ workItemId: d.id, toScopeId: scopeId, toParentId: null }];
  const { id } = await api().changeRequest.submit(input);
  const detail = await api(member).changeRequest.get({ id });
  expect(detail.currentRevision.moves).toEqual(payload.moves);
  expect(JSON.stringify(detail)).not.toContain(remote.name);
});

test('business access to an external project does not reveal an internal release in the same request', async () => {
  const { db, api, root, input, m, scopeId, draft } = await fixture();
  const reader = await makeUser(db, {
    roles: ['business'],
    mustChangePassword: false,
  });
  const business = api(reader).changeRequest;
  const project = await makeProject(db, {
    rootOwnerId: root.userId,
    isExternal: true,
  });
  await api().baseline.confirm({
    scopeId: project.id,
    expectedVersion: 1,
    externalItemIds: [],
    resources: [],
    externalCommitments: [
      { text: '虚构公开交期', customer: '虚构外部客户', dueDate: null },
    ],
  });
  const release = await api().scope.get({ id: scopeId });
  draft.goal = '内部草稿目标';
  const privateOnly = await api().changeRequest.submit(input);
  const visibleBase = await api().baseline.current({ scopeId: project.id });
  input.payload.targets.push({
    scopeId: project.id,
    draft: visibleBase?.content ?? null,
  });
  const { id } = await api().changeRequest.submit(input);
  // 商务读者具备在 A 发起申请的资格，预览多目标申请仍必须逐一检查可读性。
  await api().scope.addMember({ scopeId: project.id, userId: reader.userId });
  if (!visibleBase) throw new Error('缺少外部项目基线');
  const preview = await business.preview({
    ...input,
    payload: {
      targets: [
        {
          scopeId: project.id,
          draft: { ...visibleBase.content, goal: '调整外部交付' },
        },
      ],
      moves: [],
      outstandingRemovals: [],
    },
  });
  expect(preview.diffs).toMatchObject([{ scopeId: project.id }]);
  await fails(business.preview(input), 'INACCESSIBLE');
  await fails(business.get({ id: privateOnly.id }), 'INACCESSIBLE');
  await fails(business.listForScope({ scopeId }), 'INACCESSIBLE');
  const list = await business.listForScope({ scopeId: project.id });
  expect(list.items.map((r) => r.id)).toEqual([id]);
  const notifications = await db.execute(
    sql`select object_id,title from notifications where recipient_id=${reader.userId} and object_type='change_request'`,
  );
  expect(notifications.rows).toEqual([]);
  const detail = await business.get({ id });
  expect(JSON.stringify(detail)).toContain('虚构外部客户');
  for (const secret of [release.name, m.title, '虚构客户甲', draft.goal])
    for (const response of [detail, list, notifications.rows])
      expect(JSON.stringify(response)).not.toContain(secret);
  expect(
    detail.currentRevision.targets.find((t) => t.scope.id === scopeId),
  ).toMatchObject({
    scope: { name: null, canOpen: false },
    draft: null,
    base: null,
    diff: null,
  });
  await api().changeRequest.revise({
    ...input,
    id,
    expectedRevisionNo: 1,
    marksExternal: true,
  });
  const party = await business.get({ id });
  for (const target of party.currentRevision.targets)
    expect(target.base?.externalCommitments).toHaveLength(1);
  expect(
    party.currentRevision.targets.find((t) => t.scope.id === scopeId),
  ).toMatchObject({
    scope: { name: release.name, canOpen: false },
    draft: { goal: draft.goal },
  });
});

test('two concurrent submissions with reciprocal downstream scopes both commit', async () => {
  const a = await fixture(),
    b = await fixture();
  const { db } = a;
  await db.insert(dependencies).values([
    { upstreamId: a.m.id, downstreamId: b.d.id, createdBy: a.root.userId },
    { upstreamId: b.m.id, downstreamId: a.d.id, createdBy: b.root.userId },
  ]);
  const gate = await db.$client.connect();
  let submissions:
    | Promise<PromiseSettledResult<{ id: string; revisionId: string }>[]>
    | undefined;
  try {
    const pid = (await gate.query('select pg_backend_pid() as pid')).rows[0]
      .pid;
    await gate.query('begin');
    await gate.query(
      'select id from work_items where id=any($1::uuid[]) order by id for update',
      [[a.m.id, b.m.id]],
    );
    submissions = Promise.allSettled([
      a.api().changeRequest.submit(a.input),
      b.api().changeRequest.submit(b.input),
    ]);
    // 新锁序下第二笔会间接等待第一笔。两个事务都进入等待链后再放行，避免依赖调度速度。
    await expect
      .poll(
        async () => {
          const result = await db.$client.query(
            `with recursive waiting(pid) as (select $1::int union select s.pid from pg_stat_activity s join waiting w on w.pid=any(pg_blocking_pids(s.pid)) where s.datname=current_database()) select count(*)::int as n from waiting where pid<>$1::int`,
            [pid],
          );
          return result.rows[0].n;
        },
        { timeout: 7000 },
      )
      .toBe(2);
  } finally {
    await gate.query('rollback');
    gate.release();
  }
  const results = await submissions;
  expect(results?.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
  for (const [i, r] of (results ?? []).entries()) {
    if (r.status !== 'fulfilled') throw r.reason;
    const other = i === 0 ? b : a;
    expect(
      (await other.api().changeRequest.get({ id: r.value.id })).affected,
    ).toMatchObject([
      { scope: { id: other.scopeId }, requiresConfirmation: true },
    ]);
  }
});

test('a revision retries when a newly discovered downstream scope was not locked', async () => {
  const a = await fixture(),
    b = await fixture();
  const { id } = await a.api().changeRequest.submit(a.input);
  const revise = () =>
    a.api().changeRequest.revise({ ...a.input, id, expectedRevisionNo: 1 });
  const gate = await a.db.$client.connect();
  let attempt: Promise<unknown> | undefined;
  try {
    await gate.query('begin');
    const lock = await gate.query(
      'select pg_backend_pid() as pid from scopes where id=$1 for update',
      [a.scopeId],
    );
    attempt = revise().catch((e: unknown) => e);
    await expect
      .poll(
        async () => {
          const result = await a.db.$client.query(
            'select 1 from pg_stat_activity where datname=current_database() and $1=any(pg_blocking_pids(pid))',
            [lock.rows[0].pid],
          );
          return result.rows.length;
        },
        { timeout: 7000 },
      )
      .toBe(1);
    await a.db.insert(dependencies).values({
      upstreamId: a.m.id,
      downstreamId: b.d.id,
      createdBy: a.root.userId,
    });
  } finally {
    await gate.query('rollback');
    gate.release();
  }
  expect(await attempt).toMatchObject({
    cause: { code: 'OPERATION_CONFLICT' },
  });
  expect((await a.api().changeRequest.get({ id })).revisions).toHaveLength(1);
  await revise();
  const result = await a.api().changeRequest.get({ id });
  expect(result.revisions).toHaveLength(2);
  expect(result.affected).toMatchObject([{ scope: { id: b.scopeId } }]);
});

for (const moved of [true, false]) {
  test(
    moved
      ? 'a draft item moved to B is rejected without waiting for B'
      : 'a valid downstream reference only needs a key share lock on B',
    async () => {
      const { db, root, api, scopeId, m, input, draft } = await fixture();
      const b = await makeProject(db, { rootOwnerId: root.userId });
      const item = await makeWorkItem(db, {
        scopeId: moved ? scopeId : b.id,
        ownerId: root.userId,
        type: 'deliverable',
      });
      if (moved) {
        draft.deliverables.push({
          workItemId: item.id,
          title: item.title,
          conditions: [],
          isExternalCommitment: false,
        });
        await api().workItem.move({
          id: item.id,
          expectedVersion: item.version,
          scopeId: b.id,
          parentId: null,
        });
      } else {
        await db.insert(dependencies).values({
          upstreamId: m.id,
          downstreamId: item.id,
          createdBy: root.userId,
        });
      }
      const gate = await db.$client.connect();
      let submission: Promise<unknown> | undefined;
      try {
        await gate.query('begin');
        const lock = await gate.query(
          moved
            ? 'select pg_backend_pid() as pid from scopes where id=$1 for update'
            : 'select pg_backend_pid() as pid from scopes where id=$1 for no key update',
          [b.id],
        );
        let finished = false;
        submission = api()
          .changeRequest.submit(input)
          .catch((error: unknown) => error)
          .finally(() => {
            finished = true;
          });
        // 等到命令结束或 PostgreSQL 确认它在等 B；保持 B 的锁直到断言结束。
        await expect
          .poll(async () => {
            const wait = await db.$client.query(
              'select 1 from pg_stat_activity where datname=current_database() and $1=any(pg_blocking_pids(pid))',
              [lock.rows[0].pid],
            );
            return finished || wait.rows.length > 0;
          })
          .toBe(true);
        expect(finished).toBe(true);
        if (moved)
          expect(await submission).toMatchObject({
            cause: { code: 'VALIDATION' },
          });
        else
          expect(await submission).toMatchObject({
            revisionId: expect.any(String),
          });
      } finally {
        await gate.query('rollback');
        gate.release();
        await submission;
      }
    },
  );
}
