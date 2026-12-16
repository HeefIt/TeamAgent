import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import { nextWorkday } from '../../src/core/calendar.js';
import { runCommand } from '../../src/core/command.js';
import { appSettings, auditEvents } from '../../src/core/schema.js';
import { refreshScopeAlerts } from '../../src/modules/alerts/ruleJob.js';
import { alertReceipts, alerts } from '../../src/modules/alerts/schema.js';
import { dependencies } from '../../src/modules/dependencies/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import {
  projectItemRefs,
  projectReleaseLinks,
  scopes,
} from '../../src/modules/scopes/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { callerFor } from '../helpers/caller.js';
import { ownerDb, testDb } from '../helpers/db.js';
import {
  makeProject,
  makeRelease,
  makeUser,
  makeWorkItem,
} from '../helpers/factory.js';

const marker = '仅在模型正文出现的虚构标记';
const date = '2026-12-06';
async function fixture(
  origin: 'rule' | 'model' = 'rule',
  makeScope = makeProject,
) {
  const db = testDb();
  const root = await makeUser(db, {
    mustChangePassword: false,
    displayName: '虚构根负责人',
  });
  const owner = await makeUser(db, {
    mustChangePassword: false,
    displayName: '虚构节点负责人',
  });
  const scope = await makeScope(db, { rootOwnerId: root.userId });
  const item = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
    type: 'milestone',
    acceptanceOwnerId: root.userId,
  });
  const author = await makeUser(db);
  const [record] = await db
    .insert(workRecords)
    .values({
      workItemId: item.id,
      ownerId: author.userId,
      createdBy: author.userId,
      updatedBy: author.userId,
      workDate: await nextWorkday(db, '2026-12-05'),
      doneText: '虚构进展',
    })
    .returning();
  if (!record) throw new Error('缺少日报');
  const scenario =
    origin === 'rule' ? 'key_node_schedule' : 'resource_unavailable';
  const [alert] = await db
    .insert(alerts)
    .values({
      scopeId: scope.id,
      objectId: item.id,
      origin,
      scenario,
      stage: origin === 'rule' ? 'overdue' : null,
      baseLevel: 'L2',
      level: 'L2',
      state: 'open',
      ruleFacts: { plannedDue: '2026-12-03', overdueWorkdays: 1 },
      content: {
        kind: 'issue',
        title: marker,
        facts: [{ text: marker, citations: [record.id, item.id] }],
        impact: marker,
        affectedIds: [item.id],
        suggestedLevel: 'L3',
        levelReason: marker,
        suggestedResponse: marker,
        unknowns: marker,
        targetIds: [item.id],
        scenario,
        primaryTargetId: item.id,
        respondBy: marker,
      },
      evidenceIds: [record.id, item.id],
      aiSourceIds: [record.id, item.id],
    })
    .returning();
  if (!alert) throw new Error('缺少测试告警');
  await db.insert(alertReceipts).values({
    alertId: alert.id,
    userId: owner.userId,
    levelSent: 'L2',
    notifiedAt: new Date(),
  });
  return {
    db,
    root,
    owner,
    scope,
    item,
    record,
    alert,
    id: { id: alert.id },
    rootApi: callerFor(db, root).alert,
    ownerApi: callerFor(db, owner).alert,
  };
}

test.each(['rule', 'model'] as const)(
  'get and list return the complete restricted view for a %s alert',
  async (origin) => {
    const f = await fixture(origin);
    const reader =
      origin === 'rule'
        ? await makeUser(f.db, { mustChangePassword: false })
        : f.root;
    if (origin === 'rule') {
      await f.db
        .update(alerts)
        .set({ content: null, level: 'L3' })
        .where(eq(alerts.id, f.id.id));
      await f.db
        .update(scopes)
        .set({ externalAiAllowed: false })
        .where(eq(scopes.id, f.scope.id));
    } else {
      // 交接后保留工作项读权，单独失去他人日报的读权。
      await f.db
        .update(scopes)
        .set({ rootOwnerId: f.owner.userId })
        .where(eq(scopes.id, f.scope.id));
      await f.db
        .update(workItems)
        .set({ ownerId: reader.userId })
        .where(eq(workItems.id, f.item.id));
    }
    const at = new Date(`${date}T10:00:00+08:00`);
    await f.db.insert(alertReceipts).values({
      alertId: f.id.id,
      userId: reader.userId,
      levelSent: origin === 'rule' ? 'L3' : 'L2',
      notifiedAt: at,
      acknowledgedAt: at,
    });
    await f.db
      .update(alerts)
      .set({ escalatedAt: at, escalatedTo: 'L3' })
      .where(eq(alerts.id, f.id.id));
    const expected = {
      id: f.id.id,
      version: 1,
      level: origin === 'rule' ? 'L3' : 'L2',
      state: 'open',
      createdAt: f.alert.createdAt.toISOString(),
      mine: { notifiedAt: at.toISOString(), acknowledgedAt: at.toISOString() },
      can: {
        acknowledge: false,
        falseAlarm: false,
        revoke: false,
        register: false,
      },
      affectedForMe: [],
      scopeId: null,
      scopeName: null,
      scenario: null,
      stage: null,
      origin: null,
      object: null,
      ruleFacts: null,
      ai: { status: 'hidden' },
      acknowledgements: [],
      escalated: null,
      falseAlarm: null,
      risk: null,
      wouldNotify: null,
    };
    const api = callerFor(f.db, reader).alert;
    expect(await api.get(f.id)).toEqual(expected);
    expect(await api.list({ tab: 'mine' })).toEqual({
      items: [expected],
      nextCursor: null,
    });
  },
);

test('affectedForMe follows a referenced parent in the current release after the alert object moves', async () => {
  const f = await fixture('rule', makeRelease);
  const destination = await makeRelease(f.db, { rootOwnerId: f.root.userId });
  const parent = await makeWorkItem(f.db, {
    scopeId: destination.id,
    ownerId: f.root.userId,
  });
  await callerFor(f.db, f.root).workItem.move({
    id: f.item.id,
    expectedVersion: f.item.version,
    scopeId: destination.id,
    parentId: parent.id,
  });
  const reader = await makeUser(f.db, { mustChangePassword: false });
  const hiddenOwner = await makeUser(f.db);
  const visibleProject = await makeProject(f.db, {
    rootOwnerId: reader.userId,
  });
  const hiddenProject = await makeProject(f.db, {
    rootOwnerId: hiddenOwner.userId,
  });
  for (const project of [visibleProject, hiddenProject]) {
    await f.db
      .insert(projectReleaseLinks)
      .values({ projectId: project.id, releaseId: destination.id });
    await f.db
      .insert(projectItemRefs)
      .values({ projectId: project.id, workItemId: parent.id });
  }
  const visible = await makeWorkItem(f.db, {
    scopeId: visibleProject.id,
    ownerId: reader.userId,
  });
  await makeWorkItem(f.db, {
    scopeId: hiddenProject.id,
    ownerId: hiddenOwner.userId,
  });
  await f.db.insert(alertReceipts).values({
    userId: reader.userId,
    alertId: f.id.id,
    notifiedAt: new Date(),
    levelSent: 'L3',
  });
  const view = await callerFor(f.db, reader).alert.get(f.id);
  expect(view.object).toBeNull();
  expect(view.affectedForMe.map((i) => i.id)).toEqual([visible.id]);
});

test('revoking the older of two false alarms leaves the newer suppression available for a rule upgrade', async () => {
  const f = await fixture();
  const api = callerFor(f.db, f.root);
  await f.db
    .update(scopes)
    .set({ status: 'active' })
    .where(eq(scopes.id, f.scope.id));
  await api.condition.create({
    kind: 'milestone_required',
    text: '虚构签收条件',
    workItemId: f.item.id,
    scopeId: f.scope.id,
  });
  const refresh = (day: string) =>
    runCommand(
      f.db,
      { name: 'test.refresh', actor: f.root, input: { day } },
      (c) => refreshScopeAlerts(c, f.scope.id, day),
    );
  const rows = () =>
    f.db.select().from(alerts).where(eq(alerts.objectId, f.item.id));
  await f.db
    .update(workItems)
    .set({ plannedDue: date })
    .where(eq(workItems.id, f.item.id));
  await f.db
    .update(alerts)
    .set({ level: 'L1', baseLevel: 'L1', stage: 'due' })
    .where(eq(alerts.id, f.id.id));
  await api.alert.markFalseAlarm({
    ...f.id,
    expectedVersion: 1,
    reason: '第一次核实',
  });
  await f.db
    .update(workItems)
    .set({ plannedDue: null })
    .where(eq(workItems.id, f.item.id));
  await refresh(date);
  await f.db
    .update(workItems)
    .set({ plannedDue: date })
    .where(eq(workItems.id, f.item.id));
  await refresh(date);
  const original = (await rows()).find((a) => a.id === f.id.id);
  const newer = (await rows()).find((a) => a.id !== f.id.id);
  if (!original?.conditionClearedAt || !newer)
    throw new Error('未生成新的规则告警');
  expect(newer).toMatchObject({ state: 'open', level: 'L1' });
  await api.alert.markFalseAlarm({
    id: newer.id,
    expectedVersion: newer.version,
    reason: '第二次核实',
  });
  const before = (await rows()).sort((a, b) => a.id.localeCompare(b.id));
  await expect(
    api.alert.revokeFalseAlarm({ ...f.id, expectedVersion: original.version }),
  ).rejects.toMatchObject({ cause: { code: 'OPERATION_CONFLICT' } });
  expect((await rows()).sort((a, b) => a.id.localeCompare(b.id))).toEqual(
    before,
  );
  await refresh(await nextWorkday(f.db, date));
  const after = await rows();
  expect(after.find((a) => a.id === original.id)).toEqual(original);
  expect(after.find((a) => a.id === newer.id)).toMatchObject({
    state: 'open',
    level: 'L2',
    stage: 'overdue',
    falseAlarmAt: null,
  });
});

test('a full-length item title leaves room for the scenario and its draft registers unchanged', async () => {
  const f = await fixture();
  const title = '测'.repeat(200);
  await f.db
    .update(workItems)
    .set({ title })
    .where(eq(workItems.id, f.item.id));
  const draft = await f.ownerApi.registrationDraft(f.id);
  const suffix = ' 关键节点已逾期';
  expect(draft.title).toBe(title.slice(0, 200 - suffix.length) + suffix);
  const { riskItemId } = await f.ownerApi.register({
    ...f.id,
    expectedVersion: 1,
    risk: draft,
  });
  expect(
    await callerFor(f.db, f.owner).risk.get({ id: riskItemId }),
  ).toMatchObject({ title: draft.title });
});

test('a resolved registration blocks revocation only while its condition is still suppressed', async () => {
  const f = await fixture();
  await f.ownerApi.markFalseAlarm({
    ...f.id,
    expectedVersion: 1,
    reason: '已确认',
  });
  const api = callerFor(f.db, f.root);
  const risk = await api.risk.create({
    kind: 'risk',
    title: '虚构已关闭事项',
    handlerId: f.root.userId,
  });
  await api.risk.close({
    id: risk.id,
    expectedVersion: 1,
    closeResult: '已解决',
  });
  const [closed] = await f.db
    .insert(alerts)
    .values({
      scopeId: f.scope.id,
      objectId: f.item.id,
      origin: 'rule',
      scenario: 'key_node_schedule',
      stage: 'overdue',
      baseLevel: 'L2',
      level: 'L2',
      state: 'resolved',
      riskItemId: risk.id,
    })
    .returning({ id: alerts.id });
  expect.assert(closed);
  const revoke = () =>
    f.rootApi.revokeFalseAlarm({ ...f.id, expectedVersion: 2 });
  await expect(revoke()).rejects.toMatchObject({
    cause: { code: 'OPERATION_CONFLICT' },
  });
  await f.db
    .update(alerts)
    .set({ conditionClearedAt: new Date() })
    .where(eq(alerts.id, closed.id));
  expect(await revoke()).toEqual({ version: 3 });
});

test('a recipient sees the rule layer; the AI layer shows ready for the root owner and hidden for the milestone owner', async () => {
  const f = await fixture();
  expect(await f.rootApi.get(f.id)).toMatchObject({
    ai: {
      status: 'ready',
      content: {
        title: marker,
        facts: [
          {
            citations: [
              { id: f.record.id, type: 'record', canOpen: true },
              { id: f.item.id, type: 'item', canOpen: true },
            ],
          },
        ],
        affected: [{ id: f.item.id, canOpen: true }],
      },
    },
  });
  const hidden = await f.ownerApi.get(f.id);
  expect(hidden).toMatchObject({
    object: { id: f.item.id },
    ruleFacts: { overdueWorkdays: 1 },
    ai: { status: 'hidden' },
  });
  expect(JSON.stringify(hidden)).not.toContain(marker);
  await f.db.insert(alertReceipts).values({
    alertId: f.id.id,
    userId: f.root.userId,
    levelSent: 'L2',
    notifiedAt: new Date(),
  });
  const next = await makeUser(f.db);
  // 根负责人交接后再读，原收件记录仍允许进入详情。
  await f.db
    .update(scopes)
    .set({ rootOwnerId: next.userId })
    .where(eq(scopes.id, f.scope.id));
  expect((await f.rootApi.get(f.id)).ai).toEqual({ status: 'hidden' });
});

test('someone with no receipt who is neither root owner nor admin gets INACCESSIBLE', async () => {
  const f = await fixture();
  const other = await makeUser(f.db, { mustChangePassword: false });
  const api = callerFor(f.db, other).alert;
  await expect(api.get(f.id)).rejects.toMatchObject({
    cause: { code: 'INACCESSIBLE' },
  });
  const otherScope = await makeProject(f.db, { rootOwnerId: other.userId });
  const downstream = await makeWorkItem(f.db, {
    scopeId: otherScope.id,
    ownerId: other.userId,
  });
  await f.db.insert(dependencies).values({
    upstreamId: f.item.id,
    downstreamId: downstream.id,
    createdBy: f.root.userId,
    state: 'unmet',
  });
  await f.db.insert(alertReceipts).values({
    alertId: f.id.id,
    userId: other.userId,
    levelSent: 'L3',
    notifiedAt: new Date(),
  });
  expect(await api.get(f.id)).toMatchObject({
    scopeName: null,
    object: null,
    ruleFacts: null,
    ai: { status: 'hidden' },
    affectedForMe: [{ id: downstream.id, canOpen: true }],
    can: { falseAlarm: false, register: false },
  });
  await f.db
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, otherScope.id));
  expect((await api.get(f.id)).affectedForMe).toMatchObject([
    {
      id: downstream.id,
      title: '某个关闭外发的项目里的工作',
      canOpen: true,
      plannedDue: null,
    },
  ]);
  await expect(api.registrationDraft(f.id)).rejects.toMatchObject({
    cause: { code: 'INACCESSIBLE' },
  });
});

test('ai status reports pending while the scan runs and the right reason when there is no explanation', async () => {
  const f = await fixture();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${date}T10:00:00+08:00`));
  try {
    await f.db
      .update(alerts)
      .set({ content: null })
      .where(eq(alerts.id, f.id.id));
    const setting = (key: string, value: string) =>
      ownerDb()
        .update(appSettings)
        .set({ value })
        .where(eq(appSettings.key, key));
    await setting('ai_feature_risk_assist', 'false');
    const status = async () => (await f.rootApi.get(f.id)).ai;
    expect(await status()).toEqual({
      status: 'none',
      reason: 'risk_assist_off',
    });
    await setting('ai_enabled', 'true');
    await setting('ai_feature_risk_assist', 'true');
    await f.db
      .update(scopes)
      .set({ externalAiAllowed: false })
      .where(eq(scopes.id, f.scope.id));
    expect(await status()).toEqual({
      status: 'none',
      reason: 'scope_external_disabled',
    });
    await f.db
      .update(scopes)
      .set({ externalAiAllowed: true })
      .where(eq(scopes.id, f.scope.id));
    const params = { scopeId: f.scope.id, date };
    const run = {
      feature: 'risk_assist' as const,
      taskName: 'ai_risk_scan',
      promptVersion: 'risk-scan-v3',
      params,
    };
    await ownerDb()
      .insert(agentRuns)
      .values({
        ...run,
        status: 'failed',
        params: { ...params, date: '2026-12-03' },
      });
    expect(await status()).toEqual({ status: 'none', reason: null });
    await ownerDb()
      .insert(agentRuns)
      .values({ ...run, status: 'skipped', reason: 'quota_exhausted' });
    expect(await status()).toEqual({
      status: 'none',
      reason: 'quota_exhausted',
    });
    await ownerDb()
      .insert(agentRuns)
      .values({ ...run, status: 'failed' });
    expect(await status()).toEqual({ status: 'none', reason: 'failed' });
    await ownerDb().insert(agentJobs).values({
      kind: 'ai_risk_scan',
      feature: 'risk_assist',
      params,
      status: 'running',
    });
    expect(await status()).toEqual({ status: 'pending' });
  } finally {
    vi.useRealTimers();
  }
});

test('the root owner sees wouldNotify in trial mode; other viewers do not', async () => {
  const f = await fixture();
  expect((await f.rootApi.get(f.id)).wouldNotify).toEqual(['虚构节点负责人']);
  expect((await f.ownerApi.get(f.id)).wouldNotify).toBeNull();
});

test("acknowledge writes only the caller's receipt and is idempotent", async () => {
  const f = await fixture();
  await expect(f.rootApi.acknowledge(f.id)).rejects.toMatchObject({
    cause: { code: 'INACCESSIBLE' },
  });
  await f.db.insert(alertReceipts).values({
    alertId: f.id.id,
    userId: f.root.userId,
    levelSent: 'L2',
    notifiedAt: new Date(),
  });
  const keyed = callerFor(f.db, f.owner, '已收到').alert;
  await keyed.acknowledge(f.id);
  const first = await f.ownerApi.get(f.id);
  await keyed.acknowledge(f.id);
  await f.ownerApi.acknowledge(f.id);
  expect((await f.ownerApi.get(f.id)).mine).toEqual(first.mine);
  expect(await f.rootApi.get(f.id)).toMatchObject({
    mine: { acknowledgedAt: null },
    acknowledgements: [{ name: '虚构节点负责人', at: expect.any(String) }],
  });
});

test('concurrent acknowledgements write one audit event for the same receipt', async () => {
  const f = await fixture();
  await Promise.all(
    Array.from({ length: 5 }, () => f.ownerApi.acknowledge(f.id)),
  );
  const [receipt] = await f.db
    .select()
    .from(alertReceipts)
    .where(eq(alertReceipts.alertId, f.id.id));
  if (!receipt) throw new Error('缺少收件记录');
  expect(
    await f.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, receipt.id)),
  ).toHaveLength(1);
});

test('rule facts project cross-project upstream fields and mask a project that disables external AI', async () => {
  const f = await fixture();
  const other = await makeUser(f.db);
  const scope = await makeProject(f.db, {
    rootOwnerId: other.userId,
    externalAiAllowed: true,
  });
  const peer = await makeWorkItem(f.db, {
    scopeId: scope.id,
    ownerId: other.userId,
  });
  const [edge] = await f.db
    .insert(dependencies)
    .values({
      upstreamId: peer.id,
      downstreamId: f.item.id,
      state: 'unmet',
      createdBy: f.root.userId,
    })
    .returning();
  if (!edge) throw new Error('缺少依赖');
  await f.db
    .update(alerts)
    .set({
      scenario: 'dependency_stalled',
      stage: null,
      ruleFacts: {
        keyNodeId: f.item.id,
        upstream: [
          { itemId: peer.id, dependencyId: edge.id, overdueWorkdays: 4 },
        ],
      },
    })
    .where(eq(alerts.id, f.id.id));
  const facts = async () => (await f.ownerApi.get(f.id)).ruleFacts;
  expect((await facts())?.upstream).toEqual([
    { title: peer.title, ownerName: '虚构成员', status: peer.status },
  ]);
  await f.db
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, scope.id));
  const hidden = JSON.stringify(await facts());
  expect(hidden).toContain('某个关闭外发的项目里的工作');
  expect(hidden).not.toContain(peer.title);
  expect(hidden).not.toContain(edge.id);
});

test('a false alarm needs a reason, works only on open alerts, and only the root owner can revoke it', async () => {
  const f = await fixture();
  const input = { ...f.id, expectedVersion: 1 };
  await expect(
    f.ownerApi.markFalseAlarm({ ...input, reason: ' ' }),
  ).rejects.toMatchObject({
    cause: { code: 'VALIDATION', message: '判定误报要写明原因' },
  });
  await f.ownerApi.markFalseAlarm({ ...input, reason: '已核实' });
  expect(await f.rootApi.get(f.id)).toMatchObject({
    state: 'false_alarm',
    falseAlarm: { byName: '虚构节点负责人', reason: '已核实' },
    can: { revoke: true },
  });
  const current = { ...f.id, expectedVersion: 2 };
  await expect(
    f.ownerApi.markFalseAlarm({ ...current, reason: '再判' }),
  ).rejects.toMatchObject({ cause: { code: 'INVALID_STATE' } });
  await expect(f.ownerApi.revokeFalseAlarm(current)).rejects.toMatchObject({
    cause: { code: 'INACCESSIBLE' },
  });
  await f.rootApi.revokeFalseAlarm(current);
  expect(await f.rootApi.get(f.id)).toMatchObject({
    state: 'open',
    version: 3,
    falseAlarm: null,
  });
});

test('a model alert can be handled by the root owner only', async () => {
  const f = await fixture('model');
  await f.db
    .update(alerts)
    .set({ aiSourceIds: [f.item.id] })
    .where(eq(alerts.id, f.id.id));
  expect(await f.ownerApi.get(f.id)).toMatchObject({
    ai: { status: 'ready' },
    can: { falseAlarm: false, register: false },
  });
  await expect(
    f.ownerApi.markFalseAlarm({ ...f.id, expectedVersion: 1, reason: '核实' }),
  ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
  expect(await f.rootApi.get(f.id)).toMatchObject({
    can: { falseAlarm: true, register: true },
  });
});

test('an administrator can handle a model alert without a receipt and sees it in scopes', async () => {
  const f = await fixture('model');
  const admin = await makeUser(f.db, {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  });
  const api = callerFor(f.db, admin).alert;
  expect(await api.get(f.id)).toMatchObject({
    ai: { status: 'ready' },
    wouldNotify: null,
    can: { acknowledge: false, register: true, falseAlarm: true },
  });
  expect(
    (await api.list({ tab: 'scopes', scopeId: f.scope.id })).items.map(
      (r) => r.id,
    ),
  ).toEqual([f.id.id]);
  expect((await api.list({ tab: 'mine', scopeId: f.scope.id })).items).toEqual(
    [],
  );
  await api.markFalseAlarm({ ...f.id, expectedVersion: 1, reason: '虚构核对' });
  expect(
    await f.db
      .select({ role: auditEvents.actingAs })
      .from(auditEvents)
      .where(eq(auditEvents.objectId, f.id.id)),
  ).toEqual([{ role: 'admin' }]);
});

test('revoking an old false alarm cannot replace a newer active alert for the same object and scenario', async () => {
  const f = await fixture();
  await f.ownerApi.markFalseAlarm({
    ...f.id,
    expectedVersion: 1,
    reason: '已确认',
  });
  await f.db.insert(alerts).values({
    scopeId: f.scope.id,
    objectId: f.item.id,
    origin: 'rule',
    scenario: 'key_node_schedule',
    stage: 'overdue',
    baseLevel: 'L2',
    level: 'L2',
    state: 'open',
  });
  await expect(
    f.rootApi.revokeFalseAlarm({ ...f.id, expectedVersion: 2 }),
  ).rejects.toMatchObject({ cause: { code: 'OPERATION_CONFLICT' } });
  expect(await f.rootApi.get(f.id)).toMatchObject({
    state: 'false_alarm',
    version: 2,
  });
});

test('the draft for a viewer without the AI layer holds no model text', async () => {
  const f = await fixture();
  const draft = await f.ownerApi.registrationDraft(f.id);
  expect(draft).toMatchObject({
    kind: 'risk',
    title: `${f.item.title} 关键节点已逾期`,
    level: 'L2',
    handlerId: f.owner.userId,
    response: '',
    links: [{ workItemId: f.item.id, scopeId: f.scope.id }],
  });
  expect(draft.impact).toContain('1');
  expect(JSON.stringify(draft)).not.toContain(marker);
  expect(await f.rootApi.registrationDraft(f.id)).toMatchObject({
    kind: 'issue',
    title: marker,
    impact: `${marker}\n${marker}`,
    response: marker,
    level: 'L2',
  });
});

test("unacknowledgedCount counts open alerts with the caller's unacknowledged receipt; scopeAlertCount is null for non root owners", async () => {
  const f = await fixture();
  const scope = { scopeId: f.scope.id };
  expect(await f.ownerApi.unacknowledgedCount()).toBe(1);
  expect(await f.rootApi.scopeAlertCount(scope)).toBe(1);
  expect(await f.ownerApi.scopeAlertCount(scope)).toBeNull();
  await f.ownerApi.acknowledge(f.id);
  expect(await f.ownerApi.unacknowledgedCount()).toBe(0);
  await f.rootApi.markFalseAlarm({
    ...f.id,
    expectedVersion: 1,
    reason: '已核对',
  });
  expect(await f.rootApi.scopeAlertCount(scope)).toBe(0);
});

test('list filters before pagination and separates receipts from owned scopes', async () => {
  const f = await fixture();
  const item = await makeWorkItem(f.db, {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
  });
  const [second] = await f.db
    .insert(alerts)
    .values({
      scopeId: f.scope.id,
      objectId: item.id,
      origin: 'rule',
      scenario: 'acceptance_failed',
      state: 'open',
      baseLevel: 'L2',
      level: 'L2',
    })
    .returning();
  if (!second) throw new Error('缺少告警');
  const filter = {
    scopeId: f.scope.id,
    tab: 'scopes' as const,
    state: 'active' as const,
    limit: 1,
  };
  const first = await f.rootApi.list(filter);
  expect(first.items).toHaveLength(1);
  expect(first.nextCursor).toBe(first.items[0]?.id);
  const next = await f.rootApi.list({
    ...filter,
    cursor: first.nextCursor ?? undefined,
  });
  expect(new Set([...first.items, ...next.items].map((i) => i.id))).toEqual(
    new Set([second.id, f.id.id]),
  );
  expect(next.nextCursor).toBeNull();
  expect((await f.ownerApi.list(filter)).items).toEqual([]);
  expect(
    (await f.ownerApi.list({ ...filter, tab: 'mine' })).items.map((i) => i.id),
  ).toEqual([f.id.id]);
  expect((await f.rootApi.list({ ...filter, tab: 'mine' })).items).toEqual([]);
});

test('list filters by level before limiting and advances the cursor between matching alerts', async () => {
  const f = await fixture();
  const [firstId, secondId, thirdId] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ].sort();
  for (const [id, level] of [
    [firstId, 'L2'],
    [secondId, 'L3'],
    [thirdId, 'L3'],
  ] as const) {
    const item = await makeWorkItem(f.db, {
      scopeId: f.scope.id,
      ownerId: f.owner.userId,
    });
    await f.db.insert(alerts).values({
      id,
      scopeId: f.scope.id,
      objectId: item.id,
      origin: 'rule',
      scenario: 'dependency_stalled',
      state: 'open',
      baseLevel: 'L2',
      level,
    });
  }
  const filter = {
    scopeId: f.scope.id,
    tab: 'scopes' as const,
    level: 'L3' as const,
    limit: 1,
  };
  const first = await f.rootApi.list(filter);
  expect(first.items.map(({ id }) => id)).toEqual([secondId]);
  expect(first.nextCursor).toBe(secondId);
  const next = await f.rootApi.list({ ...filter, cursor: secondId });
  expect(next.items.map(({ id }) => id)).toEqual([thirdId]);
  expect(next.nextCursor).toBeNull();
});

test('the model notice distinguishes pending, blocked and already notified using the current root permissions', async () => {
  const f = await fixture('model');
  const admin = await makeUser(f.db, {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  });
  const api = callerFor(f.db, admin).alert;
  expect(await api.get(f.id)).toMatchObject({ rootOwnerNotice: 'pending' });
  const hiddenScope = await makeProject(f.db, { rootOwnerId: f.owner.userId });
  const hidden = await makeWorkItem(f.db, {
    ownerId: f.owner.userId,
    scopeId: hiddenScope.id,
  });
  await f.db
    .update(alerts)
    .set({ aiSourceIds: [hidden.id] })
    .where(eq(alerts.id, f.id.id));
  expect(await api.get(f.id)).toMatchObject({ rootOwnerNotice: 'blocked' });
  await f.db.insert(alertReceipts).values({
    alertId: f.id.id,
    userId: f.root.userId,
    levelSent: 'L2',
    notifiedAt: new Date(),
  });
  expect(await api.get(f.id)).toMatchObject({ rootOwnerNotice: 'notified' });
});

test.each(['model', 'rule'] as const)(
  'the old root cannot dismiss or revoke a moved %s alert without object access',
  async (origin) => {
    const f = await fixture(origin);
    const source = await makeWorkItem(f.db, {
      scopeId: f.scope.id,
      ownerId: f.root.userId,
    });
    await f.db
      .update(alerts)
      .set({ aiSourceIds: [source.id] })
      .where(eq(alerts.id, f.id.id));
    const destination = await makeProject(f.db, {
      rootOwnerId: f.owner.userId,
    });
    await f.db
      .update(workItems)
      .set({ scopeId: destination.id, acceptanceOwnerId: f.owner.userId })
      .where(eq(workItems.id, f.item.id));
    const handle = { ...f.id, expectedVersion: 1 };
    expect(await f.rootApi.get(f.id)).toMatchObject({
      object: null,
      can: { falseAlarm: false },
    });
    await expect(
      f.rootApi.markFalseAlarm({ ...handle, reason: '已核实' }),
    ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
    await f.db
      .update(alerts)
      .set({
        state: 'false_alarm',
        falseAlarmAt: new Date(),
        falseAlarmBy: f.owner.userId,
        falseAlarmLevel: 'L2',
        falseAlarmReason: '已检查',
      })
      .where(eq(alerts.id, f.id.id));
    expect(await f.rootApi.get(f.id)).toMatchObject({ can: { revoke: false } });
    await expect(f.rootApi.revokeFalseAlarm(handle)).rejects.toMatchObject({
      cause: { code: 'INACCESSIBLE' },
    });
  },
);
