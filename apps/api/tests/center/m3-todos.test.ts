import { sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { todayInShanghai } from '../../src/core/calendar.js';
import { changeTodoQuery } from '../../src/modules/center/changeTodos.js';
import { dependencies } from '../../src/modules/dependencies/schema.js';
import { sendReminders } from '../../src/modules/jobs/reminders.js';
import { fixture } from '../changes/fixture.js';
import { makeUser } from '../helpers/factory.js';

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function kinds(f: Fixture, objectId: string, actor = f.root) {
  return (await f.api(actor).center.my()).todos
    .filter((t) => t.objectId === objectId)
    .map((t) => t.kind);
}
const grant = (f: Fixture) =>
  f.api().delegation.create({
    scopeId: f.scopeId,
    delegateId: f.member.userId,
    validFrom: '2020-01-01',
    validTo: '2099-12-31',
  });

async function finishInput(f: Fixture) {
  const { id, version } = await f.api().scope.get({ id: f.scopeId });
  return { id, expectedVersion: version };
}
async function publish(f: Fixture) {
  await f.api().delivery.publishRelease({
    releaseId: f.scopeId,
    expectedVersion: (await finishInput(f)).expectedVersion,
    conditionResults: [],
    note: '同意发布',
  });
}

test('取消目标会撤回申请、通知申请人、停止待办和催办，并结束代理', async () => {
  const f = await fixture();
  await grant(f);
  const req = await f.api(f.member).changeRequest.submit(f.input);
  expect(await kinds(f, req.id)).toEqual(['change_approval']);
  await f.api().scope.cancel({ ...(await finishInput(f)), reason: '取消试制' });
  const reason = '因版本取消，变更申请已撤回';
  expect(await f.api(f.member).changeRequest.get({ id: req.id })).toMatchObject(
    {
      state: 'withdrawn',
      endedAt: expect.anything(),
    },
  );
  expect(
    (
      await f.db.execute(sql`select reason from audit_events
    where object_id=${req.id} and action='changeRequest.withdraw'`)
    ).rows,
  ).toEqual([{ reason }]);
  expect(
    (
      await f.db.execute(sql`select title from notifications where
    recipient_id=${f.member.userId} and object_id=${req.id} and title=${reason}`)
    ).rows,
  ).toHaveLength(1);
  expect(await kinds(f, req.id)).toEqual([]);
  await sendReminders(f.db, new Date('2030-01-07T10:00:00+08:00'));
  expect(
    (
      await f.db.execute(
        sql`select id from notifications where kind='reminder' and object_id=${req.id}`,
      )
    ).rows,
  ).toEqual([]);
  expect(await f.api().delegation.list({ scopeId: f.scopeId })).toMatchObject([
    { status: 'ended', endReason: '版本已结束' },
  ]);
});

test('待决申请阻止目标结项，撤回后结项会结束代理', async () => {
  const f = await fixture();
  await grant(f);
  const req = await f.api().changeRequest.submit(f.input);
  await publish(f);
  const close = await finishInput(f);
  await expect(f.api().scope.close(close)).rejects.toMatchObject({
    cause: {
      code: 'INVALID_STATE',
      message: '该项目或版本有待决的变更申请，请先处理',
    },
  });
  expect(await f.api().delegation.list({ scopeId: f.scopeId })).toMatchObject([
    { status: 'active' },
  ]);
  await f.api().changeRequest.withdraw({ id: req.id, expectedVersion: 1 });
  await f.api().scope.close(close);
  expect(await f.api().delegation.list({ scopeId: f.scopeId })).toMatchObject([
    { status: 'ended', endReason: '版本已结束' },
  ]);
});

test.each([false, true])(
  '下游结项后只作提示，其余各方可继续处理（已要求纳入 %s）',
  async (inclusion) => {
    const f = await fixture(),
      down = await fixture();
    await f.db.insert(dependencies).values({
      upstreamId: f.m.id,
      downstreamId: down.d.id,
      createdBy: f.root.userId,
    });
    const req = await f.api().changeRequest.submit(f.input);
    expect(await kinds(f, req.id, down.root)).toEqual([
      'downstream_confirmation',
    ]);
    if (inclusion)
      await down.api().changeRequest.decide({
        ...req,
        scopeId: down.scopeId,
        kind: 'require_inclusion',
        comment: '请纳入',
      });
    await publish(down);
    await down.api().scope.close(await finishInput(down));
    const detail = await f.api().changeRequest.get({ id: req.id });
    const preview = await f.api().changeRequest.preview(f.input);
    for (const result of [detail, preview])
      expect(result.affected).toMatchObject([
        { scope: { id: down.scopeId }, requiresConfirmation: false },
      ]);
    expect(detail.status.downstream).toEqual([]);
    expect(await kinds(f, req.id, down.root)).toEqual([]);
    expect(await kinds(f, req.id)).toEqual(['change_approval']);
    expect(
      await f
        .api()
        .changeRequest.decide({ ...req, scopeId: f.scopeId, kind: 'approve' }),
    ).toMatchObject({ effective: true });
  },
);

test('each change todo goes to the right people', async () => {
  const f = await fixture(),
    downstream = await fixture();
  await f.db.insert(dependencies).values({
    upstreamId: f.m.id,
    downstreamId: downstream.d.id,
    createdBy: f.root.userId,
  });
  await grant(downstream);
  const business = await makeUser(f.db, {
    roles: ['business'],
    mustChangePassword: false,
  });
  await f
    .api()
    .scope.addMember({ scopeId: f.scopeId, userId: business.userId });
  const outsider = await makeUser(f.db, {
    roles: ['business'],
    mustChangePassword: false,
  });
  const admin = await makeUser(f.db, {
    roles: ['admin'],
    totpSecret: 'synthetic',
    mustChangePassword: false,
  });
  const revision = await f.api().deliverable.submitRevision({
    deliverableId: f.d.id,
    kind: 'physical',
    label: '样件',
  });
  const [condition] = (await f.api().condition.list({ workItemId: f.d.id }))
    .items;
  expect.assert(condition);
  await f.api().deliverable.recordAcceptance({
    revisionId: revision.id,
    conclusion: 'pass',
    conditionResults: [
      { conditionVersionId: condition.versionId, result: 'met' },
    ],
  });
  f.deliverable.conditions.push({ text: '复核包装' });
  const request = await f.api().changeRequest.submit(f.input);
  expect(await kinds(f, request.id)).toEqual(['change_approval']);
  for (const actor of [downstream.root, downstream.member])
    expect(await kinds(f, request.id, actor)).toEqual([
      'downstream_confirmation',
    ]);
  expect(await kinds(f, request.id, business)).toEqual([]);
  // 模拟提交后当前工作项新增的对外标记，原修订没有静态触发。
  await f.db.execute(
    sql`update work_items set is_external_commitment=true where id=${f.m.id}`,
  );
  expect(await kinds(f, request.id, business)).toEqual([
    'external_confirmation',
  ]);
  expect(await kinds(f, request.id, outsider)).toEqual([
    'external_confirmation',
  ]);
  const view = await f.api(outsider).changeRequest.get({ id: request.id });
  expect(view.affected).toMatchObject([
    {
      scope: { id: downstream.scopeId, name: null, canOpen: false },
      items: [
        { id: downstream.d.id, title: downstream.d.title, canOpen: false },
      ],
    },
  ]);
  expect(await kinds(f, request.id, admin)).toEqual([]);
  await sendReminders(f.db, new Date('2030-01-07T10:00:00+08:00'));
  const sent = (id: string) =>
    f.db.execute(
      sql`select recipient_id from notifications where kind='reminder' and object_id=${id}`,
    );
  expect(
    (await sent(request.id)).rows.map((r) => r.recipient_id).sort(),
  ).toEqual(
    [f.root, downstream.root, downstream.member, business, outsider]
      .map((u) => u.userId)
      .sort(),
  );
  await downstream.api().changeRequest.decide({
    ...request,
    scopeId: downstream.scopeId,
    kind: 'no_impact',
  });
  expect(await kinds(f, request.id, downstream.member)).toEqual([]);
  await f.api(business).changeRequest.recordExternalConfirmation({
    ...request,
    form: 'oral',
    confirmer: '虚构客户',
    confirmedOn: '2026-11-27',
    content: '已确认',
  });
  expect(await kinds(f, request.id, business)).toEqual([]);
  await f
    .api()
    .changeRequest.decide({ ...request, scopeId: f.scopeId, kind: 'approve' });
  const reviewer = await f.user();
  for (const [id, assignment] of [
    [f.m.id, { acceptanceOwnerId: reviewer.userId }],
    [f.d.id, { ownerId: f.member.userId }],
  ] as const) {
    const item = await f.api().workItem.get({ id });
    await f.api().workItem.update({
      id,
      expectedVersion: item.version,
      ...assignment,
      reason: '分别指定交付与验收负责人',
    });
  }
  expect((await f.api(reviewer).center.my()).todos).toContainEqual(
    expect.objectContaining({
      kind: 'recheck_decision',
      objectId: f.d.id,
      objectType: 'work_item',
      title: f.d.title,
    }),
  );
  for (const actor of [admin, f.root, f.member])
    expect(await kinds(f, f.d.id, actor)).not.toContain('recheck_decision');
  await sendReminders(f.db, new Date('2030-01-08T10:00:00+08:00'));
  expect((await sent(f.d.id)).rows).toEqual([
    { recipient_id: reviewer.userId },
  ]);
});

test('历史待决申请只要有一个当前目标已结束，三个变更待办和催办都停止', async () => {
  const f = await fixture(),
    other = await fixture(),
    down = await fixture();
  await other
    .api()
    .scope.addMember({ scopeId: other.scopeId, userId: f.root.userId });
  f.payload.targets.push(other.target);
  const business = await makeUser(f.db, {
    roles: ['business'],
    mustChangePassword: false,
  });
  await f
    .api()
    .scope.addMember({ scopeId: f.scopeId, userId: business.userId });
  await f.db.insert(dependencies).values({
    upstreamId: f.m.id,
    downstreamId: down.d.id,
    createdBy: f.root.userId,
  });
  const req = await f
    .api()
    .changeRequest.submit({ ...f.input, marksExternal: true });
  expect(await kinds(f, req.id)).toEqual(['change_approval']);
  expect(await kinds(f, req.id, down.root)).toEqual([
    'downstream_confirmation',
  ]);
  expect(await kinds(f, req.id, business)).toEqual(['external_confirmation']);
  await f.db.execute(
    sql`update scopes set status='closed' where id=${other.scopeId}`,
  );
  for (const recipient of [f.root, down.root, business])
    expect(await kinds(f, req.id, recipient)).toEqual([]);
  await sendReminders(f.db, new Date('2030-01-07T10:00:00+08:00'));
  expect(
    (
      await f.db.execute(
        sql`select id from notifications where kind='reminder' and object_id=${req.id}`,
      )
    ).rows,
  ).toEqual([]);
});

test('todos disappear once decided or when the request ends, and follow delegation lapses and root owner changes', async () => {
  const f = await fixture();
  const delegate = await grant(f);
  const req = await f
    .api(f.member)
    .changeRequest.submit({ ...f.input, marksExternal: true });
  expect(await kinds(f, req.id, f.member)).toEqual(['change_approval']);
  await f.api().delegation.end({ id: delegate.id, expectedVersion: 1 });
  expect(await kinds(f, req.id, f.member)).toEqual([]);
  const successor = await f.user();
  const scope = await f.api().scope.get({ id: f.scopeId });
  await f.api().scope.changeRootOwner({
    id: f.scopeId,
    expectedVersion: scope.version,
    newOwnerId: successor.userId,
    reason: '虚构交接',
  });
  expect(await kinds(f, req.id)).toEqual([]);
  expect(await kinds(f, req.id, successor)).toEqual(['change_approval']);
  await f
    .api(successor)
    .changeRequest.decide({ ...req, scopeId: f.scopeId, kind: 'approve' });
  expect(await kinds(f, req.id, successor)).toEqual([]);
  await f
    .api(f.member)
    .changeRequest.revise({ ...f.input, id: req.id, expectedRevisionNo: 1 });
  expect(await kinds(f, req.id, successor)).toEqual(['change_approval']);
  await f
    .api(f.member)
    .changeRequest.withdraw({ id: req.id, expectedVersion: 2 });
  expect(await kinds(f, req.id, successor)).toEqual([]);
});

test('a departed delegate is neither listed nor reminded', async () => {
  const f = await fixture();
  await grant(f);
  const req = await f.api().changeRequest.submit(f.input);
  expect(await kinds(f, req.id, f.member)).toEqual(['change_approval']);
  await f.db.execute(
    sql`update users set status='departed', departed_at=now() where id=${f.member.userId}`,
  );
  expect(await kinds(f, req.id)).toEqual(['change_approval']);
  expect(
    (
      await f.db.execute(
        changeTodoQuery('change_approval', { recipient: f.member.userId }),
      )
    ).rows,
  ).toEqual([]);
  await sendReminders(f.db, new Date('2030-01-07T10:00:00+08:00'));
  expect(
    (
      await f.db.execute(
        sql`select recipient_id from notifications where object_id=${req.id} and kind='reminder'`,
      )
    ).rows,
  ).toEqual([{ recipient_id: f.root.userId }]);
});

test('the scope owner and team manager views list pending and recently effective changes', async () => {
  const f = await fixture(),
    other = await fixture();
  const pending = await f.api().changeRequest.submit(f.input);
  const foreign = await other.api().changeRequest.submit(other.input);
  const recent = await f.api().changeRequest.submit(f.input);
  const old = await f.api().changeRequest.submit(f.input);
  for (const [r, days] of [
    [recent, 29],
    [old, 31],
  ] as const)
    await f.db.execute(
      sql`update change_requests set state='effective',effective_at=((${todayInShanghai()}::date-${days}::int)::timestamp at time zone 'Asia/Shanghai') where id=${r.id}`,
    );
  const manager = await makeUser(f.db, {
    roles: ['team_manager'],
    mustChangePassword: false,
  });
  const own = (await f.api().center.scopeOwner()).changes;
  expect(own?.items.map((r) => r.id).sort()).toEqual(
    [recent.id, pending.id].sort(),
  );
  expect(own.items.find((r) => r.id === recent.id)).toMatchObject({
    state: 'effective',
    title: f.input.title,
    effectiveAt: expect.any(String),
  });
  expect(
    (await f.api(manager).center.teamManager()).changes.items.map((r) => r.id),
  ).toEqual(expect.arrayContaining([pending.id, recent.id, foreign.id]));
  expect(
    (await f.api(manager).center.teamManager()).changes.items.map((r) => r.id),
  ).not.toContain(old.id);
});

test('目标结项后，根负责人和团队管理者仍能看到最近生效的变更', async () => {
  const f = await fixture();
  const req = await f.api().changeRequest.submit(f.input);
  await f
    .api()
    .changeRequest.decide({ ...req, scopeId: f.scopeId, kind: 'approve' });
  const manager = await makeUser(f.db, {
    roles: ['team_manager'],
    mustChangePassword: false,
  });
  await f.db.execute(
    sql`update scopes set status='closed' where id=${f.scopeId}`,
  );
  const own = await f.api().center.scopeOwner();
  const team = await f.api(manager).center.teamManager();
  for (const view of [own, team]) {
    expect(view.scopes.items.map((s) => s.id)).not.toContain(f.scopeId);
    expect(view.changes.items).toContainEqual(
      expect.objectContaining({ id: req.id, state: 'effective' }),
    );
  }
  expect(
    (await f.api(manager).center.scopeOwner()).changes.items.map((r) => r.id),
  ).not.toContain(req.id);
});

test('两个变更列表都按创建时间倒序、同一时刻按编号升序续页', async () => {
  const f = await fixture();
  const seed = await f.api().changeRequest.submit(f.input);
  // 批量复制虚构修订，让两个列表都跨越真实分页边界。
  const copies = await f.db.execute<{ id: string }>(sql`
    with requests as (
      insert into change_requests(applicant_id,title,current_revision_id)
      select ${f.root.userId},'虚构申请',gen_random_uuid() from generate_series(1,50)
      returning id,current_revision_id
    ), revisions as (
      insert into change_request_revisions(id,change_request_id,revision_no,reason,impact,payload,payload_hash,
        touches_external_commitment,external_triggers,created_by)
      select r.current_revision_id,r.id,1,v.reason,v.impact,v.payload,v.payload_hash,
        v.touches_external_commitment,v.external_triggers,v.created_by
      from requests r cross join change_request_revisions v where v.id=${seed.revisionId}
      returning id
    ), targets as (
      insert into change_targets(revision_id,scope_id,base_version_id,new_content)
      select v.id,t.scope_id,t.base_version_id,t.new_content from revisions v cross join change_targets t
      where t.revision_id=${seed.revisionId}
    ) select id from requests`);
  const ids = [seed.id, ...copies.rows.map((r) => r.id)];
  ids.sort();
  const [old, ...newer] = ids;
  await f.db.execute(sql`update change_requests set created_at=case when id=${old}
    then '2026-11-01 00:00:00.000001+00'::timestamptz else '2026-11-01 00:00:00.000002+00'::timestamptz end
    where id=any(${sql.param(ids)}::uuid[])`);
  const expected = [...newer, old];
  for (const list of [
    (cursor?: string) =>
      f.api().changeRequest.listForScope({ scopeId: f.scopeId, cursor }),
    async (changes?: string) =>
      (await f.api().center.scopeOwner({ cursors: { changes } })).changes,
  ]) {
    const first = await list();
    expect.assert(first.nextCursor);
    const second = await list(first.nextCursor);
    expect(second.nextCursor).toBeNull();
    expect([...first.items, ...second.items].map((row) => row.id)).toEqual(
      expected,
    );
  }
});
