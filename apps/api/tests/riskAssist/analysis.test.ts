import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { processAgentQueue } from '../../src/core/agent/queue.js';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import { previousWorkday, todayInShanghai } from '../../src/core/calendar.js';
import { appSettings, auditEvents } from '../../src/core/schema.js';
import { dependencies } from '../../src/modules/dependencies/schema.js';
import { jobDefinitions } from '../../src/modules/jobs/definitions.js';
import { groups, users } from '../../src/modules/org/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import type { AnalysisData } from '../../src/modules/riskAssist/analysisInput.js';
import { riskAnalyses } from '../../src/modules/riskAssist/schema.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
import { scopes } from '../../src/modules/scopes/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { callerFor } from '../helpers/caller.js';
import { ownerDb, testAgentDb, testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';
import { FakeLlm } from '../helpers/fakeLlm.js';

async function fixture() {
  const db = testDb();
  const reader = await makeUser(db, { mustChangePassword: false });
  const other = await makeUser(db, { mustChangePassword: false });
  const scope = await makeProject(db, { rootOwnerId: reader.userId });
  const item = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: other.userId,
    plannedDue: '2026-12-09',
  });
  const [risk] = await db
    .insert(riskItems)
    .values({ kind: 'risk', title: '虚构风险', handlerId: reader.userId })
    .returning();
  expect.assert(risk);
  await db
    .insert(riskItemLinks)
    .values({ riskItemId: risk.id, workItemId: item.id });
  const [record] = await db
    .insert(workRecords)
    .values({
      workItemId: item.id,
      ownerId: other.userId,
      createdBy: other.userId,
      updatedBy: other.userId,
      workDate: await previousWorkday(db, todayInShanghai()),
      doneText: '虚构联调日报',
    })
    .returning();
  expect.assert(record);
  return {
    db,
    reader,
    other,
    scope,
    item,
    risk,
    record,
    input: { riskItemId: risk.id },
    api: callerFor(db, reader).riskAssist,
  };
}
let f: Awaited<ReturnType<typeof fixture>>;
async function setting(key: string, value: string) {
  await f.db.update(appSettings).set({ value }).where(eq(appSettings.key, key));
}
beforeEach(async () => {
  f = await fixture();
  await setting('ai_enabled', 'true');
  await setting('ai_feature_risk_assist', 'true');
  await setting('risk_analysis_daily_limit', '20');
  await setting('risk_assist_daily_token_quota', '5000000');
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
  vi.stubEnv('AI_REAL_DATA_ALLOWED', 'false');
});
afterEach(() => vi.unstubAllEnvs());
const marker = '虚构分析正文仅供测试';
function output(data: AnalysisData) {
  return {
    conclusion: marker,
    affected: data.items.map((i) => ({
      workItemId: i.id,
      why: '工期相关',
      citations: [data.risk.id],
    })),
    deviation: '待核实',
    suggestions: [{ text: '确认工期', confirmBy: '负责人' }],
    unknowns: '实际进度',
    facts: data.records.map((r) => ({ text: '已记录进度', citations: [r.id] })),
  };
}
function model(respond: (d: AnalysisData) => unknown = output) {
  return new FakeLlm((messages) =>
    JSON.stringify(
      respond(JSON.parse(messages[1]?.content.split('\n')[1] ?? '')),
    ),
  );
}
async function process(jobId: string, llm: FakeLlm) {
  await processAgentQueue(
    f.db,
    testAgentDb(),
    llm,
    new Date(Date.now() + 1000),
  );
  const [row] = await f.db
    .select({ run: agentRuns })
    .from(agentJobs)
    .innerJoin(agentRuns, eq(agentRuns.id, agentJobs.runId))
    .where(eq(agentJobs.id, jobId));
  expect.assert(row);
  return row.run;
}
async function generate(llm = model()) {
  const job = await f.api.requestAnalysis(f.input);
  return process(job.jobId, llm);
}
const saved = () =>
  f.db
    .select()
    .from(riskAnalyses)
    .where(eq(riskAnalyses.riskItemId, f.risk.id));
async function peer(allowed = true) {
  const scope = await makeProject(f.db, {
    rootOwnerId: f.other.userId,
    externalAiAllowed: allowed,
  });
  const item = await makeWorkItem(f.db, {
    scopeId: scope.id,
    ownerId: f.other.userId,
    title: '对端虚构标题',
    plannedDue: '2026-12-11',
  });
  await f.db.insert(dependencies).values({
    upstreamId: f.item.id,
    downstreamId: item.id,
    createdBy: f.reader.userId,
  });
  return { scope, item };
}

test('requestAnalysis enqueues one job per initiator and risk and returns the pending job on repeat', async () => {
  const [a, b] = await Promise.all([
    f.api.requestAnalysis(f.input),
    callerFor(f.db, f.reader, randomUUID()).riskAssist.requestAnalysis(f.input),
  ]);
  expect(a).toEqual(b);
  expect(await f.api.analysisAvailability(f.input)).toEqual({
    available: true,
    reason: null,
    pendingJobId: a.jobId,
    usedToday: 0,
    limit: 20,
  });
  expect(
    await f.db
      .select()
      .from(agentJobs)
      .where(eq(agentJobs.initiatorId, f.reader.userId)),
  ).toMatchObject([
    {
      feature: 'risk_assist',
      kind: 'ai_risk_analysis',
      params: { ...f.input, initiatorId: f.reader.userId },
    },
  ]);
  expect(
    await callerFor(f.db, f.other).riskAssist.requestAnalysis(f.input),
  ).not.toEqual(a);
  await testAgentDb()
    .update(agentJobs)
    .set({ status: 'running' })
    .where(eq(agentJobs.id, a.jobId));
  expect(await f.api.requestAnalysis(f.input)).toEqual(a);
  // 本用例只检查入队，不让队列用例消费遗留的虚构任务。
  await testAgentDb()
    .update(agentJobs)
    .set({ status: 'done' })
    .where(inArray(agentJobs.initiatorId, [f.reader.userId, f.other.userId]));
});

test('requestAnalysis is refused when paused, when every linked scope disallows outbound AI, at the daily limit, or with the quota used up', async () => {
  async function refused(reason: string, message: string) {
    expect(await f.api.analysisAvailability(f.input)).toMatchObject({
      available: false,
      reason,
    });
    await expect(f.api.requestAnalysis(f.input)).rejects.toMatchObject({
      message,
      cause: { code: 'INVALID_STATE' },
    });
  }
  await setting('ai_feature_risk_assist', 'false');
  await refused('paused', '风险辅助已暂停');
  await setting('ai_feature_risk_assist', 'true');
  await f.db
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.scope.id));
  await refused(
    'all_scopes_external_disabled',
    '关联的项目都关闭了外发，不能分析',
  );
  await f.db
    .update(scopes)
    .set({ externalAiAllowed: true })
    .where(eq(scopes.id, f.scope.id));
  const job = await f.api.requestAnalysis(f.input);
  await setting('risk_assist_daily_token_quota', '0');
  await refused('quota_exhausted', '今天的风险辅助额度已用完');
  const llm = model();
  expect(await process(job.jobId, llm)).toMatchObject({
    status: 'skipped',
    reason: 'quota_exhausted',
  });
  expect(llm.calls).toHaveLength(0);
  await setting('risk_assist_daily_token_quota', '5000000');
  await generate();
  await setting('risk_analysis_daily_limit', '1');
  await refused('daily_limit', '今天的分析次数已用完');
});

test('a reader who cannot read the risk gets INACCESSIBLE', async () => {
  const stranger = callerFor(
    f.db,
    await makeUser(f.db, { mustChangePassword: false }),
  ).riskAssist;
  for (const method of [
    'requestAnalysis',
    'analysisAvailability',
    'analysis',
  ] as const)
    await expect(stranger[method](f.input)).rejects.toMatchObject({
      cause: { code: 'INACCESSIBLE' },
    });
});

test("analysis input follows the initiator's permissions; unreadable downstream items are counterparts only", async () => {
  const p = await peer();
  const llm = model((d) => {
    const affected = d.downstream.map((x) => ({
      workItemId: x.item.id,
      why: '依赖',
      citations: [x.item.id, d.risk.id, 'r9998'],
    }));
    return {
      ...output(d),
      affected: [
        ...affected,
        { workItemId: 'r9999', why: '未知', citations: [] },
        { workItemId: d.risk.id, why: '非工作项', citations: [] },
      ],
      facts: [
        {
          text: '依据',
          citations: [d.downstream[0]?.item.id, d.risk.id, 'r9997'],
        },
      ],
    };
  });
  expect(await generate(llm)).toMatchObject({
    status: 'partial',
    promptVersion: 'risk-analysis-v1',
  });
  const data = JSON.parse(llm.calls[0]?.[1]?.content.split('\n')[1] ?? '');
  expect(data.downstream).toEqual([
    {
      upstreamItemId: data.items[0].id,
      item: {
        id: expect.stringMatching(/^r\d+$/),
        title: p.item.title,
        ownerName: '虚构成员',
        status: p.item.status,
      },
    },
  ]);
  expect(await saved()).toMatchObject([
    {
      evidenceIds: [f.risk.id],
      content: {
        affected: [{ workItemId: p.item.id, citations: [f.risk.id] }],
        facts: [{ citations: [f.risk.id] }],
      },
    },
  ]);
  expect(await f.api.analysis(f.input)).toMatchObject({
    content: {
      affected: [
        {
          workItemId: p.item.id,
          crossProject: true,
          canOpen: false,
          plannedDue: null,
          scopeName: null,
        },
      ],
    },
  });
  await f.db
    .update(scopes)
    .set({ rootOwnerId: f.reader.userId })
    .where(eq(scopes.id, p.scope.id));
  expect(await f.api.analysis(f.input)).toMatchObject({
    content: {
      affected: [
        {
          crossProject: true,
          canOpen: true,
          plannedDue: p.item.plannedDue,
          scopeName: p.scope.name,
        },
      ],
    },
  });
});

test('records of outbound-disabled projects are left out and counted', async () => {
  const p = await peer(false);
  await f.db
    .insert(riskItemLinks)
    .values({ riskItemId: f.risk.id, workItemId: p.item.id });
  await f.db.insert(workRecords).values({
    workItemId: p.item.id,
    workDate: f.record.workDate,
    ownerId: f.reader.userId,
    createdBy: f.reader.userId,
    updatedBy: f.reader.userId,
    doneText: '关闭项目的日报正文',
  });
  const llm = model();
  expect(await generate(llm)).toMatchObject({
    status: 'succeeded',
    excludedScopeCount: 1,
  });
  const prompt = llm.calls[0]?.[1]?.content;
  expect(prompt).toContain('某个关闭外发的项目里的工作');
  for (const text of [p.scope.name, p.item.title, '关闭项目的日报正文'])
    expect(prompt).not.toContain(text);
});

test('a risk with no linked scope can be analyzed, and so can a closed risk', async () => {
  await f.db
    .delete(riskItemLinks)
    .where(eq(riskItemLinks.riskItemId, f.risk.id));
  const api = callerFor(f.db, f.reader);
  const commented = await api.risk.addComment({
    id: f.risk.id,
    expectedVersion: f.risk.version,
    text: '虚构私有评论',
  });
  await api.risk.close({
    id: f.risk.id,
    expectedVersion: commented.version,
    closeResult: '虚构关闭结论',
  });
  const llm = model();
  expect(await generate(llm)).toMatchObject({ status: 'succeeded' });
  const prompt = llm.calls[0]?.[1]?.content ?? '';
  expect(prompt).not.toContain('虚构私有评论');
  const input = JSON.parse(prompt.split('\n')[1] ?? '');
  expect(input.risk).toMatchObject({
    status: 'closed',
    closeResult: '虚构关闭结论',
    history: expect.arrayContaining([
      {
        action: 'risk.close',
        at: expect.any(String),
        status: 'closed',
        level: 'L1',
      },
    ]),
  });
});

test('the saved analysis is visible to its initiator only', async () => {
  expect(await generate()).toMatchObject({ status: 'succeeded' });
  expect(await f.api.analysis(f.input)).toMatchObject({
    state: 'ready',
    content: {
      conclusion: marker,
      facts: [
        {
          citations: [
            {
              id: f.record.id,
              href: `#/records/feedback/${f.other.userId}/${f.record.workDate}/${f.record.id}`,
            },
          ],
        },
      ],
      affected: [
        {
          workItemId: f.item.id,
          crossProject: false,
          canOpen: true,
          title: f.item.title,
          plannedDue: f.item.plannedDue,
          scopeName: f.scope.name,
          citations: [{ id: f.risk.id, href: `#/risks/${f.risk.id}` }],
        },
      ],
    },
  });
  expect(
    await callerFor(f.db, f.other).riskAssist.analysis(f.input),
  ).toBeNull();
});

test('the analysis is hidden once the initiator cannot read a cited source', async () => {
  expect(await generate()).toMatchObject({ status: 'succeeded' });
  await f.db
    .update(scopes)
    .set({ rootOwnerId: f.other.userId })
    .where(eq(scopes.id, f.scope.id));
  expect(await f.api.analysis(f.input)).toEqual({
    state: 'hidden',
    createdAt: expect.any(String),
  });
});

test('failed and skipped runs do not count toward the daily limit', async () => {
  expect(await generate(new FakeLlm(() => '非 JSON'))).toMatchObject({
    status: 'failed',
  });
  const job = await f.api.requestAnalysis(f.input);
  await setting('ai_feature_risk_assist', 'false');
  expect(await process(job.jobId, model())).toMatchObject({
    status: 'skipped',
  });
  await setting('ai_feature_risk_assist', 'true');
  expect(await f.api.analysisAvailability(f.input)).toMatchObject({
    available: true,
    usedToday: 0,
  });
});

test('analyses older than 30 days are deleted by the retention job; audits and agent_runs carry no analysis text', async () => {
  const run = await generate();
  expect(run.status).toBe('succeeded');
  const [old] = await saved();
  expect.assert(old);
  const now = new Date();
  const boundary = new Date(now.getTime() - 30 * 86400000);
  await ownerDb()
    .update(riskAnalyses)
    .set({ createdAt: new Date(boundary.getTime() - 1) })
    .where(eq(riskAnalyses.id, old.id));
  const newer = await generate();
  await ownerDb()
    .update(riskAnalyses)
    .set({ createdAt: boundary })
    .where(eq(riskAnalyses.runId, newer.id));
  const job = jobDefinitions.find((j) => j.name === 'qa_retention');
  expect.assert(job);
  await job.run(f.db, now);
  expect(await saved()).toMatchObject([{ runId: newer.id }]);
  const audits = await f.db.select().from(auditEvents);
  expect(audits.find((e) => e.objectId === old.id)?.after).toEqual({
    id: old.id,
    riskItemId: f.risk.id,
    runId: run.id,
  });
  expect(
    audits.filter((e) => e.action === 'job.risk_analysis_retention'),
  ).toMatchObject([{ before: null, after: { deleted: 1 } }]);
  expect(JSON.stringify([audits, run, newer])).not.toContain(marker);
});

test('a departed or mismatched initiator cannot load, and a reader losing access during generation cannot save', async () => {
  const { riskAnalysisDef } = await import(
    '../../src/modules/riskAssist/analysis.js'
  );
  const def = riskAnalysisDef(f.risk.id, f.reader.userId);
  await expect(
    def.load(f.db, { initiatorId: f.other.userId, params: {} }),
  ).rejects.toMatchObject({ code: 'INACCESSIBLE' });
  const llm = model();
  const complete = llm.complete.bind(llm);
  vi.spyOn(llm, 'complete').mockImplementation(async (...args) => {
    await f.db
      .update(users)
      .set({ status: 'departed' })
      .where(eq(users.id, f.reader.userId));
    return complete(...args);
  });
  expect(await generate(llm)).toMatchObject({
    status: 'failed',
    reason: '生成期间来源权限变化',
  });
  expect(await saved()).toEqual([]);
  await expect(
    def.load(f.db, { initiatorId: f.reader.userId, params: {} }),
  ).rejects.toMatchObject({ code: 'INACCESSIBLE' });
});

test('a linked outbound-disabled downstream stays opaque to a reader who cannot open it', async () => {
  const p = await peer(false);
  await f.db
    .insert(riskItemLinks)
    .values({ riskItemId: f.risk.id, workItemId: p.item.id });
  const llm = model((d) => ({
    ...output(d),
    affected: d.downstream.map((edge) => ({
      workItemId: edge.item.id,
      why: '影响后续工作',
      citations: [],
    })),
  }));
  expect(await generate(llm)).toMatchObject({ status: 'succeeded' });
  expect(await f.api.analysis(f.input)).toMatchObject({
    content: {
      affected: [
        {
          crossProject: false,
          canOpen: false,
          title: '某个关闭外发的项目里的工作',
          ownerName: '',
          status: '',
          scopeName: null,
          plannedDue: null,
        },
      ],
    },
  });
});

test('uses the linked hierarchy, ten Shanghai workdays and open risks, without pulling in siblings or nested outbound-disabled sources', async () => {
  const parent = await makeWorkItem(f.db, {
    type: 'work_package',
    scopeId: f.scope.id,
    ownerId: f.reader.userId,
  });
  await f.db
    .update(workItems)
    .set({ parentId: parent.id })
    .where(eq(workItems.id, f.item.id));
  const child = await makeWorkItem(f.db, {
    scopeId: f.scope.id,
    parentId: f.item.id,
    ownerId: f.reader.userId,
  });
  const sibling = await makeWorkItem(f.db, {
    scopeId: f.scope.id,
    parentId: parent.id,
    ownerId: f.reader.userId,
  });
  const [open, closed, mixed] = await f.db
    .insert(riskItems)
    .values([
      { kind: 'risk', title: '虚构未关闭风险', handlerId: f.reader.userId },
      {
        kind: 'issue',
        title: '虚构已关闭问题',
        handlerId: f.reader.userId,
        status: 'closed',
        closeResult: '已解决',
      },
      {
        kind: 'issue',
        title: '关闭范围的关联事项',
        handlerId: f.reader.userId,
      },
    ])
    .returning();
  expect.assert(open && closed && mixed);
  const external = await makeProject(f.db, {
    rootOwnerId: f.reader.userId,
    externalAiAllowed: false,
  });
  await f.db.insert(riskItemLinks).values([
    { riskItemId: open.id, workItemId: child.id },
    { riskItemId: closed.id, workItemId: f.item.id },
    { riskItemId: mixed.id, workItemId: parent.id },
    { riskItemId: mixed.id, scopeId: external.id },
  ]);
  const records = await f.db
    .insert(workRecords)
    .values(
      [
        '2026-11-24',
        '2026-11-23',
        '2026-12-06',
        '2026-12-07',
        '2026-12-04',
        '2026-12-08',
      ].map((workDate) => ({
        workDate,
        workItemId: child.id,
        createdBy: f.reader.userId,
        updatedBy: f.reader.userId,
        ownerId: f.reader.userId,
        doneText: workDate,
      })),
    )
    .returning();
  const [nested] = await f.db
    .insert(workRecords)
    .values({
      workDate: '2026-12-06',
      workItemId: parent.id,
      ownerId: f.reader.userId,
      createdBy: f.reader.userId,
      updatedBy: f.reader.userId,
      riskItemId: mixed.id,
      doneText: '嵌套的外发关闭内容',
    })
    .returning();
  expect.assert(nested);
  const { loadAnalysisInput } = await import(
    '../../src/modules/riskAssist/analysisInput.js'
  );
  const input = await loadAnalysisInput(
    f.db,
    f.reader,
    f.risk.id,
    new Date('2026-12-07T12:00:00+08:00'),
  );
  expect(input.data.items.map((i) => [i.id, i.relation]).sort()).toEqual(
    [
      [parent.id, 'ancestor'],
      [f.item.id, 'linked'],
      [child.id, 'child'],
    ].sort(),
  );
  expect(
    input.data.records
      .filter((r) => r.workItemId === child.id)
      .map((r) => r.workDate),
  ).toEqual(['2026-11-24', '2026-12-06', '2026-12-07']);
  expect(input.data.otherRisks).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: open.id, title: open.title }),
      {
        id: mixed.id,
        kind: mixed.kind,
        level: mixed.level,
        status: mixed.status,
        title: '关联了关闭外发项目的事项',
      },
    ]),
  );
  expect(input.data.otherRisks).toHaveLength(2);
  expect(input.sourceIds).toContain(mixed.id);
  expect(input.excludedScopeCount).toBe(1);
  for (const excluded of [
    closed.id,
    nested.id,
    sibling.id,
    ...records
      .filter((r) =>
        ['2026-11-23', '2026-12-04', '2026-12-08'].includes(r.workDate),
      )
      .map((r) => r.id),
  ])
    expect(input.sourceIds).not.toContain(excluded);
});

test('an unlinked risk uses the creator and current group leader at save time without granting the agent audit read access', async () => {
  const creator = await makeUser(f.db, { mustChangePassword: false });
  const [group] = await f.db
    .insert(groups)
    .values({ name: '虚构分析组', leaderId: f.reader.userId })
    .returning();
  expect.assert(group);
  await f.db
    .update(users)
    .set({ groupId: group.id })
    .where(eq(users.id, creator.userId));
  const risk = await callerFor(f.db, creator).risk.create({
    kind: 'issue',
    title: '虚构独立事项',
    handlerId: f.other.userId,
  });
  const input = { riskItemId: risk.id };
  const created = await callerFor(f.db, creator).riskAssist.requestAnalysis(
    input,
  );
  expect(await process(created.jobId, model())).toMatchObject({
    status: 'succeeded',
  });
  const queued = await f.api.requestAnalysis(input);
  const llm = model();
  const complete = llm.complete.bind(llm);
  vi.spyOn(llm, 'complete').mockImplementation(async (...args) => {
    await f.db
      .update(groups)
      .set({ leaderId: null })
      .where(eq(groups.id, group.id));
    return complete(...args);
  });
  expect(await process(queued.jobId, llm)).toMatchObject({
    status: 'failed',
    reason: '生成期间来源权限变化',
  });
  expect(
    await f.db
      .select({ user: riskAnalyses.initiatorId })
      .from(riskAnalyses)
      .where(eq(riskAnalyses.riskItemId, risk.id)),
  ).toEqual([{ user: creator.userId }]);
  const result = await testAgentDb().execute(
    sql`select has_table_privilege(current_user,'audit_events','SELECT') as readable`,
  );
  expect(result.rows).toEqual([{ readable: false }]);
});

async function issueFromRecord(problemText: string, scopeId?: string) {
  await setting('ai_feature_record_assist', 'false');
  const api = callerFor(f.db, f.reader);
  const { id } = await api.record.create({
    workDate: f.record.workDate,
    scopeId,
    doneText: '虚构来源日报',
    problemText,
  });
  const [record] = await f.db
    .select()
    .from(workRecords)
    .where(eq(workRecords.id, id));
  expect.assert(record?.riskItemId);
  return { api, record, riskItemId: record.riskItemId };
}

test('a problem registered from an outbound-disabled daily record is redacted even after linking an allowed project', async () => {
  const blocked = await makeProject(f.db, {
    rootOwnerId: f.reader.userId,
    externalAiAllowed: false,
  });
  const secret = '虚构日报里的保密问题原文';
  const { api, riskItemId } = await issueFromRecord(secret, blocked.id);
  const updated = await api.risk.update({
    id: riskItemId,
    expectedVersion: 1,
    addLinks: [{ scopeId: f.scope.id, workItemId: f.item.id }],
    response: '虚构保密处置',
  });
  await api.risk.close({
    id: riskItemId,
    expectedVersion: updated.version,
    closeResult: '虚构保密结论',
  });
  const job = await f.api.requestAnalysis({ riskItemId });
  const llm = model();
  expect(await process(job.jobId, llm)).toMatchObject({
    status: 'succeeded',
    excludedScopeCount: 1,
  });
  const prompt = llm.calls[0]?.[1]?.content ?? '';
  for (const text of [secret, '虚构保密处置', '虚构保密结论'])
    expect(prompt).not.toContain(text);
  const data = JSON.parse(prompt.split('\n')[1] ?? '');
  expect(data.risk).toEqual({
    id: expect.stringMatching(/^r\d+$/),
    kind: 'issue',
    level: 'L1',
    status: 'closed',
    title: '关联了关闭外发项目的事项',
    impact: '',
    response: '',
    closeResult: '',
    history: [],
  });
});

test('loss of access to an affected item hides the entire analysis even when only the risk was cited', async () => {
  const llm = model((d) => ({ ...output(d), facts: [] }));
  expect(await generate(llm)).toMatchObject({ status: 'succeeded' });
  await f.db
    .update(scopes)
    .set({ rootOwnerId: f.other.userId })
    .where(eq(scopes.id, f.scope.id));
  await f.db
    .update(workItems)
    .set({ title: '撤权后的新标题' })
    .where(eq(workItems.id, f.item.id));
  expect(await f.api.analysis(f.input)).toEqual({
    state: 'hidden',
    createdAt: expect.any(String),
  });
  expect((await saved())[0]?.evidenceIds).toEqual(
    expect.arrayContaining([f.risk.id, f.item.id]),
  );
});

test('a work item added to the source record after issue registration becomes an analysis root', async () => {
  const { api, record, riskItemId } = await issueFromRecord('虚构后补关联问题');
  const p = await peer();
  await api.record.update({
    id: record.id,
    expectedVersion: record.version,
    workItemId: f.item.id,
  });
  expect(
    await f.db
      .select()
      .from(riskItemLinks)
      .where(eq(riskItemLinks.riskItemId, riskItemId)),
  ).toEqual([]);
  const job = await f.api.requestAnalysis({ riskItemId });
  const llm = model();
  expect(await process(job.jobId, llm)).toMatchObject({ status: 'succeeded' });
  const data: AnalysisData = JSON.parse(
    llm.calls[0]?.[1]?.content.split('\n')[1] ?? '',
  );
  expect(data.items).toMatchObject([
    { title: f.item.title, relation: 'linked' },
  ]);
  expect(data.downstream).toMatchObject([
    { upstreamItemId: data.items[0]?.id, item: { title: p.item.title } },
  ]);
  expect(data.records).toContainEqual(
    expect.objectContaining({
      workItemId: data.items[0]?.id,
      body: expect.objectContaining({ problem: '虚构后补关联问题' }),
    }),
  );
  await f.db
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.scope.id));
  expect(await f.api.analysisAvailability({ riskItemId })).toMatchObject({
    available: false,
    reason: 'all_scopes_external_disabled',
  });
});

test('facts supported only by counterparts or unknown aliases are entirely removed before storage', async () => {
  await peer();
  const llm = model((d) => ({
    ...output(d),
    affected: [],
    facts: [
      {
        text: '虚构无依据事实',
        citations: [d.downstream[0]?.item.id, 'r9999'],
      },
    ],
  }));
  expect(await generate(llm)).toMatchObject({ status: 'partial' });
  expect(await saved()).toMatchObject([
    { evidenceIds: [], content: { facts: [] } },
  ]);
});

test('a second already queued analysis skips daily_limit after the first succeeds', async () => {
  const second = await callerFor(f.db, f.reader).risk.create({
    kind: 'risk',
    title: '虚构第二项',
    handlerId: f.reader.userId,
  });
  const firstJob = await f.api.requestAnalysis(f.input);
  const secondJob = await f.api.requestAnalysis({ riskItemId: second.id });
  await setting('risk_analysis_daily_limit', '1');
  const llm = model();
  expect(await process(firstJob.jobId, llm)).toMatchObject({
    status: 'succeeded',
  });
  expect(await process(secondJob.jobId, llm)).toMatchObject({
    status: 'skipped',
    reason: 'daily_limit',
  });
  expect(llm.calls).toHaveLength(1);
});

test('concurrent requests on different risks reserve one daily slot and a repeat reuses it', async () => {
  await setting('risk_analysis_daily_limit', '1');
  const second = await callerFor(f.db, f.reader).risk.create({
    kind: 'risk',
    title: '虚构并发事项',
    handlerId: f.reader.userId,
  });
  const inputs = [f.input, { riskItemId: second.id }];
  const results = await Promise.allSettled(
    inputs.map((i) => f.api.requestAnalysis(i)),
  );
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  for (const [index, result] of results.entries()) {
    const input = inputs[index];
    expect.assert(input);
    if (result.status === 'fulfilled')
      expect(await f.api.requestAnalysis(input)).toEqual(result.value);
    else {
      expect(result.reason).toMatchObject({ message: '今天的分析次数已用完' });
      expect(await f.api.analysisAvailability(input)).toMatchObject({
        available: false,
        reason: 'daily_limit',
        usedToday: 0,
      });
    }
  }
  expect(
    await processAgentQueue(
      f.db,
      testAgentDb(),
      model(),
      new Date(Date.now() + 1000),
    ),
  ).toBe(1);
});

test('two workers processing an existing backlog cannot both consume the last daily slot', async () => {
  const other = await callerFor(f.db, f.reader).risk.create({
    kind: 'issue',
    title: '虚构排队事项',
    handlerId: f.reader.userId,
  });
  const first = await f.api.requestAnalysis(f.input);
  const second = await f.api.requestAnalysis({ riskItemId: other.id });
  await setting('risk_analysis_daily_limit', '1');
  const llm = model();
  const complete = llm.complete.bind(llm);
  let announce = () => {};
  const entered = new Promise<void>((resolve) => {
    announce = resolve;
  });
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(llm, 'complete').mockImplementationOnce(async (...args) => {
    announce();
    await gate;
    return complete(...args);
  });
  const worker = process(first.jobId, llm);
  try {
    await entered;
    await processAgentQueue(
      f.db,
      testAgentDb(),
      llm,
      new Date(Date.now() + 1000),
    );
  } finally {
    release();
    await worker;
  }
  expect(await worker).toMatchObject({ status: 'succeeded' });
  expect(await process(second.jobId, llm)).toMatchObject({
    status: 'skipped',
    reason: 'daily_limit',
  });
  expect(llm.calls).toHaveLength(1);
});

test.each(['daily_limit', 'quota_exhausted'] as const)(
  'a risk analysis claimed before Shanghai midnight still checks %s against its recorded start day',
  async (reason) => {
    const second = await callerFor(f.db, f.reader).risk.create({
      kind: 'risk',
      title: '虚构跨日事项',
      handlerId: f.reader.userId,
    });
    const firstJob = await f.api.requestAnalysis(f.input);
    const secondJob = await f.api.requestAnalysis({ riskItemId: second.id });
    await setting(
      reason === 'daily_limit'
        ? 'risk_analysis_daily_limit'
        : 'risk_assist_daily_token_quota',
      '1',
    );
    const pollAt = new Date(Date.now() + 1000);
    const claimTime = new Date('2026-12-03T23:59:59.999+08:00');
    const loadTime = new Date('2026-12-04T00:00:00.001+08:00');
    const stop = new AbortController();
    const llm = model();
    const complete = llm.complete.bind(llm);
    vi.spyOn(llm, 'complete').mockImplementationOnce(async (...args) => {
      const result = await complete(...args);
      stop.abort(); // 首个任务照常保存，第二次轮询单独推进过零点的执行时钟。
      return {
        ...result,
        usage: {
          inputTokens: reason === 'quota_exhausted' ? 1 : 0,
          outputTokens: 0,
        },
      };
    });
    // 此测试库内让真实领取事务写入固定的 started_at，和 Node 的执行时钟独立。
    await ownerDb().execute(
      sql`alter table agent_runs alter column started_at set default timestamptz '2026-12-03 23:59:59.999+08'`,
    );
    try {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(claimTime);
      expect(
        await processAgentQueue(f.db, testAgentDb(), llm, pollAt, stop.signal),
      ).toBe(1);
      vi.setSystemTime(loadTime);
      expect(await processAgentQueue(f.db, testAgentDb(), llm, pollAt)).toBe(1);
      const runs = await f.db
        .select({
          jobId: agentJobs.id,
          status: agentRuns.status,
          reason: agentRuns.reason,
          startedAt: agentRuns.startedAt,
        })
        .from(agentJobs)
        .innerJoin(agentRuns, eq(agentRuns.id, agentJobs.runId))
        .where(inArray(agentJobs.id, [firstJob.jobId, secondJob.jobId]));
      expect(runs).toEqual(
        expect.arrayContaining([
          {
            jobId: firstJob.jobId,
            status: 'succeeded',
            reason: null,
            startedAt: claimTime,
          },
          {
            jobId: secondJob.jobId,
            status: 'skipped',
            reason,
            startedAt: claimTime,
          },
        ]),
      );
      expect(llm.calls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      await ownerDb().execute(
        sql`alter table agent_runs alter column started_at set default now()`,
      );
    }
  },
);
