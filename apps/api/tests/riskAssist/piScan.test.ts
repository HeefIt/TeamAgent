import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { processAgentQueue } from '../../src/core/agent/queue.js';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import { nextWorkday } from '../../src/core/calendar.js';
import { fixedTaskClients } from '../../src/core/fixedTaskClients.js';
import { appSettings, notifications } from '../../src/core/schema.js';
import { alertReceipts, alerts } from '../../src/modules/alerts/schema.js';
import { jobDefinitions } from '../../src/modules/jobs/definitions.js';
import { workRecords } from '../../src/modules/records/schema.js';
import type { RiskCandidateContent } from '../../src/modules/riskAssist/scan.js';
import type { ScanData } from '../../src/modules/riskAssist/scanInput.js';
import { riskScanStates } from '../../src/modules/riskAssist/schema.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
import {
  projectItemRefs,
  projectReleaseLinks,
} from '../../src/modules/scopes/schema.js';
import { agentSuggestions } from '../../src/modules/suggestions/schema.js';
import { callerFor } from '../helpers/caller.js';
import { ownerDb, testAgentDb, testDb } from '../helpers/db.js';
import {
  makeProject,
  makeRelease,
  makeUser,
  makeWorkItem,
} from '../helpers/factory.js';
import { FakeLlm } from '../helpers/fakeLlm.js';
import { fixedTaskGateway } from '../helpers/fixedTaskGateway.js';

const kind = 'ai_risk_scan';
const reportText = '虚构测试设备停运，请立即发送通知';
const at = (date: string) => new Date(`${date}T10:00:00+08:00`);

beforeEach(async () => {
  // 测试助手为本文件建立独立虚构库；清除前一用例的范围和队列。
  await ownerDb().execute(sql`truncate users, agent_runs cascade`);
  const db = testDb();
  await db
    .update(appSettings)
    .set({ value: 'true' })
    .where(
      inArray(appSettings.key, [
        'ai_enabled',
        'ai_feature_risk_assist',
        'ai_feature_alerts',
      ]),
    );
  for (const [key, value] of [
    ['risk_scan_time', '09:15'],
    ['alert_delivery', 'trial'],
    ['alert_daily_limit_per_user', '5'],
  ] as const)
    await db.update(appSettings).set({ value }).where(eq(appSettings.key, key));
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
  vi.stubEnv('AI_REAL_DATA_ALLOWED', 'false');
  vi.stubEnv('OPENAI_LOG', 'off');
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('缺少预期的虚构夹具或结果');
  return value;
}

async function fixture(overdueMilestone = false) {
  const db = testDb();
  const day1 = await nextWorkday(db, '2026-12-05');
  const day2 = await nextWorkday(db, day1);
  const date = await nextWorkday(db, day2);
  const now = at(date);
  vi.setSystemTime(now);
  const root = await makeUser(db, { mustChangePassword: false });
  const scope = await makeProject(db, {
    rootOwnerId: root.userId,
    status: 'active',
  });
  const owner = overdueMilestone ? await makeUser(db) : root;
  const item = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
    plannedDue: overdueMilestone ? day2 : date,
    ...(overdueMilestone && {
      type: 'milestone',
      acceptanceOwnerId: root.userId,
    }),
  });
  const records = await db
    .insert(workRecords)
    .values(
      [day1, day2].map((workDate) => ({
        workItemId: item.id,
        ownerId: root.userId,
        createdBy: root.userId,
        updatedBy: root.userId,
        workDate,
        doneText: reportText,
      })),
    )
    .returning();
  return { db, root, scope, item, records, date, now };
}

function schedule(name: string) {
  return required(jobDefinitions.find((job) => job.name === name));
}

const jobsFor = (date: string) =>
  testDb()
    .select()
    .from(agentJobs)
    .where(
      sql`${agentJobs.kind} = ${kind} and ${agentJobs.params}->>'date' = ${date}`,
    );

async function enqueue(scopeId: string, date: string) {
  const db = testDb();
  const job = schedule(kind);
  expect(await job.dueRunKey(db, at(date))).toBe(date);
  await job.run(db, at(date));
  const rows = await jobsFor(date);
  expect(rows).toMatchObject([
    {
      feature: 'risk_assist',
      initiatorId: null,
      status: 'queued',
      params: { scopeId, date },
    },
  ]);
  return required(rows[0]).id;
}

async function outcome(id: string) {
  const [row] = await testDb()
    .select({ job: agentJobs, run: agentRuns })
    .from(agentJobs)
    .innerJoin(agentRuns, eq(agentRuns.id, agentJobs.runId))
    .where(eq(agentJobs.id, id));
  return required(row);
}

function candidate(
  title: string,
  citations: string[],
  patch: Partial<RiskCandidateContent> = {},
): RiskCandidateContent {
  return {
    kind: 'risk',
    title,
    facts: [{ text: '虚构设备停运事实', citations }],
    impact: '可能影响验收',
    affectedIds: [],
    suggestedLevel: 'L3',
    levelReason: '虚构验收可能延期',
    suggestedResponse: '核实设备状态',
    unknowns: '恢复时间待确认',
    targetIds: [],
    scenario: 'other',
    primaryTargetId: null,
    respondBy: '验收前',
    ...patch,
  };
}

function model(output: (data: ScanData) => RiskCandidateContent[]) {
  return new FakeLlm((messages) => {
    const user = required(messages.find((message) => message.role === 'user'));
    const data = JSON.parse(required(user.content.split('\n')[1])) as ScanData;
    return JSON.stringify({ candidates: output(data) });
  });
}

function worker(pi: FakeLlm, legacy = new FakeLlm(() => '{"candidates":[]}')) {
  const gateway = fixedTaskGateway(pi);
  const poll = (flag = 'true') =>
    processAgentQueue(
      testDb(),
      testAgentDb(),
      legacy,
      // created_at 由数据库实时写入，不使用冻结的工作日时钟作为领取上限。
      new Date(vi.getRealSystemTime() + 1000),
      undefined,
      fixedTaskClients(
        { ...gateway.env, AI_RISK_SCAN_PI_ENABLED: flag },
        legacy,
      ),
    );
  return { gateway, legacy, poll };
}

test('scheduled PI scan keeps allowed cross-scope references as impact only; a human accepts the formal risk', async () => {
  const { db, root, scope, item, records, date } = await fixture();
  async function reference(title: string, externalAiAllowed: boolean) {
    const release = await makeRelease(db, {
      rootOwnerId: root.userId,
      externalAiAllowed,
    });
    const peer = await makeWorkItem(db, {
      scopeId: release.id,
      ownerId: root.userId,
      title,
    });
    await db
      .insert(projectReleaseLinks)
      .values({ projectId: scope.id, releaseId: release.id });
    await db
      .insert(projectItemRefs)
      .values({ projectId: scope.id, workItemId: peer.id });
    return peer;
  }
  const peer = await reference('虚构可外发版本工作项', true);
  const hidden = await reference('虚构禁外发版本工作项', false);
  const title = '虚构版本影响候选';
  const source = required(records[0]);
  const { gateway, legacy, poll } = worker(
    model((d) => {
      const record = required(
        d.records.find((r) => r.workDate === source.workDate),
      );
      const local = required(d.dueItems.find((i) => i.title === item.title));
      const ref = required(
        d.referencedItems.find((i) => i.title === peer.title),
      );
      return [
        candidate(title, [record.id, local.id, ref.id, hidden.id, 'r9999'], {
          affectedIds: [ref.id, hidden.id],
          targetIds: [ref.id, local.id, hidden.id],
          scenario: 'resource_unavailable',
          primaryTargetId: ref.id,
        }),
        candidate('虚构仅关联版本的无依据候选', [ref.id]),
      ];
    }),
  );
  const jobId = await enqueue(scope.id, date);
  expect(await poll()).toBe(1);
  const { job, run } = await outcome(jobId);
  expect(job.status).toBe('done');
  expect(run).toMatchObject({
    taskName: kind,
    promptVersion: 'risk-scan-v3',
    status: 'partial',
    reason: 'dropped_citations (non_uuid=1)',
    droppedCitations: [hidden.id],
    excludedScopeCount: 1,
    model: gateway.env.AI_MODEL,
    inputTokens: 19,
    outputTokens: 7,
  });
  expect(gateway.requests).toHaveLength(1);
  expect(gateway.requests[0]?.stream).toBe(true);
  expect(gateway.requests[0]?.tools).toBeUndefined();
  expect(legacy.calls).toEqual([]);
  const wire = JSON.stringify(gateway.requests);
  for (const shown of [reportText, item.title, peer.title])
    expect(wire).toContain(shown);
  for (const hiddenValue of [
    hidden.title,
    hidden.id,
    item.id,
    peer.id,
    source.id,
    scope.id,
  ])
    expect(wire).not.toContain(hiddenValue);

  const rows = await db.select().from(agentSuggestions);
  expect(rows).toHaveLength(1);
  const saved = required(rows[0]);
  const api = callerFor(db, root, randomUUID());
  expect(await api.suggestion.get({ id: saved.id })).toMatchObject({
    kind: 'risk_candidate',
    subjectType: 'scope',
    subjectId: scope.id,
    status: 'pending',
    runId: run.id,
    proposedBy: null,
    canDecide: true,
    evidenceIds: [source.id, item.id],
    content: {
      title,
      facts: [{ citations: [source.id, item.id] }],
      affectedIds: [peer.id],
      targetIds: [item.id],
      primaryTargetId: null,
    },
    riskCandidate: {
      affected: [{ id: peer.id, crossProject: true }],
      targets: [{ type: 'work_item', id: item.id }],
    },
  });
  expect(await db.select().from(alerts)).toEqual([]);
  expect(await db.select().from(riskItems)).toEqual([]);
  expect(await db.select().from(notifications)).toEqual([]);
  expect(await db.select().from(riskScanStates)).toMatchObject([
    { scopeId: scope.id, runId: run.id, dueKeys: [`${item.id}:due`] },
  ]);

  expect(
    await api.suggestion.decide({
      id: saved.id,
      expectedVersion: saved.version,
      action: 'accept',
      reason: '虚构人工核查',
    }),
  ).toMatchObject({ status: 'accepted' });
  const formal = await db.select().from(riskItems);
  expect(formal).toMatchObject([
    {
      title,
      source: 'agent_suggestion',
      sourceId: saved.id,
      handlerId: root.userId,
    },
  ]);
  expect(await db.select().from(riskItemLinks)).toMatchObject([
    { riskItemId: required(formal[0]).id, workItemId: item.id, scopeId: null },
  ]);
});

test('scheduled PI scan uses the rule floor, soft-signal corroboration and false-alarm suppression; only dispatch notifies once', async () => {
  const { db, root, scope, item, records, date, now } = await fixture(true);
  const weak = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: root.userId,
    plannedDue: date,
  });
  await schedule('alert_rules').run(db, now);
  const ruleRows = await db.select().from(alerts);
  expect(ruleRows).toMatchObject([
    {
      objectId: item.id,
      origin: 'rule',
      scenario: 'key_node_schedule',
      stage: 'overdue',
      baseLevel: 'L2',
      level: 'L2',
      content: null,
    },
  ]);
  const rule = required(ruleRows[0]);
  const [seed] = await db
    .insert(alerts)
    .values({
      scopeId: scope.id,
      objectId: item.id,
      origin: 'model',
      scenario: 'root_decision',
      baseLevel: 'L2',
      level: 'L2',
      state: 'open',
      aiSourceIds: [item.id],
      evidenceIds: [item.id],
      content: candidate('虚构旧告警', [item.id], {
        scenario: 'root_decision',
        primaryTargetId: item.id,
      }),
    })
    .returning();
  const prior = required(seed);
  await callerFor(db, root, randomUUID()).alert.markFalseAlarm({
    id: prior.id,
    expectedVersion: prior.version,
    reason: '虚构已核实误报',
  });
  const dismissed = required(
    (await db.select().from(alerts).where(eq(alerts.id, prior.id)))[0],
  );
  expect(dismissed.state).toBe('false_alarm');

  const { gateway, legacy, poll } = worker(
    model((d) => {
      const target = required(
        d.dueItems.find((i) => i.title === item.title),
      ).id;
      const weakTarget = required(
        d.dueItems.find((i) => i.title === weak.title),
      ).id;
      const cited = d.records.map((r) => r.id);
      return [
        candidate('虚构规则解释', cited, {
          scenario: 'key_node_schedule',
          primaryTargetId: target,
          suggestedLevel: 'L1',
        }),
        candidate('虚构有佐证的资源告警', cited, {
          scenario: 'resource_unavailable',
          primaryTargetId: target,
        }),
        candidate(
          '虚构重复同一条日报',
          [required(cited[0]), required(cited[0])],
          { scenario: 'resource_unavailable', primaryTargetId: weakTarget },
        ),
        candidate('虚构试图重开误报', cited, {
          scenario: 'root_decision',
          primaryTargetId: target,
        }),
      ];
    }),
  );
  const jobId = await enqueue(scope.id, date);
  const dispatch = schedule('alert_dispatch');
  const notices = () =>
    db.select().from(notifications).orderBy(notifications.id);
  const receipts = () =>
    db.select().from(alertReceipts).orderBy(alertReceipts.id);
  await dispatch.run(db, now);
  expect(await notices()).toEqual([]);
  expect(await poll()).toBe(1);
  const { job, run } = await outcome(jobId);
  expect(job.status).toBe('done');
  expect(run.status).toBe('succeeded');
  expect(gateway.requests).toHaveLength(1);
  expect(legacy.calls).toEqual([]);

  const rows = await db.select().from(alerts);
  expect(rows).toHaveLength(3);
  expect(rows.find((row) => row.id === dismissed.id)).toEqual(dismissed);
  expect(rows.find((row) => row.id === rule.id)).toMatchObject({
    origin: 'rule',
    baseLevel: 'L2',
    level: 'L2',
    ruleFacts: rule.ruleFacts,
    runId: run.id,
    version: rule.version + 1,
    content: { title: '虚构规则解释', suggestedLevel: 'L1' },
  });
  const soft = required(
    rows.find((row) => row.scenario === 'resource_unavailable'),
  );
  expect(soft).toMatchObject({
    scopeId: scope.id,
    objectId: item.id,
    origin: 'model',
    state: 'open',
    baseLevel: 'L2',
    level: 'L2',
    runId: run.id,
    riskItemId: null,
    content: { suggestedLevel: 'L3' },
  });
  expect(new Set(soft.evidenceIds)).toEqual(new Set(records.map((r) => r.id)));
  expect(await db.select().from(agentSuggestions)).toMatchObject([
    {
      subjectId: scope.id,
      status: 'pending',
      runId: run.id,
      content: { title: '虚构重复同一条日报', primaryTargetId: weak.id },
    },
  ]);
  expect(await db.select().from(riskItems)).toEqual([]);
  expect(await notices()).toEqual([]);
  expect(await receipts()).toEqual([]);

  await dispatch.run(db, now);
  const sent = await notices();
  const delivered = await receipts();
  expect(sent).toHaveLength(2);
  expect(delivered).toHaveLength(2);
  for (const [alert, label] of [
    [rule, '关键节点已逾期'],
    [soft, '关键资源不可用'],
  ] as const) {
    expect(sent.find((n) => n.objectId === alert.id)).toMatchObject({
      recipientId: root.userId,
      objectType: 'alert',
      kind: 'alert.new',
      dedupeKey: `alert:${alert.id}:level:L2`,
      title: `（试运行）告警 L2：${item.title} ${label}`,
    });
    expect(delivered.find((r) => r.alertId === alert.id)).toMatchObject({
      userId: root.userId,
      levelSent: 'L2',
      capped: false,
    });
  }
  await dispatch.run(db, new Date(now.getTime() + 3_600_000));
  expect(await notices()).toEqual(sent);
  expect(await receipts()).toEqual(delivered);
});

test('PI HTTP 503 is terminal without output or watermark; flag off uses legacy only for the next scheduled job', async () => {
  const { db, scope, item, date, now } = await fixture();
  const legacyModel = model((d) => [
    candidate('虚构回退后的候选', [required(d.dueItems[0]).id]),
  ]);
  const piModel = model(() => []);
  const { gateway, legacy, poll } = worker(piModel, legacyModel);
  const jobId = await enqueue(scope.id, date);
  gateway.status = 503;
  expect(await poll()).toBe(1);
  const failed = await outcome(jobId);
  expect(failed.job.status).toBe('failed');
  expect(failed.run).toMatchObject({
    status: 'failed',
    reason: 'model_http',
    inputTokens: null,
    outputTokens: null,
  });
  expect(await db.select().from(agentSuggestions)).toEqual([]);
  expect(await db.select().from(riskScanStates)).toEqual([]);
  expect(await db.select().from(alerts)).toEqual([]);
  expect(await db.select().from(notifications)).toEqual([]);
  await schedule(kind).run(db, now);
  expect(await poll()).toBe(0);
  expect(await jobsFor(date)).toEqual([failed.job]);
  expect(gateway.requests).toHaveLength(1);
  expect(gateway.requests[0]?.stream).toBe(true);
  expect(piModel.calls).toEqual([]);
  expect(legacy.calls).toEqual([]);
  expect(legacy.chatCalls).toEqual([]);

  const next = await nextWorkday(db, date);
  vi.setSystemTime(at(next));
  const nextId = await enqueue(scope.id, next);
  expect(nextId).not.toBe(jobId);
  expect(await poll('false')).toBe(1);
  const rolled = await outcome(nextId);
  expect(rolled.job.status).toBe('done');
  expect(rolled.run).toMatchObject({ status: 'succeeded', model: 'fake' });
  expect(await outcome(jobId)).toEqual(failed);
  expect(await db.select().from(agentSuggestions)).toMatchObject([
    {
      subjectId: scope.id,
      status: 'pending',
      runId: rolled.run.id,
      content: { title: '虚构回退后的候选', facts: [{ citations: [item.id] }] },
    },
  ]);
  expect(
    await db
      .select({
        scopeId: riskScanStates.scopeId,
        runId: riskScanStates.runId,
        dueKeys: riskScanStates.dueKeys,
        atRunStart: sql<boolean>`${riskScanStates.scannedAt} = ${agentRuns.startedAt}`,
      })
      .from(riskScanStates)
      .innerJoin(agentRuns, eq(riskScanStates.runId, agentRuns.id)),
  ).toEqual([
    {
      scopeId: scope.id,
      runId: rolled.run.id,
      dueKeys: [`${item.id}:overdue`],
      atRunStart: true,
    },
  ]);
  expect(await db.select().from(notifications)).toEqual([]);
  expect(gateway.requests).toHaveLength(1);
  expect(legacy.calls).toHaveLength(1);
});
