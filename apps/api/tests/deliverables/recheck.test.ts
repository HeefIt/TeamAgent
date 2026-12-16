import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { BaselineDraft } from '../../src/modules/baselines/content.js';
import { pendingRecheckQuery } from '../../src/modules/deliverables/rules.js';
import { dependencies } from '../../src/modules/dependencies/schema.js';
import { fails, fixture } from '../changes/fixture.js';
import { makeUser, makeWorkItem } from '../helpers/factory.js';

type Fixture = Awaited<ReturnType<typeof fixture>>;
const detail = (f: Fixture) =>
  f.api().deliverable.get({ deliverableId: f.d.id });
const submit = (f: Fixture, label: string) =>
  f.api().deliverable.submitRevision({
    deliverableId: f.d.id,
    label,
    kind: 'physical',
  });
async function accept(f: Fixture) {
  const revision = await submit(f, '初版');
  const [old] = (await f.api().condition.list({ workItemId: f.d.id })).items;
  expect.assert(old);
  const input = {
    revisionId: revision.id,
    conclusion: 'pass' as const,
    conditionResults: [
      { conditionVersionId: old.versionId, result: 'met' as const },
    ],
  };
  const record = await f.api().deliverable.recordAcceptance(input);
  return { revision, record, input };
}
async function effect(f: Fixture, changeConditions = true) {
  if (changeConditions) f.deliverable.conditions.push({ text: '包装完整' });
  const request = await f.api().changeRequest.submit(f.input);
  expect(
    (
      await f.api().changeRequest.decide({
        ...request,
        scopeId: f.scopeId,
        kind: 'approve',
      })
    ).effective,
  ).toBe(true);
  return request;
}
async function pending(f: Fixture) {
  const row = (await detail(f)).recheck;
  expect.assert(row);
  return {
    recheckId: row.id,
    expectedVersion: row.version,
    reason: '已有检验报告覆盖新条件',
  };
}
test('a change that revises the conditions of an accepted deliverable asks its acceptance owner to decide', async () => {
  const f = await fixture();
  const { record, revision } = await accept(f);
  const before = (await detail(f)).revisions;
  const request = await effect(f);
  const after = await detail(f);
  expect(after).toMatchObject({
    state: 'passed',
    latestRecordId: record.id,
    recheck: { changeRequestId: request.id, version: 1 },
  });
  expect(after.revisions[0]?.records).toEqual(before[0]?.records);
  const base = await f.api().baseline.current({ scopeId: f.scopeId });
  expect(
    (
      await f.db.execute(
        sql`select * from acceptance_recheck_items where id=${after.recheck?.id}`,
      )
    ).rows,
  ).toMatchObject([
    {
      state: 'pending',
      revision_id: revision.id,
      baseline_version_id: base?.id,
    },
  ]);
});
test('keeping the conclusion needs a reason and is recorded', async () => {
  const f = await fixture();
  await accept(f);
  await effect(f);
  const input = await pending(f);
  const keep = f.api(f.root, randomUUID()).deliverable.keepConclusion;
  await expect(keep({ ...input, reason: ' ' })).rejects.toThrow();
  await fails(keep({ ...input, expectedVersion: 2 }), 'STALE_VERSION');
  const result = await keep(input);
  expect(await keep(input)).toEqual(result);
  expect(await detail(f)).toMatchObject({
    state: 'passed',
    recheck: null,
    revisions: [
      {
        rechecks: [
          {
            state: 'kept',
            reason: input.reason,
            decidedBy: f.root.userId,
            actingAs: 'acceptance_owner',
            version: 2,
          },
        ],
      },
    ],
  });
  expect(
    (
      await f.db.execute(
        sql`select before,after,reason from audit_events where action='deliverable.keepConclusion' and object_id=${input.recheckId}`,
      )
    ).rows,
  ).toMatchObject([
    {
      before: { state: 'pending' },
      after: { state: 'kept' },
      reason: input.reason,
    },
  ]);
});
test('rechecking is a new acceptance record on the latest revision against the current conditions', async () => {
  const f = await fixture();
  const { revision, record, input } = await accept(f);
  const downstream = await makeWorkItem(f.db, {
    scopeId: f.scopeId,
    ownerId: f.root.userId,
  });
  const dep = await f.api().dependency.create({
    kind: 'acceptance',
    upstreamId: f.d.id,
    downstreamId: downstream.id,
  });
  await effect(f);
  await f
    .api()
    .deliverable.recordAcceptance({ ...input, correctsRecordId: record.id });
  await pending(f);
  await fails(f.api().deliverable.recordAcceptance(input), 'VALIDATION');
  const { items } = await f.api().condition.list({ workItemId: f.d.id });
  const result = await f.api().deliverable.recordAcceptance({
    revisionId: revision.id,
    conclusion: 'fail',
    findings: '包装破损',
    conditionResults: items.map((i) => ({
      conditionVersionId: i.versionId,
      result: 'unmet',
    })),
  });
  expect(await detail(f)).toMatchObject({
    state: 'failed',
    recheck: null,
    revisions: [
      { rechecks: [{ state: 'rechecked', acceptanceRecordId: result.id }] },
    ],
  });
  expect(
    await f.db.select().from(dependencies).where(eq(dependencies.id, dep.id)),
  ).toMatchObject([{ reviewPending: true }]);
});
test('no decision is needed when the latest revision has no conclusion or the conditions did not change', async () => {
  for (const changed of [true, false]) {
    const f = await fixture();
    await accept(f);
    if (changed) await submit(f, '未验新版');
    await effect(f, changed);
    expect((await detail(f)).recheck).toBeNull();
    expect(
      (
        await f.db.execute(
          sql`select id from acceptance_recheck_items where deliverable_id=${f.d.id}`,
        )
      ).rows,
    ).toEqual([]);
  }
});
test.each([true, false])(
  'first inclusion compares the accepted item’s own conditions (add condition: %s)',
  async (addCondition) => {
    const f = await fixture();
    const item = await makeWorkItem(f.db, {
      scopeId: f.scopeId,
      ownerId: f.root.userId,
      type: 'deliverable',
    });
    const api = f.api();
    const { id: conditionId, currentVersionId } = await api.condition.create({
      scopeId: f.scopeId,
      workItemId: item.id,
      kind: 'deliverable',
      text: '规格合格',
    });
    const revision = await api.deliverable.submitRevision({
      deliverableId: item.id,
      label: '初版',
      kind: 'physical',
    });
    const record = await api.deliverable.recordAcceptance({
      revisionId: revision.id,
      conclusion: 'pass',
      conditionResults: [
        { conditionVersionId: currentVersionId, result: 'met' },
      ],
    });
    f.draft.deliverables.push({
      workItemId: item.id,
      title: item.title,
      isExternalCommitment: false,
      conditions: [
        { conditionId, text: '规格合格' },
        ...(addCondition ? [{ text: '包装完整' }] : []),
      ],
    });
    const request = await effect(f, false);
    const result = await api.deliverable.get({ deliverableId: item.id });
    expect(result.latestRecordId).toBe(record.id);
    if (addCondition)
      expect(result.recheck).toMatchObject({ changeRequestId: request.id });
    else expect(result.recheck).toBeNull();
  },
);

test('moving an accepted deliverable between baselines and revising its conditions creates a decision on the destination version', async () => {
  const f = await fixture(),
    dest = await fixture();
  const { revision } = await accept(f);
  await dest
    .api()
    .scope.addMember({ scopeId: dest.scopeId, userId: f.root.userId });
  f.milestone.deliverables = [];
  dest.draft.deliverables.push({
    ...f.deliverable,
    conditions: [{ text: '改按防水要求验收' }],
  });
  f.payload.targets.push(dest.target);
  f.payload.moves.push({
    workItemId: f.d.id,
    toScopeId: dest.scopeId,
    toParentId: null,
  });
  const request = await f.api().changeRequest.submit(f.input);
  for (const target of [f, dest]) {
    const decision = await target.api().changeRequest.decide({
      ...request,
      scopeId: target.scopeId,
      kind: 'approve',
    });
    expect(decision.effective).toBe(target === dest);
  }
  const base = await dest.api().baseline.current({ scopeId: dest.scopeId });
  expect(base?.content.deliverables[0]).toMatchObject({
    workItemId: f.d.id,
    conditions: [{ text: '改按防水要求验收' }],
  });
  const result = await dest.api().deliverable.get({ deliverableId: f.d.id });
  expect(result.recheck).toMatchObject({ changeRequestId: request.id });
  expect(
    (await f.db.execute(pendingRecheckQuery(sql`${f.d.id}`))).rows,
  ).toMatchObject([
    { revision_id: revision.id, baseline_version_id: base?.id },
  ]);
});

async function twoChanges() {
  const f = await fixture();
  const { revision } = await accept(f);
  const first = await effect(f);
  const current = await f.api().baseline.current({ scopeId: f.scopeId });
  const draft = BaselineDraft.parse(current?.content);
  const deliverable = draft.milestones[0]?.deliverables[0];
  expect.assert(deliverable);
  deliverable.conditions = [];
  f.target.draft = draft;
  const second = await effect(f, false);
  return { f, revision, first, second };
}
test('keeping the first conclusion leaves the second change pending in the deliverable detail', async () => {
  const { f, first, second } = await twoChanges();
  const initial = (await detail(f)).recheck;
  expect.assert(initial);
  expect(initial.changeRequestId).toBe(first.id);
  await f.api().deliverable.keepConclusion({
    recheckId: initial.id,
    expectedVersion: initial.version,
    reason: '首项已有验证',
  });
  const result = await detail(f);
  expect(result.revisions[0]?.rechecks).toMatchObject([
    { changeRequestId: first.id, state: 'kept' },
  ]);
  expect(result.recheck).toMatchObject({
    changeRequestId: second.id,
    version: 1,
  });
  expect(
    (await f.db.execute(pendingRecheckQuery(sql`${f.d.id}`))).rows,
  ).toMatchObject([{ id: result.recheck?.id, state: 'pending' }]);
});
test('one new acceptance against current conditions resolves every pending change on that revision', async () => {
  const { f, revision, first, second } = await twoChanges();
  const pendingRows = await f.db.execute(pendingRecheckQuery(sql`${f.d.id}`));
  expect(pendingRows.rows.map((row) => row.change_request_id)).toEqual([
    first.id,
    second.id,
  ]);
  const record = await f.api().deliverable.recordAcceptance({
    revisionId: revision.id,
    conclusion: 'pass',
    conditionResults: [],
  });
  const result = await detail(f);
  expect(result.recheck).toBeNull();
  const decisions = result.revisions[0]?.rechecks;
  expect(decisions?.map((r) => r.changeRequestId).sort()).toEqual(
    [first.id, second.id].sort(),
  );
  expect(decisions).toMatchObject([
    { state: 'rechecked', acceptanceRecordId: record.id },
    { state: 'rechecked', acceptanceRecordId: record.id },
  ]);
});
test('a newer revision makes the pending decision disappear', async () => {
  const f = await fixture();
  await accept(f);
  await effect(f);
  const input = await pending(f);
  const rows = async () =>
    (await f.db.execute(pendingRecheckQuery(sql`${f.d.id}`))).rows;
  expect(await rows()).toHaveLength(1);
  await submit(f, '第二版');
  expect(await rows()).toEqual([]);
  expect((await detail(f)).recheck).toBeNull();
  await fails(f.api().deliverable.keepConclusion(input), 'INVALID_STATE');
});
test('a text correction never asks for a recheck', async () => {
  const f = await fixture();
  await accept(f);
  f.milestone.targetDate = '2027-04-01';
  const [condition] = f.deliverable.conditions;
  expect.assert(condition);
  condition.text = '尺寸符合要求';
  await f.api().baseline.correctText({
    scopeId: f.scopeId,
    expectedBaselineVersionId: f.base.id,
    draft: f.draft,
    reason: '统一用词',
  });
  expect((await detail(f)).recheck).toBeNull();
  // 随后的正式变更只改交期，不能拿验收记录里的旧条件与新基线比较。
  f.milestone.targetDate = '2027-05-01';
  await effect(f, false);
  expect((await detail(f)).recheck).toBeNull();
});

test.each(['cancelled_item', 'closed', 'cancelled'] as const)(
  'the pending query excludes %s and an old decision link cannot be used',
  async (status) => {
    const f = await fixture();
    await accept(f);
    await effect(f);
    const input = await pending(f);
    if (status === 'cancelled_item') {
      await f.db.execute(
        sql`update work_items set status='cancelled',cancel_reason='停止打样' where id=${f.d.id}`,
      );
    } else {
      await f.db.execute(
        sql`update scopes set status=${status},cancel_reason=${status === 'cancelled' ? '客户撤销' : null} where id=${f.scopeId}`,
      );
    }
    expect(
      (await f.db.execute(pendingRecheckQuery(sql`${f.d.id}`))).rows,
    ).toEqual([]);
    expect((await detail(f)).recheck).toBeNull();
    await fails(f.api().deliverable.keepConclusion(input), 'INVALID_STATE');
  },
);
test('only the acceptance owner or an admin decides, and the decision follows an acceptance owner change', async () => {
  for (const useAdmin of [false, true]) {
    const f = await fixture();
    await accept(f);
    await effect(f);
    const input = await pending(f);
    await fails(
      f.api(f.member).deliverable.keepConclusion(input),
      'INACCESSIBLE',
    );
    const milestone = await f.api().workItem.get({ id: f.m.id });
    await f.api().workItem.update({
      id: f.m.id,
      expectedVersion: milestone.version,
      acceptanceOwnerId: f.member.userId,
      reason: '移交样件验收',
    });
    await fails(f.api().deliverable.keepConclusion(input), 'INACCESSIBLE');
    const actor = useAdmin
      ? await makeUser(f.db, {
          roles: ['admin'],
          totpSecret: 'synthetic',
          mustChangePassword: false,
        })
      : f.member;
    await f.api(actor).deliverable.keepConclusion(input);
    expect(await detail(f)).toMatchObject({
      revisions: [
        {
          rechecks: [
            {
              decidedBy: actor.userId,
              actingAs: useAdmin ? 'admin' : 'acceptance_owner',
            },
          ],
        },
      ],
    });
  }
});
