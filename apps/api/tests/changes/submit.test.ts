import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { requestHash } from '../../src/core/command.js';
import { makeProject, makeUser } from '../helpers/factory.js';
import { fails, fixture } from './fixture.js';

test('a release member submits a change that delays its milestone', async () => {
  const { db, user, api, member, base, root, scopeId, input } = await fixture();
  const delegate = await user();
  await api().delegation.create({
    scopeId,
    delegateId: delegate.userId,
    validFrom: '2020-01-01',
    validTo: '2040-01-01',
  });
  const caller = api(member, randomUUID());
  const result = await caller.changeRequest.submit(input);
  expect(await caller.changeRequest.submit(input)).toEqual(result);
  expect(
    (
      await db.execute(
        sql`select r.state,v.revision_no,v.payload_hash,t.base_version_id from change_requests r join change_request_revisions v on v.id=r.current_revision_id join change_targets t on t.revision_id=v.id where r.id=${result.id}`,
      )
    ).rows,
  ).toEqual([
    {
      state: 'pending',
      revision_no: 1,
      payload_hash: requestHash(input),
      base_version_id: base.id,
    },
  ]);
  expect(
    (
      await db.execute(
        sql`select recipient_id from notifications where object_id=${result.id} and object_type='change_request'`,
      )
    ).rows
      .map((x) => x.recipient_id)
      .sort(),
  ).toEqual([root.userId, delegate.userId].sort());
  expect(
    JSON.stringify(
      (
        await db.execute(
          sql`select before,after from audit_events where object_id=${result.id}`,
        )
      ).rows,
    ),
  ).not.toContain(input.reason);
});
test('targets must be readable and the applicant must be a member, root owner or delegate of at least one', async () => {
  const { db, input, api, member, user, payload } = await fixture();
  const manager = await makeUser(db, {
    roles: ['team_manager'],
    mustChangePassword: false,
  });
  await fails(api(manager).changeRequest.submit(input), 'INACCESSIBLE');
  payload.targets.push({
    scopeId: (await makeProject(db, { rootOwnerId: (await user()).userId })).id,
    draft: null,
  });
  await fails(api(member).changeRequest.preview(input), 'INACCESSIBLE');
});
test('a baselined target needs a draft; an unbaselined target only receives moved items; every move source and destination is a target', async () => {
  const { db, root, m, target, input, payload, api, draft } = await fixture();
  const dest = await makeProject(db, { rootOwnerId: root.userId });
  const reject = () => fails(api().changeRequest.preview(input), 'VALIDATION');
  target.draft = null;
  await reject();
  target.draft = draft;
  payload.moves.push({
    workItemId: m.id,
    toScopeId: dest.id,
    toParentId: null,
  });
  await reject();
  payload.targets.push({ scopeId: dest.id, draft: null });
  payload.moves = [];
  await reject();
  payload.targets.shift();
  payload.moves = [{ workItemId: m.id, toScopeId: dest.id, toParentId: null }];
  await reject();
});
test('drafts list only existing, non-cancelled milestones and deliverables of the target after the moves, each under its nearest milestone', async () => {
  const {
    api,
    input,
    draft,
    m,
    d,
    db,
    payload,
    milestone: row,
    deliverable: child,
  } = await fixture();
  const reject = () => fails(api().changeRequest.preview(input), 'VALIDATION');
  draft.deliverables.push(child);
  await reject();
  row.deliverables = [];
  await reject();
  draft.deliverables = [];
  row.deliverables = [{ ...child, workItemId: m.id }];
  await reject();
  row.deliverables = [child];
  row.requiredConditions = child.conditions;
  await reject();
  row.requiredConditions = [];
  await db.execute(
    sql`update work_items set status='cancelled',cancel_reason='终止' where id=${d.id}`,
  );
  await reject();
  const { checkPayload } = await import('../../src/modules/changes/payload.js');
  expect((await checkPayload(db, payload, 'collect')).length).toBeGreaterThan(
    0,
  );
});
test('conditions of a closed milestone and release conditions of a published release cannot be changed', async () => {
  const { db, m, scopeId, draft, milestone, api, input } = await fixture();
  await db.execute(
    sql`update work_items set closure_state='closed' where id=${m.id}`,
  );
  milestone.requiredConditions = [{ text: '新增' }];
  await fails(api().changeRequest.submit(input), 'INVALID_STATE');
  milestone.requiredConditions = [];
  await db.execute(
    sql`update scopes set status='published' where id=${scopeId}`,
  );
  draft.releaseConditions = [{ text: '新增' }];
  await fails(api().changeRequest.preview(input), 'INVALID_STATE');
});
test('an applicant without business access must omit external commitments and they stay unchanged', async () => {
  const { member, draft, api, input } = await fixture();
  draft.externalCommitments = [];
  await fails(api(member).changeRequest.submit(input), 'VALIDATION');
  delete draft.externalCommitments;
  const { id } = await api(member).changeRequest.submit(input);
  const result = await api().changeRequest.get({ id });
  expect(
    result.currentRevision.targets[0]?.base?.externalCommitments?.[0]?.customer,
  ).toBe('虚构客户甲');
  expect(result.currentRevision.externalTriggers).toEqual([]);
});
for (const action of ['submit', 'revise', 'preview'] as const) {
  test.each([false, true])(
    `${action} rejects unauthorized business fields with the same message (baseline has commitments: %s)`,
    async (withExternalCommitments) => {
      const { api, member, input, draft, milestone, m } = await fixture({
        withExternalCommitments,
      });
      const changes = api(member).changeRequest;
      const existing = action === 'revise' ? await changes.submit(input) : null;
      if (!m.plannedDue) throw new Error('虚构里程碑缺少基线日期');
      milestone.targetDate = m.plannedDue;
      draft.externalCommitments = [];
      const request = existing
        ? changes.revise({ ...input, id: existing.id, expectedRevisionNo: 1 })
        : action === 'preview'
          ? changes.preview(input)
          : changes.submit(input);
      await expect(request).rejects.toMatchObject({
        cause: { code: 'VALIDATION' },
        message: '无商务资料权限时请省略对外承诺',
      });
    },
  );
}
test('touching external commitments is detected from commitments, external items or the applicant mark', async () => {
  const { api, input, draft, milestone } = await fixture();
  const triggers = async () =>
    (await api().changeRequest.preview(input)).externalTriggers;
  draft.externalCommitments = [];
  expect(await triggers()).toEqual(['commitments']);
  delete draft.externalCommitments;
  milestone.isExternalCommitment = true;
  expect(await triggers()).toEqual(['external_items']);
  milestone.isExternalCommitment = false;
  input.marksExternal = true;
  expect(await triggers()).toEqual(['applicant']);
});
test('a change with no difference is rejected', async () => {
  const { api, input, m, milestone } = await fixture();
  milestone.targetDate = '2027-04-01';
  milestone.title = ` ${m.title} `;
  await expect(api().changeRequest.submit(input)).rejects.toThrow('没有改动');
});
test('revising creates a new revision and notifies the approvers again; ended requests cannot be revised', async () => {
  const { api, input, db, root, member } = await fixture();
  const c = api(member).changeRequest;
  const { id } = await c.submit(input);
  const revised = { ...input, id, expectedRevisionNo: 1, reason: '再次试验' };
  await c.revise(revised);
  await fails(c.revise(revised), 'STALE_VERSION');
  expect(
    (
      await db.execute(
        sql`select reason from change_request_revisions where change_request_id=${id} order by revision_no`,
      )
    ).rows,
  ).toEqual([{ reason: input.reason }, { reason: revised.reason }]);
  expect(
    (
      await db.execute(
        sql`select id from notifications where object_id=${id} and recipient_id=${root.userId}`,
      )
    ).rows,
  ).toHaveLength(2);
  await c.withdraw({ id, expectedVersion: 2 });
  await fails(c.revise({ ...revised, expectedRevisionNo: 2 }), 'INVALID_STATE');
});
test('withdrawing ends the request; only the applicant or an admin withdraws', async () => {
  const { api, input, member, db } = await fixture();
  const { id } = await api(member).changeRequest.submit(input);
  await fails(
    api().changeRequest.withdraw({ id, expectedVersion: 1 }),
    'INACCESSIBLE',
  );
  const admin = await makeUser(db, {
    roles: ['admin'],
    totpSecret: 'synthetic',
    mustChangePassword: false,
  });
  await api(admin).changeRequest.withdraw({ id, expectedVersion: 1 });
  expect(await api().changeRequest.get({ id })).toMatchObject({
    state: 'withdrawn',
    endedAt: expect.anything(),
  });
});
test('pending requests block confirming and correcting the baseline of their targets', async () => {
  const { db, api, input, payload, draft, m, root, scopeId, base } =
    await fixture();
  const dest = await makeProject(db, { rootOwnerId: root.userId });
  draft.milestones = [];
  payload.targets.push({ scopeId: dest.id, draft: null });
  payload.moves.push({
    workItemId: m.id,
    toScopeId: dest.id,
    toParentId: null,
  });
  const { id } = await api().changeRequest.submit(input);
  const confirm = {
    scopeId: dest.id,
    expectedVersion: 1,
    resources: [],
    externalItemIds: [],
    externalCommitments: [],
  };
  await fails(api().baseline.confirm(confirm), 'INVALID_STATE');
  await fails(
    api().baseline.correctText({
      scopeId,
      expectedBaselineVersionId: base.id,
      draft,
      reason: '文字',
    }),
    'INVALID_STATE',
  );
  payload.targets.pop();
  payload.moves = [];
  await api().changeRequest.revise({ ...input, id, expectedRevisionNo: 1 });
  await api().baseline.confirm(confirm);
});
test('closed or cancelled scopes cannot be targets', async () => {
  const { db, api, input, scopeId } = await fixture();
  for (const status of ['closed', 'cancelled']) {
    await db.execute(
      sql`update scopes set status=${status},cancel_reason='终止' where id=${scopeId}`,
    );
    await fails(api().changeRequest.submit(input), 'INVALID_STATE');
  }
});
test('revisions, targets and downstream rows are append-only for teamhub_app', async () => {
  const { db, api, input } = await fixture();
  await api().changeRequest.submit(input);
  for (const [table, column] of [
    ['change_request_revisions', 'reason'],
    ['change_targets', 'scope_id'],
    ['change_downstream', 'scope_id'],
  ] as const) {
    const t = sql.identifier(table),
      c = sql.identifier(column);
    for (const stmt of [sql`update ${t} set ${c}=${c}`, sql`delete from ${t}`])
      await expect(db.execute(stmt)).rejects.toThrow(/permission denied/);
  }
});

test('a revision retains original wording when normalized titles match alongside a date change', async () => {
  const { api, m, milestone, input } = await fixture();
  milestone.title = `  ${m.title}  `;
  const { id } = await api().changeRequest.submit(input);
  const view = await api().changeRequest.get({ id });
  expect(view.currentRevision.targets[0]?.draft?.milestones[0]?.title).toBe(
    m.title,
  );
  expect(view.currentRevision.targets[0]?.diff?.changed).toEqual([
    { workItemId: m.id, fields: ['targetDate'] },
  ]);
});

test('only open outstanding items from baselined project targets can be removed', async () => {
  const { api, db, input, payload, root, member, milestone, m } =
    await fixture();
  milestone.targetDate = m.plannedDue ?? milestone.targetDate;
  const project = await makeProject(db, { rootOwnerId: root.userId });
  const scopeId = project.id;
  await api().baseline.confirm({
    scopeId,
    expectedVersion: 1,
    resources: [],
    externalItemIds: [],
    externalCommitments: [],
  });
  const base = await api().baseline.current({ scopeId });
  const delivery = await db.execute<{ id: string }>(
    sql`insert into project_deliveries(project_id,kind,delivered_items,customer_conclusion,warnings,warning_item_ids,actor_id,acting_as) values (${scopeId},'partial','[]','同意','[]','{}',${root.userId},'root_owner') returning id`,
  );
  const deliveryId = delivery.rows[0]?.id;
  const open = await db.execute<{ id: string }>(
    sql`insert into delivery_outstanding_items(project_id,text,owner_id,plan,created_by_delivery_id) values (${scopeId},'补齐虚构样件',${root.userId},'试制',${deliveryId}) returning id`,
  );
  const row = open.rows[0];
  if (!row) throw new Error('缺少未完成内容');
  payload.outstandingRemovals = [row.id];
  await fails(api().changeRequest.preview(input), 'VALIDATION');
  payload.targets.push({ scopeId, draft: base?.content ?? null });
  await api().changeRequest.preview(input);
  const { id } = await api().changeRequest.submit(input);
  const detail = await api().changeRequest.get({ id });
  expect(
    detail.currentRevision.targets.find((t) => t.scope.id === scopeId),
  ).toMatchObject({
    outstandingRemovals: [
      {
        id: row.id,
        text: '补齐虚构样件',
        ownerId: root.userId,
        ownerName: expect.any(String),
      },
    ],
    diff: { changed: [], scopeFields: [], added: [], removed: [] },
  });
  const hidden = await api(member).changeRequest.get({ id });
  expect(JSON.stringify(hidden)).not.toContain(row.id);
  expect(JSON.stringify(hidden)).not.toContain('补齐虚构样件');
  expect(
    hidden.currentRevision.targets.find((t) => t.scope.id === scopeId),
  ).not.toHaveProperty('outstandingRemovals');
  await db.execute(
    sql`update delivery_outstanding_items set state='fulfilled',fulfilled_by_delivery_id=${deliveryId} where id=${row.id}`,
  );
  await fails(api().changeRequest.preview(input), 'VALIDATION');
});
