import type { AnyTRPCProcedure } from '@trpc/server';
import { inArray } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { auditEvents } from '../../src/core/schema.js';
import { sendReminders } from '../../src/modules/jobs/reminders.js';
import { appRouter } from '../../src/router.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import { makeProject, makeRelease, makeUser } from '../helpers/factory.js';

type Caller = ReturnType<typeof callerFor>;
type ChangeInput = Parameters<Caller['changeRequest']['submit']>[0];
type Target = ChangeInput['payload']['targets'][number];
type Request = Awaited<ReturnType<Caller['changeRequest']['submit']>>;
type UserOptions = Parameters<typeof makeUser>[1];

const originalDate = '2027-04-01';
const firstDelay = '2027-05-01';
const secondDelay = '2027-06-01';

async function member(displayName: string, options: UserOptions = {}) {
  const db = testDb();
  const user = await makeUser(db, {
    displayName,
    mustChangePassword: false,
    ...options,
  });
  return { id: user.userId, api: callerFor(db, user) };
}

function admin() {
  return member('虚构管理员', { roles: ['admin'], totpSecret: 'synthetic' });
}

async function confirm(api: Caller, scopeId: string) {
  const { version } = await api.scope.get({ id: scopeId });
  return api.baseline.confirm({
    scopeId,
    expectedVersion: version,
    externalItemIds: [],
    externalCommitments: [],
    resources: [],
  });
}

async function draftFor(api: Caller, scopeId: string) {
  const baseline = await api.baseline.current({ scopeId });
  expect.assert(baseline, '缺少已确认的基线');
  return baseline.content;
}

async function delay(
  api: Caller,
  scopeId: string,
  workItemId: string,
  targetDate: string,
) {
  const draft = await draftFor(api, scopeId);
  const milestone = draft.milestones.find(
    (item) => item.workItemId === workItemId,
  );
  expect.assert(milestone, '基线中缺少待延期的里程碑');
  milestone.targetDate = targetDate;
  return { scopeId, draft };
}

function change(
  title: string,
  targets: Target[],
  marksExternal = false,
): ChangeInput {
  return {
    title,
    reason: '虚构样机需要补测',
    impact: '调整试制计划',
    marksExternal,
    payload: { targets, moves: [], outstandingRemovals: [] },
  };
}

function approve(api: Caller, request: Request, scopeId: string) {
  return api.changeRequest.decide({ ...request, scopeId, kind: 'approve' });
}

function externalConfirmation(api: Caller, request: Request) {
  return api.changeRequest.recordExternalConfirmation({
    ...request,
    form: 'email',
    confirmer: '虚构客户代表',
    confirmedOn: '2026-11-27',
    content: '虚构邮件确认新交期',
  });
}

function submit(api: Caller, deliverableId: string, label: string) {
  return api.deliverable.submitRevision({
    deliverableId,
    label,
    kind: 'physical',
  });
}

function pass(api: Caller, revisionId: string) {
  return api.deliverable.recordAcceptance({
    revisionId,
    conclusion: 'pass',
    conditionResults: [],
  });
}

async function requestClose(api: Caller, milestoneId: string) {
  const { id, snapshotHash } = await api.milestone.requestClose({
    milestoneId,
  });
  return {
    requestId: id,
    snapshotHash,
    decision: 'confirm' as const,
    conditionResults: [],
  };
}

function milestone(
  api: Caller,
  scopeId: string,
  ownerId: string,
  acceptanceOwnerId = ownerId,
) {
  return api.workItem.create({
    scopeId,
    ownerId,
    acceptanceOwnerId,
    type: 'milestone',
    title: '样机验证里程碑',
    plannedDue: originalDate,
  });
}

async function notices(api: Caller, objectId: string) {
  return (await api.notification.list()).items.filter(
    (notice) => notice.objectId === objectId,
  );
}

async function reminders(api: Caller, objectId: string) {
  return (await notices(api, objectId)).filter(
    (notice) => notice.kind === 'reminder',
  );
}

async function todos(api: Caller, objectId: string) {
  return (await api.center.my()).todos
    .filter((todo) => todo.objectId === objectId)
    .map((todo) => todo.kind);
}

test('AT-10 original plan versus actual', async () => {
  const root = await member('虚构项目负责人');
  const delegate = await member('虚构项目代理');
  const project = await makeProject(testDb(), { rootOwnerId: root.id });
  const m = await milestone(root.api, project.id, root.id);
  await confirm(root.api, project.id);
  await root.api.delegation.create({
    scopeId: project.id,
    delegateId: delegate.id,
    validFrom: '2020-01-01',
    validTo: '2099-12-31',
  });
  const first = await root.api.changeRequest.submit(
    change('第一次延期', [await delay(root.api, project.id, m.id, firstDelay)]),
  );
  await approve(delegate.api, first, project.id);
  const second = await root.api.changeRequest.submit(
    change('第二次延期', [
      await delay(root.api, project.id, m.id, secondDelay),
    ]),
  );
  await approve(root.api, second, project.id);
  await root.api.milestone.decideClose(await requestClose(root.api, m.id));
  const {
    history: [closed],
  } = await root.api.milestone.closeStatus({ milestoneId: m.id });
  expect.assert(closed, '缺少里程碑关闭记录');

  const comparison = await root.api.baseline.compare({ scopeId: project.id });
  // AT-10 保留并展示原定交期、两次正式延期和最终实际关闭结果。
  expect(comparison?.milestones).toMatchObject([
    {
      first: { targetDate: originalDate },
      current: { targetDate: secondDelay },
      dates: [
        { versionNo: 1, targetDate: originalDate },
        { versionNo: 2, targetDate: firstDelay },
        { versionNo: 3, targetDate: secondDelay },
      ],
      actual: {
        closureState: 'closed',
        closedAt: closed.closedAt.toISOString(),
      },
    },
  ]);
  // AT-10 每次变更及其实际批准人可查询。
  expect(comparison?.versions).toMatchObject([
    { kind: 'initial', approvals: [] },
    {
      kind: 'change',
      changeRequest: { id: first.id },
      approvals: [{ actorName: '虚构项目代理', actingAs: 'delegate' }],
    },
    {
      kind: 'change',
      changeRequest: { id: second.id },
      approvals: [{ actorName: '虚构项目负责人', actingAs: 'root_owner' }],
    },
  ]);
});

test('AT-13 project references and multi-baseline change', async () => {
  const [v, a, b, manager, business] = await Promise.all([
    member('V 负责人'),
    member('A 负责人'),
    member('B 负责人'),
    member('虚构团队管理者', { roles: ['team_manager'] }),
    member('虚构商务', { roles: ['business'] }),
  ]);
  const db = testDb();
  const version = await makeRelease(db, { name: 'V', rootOwnerId: v.id });
  const projectA = await makeProject(db, { name: 'A', rootOwnerId: a.id });
  const projectB = await makeProject(db, { name: 'B', rootOwnerId: b.id });
  const mv = await milestone(v.api, version.id, v.id);
  const ma = await milestone(a.api, projectA.id, a.id);
  const w = await v.api.workItem.create({
    scopeId: version.id,
    parentId: mv.id,
    type: 'task',
    ownerId: v.id,
    title: 'W',
    estimateHours: 8,
    plannedDue: originalDate,
  });
  await v.api.workItem.setStatus({
    id: w.id,
    expectedVersion: w.version,
    status: 'in_progress',
  });
  for (const [root, project] of [
    [a, projectA],
    [b, projectB],
  ] as const) {
    await v.api.scope.addMember({ scopeId: version.id, userId: root.id });
    await root.api.scope.linkRelease({
      projectId: project.id,
      releaseId: version.id,
    });
    await root.api.scope.addItemRef({
      projectId: project.id,
      workItemId: w.id,
    });
  }
  await a.api.scope.addMember({ scopeId: projectA.id, userId: v.id });
  for (const scopeId of [version.id, projectA.id]) {
    await (scopeId === version.id ? v : a).api.scope.addMember({
      scopeId,
      userId: business.id,
    });
  }
  await a.api.dependency.create({
    upstreamId: w.id,
    downstreamId: ma.id,
    kind: 'completion',
  });
  const originalV = await confirm(v.api, version.id);
  const originalA = await confirm(a.api, projectA.id);

  // AT-13 第 1 项，V、A、B 引用同一 W，负责人、进度和执行状态一致。
  for (const [root, id, referenced] of [
    [v, version.id, false],
    [a, projectA.id, true],
    [b, projectB.id, true],
  ] as const) {
    const view = await root.api.scope.items({ id });
    expect(view.filter((item) => item.id === w.id)).toMatchObject([
      { ownerId: v.id, progress: 0, status: 'in_progress', referenced },
    ]);
  }
  // AT-13 第 1 项，引用不额外产生工作量。
  const [workload] = await manager.api.workload.forUsers({
    userIds: [v.id],
    until: '2027-05-01',
  });
  expect(
    workload?.commitments.filter(
      (item) => 'workItemId' in item && item.workItemId === w.id,
    ),
  ).toMatchObject([
    { workItemId: w.id, scopeId: version.id, estimateHours: 8 },
  ]);

  const both = (date: string) =>
    Promise.all([
      delay(v.api, version.id, mv.id, date),
      delay(v.api, projectA.id, ma.id, date),
    ]);
  const originalBaselinesRemain = async () => {
    expect(await v.api.baseline.current({ scopeId: version.id })).toMatchObject(
      { id: originalV.id, versionNo: 1 },
    );
    expect(
      await a.api.baseline.current({ scopeId: projectA.id }),
    ).toMatchObject({ id: originalA.id, versionNo: 1 });
  };
  const rejected = await v.api.changeRequest.submit(
    change('V、A 一同延期', await both(firstDelay)),
  );
  const detail = (request: Request) =>
    v.api.changeRequest.get({ id: request.id });
  // AT-13 第 2 项，A 的批准人能看到 M_A 的日期差异，由 V、A 分别批准。
  const approvalView = await a.api.changeRequest.get({ id: rejected.id });
  const targetA = approvalView.currentRevision.targets.find(
    (target) => target.scope.id === projectA.id,
  );
  expect(targetA?.diff?.changed).toContainEqual({
    workItemId: ma.id,
    fields: ['targetDate'],
  });
  expect(
    targetA?.base?.milestones.find((m) => m.workItemId === ma.id)?.targetDate,
  ).toBe(originalDate);
  expect(
    targetA?.draft?.milestones.find((m) => m.workItemId === ma.id)?.targetDate,
  ).toBe(firstDelay);
  expect(approvalView).toMatchObject({
    status: {
      targets: expect.arrayContaining([
        expect.objectContaining({ scopeId: version.id, decision: null }),
        expect.objectContaining({ scopeId: projectA.id, decision: null }),
      ]),
    },
  });
  await approve(v.api, rejected, version.id);
  // AT-13 第 2 项，A 未响应时申请待决、两套基线均未变，只催办 A 的根负责人。
  expect((await detail(rejected)).state).toBe('pending');
  await originalBaselinesRemain();
  await sendReminders(db, new Date('2030-01-07T10:00:00+08:00'));
  const aReminders = await reminders(a.api, rejected.id);
  expect(aReminders).toHaveLength(1);
  for (const actor of [v, b, business])
    expect(await reminders(actor.api, rejected.id)).toEqual([]);
  await a.api.changeRequest.decide({
    ...rejected,
    scopeId: projectA.id,
    kind: 'reject',
    comment: '客户暂不同意延期',
  });
  // AT-13 第 2 项，A 拒绝后申请结束并停止催办。
  expect((await detail(rejected)).state).toBe('rejected');
  await sendReminders(db, new Date('2030-01-08T10:00:00+08:00'));
  expect(await reminders(a.api, rejected.id)).toEqual(aReminders);
  expect(await todos(a.api, rejected.id)).toEqual([]);

  const vOnly = await v.api.changeRequest.submit(
    change('先提交 V 的延期', [
      await delay(v.api, version.id, mv.id, firstDelay),
    ]),
  );
  await approve(v.api, vOnly, version.id);
  // AT-13 第 3 项，只申报 V 时仍须由 A 确认，引用 W 的 B 仅获提示。
  expect(await detail(vOnly)).toMatchObject({
    state: 'pending',
    status: {
      downstream: [
        expect.objectContaining({ scopeId: projectA.id, decision: null }),
      ],
    },
    affected: expect.arrayContaining([
      expect.objectContaining({
        requiresConfirmation: true,
        items: expect.arrayContaining([
          expect.objectContaining({ id: ma.id, via: 'dependency' }),
        ]),
      }),
      expect.objectContaining({
        requiresConfirmation: false,
        items: expect.arrayContaining([
          expect.objectContaining({ id: w.id, via: 'reference' }),
        ]),
      }),
    ]),
  });
  await a.api.changeRequest.decide({
    ...vOnly,
    scopeId: projectA.id,
    kind: 'require_inclusion',
    comment: 'M_A 也要调整客户交期',
  });
  expect((await detail(vOnly)).state).toBe('pending');
  await originalBaselinesRemain();
  const agreedInput = change(
    '协商后 V、A 一同延期',
    await both(firstDelay),
    true,
  );
  const agreed = {
    id: vOnly.id,
    ...(await v.api.changeRequest.revise({
      ...agreedInput,
      id: vOnly.id,
      expectedRevisionNo: 1,
    })),
  };
  await approve(v.api, agreed, version.id);
  const revised = {
    id: agreed.id,
    ...(await v.api.changeRequest.revise({
      ...agreedInput,
      payload: { ...agreedInput.payload, targets: await both(secondDelay) },
      id: agreed.id,
      expectedRevisionNo: 2,
    })),
  };
  // AT-13 第 4 项，改变推迟天数使先前取得的批准失效。
  expect((await detail(revised)).decisions).toEqual([]);
  await approve(a.api, revised, projectA.id);
  expect((await detail(revised)).state).toBe('pending');
  await approve(v.api, revised, version.id);
  // AT-13 第 3 项，批准齐备仍需商务登记客户对新交期的确认。
  expect(await detail(revised)).toMatchObject({
    state: 'pending',
    status: { external: { required: true, confirmed: false } },
  });
  await originalBaselinesRemain();
  await externalConfirmation(business.api, revised);
  // AT-13 第 4 项，生效后可查原基线、各方决定和对外确认依据。
  expect(
    await business.api.changeRequest.get({ id: revised.id }),
  ).toMatchObject({
    state: 'effective',
    decisions: expect.arrayContaining([
      expect.objectContaining({
        scopeId: version.id,
        actorId: v.id,
        kind: 'approve',
      }),
      expect.objectContaining({
        scopeId: projectA.id,
        actorId: a.id,
        kind: 'approve',
      }),
    ]),
    externalConfirmations: [
      { recordedBy: business.id, content: '虚构邮件确认新交期' },
    ],
  });
  for (const [actor, id] of [
    [v, version.id],
    [a, projectA.id],
  ] as const) {
    expect(
      (await actor.api.baseline.compare({ scopeId: id }))?.milestones,
    ).toMatchObject([
      {
        first: { targetDate: originalDate },
        current: { targetDate: secondDelay },
      },
    ]);
  }
});

test('AT-20 self approval, owner change and the super administrator', async () => {
  const [root, other, successor, manager, administrator, lead] =
    await Promise.all([
      member('虚构原根负责人'),
      member('虚构另一方负责人'),
      member('虚构新根负责人'),
      member('虚构团队管理者', { roles: ['team_manager'] }),
      admin(),
      member('虚构直属负责人'),
    ]);
  const group = await administrator.api.org.upsertGroup({
    name: '虚构试制组',
    leaderId: lead.id,
  });
  const delegate = await member('虚构验收负责人兼代理', { groupId: group.id });
  const db = testDb();
  const project = await makeProject(db, { rootOwnerId: root.id });
  const otherProject = await makeProject(db, { rootOwnerId: other.id });
  const downstream = await makeProject(db, { rootOwnerId: other.id });
  const m = await milestone(root.api, project.id, lead.id, delegate.id);
  const m2 = await milestone(other.api, otherProject.id, other.id);
  const d = await root.api.workItem.create({
    scopeId: project.id,
    parentId: m.id,
    ownerId: root.id,
    type: 'deliverable',
    title: '虚构样件',
  });
  const downstreamItem = await other.api.workItem.create({
    scopeId: downstream.id,
    ownerId: other.id,
    type: 'task',
    title: '虚构下游试装',
  });
  await other.api.scope.addMember({
    scopeId: otherProject.id,
    userId: root.id,
  });
  await root.api.scope.addMember({ scopeId: project.id, userId: other.id });
  await root.api.scope.addMember({ scopeId: project.id, userId: lead.id });
  await root.api.scope.addMember({ scopeId: project.id, userId: delegate.id });
  await other.api.dependency.create({
    upstreamId: d.id,
    downstreamId: downstreamItem.id,
    kind: 'acceptance',
  });
  await confirm(root.api, project.id);
  await confirm(other.api, otherProject.id);
  const grant = (api: Caller) =>
    api.delegation.create({
      scopeId: project.id,
      delegateId: delegate.id,
      validFrom: '2020-01-01',
      validTo: '2099-12-31',
    });
  const originalGrant = await grant(root.api);
  const applied = await root.api.changeRequest.submit(
    change('两方变更且影响下游', [
      await delay(root.api, project.id, m.id, firstDelay),
      await delay(root.api, otherProject.id, m2.id, firstDelay),
    ]),
  );
  const view = (request: Request) =>
    administrator.api.changeRequest.get({ id: request.id });
  await approve(root.api, applied, project.id);
  // AT-20 第 1 项，申请人自批须留痕，另外一方批准和下游确认仍待办理。
  expect(await view(applied)).toMatchObject({
    state: 'pending',
    decisions: [{ actorId: root.id, isSelfApproval: true }],
    status: {
      downstream: [
        expect.objectContaining({ scopeId: downstream.id, decision: null }),
      ],
    },
  });
  const pending = await root.api.changeRequest.submit(
    change('待移交的批准', [
      await delay(root.api, project.id, m.id, secondDelay),
    ]),
  );
  expect(await todos(delegate.api, pending.id)).toEqual(['change_approval']);
  const { version } = await root.api.scope.get({ id: project.id });
  const transfer = {
    id: project.id,
    expectedVersion: version,
    newOwnerId: successor.id,
  };
  // AT-20 第 2 项，团队管理者须填更换原因，未处理的批准随之转移并通知新负责人。
  await expect(
    manager.api.scope.changeRootOwner({ ...transfer, reason: '' }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await manager.api.scope.changeRootOwner({
    ...transfer,
    reason: '虚构项目交接',
  });
  expect(await todos(successor.api, pending.id)).toEqual(['change_approval']);
  expect(await todos(root.api, pending.id)).toEqual([]);
  expect(await todos(delegate.api, pending.id)).toEqual([]);
  expect(await notices(successor.api, project.id)).toContainEqual(
    expect.objectContaining({ kind: 'root_owner_changed' }),
  );
  expect(
    await successor.api.delegation.list({ scopeId: project.id }),
  ).toMatchObject([{ id: originalGrant.id, status: 'ended' }]);
  await expect(
    approve(delegate.api, pending, project.id),
  ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
  expect((await view(applied)).decisions).toMatchObject([
    { actorId: root.id, isSelfApproval: true },
  ]);
  expect(
    (await manager.api.scope.history({ id: project.id })).items,
  ).toContainEqual(
    expect.objectContaining({
      action: 'scope.changeRootOwner',
      actorId: manager.id,
      reason: '虚构项目交接',
    }),
  );

  await approve(administrator.api, applied, otherProject.id);
  expect((await view(applied)).state).toBe('pending');
  await other.api.changeRequest.decide({
    ...applied,
    scopeId: downstream.id,
    kind: 'no_impact',
  });
  const revision = await submit(successor.api, d.id, '虚构样机初版');
  const accepted = await pass(administrator.api, revision.id);
  const closing = await requestClose(lead.api, m.id);
  await administrator.api.milestone.decideClose({
    ...closing,
    asRoles: ['acceptance_owner', 'root_owner'],
  });
  // AT-20 第 3 项，管理员直接批准、验收和确认关闭，操作人是本人且原职责人保持不变。
  expect(await view(applied)).toMatchObject({
    state: 'effective',
    decisions: expect.arrayContaining([
      expect.objectContaining({
        scopeId: otherProject.id,
        actorId: administrator.id,
        actingAs: 'admin',
      }),
    ]),
  });
  const acceptance = () =>
    administrator.api.deliverable.get({ deliverableId: d.id });
  const beforeCorrection = (await acceptance()).revisions[0]?.records[0];
  expect(beforeCorrection).toMatchObject({
    id: accepted.id,
    actorId: administrator.id,
    actingAs: 'admin',
  });
  expect(
    await administrator.api.milestone.closeStatus({ milestoneId: m.id }),
  ).toMatchObject({
    closureState: 'closed',
    decisions: [
      {
        actorId: administrator.id,
        actingAs: 'admin',
        role: 'acceptance_owner',
      },
      { actorId: administrator.id, actingAs: 'admin', role: 'root_owner' },
    ],
  });
  expect(
    await administrator.api.scope.get({ id: otherProject.id }),
  ).toMatchObject({ rootOwnerId: other.id });
  expect(await administrator.api.scope.get({ id: project.id })).toMatchObject({
    rootOwnerId: successor.id,
  });
  expect(await administrator.api.workItem.get({ id: m.id })).toMatchObject({
    acceptanceOwnerId: delegate.id,
  });

  // AT-20 第 4 项，遍历所有注册的写过程，检测删除或改写历史的入口。
  // tRPC 声明为嵌套的路由类型，运行时 procedures 存的是按路径展开的过程。
  const procedures = appRouter._def.procedures as unknown as Record<
    string,
    AnyTRPCProcedure
  >;
  const mutations = Object.entries(procedures)
    .filter(([, procedure]) => procedure._def.type === 'mutation')
    .map(([path]) => path);
  expect(mutations).toContain('deliverable.recordAcceptance');
  const destructive =
    /^(delete|remove|purge|rewrite|overwrite|erase|update|edit|replace)$/;
  const historical =
    /^(audits?|histor(y|ies)|acceptance|records?|versions?|decisions?|revisions?|publications?|closures?|confirmations?)$/;
  const historyWrites = mutations.filter((path) => {
    // record.update 编辑的是工作记录正文，操作历史单独追加。
    if (path === 'record.update') return false;
    // 按词匹配对象。scope.removeMember 和 scope.removeItemRef 仅移除成员或引用。
    const words = path
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .split(/[\W_]+/);
    return (
      words.some((word) => destructive.test(word)) &&
      words.some((word) => historical.test(word))
    );
  });
  expect(historyWrites).toEqual([]);
  const correction = await administrator.api.deliverable.recordAcceptance({
    revisionId: revision.id,
    correctsRecordId: accepted.id,
    conclusion: 'fail',
    conditionResults: [],
    findings: '更正：复核发现样件尺寸偏差',
  });
  // AT-20 第 4 项，更正追加记录，原验收内容原样保留。
  expect(correction.id).not.toBe(accepted.id);
  expect((await acceptance()).revisions[0]?.records).toEqual(
    expect.arrayContaining([
      beforeCorrection,
      expect.objectContaining({
        id: correction.id,
        correctsRecordId: accepted.id,
        actorId: administrator.id,
        actingAs: 'admin',
        conclusion: 'fail',
      }),
    ]),
  );

  // AT-20 第 5 项，管理员批准客户交期变更时仍须先登记对外确认。
  const customer = await other.api.changeRequest.submit(
    change(
      '调整客户交期',
      [await delay(other.api, otherProject.id, m2.id, secondDelay)],
      true,
    ),
  );
  await approve(administrator.api, customer, otherProject.id);
  expect(await view(customer)).toMatchObject({
    state: 'pending',
    status: { external: { required: true, confirmed: false } },
  });
  expect(
    await other.api.baseline.current({ scopeId: otherProject.id }),
  ).toMatchObject({ versionNo: 2 });
  await externalConfirmation(administrator.api, customer);
  expect(await view(customer)).toMatchObject({
    state: 'effective',
    externalConfirmations: [
      { recordedBy: administrator.id, actingAs: 'admin' },
    ],
  });

  const newGrant = await grant(successor.api);
  const needsApproval = await successor.api.changeRequest.submit(
    change('离职后仍待办理', [
      {
        scopeId: project.id,
        draft: {
          ...(await draftFor(successor.api, project.id)),
          goal: '补充试制目标',
        },
      },
    ]),
  );
  expect(await todos(delegate.api, needsApproval.id)).toEqual([
    'change_approval',
  ]);
  // AT-20 第 6 项，组长能办离职，但即便负责该里程碑也不能指定验收负责人。
  await lead.api.org.markDeparted({
    userId: delegate.id,
    expectedVersion: 1,
    transfers: { workItemsTo: successor.id, risksTo: successor.id },
    reason: '虚构离职',
  });
  const itemAfterDeparture = await successor.api.workItem.get({ id: m.id });
  await expect(
    lead.api.workItem.update({
      id: m.id,
      expectedVersion: itemAfterDeparture.version,
      acceptanceOwnerId: lead.id,
      reason: '虚构离职交接',
    }),
  ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
  expect(await successor.api.workItem.get({ id: m.id })).toMatchObject({
    acceptanceOwnerId: delegate.id,
  });
  expect(await notices(successor.api, m.id)).toContainEqual(
    expect.objectContaining({ kind: 'departed_acceptance_owner' }),
  );
  expect(
    await successor.api.delegation.list({ scopeId: project.id }),
  ).toContainEqual(
    expect.objectContaining({ id: newGrant.id, status: 'ended' }),
  );
  expect(await todos(successor.api, needsApproval.id)).toEqual([
    'change_approval',
  ]);
  await expect(
    approve(delegate.api, needsApproval, project.id),
  ).rejects.toMatchObject({ cause: { code: 'UNAUTHENTICATED' } });
});

test('AT-21 two pending changes on one baseline', async () => {
  const [root, applicant] = await Promise.all([
    member('V 负责人'),
    member('C2 申请人'),
  ]);
  const db = testDb();
  const version = await makeRelease(db, { name: 'V', rootOwnerId: root.id });
  await root.api.scope.addMember({ scopeId: version.id, userId: applicant.id });
  const m = await milestone(root.api, version.id, root.id);
  await confirm(root.api, version.id);
  const input = async (title: string, date: string, external = false) =>
    change(title, [await delay(root.api, version.id, m.id, date)], external);
  const c1 = await root.api.changeRequest.submit(await input('C1', firstDelay));
  const c2 = await applicant.api.changeRequest.submit(
    change(
      'C2',
      [await delay(applicant.api, version.id, m.id, secondDelay)],
      true,
    ),
  );
  const business = await member('虚构商务经办人', { roles: ['business'] });
  await root.api.scope.addMember({ scopeId: version.id, userId: business.id });
  const view = (request: Request) =>
    root.api.changeRequest.get({ id: request.id });
  await approve(root.api, c2, version.id);
  expect(await view(c2)).toMatchObject({
    state: 'pending',
    decisions: [{ actorId: root.id, kind: 'approve' }],
  });
  await sendReminders(db, new Date('2030-01-07T10:00:00+08:00'));
  const sent = await reminders(business.api, c2.id);
  expect(sent).toHaveLength(1);
  await approve(root.api, c1, version.id);
  // AT-21 C1 先生效；C2 标为基线已变化，结束并通知 C2 申请人。
  expect((await view(c1)).state).toBe('effective');
  expect(await view(c2)).toMatchObject({
    state: 'ended_baseline_changed',
    endedAt: expect.any(Date),
  });
  expect(await notices(applicant.api, c2.id)).toContainEqual(
    expect.objectContaining({ title: '基线已变化，变更申请已结束' }),
  );
  // AT-21 C2 已结束，原待办消失且超过催办间隔后也不再提醒。
  expect(await todos(business.api, c2.id)).toEqual([]);
  await sendReminders(db, new Date('2030-01-08T10:00:00+08:00'));
  expect(await reminders(business.api, c2.id)).toEqual(sent);
  const next = await applicant.api.changeRequest.submit(
    change('C2 重新提交', [
      await delay(applicant.api, version.id, m.id, secondDelay),
    ]),
  );
  // AT-21 重新提交按第 2 版办理，C2 的原批准不能带入。
  expect(await view(next)).toMatchObject({
    state: 'pending',
    decisions: [],
    currentRevision: {
      targets: [
        {
          baseVersionId: (
            await root.api.baseline.current({ scopeId: version.id })
          )?.id,
        },
      ],
    },
  });
  expect(await todos(root.api, next.id)).toEqual(['change_approval']);
  const concurrent = await root.api.changeRequest.submit(
    await input('并发调整', '2027-07-01'),
  );
  // AT-21 Review Focus，两个最后的批准同时提交，只能产生一版新基线。
  const decisions = await Promise.allSettled([
    approve(root.api, next, version.id),
    approve(root.api, concurrent, version.id),
  ]);
  expect(
    decisions.filter((result) => result.status === 'fulfilled'),
  ).toHaveLength(1);
  expect(
    decisions.find((result) => result.status === 'rejected'),
  ).toMatchObject({ reason: { cause: { code: 'INVALID_STATE' } } });
  expect(
    (await Promise.all([view(next), view(concurrent)]))
      .map((request) => request.state)
      .sort(),
  ).toEqual(['effective', 'ended_baseline_changed']);
  expect(
    await root.api.baseline.current({ scopeId: version.id }),
  ).toMatchObject({ versionNo: 3 });
});

test('AT-22 item 3 second half: removing D2 from the baseline', async () => {
  const [root, owner] = await Promise.all([
    member('A 负责人'),
    member('D2 负责人'),
  ]);
  const project = await makeProject(testDb(), {
    name: 'A',
    rootOwnerId: root.id,
  });
  const item = (title: string, ownerId: string) =>
    root.api.workItem.create({
      scopeId: project.id,
      type: 'deliverable',
      title,
      ownerId,
    });
  const d1 = await item('D1', root.id);
  const d2 = await item('D2', owner.id);
  await confirm(root.api, project.id);
  const r1 = await submit(root.api, d1.id, 'D1 样机');
  await pass(root.api, r1.id);
  const scope = () => root.api.scope.get({ id: project.id });
  const history = () =>
    root.api.delivery.listForProject({ projectId: project.id });
  const complete = {
    projectId: project.id,
    kind: 'complete' as const,
    items: [],
    customerConclusion: '虚构客户确认交付完成',
    acknowledgedWarnings: [],
  };
  const partial = await root.api.delivery.recordDelivery({
    ...complete,
    kind: 'partial',
    expectedVersion: (await scope()).version,
    items: [{ deliverableId: d1.id, revisionId: r1.id }],
    customerConclusion: '虚构客户先验收 D1',
    outstanding: [{ text: 'D2 待交付', ownerId: owner.id, plan: '排期补交' }],
  });
  const before = await history();
  const [outstanding] = before.outstanding;
  expect.assert(outstanding, '缺少 D2 未完成内容');
  // AT-22 第 3 项后半句，D2 尚在基线内且未交付，不能提前确认完成。
  await expect(
    root.api.delivery.recordDelivery({
      ...complete,
      expectedVersion: (await scope()).version,
    }),
  ).rejects.toMatchObject({ cause: { code: 'INVALID_STATE' } });
  const draft = await draftFor(root.api, project.id);
  draft.deliverables = draft.deliverables.filter(
    (item) => item.workItemId !== d2.id,
  );
  const input = change('调出 D2 并登记余项', [{ scopeId: project.id, draft }]);
  input.payload.outstandingRemovals = [outstanding.id];
  const request = await root.api.changeRequest.submit(input);
  await approve(root.api, request, project.id);
  // AT-22 第 3 项后半句，批准的正式变更将 D2 和未完成内容调出基线。
  expect((await root.api.changeRequest.get({ id: request.id })).state).toBe(
    'effective',
  );
  expect((await draftFor(root.api, project.id)).deliverables).toMatchObject([
    { workItemId: d1.id },
  ]);
  expect(await root.api.workItem.get({ id: d2.id })).toMatchObject({
    inBaseline: false,
    status: 'todo',
  });
  expect((await history()).outstanding).toMatchObject([
    {
      id: outstanding.id,
      state: 'removed',
      removedChangeRequestId: request.id,
    },
  ]);
  const final = await root.api.delivery.recordDelivery({
    ...complete,
    expectedVersion: (await scope()).version,
  });
  // AT-22 第 3 项，D2 未提交修订也可确认项目交付完成，原部分交付记录原样保留。
  expect(await scope()).toMatchObject({
    status: 'delivered',
    hasPartialDelivery: false,
  });
  expect((await history()).deliveries).toEqual([
    expect.objectContaining({ id: final.id, kind: 'complete' }),
    expect.objectContaining({ id: partial.id, kind: 'partial' }),
  ]);
  expect((await history()).deliveries[1]).toEqual(before.deliveries[0]);
});

test('AT-19 the P0 main flow with AI off', async () => {
  const [administrator, root, owner, reviewer] = await Promise.all([
    admin(),
    member('虚构根负责人', { roles: ['team_manager'] }),
    member('虚构里程碑负责人'),
    member('虚构验收负责人'),
  ]);
  const group = await administrator.api.org.upsertGroup({
    name: '虚构验收组',
    leaderId: root.id,
  });
  const handler = await member('虚构阻塞处理人', { groupId: group.id });
  const aiSettings = () => administrator.api.admin.aiSettings.get();
  expect(await aiSettings()).toContainEqual(
    expect.objectContaining({ key: 'ai_enabled', value: 'false' }),
  );

  const release = await makeRelease(testDb(), {
    rootOwnerId: root.id,
    status: 'active',
  });
  const project = await root.api.scope.create({
    name: '虚构 P0 验收项目',
    kind: 'project',
    rootOwnerId: root.id,
    goal: '验证试制样机',
    scopeText: '覆盖台架试验',
  });
  const scopeId = project.id;
  const link = await root.api.scope.linkRelease({
    projectId: scopeId,
    releaseId: release.id,
  });
  for (const actor of [owner, reviewer, handler]) {
    await root.api.scope.addMember({ scopeId, userId: actor.id });
  }
  const m = await milestone(root.api, scopeId, owner.id, reviewer.id);
  const initial = await confirm(root.api, scopeId);
  // AT-19 第 1 步，建立项目并关联版本，初始基线保存目标、范围及里程碑。
  expect(link).toMatchObject({ projectId: scopeId, releaseId: release.id });
  expect(await root.api.scope.get({ id: scopeId })).toMatchObject({
    status: 'active',
  });
  expect(await root.api.baseline.current({ scopeId })).toMatchObject({
    id: initial.id,
    versionNo: 1,
    content: {
      goal: '验证试制样机',
      scopeText: '覆盖台架试验',
      milestones: [{ workItemId: m.id, targetDate: originalDate }],
    },
  });

  const item = (
    type: 'work_package' | 'task' | 'deliverable',
    title: string,
    parentId: string,
  ) =>
    root.api.workItem.create({
      scopeId,
      type,
      title,
      parentId,
      ownerId: owner.id,
    });
  const pack = await item('work_package', '台架工作包', m.id);
  const task = await item('task', '准备试制台架', pack.id);
  const d = await item('deliverable', '试制样机', task.id);
  const downstream = await item('task', '样机试装', pack.id);
  const completion = await root.api.dependency.create({
    upstreamId: task.id,
    downstreamId: d.id,
    kind: 'completion',
  });
  const acceptance = await root.api.dependency.create({
    upstreamId: d.id,
    downstreamId: downstream.id,
    kind: 'acceptance',
  });
  const predecessors = (workItemId: string) =>
    root.api.dependency.listFor({ workItemId });
  // AT-19 第 2 步，树上显示分解及负责人，两种依赖均处于未满足。
  expect(await root.api.workItem.tree({ scopeId })).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: pack.id,
        parentId: m.id,
        ownerId: owner.id,
      }),
      expect.objectContaining({
        id: task.id,
        parentId: pack.id,
        ownerId: owner.id,
      }),
      expect.objectContaining({
        id: d.id,
        parentId: task.id,
        ownerId: owner.id,
      }),
    ]),
  );
  expect((await predecessors(d.id)).upstreams).toContainEqual(
    expect.objectContaining({
      id: completion.id,
      kind: 'completion',
      state: 'unmet',
    }),
  );
  expect((await predecessors(downstream.id)).upstreams).toContainEqual(
    expect.objectContaining({
      id: acceptance.id,
      kind: 'acceptance',
      state: 'unmet',
    }),
  );

  const recordIds = [];
  for (const [date, doneText] of [
    ['2026-11-23', '盘点试制台架'],
    ['2026-11-24', '完成样机台架接线'],
  ]) {
    expect.assert(date && doneText);
    const record = await handler.api.record.create({
      workDate: date,
      workItemId: task.id,
      scopeId,
      doneText,
    });
    recordIds.push(record.id);
    // AT-19 第 3 步，连续两日的人工记录出现在相应日期的结构化汇总。
    for (const summary of [
      await root.api.summary.forScope({ scopeId, date }),
      await root.api.summary.forGroup({ groupId: group.id, date }),
      await root.api.summary.forTeam({ date }),
    ]) {
      expect(summary.date).toBe(date);
      expect(summary.records.flatMap((member) => member.items)).toContainEqual(
        expect.objectContaining({ id: record.id, doneText }),
      );
    }
  }
  const blocker = await owner.api.risk.create({
    kind: 'blocker',
    title: '台架夹具未到',
    links: [{ scopeId, workItemId: task.id }],
    handlerId: handler.id,
  });
  // AT-19 第 4 步，处理人收到阻塞通知并关闭事项。
  expect(await notices(handler.api, blocker.id)).toContainEqual(
    expect.objectContaining({
      kind: 'risk.assigned',
      title: '请处理：台架夹具未到',
    }),
  );
  const assigned = await handler.api.risk.get(blocker);
  expect(assigned).toMatchObject({
    handlerId: handler.id,
    kind: 'blocker',
    status: 'open',
  });
  await handler.api.risk.close({
    ...blocker,
    expectedVersion: assigned.version,
    closeResult: '夹具到货并安装',
  });
  expect(await handler.api.risk.get(blocker)).toMatchObject({
    status: 'closed',
    closeResult: '夹具到货并安装',
  });

  const request = await owner.api.changeRequest.submit(
    change('推迟样机验证', [await delay(owner.api, scopeId, m.id, firstDelay)]),
  );
  // AT-19 第 5 步，根负责人批准后才生效并生成第 2 版基线。
  expect((await root.api.changeRequest.get({ id: request.id })).state).toBe(
    'pending',
  );
  await approve(root.api, request, scopeId);
  expect((await root.api.changeRequest.get({ id: request.id })).state).toBe(
    'effective',
  );
  expect(await root.api.baseline.current({ scopeId })).toMatchObject({
    versionNo: 2,
    content: { milestones: [{ workItemId: m.id, targetDate: firstDelay }] },
  });
  const currentTask = await owner.api.workItem.get({ id: task.id });
  await owner.api.workItem.setStatus({
    id: task.id,
    expectedVersion: currentTask.version,
    status: 'done',
  });
  expect((await predecessors(d.id)).upstreams).toContainEqual(
    expect.objectContaining({ id: completion.id, state: 'met' }),
  );
  const revision = await submit(owner.api, d.id, '试制样机第一版');
  // AT-19 第 6 步，提交修订仍未满足验收型依赖，验收负责人通过后才满足。
  expect((await predecessors(downstream.id)).upstreams).toContainEqual(
    expect.objectContaining({ id: acceptance.id, state: 'unmet' }),
  );
  const accepted = await pass(reviewer.api, revision.id);
  expect(await root.api.deliverable.get({ deliverableId: d.id })).toMatchObject(
    { state: 'passed', latestRevisionId: revision.id },
  );
  expect((await predecessors(downstream.id)).upstreams).toContainEqual(
    expect.objectContaining({ id: acceptance.id, state: 'met' }),
  );

  const closing = await requestClose(owner.api, m.id);
  const closeStatus = () =>
    root.api.milestone.closeStatus({ milestoneId: m.id });
  await reviewer.api.milestone.decideClose(closing);
  // AT-19 第 7 步，里程碑负责人提出申请，验收负责人和根负责人分别确认方可关闭。
  expect(await closeStatus()).toMatchObject({
    closureState: 'pending',
    decisions: [{ actorId: reviewer.id, role: 'acceptance_owner' }],
  });
  await root.api.milestone.decideClose(closing);
  expect(await closeStatus()).toMatchObject({
    closureState: 'closed',
    decisions: expect.arrayContaining([
      expect.objectContaining({
        actorId: reviewer.id,
        role: 'acceptance_owner',
      }),
      expect.objectContaining({ actorId: root.id, role: 'root_owner' }),
    ]),
    history: [{ requestId: closing.requestId }],
  });

  // AT-19 第 8 步，原定、当前批准和实际列分别可查，项目历史保留基线版本。
  expect(await root.api.baseline.compare({ scopeId })).toMatchObject({
    milestones: [
      {
        first: { targetDate: originalDate },
        current: { targetDate: firstDelay },
        actual: { closureState: 'closed' },
      },
    ],
  });
  expect((await root.api.scope.history({ id: scopeId })).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ action: 'scope.create', actorId: root.id }),
      expect.objectContaining({
        action: 'baseline.confirm',
        objectId: initial.id,
      }),
      expect.objectContaining({
        action: 'baseline.writeVersion',
        actorId: root.id,
      }),
    ]),
  );
  // AT-19 第 8 步，工作项、工作记录和阻塞的操作人可从各自的历史查询核对。
  for (const { id } of [m, pack, task, d, downstream]) {
    expect((await root.api.workItem.history({ id })).items).toContainEqual(
      expect.objectContaining({ action: 'workItem.create', actorId: root.id }),
    );
  }
  expect(
    (await root.api.workItem.history({ id: task.id })).items,
  ).toContainEqual(
    expect.objectContaining({
      action: 'workItem.setStatus',
      actorId: owner.id,
      after: expect.objectContaining({ status: 'done' }),
    }),
  );
  for (const id of recordIds) {
    expect((await handler.api.record.history({ id })).items).toContainEqual(
      expect.objectContaining({ action: 'record.create', actorId: handler.id }),
    );
  }
  expect((await handler.api.risk.history(blocker)).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ action: 'risk.create', actorId: owner.id }),
      expect.objectContaining({ action: 'risk.close', actorId: handler.id }),
    ]),
  );

  // AT-19 第 8 步，申请、修订、验收及关闭的办理人可从正式记录查到。
  expect(await root.api.changeRequest.get({ id: request.id })).toMatchObject({
    state: 'effective',
    effectiveAt: expect.any(Date),
    revisions: [{ id: request.revisionId, createdBy: owner.id }],
    decisions: [
      { scopeId, actorId: root.id, actingAs: 'root_owner', kind: 'approve' },
    ],
  });
  expect(await root.api.deliverable.get({ deliverableId: d.id })).toMatchObject(
    {
      revisions: [
        {
          id: revision.id,
          submittedBy: owner.id,
          records: [
            { id: accepted.id, actorId: reviewer.id, conclusion: 'pass' },
          ],
        },
      ],
    },
  );
  expect(await closeStatus()).toMatchObject({
    request: { id: closing.requestId, requesterId: owner.id },
    decisions: expect.arrayContaining([
      expect.objectContaining({
        actorId: reviewer.id,
        role: 'acceptance_owner',
        decision: 'confirm',
      }),
      expect.objectContaining({
        actorId: root.id,
        role: 'root_owner',
        decision: 'confirm',
      }),
    ]),
  });

  // AT-19 第 8 步，项目和依赖路由不公开版本关联及依赖创建、满足的审计。
  // 变更、成果与关闭路由返回正式业务记录，各自的写入审计需另行核对。
  const expectedEvents: (readonly [string, string, string])[] = [
    ['scope.linkRelease', link.id, root.id],
    ['dependency.create', completion.id, root.id],
    ['dependency.create', acceptance.id, root.id],
    ['changeRequest.submit', request.id, owner.id],
    ['changeRequest.decide', request.id, root.id],
    ['changeRequest.effective', request.id, root.id],
    ['dependency.met', completion.id, owner.id],
    ['deliverable.submitRevision', revision.id, owner.id],
    ['deliverable.recordAcceptance', accepted.id, reviewer.id],
    ['dependency.met', acceptance.id, reviewer.id],
    ['milestone.requestClose', m.id, owner.id],
    ['milestone.decideClose', m.id, reviewer.id],
    ['milestone.decideClose', m.id, root.id],
  ];
  const events = await testDb()
    .select({
      action: auditEvents.action,
      objectId: auditEvents.objectId,
      actorId: auditEvents.actorId,
    })
    .from(auditEvents)
    .where(
      inArray(
        auditEvents.objectId,
        expectedEvents.map(([, id]) => id),
      ),
    );
  expect(
    events.map(({ action, objectId, actorId }) => [action, objectId, actorId]),
  ).toEqual(expect.arrayContaining(expectedEvents));
  // AT-19 全程保持默认 AI 关闭。
  expect(await aiSettings()).toContainEqual(
    expect.objectContaining({ key: 'ai_enabled', value: 'false' }),
  );
});
