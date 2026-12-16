import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { processAgentQueue } from '../../src/core/agent/queue.js';
import { agentRuns } from '../../src/core/agent/schema.js';
import { previousWorkday, todayInShanghai } from '../../src/core/calendar.js';
import { fixedTaskClients } from '../../src/core/fixedTaskClients.js';
import { appSettings, auditEvents } from '../../src/core/schema.js';
import { dependencies } from '../../src/modules/dependencies/schema.js';
import { jobDefinitions } from '../../src/modules/jobs/definitions.js';
import { workRecords } from '../../src/modules/records/schema.js';
import type { AnalysisData } from '../../src/modules/riskAssist/analysisInput.js';
import { riskAnalyses } from '../../src/modules/riskAssist/schema.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
import { scopes } from '../../src/modules/scopes/schema.js';
import { callerFor } from '../helpers/caller.js';
import { ownerDb, testAgentDb, testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';
import { FakeLlm } from '../helpers/fakeLlm.js';
import { fixedTaskGateway } from '../helpers/fixedTaskGateway.js';

const kind = 'ai_risk_analysis';
const recordText = '虚构可外发联调日报';
const privateResult = '虚构风险影响分析，仅供发起人';
const opaque = '某个关闭外发的项目里的工作';

beforeEach(async () => {
  await ownerDb().execute(sql`truncate users, agent_runs cascade`);
  const db = testDb();
  await db
    .update(appSettings)
    .set({ value: 'true' })
    .where(inArray(appSettings.key, ['ai_enabled', 'ai_feature_risk_assist']));
  await db
    .update(appSettings)
    .set({ value: '1' })
    .where(eq(appSettings.key, 'risk_analysis_daily_limit'));
  await db
    .update(appSettings)
    .set({ value: '5000000' })
    .where(eq(appSettings.key, 'risk_assist_daily_token_quota'));
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
  vi.stubEnv('AI_REAL_DATA_ALLOWED', 'false');
  vi.stubEnv('OPENAI_LOG', 'off');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function setup() {
  const db = testDb();
  const reader = await makeUser(db, { mustChangePassword: false });
  const other = await makeUser(db, { mustChangePassword: false });
  const scope = await makeProject(db, { rootOwnerId: reader.userId });
  const item = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: other.userId,
    title: '虚构可分析工作项',
  });
  const [risk] = await db
    .insert(riskItems)
    .values({
      kind: 'risk',
      title: '虚构仅供内部风险标题',
      handlerId: reader.userId,
    })
    .returning();
  if (!risk) throw new Error('缺少风险夹具');
  await db
    .insert(riskItemLinks)
    .values({ riskItemId: risk.id, workItemId: item.id });
  const base = {
    workDate: await previousWorkday(db, todayInShanghai()),
    ownerId: other.userId,
    createdBy: other.userId,
    updatedBy: other.userId,
  };
  const [evidence] = await db
    .insert(workRecords)
    .values({ ...base, workItemId: item.id, doneText: recordText })
    .returning();
  if (!evidence) throw new Error('缺少日报夹具');
  const api = callerFor(db, reader);
  const input = { riskItemId: risk.id };
  const request = () =>
    callerFor(db, reader, randomUUID()).riskAssist.requestAnalysis(input);
  const analyses = () =>
    db.select().from(riskAnalyses).where(eq(riskAnalyses.riskItemId, risk.id));
  const official = () =>
    db.select().from(riskItems).where(eq(riskItems.id, risk.id));
  return {
    db,
    reader,
    other,
    scope,
    item,
    risk,
    evidence,
    base,
    api,
    input,
    request,
    analyses,
    official,
  };
}

function model(conclusion: string, includeForeign = false) {
  return new FakeLlm((messages) => {
    const data = JSON.parse(
      messages.find((m) => m.role === 'user')?.content.split('\n')[1] ?? '{}',
    ) as AnalysisData;
    const source = data.records[0];
    if (!source || !/^r\d+$/.test(source.id))
      throw new Error('缺少短别名日报依据');
    const localFact = { text: '虚构进度已记录', citations: [source.id] };
    const affected = [];
    const facts = [localFact];
    if (includeForeign) {
      const downstream = data.downstream.find(
        ({ item }) => item.title === opaque,
      )?.item;
      if (!downstream) throw new Error('缺少匿名对端');
      affected.push({
        workItemId: downstream.id,
        why: '可能影响后续工作',
        citations: [source.id, downstream.id, 'r9999'],
      });
      facts.push({
        text: '仅靠对端不能成立的事实',
        citations: [downstream.id],
      });
    }
    return JSON.stringify({
      conclusion,
      facts,
      affected,
      deviation: '工期有待确认',
      suggestions: [{ text: '人工核对进度', confirmBy: '负责人' }],
      unknowns: '最终交付时间',
    });
  });
}

function worker(pi: FakeLlm, legacy: FakeLlm) {
  const gateway = fixedTaskGateway(pi);
  const poll = (enabled = true) =>
    processAgentQueue(
      testDb(),
      testAgentDb(),
      legacy,
      new Date(Date.now() + 1000),
      undefined,
      fixedTaskClients(
        { ...gateway.env, AI_RISK_ANALYSIS_PI_ENABLED: String(enabled) },
        legacy,
      ),
    );
  async function run(
    api: Awaited<ReturnType<typeof setup>>['api'],
    jobId: string,
    enabled = true,
  ) {
    expect(await poll(enabled)).toBe(1);
    const job = await api.agent.jobStatus({ jobId });
    if (!job.runId) throw new Error('缺少已领取的分析作业');
    const [run] = await testDb()
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, job.runId));
    return { job, run };
  }
  return { gateway, poll, run };
}

test('PI risk analysis stores a private, cited result, excludes blocked details, hides after revocation and expires', async () => {
  const f = await setup();
  const blockedScope = await makeProject(f.db, {
    rootOwnerId: f.other.userId,
    externalAiAllowed: false,
    name: '虚构关闭外发项目',
  });
  const target = await makeWorkItem(f.db, {
    scopeId: blockedScope.id,
    ownerId: f.other.userId,
    title: '虚构禁外发对端工作项',
  });
  const blockedRecordText = '虚构禁外发对端日报正文';
  await f.db
    .insert(workRecords)
    .values({ ...f.base, workItemId: target.id, doneText: blockedRecordText });
  await f.db
    .insert(riskItemLinks)
    .values({ riskItemId: f.risk.id, workItemId: target.id });
  await f.db.insert(dependencies).values({
    upstreamId: f.item.id,
    downstreamId: target.id,
    createdBy: f.reader.userId,
  });
  const official = await f.official();
  const { gateway, run } = worker(
    model(privateResult, true),
    new FakeLlm(() => '{}'),
  );

  const queued = await f.request();
  expect(await f.request()).toEqual(queued);
  expect(await f.api.agent.jobStatus(queued)).toMatchObject({
    kind,
    status: 'queued',
  });
  const generated = await run(f.api, queued.jobId);
  expect(generated.job.status).toBe('done');
  expect(generated.run).toMatchObject({
    status: 'partial',
    reason: 'dropped_citations (non_uuid=1)',
    model: gateway.env.AI_MODEL,
    inputTokens: 19,
    outputTokens: 7,
    excludedScopeCount: 1,
  });
  expect(gateway.requests).toHaveLength(1);
  expect(gateway.requests[0]?.stream).toBe(true);
  expect(gateway.requests[0]?.tools).toBeUndefined();
  const wire = JSON.stringify(gateway.requests[0]);
  for (const text of [recordText, f.item.title, opaque])
    expect(wire).toContain(text);
  for (const text of [
    f.risk.title,
    blockedRecordText,
    target.title,
    blockedScope.name,
    f.risk.id,
    f.evidence.id,
    f.item.id,
    target.id,
    blockedScope.id,
  ])
    expect(wire).not.toContain(text);

  const rows = await f.analyses();
  expect(rows).toMatchObject([
    {
      initiatorId: f.reader.userId,
      runId: generated.job.runId,
      evidenceIds: [f.evidence.id],
      content: {
        conclusion: privateResult,
        affected: [{ workItemId: target.id, citations: [f.evidence.id] }],
        facts: [{ text: '虚构进度已记录', citations: [f.evidence.id] }],
      },
    },
  ]);
  const [saved] = rows;
  if (!saved) throw new Error('未保存私有分析');
  expect(await f.official()).toEqual(official);
  expect(await f.api.riskAssist.analysisAvailability(f.input)).toMatchObject({
    usedToday: 1,
    reason: 'daily_limit',
  });
  const view = await f.api.riskAssist.analysis(f.input);
  expect(view).toMatchObject({
    state: 'ready',
    content: {
      conclusion: privateResult,
      affected: [
        { canOpen: false, title: opaque, scopeName: null, plannedDue: null },
      ],
      facts: [
        {
          citations: [
            {
              id: f.evidence.id,
              href: `#/records/feedback/${f.other.userId}/${f.evidence.workDate}/${f.evidence.id}`,
            },
          ],
        },
      ],
    },
  });
  expect(JSON.stringify(view)).not.toContain(target.title);
  const otherApi = callerFor(f.db, f.other);
  expect(await otherApi.risk.get({ id: f.risk.id })).toMatchObject({
    id: f.risk.id,
  });
  expect(await otherApi.riskAssist.analysis(f.input)).toBeNull();
  const audits = await f.db.select().from(auditEvents);
  expect(audits).toContainEqual(
    expect.objectContaining({
      action: 'riskAnalysis.create',
      objectId: saved.id,
      actorType: 'agent',
      after: {
        id: saved.id,
        riskItemId: f.risk.id,
        runId: generated.job.runId,
      },
    }),
  );
  expect(JSON.stringify([audits, generated.run])).not.toContain(privateResult);
  expect(JSON.stringify([audits, generated.run])).not.toContain(recordText);

  await f.db
    .update(scopes)
    .set({ rootOwnerId: f.other.userId })
    .where(eq(scopes.id, f.scope.id));
  expect(await f.api.risk.get({ id: f.risk.id })).toMatchObject({
    id: f.risk.id,
  });
  expect(await f.api.riskAssist.analysis(f.input)).toEqual({
    state: 'hidden',
    createdAt: saved.createdAt.toISOString(),
  });
  const now = new Date();
  await ownerDb()
    .update(riskAnalyses)
    .set({ createdAt: new Date(now.getTime() - 31 * 86400_000) })
    .where(eq(riskAnalyses.id, saved.id));
  const retention = jobDefinitions.find((job) => job.name === 'qa_retention');
  if (!retention) throw new Error('缺少保留期作业');
  await retention.run(f.db, now);
  expect(await f.analyses()).toEqual([]);
  expect(await f.api.riskAssist.analysis(f.input)).toBeNull();
  expect(await f.official()).toEqual(official);
});

test('PI analysis HTTP 503 saves nothing and does not use the last daily slot; only the new job rolls back', async () => {
  const f = await setup();
  const official = await f.official();
  const legacy = model('虚构旧路径分析');
  const { gateway, poll, run } = worker(model(privateResult), legacy);
  gateway.status = 503;
  const first = await f.request();
  const failed = await run(f.api, first.jobId);
  expect(failed.job.status).toBe('failed');
  expect(failed.run).toMatchObject({
    status: 'failed',
    reason: 'model_http',
    inputTokens: null,
    outputTokens: null,
  });
  expect(await f.analyses()).toEqual([]);
  expect(await f.api.riskAssist.analysis(f.input)).toBeNull();
  expect(await f.api.riskAssist.analysisAvailability(f.input)).toMatchObject({
    available: true,
    usedToday: 0,
    pendingJobId: null,
  });
  expect(await poll()).toBe(0);
  expect(gateway.requests).toHaveLength(1);
  expect(legacy.calls).toHaveLength(0);

  const next = await f.request();
  expect(next.jobId).not.toBe(first.jobId);
  const rolled = await run(f.api, next.jobId, false);
  expect(rolled.job.status).toBe('done');
  expect(rolled.run).toMatchObject({ status: 'succeeded', model: 'fake' });
  expect(await f.analyses()).toMatchObject([
    { runId: rolled.job.runId, content: { conclusion: '虚构旧路径分析' } },
  ]);
  expect(await f.official()).toEqual(official);
  expect(await f.api.agent.jobStatus(first)).toMatchObject({
    status: 'failed',
  });
  expect(legacy.calls).toHaveLength(1);
  expect(gateway.requests).toHaveLength(1);
});
