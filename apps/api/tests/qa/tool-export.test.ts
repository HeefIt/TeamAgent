import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import {
  isWorkday,
  previousWorkday,
  todayInShanghai,
  weekStart,
} from '../../src/core/calendar.js';
import {
  acceptanceRecords,
  assetReviews,
  assets,
  type ConditionResult,
  capabilities,
  capabilityEvidence,
  comments,
  deliveryOutstandingItems,
  dependencies,
  domains,
  groups,
  projectDeliveries,
  projectItemRefs,
  projectReleaseLinks,
  releasePublications,
  revisionReviews,
  revisions,
  riskItemLinks,
  riskItems,
  scopeMembers,
  scopes,
  userDomains,
  users,
  userUnavailability,
  weeklyPlanItems,
  workRecords,
} from '../../src/db/schema.js';
import {
  createAliasMap,
  executeQaTool,
  qaToolSpecs,
} from '../../src/modules/qa/tools/registry.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import {
  makeProject,
  makeRelease,
  makeUser,
  makeWorkItem,
} from '../helpers/factory.js';

const marker = (relation: string) => `虚构禁发【${relation}】`;
async function fixture() {
  const db = testDb();
  const today = todayInShanghai();
  const date = (await isWorkday(db, today))
    ? today
    : await previousWorkday(db, today);
  const week = weekStart(date);
  // 成员档案和组长待办按“今天”取数，和显式传日期的汇总共用同一业务日。
  const fixtureTime = new Date(`${date}T12:00:00+08:00`);
  vi.useFakeTimers({ toFake: ['Date'], now: fixtureTime });
  const actor = await makeUser(db, {
    roles: ['team_manager'],
    mustChangePassword: false,
  });
  const ownerId = actor.userId;
  // 修订、评审和验收的数据库默认时间独立于 Vitest 时钟。
  async function seedRevision(
    deliverableId: string,
    label: string,
    sourceRevisionId?: string,
  ) {
    const [row] = await db
      .insert(revisions)
      .values({
        deliverableId,
        label,
        sourceRevisionId,
        kind: 'physical',
        verifyState: 'unverified',
        submittedBy: ownerId,
        submittedAt: fixtureTime,
      })
      .returning({ id: revisions.id });
    expect.assert(row);
    return row;
  }
  async function seedAcceptance(
    revisionId: string,
    findings: string,
    conditionResults: ConditionResult[],
  ) {
    await db.insert(revisionReviews).values({
      revisionId,
      startedBy: ownerId,
      startedAt: fixtureTime,
    });
    await db.insert(acceptanceRecords).values({
      revisionId,
      actorId: ownerId,
      actingAs: 'acceptance_owner',
      conclusion: 'pass',
      conditionResults,
      findings,
      createdAt: fixtureTime,
    });
  }
  const [group] = await db
    .insert(groups)
    .values({ name: '虚构样品组', leaderId: ownerId })
    .returning();
  expect.assert(group);
  await db
    .update(users)
    .set({ groupId: group.id })
    .where(eq(users.id, ownerId));
  const api = callerFor(db, actor);
  const author = await makeUser(db, { mustChangePassword: false });
  const [domain] = await db
    .insert(domains)
    .values({ name: '虚构领域' })
    .returning();
  expect.assert(domain);
  await db
    .insert(userDomains)
    .values({ userId: ownerId, domainId: domain.id, isPrimary: true });
  const open = await makeProject(db, {
    name: '虚构公开项目',
    rootOwnerId: ownerId,
  });
  const closed = await makeProject(db, {
    name: marker('项目'),
    rootOwnerId: ownerId,
    isExternal: true,
  });
  const business = await makeUser(db, {
    roles: ['business'],
    mustChangePassword: false,
  });
  const release = await makeRelease(db, { rootOwnerId: ownerId });
  const parent = await makeWorkItem(db, {
    scopeId: release.id,
    ownerId,
    title: marker('父项'),
  });
  const child = await api.workItem.create({
    scopeId: release.id,
    ownerId,
    type: 'task',
    parentId: parent.id,
    title: '虚构子任务',
    collaboratorIds: [author.userId],
    resourceNeeds: [{ kind: '样品', description: '虚构需求' }],
  });
  const milestone = await makeWorkItem(db, {
    scopeId: release.id,
    ownerId,
    type: 'milestone',
    title: '虚构节点',
    acceptanceOwnerId: ownerId,
    plannedDue: date,
  });
  const deliverable = await makeWorkItem(db, {
    scopeId: release.id,
    parentId: milestone.id,
    ownerId,
    type: 'deliverable',
    title: marker('交付物'),
  });
  await db
    .insert(projectReleaseLinks)
    .values({ projectId: closed.id, releaseId: release.id });
  await db.insert(projectItemRefs).values(
    [parent, deliverable].map((r) => ({
      projectId: closed.id,
      workItemId: r.id,
    })),
  );
  const task = await makeWorkItem(db, {
    scopeId: closed.id,
    ownerId,
    title: marker('上游任务'),
    needsRecheck: true,
    plannedDue: date,
  });
  await db.insert(dependencies).values({
    upstreamId: task.id,
    downstreamId: child.id,
    createdBy: ownerId,
  });
  const [risk] = await db
    .insert(riskItems)
    .values({
      kind: 'issue',
      handlerId: ownerId,
      title: marker('问题'),
      createdAt: fixtureTime,
    })
    .returning();
  expect.assert(risk);
  await db
    .insert(riskItemLinks)
    .values(
      [child, task].map((r) => ({ riskItemId: risk.id, workItemId: r.id })),
    );
  await db.insert(comments).values({
    riskItemId: risk.id,
    text: marker('问题留言'),
    authorId: ownerId,
  });
  const [record] = await db
    .insert(workRecords)
    .values({
      workItemId: child.id,
      riskItemId: risk.id,
      ownerId,
      createdBy: ownerId,
      updatedBy: ownerId,
      workDate: date,
      submittedAt: fixtureTime,
      doneText: marker('日报'),
      helpText: marker('日报求助'),
    })
    .returning();
  expect.assert(record);
  await db.insert(comments).values({
    workRecordId: record.id,
    authorId: ownerId,
    text: marker('日报留言'),
  });
  await db.insert(weeklyPlanItems).values({
    workItemId: task.id,
    ownerId,
    weekStart: week,
    detail: marker('周计划'),
  });
  await db.insert(userUnavailability).values({
    userId: ownerId,
    startDate: date,
    endDate: date,
    kind: '请假',
    note: '虚构请假',
  });
  const rev = await seedRevision(deliverable.id, marker('修订'));
  const [delivery] = await db
    .insert(projectDeliveries)
    .values({
      projectId: open.id,
      kind: 'partial',
      deliveredItems: [
        {
          deliverableId: deliverable.id,
          revisionId: rev.id,
          deliverableTitle: marker('交付清单'),
          revisionLabel: marker('交付标签'),
        },
      ],
      warnings: [],
      warningItemIds: [],
      actorId: ownerId,
      actingAs: 'root_owner',
      customerConclusion: '虚构结论',
    })
    .returning();
  expect.assert(delivery);
  await db.insert(deliveryOutstandingItems).values({
    projectId: open.id,
    createdByDeliveryId: delivery.id,
    ownerId,
    text: '虚构遗留项',
    plan: '虚构安排',
  });
  const check = await api.condition.create({
    scopeId: release.id,
    workItemId: deliverable.id,
    kind: 'deliverable',
    text: marker('验收条件'),
  });
  await seedAcceptance(rev.id, marker('验收记录'), [
    { conditionVersionId: check.currentVersionId, result: 'met' },
  ]);
  const condition = await api.condition.create({
    scopeId: release.id,
    workItemId: null,
    kind: 'release',
    text: '虚构发布条件',
  });
  await db.insert(releasePublications).values({
    releaseId: release.id,
    actorId: ownerId,
    actingAs: 'root_owner',
    note: '虚构发布',
    conditionResults: [
      {
        conditionVersionId: condition.currentVersionId,
        versionNo: 1,
        text: '虚构发布条件',
        result: 'met',
      },
    ],
  });
  const [cap] = await db
    .insert(capabilities)
    .values({
      userId: ownerId,
      name: marker('能力证据'),
      scopeText: '虚构能力范围',
      experienceText: '虚构经验',
      independentScope: '虚构独立范围',
      limitsText: '虚构限制',
      status: 'independent',
      lastVerifiedAt: new Date(),
      confirmedAt: new Date(),
      confirmedBy: ownerId,
    })
    .returning();
  expect.assert(cap);
  await db.insert(capabilityEvidence).values({
    capabilityId: cap.id,
    sourceKind: 'work_record',
    sourceId: record.id,
  });
  const [asset] = await db
    .insert(assets)
    .values({
      name: marker('资产来源'),
      category: '方案',
      purpose: '虚构用途',
      scenarios: '虚构场景',
      ownerId,
      sourceScopeId: open.id,
      sourceWorkItemId: task.id,
    })
    .returning();
  expect.assert(asset);
  await db.insert(assetReviews).values({
    assetId: asset.id,
    reviewerId: ownerId,
    toStatus: 'recorded',
    note: marker('资产评审'),
  });
  await api.event.create({
    title: '虚构样品会',
    participantUserIds: [ownerId],
    startDate: date,
    startTime: '09:00',
    endTime: '10:00',
  });

  const memo = await callerFor(db, author).memo.create({
    kind: 'long_term',
    text: '虚构备忘',
    mentionUserIds: [ownerId],
  });
  await db
    .insert(comments)
    .values({ memoId: memo.id, authorId: ownerId, text: '虚构留言' });
  const node = await makeWorkItem(db, {
    scopeId: closed.id,
    ownerId,
    type: 'milestone',
    title: marker('基线节点'),
    acceptanceOwnerId: ownerId,
    plannedDue: date,
  });
  await makeWorkItem(db, {
    scopeId: closed.id,
    parentId: node.id,
    ownerId,
    type: 'deliverable',
    title: marker('基线交付物'),
  });
  async function target(scope: typeof open, restricted: boolean) {
    const version = await api.baseline.confirm({
      scopeId: scope.id,
      expectedVersion: scope.version,
      externalItemIds: [],
      externalCommitments: [
        {
          customer: '虚构客户',
          text: restricted ? marker('基线承诺') : '虚构承诺',
          dueDate: null,
        },
      ],
      resources: [
        {
          workItemId: null,
          text: restricted ? marker('基线资源') : '虚构资源',
        },
      ],
    });
    const base = await api.baseline.version({ versionId: version.id });
    return {
      scopeId: scope.id,
      draft: {
        ...base.content,
        goal: restricted ? marker('变更目标') : '虚构调整',
      },
    };
  }
  const change = await api.changeRequest.submit({
    title: marker('变更标题'),
    reason: marker('变更原因'),
    impact: marker('变更影响'),
    marksExternal: false,
    payload: {
      targets: [await target(open, false), await target(closed, true)],
      moves: [],
      outstandingRemovals: [],
    },
  });
  const openMilestone = await makeWorkItem(db, {
    scopeId: open.id,
    ownerId,
    type: 'milestone',
    title: '虚构公开节点',
    acceptanceOwnerId: ownerId,
    plannedDue: date,
  });
  const openDeliverable = await makeWorkItem(db, {
    scopeId: open.id,
    parentId: openMilestone.id,
    ownerId,
    type: 'deliverable',
    title: '虚构可外发交付物',
  });
  await db
    .insert(projectReleaseLinks)
    .values({ projectId: open.id, releaseId: release.id });
  const reference = await seedRevision(
    openDeliverable.id,
    marker('引用修订'),
    rev.id,
  );
  await seedAcceptance(reference.id, marker('引用修订验收记录'), []);
  const openRequest = await api.milestone.requestClose({
    milestoneId: openMilestone.id,
  });
  await api.milestone.decideClose({
    requestId: openRequest.id,
    snapshotHash: openRequest.snapshotHash,
    decision: 'confirm',
    conditionResults: [],
  });
  await db.insert(projectDeliveries).values({
    projectId: open.id,
    actorId: ownerId,
    actingAs: 'root_owner',
    kind: 'partial',
    warnings: [],
    warningItemIds: [],
    customerConclusion: '虚构结论',
    deliveredItems: [
      {
        deliverableId: openDeliverable.id,
        deliverableTitle: openDeliverable.title,
        revisionId: reference.id,
        revisionLabel: marker('引用修订'),
      },
    ],
  });
  await db.insert(dependencies).values({
    upstreamId: openDeliverable.id,
    downstreamId: child.id,
    createdBy: ownerId,
    kind: 'acceptance',
    state: 'met',
    metRevisionId: reference.id,
  });
  const pending = await makeWorkItem(db, {
    scopeId: open.id,
    type: 'deliverable',
    ownerId,
  });
  await seedRevision(pending.id, marker('待验收引用'), rev.id);
  const reader = await makeUser(db, { mustChangePassword: false });
  await db
    .insert(scopeMembers)
    .values({ scopeId: open.id, userId: reader.userId });
  const request = await api.milestone.requestClose({
    milestoneId: milestone.id,
  });
  await api.milestone.decideClose({
    requestId: request.id,
    snapshotHash: request.snapshotHash,
    decision: 'confirm',
    conditionResults: [],
  });
  const {
    history: [closure],
  } = await api.milestone.closeStatus({ milestoneId: milestone.id });
  expect.assert(closure);
  await db.insert(riskItemLinks).values({
    riskItemId: risk.id,
    scopeId: closed.id,
    milestoneClosureId: closure.id,
  });
  const aliases = createAliasMap(),
    id = aliases.toAlias;
  const cases: {
    tool: string;
    action: string;
    args: Record<string, unknown>;
    touches: boolean;
    markers: string[];
  }[] = [];
  function add(
    tool: string,
    action: string,
    args: Record<string, unknown>,
    touches: boolean,
    ...markers: string[]
  ) {
    cases.push({
      tool,
      action,
      args: action ? { action, ...args } : args,
      touches,
      markers,
    });
  }
  add('search', '', { keyword: '虚构' }, true, '项目', '问题', '上游任务');
  add(
    'workload',
    '',
    { userIds: [id(ownerId)], until: date },
    true,
    '上游任务',
  );
  add('scope', 'list', {}, true, '项目');
  add('scope', 'get', { id: id(closed.id) }, true, '项目');
  add('scope', 'items', { id: id(release.id) }, true, '父项', '交付物');
  add('people', 'listUsers', {}, false);
  for (const [section, touches] of [
    ['member', false],
    ['projects', true],
    ['tasks', true],
    ['availability', false],
    ['records', true],
    ['weekPlan', true],
  ] as const)
    add('people', 'memberProfile', { userId: id(ownerId), section }, touches);
  add('work_item', 'get', { id: id(child.id) }, true, '上游任务', '引用修订');
  add('work_item', 'tree', { scopeId: id(release.id) }, true, '父项');
  add('work_item', 'mine', {}, true, '上游任务');
  add('work_item', 'history', { id: id(child.id) }, true);
  add(
    'work_item',
    'listFor',
    { workItemId: id(child.id) },
    true,
    '上游任务',
    '引用修订',
  );
  add(
    'work_item',
    'conditions',
    { workItemId: id(deliverable.id) },
    true,
    '验收条件',
  );
  add('work_item', 'conditions', { releaseId: id(release.id) }, false);
  add('records', 'list', {}, true, '日报');
  add('records', 'getDay', { recordId: id(record.id) }, true, '日报留言');
  add(
    'records',
    'listWeek',
    { weekStart: week, ownerId: id(ownerId) },
    true,
    '周计划',
  );
  add('records', 'listMine', { weekStart: week }, true, '周计划');
  add('risks', 'list', {}, true, '问题');
  add('risks', 'get', { id: id(risk.id) }, true, '问题', '问题留言');
  add(
    'delivery',
    'closeStatus',
    { milestoneId: id(milestone.id) },
    true,
    '交付物',
  );
  add(
    'delivery',
    'get',
    { deliverableId: id(deliverable.id) },
    true,
    '修订',
    '验收记录',
  );
  add(
    'delivery',
    'closeStatus',
    { milestoneId: id(openMilestone.id) },
    true,
    '引用修订',
  );
  add(
    'delivery',
    'listForProject',
    { projectId: id(open.id) },
    true,
    '交付清单',
    '交付标签',
    '引用修订',
  );
  add('delivery', 'publications', { releaseId: id(release.id) }, false);
  add(
    'baseline',
    'current',
    { scopeId: id(closed.id) },
    true,
    '基线资源',
    '基线节点',
    '基线交付物',
    '基线承诺',
  );
  for (const action of ['versions', 'compare', 'listForScope'])
    add('baseline', action, { scopeId: id(closed.id) }, true);
  add('baseline', 'get', { id: id(change.id) }, true, '变更目标', '变更标题');
  for (const section of ['todos', 'tasks', 'weekPlan'])
    add('todos', 'my', { section }, true);
  for (const section of ['tasks', 'records', 'weekPlan'])
    add('todos', 'groupLead', { section, groupId: id(group.id) }, true);
  for (const action of ['scopeOwner', 'teamManager'])
    for (const section of ['pending', 'scopes', 'milestones', 'changes'])
      add('todos', action, { section }, true);
  add('calendar', 'listRange', { from: date, to: date }, false);
  add('calendar', 'list', {}, false);
  add('calendar', 'mentionsForMe', {}, false);
  add('calendar', 'comments', { id: id(memo.id) }, false);
  add('summary', 'forScope', { scopeId: id(closed.id), date }, true);
  add(
    'summary',
    'forScope',
    { scopeId: id(open.id), date },
    true,
    '引用修订',
    '待验收引用',
  );
  add(
    'summary',
    'forGroup',
    { groupId: id(group.id), date },
    true,
    '引用修订',
    '待验收引用',
  );
  add('summary', 'forTeam', { date }, true, '引用修订', '待验收引用');
  add('knowledge', 'search', { q: '虚构' }, true, '能力证据');
  add('knowledge', 'forUser', { userId: id(ownerId) }, true, '能力证据');
  add('knowledge', 'forGroup', { groupId: id(group.id) }, true, '能力证据');
  add('knowledge', 'list', {}, true, '资产来源');
  add('knowledge', 'get', { id: id(asset.id) }, true, '资产来源', '资产评审');
  return {
    cases,
    closed,
    parentAlias: id(parent.id),
    openProject: id(open.id),
    openDeliverable: id(openDeliverable.id),
    openDeliverableId: openDeliverable.id,
    pendingId: pending.id,
    openMilestone: id(openMilestone.id),
    readerId: reader.userId,
    milestone: id(milestone.id),
    basisItem: id(deliverable.id),
    run: (
      tool: string,
      args: unknown,
      askerId = tool === 'workload' ? business.userId : ownerId,
    ) =>
      executeQaTool(
        {
          db,
          askerId,
          aliases,
          excludedScopeIds: new Set(),
        },
        { name: tool, arguments: JSON.stringify(args), id: '测试' },
      ),
  };
}

// qaToolSpecs 直接从注册的 args 生成 JSON Schema。普通搜索没有 action，条件查询有两个同名选项。
function actions() {
  type Option = {
    properties?: { action?: { const?: string; enum?: string[] } };
  };
  return qaToolSpecs()
    .flatMap(({ name, parameters }) => {
      const schema = parameters as Option & {
        oneOf?: Option[];
        anyOf?: Option[];
      };
      return [
        ...new Set(
          (schema.oneOf ?? schema.anyOf ?? [schema]).flatMap((option) => {
            const action = option.properties?.action;
            return action?.enum ?? [action?.const ?? ''];
          }),
        ),
      ].map((action) => [name, action].filter(Boolean).join('.'));
    })
    .sort();
}
function collectKeys(value: unknown, found: Set<string>, path = '') {
  if (Array.isArray(value)) {
    for (const entry of value) collectKeys(entry, found, `${path}[]`);
  } else if (value && typeof value === 'object')
    for (const [key, child] of Object.entries(value)) {
      const next = path ? `${path}.${key}` : key;
      found.add(next);
      collectKeys(child, found, next);
    }
}
const manifestUrl = new URL('./tool-output-paths.json', import.meta.url);
const manifest = JSON.parse(readFileSync(manifestUrl, 'utf8')) as Record<
  string,
  string[]
>;
let f: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  f = await fixture();
});
afterAll(() => vi.useRealTimers());
const caseKey = (row: { tool: string; action: string }) =>
  [row.tool, row.action].filter(Boolean).join('.');
async function setExternalAllowed(allowed: boolean) {
  await testDb()
    .update(scopes)
    .set({ externalAiAllowed: allowed })
    .where(eq(scopes.id, f.closed.id));
}

test('delivery.get keeps an exportable deliverable but drops a revision from an external-disabled project', async () => {
  for (const allowed of [true, false]) {
    await setExternalAllowed(allowed);
    const out = await f.run('delivery', {
      action: 'get',
      deliverableId: f.openDeliverable,
    });
    expect(JSON.parse(out.content).rows).toMatchObject([
      {
        id: f.openDeliverable,
        revisions: allowed
          ? [{ records: [{ findings: marker('引用修订验收记录') }] }]
          : [],
      },
    ]);
  }
});

test('closeStatus history drops basis and linked risks from an external-disabled project', async () => {
  for (const allowed of [true, false]) {
    await setExternalAllowed(allowed);
    const out = await f.run('delivery', {
      action: 'closeStatus',
      milestoneId: f.milestone,
    });
    expect(JSON.parse(out.content).rows).toMatchObject([
      {
        id: f.milestone,
        entries: expect.arrayContaining([
          expect.objectContaining({
            section: 'history',
            basis: allowed
              ? [expect.objectContaining({ deliverableId: f.basisItem })]
              : [],
            linkedRisks: allowed
              ? [expect.objectContaining({ title: marker('问题') })]
              : [],
          }),
        ]),
      },
    ]);
  }
});

test('closeStatus keeps the parent and only exports revision and acceptance fields with their source', async () => {
  for (const allowed of [true, false]) {
    await setExternalAllowed(allowed);
    const out = await f.run('delivery', {
      action: 'closeStatus',
      milestoneId: f.openMilestone,
    });
    const entries = JSON.parse(out.content).rows[0].entries;
    const snapshot = entries.find(
      (r: { id?: string }) => r.id === f.openDeliverable,
    );
    const [basis] = entries.find(
      (r: { section?: string }) => r.section === 'history',
    ).basis;
    expect(snapshot).toMatchObject({
      id: f.openDeliverable,
      title: '虚构可外发交付物',
    });
    expect(basis).toMatchObject({ deliverableId: f.openDeliverable });
    if (allowed) {
      expect(snapshot.revisionLabel).toBe(marker('引用修订'));
      expect(basis.revisionId).toBe(snapshot.revisionId);
      expect(out.sourceScopes[f.openDeliverableId]).toContain(f.closed.id);
      expect(out.excludedScopeIds).toEqual([]);
    } else {
      expect(snapshot).not.toHaveProperty('revisionLabel');
      expect(snapshot).not.toHaveProperty('state');
      for (const row of [snapshot, basis]) {
        expect(row).not.toHaveProperty('revisionId');
        expect(row).not.toHaveProperty('recordId');
      }
      expect(out.excludedScopeIds).toEqual([f.closed.id]);
    }
  }
});

test('unreadable revision origins withhold the revision even when external calls are enabled', async () => {
  await setExternalAllowed(true);
  const out = await f.run(
    'delivery',
    { action: 'get', deliverableId: f.openDeliverable },
    f.readerId,
  );
  expect(JSON.parse(out.content).rows).toMatchObject([
    { id: f.openDeliverable, revisions: [] },
  ]);
});

test('project delivery retains the listed deliverable when its referenced revision is excluded', async () => {
  await setExternalAllowed(false);
  const out = await f.run('delivery', {
    action: 'listForProject',
    projectId: f.openProject,
  });
  const items = JSON.parse(out.content).rows.flatMap(
    (r: { deliveredItems?: unknown[] }) => r.deliveredItems ?? [],
  );
  expect(items).toEqual([
    {
      id: f.openDeliverable,
      type: 'deliverable',
      deliverableId: f.openDeliverable,
      deliverableTitle: '虚构可外发交付物',
    },
  ]);
  expect(out.sourceScopes[f.openDeliverableId]).not.toContain(f.closed.id);
  expect(out.excludedScopeIds).toEqual([f.closed.id]);
});

test('every declared tool action has an export fixture and a key-path contract', () => {
  expect([...new Set(f.cases.map(caseKey))].sort()).toEqual(actions());
  expect(Object.keys(manifest).sort()).toEqual(actions());
});
test.each(qaToolSpecs().map((tool) => tool.name))(
  '%s exports only allowed relations and preserves reviewed JSON paths',
  async (tool) => {
    const paths = new Map<string, Set<string>>();
    for (const allowed of [true, false]) {
      await setExternalAllowed(allowed);
      for (const row of f.cases.filter((row) => row.tool === tool)) {
        const key = caseKey(row),
          label = `${key} ${JSON.stringify(row.args)}`;
        const out = await f.run(tool, row.args);
        const body = JSON.parse(out.content);
        expect(body, label).toHaveProperty('rows');
        if (allowed) {
          expect(body.rows.length, label).toBeGreaterThan(0);
          for (const sentinel of row.markers)
            expect(out.content, label).toContain(marker(sentinel));
          if (row.touches)
            expect(
              [
                ...Object.values(out.sourceScopes).flat(),
                ...Object.values(
                  out.workloadRead?.occupiedItemScopes ?? {},
                ).flat(),
              ],
              label,
            ).toContain(f.closed.id);
          if (row.markers.includes('引用修订')) {
            expect(out.sourceScopes[f.openDeliverableId], label).toContain(
              f.closed.id,
            );
            if (tool === 'summary') {
              expect(out.sourceScopes[f.pendingId], label).toContain(
                f.closed.id,
              );
              expect(body.rows).toEqual(
                expect.arrayContaining(
                  [
                    'deliveries.submitted',
                    'deliveries.concluded',
                    'pending.acceptances',
                  ].map((section) =>
                    expect.objectContaining(
                      section === 'pending.acceptances'
                        ? { section, revisionLabel: marker('待验收引用') }
                        : { section, label: marker('引用修订') },
                    ),
                  ),
                ),
              );
            }
          }
        } else {
          expect(out.content, label).not.toContain('虚构禁发【');
          if (tool === 'work_item')
            expect(out.content, label).not.toContain(
              JSON.stringify(f.parentAlias),
            );
          expect(out.excludedScopeIds, label).toEqual(
            row.touches ? [f.closed.id] : [],
          );
        }
        const keys = paths.get(key) ?? new Set<string>();
        collectKeys(body, keys);
        paths.set(key, keys);
      }
    }
    for (const [key, keys] of paths)
      expect([...keys].sort(), key).toEqual(manifest[key]);
  },
);
