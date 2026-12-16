import { expect, test } from 'vitest';
import { fails } from '../changes/fixture.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';

async function fixture() {
  const db = testDb();
  const root = await makeUser(db, { mustChangePassword: false });
  const api = callerFor(db, root);
  const { id: scopeId } = await makeProject(db, {
    rootOwnerId: root.userId,
    status: 'active',
  });
  const common = { scopeId, ownerId: root.userId };
  const milestone = await makeWorkItem(db, {
    ...common,
    type: 'milestone',
    plannedDue: '2027-04-01',
    acceptanceOwnerId: root.userId,
  });
  async function item(title: string, parentId?: string) {
    const d = await makeWorkItem(db, {
      ...common,
      type: 'deliverable',
      parentId,
      title,
    });
    const rev = await api.deliverable.submitRevision({
      deliverableId: d.id,
      label: '初版',
      kind: 'physical',
    });
    await api.deliverable.recordAcceptance({
      revisionId: rev.id,
      conclusion: 'pass',
      conditionResults: [],
    });
    return { deliverableId: d.id, revisionId: rev.id };
  }
  const first = await item('交付物一', milestone.id),
    second = await item('交付物二');
  const confirm = () =>
    api.baseline.confirm({
      scopeId,
      expectedVersion: 1,
      externalItemIds: [],
      externalCommitments: [],
      resources: [],
    });
  const complete = {
    projectId: scopeId,
    kind: 'complete' as const,
    items: [first],
    customerConclusion: '客户签收',
    acknowledgedWarnings: [],
  };
  const version = async () => (await api.scope.get({ id: scopeId })).version;
  const preview = () =>
    api.delivery.previewDelivery({
      projectId: scopeId,
      kind: 'complete',
      items: [],
    });
  return {
    api,
    scopeId,
    root,
    first,
    second,
    confirm,
    complete,
    item,
    version,
    preview,
  };
}
test('with a baseline, complete delivery needs every baseline deliverable covered and nothing outside it', async () => {
  const f = await fixture();
  await f.confirm();
  await f.item('临时样品');
  expect((await f.preview()).uncovered.map((i) => i.id).sort()).toEqual(
    [f.first.deliverableId, f.second.deliverableId].sort(),
  );
  const expectedVersion = await f.version();
  await fails(
    f.api.delivery.recordDelivery({ ...f.complete, expectedVersion }),
    'INVALID_STATE',
  );
  await f.api.delivery.recordDelivery({
    ...f.complete,
    expectedVersion,
    items: [f.first, f.second],
  });
});
test('AT-22 with D2 moved out of the baseline together with its outstanding item, the project confirms complete delivery and the partial record stays', async () => {
  const f = await fixture();
  await f.confirm();
  const partial = await f.api.delivery.recordDelivery({
    ...f.complete,
    kind: 'partial',
    expectedVersion: await f.version(),
    outstanding: [
      { text: '交付物二', ownerId: f.root.userId, plan: '下周补齐' },
    ],
  });
  const history = () => f.api.delivery.listForProject({ projectId: f.scopeId });
  const [out] = (await history()).outstanding;
  const base = await f.api.baseline.current({ scopeId: f.scopeId });
  expect.assert(base && out);
  const req = await f.api.changeRequest.submit({
    title: '调整交付范围',
    reason: '客户调整',
    impact: '减少一件',
    marksExternal: false,
    payload: {
      targets: [
        { scopeId: f.scopeId, draft: { ...base.content, deliverables: [] } },
      ],
      moves: [],
      outstandingRemovals: [out.id],
    },
  });
  expect(
    (
      await f.api.changeRequest.decide({
        ...req,
        scopeId: f.scopeId,
        kind: 'approve',
      })
    ).effective,
  ).toBe(true);
  expect(await f.preview()).toMatchObject({
    uncovered: [],
    openOutstanding: [],
  });
  await f.api.delivery.recordDelivery({
    ...f.complete,
    expectedVersion: await f.version(),
    items: [],
  });
  expect(await history()).toMatchObject({
    deliveries: [
      { kind: 'complete' },
      { id: partial.id, kind: 'partial', deliveredItems: [f.first] },
    ],
    outstanding: [{ state: 'removed', removedChangeRequestId: req.id }],
  });
});
test('without a baseline the M2 rule is unchanged', async () => {
  const f = await fixture();
  expect((await f.preview()).uncovered.map((i) => i.id).sort()).toEqual(
    [f.first.deliverableId, f.second.deliverableId].sort(),
  );
  await fails(
    f.api.delivery.recordDelivery({ ...f.complete, expectedVersion: 1 }),
    'INVALID_STATE',
  );
  await f.api.delivery.recordDelivery({
    ...f.complete,
    expectedVersion: 1,
    items: [f.first, f.second],
  });
});

test('completion warns about a previously delivered item outside the baseline and records both acknowledged warnings', async () => {
  const f = await fixture();
  await f.confirm();
  const sample = await f.item('基线外样件');
  await f.api.delivery.recordDelivery({
    ...f.complete,
    kind: 'partial',
    items: [sample, f.first, f.second],
    expectedVersion: await f.version(),
  });
  await f.api.deliverable.recordAcceptance({
    revisionId: sample.revisionId,
    conclusion: 'fail',
    findings: '复测不合格',
    conditionResults: [],
  });
  await f.api.deliverable.submitRevision({
    deliverableId: sample.deliverableId,
    label: '新版',
    kind: 'physical',
  });
  const warnings = [
    '「基线外样件」有比所交付修订更新的修订',
    '「基线外样件」所交付修订的最新结论不是验收通过',
  ];
  expect(await f.preview()).toMatchObject({ uncovered: [], warnings });
  const complete = {
    ...f.complete,
    items: [],
    expectedVersion: await f.version(),
  };
  await fails(f.api.delivery.recordDelivery(complete), 'VALIDATION');
  await f.api.delivery.recordDelivery({
    ...complete,
    acknowledgedWarnings: warnings,
  });
  const history = await f.api.delivery.listForProject({ projectId: f.scopeId });
  expect(history.deliveries[0]).toMatchObject({ kind: 'complete', warnings });
});
