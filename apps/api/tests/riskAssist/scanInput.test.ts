import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { mapIdFields } from '../../src/core/agent/citations.js';
import { agentRuns } from '../../src/core/agent/schema.js';
import { dependencies } from '../../src/modules/dependencies/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import {
  dueKeysOf,
  loadScanInput,
  scanChanged,
  scanSourceSets,
} from '../../src/modules/riskAssist/scanInput.js';
import { riskScanStates } from '../../src/modules/riskAssist/schema.js';
import { OPAQUE_COUNTERPART } from '../../src/modules/riskAssist/sources.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
import {
  projectItemRefs,
  projectReleaseLinks,
  scopes,
} from '../../src/modules/scopes/schema.js';
import { agentSuggestions } from '../../src/modules/suggestions/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testAgentDb, testDb } from '../helpers/db.js';
import {
  makeProject,
  makeRelease,
  makeUser,
  makeWorkItem,
} from '../helpers/factory.js';

const date = '2026-12-07';
const now = new Date(`${date}T09:00:00+08:00`);

async function fixture() {
  const db = testDb();
  const root = await makeUser(db, { mustChangePassword: false });
  const ownerId = root.userId;
  const scope = await makeProject(db, {
    rootOwnerId: ownerId,
    status: 'active',
  });
  const item = (values: Partial<typeof workItems.$inferInsert> = {}) =>
    makeWorkItem(db, { ownerId, scopeId: scope.id, ...values });
  async function record(values: Partial<typeof workRecords.$inferInsert>) {
    const [row] = await db
      .insert(workRecords)
      .values({
        ownerId,
        createdBy: ownerId,
        updatedBy: ownerId,
        workDate: '2026-12-06',
        doneText: '虚构完成情况',
        ...values,
      })
      .returning();
    if (!row) throw new Error('未创建测试日报');
    return row;
  }
  async function risk(
    values: Partial<typeof riskItems.$inferInsert>,
    ...targets: { scopeId?: string; workItemId?: string }[]
  ) {
    const [row] = await db
      .insert(riskItems)
      .values({
        kind: 'risk',
        title: '虚构风险',
        handlerId: ownerId,
        ...values,
      })
      .returning();
    if (!row) throw new Error('未创建测试事项');
    if (targets.length)
      await db
        .insert(riskItemLinks)
        .values(targets.map((target) => ({ riskItemId: row.id, ...target })));
    return row;
  }
  async function dependency(upstreamId: string, downstreamId: string) {
    const [edge] = await db
      .insert(dependencies)
      .values({ upstreamId, downstreamId, createdBy: ownerId })
      .returning();
    if (!edge) throw new Error('未创建测试依赖');
    return edge;
  }
  async function ref(externalAiAllowed: boolean) {
    const release = await makeRelease(db, {
      rootOwnerId: ownerId,
      externalAiAllowed,
    });
    const releaseItem = await item({ scopeId: release.id, plannedDue: date });
    await db
      .insert(projectReleaseLinks)
      .values({ projectId: scope.id, releaseId: release.id });
    await db
      .insert(projectItemRefs)
      .values({ projectId: scope.id, workItemId: releaseItem.id });
    return { release, releaseItem };
  }
  return {
    db,
    root,
    ownerId,
    scope,
    item,
    record,
    risk,
    dependency,
    ref,
    load: (instant = now) =>
      db.transaction((tx) => loadScanInput(tx, scope.id, date, instant), {
        accessMode: 'read only',
        isolationLevel: 'repeatable read',
      }),
  };
}

test("loads records of the last 3 workdays linked to the scope's own items and marks the newest day", async () => {
  const f = await fixture();
  const own = await f.item();
  const other = await makeProject(f.db, { rootOwnerId: f.ownerId });
  const first = await f.record({ workItemId: own.id, workDate: '2026-12-02' });
  const middle = await f.record({
    scopeId: f.scope.id,
    workDate: '2026-12-03',
  });
  const last = await f.record({
    workItemId: own.id,
    progressText: '虚构进度',
    outputText: '虚构成果',
    problemText: '虚构问题',
    helpText: '虚构协助',
    nextText: '虚构计划',
  });
  for (const workDate of [
    '2026-12-01',
    '2026-12-04',
    '2026-12-05',
    date,
    '2026-12-08',
  ])
    await f.record({ workItemId: own.id, workDate });
  await f.record({ scopeId: other.id });
  const { data } = await f.load();
  expect(new Set(data.records.map((r) => r.id))).toEqual(
    new Set([first.id, middle.id, last.id]),
  );
  expect(data.records.filter((r) => r.newest).map((r) => r.id)).toEqual([
    last.id,
  ]);
  expect(data.records.find((r) => r.id === last.id)).toEqual({
    id: last.id,
    workDate: last.workDate,
    newest: true,
    ownerName: '虚构成员',
    workItemId: own.id,
    body: {
      done: last.doneText,
      progress: '虚构进度',
      output: '虚构成果',
      problem: '虚构问题',
      help: '虚构协助',
      next: '虚构计划',
    },
  });
});

test('lists items due within 5 workdays or overdue with their state; done and cancelled are left out', async () => {
  const f = await fixture();
  const today = await f.item({ plannedDue: date });
  const last = await f.item({ plannedDue: '2026-12-14' });
  const late = await f.item({ plannedDue: '2026-12-06' });
  await f.item({ plannedDue: '2026-12-15' });
  await f.item({ plannedDue: date, status: 'done' });
  await f.item({
    plannedDue: date,
    status: 'cancelled',
    cancelReason: '虚构原因',
  });
  const { data } = await f.load();
  expect(dueKeysOf(data).sort()).toEqual(
    [`${today.id}:due`, `${last.id}:due`, `${late.id}:overdue`].sort(),
  );
  expect(data.items).toEqual([]);
});

test('milestones carry unmet condition, undecided and blocking risk counts', async () => {
  const f = await fixture();
  const reviewer = await makeUser(f.db, { mustChangePassword: false });
  const milestone = await f.item({
    type: 'milestone',
    acceptanceOwnerId: reviewer.userId,
    plannedDue: date,
  });
  const child = await f.item({ parentId: milestone.id });
  const api = callerFor(f.db, f.root);
  const condition = await api.condition.create({
    scopeId: f.scope.id,
    workItemId: milestone.id,
    kind: 'milestone_required',
    text: '虚构签收条件',
  });
  await f.risk({}, { workItemId: child.id });
  await f.risk(
    { blocksClosure: true, judgedBy: reviewer.userId, judgedAt: now },
    { workItemId: milestone.id },
  );
  await f.risk(
    { status: 'closed', closeResult: '虚构结果' },
    { workItemId: milestone.id },
  );
  const { data } = await f.load();
  expect(data.dueItems[0]?.milestone).toEqual({
    unmetConditions: 1,
    undecidedRisks: 1,
    blockingRisks: 1,
  });
  expect(JSON.stringify(data)).not.toContain('虚构签收条件');
  // 验收负责人已签认条件、但项目负责人还没签认的关闭申请。
  const second = await f.item({
    type: 'milestone',
    acceptanceOwnerId: reviewer.userId,
    plannedDue: date,
  });
  const secondCondition = await api.condition.create({
    scopeId: f.scope.id,
    workItemId: second.id,
    kind: 'milestone_required',
    text: '虚构验收条件',
  });
  const request = await api.milestone.requestClose({ milestoneId: second.id });
  await callerFor(f.db, reviewer).milestone.decideClose({
    requestId: request.id,
    snapshotHash: request.snapshotHash,
    decision: 'confirm',
    conditionResults: [
      { conditionVersionId: secondCondition.currentVersionId, result: 'met' },
    ],
  });
  expect(
    (await f.load()).data.dueItems.find((i) => i.id === second.id)?.milestone
      ?.unmetConditions,
  ).toBe(0);
  expect(JSON.stringify(data)).not.toContain(condition.currentVersionId);
});

test('referenced release items appear only in referencedItems; their records and risks are not loaded', async () => {
  const f = await fixture();
  const open = await f.ref(true);
  const blocked = await f.ref(false);
  for (const { releaseItem } of [open, blocked]) {
    await f.record({ workItemId: releaseItem.id });
    await f.risk({}, { workItemId: releaseItem.id });
  }
  const result = await f.load();
  expect(result.data.referencedItems).toEqual([
    {
      id: open.releaseItem.id,
      title: open.releaseItem.title,
      plannedDue: date,
      ownerName: '虚构成员',
      status: 'todo',
    },
  ]);
  expect(result.data.records).toEqual([]);
  expect(result.data.risks).toEqual([]);
  expect(result.data.dueItems).toEqual([]);
  expect(result.excludedScopeCount).toBe(1);
  for (const text of [
    blocked.releaseItem.id,
    blocked.releaseItem.title,
    blocked.release.name,
  ])
    expect(JSON.stringify(result)).not.toContain(text);
});

test('cross-project counterparts carry only title, owner name and status', async () => {
  const f = await fixture();
  const own = await f.item();
  const other = await makeProject(f.db, { rootOwnerId: f.ownerId });
  const peer = await f.item({ scopeId: other.id, plannedDue: '2026-10-01' });
  await f.record({ workItemId: peer.id, doneText: '虚构对端日报正文' });
  await f.dependency(own.id, peer.id);
  const upstreamPeer = await f.item({
    scopeId: other.id,
    plannedDue: '2026-10-01',
  });
  await f.dependency(upstreamPeer.id, own.id);
  const { data } = await f.load();
  const projection = (i: typeof peer) => ({
    id: i.id,
    title: i.title,
    ownerName: '虚构成员',
    status: 'todo',
  });
  expect(data.downstream).toEqual([
    { upstreamItemId: own.id, downstream: projection(peer) },
  ]);
  expect(data.upstream).toEqual([
    { downstreamItemId: own.id, upstream: projection(upstreamPeer) },
  ]);
  for (const text of [other.name, '2026-10-01', '虚构对端日报正文'])
    expect(JSON.stringify(data)).not.toContain(text);
});

test('upstream includes delayed, blocked, cancelled and overdue unmet dependencies only', async () => {
  const f = await fixture();
  const target = await f.item();
  const delayed = await f.item({ plannedDue: '2026-12-21' });
  const blocked = await f.item();
  const cancelled = await f.item({
    status: 'cancelled',
    cancelReason: '虚构取消',
  });
  const overdue = await f.item({ plannedDue: '2026-11-30' });
  const healthy = await f.item();
  const met = await f.item({ plannedDue: '2026-11-30' });
  for (const item of [delayed, blocked, cancelled, overdue, healthy])
    await f.dependency(item.id, target.id);
  await f.db.insert(dependencies).values({
    upstreamId: met.id,
    downstreamId: target.id,
    createdBy: f.ownerId,
    state: 'met',
  });
  await f.risk({ kind: 'blocker' }, { workItemId: blocked.id });
  const workItem = callerFor(f.db, f.root).workItem;
  const later = await workItem.update({
    id: delayed.id,
    expectedVersion: delayed.version,
    plannedDue: '2026-12-22',
    reason: '虚构延期',
  });
  const { data } = await f.load();
  expect(new Set(data.upstream.map((row) => row.upstream.id))).toEqual(
    new Set([delayed.id, blocked.id, cancelled.id, overdue.id]),
  );
  expect(
    data.upstream.find((row) => row.upstream.id === overdue.id)?.upstream,
  ).toMatchObject({ plannedDue: '2026-11-30', overdue: true });
  expect(data.downstream).toEqual([]);
  const latest = await workItem.update({
    id: delayed.id,
    expectedVersion: later.version,
    plannedDue: '2026-12-23',
    reason: '再次延期',
  });
  await workItem.update({
    id: delayed.id,
    expectedVersion: latest.version,
    plannedDue: '2026-12-22',
    reason: '提前完成计划',
  });
  expect(
    (await f.load()).data.upstream.map((row) => row.upstream.id),
  ).not.toContain(delayed.id);
});

test('counterparts in an outbound-disabled project are opaque and counted as excluded', async () => {
  const f = await fixture();
  const peerOwner = await makeUser(f.db, { displayName: '虚构保密负责人' });
  const other = await makeProject(f.db, {
    rootOwnerId: peerOwner.userId,
    externalAiAllowed: false,
  });
  const own = await f.item();
  const peer = await f.item({ scopeId: other.id, ownerId: peerOwner.userId });
  await f.dependency(own.id, peer.id);
  const mixed = await f.risk(
    { title: '虚构混合事项' },
    { workItemId: own.id },
    { workItemId: peer.id },
  );
  await f.record({
    workItemId: own.id,
    riskItemId: mixed.id,
    doneText: '虚构混合正文',
  });
  const result = await f.load();
  expect(result.data.downstream).toEqual([
    {
      upstreamItemId: own.id,
      downstream: { id: peer.id, title: OPAQUE_COUNTERPART },
    },
  ]);
  expect(result.excludedScopeCount).toBe(1);
  for (const text of [
    peer.title,
    other.name,
    other.id,
    '虚构保密负责人',
    '虚构混合事项',
    '虚构混合正文',
  ])
    expect(JSON.stringify(result.data)).not.toContain(text);
});

async function scanRun(
  scopeId: string,
  sourceIds: string[],
  scanDate = date,
  startedAt = now,
) {
  const [run] = await testAgentDb()
    .insert(agentRuns)
    .values({
      taskName: 'ai_risk_scan',
      feature: 'risk_assist',
      status: 'succeeded',
      params: { scopeId, date: scanDate },
      sourceIds,
      startedAt,
      finishedAt: startedAt,
      promptVersion: 'risk-scan-v1',
    })
    .returning({ id: agentRuns.id });
  if (!run) throw new Error('未创建测试扫描运行');
  return run.id;
}

test('pending, deferred and recently rejected candidates of the scope are given as titles; rejections older than 14 days are not', async () => {
  const f = await fixture();
  const other = await makeProject(f.db, { rootOwnerId: f.ownerId });
  const base = {
    kind: 'risk_candidate' as const,
    subjectType: 'scope',
    subjectId: f.scope.id,
    evidenceIds: [],
    runId: await scanRun(f.scope.id, [f.scope.id]),
  };
  const cutoff = new Date(now.getTime() - 14 * 86400000);
  await testAgentDb()
    .insert(agentSuggestions)
    .values([
      { ...base, content: { title: '待审', detail: '多余字段' } },
      { ...base, runId: null, content: { title: '缺少生成运行' } },
      { ...base, subjectId: other.id, content: { title: '其他范围' } },
      { ...base, kind: 'asset_candidate', content: { title: '其他类型' } },
    ]);
  for (const [title, decidedAt] of [
    ['近期', cutoff],
    ['过期', new Date(cutoff.getTime() - 1)],
    ['扫描时尚未驳回', new Date(now.getTime() + 1)],
  ] as const) {
    const [candidate] = await testAgentDb()
      .insert(agentSuggestions)
      .values({ ...base, content: { title } })
      .returning({ id: agentSuggestions.id });
    if (!candidate) throw new Error('未创建测试候选');
    await f.db
      .update(agentSuggestions)
      .set({
        status: 'rejected',
        decidedBy: f.ownerId,
        decidedAt,
        reason: '虚构原因',
      })
      .where(eq(agentSuggestions.id, candidate.id));
  }
  for (const [title, deferUntil] of [
    ['暂缓未到期', '2026-12-08'],
    ['暂缓已到期', date],
  ] as const) {
    const [candidate] = await testAgentDb()
      .insert(agentSuggestions)
      .values({ ...base, content: { title } })
      .returning({ id: agentSuggestions.id });
    expect.assert(candidate);
    await f.db
      .update(agentSuggestions)
      .set({ status: 'deferred', deferUntil })
      .where(eq(agentSuggestions.id, candidate.id));
  }
  const { pendingTitles, rejected } = (await f.load()).data.existing;
  expect(pendingTitles.sort()).toEqual(['待审', '暂缓已到期', '暂缓未到期']);
  expect(rejected).toEqual([{ title: '近期', reason: '虚构原因' }]);
});

test('old candidate titles and rejection reasons follow current outbound settings for evidence and affected sources', async () => {
  const f = await fixture();
  const peerOwner = await makeUser(f.db);
  const project = await makeProject(f.db, { rootOwnerId: peerOwner.userId });
  const own = await f.item();
  const peer = await f.item({ scopeId: project.id, ownerId: peerOwner.userId });
  await f.dependency(own.id, peer.id);
  const mixed = await f.risk(
    {},
    { workItemId: own.id },
    { workItemId: peer.id },
  );
  const record = await f.record({ scopeId: f.scope.id, riskItemId: mixed.id });
  const title = `虚构影响：${peer.title}`;
  const base = {
    kind: 'risk_candidate' as const,
    subjectType: 'scope',
    subjectId: f.scope.id,
    runId: await scanRun(f.scope.id, [
      f.scope.id,
      own.id,
      peer.id,
      mixed.id,
      record.id,
    ]),
  };
  const [rejected] = await testAgentDb()
    .insert(agentSuggestions)
    .values({
      ...base,
      evidenceIds: [record.id],
      content: { title: '旧驳回' },
    })
    .returning({ id: agentSuggestions.id });
  if (!rejected) throw new Error('未创建测试候选');
  await f.db
    .update(agentSuggestions)
    .set({
      status: 'rejected',
      decidedBy: f.ownerId,
      decidedAt: now,
      reason: peer.title,
    })
    .where(eq(agentSuggestions.id, rejected.id));
  await testAgentDb()
    .insert(agentSuggestions)
    .values([
      {
        ...base,
        evidenceIds: [own.id],
        content: { title, affectedIds: [peer.id] },
      },
      { ...base, evidenceIds: [mixed.id], content: { title: '混合事项依据' } },
      {
        ...base,
        runId: await scanRun(f.scope.id, [f.scope.id, own.id]),
        evidenceIds: [own.id],
        content: { title: '安全候选', affectedIds: [own.id] },
      },
    ]);
  const before = await f.load();
  expect(before.data.existing.pendingTitles.sort()).toEqual(
    [title, '混合事项依据', '安全候选'].sort(),
  );
  expect(before.data.existing.rejected).toEqual([
    { title: '旧驳回', reason: peer.title },
  ]);
  await f.db
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, project.id));
  const after = await f.load();
  expect(JSON.stringify(after.data)).not.toContain(peer.title);
  expect(after.data.existing).toEqual({
    pendingTitles: ['安全候选'],
    rejected: [],
  });
  expect(after.excludedScopeCount).toBe(1);
});

test('candidate text follows the generating scan sources even when it cites only the local downstream', async () => {
  const f = await fixture();
  const peerOwner = await makeUser(f.db);
  const upstreamScope = await makeProject(f.db, {
    rootOwnerId: peerOwner.userId,
  });
  const upstream = await f.item({
    scopeId: upstreamScope.id,
    ownerId: peerOwner.userId,
    title: '虚构上游甲',
    plannedDue: '2026-12-01',
  });
  const downstream = await f.item();
  const record = await f.record({ workItemId: downstream.id });
  await f.dependency(upstream.id, downstream.id);
  const scan = await f.load();
  expect(scan.sourceIds).toContain(upstream.id);
  const runId = await scanRun(f.scope.id, scan.sourceIds);
  const title = `${upstream.title}延期影响本地交付`;
  const base = {
    kind: 'risk_candidate' as const,
    subjectType: 'scope',
    subjectId: f.scope.id,
    runId,
    evidenceIds: [record.id],
  };
  const [rejected] = await testAgentDb()
    .insert(agentSuggestions)
    .values([
      {
        ...base,
        content: { title: '已复核的候选', affectedIds: [downstream.id] },
      },
      { ...base, content: { title, affectedIds: [downstream.id] } },
    ])
    .returning({ id: agentSuggestions.id });
  if (!rejected) throw new Error('未创建测试候选');
  await f.db
    .update(agentSuggestions)
    .set({
      status: 'rejected',
      decidedAt: now,
      decidedBy: f.ownerId,
      reason: upstream.title,
    })
    .where(eq(agentSuggestions.id, rejected.id));
  expect((await f.load()).data.existing).toEqual({
    pendingTitles: [title],
    rejected: [{ title: '已复核的候选', reason: upstream.title }],
  });
  await f.db
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, upstreamScope.id));
  const { data } = await f.load();
  expect(JSON.stringify(data)).not.toContain(upstream.title);
  expect(data.existing).toEqual({ pendingTitles: [], rejected: [] });
});

test('old candidate is omitted as a whole when one evidence source becomes unreadable', async () => {
  const f = await fixture();
  const reader = await makeUser(f.db);
  const other = await makeProject(f.db, { rootOwnerId: f.ownerId });
  const privateItem = await f.item({
    scopeId: other.id,
    ownerId: reader.userId,
  });
  const own = await f.item();
  await testAgentDb()
    .insert(agentSuggestions)
    .values({
      kind: 'risk_candidate',
      subjectType: 'scope',
      subjectId: f.scope.id,
      runId: await scanRun(f.scope.id, [f.scope.id, own.id, privateItem.id]),
      evidenceIds: [own.id, privateItem.id],
      content: { title: '跨来源旧结论', affectedIds: [] },
    });
  expect((await f.load()).data.existing.pendingTitles).toEqual([
    '跨来源旧结论',
  ]);
  await f.db
    .update(scopes)
    .set({ rootOwnerId: reader.userId })
    .where(eq(scopes.id, other.id));
  expect((await f.load()).data.existing.pendingTitles).toEqual([]);
});

test('outbound-excluded milestone risks appear in neither the list nor the counts', async () => {
  const f = await fixture();
  const other = await makeProject(f.db, {
    rootOwnerId: f.ownerId,
    externalAiAllowed: false,
  });
  const milestone = await f.item({
    type: 'milestone',
    plannedDue: date,
    acceptanceOwnerId: f.ownerId,
  });
  const target = { workItemId: milestone.id };
  await f.risk(
    { blocksClosure: true, judgedBy: f.ownerId, judgedAt: now },
    target,
    { scopeId: other.id },
  );
  await f.risk({}, target, { scopeId: other.id });
  const visible = await f.risk({}, target);
  const { data } = await f.load();
  expect(data.risks.map((r) => r.id)).toEqual([visible.id]);
  expect(data.dueItems[0]?.milestone).toEqual({
    unmetConditions: 0,
    undecidedRisks: 1,
    blockingRisks: 0,
  });
});

async function saveScan(
  scopeId: string,
  scannedAt: Date,
  dueKeys: string[] = [],
  scanDate = date,
) {
  const db = testAgentDb();
  const runId = await scanRun(scopeId, [scopeId], scanDate, scannedAt);
  const values = { scopeId, scannedAt, dueKeys, runId };
  await db
    .insert(riskScanStates)
    .values(values)
    .onConflictDoUpdate({ target: riskScanStates.scopeId, set: values });
}

test.each([
  ['Monday morning', '2026-12-07T08:45:00+08:00'],
  ['Tuesday after midnight', '2026-12-08T00:10:00+08:00'],
])(
  'Monday record first enters the Tuesday window when the Monday job runs on %s',
  async (_label, startedAt) => {
    const f = await fixture();
    const mondayScan = new Date(startedAt);
    const tuesdayScan = new Date('2026-12-08T08:45:00+08:00');
    const submitted = new Date('2026-12-07T08:00:00+08:00');
    const record = await f.record({
      scopeId: f.scope.id,
      workDate: date,
      submittedAt: submitted,
      updatedAt: submitted,
    });
    const monday = await f.load(mondayScan);
    expect(monday.skipReason).toBeUndefined();
    expect(monday.data.records).toEqual([]);
    await saveScan(f.scope.id, mondayScan);
    expect((await f.load(mondayScan)).skipReason).toBe('no_changes');
    const tuesday = await loadScanInput(
      f.db,
      f.scope.id,
      '2026-12-08',
      tuesdayScan,
    );
    expect(tuesday.skipReason).toBeUndefined();
    expect(tuesday.data.records.map((r) => [r.id, r.newest])).toEqual([
      [record.id, true],
    ]);
    await saveScan(f.scope.id, tuesdayScan, [], '2026-12-08');
    expect(
      (await loadScanInput(f.db, f.scope.id, '2026-12-09')).skipReason,
    ).toBe('no_changes');
  },
);

test('delaying a cross-project upstream after a successful downstream scan triggers a new scan', async () => {
  const f = await fixture();
  const other = await makeProject(f.db, { rootOwnerId: f.ownerId });
  const watermark = new Date(Date.now() - 60_000);
  const own = await f.item({ updatedAt: watermark });
  const peer = await f.item({
    scopeId: other.id,
    plannedDue: '2026-12-21',
    updatedAt: watermark,
  });
  const [edge] = await f.db
    .insert(dependencies)
    .values({
      upstreamId: peer.id,
      downstreamId: own.id,
      createdBy: f.ownerId,
      updatedAt: watermark,
    })
    .returning();
  if (!edge) throw new Error('未创建测试依赖');
  const first = await f.load();
  expect(first.skipReason).toBeUndefined();
  expect(first.data.upstream).toEqual([]);
  await saveScan(f.scope.id, watermark, dueKeysOf(first.data));
  expect((await f.load()).skipReason).toBe('no_changes');
  await callerFor(f.db, f.root).workItem.update({
    id: peer.id,
    expectedVersion: peer.version,
    plannedDue: '2026-12-22',
    reason: '虚构排期顺延',
  });
  const [unchanged] = await f.db
    .select({ updatedAt: dependencies.updatedAt })
    .from(dependencies)
    .where(eq(dependencies.id, edge.id));
  expect(unchanged?.updatedAt).toEqual(watermark);
  const second = await f.load();
  expect(second.skipReason).toBeUndefined();
  expect(second.data.upstream.map((row) => row.upstream.id)).toEqual([peer.id]);
  await saveScan(f.scope.id, new Date(), dueKeysOf(second.data));
  expect((await f.load()).skipReason).toBe('no_changes');
});

async function sourceFixture() {
  const f = await fixture();
  const due = await f.item({ plannedDue: date });
  const fromRecord = await f.item();
  const fromRisk = await f.item();
  const fromDependency = await f.item();
  await f.item();
  const rec = await f.record({ workItemId: fromRecord.id });
  const risk = await f.risk(
    { status: 'deferred', deferredUntil: date, deferredFrom: 'open' },
    { workItemId: fromRisk.id },
  );
  const { releaseItem } = await f.ref(true);
  const other = await makeProject(f.db, { rootOwnerId: f.ownerId });
  const peer = await f.item({ scopeId: other.id });
  await f.dependency(fromDependency.id, peer.id);
  return {
    result: await f.load(),
    scope: f.scope.id,
    own: [due.id, fromRecord.id, fromRisk.id, fromDependency.id],
    others: [peer.id, releaseItem.id],
    recordsAndRisks: [rec.id, risk.id],
  };
}

test('sourceIds hold the scope, own sources, referenced items and counterparts only', async () => {
  const { result, scope, own, others, recordsAndRisks } = await sourceFixture();
  expect(new Set(result.data.items.map((i) => i.id))).toEqual(
    new Set(own.slice(1)),
  );
  expect(result.data.risks[0]).toMatchObject({
    workItemIds: [own[2]],
    deferredUntil: date,
  });
  expect(scanSourceSets(result.data)).toEqual({
    evidence: new Set([...own, ...recordsAndRisks]),
    ownItems: new Set(own),
    affectable: new Set([...own, ...others]),
  });
  expect(result.sourceIds.sort()).toEqual(
    [scope, ...own, ...others, ...recordsAndRisks].sort(),
  );
});

test('every identifier field in scan data belongs to sourceIds before alias mapping', async () => {
  const { result } = await sourceFixture();
  const ids = new Set<string>();
  mapIdFields(result.data, (id) => {
    ids.add(id);
    return id;
  });
  expect(ids).toEqual(new Set(result.sourceIds));
});

test('skips with scope_inactive, scope_external_disabled or quota_exhausted', async () => {
  const f = await fixture();
  const instant = new Date('2030-01-01T08:00:00+08:00');
  await testAgentDb().insert(agentRuns).values({
    taskName: 'ai_risk_scan',
    feature: 'risk_assist',
    status: 'succeeded',
    params: {},
    promptVersion: 'risk-scan-v1',
    startedAt: instant,
    finishedAt: instant,
    inputTokens: 5000000,
  });
  for (const [status, externalAiAllowed, reason] of [
    ['draft', false, 'scope_inactive'],
    ['active', false, 'scope_external_disabled'],
    ['active', true, 'quota_exhausted'],
  ] as const) {
    await f.db
      .update(scopes)
      .set({ status, externalAiAllowed })
      .where(eq(scopes.id, f.scope.id));
    expect((await f.load(instant)).skipReason).toBe(reason);
  }
});

test('scanChanged: no prior state, new record, changed risk, changed dependency, item newly due or newly overdue', async () => {
  const f = await fixture();
  const own = await f.item({ plannedDue: '2026-12-06' });
  const future = await f.item({ plannedDue: '2026-12-15' });
  const other = await makeProject(f.db, { rootOwnerId: f.ownerId });
  const peer = await f.item({ scopeId: other.id });
  const peer2 = await f.item({ scopeId: other.id });
  const incoming = await f.dependency(peer.id, own.id);
  const outgoing = await f.dependency(own.id, peer2.id);
  const unrelated = await f.dependency(peer.id, peer2.id);
  const risk = await f.risk({}, { workItemId: own.id });
  const [run] = await testAgentDb()
    .insert(agentRuns)
    .values({
      taskName: 'ai_risk_scan',
      feature: 'risk_assist',
      status: 'succeeded',
      params: {},
      promptVersion: 'risk-scan-v1',
    })
    .returning();
  const keys = [`${own.id}:overdue`];
  const changed = (dueKeys = keys) => scanChanged(f.db, f.scope.id, dueKeys);
  expect(await changed()).toBe(true);
  // 固定水位，避免墙钟、PG 微秒和 JS 毫秒之间的竞争。
  const watermark = new Date('2090-01-01T00:00:00Z');
  const newer = new Date(watermark.getTime() + 1);
  if (!run) throw new Error('未创建测试扫描运行');
  await testAgentDb().insert(riskScanStates).values({
    scopeId: f.scope.id,
    dueKeys: keys,
    scannedAt: watermark,
    runId: run.id,
  });
  expect(await changed()).toBe(false);
  expect((await f.load()).skipReason).toBe('no_changes');
  const nextDay = await loadScanInput(f.db, f.scope.id, '2026-12-08', now);
  expect(nextDay.skipReason).toBeUndefined();
  expect(dueKeysOf(nextDay.data)).toContain(`${future.id}:due`);
  await testAgentDb()
    .update(riskScanStates)
    .set({ dueKeys: [`${own.id}:due`] })
    .where(eq(riskScanStates.scopeId, f.scope.id));
  expect(await changed()).toBe(true);
  await testAgentDb()
    .update(riskScanStates)
    .set({ dueKeys: keys })
    .where(eq(riskScanStates.scopeId, f.scope.id));
  await f.db
    .update(dependencies)
    .set({ updatedAt: newer })
    .where(eq(dependencies.id, unrelated.id));
  for (const edge of [incoming, outgoing]) {
    expect(await changed()).toBe(false);
    await f.db
      .update(dependencies)
      .set({ updatedAt: newer })
      .where(eq(dependencies.id, edge.id));
    expect(await changed()).toBe(true);
    await f.db
      .update(dependencies)
      .set({ updatedAt: watermark })
      .where(eq(dependencies.id, edge.id));
  }
  await f.db
    .update(riskItems)
    .set({ updatedAt: newer })
    .where(eq(riskItems.id, risk.id));
  expect(await changed()).toBe(true);
  await f.db
    .update(riskItems)
    .set({ updatedAt: watermark })
    .where(eq(riskItems.id, risk.id));
  expect(await changed()).toBe(false);
  await f.db
    .update(workItems)
    .set({ updatedAt: newer })
    .where(eq(workItems.id, own.id));
  expect(await changed()).toBe(true);
  await f.db
    .update(workItems)
    .set({ updatedAt: watermark })
    .where(eq(workItems.id, own.id));
  expect(await changed()).toBe(false);
  await f.record({ scopeId: f.scope.id, updatedAt: newer });
  expect(await changed()).toBe(true);
});
