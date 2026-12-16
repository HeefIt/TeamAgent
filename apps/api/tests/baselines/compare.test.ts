import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { runCommand } from '../../src/core/command.js';
import { auditEvents } from '../../src/core/schema.js';
import {
  currentBaseline,
  writeBaselineVersion,
} from '../../src/modules/baselines/service.js';
import { scopes } from '../../src/modules/scopes/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { fails, fixture } from '../changes/fixture.js';
import { makeProject, makeWorkItem } from '../helpers/factory.js';

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function apply(f: Fixture) {
  const request = await f.api().changeRequest.submit(f.input);
  await f
    .api()
    .changeRequest.decide({ ...request, scopeId: f.scopeId, kind: 'approve' });
  return request;
}

test('AT-10 a milestone delayed twice shows the original date, each change with its approvers, and the actual result', async () => {
  const f = await fixture(),
    other = await fixture();
  await other
    .api()
    .scope.addMember({ scopeId: other.scopeId, userId: f.root.userId });
  f.payload.targets.push(other.target);
  f.draft.goal = '完成样件验证';
  const first = await f.api().changeRequest.submit(f.input);
  const side = { scopeId: f.scopeId, kind: 'approve' as const };
  await f.api().changeRequest.decide({ ...first, ...side });
  const revised = await f.api().changeRequest.revise({
    ...f.input,
    id: first.id,
    expectedRevisionNo: 1,
    reason: '追加耐久验证',
  });
  const delegate = await f.user();
  await f.api().delegation.create({
    scopeId: f.scopeId,
    delegateId: delegate.userId,
    validFrom: '2020-01-01',
    validTo: '2099-12-31',
  });
  await f.api(delegate).changeRequest.decide({ ...first, ...revised, ...side });
  await other.api().changeRequest.decide({
    ...first,
    ...revised,
    ...side,
    scopeId: other.scopeId,
  });
  f.payload.targets.pop();
  f.milestone.targetDate = '2027-06-01';
  f.input.title = '第二次延期';
  f.input.reason = '补充试验';
  const second = await apply(f);
  await f.db
    .update(workItems)
    .set({ status: 'in_progress' })
    .where(eq(workItems.id, f.m.id));
  const result = await f.api(f.member).baseline.compare({ scopeId: f.scopeId });
  expect(result?.scopeText.goal).toEqual({
    first: '',
    current: '完成样件验证',
  });
  expect(result?.milestones).toMatchObject([
    {
      first: { targetDate: '2027-04-01' },
      current: { targetDate: '2027-06-01' },
      dates: [
        { versionNo: 1, targetDate: '2027-04-01' },
        { versionNo: 2, targetDate: '2027-05-01' },
        { versionNo: 3, targetDate: '2027-06-01' },
      ],
      actual: { status: 'in_progress' },
    },
  ]);
  expect(result?.versions).toMatchObject([
    { kind: 'initial', changeRequest: null, approvals: [] },
    {
      kind: 'change',
      reason: '追加耐久验证',
      changeRequest: { id: first.id, title: '调整交期', canOpen: true },
      approvals: [
        {
          actorName: '虚构成员',
          actingAs: 'delegate',
          isSelfApproval: false,
          decidedAt: expect.any(String),
        },
      ],
    },
    {
      kind: 'change',
      reason: '补充试验',
      changeRequest: { id: second.id, title: '第二次延期', canOpen: true },
      approvals: [
        {
          actorName: '虚构成员',
          actingAs: 'root_owner',
          isSelfApproval: true,
          decidedAt: expect.any(String),
        },
      ],
    },
  ]);
  expect(JSON.stringify(result)).not.toContain(other.scopeId);
  expect(JSON.stringify(result)).not.toContain(other.m.title);
  expect(JSON.stringify(result)).not.toContain('虚构客户甲');
  expect(JSON.stringify(result)).not.toContain('样件试验');
  const history = await f.api(f.member).scope.history({ id: f.scopeId });
  expect(
    history.items.filter((row) => row.objectType === 'baseline_version'),
  ).toMatchObject([
    { reason: '补充试验' },
    { reason: '追加耐久验证' },
    { reason: null },
  ]);
  expect(JSON.stringify(history)).not.toContain('样件试验');
});

test('scope history shows the reason supplied for a text correction', async () => {
  const f = await fixture();
  f.milestone.targetDate = '2027-04-01';
  f.draft.goal = '完成样件耐久验证';
  const correction = await f.api().baseline.correctText({
    scopeId: f.scopeId,
    expectedBaselineVersionId: f.base.id,
    draft: f.draft,
    reason: '统一验证目标用词',
  });
  const history = await f.api(f.member).scope.history({ id: f.scopeId });
  expect(
    history.items.find(
      (row) =>
        row.objectType === 'baseline_version' && row.objectId === correction.id,
    ),
  ).toMatchObject({ reason: '统一验证目标用词' });
});

test('a reader who cannot open the linked request gets no business reason in the comparison or scope history', async () => {
  const visible = await fixture(),
    other = await fixture();
  const request = await apply(other);
  // 单独构造跨范围历史引用，分别控制读取范围和读取申请的权限。
  const versionReason = `变更申请 ${request.id}`;
  const version = await runCommand(
    visible.db,
    { name: 'test.baselineReference', actor: visible.root, input: {} },
    async (c) => {
      const base = await currentBaseline(c.tx, visible.scopeId);
      if (!base) throw new Error('缺少测试基线');
      return writeBaselineVersion(c, 'root_owner', {
        scopeId: visible.scopeId,
        content: base.content,
        kind: 'change',
        changeRequestId: request.id,
        reason: versionReason,
      });
    },
  );
  const reader = visible.api(visible.member);
  await fails(reader.changeRequest.get({ id: request.id }), 'INACCESSIBLE');
  const comparison = await reader.baseline.compare({
    scopeId: visible.scopeId,
  });
  expect(
    comparison?.versions.find((row) => row.id === version.id),
  ).toMatchObject({
    reason: versionReason,
    changeRequest: { id: request.id, canOpen: false },
  });
  expect(JSON.stringify(comparison)).not.toContain(other.input.reason);
  const read = () => reader.scope.history({ id: visible.scopeId });
  const hidden = await read();
  expect(hidden.items.find((row) => row.objectId === version.id)).toMatchObject(
    { after: { kind: 'change' }, reason: null },
  );
  expect(JSON.stringify(hidden)).not.toContain(other.input.reason);
  expect(JSON.stringify(hidden)).not.toContain(request.id);
  await other
    .api()
    .scope.addMember({ scopeId: other.scopeId, userId: visible.member.userId });
  expect(
    (await read()).items.find((row) => row.objectId === version.id),
  ).toMatchObject({ reason: other.input.reason });
});

test('the actual column comes from current status and the closing date', async () => {
  const f = await fixture();
  const actual = () => f.api().baseline.compare({ scopeId: f.scopeId });
  const revision = await f.api().deliverable.submitRevision({
    deliverableId: f.d.id,
    kind: 'physical',
    label: '试验样件',
  });
  const current = await f.api().baseline.current({ scopeId: f.scopeId });
  const version =
    current?.content.milestones[0]?.deliverables[0]?.conditions[0]?.versionId;
  if (!version) throw new Error('缺少条件版本');
  await f.api().deliverable.recordAcceptance({
    revisionId: revision.id,
    conclusion: 'pass',
    conditionResults: [{ conditionVersionId: version, result: 'met' }],
  });
  const target = { milestoneId: f.m.id };
  const r = await f.api().milestone.requestClose(target);
  await f.api().milestone.decideClose({
    requestId: r.id,
    snapshotHash: r.snapshotHash,
    decision: 'confirm',
    conditionResults: [],
  });
  const closure = (await f.api().milestone.closeStatus(target)).history[0];
  if (!closure) throw new Error('缺少关闭记录');
  const closed = await actual();
  expect(closed?.milestones[0]?.actual).toMatchObject({
    closureState: 'closed',
    closedAt: closure.closedAt.toISOString(),
  });
  expect(closed?.deliverables[0]?.actual).toMatchObject({
    deliveryState: 'passed',
    canOpen: true,
  });
  const issue = await f.api().risk.create({
    title: '复查样件',
    kind: 'issue',
    handlerId: f.root.userId,
    links: [{ milestoneClosureId: closure.id }],
  });
  await f
    .api()
    .milestone.reopen({ ...target, reason: '复查', riskItemId: issue.id });
  expect((await actual())?.milestones[0]?.actual).toMatchObject({
    closureState: 'open',
    closedAt: null,
  });
});

test('items added or removed by later versions show an empty first or current column', async () => {
  const f = await fixture();
  const fields = { scopeId: f.scopeId, ownerId: f.root.userId };
  const m = await makeWorkItem(f.db, {
    ...fields,
    type: 'milestone',
    acceptanceOwnerId: f.root.userId,
    plannedDue: '2027-07-01',
  });
  const d = await makeWorkItem(f.db, { ...fields, type: 'deliverable' });
  f.draft.milestones = [
    {
      workItemId: m.id,
      title: m.title,
      targetDate: '2027-07-01',
      deliverables: [],
      requiredConditions: [],
      isExternalCommitment: false,
    },
  ];
  f.draft.deliverables = [
    {
      workItemId: d.id,
      title: d.title,
      conditions: [],
      isExternalCommitment: false,
    },
  ];
  await apply(f);
  const result = await f.api().baseline.compare({ scopeId: f.scopeId });
  expect(result?.milestones).toMatchObject([
    {
      workItemId: f.m.id,
      first: { title: f.m.title },
      current: null,
      dates: [{ targetDate: '2027-04-01' }, { targetDate: null }],
    },
    {
      workItemId: m.id,
      first: null,
      current: { title: m.title },
      dates: [{ targetDate: null }, { targetDate: '2027-07-01' }],
    },
  ]);
  expect(result?.deliverables).toMatchObject([
    { workItemId: f.d.id, first: { title: f.d.title }, current: null },
    { workItemId: d.id, first: null, current: { title: d.title } },
  ]);
});

test('items now in a scope the reader cannot see expose only title, owner and status', async () => {
  const f = await fixture();
  f.draft.milestones = [];
  await apply(f);
  const hidden = await makeProject(f.db, { rootOwnerId: f.root.userId });
  await f.db
    .update(workItems)
    .set({ scopeId: hidden.id, status: 'in_progress' })
    .where(eq(workItems.scopeId, f.scopeId));
  const result = await f.api(f.member).baseline.compare({ scopeId: f.scopeId });
  const ref = { status: 'in_progress', ownerName: '虚构成员', canOpen: false };
  expect(result?.milestones[0]?.actual).toEqual({
    ...ref,
    id: f.m.id,
    title: f.m.title,
    closureState: null,
    closedAt: null,
  });
  expect(result?.deliverables[0]?.actual).toEqual({
    ...ref,
    id: f.d.id,
    title: f.d.title,
    deliveryState: null,
  });
  expect(JSON.stringify(result)).not.toContain(hidden.id);
});

test('scope history lists owner changes, baseline versions and delegations with reasons and hides business data from ordinary readers', async () => {
  const f = await fixture(),
    newOwner = await f.user();
  const other = await fixture();
  await f.db
    .update(scopes)
    .set({ customerText: '虚构商务资料' })
    .where(eq(scopes.id, f.scopeId));
  const delegation = await f.api().delegation.create({
    scopeId: f.scopeId,
    delegateId: newOwner.userId,
    validFrom: '2020-01-01',
    validTo: '2099-12-31',
  });
  await f.api().scope.changeRootOwner({
    id: f.scopeId,
    expectedVersion: 2,
    newOwnerId: newOwner.userId,
    reason: '交接验证工作',
  });
  const read = (actor = f.member) =>
    f.api(actor).scope.history({ id: f.scopeId });
  const { items } = await read();
  expect(items.map((row) => row.objectId)).not.toContain(other.base.id);
  expect(items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        objectType: 'baseline_version',
        objectId: f.base.id,
      }),
      expect.objectContaining({
        objectType: 'delegation',
        objectId: delegation.id,
        action: 'delegation.end',
        reason: '根负责人已更换',
      }),
      expect.objectContaining({
        action: 'scope.changeRootOwner',
        actorName: '虚构成员',
        actingAs: 'root_owner',
        reason: '交接验证工作',
        before: expect.objectContaining({ rootOwnerId: f.root.userId }),
        after: expect.objectContaining({ rootOwnerId: newOwner.userId }),
      }),
    ]),
  );
  expect(JSON.stringify(items)).not.toContain('customerText');
  expect(
    (await read(newOwner)).items.find(
      (row) => row.action === 'scope.changeRootOwner',
    ),
  ).toMatchObject({
    before: { customerText: '虚构商务资料' },
    after: { customerText: '虚构商务资料' },
  });
  await f.db.insert(auditEvents).values(
    Array.from({ length: 50 }, () => ({
      actorType: 'system' as const,
      action: 'scope.update',
      objectType: 'scope',
      objectId: f.scopeId,
    })),
  );
  const first = await read();
  if (!first.nextCursor) throw new Error('缺少下一页');
  const next = await f
    .api(f.member)
    .scope.history({ id: f.scopeId, cursor: first.nextCursor });
  expect(next.items.map((row) => row.id)).toEqual(items.map((row) => row.id));
  expect(next.nextCursor).toBeNull();
});

test('readers of the scope may compare; others get INACCESSIBLE', async () => {
  const f = await fixture(),
    stranger = await f.user();
  const scope = await makeProject(f.db, { rootOwnerId: f.root.userId });
  expect(await f.api().baseline.compare({ scopeId: scope.id })).toBeNull();
  expect(
    await f
      .api(f.member)
      .baseline.compare({ scopeId: f.scopeId.toUpperCase() }),
  ).not.toBeNull();
  for (const id of [f.scopeId, randomUUID()]) {
    await fails(
      f.api(stranger).baseline.compare({ scopeId: id }),
      'INACCESSIBLE',
    );
    await fails(f.api(stranger).scope.history({ id }), 'INACCESSIBLE');
  }
});
