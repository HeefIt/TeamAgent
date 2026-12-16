import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { auditEvents } from '../../src/core/schema.js';
import { closures } from '../../src/modules/milestones/schema.js';
import { callerFor } from '../helpers/caller.js';
import { ownerDb, testDb } from '../helpers/db.js';
import {
  makeProject,
  makeRelease,
  makeUser,
  makeWorkItem,
} from '../helpers/factory.js';

type Caller = ReturnType<typeof callerFor>;

async function member() {
  const user = await makeUser(testDb(), { mustChangePassword: false });
  return { id: user.userId, api: callerFor(testDb(), user) };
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
  return { requestId: id, snapshotHash, decision: 'confirm' as const };
}

test('AT-09 milestone end', async () => {
  const db = testDb();
  const [root, owner, reviewer] = await Promise.all([
    member(),
    member(),
    member(),
  ]);
  const project = await makeProject(db, { rootOwnerId: root.id });
  const fields = { scopeId: project.id, ownerId: owner.id };
  const milestone = await makeWorkItem(db, {
    ...fields,
    type: 'milestone',
    acceptanceOwnerId: reviewer.id,
  });
  const task = await makeWorkItem(db, { ...fields, parentId: milestone.id });
  const deliverable = await makeWorkItem(db, {
    ...fields,
    parentId: task.id,
    type: 'deliverable',
    title: '关键样机',
  });
  const target = { milestoneId: milestone.id };
  const status = () => owner.api.milestone.closeStatus(target);
  const revision = await submit(owner.api, deliverable.id, '样机初版');
  const record = await reviewer.api.deliverable.recordAcceptance({
    revisionId: revision.id,
    conclusion: 'fail',
    findings: '样机未通过负载检查',
    conditionResults: [],
  });
  await owner.api.workItem.setStatus({
    id: task.id,
    expectedVersion: task.version,
    status: 'done',
  });
  // AT-09 所有子任务报告完成，但一项关键交付物尚未通过验收。
  expect((await owner.api.workItem.get({ id: task.id })).status).toBe('done');
  // AT-09 不因任务完成而自动关闭。
  expect((await status()).closureState).toBe('open');
  // AT-09 完成申请的清单中，申请人不能移除关键交付物。
  const editedRequest = { ...target, deliverables: [] };
  await expect(
    owner.api.milestone.requestClose(editedRequest),
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
  for (const decision of ['return', 'reject'] as const) {
    const request = await requestClose(owner.api, milestone.id);
    // AT-09 完成申请中，系统列出该交付物并标为未通过。
    expect((await status()).request?.snapshot.deliverables).toEqual([
      {
        id: deliverable.id,
        title: '关键样机',
        state: 'failed',
        revisionId: revision.id,
        revisionLabel: '样机初版',
        recordId: record.id,
      },
    ]);
    await reviewer.api.milestone.decideClose({
      ...request,
      decision,
      reason: '请补充负载检查材料',
    });
    // AT-09 验收负责人能够人工退回或拒绝关闭里程碑。
    expect(await status()).toMatchObject({
      closureState: 'open',
      decisions: [{ actorId: reviewer.id, decision }],
      history: [],
    });
  }

  const condition = await owner.api.condition.create({
    scopeId: project.id,
    workItemId: milestone.id,
    kind: 'milestone_required',
    text: '关键样机通过负载检查',
  });
  const issue = await owner.api.risk.create({
    kind: 'issue',
    title: '样机补测安排',
    handlerId: owner.id,
    dueDate: '2099-12-01',
    response: '补测后提交报告，由验收负责人核对',
    links: [{ scopeId: project.id, workItemId: milestone.id }],
  });
  const unjudged = await requestClose(owner.api, milestone.id);
  // AT-09 清单列出已登记、尚未判定是否阻断的问题。
  expect((await status()).request?.snapshot.risks).toMatchObject([
    { id: issue.id, blocksClosure: null },
  ]);
  // AT-09 系统要求先判定，才能确认关闭。
  await expect(root.api.milestone.decideClose(unjudged)).rejects.toMatchObject({
    cause: { code: 'INVALID_STATE' },
  });
  await owner.api.milestone.withdrawClose({ requestId: unjudged.requestId });
  const pendingIssue = await reviewer.api.risk.get(issue);
  await reviewer.api.risk.judgeBlocking({
    ...issue,
    expectedVersion: pendingIssue.version,
    blocksClosure: false,
    basis: '接受后续补测安排',
  });
  // AT-09 不影响关闭的遗留问题，登记责任人、截止日期和后续处理安排。
  expect(await reviewer.api.risk.get(issue)).toMatchObject({
    kind: 'issue',
    handlerId: owner.id,
    dueDate: '2099-12-01',
    response: '补测后提交报告，由验收负责人核对',
    blocksClosure: false,
  });

  const request = await requestClose(owner.api, milestone.id);
  const exception = { ...request, isException: true };
  const reviewerDecision = {
    ...exception,
    conditionResults: [
      {
        conditionVersionId: condition.currentVersionId,
        result: 'unmet' as const,
      },
    ],
  };
  // AT-09 例外必须记录原因，且单方批准不能关闭。
  await expect(
    reviewer.api.milestone.decideClose(reviewerDecision),
  ).rejects.toMatchObject({
    cause: { code: 'VALIDATION' },
  });
  await reviewer.api.milestone.decideClose({
    ...reviewerDecision,
    reason: '同意在关闭后完成补测',
  });
  // AT-09 例外关闭须共同批准，验收负责人单方确认后仍待关闭。
  expect((await status()).closureState).toBe('pending');
  await root.api.milestone.decideClose(request);
  // AT-09 例外关闭须共同批准，根负责人的普通确认后仍待关闭。
  expect(await status()).toMatchObject({
    closureState: 'pending',
    history: [],
  });
  // AT-09 根负责人批准例外也必须记录原因。
  await expect(root.api.milestone.decideClose(exception)).rejects.toMatchObject(
    {
      cause: { code: 'VALIDATION' },
    },
  );
  await root.api.milestone.decideClose({
    ...exception,
    reason: '同意按补测计划跟进',
  });
  // AT-09 验收负责人和根负责人共同批准并记录原因后，里程碑可以带遗留问题关闭。
  expect(await status()).toMatchObject({
    closureState: 'closed',
    decisions: [
      {
        actorId: reviewer.id,
        role: 'acceptance_owner',
        isException: true,
        reason: '同意在关闭后完成补测',
      },
      {
        actorId: root.id,
        role: 'root_owner',
        isException: true,
        reason: '同意按补测计划跟进',
      },
    ],
    history: [{ requestId: request.requestId }],
  });
  // AT-09 不阻断的问题随关闭记录保留，供后续由验收负责人收尾。
  expect(
    await ownerDb()
      .select({ leftoverRiskIds: closures.leftoverRiskIds })
      .from(closures)
      .where(eq(closures.requestId, request.requestId)),
  ).toEqual([{ leftoverRiskIds: [issue.id] }]);
  await submit(owner.api, deliverable.id, '补测报告');
  const openIssue = await owner.api.risk.get(issue);
  // AT-09 此后补充材料不会自动关闭该问题。
  expect(openIssue.status).toBe('open');
  const close = {
    ...issue,
    expectedVersion: openIssue.version,
    closeResult: '补测通过',
  };
  // AT-09 遗留问题由验收负责人确认关闭。
  await expect(owner.api.risk.close(close)).rejects.toMatchObject({
    cause: { code: 'INACCESSIBLE' },
  });
  await reviewer.api.risk.close(close);
  // AT-09 验收负责人确认关闭后，遗留问题显示为已关闭。
  expect(await reviewer.api.risk.get(issue)).toMatchObject({
    status: 'closed',
    closeResult: '补测通过',
  });
});

test('AT-14 completion, acceptance, closing, publishing and project delivery are shown separately', async () => {
  const db = testDb();
  const [root, reviewer] = await Promise.all([member(), member()]);
  const release = await makeRelease(db, {
    rootOwnerId: root.id,
    status: 'active',
  });
  const project = await makeProject(db, {
    rootOwnerId: root.id,
    status: 'active',
  });
  await root.api.scope.linkRelease({
    projectId: project.id,
    releaseId: release.id,
  });
  const fields = { scopeId: release.id, ownerId: root.id };
  const milestone = await makeWorkItem(db, {
    ...fields,
    type: 'milestone',
    acceptanceOwnerId: reviewer.id,
  });
  const task = await makeWorkItem(db, { ...fields, parentId: milestone.id });
  const deliverable = await makeWorkItem(db, {
    ...fields,
    parentId: task.id,
    type: 'deliverable',
  });
  const projectItem = await makeWorkItem(db, {
    scopeId: project.id,
    ownerId: root.id,
    type: 'deliverable',
  });
  const target = { milestoneId: milestone.id };
  const revision = await submit(root.api, deliverable.id, '试制版');
  await root.api.workItem.setStatus({
    id: task.id,
    expectedVersion: task.version,
    status: 'done',
  });
  const execution = () => root.api.workItem.get({ id: task.id });
  const acceptance = () =>
    root.api.deliverable.get({ deliverableId: deliverable.id });
  const closing = () => root.api.milestone.closeStatus(target);
  const publishing = () => root.api.scope.get({ id: release.id });
  const delivery = () => root.api.scope.get({ id: project.id });

  // AT-14 任务已标记完成，系统分别显示任务执行状态。
  expect((await execution()).status).toBe('done');
  // AT-14 交付物已提交，验收尚未确认。
  expect((await acceptance()).state).toBe('submitted');
  // AT-14 里程碑关闭尚未确认。
  expect((await closing()).closureState).toBe('open');
  // AT-14 版本正式发布尚未确认。
  expect((await publishing()).status).toBe('active');
  // AT-14 项目交付完成尚未确认。
  expect(await delivery()).toMatchObject({
    status: 'active',
    hasPartialDelivery: false,
  });

  await pass(reviewer.api, revision.id);
  // AT-14 验收负责人无需 AGENT 即可人工验收。
  expect((await acceptance()).state).toBe('passed');
  // AT-14 验收通过后，任务执行仍显示已完成。
  expect((await execution()).status).toBe('done');
  // AT-14 验收通过后，里程碑关闭仍待确认。
  expect((await closing()).closureState).toBe('open');
  // AT-14 验收通过后，版本发布仍待确认。
  expect((await publishing()).status).toBe('active');
  // AT-14 验收通过后，项目交付完成仍待确认。
  expect(await delivery()).toMatchObject({
    status: 'active',
    hasPartialDelivery: false,
  });

  const closeCondition = await root.api.condition.create({
    scopeId: release.id,
    workItemId: milestone.id,
    kind: 'milestone_required',
    text: '试制样机通过验收',
  });
  const request = await requestClose(root.api, milestone.id);
  await reviewer.api.milestone.decideClose({
    ...request,
    conditionResults: [
      { conditionVersionId: closeCondition.currentVersionId, result: 'met' },
    ],
  });
  await root.api.milestone.decideClose(request);
  // AT-14 验收负责人和根负责人无需 AGENT 即可关闭满足条件的里程碑。
  expect((await closing()).closureState).toBe('closed');
  // AT-14 版本发布按自己的条件确认，关闭里程碑后仍待发布。
  expect((await publishing()).status).toBe('active');
  const publishCondition = await root.api.condition.create({
    scopeId: release.id,
    workItemId: null,
    kind: 'release',
    text: '发布说明已核对',
  });
  const publish = {
    releaseId: release.id,
    expectedVersion: release.version,
  };
  const conditionVersionId = publishCondition.currentVersionId;
  // AT-14 版本发布按自己的条件确认，未满足发布条件时不能发布。
  await expect(
    root.api.delivery.publishRelease({
      ...publish,
      conditionResults: [{ conditionVersionId, result: 'unmet' }],
    }),
  ).rejects.toMatchObject({ cause: { code: 'INVALID_STATE' } });
  await root.api.delivery.publishRelease({
    ...publish,
    conditionResults: [{ conditionVersionId, result: 'met' }],
  });
  // AT-14 版本发布按自己的条件确认。
  expect((await publishing()).status).toBe('published');
  // AT-14 版本发布后，项目交付完成仍待确认。
  expect(await delivery()).toMatchObject({
    status: 'active',
    hasPartialDelivery: false,
  });

  const projectRevision = await submit(root.api, projectItem.id, '客户样机');
  await pass(root.api, projectRevision.id);
  const complete = {
    projectId: project.id,
    expectedVersion: project.version,
    kind: 'complete' as const,
    customerConclusion: '客户签收样机',
    acknowledgedWarnings: [],
  };
  // AT-14 项目交付按自身条件确认，尚未覆盖交付物时不能确认交付完成。
  await expect(
    root.api.delivery.recordDelivery({ ...complete, items: [] }),
  ).rejects.toMatchObject({ cause: { code: 'INVALID_STATE' } });
  await root.api.delivery.recordDelivery({
    ...complete,
    items: [{ deliverableId: projectItem.id, revisionId: projectRevision.id }],
  });
  // AT-14 项目交付按自身条件确认。
  expect((await delivery()).status).toBe('delivered');
});

test('AT-16 revisions and historical acceptance', async () => {
  const db = testDb();
  const [versionOwner, projectOwner, deliverableOwner] = await Promise.all([
    member(),
    member(),
    member(),
  ]);
  const release = await makeRelease(db, {
    name: 'V1.0',
    status: 'active',
    rootOwnerId: versionOwner.id,
  });
  const project = await makeProject(db, {
    name: 'A',
    rootOwnerId: projectOwner.id,
  });
  const source = await makeWorkItem(db, {
    scopeId: release.id,
    type: 'deliverable',
    title: 'D',
    ownerId: versionOwner.id,
  });
  const target = await makeWorkItem(db, {
    scopeId: project.id,
    type: 'deliverable',
    title: 'DA',
    ownerId: deliverableOwner.id,
  });
  await versionOwner.api.scope.addMember({
    scopeId: release.id,
    userId: projectOwner.id,
  });
  await projectOwner.api.scope.linkRelease({
    projectId: project.id,
    releaseId: release.id,
  });
  await projectOwner.api.scope.addItemRef({
    projectId: project.id,
    workItemId: source.id,
  });
  const versionView = () =>
    versionOwner.api.deliverable.get({ deliverableId: source.id });
  const projectView = () =>
    deliverableOwner.api.deliverable.get({ deliverableId: target.id });
  const reference = (sourceRevisionId: string, label: string) =>
    deliverableOwner.api.deliverable.referenceRevision({
      deliverableId: target.id,
      sourceRevisionId,
      label,
    });
  const publications = () =>
    versionOwner.api.delivery.publications({ releaseId: release.id });

  const r1 = await submit(versionOwner.api, source.id, 'r1');
  const versionPass = await pass(versionOwner.api, r1.id);
  const publication = await versionOwner.api.delivery.publishRelease({
    releaseId: release.id,
    expectedVersion: release.version,
    conditionResults: [],
    note: '同意发布 V1.0',
  });
  const originalPublication = await publications();
  const projectR1 = await reference(r1.id, 'DA 引用 r1');
  const projectPass = await pass(projectOwner.api, projectR1.id);
  const versionBefore = await versionView();
  const projectBefore = await projectView();
  // AT-16 前提，r1 在 V 中验收通过并随 V1.0 发布，DA 引用 r1 后由 A 单独验收。
  expect(originalPublication).toMatchObject([
    { id: publication.id, note: '同意发布 V1.0' },
  ]);
  expect(versionBefore).toMatchObject({
    state: 'passed',
    revisions: [
      { id: r1.id, records: [{ id: versionPass.id, conclusion: 'pass' }] },
    ],
  });
  expect(projectBefore).toMatchObject({
    state: 'passed',
    revisions: [
      {
        id: projectR1.id,
        sourceRevisionId: r1.id,
        records: [{ id: projectPass.id, conclusion: 'pass' }],
      },
    ],
  });

  const r2 = await submit(versionOwner.api, source.id, 'r2');
  const versionAfter = await versionView();
  const projectAfter = await projectView();
  // AT-16 第 1 项，V 和 A 的 r1 验收记录保持不变。
  expect(versionAfter.revisions.find((r) => r.id === r1.id)?.records).toEqual(
    versionBefore.revisions[0]?.records,
  );
  expect(
    projectAfter.revisions.find((r) => r.id === projectR1.id)?.records,
  ).toEqual(projectBefore.revisions[0]?.records);
  // AT-16 第 1 项，r2 在自身验收前显示为已提交。
  expect(versionAfter).toMatchObject({
    state: 'submitted',
    latestRevisionId: r2.id,
  });
  expect(versionAfter.revisions.find((r) => r.id === r2.id)?.records).toEqual(
    [],
  );
  // AT-16 第 2 项，DA 仍引用 r1，并提示 DA 负责人。
  expect(projectAfter).toMatchObject({
    state: 'passed',
    latestRevisionId: projectR1.id,
    revisions: [{ source: { revisionId: r1.id, newerRevisionExists: true } }],
  });
  expect(
    (await deliverableOwner.api.notification.list({})).items,
  ).toContainEqual(
    expect.objectContaining({
      kind: 'source_revision_updated',
      objectId: target.id,
    }),
  );
  const projectR2 = await reference(r2.id, 'DA 引用 r2');
  // AT-16 第 2 项，改为引用 r2 须重新验收。
  expect(await projectView()).toMatchObject({
    state: 'submitted',
    latestRevisionId: projectR2.id,
    revisions: expect.arrayContaining([
      expect.objectContaining({
        id: projectR2.id,
        sourceRevisionId: r2.id,
        records: [],
      }),
    ]),
  });
  await pass(projectOwner.api, projectR2.id);
  expect(await projectView()).toMatchObject({
    state: 'passed',
    latestRevisionId: projectR2.id,
  });

  const issue = await versionOwner.api.risk.create({
    kind: 'issue',
    title: 'r2 修复 V1.0 的样机启动问题',
    handlerId: versionOwner.id,
    response: '发布修复版本',
    links: [{ releasePublicationId: publication.id }],
  });
  // AT-16 第 3 项，版本负责人登记问题，关联 V1.0 发布记录并决定发布修复版本。
  expect(await versionOwner.api.risk.get(issue)).toMatchObject({
    kind: 'issue',
    response: '发布修复版本',
    links: [
      {
        scopeId: release.id,
        origin: { kind: 'release_publication', id: publication.id },
      },
    ],
  });
  // AT-16 第 3 项，V1.0 原发布结论保留，后续决定与之关联。
  expect(await publications()).toEqual([
    {
      ...originalPublication[0],
      linkedRisks: [expect.objectContaining({ id: issue.id, kind: 'issue' })],
    },
  ]);
});

test('AT-17 dependency kinds', async () => {
  const db = testDb();
  const [root, downstreamOwner] = await Promise.all([member(), member()]);
  const project = await makeProject(db, { rootOwnerId: root.id });
  const task = await makeWorkItem(db, {
    scopeId: project.id,
    ownerId: root.id,
    title: 'T',
  });
  const deliverable = await makeWorkItem(db, {
    scopeId: project.id,
    ownerId: root.id,
    parentId: task.id,
    type: 'deliverable',
    title: 'D',
  });
  const downstream = (title: string) =>
    makeWorkItem(db, {
      scopeId: project.id,
      ownerId: downstreamOwner.id,
      title,
    });
  const [completion, acceptance, condition] = await Promise.all([
    downstream('等待 T 完成'),
    downstream('等待 D 验收通过'),
    downstream('等待样机到货'),
  ]);
  await root.api.dependency.create({
    kind: 'completion',
    upstreamId: task.id,
    downstreamId: completion.id,
  });
  const dep = await root.api.dependency.create({
    kind: 'acceptance',
    upstreamId: deliverable.id,
    downstreamId: acceptance.id,
  });
  const arrival = await root.api.dependency.create({
    kind: 'condition',
    upstreamId: task.id,
    downstreamId: condition.id,
    conditionText: '样机到货',
    confirmerId: root.id,
  });
  const view = async (workItemId: string) =>
    (await downstreamOwner.api.dependency.listFor({ workItemId })).upstreams;

  // AT-17 第 1 项，T 完成前，完成型依赖尚未满足。
  expect(await view(completion.id)).toMatchObject([
    { kind: 'completion', state: 'unmet' },
  ]);
  await root.api.workItem.setStatus({
    id: task.id,
    expectedVersion: task.version,
    status: 'done',
  });
  // AT-17 第 1 项，T 完成后完成型自动满足，验收型保持未满足。
  expect(await view(completion.id)).toMatchObject([
    { kind: 'completion', state: 'met' },
  ]);
  expect(await view(acceptance.id)).toMatchObject([
    { kind: 'acceptance', state: 'unmet' },
  ]);

  const r1 = await submit(root.api, deliverable.id, 'r1');
  await pass(root.api, r1.id);
  // AT-17 第 2 项，最新提交修订通过后，验收型自动满足。
  expect(await view(acceptance.id)).toMatchObject([
    { state: 'met', metRevision: { id: r1.id } },
  ]);

  const confirm = { id: arrival.id, expectedVersion: arrival.version };
  // AT-17 第 3 项，条件型依赖要由确认人标记并填写依据。
  expect(await view(condition.id)).toMatchObject([
    { kind: 'condition', state: 'unmet', conditionText: '样机到货' },
  ]);
  await expect(
    downstreamOwner.api.dependency.confirmCondition({
      ...confirm,
      basis: '已核对签收单',
    }),
  ).rejects.toMatchObject({
    cause: { code: 'INACCESSIBLE' },
  });
  await expect(
    root.api.dependency.confirmCondition({ ...confirm, basis: '' }),
  ).rejects.toMatchObject({
    cause: { code: 'VALIDATION' },
  });
  expect(await view(condition.id)).toMatchObject([{ state: 'unmet' }]);
  const confirmed = await root.api.dependency.confirmCondition({
    ...confirm,
    basis: '已核对签收单',
  });
  expect(await view(condition.id)).toMatchObject([{ state: 'met' }]);

  await submit(root.api, deliverable.id, 'r2');
  const [pending] = await view(acceptance.id);
  // AT-17 第 4 项，提交新修订后仍已满足，下游负责人收到复核提示。
  expect(pending).toMatchObject({
    state: 'met',
    reviewPending: true,
    metRevision: { id: r1.id },
  });
  expect(
    (await downstreamOwner.api.notification.list({})).items,
  ).toContainEqual(
    expect.objectContaining({
      kind: 'dependency_review',
      objectId: acceptance.id,
    }),
  );
  if (!pending) throw new Error('缺少待复核依赖');
  await downstreamOwner.api.dependency.resolveReview({
    id: dep.id,
    expectedVersion: pending.version,
    keep: true,
    basis: '下游继续使用 r1',
  });
  // AT-17 第 4 项，继续使用原修订则保持已满足。
  expect(await view(acceptance.id)).toMatchObject([
    { state: 'met', reviewPending: false, metRevision: { id: r1.id } },
  ]);
  const r3 = await submit(root.api, deliverable.id, 'r3');
  await root.api.deliverable.startReview({ revisionId: r3.id });
  const [changed] = await view(acceptance.id);
  if (!changed) throw new Error('缺少待复核依赖');
  await downstreamOwner.api.dependency.resolveReview({
    id: dep.id,
    expectedVersion: changed.version,
    keep: false,
    basis: '下游需要 r3',
  });
  // AT-17 第 4 项，需要新修订则转为未满足，复核结论记入历史。
  expect(await view(acceptance.id)).toMatchObject([
    { state: 'unmet', reviewPending: false, metRevision: null },
  ]);
  const reviews = (
    await ownerDb()
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, dep.id))
  ).filter((event) => event.action === 'dependency.resolveReview');
  expect(reviews).toHaveLength(2);
  expect(reviews).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        actorId: downstreamOwner.id,
        reason: '下游继续使用 r1',
        after: expect.objectContaining({ keep: true }),
      }),
      expect.objectContaining({
        actorId: downstreamOwner.id,
        reason: '下游需要 r3',
        after: expect.objectContaining({ keep: false }),
      }),
    ]),
  );
  const reviewing = await root.api.deliverable.get({
    deliverableId: deliverable.id,
  });
  // AT-17 第 2 项，旧修订曾通过而最新修订仍在验收中，依赖保持未满足。
  expect(reviewing).toMatchObject({
    state: 'in_review',
    latestRevisionId: r3.id,
    revisions: expect.arrayContaining([
      expect.objectContaining({
        id: r1.id,
        records: [expect.objectContaining({ conclusion: 'pass' })],
      }),
    ]),
  });
  expect(await view(acceptance.id)).toMatchObject([{ state: 'unmet' }]);
  await pass(root.api, r3.id);
  // AT-17 第 2 项，依赖转为以已通过的最新修订为依据。
  expect(await view(acceptance.id)).toMatchObject([
    { state: 'met', metRevision: { id: r3.id } },
  ]);

  const cancel = { id: arrival.id, expectedVersion: confirmed.version };
  // AT-17 第 5 项，取消依赖必须填写原因。
  await expect(
    downstreamOwner.api.dependency.cancel({ ...cancel, reason: '' }),
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
  await downstreamOwner.api.dependency.cancel({
    ...cancel,
    reason: '改用库存样机',
  });
  // AT-17 第 5 项，取消后显示已取消。
  expect(await view(condition.id)).toMatchObject([
    { state: 'cancelled', cancelReason: '改用库存样机' },
  ]);
});

test('AT-22 partial project delivery', async () => {
  const db = testDb();
  const [root, owner] = await Promise.all([member(), member()]);
  const project = await makeProject(db, {
    name: 'A',
    status: 'active',
    rootOwnerId: root.id,
  });
  const item = (title: string) =>
    makeWorkItem(db, {
      scopeId: project.id,
      ownerId: owner.id,
      type: 'deliverable',
      title,
    });
  const d1 = await item('D1');
  const d2 = await item('D2');
  const r1 = await submit(owner.api, d1.id, 'D1 样机');
  await pass(root.api, r1.id);
  const target = { projectId: project.id };
  const history = () => root.api.delivery.listForProject(target);
  const scope = () => root.api.scope.get({ id: project.id });
  const details = {
    text: 'D2',
    ownerId: owner.id,
    plan: '下批提交 D2 并请客户签收',
  };
  const partial = await root.api.delivery.recordDelivery({
    ...target,
    kind: 'partial',
    expectedVersion: project.version,
    items: [{ deliverableId: d1.id, revisionId: r1.id }],
    customerConclusion: '客户验收通过 D1',
    outstanding: [details],
    acknowledgedWarnings: [],
  });
  const partialHistory = await history();
  // AT-22 第 1 项，部分交付列明 D1、成果修订、客户验收结论和 D2 的责任人与计划。
  expect(partialHistory).toMatchObject({
    deliveries: [
      {
        id: partial.id,
        kind: 'partial',
        customerConclusion: '客户验收通过 D1',
        deliveredItems: [
          {
            deliverableId: d1.id,
            deliverableTitle: 'D1',
            revisionId: r1.id,
            revisionLabel: 'D1 样机',
          },
        ],
      },
    ],
    outstanding: [
      { ...details, state: 'open', createdByDeliveryId: partial.id },
    ],
  });
  const partialScope = await scope();
  // AT-22 第 2 项，项目显示为部分交付，交付尚未完成且不能结项。
  expect(partialScope).toMatchObject({
    status: 'active',
    hasPartialDelivery: true,
  });
  await expect(
    root.api.scope.close({
      id: project.id,
      expectedVersion: partialScope.version,
    }),
  ).rejects.toMatchObject({
    cause: { code: 'INVALID_STATE' },
  });

  const outstanding = partialHistory.outstanding[0];
  if (!outstanding) throw new Error('缺少 D2 未完成内容');
  const r2 = await submit(owner.api, d2.id, 'D2 样机');
  await pass(root.api, r2.id);
  const complete = await root.api.delivery.recordDelivery({
    ...target,
    kind: 'complete',
    expectedVersion: partialScope.version,
    items: [{ deliverableId: d2.id, revisionId: r2.id }],
    customerConclusion: '客户签收 D2',
    fulfilledOutstandingIds: [outstanding.id],
    acknowledgedWarnings: [],
  });
  // AT-22 第 3 项，D2 交付后，项目负责人确认项目交付完成。
  expect(await scope()).toMatchObject({
    status: 'delivered',
    hasPartialDelivery: false,
  });
  // AT-22 第 3 项，此前的部分交付记录保留。
  const finalHistory = await history();
  expect(finalHistory).toMatchObject({
    deliveries: [
      {
        id: complete.id,
        kind: 'complete',
        deliveredItems: [{ deliverableId: d2.id, revisionId: r2.id }],
      },
      { id: partial.id, kind: 'partial' },
    ],
    outstanding: [
      {
        id: outstanding.id,
        state: 'fulfilled',
        fulfilledByDeliveryId: complete.id,
      },
    ],
  });
  expect(finalHistory.deliveries[1]).toEqual(partialHistory.deliveries[0]);
});

test('AT-23 content check items 1-2', async () => {
  const db = testDb();
  const root = await member();
  const release = await makeRelease(db, { rootOwnerId: root.id });
  const item = (title: string) =>
    makeWorkItem(db, {
      scopeId: release.id,
      ownerId: root.id,
      type: 'deliverable',
      title,
    });
  const gitItem = await item('虚构代码成果');
  const gitFields = {
    deliverableId: gitItem.id,
    kind: 'git' as const,
    location: '虚构代码仓库',
    gitTag: 'V1.0',
  };
  const gitView = () => root.api.deliverable.get({ deliverableId: gitItem.id });
  const original = await root.api.deliverable.submitRevision({
    ...gitFields,
    label: '原提交',
    gitCommit: 'abcdef1',
  });
  // AT-23 第 1 项，Git 成果用标签提交并记录对应提交编号。
  expect((await gitView()).revisions).toMatchObject([
    {
      id: original.id,
      gitTag: 'V1.0',
      gitCommit: 'abcdef1',
      verifyState: 'fixed',
    },
  ]);
  // 同一虚构标签再次提交时已指向另一个提交。
  const retagged = await root.api.deliverable.submitRevision({
    ...gitFields,
    label: '标签更新后提交',
    gitCommit: 'abcdef2',
  });
  // AT-23 第 1 项，标签后来指向其他提交，原修订仍指向原提交。
  expect((await gitView()).revisions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: original.id,
        gitTag: 'V1.0',
        gitCommit: 'abcdef1',
      }),
      expect.objectContaining({
        id: retagged.id,
        gitTag: 'V1.0',
        gitCommit: 'abcdef2',
      }),
    ]),
  );

  for (const kind of ['nas', 'physical'] as const) {
    const deliverable = await item(
      kind === 'nas' ? '虚构 NAS 文件' : '实物样机',
    );
    const revision = await root.api.deliverable.submitRevision({
      deliverableId: deliverable.id,
      label: '提交版',
      kind,
      ...(kind === 'nas' && { location: '虚构共享目录/样件说明.pdf' }),
    });
    const view = () =>
      root.api.deliverable.get({ deliverableId: deliverable.id });
    // AT-23 第 2 项，无法读取的 NAS 成果和实物成果标为未核验。
    expect(await view()).toMatchObject({
      state: 'submitted',
      revisions: [{ id: revision.id, kind, verifyState: 'unverified' }],
    });
    const record = await pass(root.api, revision.id);
    // AT-23 第 2 项，未核验不阻塞验收，验收记录显示未核验标记。
    expect(await view()).toMatchObject({
      state: 'passed',
      revisions: [
        {
          id: revision.id,
          records: [
            { id: record.id, conclusion: 'pass', verifyState: 'unverified' },
          ],
        },
      ],
    });
  }
});
