import { eq } from 'drizzle-orm';
import { beforeAll, expect, test, vi } from 'vitest';
import { agentRuns } from '../../src/core/agent/schema.js';
import type { Actor } from '../../src/core/authz.js';
import { agentSummaries } from '../../src/modules/aiSummary/schema.js';
import { assets } from '../../src/modules/assets/schema.js';
import {
  capabilities,
  capabilityEvidence,
} from '../../src/modules/capabilities/schema.js';
import { groups, users } from '../../src/modules/org/schema.js';
import { weeklyPlanItems } from '../../src/modules/plans/schema.js';
import {
  createAliasMap,
  executeQaTool,
  qaToolSpecs,
} from '../../src/modules/qa/tools/registry.js';
import { workRecords } from '../../src/modules/records/schema.js';
import {
  projectItemRefs,
  projectReleaseLinks,
  scopeMembers,
  scopes,
} from '../../src/modules/scopes/schema.js';
import { agentSuggestions } from '../../src/modules/suggestions/schema.js';
import {
  workItemCollaborators,
  workItems,
} from '../../src/modules/workitems/schema.js';
import * as workload from '../../src/modules/workload/service.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import {
  makeProject,
  makeRelease,
  makeUser,
  makeWorkItem,
} from '../helpers/factory.js';

const date = '2026-11-27';
function session(actor: Actor) {
  const aliases = createAliasMap();
  const ctx = {
    db: testDb(),
    askerId: actor.userId,
    aliases,
    excludedScopeIds: new Set<string>(),
  };
  return {
    alias: aliases.toAlias,
    run: (name: string, args: unknown) =>
      executeQaTool(ctx, { id: '调用', name, arguments: JSON.stringify(args) }),
  };
}
async function fixtures() {
  const db = testDb();
  const owner = await makeUser(db, { mustChangePassword: false });
  const manager = await makeUser(db, {
    mustChangePassword: false,
    roles: ['team_manager'],
  });
  const member = await makeUser(db, { mustChangePassword: false });
  const open = await makeProject(db, {
    rootOwnerId: owner.userId,
    isExternal: true,
  });
  const closed = await makeProject(db, {
    rootOwnerId: owner.userId,
    externalAiAllowed: false,
  });
  await db
    .insert(scopeMembers)
    .values({ scopeId: open.id, userId: member.userId });
  const make = (scopeId: string, title: string) =>
    makeWorkItem(db, {
      scopeId,
      title,
      ownerId: owner.userId,
      type: 'milestone',
      acceptanceOwnerId: owner.userId,
      plannedDue: date,
      needsRecheck: true,
    });
  const visible = await make(open.id, '虚构公开里程碑');
  const hidden = await make(closed.id, '虚构关闭里程碑');
  return { owner, member, manager, open, closed, visible, hidden };
}
let f: Awaited<ReturnType<typeof fixtures>>;
beforeAll(async () => {
  f = await fixtures();
});

test('workload follows page permissions for team managers, business users and group leads', async () => {
  const db = testDb();
  const business = await makeUser(db, {
    roles: ['business'],
    mustChangePassword: false,
  });
  const [own, other] = await db
    .insert(groups)
    .values([
      { name: '虚构甲组', leaderId: f.owner.userId },
      { name: '虚构乙组', leaderId: f.manager.userId },
    ])
    .returning();
  expect.assert(own && other);
  const inside = await makeUser(db, { groupId: own.id });
  const outside = await makeUser(db, { groupId: other.id });
  for (const [actor, ids, allowed] of [
    [f.manager, [inside.userId, outside.userId], true],
    [business, [inside.userId, outside.userId], true],
    [f.owner, [inside.userId], true],
    [f.owner, [outside.userId], false],
    [f.owner, [inside.userId, outside.userId], false],
    [f.member, [f.member.userId], false],
  ] as const) {
    const viewer = session(actor);
    const userIds = ids.map(viewer.alias);
    const out = await viewer.run('workload', { userIds, until: date });
    const body = JSON.parse(out.content);
    if (allowed) {
      expect(body.rows.map((r: { userId: string }) => r.userId).sort()).toEqual(
        userIds.sort(),
      );
    } else {
      expect(body).toEqual({ error: '无权访问或对象不存在' });
      expect(out.resultIds).toEqual([]);
    }
  }
});

test('workload commitments are citable as their work items and occupied entries are not', async () => {
  const db = testDb();
  const business = await makeUser(db, {
    roles: ['business'],
    mustChangePassword: false,
  });
  const assignee = await makeUser(db, { displayName: '虚构排期成员' });
  const visible = await makeWorkItem(db, {
    scopeId: f.open.id,
    ownerId: f.owner.userId,
    title: '虚构协作任务',
  });
  await db.insert(workItemCollaborators).values({
    workItemId: visible.id,
    userId: assignee.userId,
  });
  const internal = await makeProject(db, { rootOwnerId: f.owner.userId });
  await makeWorkItem(db, {
    scopeId: internal.id,
    ownerId: assignee.userId,
    plannedStart: date,
  });
  const s = session(business);
  const userId = s.alias(assignee.userId);
  const out = await s.run('workload', { userIds: [userId], until: date });
  const { rows } = JSON.parse(out.content);
  expect(rows).toEqual([
    {
      userId,
      name: '虚构排期成员',
      commitments: expect.arrayContaining([
        {
          workItemId: s.alias(visible.id),
          scopeId: s.alias(f.open.id),
          title: visible.title,
          start: null,
          due: null,
          estimateHours: null,
          citation: { type: 'work_item', id: s.alias(visible.id) },
        },
        { occupied: true, start: date, due: null },
      ]),
    },
  ]);
  expect(rows[0].commitments).toHaveLength(2);
  expect(out.resultIds).toEqual([visible.id]);
  expect(out.sourceScopes).toEqual({ [visible.id]: [f.open.id] });
});

test('workload validates the date and pages up to 100 requested member aliases', async () => {
  const people = await testDb()
    .insert(users)
    .values(
      Array.from({ length: 100 }, (_, i) => ({
        loginName: `fixture-qa-workload-${i}`,
        displayName: `虚构成员${i}`,
      })),
    )
    .returning({ id: users.id });
  const s = session(f.manager);
  const userIds = people.map(({ id }) => s.alias(id));
  for (const args of [
    { userIds },
    { userIds, until: '2026-02-30' },
    { userIds: [], until: date },
    { userIds: [...userIds, s.alias(f.member.userId)], until: date },
  ]) {
    expect(JSON.parse((await s.run('workload', args)).content)).toEqual({
      error: '参数无效',
    });
  }
  const args = { userIds, until: date };
  const first = JSON.parse((await s.run('workload', args)).content);
  expect(first.rows).toHaveLength(50);
  expect(first.hasMore).toBe(true);
  const second = JSON.parse(
    (await s.run('workload', { ...args, ...first.nextPage })).content,
  );
  expect(second.hasMore).toBe(false);
  expect([...first.rows, ...second.rows].map((r) => r.userId).sort()).toEqual(
    userIds.sort(),
  );
});

test('workload drops commitments and occupied entries from external-disabled projects and counts them', async () => {
  const db = testDb();
  const business = await makeUser(db, {
    roles: ['business'],
    mustChangePassword: false,
  });
  const assignee = await makeUser(db);
  const secret = await makeWorkItem(db, {
    scopeId: f.closed.id,
    ownerId: assignee.userId,
    plannedStart: '2026-11-10',
    plannedDue: '2026-11-12',
  });
  const internal = await makeProject(db, { rootOwnerId: f.owner.userId });
  const open = await makeWorkItem(db, {
    scopeId: internal.id,
    ownerId: assignee.userId,
    plannedStart: '2026-11-15',
    plannedDue: '2026-11-18',
  });
  for (const actor of [business, f.manager]) {
    const page = await callerFor(db, actor).workload.forUsers({
      userIds: [assignee.userId],
      until: date,
    });
    expect(page[0]?.commitments).toContainEqual(
      actor === business
        ? { occupied: true, start: secret.plannedStart, due: secret.plannedDue }
        : expect.objectContaining({ workItemId: secret.id }),
    );
    const s = session(actor);
    const out = await s.run('workload', {
      userIds: [s.alias(assignee.userId)],
      until: date,
    });
    expect(JSON.parse(out.content).rows[0].commitments).toEqual([
      actor === business
        ? { occupied: true, start: open.plannedStart, due: open.plannedDue }
        : expect.objectContaining({ workItemId: s.alias(open.id) }),
    ]);
    expect(out.excludedScopeIds).toEqual([f.closed.id]);
    expect(out.resultIds).toEqual(actor === business ? [] : [open.id]);
  }
  const forUsers = workload.forUsers;
  const reversed = vi
    .spyOn(workload, 'forUsers')
    .mockImplementation(async (...args) =>
      (await forUsers(...args)).map((member) => ({
        ...member,
        commitments: [...member.commitments].reverse(),
      })),
    );
  try {
    const viewer = session(business);
    const out = await viewer.run('workload', {
      userIds: [viewer.alias(assignee.userId)],
      until: date,
    });
    expect(JSON.parse(out.content).rows[0].commitments).toEqual([]);
    expect(out.content).not.toContain('excludedOccupiedCount');
    expect(out.excludedOccupiedCount).toBe(2);
    expect(out.workloadRead?.occupiedItemScopes).toEqual({});
    expect(out.excludedScopeIds).toEqual([f.closed.id]);
  } finally {
    reversed.mockRestore();
  }
});

test('todo and summary tools drop nested entries from external-disabled scopes', async () => {
  for (const [s, name, args] of [
    [session(f.owner), 'todos', { action: 'my' }],
    [session(f.manager), 'summary', { action: 'forTeam', date }],
  ] as const) {
    const out = await s.run(name, args);
    expect(out.content).toContain(f.visible.title);
    expect(out.content).not.toContain(f.hidden.title);
    expect(out.resultIds).toContain(f.visible.id);
    expect(out.resultIds).not.toContain(f.hidden.id);
    expect(out.excludedScopeIds).toEqual([f.closed.id]);
  }
  const out = await session(f.member).run('todos', { action: 'teamManager' });
  expect(JSON.parse(out.content)).toEqual({ error: '无权访问或对象不存在' });
});

test('baseline and change tools keep external commitments from members without business access', async () => {
  const db = testDb();
  const api = callerFor(db, f.owner);
  const past = await makeWorkItem(db, {
    type: 'deliverable',
    scopeId: f.open.id,
    ownerId: f.owner.userId,
    title: '虚构历史图纸',
  });
  const other = await makeProject(db, { rootOwnerId: f.owner.userId });
  async function target(scope: typeof other) {
    const version = await api.baseline.confirm({
      scopeId: scope.id,
      expectedVersion: scope.version,
      externalItemIds: [],
      externalCommitments: [
        { text: '虚构商务约定', customer: '虚构客户', dueDate: null },
      ],
      resources: [],
    });
    const base = await api.baseline.version({ versionId: version.id });
    return {
      scopeId: scope.id,
      draft: { ...base.content, goal: '虚构调整目标' },
    };
  }
  const request = await api.changeRequest.submit({
    title: '虚构变更',
    reason: '虚构原因',
    impact: '虚构影响',
    marksExternal: true,
    payload: {
      targets: [await target(f.open), await target(other)],
      moves: [],
      outstandingRemovals: [],
    },
  });
  const business = await makeUser(db, {
    roles: ['business'],
    mustChangePassword: false,
  });
  await callerFor(db, business).changeRequest.recordExternalConfirmation({
    ...request,
    form: 'email',
    confirmer: '虚构代表',
    confirmedOn: date,
    content: '虚构确认内容',
  });
  for (const actor of [f.owner, f.member]) {
    const s = session(actor);
    for (const args of [
      { action: 'current', scopeId: s.alias(f.open.id) },
      { action: 'get', id: s.alias(request.id) },
    ]) {
      const out = await s.run('baseline', args);
      const expectedBusiness =
        actor === f.member
          ? []
          : args.action === 'get'
            ? [f.open.id, other.id]
            : [f.open.id];
      expect(out.businessScopeIds?.sort()).toEqual(expectedBusiness.sort());
      expect(out.content).not.toContain('businessScopeIds');
      expect(out.resultCount).toBeGreaterThan(0);
      if (args.action === 'get') {
        expect(
          JSON.parse(out.content).rows[0].targets[0].diff.scopeFields,
        ).toContain('goal');
      }
      if (actor === f.member) {
        for (const field of [
          'externalCommitments',
          'externalConfirmations',
          'customer_text',
          'customerText',
          '虚构商务约定',
          '虚构确认内容',
          other.name,
        ])
          expect(out.content).not.toContain(field);
        expect(out.content).not.toContain(`"${s.alias(other.id)}"`);
      } else {
        expect(out.content).toContain('虚构商务约定');
        expect(out.content).not.toContain(business.userId);
        if (args.action === 'get')
          expect(out.content).toContain('虚构确认内容');
      }
    }
  }
  await db
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, other.id));
  const s = session(f.owner);
  const mixed = await s.run('baseline', {
    action: 'get',
    id: s.alias(request.id),
  });
  expect(mixed.content).toContain(past.title);
  expect(mixed.content).not.toContain(other.name);
  expect(mixed.content).not.toContain('虚构确认内容');
  expect(mixed.excludedScopeIds).toContain(other.id);
  // 快照仍引用原工作项。移入新项目后，成员无读权，负责人有读权但项目关闭外发。
  await db
    .update(workItems)
    .set({ scopeId: other.id })
    .where(eq(workItems.id, past.id));
  for (const actor of [f.owner, f.member]) {
    const reader = session(actor);
    for (const args of [
      { action: 'compare', scopeId: reader.alias(f.open.id) },
      { action: 'current', scopeId: reader.alias(f.open.id) },
      { action: 'get', id: reader.alias(request.id) },
    ]) {
      const out = await reader.run('baseline', args);
      expect(out.resultCount).toBeGreaterThan(0);
      expect(out.content).not.toContain(past.title);
      expect(out.content).not.toContain(`"${reader.alias(past.id)}"`);
      expect(out.resultIds).not.toContain(past.id);
      if (actor === f.owner) expect(out.excludedScopeIds).toContain(other.id);
    }
  }
});

test('knowledge tools only return confirmed capabilities and assets', async () => {
  const db = testDb();
  const [cap] = await db
    .insert(capabilities)
    .values({
      userId: f.member.userId,
      name: '虚构电机正式能力',
      scopeText: '调试',
      experienceText: '调试',
      independentScope: '调试',
      limitsText: '虚构限制',
      status: 'independent',
      lastVerifiedAt: new Date(),
      confirmedAt: new Date(),
      confirmedBy: f.owner.userId,
    })
    .returning();
  const [asset] = await db
    .insert(assets)
    .values({
      name: '虚构电机正式资产',
      category: '方案',
      purpose: '虚构',
      scenarios: '虚构',
      ownerId: f.owner.userId,
      sourceScopeId: f.open.id,
    })
    .returning();
  expect.assert(cap && asset);
  const limited = session(
    await makeUser(db, { roles: ['business'], mustChangePassword: false }),
  );
  const hit = await limited.run('knowledge', { action: 'search', q: cap.name });
  expect(hit.content).toContain(cap.name);
  expect(JSON.parse(hit.content).rows[0]).not.toHaveProperty('id');
  expect(hit.resultIds).toEqual([cap.id]);
  await db.insert(agentSuggestions).values(
    (['capability_candidate', 'asset_candidate'] as const).map((kind) => ({
      kind,
      subjectType: 'user',
      subjectId: f.member.userId,
      evidenceIds: [],
      content: { name: '虚构电机待确认候选' },
    })),
  );
  const s = session(f.manager);
  for (const [args, expected] of [
    [{ action: 'search', q: '虚构电机' }, cap],
    [{ action: 'forUser', userId: s.alias(f.member.userId) }, cap],
    [{ action: 'list', q: '虚构电机' }, asset],
    [{ action: 'get', id: s.alias(asset.id) }, asset],
  ] as const) {
    const out = await s.run('knowledge', args);
    expect(out.content).toContain(expected.name);
    expect(out.content).not.toContain('待确认候选');
    expect(out.content).not.toContain(f.owner.userId);
    expect(out.resultIds).toContain(expected.id);
  }
  await db.insert(capabilityEvidence).values({
    capabilityId: cap.id,
    sourceKind: 'work_item',
    sourceId: f.hidden.id,
  });
  await db
    .update(assets)
    .set({ sourceScopeId: f.closed.id })
    .where(eq(assets.id, asset.id));
  const member = session(f.member);
  for (const [viewer, args] of [
    [s, { action: 'search', q: '虚构电机' }],
    [member, { action: 'forUser', userId: member.alias(f.member.userId) }],
    [member, { action: 'get', id: member.alias(asset.id) }],
  ] as const) {
    const out = await viewer.run('knowledge', args);
    expect(JSON.parse(out.content).rows).toEqual([]);
    expect(out.excludedScopeIds).toEqual([f.closed.id]);
  }
});

test('no tool reads AI-written content', async () => {
  const s = session(f.owner);
  const manager = session(f.manager);
  const marker = '虚构模型专属正文';
  const [run] = await testDb()
    .insert(agentRuns)
    .values({
      feature: 'daily_summary',
      taskName: '虚构',
      params: {},
      promptVersion: '测试',
      status: 'succeeded',
    })
    .returning();
  expect.assert(run);
  await testDb()
    .insert(agentSummaries)
    .values({
      kind: 'daily',
      audienceType: 'scope',
      audienceId: f.open.id,
      periodStart: date,
      periodEnd: date,
      version: 1,
      content: {
        blocked: [{ text: marker, citations: [] }],
        stillOpen: [],
        decisionsNeeded: [],
      },
      sourceIds: [],
      missing: [],
      lateRecordIds: [],
      excludedScopeCount: 0,
      runId: run.id,
    });
  await testDb()
    .insert(agentSuggestions)
    .values({
      kind: 'intake_adjustment',
      subjectType: 'scope',
      subjectId: f.open.id,
      evidenceIds: [],
      content: { text: marker },
    });
  const args = {
    search: { keyword: marker },
    people: { action: 'listUsers' },
    scope: { action: 'get', id: s.alias(f.open.id) },
    work_item: { action: 'get', id: s.alias(f.visible.id) },
    records: { action: 'list' },
    risks: { action: 'list' },
    delivery: { action: 'listForProject', projectId: s.alias(f.open.id) },
    baseline: { action: 'current', scopeId: s.alias(f.open.id) },
    todos: { action: 'my' },
    calendar: { action: 'listRange', from: date, to: date },
    summary: { action: 'forScope', scopeId: s.alias(f.open.id), date },
    knowledge: { action: 'list', q: marker },
    workload: { userIds: [manager.alias(f.owner.userId)], until: date },
  };
  expect(
    qaToolSpecs()
      .map((t) => t.name)
      .sort(),
  ).toEqual(Object.keys(args).sort());
  for (const [name, input] of Object.entries(args)) {
    const out = await (name === 'workload' ? manager : s).run(name, input);
    expect(JSON.parse(out.content), name).toHaveProperty('rows');
    expect(out.content).not.toContain(marker);
  }
});

test('change lists resume the composite database cursor with a query-bound opaque token', async () => {
  const db = testDb();
  const scope = await makeProject(db, { rootOwnerId: f.owner.userId });
  const api = callerFor(db, f.owner);
  const base = await api.baseline.confirm({
    scopeId: scope.id,
    expectedVersion: scope.version,
    resources: [],
    externalCommitments: [],
    externalItemIds: [],
  });
  const { content } = await api.baseline.version({ versionId: base.id });
  const ids = [];
  for (let i = 0; i < 31; i++) {
    const request = await api.changeRequest.submit({
      title: `虚构翻页${i}`,
      reason: '调整',
      impact: '调整',
      marksExternal: false,
      payload: {
        targets: [
          { scopeId: scope.id, draft: { ...content, goal: '调整目标' } },
        ],
        moves: [],
        outstandingRemovals: [],
      },
    });
    ids.push(request.id);
    await api.changeRequest.withdraw({ id: request.id, expectedVersion: 1 });
  }
  const s = session(f.owner);
  const args = { action: 'listForScope', scopeId: s.alias(scope.id) };
  const first = await s.run('baseline', args);
  const page = JSON.parse(first.content);
  expect(page.rows).toHaveLength(30);
  expect(page.nextPage.cursor).toMatch(/^p\d+$/);
  const last = await s.run('baseline', { ...args, ...page.nextPage });
  expect(JSON.parse(last.content)).toMatchObject({ hasMore: false });
  expect([...first.resultIds, ...last.resultIds].sort()).toEqual(ids.sort());
  expect(
    JSON.parse(
      (
        await s.run('baseline', {
          ...args,
          ...page.nextPage,
          scopeId: s.alias(f.open.id),
        })
      ).content,
    ),
  ).toEqual({ error: '参数无效' });
});

test('calendar occurrences and mentions cite the event and memo, delivery status cites the deliverable', async () => {
  const api = callerFor(testDb(), f.owner);
  const event = await api.event.create({
    title: '虚构评审会',
    startDate: date,
    startTime: '09:00',
    endTime: '10:00',
  });
  const memo = await api.memo.create({
    kind: 'long_term',
    text: '虚构备忘留言',
    mentionUserIds: [f.member.userId],
  });
  const d = await makeWorkItem(testDb(), {
    scopeId: f.open.id,
    ownerId: f.owner.userId,
    type: 'deliverable',
  });
  await api.deliverable.submitRevision({
    deliverableId: d.id,
    kind: 'physical',
    label: '虚构第一次送验',
  });
  const s = session(f.member);
  for (const [tool, args, id, text] of [
    [
      'calendar',
      { action: 'listRange', id: s.alias(event.id), from: date, to: date },
      event.id,
      '虚构评审会',
    ],
    ['calendar', { action: 'mentionsForMe' }, memo.id, '虚构备忘留言'],
    [
      'delivery',
      { action: 'get', deliverableId: s.alias(d.id) },
      d.id,
      '虚构第一次送验',
    ],
  ] as const) {
    const out = await s.run(tool, args);
    expect(out.content).toContain(text);
    expect(out.resultIds).toEqual([id]);
  }
  await api.memo.complete({ id: memo.id, expectedVersion: memo.version });
  const completed = await s.run('calendar', {
    action: 'list',
    id: s.alias(memo.id),
  });
  expect(JSON.parse(completed.content).rows).toMatchObject([
    { completed: true },
  ]);
  expect(completed.content).not.toContain(f.owner.userId);
});

test('group cards preserve the delegated projection and only cite work the lead can open', async () => {
  const db = testDb();
  const lead = await makeUser(db, { mustChangePassword: false });
  const [group] = await db
    .insert(groups)
    .values({ name: '虚构执行组', leaderId: lead.userId })
    .returning();
  expect.assert(group);
  const author = await makeUser(db, {
    groupId: group.id,
    mustChangePassword: false,
  });
  const items = await Promise.all(
    [f.open, f.closed].map((scope) =>
      makeWorkItem(db, {
        scopeId: scope.id,
        ownerId: author.userId,
        title: '同名虚构组任务',
      }),
    ),
  );
  const viewer = session(lead);
  const raw = await callerFor(db, lead).center.groupLead({ groupId: group.id });
  expect(raw.tasks.items).toHaveLength(2);
  const args = { action: 'groupLead', groupId: viewer.alias(group.id) };
  const out = await viewer.run('todos', args);
  expect(JSON.parse(out.content).rows).toMatchObject([
    { title: '同名虚构组任务' },
  ]);
  expect(out.excludedScopeIds).toEqual([f.closed.id]);
  const task = items[0];
  expect.assert(task);
  expect(out.resultIds).toEqual([task.id]);
  expect(JSON.parse(out.content).rows[0]).not.toHaveProperty('id');
  const [plan] = await db
    .insert(weeklyPlanItems)
    .values({
      ownerId: author.userId,
      weekStart: '2020-01-05',
      workItemId: task.id,
      detail: '虚构组内计划',
    })
    .returning();
  expect.assert(plan);
  const plans = await viewer.run('todos', { ...args, section: 'weekPlan' });
  expect(plans.content).toContain(plan.detail);
  expect(JSON.parse(plans.content).rows[0]).not.toHaveProperty('workItemId');
  await db
    .insert(scopeMembers)
    .values({ scopeId: f.open.id, userId: lead.userId });
  const readable = await viewer.run('todos', args);
  expect(readable.resultIds).toEqual([items[0]?.id]);
});

test('owner groups and records without resolvable ownership cannot leak through the team summary', async () => {
  const db = testDb();
  const author = await makeUser(db, {
    displayName: '虚构纯保密组作者',
    mustChangePassword: false,
  });
  const [allowed, hidden, unknown] = await db
    .insert(workRecords)
    .values(
      [
        {
          scopeId: f.open.id,
          ownerId: f.member.userId,
          doneText: '虚构公开分组日报',
        },
        {
          scopeId: f.closed.id,
          ownerId: author.userId,
          doneText: '虚构保密分组日报',
        },
        {
          scopeId: null,
          ownerId: author.userId,
          doneText: '虚构无项目分组日报',
        },
      ].map((r) => ({
        ...r,
        workDate: date,
        createdBy: r.ownerId,
        updatedBy: r.ownerId,
      })),
    )
    .returning();
  expect.assert(allowed && hidden && unknown);
  const viewer = session(f.manager);
  const out = await viewer.run('summary', {
    action: 'forTeam',
    date,
  });
  expect(out.content).toContain(allowed.doneText);
  expect(JSON.parse(out.content).rows).toContainEqual(
    expect.objectContaining({
      id: viewer.alias(allowed.id),
      scopeId: viewer.alias(f.open.id),
    }),
  );
  for (const name of ['虚构纯保密组作者', hidden.doneText, unknown.doneText])
    expect(out.content).not.toContain(name);
  expect(out.resultIds).toContain(allowed.id);
  expect(out.resultIds).not.toContain(hidden.id);
  expect(out.excludedScopeIds).toContain(f.closed.id);
});

test('close status and portfolio milestones redact precisely referenced deliverables from their parent', async () => {
  const db = testDb();
  const release = await makeRelease(db, { rootOwnerId: f.owner.userId });
  const m = await makeWorkItem(db, {
    scopeId: release.id,
    ownerId: f.owner.userId,
    acceptanceOwnerId: f.owner.userId,
    type: 'milestone',
    title: '虚构交付节点',
  });
  const d = await makeWorkItem(db, {
    scopeId: release.id,
    ownerId: f.owner.userId,
    parentId: m.id,
    type: 'deliverable',
    title: '虚构不外发的图纸',
  });
  await db
    .insert(projectReleaseLinks)
    .values({ projectId: f.closed.id, releaseId: release.id });
  await db
    .insert(projectItemRefs)
    .values({ projectId: f.closed.id, workItemId: d.id });
  const viewer = session(f.owner);
  for (const [name, args] of [
    ['delivery', { action: 'closeStatus', milestoneId: viewer.alias(m.id) }],
    ['todos', { action: 'scopeOwner', section: 'milestones' }],
  ] as const) {
    const out = await viewer.run(name, args);
    expect(out.resultIds).toContain(m.id);
    expect(out.resultIds).not.toContain(d.id);
    expect(out.content).not.toContain(d.title);
    expect(out.excludedScopeIds).toContain(f.closed.id);
  }
});

async function confirmedScope(scope: typeof f.open) {
  const api = callerFor(testDb(), f.owner);
  await api.baseline.confirm({
    scopeId: scope.id,
    expectedVersion: scope.version,
    externalItemIds: [],
    externalCommitments: [
      { text: '虚构内部目标承诺', customer: '虚构客户', dueDate: null },
    ],
    resources: [],
  });
  const base = await api.baseline.current({ scopeId: scope.id });
  expect.assert(base);
  return {
    scopeId: scope.id,
    draft: { ...base.content, goal: '虚构调整后目标' },
  };
}

test('scope missing members require at least one exportable basis for inclusion', async () => {
  const date = '2026-11-01';
  const db = testDb();
  const project = await makeProject(db, { rootOwnerId: f.owner.userId });
  const release = await makeRelease(db, {
    rootOwnerId: f.owner.userId,
    externalAiAllowed: false,
  });
  const person = (name: string) =>
    makeUser(db, { displayName: name, mustChangePassword: false });
  const owner = await person('仅经受限工作项负责人');
  const acceptance = await person('仅经受限工作项验收人');
  const collaborator = await person('仅经受限工作项协作者');
  const mixed = await person('另有公开工作项依据');
  const hidden = await makeWorkItem(db, {
    scopeId: release.id,
    type: 'milestone',
    ownerId: owner.userId,
    acceptanceOwnerId: acceptance.userId,
  });
  await db.insert(workItemCollaborators).values(
    [collaborator, f.member, mixed].map((u) => ({
      workItemId: hidden.id,
      userId: u.userId,
    })),
  );
  await db
    .insert(scopeMembers)
    .values({ scopeId: project.id, userId: f.member.userId });
  await makeWorkItem(db, { scopeId: project.id, ownerId: mixed.userId });
  await db
    .insert(projectReleaseLinks)
    .values({ projectId: project.id, releaseId: release.id });
  await db
    .insert(projectItemRefs)
    .values({ projectId: project.id, workItemId: hidden.id });
  const raw = await callerFor(db, f.owner).summary.forScope({
    scopeId: project.id,
    date,
  });
  const restricted = [owner, acceptance, collaborator].map((u) => u.userId);
  expect(raw.missing.map((m) => m.userId)).toEqual(
    expect.arrayContaining([...restricted, f.member.userId, mixed.userId]),
  );
  const s = session(f.owner);
  const out = await s.run('summary', {
    action: 'forScope',
    scopeId: s.alias(project.id),
    date,
  });
  const missing = JSON.parse(out.content)
    .rows.filter((r: { section: string }) => r.section === 'missing')
    .map((r: { userId: string }) => r.userId);
  expect(missing.sort()).toEqual(
    [f.owner, f.member, mixed].map((u) => s.alias(u.userId)).sort(),
  );
  expect(out.content).not.toContain('仅经受限');
  expect(out.excludedScopeIds).toEqual([release.id]);
  // 反向核对版本汇总：工作项属于当前开放版本，但同时被关闭外发的项目精确引用。
  await db
    .update(scopes)
    .set({ externalAiAllowed: true })
    .where(eq(scopes.id, release.id));
  const sharedBasis = await s.run('summary', {
    action: 'forScope',
    scopeId: s.alias(project.id),
    date,
  });
  expect(sharedBasis.sourceScopes?.[project.id]).toContain(release.id);
  await db
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, project.id));
  await db
    .insert(scopeMembers)
    .values({ scopeId: release.id, userId: f.member.userId });
  const version = await s.run('summary', {
    action: 'forScope',
    scopeId: s.alias(release.id),
    date,
  });
  expect(version.content).not.toContain('仅经受限');
  expect(version.content).toContain(s.alias(f.member.userId));
  expect(version.excludedScopeIds).toEqual([project.id]);
});

test('change moves keep the child while independently checking the destination parent', async () => {
  const db = testDb();
  const release = await makeRelease(db, { rootOwnerId: f.owner.userId });
  const parent = await makeWorkItem(db, {
    scopeId: release.id,
    ownerId: f.owner.userId,
  });
  const child = await makeWorkItem(db, {
    scopeId: release.id,
    ownerId: f.owner.userId,
  });
  await db
    .insert(scopeMembers)
    .values({ scopeId: release.id, userId: f.member.userId });
  const move = {
    workItemId: child.id,
    toScopeId: release.id,
    toParentId: parent.id,
  };
  const request = await callerFor(db, f.owner).changeRequest.submit({
    title: '虚构调整归属',
    reason: '虚构原因',
    impact: '虚构影响',
    marksExternal: false,
    payload: {
      targets: [await confirmedScope(release)],
      moves: [move],
      outstandingRemovals: [],
    },
  });
  const s = session(f.member);
  const args = { action: 'get', id: s.alias(request.id) };
  const projected = await s.run('baseline', args);
  expect(JSON.parse(projected.content).rows[0].moves[0].toParentId).toBe(
    s.alias(parent.id),
  );
  expect(projected.sourceScopes?.[child.id]).toContain(release.id);
  await db
    .insert(projectReleaseLinks)
    .values({ projectId: f.closed.id, releaseId: release.id });
  await db
    .insert(projectItemRefs)
    .values({ projectId: f.closed.id, workItemId: parent.id });
  async function checkParent() {
    const out = await s.run('baseline', args);
    const moves = JSON.parse(out.content).rows[0].moves;
    expect(moves).toMatchObject([
      { workItemId: s.alias(child.id), toScopeId: s.alias(release.id) },
    ]);
    expect(moves[0]).not.toHaveProperty('toParentId');
    expect(out.content).not.toContain(`"${s.alias(parent.id)}"`);
    expect(out.resultIds).not.toContain(parent.id);
    return out;
  }
  expect((await checkParent()).excludedScopeIds).toEqual([f.closed.id]);
  const elsewhere = await makeProject(db, { rootOwnerId: f.owner.userId });
  await db
    .update(workItems)
    .set({ scopeId: elsewhere.id })
    .where(eq(workItems.id, parent.id));
  expect((await checkParent()).excludedScopeIds).toEqual([]);
});

test('business parties can read the authorized change projection without opening the target homepage', async () => {
  const db = testDb();
  const scope = await makeProject(db, {
    rootOwnerId: f.owner.userId,
    isExternal: false,
  });
  const request = await callerFor(db, f.owner).changeRequest.submit({
    title: '内部项目待确认变更',
    reason: '虚构内部原因',
    impact: '虚构影响',
    marksExternal: true,
    payload: {
      targets: [await confirmedScope(scope)],
      moves: [],
      outstandingRemovals: [],
    },
  });
  const business = await makeUser(db, {
    roles: ['business'],
    mustChangePassword: false,
  });
  const api = callerFor(db, business);
  await api.changeRequest.recordExternalConfirmation({
    ...request,
    form: 'email',
    confirmer: '虚构商务代表',
    confirmedOn: date,
    content: '确认内部变更',
  });
  const raw = await api.changeRequest.get({ id: request.id });
  expect(raw.currentRevision.targets[0]?.scope).toMatchObject({
    canOpen: false,
    name: scope.name,
  });
  expect(raw.externalConfirmations?.[0]?.content).toBe('确认内部变更');
  const s = session(business);
  const args = { action: 'get', id: s.alias(request.id) };
  const out = await s.run('baseline', args);
  expect(JSON.parse(out.content).rows).toMatchObject([
    {
      title: raw.title,
      reason: raw.currentRevision.reason,
      externalConfirmations: [{ content: '确认内部变更' }],
      targets: [
        {
          scope: { name: scope.name, canOpen: false },
          draft: { externalCommitments: [{ text: '虚构内部目标承诺' }] },
        },
      ],
    },
  ]);
  expect(out.resultIds).toContain(request.id);
  expect(out.resultIds).not.toContain(scope.id);
  expect(out.businessScopeIds).toEqual([scope.id]);
  await db
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, scope.id));
  const restricted = await s.run('baseline', args);
  expect(JSON.parse(restricted.content).rows).toEqual([]);
  expect(restricted.excludedScopeIds).toEqual([scope.id]);
  expect(restricted.businessScopeIds).toEqual([]);
});

test('a listed baseline version alias does not authorize a version action', async () => {
  const scope = await makeProject(testDb(), { rootOwnerId: f.owner.userId });
  await confirmedScope(scope);
  const s = session(f.owner);
  const list = await s.run('baseline', {
    action: 'versions',
    scopeId: s.alias(scope.id),
  });
  expect(list.resultCount).toBe(1);
  const out = await s.run('baseline', {
    action: 'version',
    versionId: JSON.parse(list.content).rows[0].id,
  });
  expect(JSON.parse(out.content)).toEqual({ error: '参数无效' });
  expect(out.resultIds).toEqual([]);
});

async function unscopedEvidence() {
  const [r] = await testDb()
    .insert(workRecords)
    .values({
      ownerId: f.member.userId,
      workDate: date,
      doneText: '虚构未归属的日报',
      createdBy: f.member.userId,
      updatedBy: f.member.userId,
    })
    .returning();
  expect.assert(r);
  return r.id;
}
test('capabilities with unresolved record evidence are withheld, confirmed capabilities without evidence remain visible', async () => {
  const db = testDb();
  const [cap] = await db
    .insert(capabilities)
    .values({
      userId: f.member.userId,
      name: '虚构无归属证据能力',
      scopeText: '测试',
      experienceText: '测试',
      independentScope: '测试',
      limitsText: '测试',
      status: 'independent',
      lastVerifiedAt: new Date(),
      confirmedAt: new Date(),
      confirmedBy: f.owner.userId,
    })
    .returning();
  expect.assert(cap);
  const s = session(f.manager);
  const args = { action: 'search', q: cap.name };
  expect((await s.run('knowledge', args)).resultIds).toContain(cap.id);
  await db.insert(capabilityEvidence).values({
    capabilityId: cap.id,
    sourceKind: 'work_record',
    sourceId: await unscopedEvidence(),
  });
  for (const input of [
    args,
    { action: 'forUser', userId: s.alias(f.member.userId) },
  ]) {
    const out = await s.run('knowledge', input);
    expect(out.content).not.toContain(cap.name);
    expect(out.resultIds).not.toContain(cap.id);
  }
});

test('assets with unresolved record evidence are withheld even when their source project allows export', async () => {
  const db = testDb();
  const [asset] = await db
    .insert(assets)
    .values({
      name: '虚构无归属证据资产',
      category: '方案',
      purpose: '虚构',
      scenarios: '虚构',
      ownerId: f.owner.userId,
      sourceScopeId: f.open.id,
    })
    .returning();
  expect.assert(asset);
  const s = session(f.member);
  const args = { action: 'get', id: s.alias(asset.id) };
  expect((await s.run('knowledge', args)).resultIds).toContain(asset.id);
  await db
    .update(assets)
    .set({ evidenceIds: [await unscopedEvidence()] })
    .where(eq(assets.id, asset.id));
  for (const input of [args, { action: 'list', q: asset.name }]) {
    const out = await s.run('knowledge', input);
    expect(JSON.parse(out.content).rows).toEqual([]);
    expect(out.resultIds).toEqual([]);
  }
});
