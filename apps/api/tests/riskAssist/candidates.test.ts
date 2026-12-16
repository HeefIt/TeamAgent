import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { beforeEach, expect, test, vi } from 'vitest';
import type { Actor } from '../../src/core/authz.js';
import { todayInShanghai } from '../../src/core/calendar.js';
import { auditEvents, notifications } from '../../src/core/schema.js';
import { dependencies } from '../../src/modules/dependencies/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import type { RiskCandidateContent } from '../../src/modules/riskAssist/scan.js';
import { riskItems } from '../../src/modules/risks/schema.js';
import {
  projectItemRefs,
  projectReleaseLinks,
  scopeMembers,
  scopes,
} from '../../src/modules/scopes/schema.js';
import { agentSuggestions } from '../../src/modules/suggestions/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import {
  makeProject,
  makeRelease,
  makeUser,
  makeWorkItem,
} from '../helpers/factory.js';

let root: Actor;
let member: Actor;
let admin: Actor;
let scope: Awaited<ReturnType<typeof makeProject>>;
let item: Awaited<ReturnType<typeof makeWorkItem>>;
let content: RiskCandidateContent;
const api = (actor = root) => callerFor(testDb(), actor);
const decision = (id: string) => ({
  id,
  expectedVersion: 1,
  action: 'accept' as const,
  reason: '',
});

beforeEach(async () => {
  const db = testDb();
  root = await makeUser(db, {
    mustChangePassword: false,
    displayName: '虚构审核人',
  });
  member = await makeUser(db, { mustChangePassword: false });
  admin = await makeUser(db, {
    roles: ['admin'],
    totpSecret: 'TESTONLY',
    mustChangePassword: false,
  });
  scope = await makeProject(db, { rootOwnerId: root.userId, status: 'active' });
  item = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: member.userId,
    plannedDue: '2026-12-09',
  });
  content = {
    scenario: 'other',
    primaryTargetId: null,
    respondBy: '',
    kind: 'blocker',
    title: '虚构联调阻塞',
    facts: [{ text: '虚构工作尚未完成', citations: [item.id] }],
    impact: '虚构交付可能推迟',
    suggestedLevel: 'L3',
    levelReason: '影响虚构交付',
    suggestedResponse: '协调虚构联调',
    unknowns: '待核实恢复时间',
    affectedIds: [item.id],
    targetIds: [scope.id, item.id],
  };
});

async function candidate(
  patch: Partial<typeof agentSuggestions.$inferInsert> = {},
) {
  const [row] = await testDb()
    .insert(agentSuggestions)
    .values({
      kind: 'risk_candidate',
      subjectType: 'scope',
      subjectId: scope.id,
      content,
      evidenceIds: [item.id],
      ...patch,
    })
    .returning({ id: agentSuggestions.id });
  if (!row) throw new Error('缺少虚构候选');
  return row;
}

function registered(id: string) {
  return testDb()
    .select()
    .from(riskItems)
    .where(
      and(eq(riskItems.source, 'agent_suggestion'), eq(riskItems.sourceId, id)),
    );
}

async function inaccessible(call: Promise<unknown>) {
  await expect(call).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
}

test('only the current root owner and admin can see and decide a risk candidate', async () => {
  const s = await candidate();
  for (const actor of [root, admin]) {
    expect(await api(actor).suggestion.get(s)).toMatchObject({
      canDecide: true,
    });
    expect(
      (await api(actor).suggestion.listForMe({})).items.map((i) => i.id),
    ).toContain(s.id);
  }
  await inaccessible(api(member).suggestion.get(s));
  await inaccessible(api(member).suggestion.decide(decision(s.id)));
  expect((await api(member).suggestion.listForMe({})).items).toEqual([]);
  expect(
    await api(admin).suggestion.decide({
      ...decision(s.id),
      action: 'reject',
      reason: '虚构依据不足',
    }),
  ).toMatchObject({ status: 'rejected' });
});

test('a reader who cannot read one cited record cannot see the candidate', async () => {
  const db = testDb();
  const [record] = await db
    .insert(workRecords)
    .values({
      ownerId: member.userId,
      createdBy: member.userId,
      updatedBy: member.userId,
      workDate: '2026-12-02',
      scopeId: scope.id,
      doneText: '虚构日报',
    })
    .returning();
  if (!record) throw new Error('缺少虚构日报');
  const s = await candidate({ evidenceIds: [item.id, record.id] });
  expect(await api().suggestion.get(s)).toMatchObject({ canDecide: true });
  await db
    .update(workRecords)
    .set({ scopeId: null })
    .where(eq(workRecords.id, record.id));
  await inaccessible(api().suggestion.get(s));
  await inaccessible(api().suggestion.decide(decision(s.id)));
  expect((await api().suggestion.listForMe({})).items).toEqual([]);
  expect(await api().riskAssist.candidateCount({ scopeId: scope.id })).toEqual({
    count: 0,
  });
});

test('after the root owner changes, the new one sees the candidate and the old one does not', async () => {
  const s = await candidate();
  expect(await api().suggestion.get(s)).toMatchObject({ canDecide: true });
  await testDb()
    .update(scopes)
    .set({ rootOwnerId: member.userId })
    .where(eq(scopes.id, scope.id));
  expect(await api(member).suggestion.get(s)).toMatchObject({
    canDecide: true,
  });
  await inaccessible(api().suggestion.get(s));
  await inaccessible(api().suggestion.decide(decision(s.id)));
});

test('accept rechecks the root owner after a concurrent handover even if the former owner can still read the item', async () => {
  const db = testDb();
  const s = await candidate();
  await db
    .insert(scopeMembers)
    .values({ scopeId: scope.id, userId: root.userId });
  const { pending } = await db.transaction(async (tx) => {
    const [handover] = await tx
      .update(scopes)
      .set({ rootOwnerId: member.userId })
      .where(eq(scopes.id, scope.id))
      .returning({ pid: sql<number>`pg_backend_pid()` });
    expect.assert(handover);
    const pending = Promise.allSettled([
      api().suggestion.decide(decision(s.id)),
    ]);
    // 观察到采纳事务正在等待交接事务的锁，再让交接提交。
    await vi.waitUntil(
      async () => {
        const waiters = await db.execute(sql`select 1 from pg_stat_activity
        where datname = current_database() and ${handover.pid}::int = any(pg_blocking_pids(pid))`);
        return waiters.rows.length > 0;
      },
      { timeout: 5000, interval: 10 },
    );
    return { pending };
  });
  expect(await pending).toMatchObject([
    {
      status: 'rejected',
      reason: { cause: { code: 'INACCESSIBLE' } },
    },
  ]);
  expect(await api().workItem.get({ id: item.id })).toMatchObject({
    id: item.id,
  });
  expect(await registered(s.id)).toHaveLength(0);
  expect(await api(member).suggestion.get(s)).toMatchObject({
    status: 'pending',
    version: 1,
  });
});

test('accept registers a risk as the decider with suggested fields, links and source', async () => {
  const s = await candidate();
  expect(await api(admin).suggestion.decide(decision(s.id))).toMatchObject({
    status: 'accepted',
  });
  const [risk] = await registered(s.id);
  if (!risk) throw new Error('未登记事项');
  expect(risk).toMatchObject({
    kind: 'blocker',
    title: content.title,
    impact: content.impact,
    level: 'L3',
    handlerId: admin.userId,
    response: content.suggestedResponse,
  });
  const detail = await api(admin).risk.get({ id: risk.id });
  expect(detail.links).toHaveLength(2);
  expect(detail.links).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ scopeId: scope.id, workItemId: null }),
      expect.objectContaining({ scopeId: scope.id, workItemId: item.id }),
    ]),
  );
  const [audit] = await testDb()
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.objectId, risk.id),
        eq(auditEvents.action, 'risk.create'),
      ),
    );
  expect(audit).toMatchObject({ actorId: admin.userId, actingAs: 'admin' });
  const notices = await testDb()
    .select()
    .from(notifications)
    .where(
      and(
        eq(notifications.objectId, risk.id),
        eq(notifications.kind, 'risk.level'),
      ),
    );
  expect(notices.map((n) => n.recipientId).sort()).toEqual(
    [root.userId, member.userId, admin.userId].sort(),
  );
});

test('closing a scope prevents acceptance and leaves the candidate pending', async () => {
  const s = await candidate();
  await testDb()
    .update(scopes)
    .set({ status: 'closed' })
    .where(eq(scopes.id, scope.id));
  await expect(api().suggestion.decide(decision(s.id))).rejects.toMatchObject({
    cause: { code: 'INVALID_STATE', message: '项目或版本已不在进行中' },
  });
  expect(await registered(s.id)).toHaveLength(0);
  expect(await api().suggestion.get(s)).toMatchObject({ status: 'pending' });
});

test.each([true, false])(
  'accept uses the displayed targets after a move (another local target remains: %s)',
  async (keepLocal) => {
    const db = testDb();
    const other = await makeProject(db, { rootOwnerId: root.userId });
    const moved = await makeWorkItem(db, {
      scopeId: scope.id,
      ownerId: member.userId,
    });
    const targetIds = keepLocal ? [item.id, moved.id] : [moved.id];
    const s = await candidate({ content: { ...content, targetIds } });
    await db
      .update(workItems)
      .set({ scopeId: other.id })
      .where(eq(workItems.id, moved.id));
    const target = keepLocal
      ? { type: 'work_item', id: item.id }
      : { type: 'scope', id: scope.id };
    expect(await api().suggestion.get(s)).toMatchObject({
      riskCandidate: { targets: [target] },
    });
    await api().suggestion.decide(decision(s.id));
    const [risk] = await registered(s.id);
    expect.assert(risk);
    expect((await api().risk.get({ id: risk.id })).links).toMatchObject([
      { scopeId: scope.id, workItemId: keepLocal ? item.id : null },
    ]);
  },
);

test('accept_adjusted uses and validates the adjusted fields', async () => {
  const s = await candidate();
  const input = { ...decision(s.id), action: 'accept_adjusted' as const };
  const adjusted = {
    kind: 'issue',
    title: ' 已核实的虚构问题 ',
    impact: '影响缩小',
    level: 'L1',
    handlerId: member.userId.toUpperCase(),
    response: '独立跟进',
    links: [{ workItemId: item.id.toUpperCase() }],
  };
  for (const links of [[], [{ scopeId: scope.id, workItemId: item.id }]]) {
    await expect(
      api().suggestion.decide({ ...input, adjusted: { ...adjusted, links } }),
    ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  }
  expect(await registered(s.id)).toHaveLength(0);
  expect(await api().suggestion.decide({ ...input, adjusted })).toMatchObject({
    status: 'accepted_adjusted',
  });
  const [risk] = await registered(s.id);
  if (!risk) throw new Error('未登记调整后的事项');
  expect(risk).toMatchObject({
    kind: 'issue',
    title: '已核实的虚构问题',
    impact: '影响缩小',
    level: 'L1',
    handlerId: member.userId,
    response: '独立跟进',
  });
  expect((await api().risk.get({ id: risk.id })).links).toMatchObject([
    { workItemId: item.id, scopeId: scope.id },
  ]);
});

test('duplicate adjusted links hide unavailable work items and reject readable duplicates as validation errors', async () => {
  const db = testDb();
  const s = await candidate();
  const privateScope = await makeProject(db, { rootOwnerId: member.userId });
  const privateItem = await makeWorkItem(db, {
    scopeId: privateScope.id,
    ownerId: member.userId,
  });
  for (const [id, code] of [
    [randomUUID(), 'INACCESSIBLE'],
    [privateItem.id, 'INACCESSIBLE'],
    [item.id, 'VALIDATION'],
  ] as const) {
    await expect(
      api().suggestion.decide({
        ...decision(s.id),
        action: 'accept_adjusted',
        adjusted: {
          kind: content.kind,
          title: content.title,
          impact: content.impact,
          level: content.suggestedLevel,
          handlerId: root.userId,
          response: content.suggestedResponse,
          links: [{ workItemId: id }, { workItemId: id }],
        },
      }),
    ).rejects.toMatchObject({ cause: { code } });
  }
  expect(await registered(s.id)).toHaveLength(0);
  expect(await api().suggestion.get(s)).toMatchObject({
    status: 'pending',
    version: 1,
  });
});

test('accepting twice fails and leaves a single risk', async () => {
  const s = await candidate();
  const decisions = await Promise.allSettled([
    api().suggestion.decide(decision(s.id)),
    api().suggestion.decide(decision(s.id)),
  ]);
  expect(decisions.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(decisions).toContainEqual(
    expect.objectContaining({
      status: 'rejected',
      reason: expect.objectContaining({
        cause: expect.objectContaining({ code: 'STALE_VERSION' }),
      }),
    }),
  );
  expect(await registered(s.id)).toHaveLength(1);
});

test('the candidate view shows own affected items with dates and counterparts with title, owner and status only', async () => {
  const db = testDb();
  const release = await makeRelease(db, { rootOwnerId: member.userId });
  const peer = await makeWorkItem(db, {
    scopeId: release.id,
    ownerId: member.userId,
    plannedDue: '2026-12-11',
  });
  const [edge] = await db
    .insert(dependencies)
    .values({
      upstreamId: item.id,
      downstreamId: peer.id,
      createdBy: root.userId,
    })
    .returning({ id: dependencies.id });
  expect.assert(edge);
  const cited = await api().risk.create({
    title: '虚构关联事项',
    kind: 'risk',
    handlerId: root.userId,
    links: [{ scopeId: scope.id }],
  });
  const [record] = await db
    .insert(workRecords)
    .values({
      scopeId: scope.id,
      ownerId: member.userId,
      createdBy: member.userId,
      updatedBy: member.userId,
      workDate: '2026-12-03',
      doneText: '虚构联调记录',
    })
    .returning();
  if (!record) throw new Error('缺少虚构日报');
  const s = await candidate({
    content: { ...content, affectedIds: [item.id, peer.id] },
    evidenceIds: [record.id, cited.id, item.id],
  });
  const view = await api().suggestion.get(s);
  expect(view).toMatchObject({
    riskCandidate: {
      scope: { id: scope.id, name: scope.name, kind: 'project' },
      affected: [
        {
          id: item.id,
          crossProject: false,
          canOpen: true,
          plannedDue: '2026-12-09',
          scopeName: scope.name,
        },
        {
          id: peer.id,
          title: peer.title,
          ownerName: '虚构成员',
          status: 'todo',
          crossProject: true,
          canOpen: false,
          plannedDue: null,
          scopeName: null,
        },
      ],
      targets: [
        { type: 'scope', id: scope.id, title: scope.name },
        { type: 'work_item', id: item.id, title: item.title },
      ],
    },
    evidence: [
      {
        id: record.id,
        href: `#/records/feedback/${member.userId}/2026-12-03/${record.id}`,
      },
      { id: cited.id, href: `#/risks/${cited.id}` },
      { id: item.id, href: `#/workitems/${item.id}` },
    ],
  });
  await db
    .update(dependencies)
    .set({ state: 'cancelled', cancelReason: '虚构依赖解除' })
    .where(eq(dependencies.id, edge.id));
  const detached = await api().suggestion.get(s);
  expect(detached).toMatchObject({
    riskCandidate: {
      affected: [
        { id: item.id },
        {
          id: peer.id,
          canOpen: false,
          title: '无权查看的工作项',
          ownerName: null,
          status: null,
          scopeName: null,
          plannedDue: null,
        },
      ],
    },
  });
  expect(JSON.stringify(detached)).not.toContain(peer.title);
  await db
    .insert(projectReleaseLinks)
    .values({ projectId: scope.id, releaseId: release.id });
  await db
    .insert(projectItemRefs)
    .values({ projectId: scope.id, workItemId: peer.id });
  expect(await api().suggestion.get(s)).toMatchObject({
    riskCandidate: {
      affected: [
        { id: item.id },
        {
          id: peer.id,
          crossProject: true,
          canOpen: true,
          plannedDue: '2026-12-11',
          scopeName: release.name,
        },
      ],
    },
  });
  await db
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, release.id));
  const hidden = await api().suggestion.get(s);
  expect(hidden).toMatchObject({
    riskCandidate: {
      affected: [
        { id: item.id },
        {
          id: peer.id,
          title: '某个关闭外发的项目里的工作',
          canOpen: true,
          ownerName: '',
          status: '',
          scopeName: null,
          plannedDue: null,
        },
      ],
    },
  });
  expect(JSON.stringify(hidden)).not.toContain(peer.title);
});

test("listForMe with scopeId returns only that scope's risk candidates", async () => {
  const first = await candidate();
  const second = await candidate();
  const other = await makeProject(testDb(), { rootOwnerId: root.userId });
  await candidate({ subjectId: other.id });
  await candidate({ kind: 'asset_candidate' });
  await candidate({ subjectType: 'user' });
  const filter = { scopeId: scope.id.toUpperCase(), limit: 1 };
  const page = await api(admin).suggestion.listForMe(filter);
  expect(page.items).toHaveLength(1);
  expect(page.nextCursor).toBe(page.items[0]?.id);
  const next = await api(admin).suggestion.listForMe({
    ...filter,
    cursor: page.nextCursor ?? undefined,
  });
  expect(next.nextCursor).toBeNull();
  expect([...page.items, ...next.items].map((i) => i.id).sort()).toEqual(
    [first.id, second.id].sort(),
  );
});

test('candidateCount counts pending candidates the reader can decide', async () => {
  await candidate();
  for (const date of [todayInShanghai(), '2999-01-01']) {
    const s = await candidate();
    await testDb()
      .update(agentSuggestions)
      .set({ status: 'deferred', deferUntil: date })
      .where(eq(agentSuggestions.id, s.id));
  }
  const done = await candidate();
  await testDb()
    .update(agentSuggestions)
    .set({ status: 'accepted' })
    .where(eq(agentSuggestions.id, done.id));
  await candidate({ kind: 'asset_candidate' });
  await candidate({
    subjectId: (await makeProject(testDb(), { rootOwnerId: root.userId })).id,
  });
  const filter = { scopeId: scope.id.toUpperCase() };
  expect(await api().riskAssist.candidateCount(filter)).toEqual({ count: 2 });
  expect(await api(admin).riskAssist.candidateCount(filter)).toEqual({
    count: 2,
  });
  expect(await api(member).riskAssist.candidateCount(filter)).toEqual({
    count: 0,
  });
});

test('risks.get reports fromSuggestion for risks registered from a candidate', async () => {
  const manual = await api().risk.create({
    kind: 'issue',
    title: '虚构手工事项',
    handlerId: root.userId,
  });
  expect(await api().risk.get(manual)).toMatchObject({ fromSuggestion: null });
  const s = await candidate();
  await api().suggestion.decide(decision(s.id));
  const [risk] = await registered(s.id);
  if (!risk) throw new Error('未登记事项');
  const detail = await api(member).risk.get({ id: risk.id });
  expect(detail).toMatchObject({
    fromSuggestion: { id: s.id, decidedByName: '虚构审核人' },
  });
  expect(detail).not.toHaveProperty('sourceId');
  expect(detail).not.toHaveProperty('source');
});
