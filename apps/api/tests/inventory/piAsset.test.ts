import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { processAgentQueue } from '../../src/core/agent/queue.js';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import { fixedTaskClients } from '../../src/core/fixedTaskClients.js';
import type { LlmMessage } from '../../src/core/llm.js';
import { appSettings, auditEvents } from '../../src/core/schema.js';
import { assets } from '../../src/modules/assets/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { scopes } from '../../src/modules/scopes/schema.js';
import { agentSuggestions } from '../../src/modules/suggestions/schema.js';
import { callerFor } from '../helpers/caller.js';
import { ownerDb, testAgentDb, testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';
import { FakeLlm } from '../helpers/fakeLlm.js';
import { fixedTaskGateway } from '../helpers/fixedTaskGateway.js';

const kind = 'ai_asset_mining';
const earlyDone = '完成虚构脚本的校验模块';
const lateDone = '完成虚构脚本的接入模块';
const planned = '计划下周编写虚构报表工具';

beforeEach(async () => {
  await ownerDb().execute(sql`truncate users, agent_runs cascade`);
  await testDb()
    .update(appSettings)
    .set({ value: 'true' })
    .where(
      inArray(appSettings.key, ['ai_enabled', 'ai_feature_capability_mining']),
    );
  await testDb()
    .update(appSettings)
    .set({ value: '' })
    .where(eq(appSettings.key, 'inventory_owner_id'));
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
  vi.stubEnv('AI_REAL_DATA_ALLOWED', 'false');
  vi.stubEnv('OPENAI_LOG', 'off');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function script(name: string) {
  const fields = {
    category: '脚本',
    purpose: '校验并接入虚构设备',
    scenarios: '下一个项目可复用脚本校验同类设备',
  };
  return (messages: LlmMessage[]) => {
    const input = JSON.parse(
      messages.find((m) => m.role === 'user')?.content.split('\n')[1] ?? '{}',
    ) as {
      records?: { id: string; done: string }[];
      items?: { id: string }[];
      candidates?: { id: string }[];
    };
    if (input.candidates)
      return JSON.stringify({
        candidates: [
          {
            ...fields,
            name,
            sourceCandidateIds: input.candidates.map((c) => c.id),
          },
        ],
      });
    const record = input.records?.find(
      (r) => r.done === earlyDone || r.done === lateDone,
    );
    const item = input.items?.[0];
    if (!record || !item) throw new Error('缺少分批来源');
    return JSON.stringify({
      candidates: [
        {
          ...fields,
          name: `${name}（${record.done}）`,
          sourceWorkItemId: item.id,
          evidenceIds: [record.id],
        },
      ],
    });
  };
}

async function setup() {
  const db = testDb();
  // 管理员也是项目负责人；唯一成员没有能力审核人，不会产生旁路模型请求。
  const owner = await makeUser(db, {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  });
  const scope = await makeProject(db, { rootOwnerId: owner.userId });
  const earlyDate = '2026-10-01';
  const lateDate = '2026-10-03';
  const makeItem = (date: string) =>
    makeWorkItem(db, {
      scopeId: scope.id,
      ownerId: owner.userId,
      status: 'done',
      updatedAt: new Date(`${date}T00:00:00Z`),
    });
  const earlyItem = await makeItem(earlyDate);
  const lateItem = await makeItem(lateDate);
  const base = {
    ownerId: owner.userId,
    createdBy: owner.userId,
    updatedBy: owner.userId,
  };
  const records = await db
    .insert(workRecords)
    .values([
      ...Array.from({ length: 149 }, (_, i) => ({
        ...base,
        workItemId: earlyItem.id,
        workDate: earlyDate,
        doneText: i === 0 ? earlyDone : '虚构校验记录',
      })),
      {
        ...base,
        workItemId: lateItem.id,
        workDate: lateDate,
        doneText: lateDone,
      },
      {
        ...base,
        workItemId: lateItem.id,
        workDate: lateDate,
        doneText: planned,
      },
    ])
    .returning();
  const earlyRecord = records.find((r) => r.doneText === earlyDone);
  const lateRecord = records.find((r) => r.doneText === lateDone);
  if (!earlyRecord || !lateRecord) throw new Error('缺少结果记录');
  const legacy = new FakeLlm(script('虚构旧路径脚本'));
  const model = new FakeLlm(script('虚构合并脚本'));
  const gateway = fixedTaskGateway(model);
  const api = callerFor(db, owner);

  async function run(flag = 'true') {
    await callerFor(db, owner, randomUUID()).inventory.start();
    const [queued] = await db
      .select()
      .from(agentJobs)
      .where(and(eq(agentJobs.kind, kind), eq(agentJobs.status, 'queued')));
    if (!queued) throw new Error('缺少资产挖掘作业');
    expect(queued).toMatchObject({
      feature: 'capability_mining',
      params: { scopeId: scope.id },
    });
    const select = vi.fn(
      fixedTaskClients(
        { ...gateway.env, AI_ASSET_MINING_PI_ENABLED: flag },
        legacy,
      ),
    );
    expect(
      await processAgentQueue(
        db,
        testAgentDb(),
        legacy,
        new Date(Date.now() + 1000),
        undefined,
        select,
      ),
    ).toBe(2);
    expect(select.mock.calls.filter(([jobKind]) => jobKind === kind)).toEqual([
      [kind],
    ]);
    const state = await api.agent.jobStatus({ jobId: queued.id });
    if (!state.runId) throw new Error('未领取资产挖掘作业');
    const [finished] = await db
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, state.runId));
    const saved = await db
      .select()
      .from(agentSuggestions)
      .where(eq(agentSuggestions.runId, state.runId));
    return { state, finished, saved };
  }
  return {
    api,
    scope,
    earlyItem,
    lateItem,
    earlyRecord,
    lateRecord,
    legacy,
    model,
    gateway,
    run,
  };
}

test('PI asset: a failed later batch saves nothing; two batches consolidate into a pending candidate, then the next job can roll back', async () => {
  const f = await setup();
  const { requests } = f.gateway;
  const complete = f.model.complete.bind(f.model);
  const hook = vi
    .spyOn(f.model, 'complete')
    .mockImplementation(async (...args) => {
      const result = await complete(...args);
      f.gateway.status = 503; // 吃完首批后才拒绝第二批
      return result;
    });
  const failed = await f.run();
  expect(failed.state.status).toBe('failed');
  expect(failed.finished).toMatchObject({
    status: 'failed',
    reason: 'model_http',
    inputTokens: 19,
    outputTokens: 7,
  });
  expect(failed.saved).toEqual([]);
  expect(await testDb().select().from(agentSuggestions)).toEqual([]);
  expect(await testDb().select().from(assets)).toEqual([]);
  expect(requests).toHaveLength(2);
  expect(f.model.calls).toHaveLength(1);
  expect(f.legacy.calls).toHaveLength(0);
  hook.mockRestore();
  f.gateway.status = 200;

  const generated = await f.run();
  expect(generated.state.status).toBe('done');
  expect(generated.finished).toMatchObject({
    status: 'succeeded',
    inputTokens: 57,
    outputTokens: 21,
  });
  expect(requests).toHaveLength(5);
  for (const request of requests) {
    expect(request.stream).toBe(true);
    expect(request.tools).toBeUndefined();
  }
  const [batchOne, batchTwo, consolidation] = requests
    .slice(2)
    .map((r) => JSON.stringify(r));
  expect(batchOne).toContain(earlyDone);
  expect(batchOne).not.toContain(lateDone);
  expect(batchTwo).toContain(lateDone);
  expect(batchTwo).toContain(planned);
  expect(batchTwo).toContain('以后的安排不算已有成果');
  expect(consolidation).toContain('sourceCandidateIds');
  expect(consolidation).not.toContain(planned);
  expect(JSON.stringify(requests)).not.toContain(f.lateItem.id);
  expect(f.legacy.calls).toHaveLength(0);

  const [candidate] = generated.saved;
  expect(generated.saved).toHaveLength(1);
  if (!candidate) throw new Error('缺少待审资产');
  const expectedEvidence = [
    f.earlyRecord.id,
    f.lateRecord.id,
    f.lateItem.id,
  ].sort();
  expect(candidate).toMatchObject({
    kind: 'asset_candidate',
    status: 'pending',
    subjectId: f.scope.id,
    content: {
      name: '虚构合并脚本',
      sourceScopeId: f.scope.id,
      sourceWorkItemId: f.earlyItem.id,
    },
  });
  expect(candidate.content).not.toHaveProperty('status');
  expect(JSON.stringify(candidate)).not.toContain(planned);
  expect(candidate.evidenceIds.slice().sort()).toEqual(expectedEvidence);
  expect(await testDb().select().from(assets)).toEqual([]);
  expect(
    await testDb()
      .select({ action: auditEvents.action })
      .from(auditEvents)
      .where(eq(auditEvents.objectId, candidate.id)),
  ).toContainEqual({ action: 'suggestion.create' });
  expect(await f.api.suggestion.get({ id: candidate.id })).toMatchObject({
    canDecide: true,
  });
  await f.api.suggestion.decide({
    id: candidate.id,
    expectedVersion: candidate.version,
    action: 'accept_adjusted',
    reason: '虚构审核通过',
    adjusted: { status: 'reusable', confidentialityChecked: true },
  });
  expect(await testDb().select().from(assets)).toMatchObject([
    {
      name: '虚构合并脚本',
      status: 'reusable',
      sourceWorkItemId: f.earlyItem.id,
      evidenceIds: candidate.evidenceIds,
    },
  ]);

  const rolled = await f.run('false');
  expect(rolled.state.status).toBe('done');
  expect(rolled.finished).toMatchObject({ status: 'succeeded', model: 'fake' });
  expect(rolled.saved).toMatchObject([
    { status: 'pending', content: { name: '虚构旧路径脚本' } },
  ]);
  expect(f.legacy.calls).toHaveLength(3);
  expect(requests).toHaveLength(5);
}, 30_000);

test.each([1, 2])(
  'PI asset: revocation after batch %i blocks the next disclosure and all candidate writes',
  async (revokeAfter) => {
    const f = await setup();
    const complete = f.model.complete.bind(f.model);
    vi.spyOn(f.model, 'complete').mockImplementation(async (...args) => {
      const result = await complete(...args);
      if (f.model.calls.length === revokeAfter) {
        await testDb()
          .update(scopes)
          .set({ externalAiAllowed: false })
          .where(eq(scopes.id, f.scope.id));
      }
      return result;
    });
    const outcome = await f.run();
    expect(outcome.state.status).toBe('failed');
    expect(outcome.finished).toMatchObject({
      status: 'failed',
      reason: '生成期间来源权限变化',
    });
    expect(f.gateway.requests).toHaveLength(revokeAfter);
    expect(f.legacy.calls).toHaveLength(0);
    expect(await testDb().select().from(agentSuggestions)).toEqual([]);
    expect(await testDb().select().from(assets)).toEqual([]);
  },
  30_000,
);
