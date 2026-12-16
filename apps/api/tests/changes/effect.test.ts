import { eq, sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { currentBaseline } from '../../src/modules/baselines/service.js';
import { dependencies } from '../../src/modules/dependencies/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';
import { fails, fixture } from './fixture.js';

type Fixture = Awaited<ReturnType<typeof fixture>>;
function approve(f: Fixture, req: { id: string; revisionId: string }) {
  return f
    .api()
    .changeRequest.decide({ ...req, scopeId: f.scopeId, kind: 'approve' });
}
async function pair() {
  const a = await fixture(),
    b = await fixture();
  await b.api().scope.addMember({ scopeId: b.scopeId, userId: a.root.userId });
  a.payload.targets.push(b.target);
  return { a, b };
}
async function project(f: Fixture) {
  const p = await makeProject(f.db, { rootOwnerId: f.root.userId });
  await f.api().baseline.confirm({
    scopeId: p.id,
    expectedVersion: 1,
    externalItemIds: [],
    externalCommitments: [],
    resources: [],
  });
  const base = await f.api().baseline.current({ scopeId: p.id });
  f.payload.targets.push({ scopeId: p.id, draft: base?.content ?? null });
  return p;
}
async function delivery(f: Fixture, scopeId: string) {
  const {
    rows: [row],
  } = await f.db.execute<{ id: string }>(
    sql`insert into project_deliveries(project_id,kind,delivered_items,customer_conclusion,warnings,warning_item_ids,actor_id,acting_as) values (${scopeId},'partial','[]','签收','[]','{}',${f.root.userId},'root_owner') returning id`,
  );
  if (!row) throw Error('缺少交付');
  return row.id;
}
test('AT-13 V approved and A silent keeps both baselines unchanged', async () => {
  const { a, b } = await pair();
  const old = await Promise.all(
    [a, b].map((f) => currentBaseline(f.db, f.scopeId)),
  );
  const req = await a.api().changeRequest.submit(a.input);
  expect((await approve(a, req)).effective).toBe(false);
  expect(
    await Promise.all([a, b].map((f) => currentBaseline(f.db, f.scopeId))),
  ).toEqual(old);
});
test('with every approval, confirmation and external record in place, each target gets a new version in one transaction', async () => {
  const { a, b } = await pair(),
    downstream = await fixture();
  await a.db.insert(dependencies).values({
    upstreamId: a.m.id,
    downstreamId: downstream.d.id,
    createdBy: a.root.userId,
  });
  const base = await currentBaseline(a.db, a.scopeId);
  const old =
    base?.content.milestones[0]?.deliverables[0]?.conditionVersionIds[0];
  if (!old || !a.deliverable.conditions[0]) throw Error('缺少条件');
  const rev = await a.api().deliverable.submitRevision({
    deliverableId: a.d.id,
    label: '样件',
    kind: 'physical',
  });
  await a.api().deliverable.recordAcceptance({
    revisionId: rev.id,
    conclusion: 'pass',
    conditionResults: [{ conditionVersionId: old, result: 'met' }],
  });
  a.deliverable.conditions[0].text = '新要求';
  a.milestone.title = '新里程碑';
  a.input.marksExternal = true;
  const req = await a.api().changeRequest.submit(a.input);
  await approve(a, req);
  await approve(b, req);
  await downstream.api().changeRequest.decide({
    ...req,
    scopeId: downstream.scopeId,
    kind: 'no_impact',
  });
  const admin = await makeUser(a.db, {
    roles: ['admin'],
    totpSecret: 'synthetic',
    mustChangePassword: false,
  });
  expect(
    (
      await a.api(admin).changeRequest.recordExternalConfirmation({
        ...req,
        form: 'oral',
        confirmer: '虚构客户',
        confirmedOn: '2026-11-27',
        content: '已确认',
      })
    ).effective,
  ).toBe(true);
  for (const f of [a, b])
    expect(
      await f.api().baseline.current({ scopeId: f.scopeId }),
    ).toMatchObject({ kind: 'change', versionNo: 2, changeRequestId: req.id });
  const [item] = await a.db
    .select()
    .from(workItems)
    .where(eq(workItems.id, a.m.id));
  expect(item).toMatchObject({ title: '新里程碑', plannedDue: '2027-05-01' });
  const next = await currentBaseline(a.db, a.scopeId);
  expect(
    next?.content.milestones[0]?.deliverables[0]?.conditionVersionIds,
  ).not.toContain(old);
  expect(
    (
      await a.db.execute(
        sql`select condition_results from acceptance_records where revision_id=${rev.id}`,
      )
    ).rows,
  ).toMatchObject([{ condition_results: [{ conditionVersionId: old }] }]);
  const audit = await a.db.execute(
    sql`select object_type,before,after from audit_events
        where (object_type='change_request' and object_id=${req.id})
        or (object_type='baseline_version' and object_id in (
          select id from baseline_versions where change_request_id=${req.id}
        ))`,
  );
  expect(
    audit.rows.filter((r) => r.object_type === 'baseline_version'),
  ).toHaveLength(2);
  expect(audit.rows.some((r) => r.object_type === 'change_request')).toBe(true);
  expect(JSON.stringify(audit.rows)).not.toContain('新里程碑');
  expect(JSON.stringify(audit.rows)).not.toContain('虚构客户甲');
  expect(
    (
      await a.db.execute(sql`select acting_as, reason from audit_events
    where action='deliverable.createRecheck' and object_id in (
      select id from acceptance_recheck_items where change_request_id=${req.id})`)
    ).rows,
  ).toEqual([{ acting_as: 'admin', reason: `变更申请 ${req.id}` }]);
});

test('effective changes preserve readable work item, condition and scope history with the request reason', async () => {
  const f = await fixture();
  const condition = f.deliverable.conditions[0];
  if (!condition?.conditionId) throw Error('缺少已有验收条件');
  const previousGoal = f.draft.goal;
  f.draft.goal = '完成样件复测';
  f.milestone.title = '样件复测里程碑';
  condition.text = '复测尺寸合格';
  const req = await f.api().changeRequest.submit(f.input);
  expect((await approve(f, req)).effective).toBe(true);
  const reason = `变更申请 ${req.id}`;

  const history = await f.api().workItem.history({ id: f.m.id });
  expect
    .soft(
      history.items.find(
        (e) => e.action === 'workItem.update' && e.reason === reason,
      ),
    )
    .toMatchObject({
      before: { plannedDue: '2027-04-01', title: f.m.title },
      after: { plannedDue: '2027-05-01', title: '样件复测里程碑' },
    });
  const { versions } = await f
    .api()
    .condition.history({ id: condition.conditionId });
  expect(versions).toMatchObject([
    { versionNo: 1, text: '尺寸合格' },
    { versionNo: 2, text: '复测尺寸合格' },
  ]);
  const conditionAudit = await f.db.execute(sql`
    select before,after,reason from audit_events where object_id=${condition.conditionId} and action='condition.revise'`);
  expect.soft(conditionAudit.rows).toMatchObject([
    {
      before: { versionNo: 1, text: '尺寸合格' },
      after: { versionNo: 2, text: '复测尺寸合格' },
      reason,
    },
  ]);
  const scopeAudit = await f.db.execute(sql`
    select before,after,reason from audit_events where object_id=${f.scopeId} and action='scope.update' and reason=${reason}`);
  expect.soft(scopeAudit.rows).toMatchObject([
    {
      before: { goal: previousGoal },
      after: { goal: '完成样件复测' },
      reason,
    },
  ]);
});
test('AT-20 an admin-approved customer date change waits for the external record and takes effect once the admin records it', async () => {
  const f = await fixture();
  f.milestone.isExternalCommitment = true;
  const req = await f.api().changeRequest.submit(f.input);
  const admin = await makeUser(f.db, {
    roles: ['admin'],
    totpSecret: 'synthetic',
    mustChangePassword: false,
  });
  const api = f.api(admin).changeRequest;
  expect(
    (await api.decide({ ...req, scopeId: f.scopeId, kind: 'approve' }))
      .effective,
  ).toBe(false);
  expect(
    (
      await api.recordExternalConfirmation({
        ...req,
        form: 'oral',
        confirmer: '虚构客户',
        confirmedOn: '2026-11-27',
        content: '同意日期',
      })
    ).effective,
  ).toBe(true);
  expect((await api.get({ id: req.id })).externalConfirmations).toMatchObject([
    { actingAs: 'admin' },
  ]);
});
test('moves in the change carry the whole subtree and drop the project references they invalidate', async () => {
  const f = await fixture(),
    dest = await makeProject(f.db, { rootOwnerId: f.root.userId }),
    ref = await makeProject(f.db, { rootOwnerId: f.root.userId });
  await f.db.execute(
    sql`insert into project_item_refs(project_id,work_item_id) values (${ref.id},${f.d.id})`,
  );
  const move = { workItemId: f.m.id, toScopeId: dest.id, toParentId: null };
  await fails(
    f.api().workItem.move({
      id: f.m.id,
      scopeId: dest.id,
      parentId: null,
      expectedVersion: f.m.version,
    }),
    'BASELINE_CONTROLLED',
  );
  f.draft.milestones = [];
  f.payload.targets.push({ scopeId: dest.id, draft: null });
  f.payload.moves.push(move);
  const req = await f.api().changeRequest.submit(f.input);
  await approve(f, req);
  expect(
    (
      await f
        .api()
        .changeRequest.decide({ ...req, scopeId: dest.id, kind: 'approve' })
    ).effective,
  ).toBe(true);
  expect(
    (await f.db.select().from(workItems).where(eq(workItems.scopeId, dest.id)))
      .map((r) => r.id)
      .sort(),
  ).toEqual([f.m.id, f.d.id].sort());
  const moved = await f.api().workItem.history({ id: f.d.id });
  expect(moved.items.find((e) => e.action === 'workItem.move')).toMatchObject({
    before: { scopeId: f.scopeId, parentId: f.m.id },
    after: { scopeId: dest.id, parentId: f.m.id },
    reason: `变更申请 ${req.id}`,
  });
  expect(
    (
      await f.db.execute(sql`select reason from audit_events
    where action='scope.removeItemRef' and before->>'workItemId'=${f.d.id}`)
    ).rows,
  ).toEqual([{ reason: `工作项已移出原版本（变更申请 ${req.id}）` }]);
  expect(
    (
      await f.db.execute(
        sql`select id from project_item_refs where work_item_id=${f.d.id}`,
      )
    ).rows,
  ).toEqual([]);
});
test('listed outstanding items become removed with the change request id', async () => {
  const f = await fixture();
  const p = await project(f);
  const deliveryId = await delivery(f, p.id);
  const {
    rows: [item],
  } = await f.db.execute<{ id: string }>(
    sql`insert into delivery_outstanding_items(project_id,text,owner_id,plan,created_by_delivery_id) values (${p.id},'补件',${f.root.userId},'试制',${deliveryId}) returning id`,
  );
  if (!item) throw Error('缺少未完成内容');
  f.payload.outstandingRemovals = [item.id];
  const req = await f.api().changeRequest.submit(f.input);
  await approve(f, req);
  await f
    .api()
    .changeRequest.decide({ ...req, scopeId: p.id, kind: 'approve' });
  expect(
    (await f.api().delivery.listForProject({ projectId: p.id })).outstanding,
  ).toMatchObject([{ state: 'removed', removedChangeRequestId: req.id }]);
  expect(
    (
      await f.api().delivery.previewDelivery({
        projectId: p.id,
        kind: 'complete',
        items: [],
      })
    ).openOutstanding,
  ).toEqual([]);
  const scope = await f.api().scope.get({ id: p.id });
  const completed = await f.api().delivery.recordDelivery({
    projectId: p.id,
    kind: 'complete',
    items: [],
    customerConclusion: '余项已调出，确认交付',
    expectedVersion: scope.version,
    acknowledgedWarnings: [],
  });
  expect(
    (await f.api().delivery.listForProject({ projectId: p.id })).deliveries,
  ).toContainEqual(
    expect.objectContaining({ id: completed.id, kind: 'complete' }),
  );
});
test('AT-21 the first effective change ends the other pending change on the same baseline and notifies its applicant', async () => {
  const f = await fixture(),
    loser = await f
      .api(f.member)
      .changeRequest.submit({ ...f.input, marksExternal: true });
  await approve(f, loser);
  const winner = await f.api().changeRequest.submit(f.input);
  await approve(f, winner);
  expect(await f.api().changeRequest.get({ id: loser.id })).toMatchObject({
    state: 'ended_baseline_changed',
    endedAt: expect.anything(),
  });
  expect(
    (
      await f.db.execute(
        sql`select 1 from notifications where object_id=${loser.id} and recipient_id=${f.member.userId} and title like '%基线已变化%'`,
      )
    ).rows,
  ).toHaveLength(1);
  f.draft.goal = '再次修改';
  const next = await f.api().changeRequest.submit(f.input);
  expect((await f.api().changeRequest.get({ id: next.id })).decisions).toEqual(
    [],
  );
});
test('two changes on one baseline approved at the same time: exactly one takes effect', async () => {
  const f = await fixture();
  const first = await f.api().changeRequest.submit(f.input),
    second = await f.api().changeRequest.submit(f.input);
  const gate = await f.db.$client.connect();
  let attempts:
    | Promise<PromiseSettledResult<Awaited<ReturnType<typeof approve>>>[]>
    | undefined;
  try {
    await gate.query('begin');
    const {
      rows: [row],
    } = await gate.query(
      'select pg_backend_pid() as pid from scopes where id=$1 for update',
      [f.scopeId],
    );
    attempts = Promise.allSettled([approve(f, first), approve(f, second)]);
    await expect
      .poll(
        async () =>
          Number(
            (
              await f.db.$client.query(
                'with recursive waiting(pid) as (select $1::int union select a.pid from pg_stat_activity a join waiting w on w.pid=any(pg_blocking_pids(a.pid)) where a.datname=current_database()) select count(*) as n from waiting where pid<>$1',
                [row.pid],
              )
            ).rows[0].n,
          ),
        { timeout: 5000 },
      )
      .toBe(2);
  } finally {
    await gate.query('rollback');
    gate.release();
    await attempts;
  }
  const results = await attempts;
  expect(results?.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(results?.find((r) => r.status === 'rejected')).toMatchObject({
    reason: { cause: { code: 'INVALID_STATE' } },
  });
  expect(
    (
      await Promise.all(
        [first, second].map((r) => f.api().changeRequest.get({ id: r.id })),
      )
    )
      .map((r) => r.state)
      .sort(),
  ).toEqual(['effective', 'ended_baseline_changed']);
  expect((await currentBaseline(f.db, f.scopeId))?.versionNo).toBe(2);
});
test('a change whose content no longer fits stays pending and the applicant is told once per revision', async () => {
  const { a, b } = await pair();
  let id: string | undefined;
  for (const revisionNo of [1, 2]) {
    const item = await makeWorkItem(a.db, {
      type: 'deliverable',
      ownerId: a.root.userId,
      scopeId: a.scopeId,
    });
    a.draft.deliverables = [
      {
        workItemId: item.id,
        title: item.title,
        conditions: [],
        isExternalCommitment: false,
      },
    ];
    const req: { id: string; revisionId: string } = id
      ? {
          id,
          ...(await a.api().changeRequest.revise({
            ...a.input,
            id,
            expectedRevisionNo: revisionNo - 1,
          })),
        }
      : await a.api().changeRequest.submit(a.input);
    id = req.id;
    await a.db
      .update(workItems)
      .set({ status: 'cancelled', cancelReason: '停止试制' })
      .where(eq(workItems.id, item.id));
    await approve(a, req);
    await approve(b, req);
    const detail = await a.api().changeRequest.get({ id });
    expect(detail.state).toBe('pending');
    expect(detail.status.contentProblems.length).toBeGreaterThan(0);
    expect(
      (
        await a.db.execute(sql`select recipient_id from notifications
      where object_id=${id} and title='变更内容需要修改，请核对当前修订'`)
      ).rows,
    ).toEqual(
      Array.from({ length: revisionNo }, () => ({
        recipient_id: a.root.userId,
      })),
    );
  }
});
test('closed milestones, published releases and confirmed deliveries keep their records', async () => {
  const f = await fixture(),
    p = await project(f);
  await delivery(f, p.id);
  await f.db.execute(
    sql`insert into release_publications(release_id,condition_results,actor_id,acting_as) values (${f.scopeId},'[]',${f.root.userId},'root_owner')`,
  );
  await f.db.execute(
    sql`with r as (insert into milestone_close_requests(milestone_id,requester_id,state,snapshot,snapshot_hash) values (${f.m.id},${f.root.userId},'closed','{}','虚构快照') returning id) insert into milestone_closures(milestone_id,request_id,basis,leftover_risk_ids) select ${f.m.id},id,'{}','{}' from r`,
  );
  await f.db
    .update(workItems)
    .set({ closureState: 'closed' })
    .where(eq(workItems.id, f.m.id));
  await f.db.execute(
    sql`update scopes set status='published' where id=${f.scopeId}`,
  );
  const snapshots = () =>
    Promise.all(
      [
        sql`select * from milestone_closures where milestone_id=${f.m.id}`,
        sql`select * from release_publications where release_id=${f.scopeId}`,
        sql`select * from project_deliveries where project_id=${p.id}`,
      ].map(async (query) => (await f.db.execute(query)).rows),
    );
  const before = await snapshots();
  const req = await f.api().changeRequest.submit(f.input);
  await approve(f, req);
  expect(
    (
      await f
        .api()
        .changeRequest.decide({ ...req, scopeId: p.id, kind: 'approve' })
    ).effective,
  ).toBe(true);
  expect(await snapshots()).toEqual(before);
  expect(
    (await f.db.select().from(workItems).where(eq(workItems.id, f.m.id)))[0]
      ?.closureState,
  ).toBe('closed');
});
test('removing an item from the baseline does not cancel it', async () => {
  const f = await fixture();
  f.milestone.deliverables = [];
  const req = await f.api().changeRequest.submit(f.input);
  await approve(f, req);
  expect(
    (await currentBaseline(f.db, f.scopeId))?.content.milestones[0]
      ?.deliverables,
  ).toEqual([]);
  expect(
    (await f.db.select().from(workItems).where(eq(workItems.id, f.d.id)))[0]
      ?.status,
  ).toBe(f.d.status);
});
test('a done item whose title or conditions change is put up for recheck, and a later milestone date notifies cross-scope downstream owners', async () => {
  const f = await fixture(),
    b = await fixture();
  await f.db.insert(dependencies).values({
    upstreamId: f.m.id,
    downstreamId: b.d.id,
    createdBy: f.root.userId,
  });
  await f.db
    .update(workItems)
    .set({ status: 'done', doneAt: new Date() })
    .where(eq(workItems.id, f.d.id));
  f.deliverable.title = '更改样件';
  const req = await f.api().changeRequest.submit(f.input);
  await approve(f, req);
  await b
    .api()
    .changeRequest.decide({ ...req, scopeId: b.scopeId, kind: 'no_impact' });
  expect(
    (await f.db.select().from(workItems).where(eq(workItems.id, f.d.id)))[0]
      ?.needsRecheck,
  ).toBe(true);
  expect(
    (
      await f.db.execute(
        sql`select 1 from notifications where recipient_id=${b.root.userId} and kind='dependency_upstream_delayed' and object_id=${b.d.id}`,
      )
    ).rows,
  ).toHaveLength(1);
});
test('a dependency committed while effect waits for an item lock cannot bypass confirmation', async () => {
  const f = await fixture(),
    b = await fixture();
  const req = await f.api().changeRequest.submit(f.input);
  const gate = await f.db.$client.connect();
  let attempt: Promise<unknown> | undefined;
  try {
    await gate.query('begin');
    const {
      rows: [row],
    } = await gate.query(
      'select pg_backend_pid() as pid from work_items where id=$1 for update',
      [f.m.id],
    );
    attempt = approve(f, req).catch((e: unknown) => e);
    await expect
      .poll(async () =>
        Number(
          (
            await f.db.$client.query(
              'select count(*) as n from pg_stat_activity where datname=current_database() and $1=any(pg_blocking_pids(pid))',
              [row.pid],
            )
          ).rows[0].n,
        ),
      )
      .toBe(1);
    await gate.query(
      'insert into dependencies(upstream_id,downstream_id,created_by) values ($1,$2,$3)',
      [f.m.id, b.d.id, f.root.userId],
    );
    await gate.query('commit');
  } finally {
    await gate.query('rollback');
    gate.release();
  }
  expect(await attempt).toMatchObject({
    cause: { code: 'OPERATION_CONFLICT' },
  });
  expect(await approve(f, req)).toEqual({ state: 'pending', effective: false });
  expect(
    (await f.api().changeRequest.get({ id: req.id })).status.downstream,
  ).toEqual([{ scopeId: b.scopeId, decision: null }]);
});
test('a changed base on the second target ends the application before writing either target', async () => {
  const { a, b } = await pair();
  const req = await a.api().changeRequest.submit(a.input);
  const before = await currentBaseline(a.db, a.scopeId);
  await b.db.execute(
    sql`update scopes set current_baseline_version_id=null where id=${b.scopeId}`,
  );
  expect(await approve(a, req)).toEqual({
    state: 'ended_baseline_changed',
    effective: false,
  });
  expect(await currentBaseline(a.db, a.scopeId)).toEqual(before);
  expect(
    (await a.api().changeRequest.get({ id: req.id })).endedAt,
  ).toBeTruthy();
});

test('an external flag set after submission blocks effect until confirmation and the approved draft then sets the flag', async () => {
  const f = await fixture(),
    item = await makeWorkItem(f.db, {
      scopeId: f.scopeId,
      ownerId: f.root.userId,
      type: 'deliverable',
    });
  f.draft.deliverables.push({
    workItemId: item.id,
    title: item.title,
    isExternalCommitment: false,
    conditions: [],
  });
  const admin = await makeUser(f.db, {
    roles: ['admin'],
    totpSecret: 'synthetic',
    mustChangePassword: false,
  });
  const req = await f.api().changeRequest.submit(f.input);
  const detail = () => f.api(admin).changeRequest.get({ id: req.id });
  expect((await detail()).status.external.required).toBe(false);
  await f.api().workItem.update({
    id: item.id,
    expectedVersion: item.version,
    isExternalCommitment: true,
    reason: '新增客户承诺',
  });
  expect(await approve(f, req)).toEqual({ state: 'pending', effective: false });
  expect(await detail()).toMatchObject({
    status: {
      external: {
        required: true,
        triggers: ['external_items'],
        confirmed: false,
      },
    },
    canRecordExternal: true,
  });
  expect((await currentBaseline(f.db, f.scopeId))?.versionNo).toBe(1);
  expect(
    (await f.db.select().from(workItems).where(eq(workItems.id, item.id)))[0]
      ?.isExternalCommitment,
  ).toBe(true);
  expect(
    (
      await f.api(admin).changeRequest.recordExternalConfirmation({
        ...req,
        form: 'oral',
        confirmer: '虚构客户',
        confirmedOn: '2026-11-27',
        content: '同意执行草稿',
      })
    ).effective,
  ).toBe(true);
  expect(
    (await currentBaseline(f.db, f.scopeId))?.content.deliverables,
  ).toMatchObject([{ workItemId: item.id, isExternalCommitment: false }]);
  expect(
    (await f.db.select().from(workItems).where(eq(workItems.id, item.id)))[0]
      ?.isExternalCommitment,
  ).toBe(false);
});

test('two changes sharing only an unbaselined receiving scope can both take effect', async () => {
  const a = await fixture(),
    b = await fixture(),
    receiver = await makeProject(a.db, { rootOwnerId: a.root.userId });
  await a
    .api()
    .scope.addMember({ scopeId: receiver.id, userId: b.root.userId });
  async function submitMove(f: Fixture) {
    f.draft.milestones = [];
    f.payload.targets.push({ scopeId: receiver.id, draft: null });
    f.payload.moves.push({
      workItemId: f.m.id,
      toScopeId: receiver.id,
      toParentId: null,
    });
    const req = await f.api().changeRequest.submit(f.input);
    await approve(f, req);
    return req;
  }
  const first = await submitMove(a),
    second = await submitMove(b);
  const receive = (req: typeof first) =>
    a
      .api()
      .changeRequest.decide({ ...req, scopeId: receiver.id, kind: 'approve' });
  expect((await receive(first)).effective).toBe(true);
  expect(await b.api().changeRequest.get({ id: second.id })).toMatchObject({
    state: 'pending',
    endedAt: null,
  });
  expect((await currentBaseline(b.db, b.scopeId))?.versionNo).toBe(1);
  expect((await receive(second)).effective).toBe(true);
  expect(await currentBaseline(a.db, receiver.id)).toBeNull();
});

test('effect waits for concurrent B to C dependency creation and C must confirm the transitive impact', async () => {
  const a = await fixture(),
    b = await fixture(),
    c = await fixture(),
    admin = await makeUser(a.db, {
      roles: ['admin'],
      totpSecret: 'synthetic',
      mustChangePassword: false,
    });
  const create = (upstreamId: string, downstreamId: string) =>
    a.api(admin).dependency.create({ upstreamId, downstreamId });
  await create(a.m.id, b.d.id);
  const req = await a.api().changeRequest.submit(a.input);
  await b
    .api()
    .changeRequest.decide({ ...req, scopeId: b.scopeId, kind: 'no_impact' });
  // 暂停真实的 B → C 命令在 INSERT 上，此时它已持有 B、C 工作项锁与依赖事务锁。
  const gate = await a.db.$client.connect();
  let edge: ReturnType<typeof create> | undefined,
    decision: Promise<unknown> | undefined;
  try {
    await gate.query('begin');
    await gate.query('lock table dependencies in share mode');
    const {
      rows: [session],
    } = await gate.query('select pg_backend_pid() as pid');
    const blockedBy = async (pid: number) =>
      (
        await a.db.$client.query<{ pid: number; query: string }>(
          'select pid,query from pg_stat_activity where datname=current_database() and $1=any(pg_blocking_pids(pid))',
          [pid],
        )
      ).rows[0];
    edge = create(b.d.id, c.d.id);
    await expect
      .poll(async () => (await blockedBy(session.pid))?.query)
      .toMatch(/insert into "dependencies"/i);
    const writer = await blockedBy(session.pid);
    if (!writer) throw Error('未找到建依赖的事务');
    let finished = false;
    decision = approve(a, req)
      .catch((e: unknown) => e)
      .finally(() => {
        finished = true;
      });
    await expect
      .poll(async () =>
        finished ? '已结束' : (await blockedBy(writer.pid))?.query,
      )
      .toMatch(/pg_advisory_xact_lock/);
  } finally {
    await gate.query('rollback');
    gate.release();
    await Promise.allSettled([edge, decision]);
  }
  expect(await decision).toMatchObject({
    cause: { code: 'OPERATION_CONFLICT' },
  });
  expect((await currentBaseline(a.db, a.scopeId))?.versionNo).toBe(1);
  expect(await approve(a, req)).toEqual({ state: 'pending', effective: false });
  const view = await c.api().changeRequest.get({ id: req.id });
  expect(view.status.downstream).toContainEqual({
    scopeId: c.scopeId,
    decision: null,
  });
  expect(view.status.downstream).toContainEqual({
    scopeId: b.scopeId,
    decision: 'no_impact',
  });
  expect((await currentBaseline(a.db, a.scopeId))?.versionNo).toBe(1);
  expect(
    (
      await a.db.execute(
        sql`select id from notifications where recipient_id=${c.root.userId} and object_id=${req.id}`,
      )
    ).rows,
  ).toHaveLength(1);
  expect(
    (
      await c
        .api()
        .changeRequest.decide({ ...req, scopeId: c.scopeId, kind: 'no_impact' })
    ).effective,
  ).toBe(true);
});
