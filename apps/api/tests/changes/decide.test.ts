import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { dependencies } from '../../src/modules/dependencies/schema.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';
import { fails, fixture } from './fixture.js';

const record = {
  form: 'email' as const,
  confirmer: '虚构客户',
  confirmedOn: '2026-11-26',
  content: '虚构邮件第三封',
};
async function pending() {
  const f = await fixture();
  const input = { ...f.input, marksExternal: true };
  const request = await f.api().changeRequest.submit(input);
  return {
    ...f,
    input,
    request,
    approval: { ...request, scopeId: f.scopeId, kind: 'approve' as const },
    external: { ...request, ...record },
  };
}
test('each target root owner or effective delegate approves their own baseline; others cannot', async () => {
  const f = await pending();
  const expired = await f.user();
  await f.db.execute(
    sql`insert into delegations(scope_id,delegator_id,delegate_id,valid_from,valid_to) values (${f.scopeId},${f.root.userId},${expired.userId},'2000-01-01','2000-02-01')`,
  );
  await fails(f.api(expired).changeRequest.decide(f.approval), 'INACCESSIBLE');
  await fails(f.api(f.member).changeRequest.decide(f.approval), 'INACCESSIBLE');
  await f.api().delegation.create({
    scopeId: f.scopeId,
    delegateId: f.member.userId,
    validFrom: '2020-01-01',
    validTo: '2099-12-31',
  });
  await f.api(f.member).changeRequest.decide(f.approval);
  expect(
    (await f.api().changeRequest.get({ id: f.request.id })).decisions,
  ).toMatchObject([{ actingAs: 'delegate', isSelfApproval: false }]);
});
test('AT-20 an applicant approving their own baseline is marked self approval and other approvals are still required', async () => {
  const f = await fixture(),
    b = await fixture();
  await b.api().scope.addMember({ scopeId: b.scopeId, userId: f.root.userId });
  f.payload.targets.push(b.target);
  const req = await f.api().changeRequest.submit(f.input);
  expect(
    await f
      .api()
      .changeRequest.decide({ ...req, scopeId: f.scopeId, kind: 'approve' }),
  ).toEqual({ state: 'pending', effective: false });
  const detail = await f.api().changeRequest.get({ id: req.id });
  expect(detail.decisions).toMatchObject([
    { actingAs: 'root_owner', isSelfApproval: true },
  ]);
  expect(detail.status.targets).toContainEqual({
    scopeId: b.scopeId,
    decision: null,
  });
  await fails(
    f
      .api()
      .changeRequest.decide({ ...req, scopeId: b.scopeId, kind: 'approve' }),
    'INACCESSIBLE',
  );
});
test('any rejection ends the request, notifies the applicant and refuses further decisions', async () => {
  const f = await pending();
  const reject = { ...f.approval, kind: 'reject' as const };
  await fails(f.api().changeRequest.decide(reject), 'VALIDATION');
  expect(
    await f.api().changeRequest.decide({ ...reject, comment: '请修改' }),
  ).toEqual({ state: 'rejected', effective: false });
  await fails(f.api().changeRequest.decide(f.approval), 'INVALID_STATE');
  expect(
    (
      await f.db.execute(
        sql`select 1 from notifications where object_id=${f.request.id} and recipient_id=${f.root.userId} and title like '%拒绝%'`,
      )
    ).rows,
  ).toHaveLength(1);
});
test('downstream confirmers answer no impact or require inclusion; require inclusion keeps the request pending until revised', async () => {
  const f = await fixture(),
    b = await fixture();
  await f.db.insert(dependencies).values({
    upstreamId: f.m.id,
    downstreamId: b.d.id,
    createdBy: f.root.userId,
  });
  const req = await f.api().changeRequest.submit(f.input);
  const side = { ...req, scopeId: b.scopeId };
  await fails(
    b.api().changeRequest.decide({ ...side, kind: 'approve' }),
    'VALIDATION',
  );
  await fails(
    b.api().changeRequest.decide({ ...side, kind: 'require_inclusion' }),
    'VALIDATION',
  );
  expect(
    await b.api().changeRequest.decide({
      ...side,
      kind: 'require_inclusion',
      comment: '请纳入',
    }),
  ).toEqual({ state: 'pending', effective: false });
  await fails(
    f
      .api()
      .changeRequest.decide({ ...req, scopeId: f.scopeId, kind: 'approve' }),
    'INVALID_STATE',
  );
  const next = await f
    .api()
    .changeRequest.revise({ ...f.input, id: req.id, expectedRevisionNo: 1 });
  await b.api().changeRequest.decide({ ...side, ...next, kind: 'no_impact' });
  expect(
    (
      await f.api().changeRequest.decide({
        ...req,
        ...next,
        scopeId: f.scopeId,
        kind: 'approve',
      })
    ).effective,
  ).toBe(true);
});
test('decisions bind to a revision: after revising, earlier approvals and external confirmations do not count', async () => {
  const f = await fixture(),
    b = await fixture();
  await b.api().scope.addMember({ scopeId: b.scopeId, userId: f.root.userId });
  f.payload.targets.push(b.target);
  f.input.marksExternal = true;
  const req = await f.api().changeRequest.submit(f.input);
  const admin = await makeUser(f.db, {
    roles: ['admin'],
    totpSecret: 'synthetic',
    mustChangePassword: false,
  });
  await f
    .api()
    .changeRequest.decide({ ...req, scopeId: f.scopeId, kind: 'approve' });
  await f
    .api(admin)
    .changeRequest.recordExternalConfirmation({ ...req, ...record });
  await f
    .api()
    .changeRequest.revise({ ...f.input, id: req.id, expectedRevisionNo: 1 });
  const detail = await f.api(admin).changeRequest.get({ id: req.id });
  expect(detail.decisions).toEqual([]);
  expect(detail.externalConfirmations).toEqual([]);
  expect(detail.status.external.confirmed).toBe(false);
  expect(detail.status.targets.every((t) => t.decision === null)).toBe(true);
});
test('a stale revision id is rejected, a repeated click records one decision, and a second decision for the same side says already handled', async () => {
  const f = await pending(),
    api = f.api(f.root, randomUUID()).changeRequest;
  await fails(
    api.decide({ ...f.approval, revisionId: randomUUID() }),
    'STALE_VERSION',
  );
  const result = await api.decide(f.approval);
  expect(await api.decide(f.approval)).toEqual(result);
  await expect(
    f.api(f.root, randomUUID()).changeRequest.decide(f.approval),
  ).rejects.toThrow('本方已处理');
  expect(
    (await f.api().changeRequest.get({ id: f.request.id })).decisions,
  ).toHaveLength(1);
});
test('an approver may mark the change as touching external commitments without voiding approvals', async () => {
  const f = await fixture();
  const req = await f.api().changeRequest.submit(f.input);
  await f.api().changeRequest.decide({
    ...req,
    scopeId: f.scopeId,
    kind: 'approve',
    marksExternal: true,
  });
  const detail = await f.api().changeRequest.get({ id: req.id });
  expect(detail.status).toMatchObject({
    targets: [{ decision: 'approve' }],
    external: { required: true, confirmed: false },
    ready: false,
  });
});
test('only business or an admin records an external confirmation, only on the current revision of a change that needs one', async () => {
  const f = await fixture();
  const business = await businessReader(f);
  const api = f.api(business);
  const observer = f.api(await businessReader(f));
  const req = await f
    .api(f.member)
    .changeRequest.submit({ ...f.input, marksExternal: true });
  await f
    .api()
    .changeRequest.decide({ ...req, scopeId: f.scopeId, kind: 'approve' });
  const detail = await api.changeRequest.get({ id: req.id });
  expect(detail.canRecordExternal).toBe(true);
  expect(detail.currentRevision.targets).toMatchObject([
    {
      scope: { id: f.scopeId, name: expect.any(String), canOpen: false },
      base: { externalCommitments: [{ text: '交付样件' }] },
    },
  ]);
  expect((await api.center.my()).todos).toContainEqual(
    expect.objectContaining({
      kind: 'external_confirmation',
      objectId: req.id,
    }),
  );
  expect(await notices(f, req.id, [business.userId])).toHaveLength(1);
  const external = { ...req, ...record };
  await fails(
    f.api().changeRequest.recordExternalConfirmation(external),
    'INACCESSIBLE',
  );
  await fails(
    api.changeRequest.recordExternalConfirmation({
      ...external,
      revisionId: randomUUID(),
    }),
    'STALE_VERSION',
  );
  expect(
    await api.changeRequest.recordExternalConfirmation(external),
  ).toMatchObject({ state: 'effective' });
  await fails(api.scope.get({ id: f.scopeId }), 'INACCESSIBLE');
  expect(
    (await api.changeRequest.get({ id: req.id })).externalConfirmations,
  ).toMatchObject([{ actingAs: 'business', content: record.content }]);
  expect(await observer.changeRequest.get({ id: req.id })).toMatchObject({
    state: 'effective',
    externalConfirmations: [{ content: record.content }],
  });
  expect(
    JSON.stringify(await f.api(f.member).changeRequest.get({ id: req.id })),
  ).not.toContain(record.content);
  const other = await fixture();
  const ordinary = await other.api().changeRequest.submit(other.input);
  await other
    .api()
    .scope.addMember({ scopeId: other.scopeId, userId: business.userId });
  await fails(
    f
      .api(business)
      .changeRequest.recordExternalConfirmation({ ...ordinary, ...record }),
    'INVALID_STATE',
  );
});
test('an admin decides for any side and is recorded as admin', async () => {
  const f = await pending();
  const admin = await makeUser(f.db, {
    roles: ['admin'],
    totpSecret: 'synthetic',
    mustChangePassword: false,
  });
  await f.api(admin).changeRequest.decide(f.approval);
  expect(
    (await f.api().changeRequest.get({ id: f.request.id })).decisions,
  ).toMatchObject([{ actingAs: 'admin', actorId: admin.userId }]);
});
test('a downstream that appears after submission must confirm before the change takes effect', async () => {
  const f = await fixture(),
    b = await fixture();
  const req = await f.api().changeRequest.submit(f.input);
  await f.db.insert(dependencies).values({
    upstreamId: f.m.id,
    downstreamId: b.d.id,
    createdBy: f.root.userId,
  });
  expect(
    (
      await f
        .api()
        .changeRequest.decide({ ...req, scopeId: f.scopeId, kind: 'approve' })
    ).effective,
  ).toBe(false);
  expect(
    (await b.api().changeRequest.get({ id: req.id })).status.downstream,
  ).toEqual([{ scopeId: b.scopeId, decision: null }]);
  expect(
    (
      await f.db.execute(
        sql`select 1 from notifications where object_id=${req.id} and recipient_id=${b.root.userId}`,
      )
    ).rows,
  ).toHaveLength(1);
  expect(
    (
      await b
        .api()
        .changeRequest.decide({ ...req, scopeId: b.scopeId, kind: 'no_impact' })
    ).effective,
  ).toBe(true);
});
test('change decisions and external confirmations are append only for teamhub_app', async () => {
  const f = await pending();
  await f.api().changeRequest.decide(f.approval);
  const admin = await makeUser(f.db, {
    roles: ['admin'],
    totpSecret: 'synthetic',
    mustChangePassword: false,
  });
  await f.api(admin).changeRequest.recordExternalConfirmation(f.external);
  for (const table of ['change_decisions', 'external_confirmations'])
    for (const cmd of [`update ${table} set id=id`, `delete from ${table}`])
      await expect(f.db.execute(sql.raw(cmd))).rejects.toThrow(
        /permission denied|append.only/i,
      );
});
test('recording an external confirmation upgrades a previously advisory scope without replacing its snapshot', async () => {
  const f = await fixture(),
    root = await f.user();
  const project = await makeProject(f.db, { rootOwnerId: root.userId });
  const item = await makeWorkItem(f.db, {
    scopeId: project.id,
    ownerId: root.userId,
  });
  await f.db.execute(
    sql`insert into project_item_refs(project_id,work_item_id) values (${project.id},${f.d.id})`,
  );
  f.input.marksExternal = true;
  const req = await f.api().changeRequest.submit(f.input);
  await f
    .api()
    .changeRequest.decide({ ...req, scopeId: f.scopeId, kind: 'approve' });
  await f.db.insert(dependencies).values({
    upstreamId: f.m.id,
    downstreamId: item.id,
    createdBy: f.root.userId,
  });
  const admin = await makeUser(f.db, {
    roles: ['admin'],
    totpSecret: 'synthetic',
    mustChangePassword: false,
  });
  expect(
    await f
      .api(admin)
      .changeRequest.recordExternalConfirmation({ ...req, ...record }),
  ).toEqual({ state: 'pending', effective: false });
  const detail = await f.api(root).changeRequest.get({ id: req.id });
  expect(detail.affected).toHaveLength(1);
  expect(detail.status.downstream).toEqual([
    { scopeId: project.id, decision: null },
  ]);
  expect(
    (
      await f.db.execute(
        sql`select requires_confirmation from change_downstream where revision_id=${req.revisionId} order by requires_confirmation`,
      )
    ).rows,
  ).toEqual([
    { requires_confirmation: false },
    { requires_confirmation: true },
  ]);
});

test('only readers with business access to every target receive revision-wide confirmation bodies', async () => {
  const a = await fixture(),
    b = await fixture();
  await b.api().scope.addMember({ scopeId: b.scopeId, userId: a.root.userId });
  a.payload.targets.push(b.target);
  a.input.marksExternal = true;
  const req = await a.api().changeRequest.submit(a.input),
    admin = await makeUser(a.db, {
      roles: ['admin'],
      totpSecret: 'synthetic',
      mustChangePassword: false,
    });
  const detail = (user = a.root) =>
    a.api(user).changeRequest.get({ id: req.id });
  expect((await detail()).externalConfirmations).toBeNull();
  expect((await detail()).status.external).toMatchObject({
    confirmed: false,
    count: 0,
  });
  for (const content of ['虚构乙方邮件一', '虚构乙方截图二'])
    await a
      .api(admin)
      .changeRequest.recordExternalConfirmation({ ...req, ...record, content });
  for (const user of [a.root, b.root, a.member]) {
    const view = await detail(user);
    expect(view.externalConfirmations).toBeNull();
    expect(view.status.external).toMatchObject({ confirmed: true, count: 2 });
    expect(JSON.stringify(view)).not.toContain('虚构乙方');
  }
  const full = await detail(admin);
  expect(full.externalConfirmations).toHaveLength(2);
  expect(full.externalConfirmations?.[0]).toMatchObject({
    ...record,
    content: '虚构乙方邮件一',
    recordedBy: admin.userId,
  });
  await a
    .api()
    .changeRequest.revise({ ...a.input, id: req.id, expectedRevisionNo: 1 });
  expect((await detail()).status.external).toMatchObject({
    confirmed: false,
    count: 0,
  });
});

test.each(['reject', 'no_impact', 'require_inclusion'] as const)(
  'an applicant deciding %s is not recorded as self-approving',
  async (kind) => {
    const f = await fixture();
    const down = await makeProject(f.db, { rootOwnerId: f.root.userId }),
      item = await makeWorkItem(f.db, {
        scopeId: down.id,
        ownerId: f.root.userId,
      });
    await f.db.insert(dependencies).values({
      upstreamId: f.m.id,
      downstreamId: item.id,
      createdBy: f.root.userId,
    });
    const req = await f.api().changeRequest.submit(f.input);
    await f.api().changeRequest.decide({
      ...req,
      scopeId: kind === 'reject' ? f.scopeId : down.id,
      kind,
      comment: '复核意见',
    });
    expect(
      (
        await f.db.execute(
          sql`select kind,is_self_approval from change_decisions where revision_id=${req.revisionId}`,
        )
      ).rows,
    ).toEqual([{ kind, is_self_approval: false }]);
  },
);

async function liveFlagFixture() {
  const f = await fixture();
  const item = await makeWorkItem(f.db, {
    scopeId: f.scopeId,
    ownerId: f.root.userId,
    type: 'deliverable',
  });
  f.draft.deliverables.push({
    workItemId: item.id,
    title: item.title,
    conditions: [],
    isExternalCommitment: false,
  });
  const req = await f.api().changeRequest.submit(f.input);
  const marked = await f.api().workItem.update({
    id: item.id,
    expectedVersion: item.version,
    isExternalCommitment: true,
    reason: '新增对外承诺',
  });
  const unmark = () =>
    f.api().workItem.update({
      id: item.id,
      expectedVersion: marked.version,
      isExternalCommitment: false,
      reason: '撤销对外承诺',
    });
  return {
    ...f,
    req,
    unmark,
    approval: { ...req, scopeId: f.scopeId, kind: 'approve' as const },
  };
}

test('applyIfReady preserves approvals and advances the baseline after the last live flag is cleared', async () => {
  const f = await liveFlagFixture();
  await f.api().changeRequest.decide(f.approval);
  const get = () => f.api().changeRequest.get({ id: f.req.id });
  const before = await get();
  const key = randomUUID(),
    apply = () => f.api(f.root, key).changeRequest.applyIfReady(f.req);
  await expect(apply()).rejects.toMatchObject({
    cause: {
      code: 'INVALID_STATE',
      message: expect.stringContaining('对外确认'),
    },
  });
  await f.unmark();
  expect(await get()).toMatchObject({
    state: 'pending',
    status: { ready: true },
    canApplyIfReady: true,
  });
  expect(
    (await f.api(f.member).changeRequest.get({ id: f.req.id })).canApplyIfReady,
  ).toBe(false);
  await fails(
    f.api(f.member).changeRequest.applyIfReady(f.req),
    'INACCESSIBLE',
  );
  expect(
    (await f.api().baseline.current({ scopeId: f.scopeId }))?.versionNo,
  ).toBe(1);
  const result = await apply();
  expect(result).toEqual({ state: 'effective', effective: true });
  expect(await apply()).toEqual(result);
  expect((await get()).decisions).toEqual(before.decisions);
  expect(
    (await f.api().baseline.current({ scopeId: f.scopeId }))?.versionNo,
  ).toBe(2);
});

test('商务登记人能跨修订回看，其他非成员的读权随当前修订的对外确认要求结束', async () => {
  const f = await fixture();
  const recorder = f.api(await businessReader(f)).changeRequest;
  const observer = f.api(await businessReader(f)).changeRequest;
  const req = await f
    .api()
    .changeRequest.submit({ ...f.input, marksExternal: true });
  await recorder.recordExternalConfirmation({ ...req, ...record });
  const get = { id: req.id };
  expect((await observer.get(get)).externalConfirmations).toMatchObject([
    { content: record.content },
  ]);
  const next = await f
    .api()
    .changeRequest.revise({ ...f.input, ...get, expectedRevisionNo: 1 });
  await f.api().changeRequest.decide({
    ...req,
    ...next,
    scopeId: f.scopeId,
    kind: 'approve',
  });
  expect(await recorder.get(get)).toMatchObject({
    state: 'effective',
    canRecordExternal: false,
    status: { external: { required: false } },
    currentRevision: {
      targets: [{ base: { externalCommitments: [{ text: '交付样件' }] } }],
    },
  });
  await fails(observer.get(get), 'INACCESSIBLE');
});

test('applyIfReady lists missing requirements, authorizes current parties and rejects a superseded revision', async () => {
  const f = await fixture(),
    b = await fixture();
  await f.db.insert(dependencies).values({
    upstreamId: f.m.id,
    downstreamId: b.d.id,
    createdBy: f.root.userId,
  });
  const input = { ...f.input, marksExternal: true };
  const req = await f.api(f.member).changeRequest.submit(input);
  const delegate = await f.user();
  const delegation = await b.api().delegation.create({
    scopeId: b.scopeId,
    delegateId: delegate.userId,
    validFrom: '2020-01-01',
    validTo: '2099-12-31',
  });
  const admin = await makeUser(f.db, {
    roles: ['admin'],
    totpSecret: 'synthetic',
    mustChangePassword: false,
  });
  for (const actor of [f.member, f.root, b.root, delegate, admin]) {
    const error = await f
      .api(actor)
      .changeRequest.applyIfReady(req)
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ cause: { code: 'INVALID_STATE' } });
    for (const missing of ['批准', '下游', '对外确认'])
      expect(error).toMatchObject({
        message: expect.stringContaining(missing),
      });
  }
  await b.api().delegation.end({ id: delegation.id, expectedVersion: 1 });
  await fails(f.api(delegate).changeRequest.applyIfReady(req), 'INACCESSIBLE');
  await f
    .api(f.member)
    .changeRequest.revise({ ...input, id: req.id, expectedRevisionNo: 1 });
  await fails(f.api(f.member).changeRequest.applyIfReady(req), 'STALE_VERSION');
  expect((await f.api().changeRequest.get({ id: req.id })).decisions).toEqual(
    [],
  );
});

const externalNotice = '有变更申请需要登记对外确认';
async function businessReader(f: Awaited<ReturnType<typeof fixture>>) {
  return makeUser(f.db, {
    roles: ['business'],
    mustChangePassword: false,
  });
}
async function notices(
  f: Awaited<ReturnType<typeof fixture>>,
  id: string,
  recipients: string[],
) {
  return (
    await f.db.execute<{ recipient_id: string }>(
      sql`select recipient_id from notifications where object_id=${id} and title=${externalNotice}
        and recipient_id=any(${sql.param(recipients)}::uuid[]) order by recipient_id,created_at,id`,
    )
  ).rows;
}

test.each([true, false])(
  'decisions notify readable active business recipients once for live external flags (approver mark %s)',
  async (marksExternal) => {
    const f = await liveFlagFixture(),
      reader = await businessReader(f);
    const absent = await businessReader(f);
    await f.db.execute(
      sql`update users set status='departed',departed_at=now() where id=${absent.userId}`,
    );
    const recipients = [reader.userId, absent.userId];
    expect(await notices(f, f.req.id, recipients)).toEqual([]);
    const key = randomUUID(),
      api = f.api(f.root, key).changeRequest;
    const decision = { ...f.approval, marksExternal };
    await api.decide(decision);
    await api.decide(decision);
    await fails(f.api().changeRequest.decide(decision), 'INVALID_STATE');
    const rows = await notices(f, f.req.id, recipients);
    expect(rows.map((r) => r.recipient_id)).toEqual([reader.userId]);
    await fails(f.api().changeRequest.applyIfReady(f.req), 'INVALID_STATE');
    expect(await notices(f, f.req.id, recipients)).toEqual(rows);
  },
);

test('external registration notifications follow each submitted or revised state and stop once confirmed', async () => {
  const f = await fixture(),
    reader = await businessReader(f),
    second = await businessReader(f);
  const recipients = [reader.userId, second.userId].sort();
  const observed = [...recipients, f.member.userId];
  const input = { ...f.input, marksExternal: true };
  const req = await f.api().changeRequest.submit(input);
  expect(
    (await notices(f, req.id, observed)).map((r) => r.recipient_id),
  ).toEqual(recipients);
  const next = await f
    .api()
    .changeRequest.revise({ ...input, id: req.id, expectedRevisionNo: 1 });
  const rows = await notices(f, req.id, observed);
  expect(rows.map((r) => r.recipient_id)).toEqual(
    recipients.flatMap((id) => [id, id]),
  );
  await f
    .api(reader)
    .changeRequest.recordExternalConfirmation({ ...req, ...next, ...record });
  const late = await businessReader(f);
  await f.api().changeRequest.decide({
    ...req,
    ...next,
    scopeId: f.scopeId,
    kind: 'approve',
  });
  expect(await notices(f, req.id, [...observed, late.userId])).toEqual(rows);
});

test('an unready applyIfReady commits newly needed business and downstream notifications despite INVALID_STATE', async () => {
  const f = await liveFlagFixture(),
    b = await fixture(),
    reader = await businessReader(f);
  await f.db.insert(dependencies).values({
    upstreamId: f.m.id,
    downstreamId: b.d.id,
    createdBy: f.root.userId,
  });
  await fails(f.api().changeRequest.applyIfReady(f.req), 'INVALID_STATE');
  expect(
    (await notices(f, f.req.id, [reader.userId])).map((r) => r.recipient_id),
  ).toEqual([reader.userId]);
  const view = await b.api().changeRequest.get({ id: f.req.id });
  expect(view.status.downstream).toContainEqual({
    scopeId: b.scopeId,
    decision: null,
  });
  expect(view.decisions).toEqual([]);
  await fails(f.api().changeRequest.applyIfReady(f.req), 'INVALID_STATE');
  expect(await notices(f, f.req.id, [reader.userId])).toHaveLength(1);
  const audit = await f.db.execute(
    sql`select actor_id,after from audit_events where action='changeRequest.applyIfReady' and object_id=${f.req.id}`,
  );
  expect(audit.rows).toMatchObject([
    {
      actor_id: f.root.userId,
      after: {
        revisionId: f.req.revisionId,
        addedDownstreamScopeIds: [b.scopeId],
      },
    },
  ]);
});
