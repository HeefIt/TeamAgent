import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { processAgentQueue } from '../../src/core/agent/queue.js';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import { fixedTaskClients } from '../../src/core/fixedTaskClients.js';
import { appSettings, auditEvents } from '../../src/core/schema.js';
import {
  capabilities,
  capabilityEvidence,
} from '../../src/modules/capabilities/schema.js';
import type { MiningInput } from '../../src/modules/inventory/shared.js';
import { aiMining } from '../../src/modules/jobs/definitions.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { scopeMembers, scopes } from '../../src/modules/scopes/schema.js';
import { agentSuggestions } from '../../src/modules/suggestions/schema.js';
import { callerFor } from '../helpers/caller.js';
import { ownerDb, testAgentDb, testDb } from '../helpers/db.js';
import { makeUser, makeWorkItem } from '../helpers/factory.js';
import { FakeLlm } from '../helpers/fakeLlm.js';
import { fixedTaskGateway } from '../helpers/fixedTaskGateway.js';
import { fixture } from '../records/fixture.js';

const kind = 'ai_capability_mining';
const candidateName = '虚构模块联调';
const oldUpdate = new Date('2026-11-02T01:00:00Z');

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
});

async function record(
  userId: string,
  doneText: string,
  patch: Partial<typeof workRecords.$inferInsert> = {},
) {
  const [row] = await testDb()
    .insert(workRecords)
    .values({
      ownerId: userId,
      createdBy: userId,
      updatedBy: userId,
      workDate: '2026-11-01',
      updatedAt: oldUpdate,
      doneText,
      ...patch,
    })
    .returning();
  if (!row) throw new Error('缺少虚构工作记录');
  return row;
}

function miningModel(name: string) {
  return new FakeLlm((messages) => {
    const data = JSON.parse(
      messages.find((m) => m.role === 'user')?.content.split('\n')[1] ?? '{}',
    ) as MiningInput;
    return JSON.stringify({
      candidates: [
        {
          name,
          domain: '',
          scope: '虚构设备原型',
          experience: '完成虚构模块的测试',
          independentScope: '独立完成测试脚本',
          limits: '尚未验证量产',
          status: 'independent',
          lastEvidenceDate: '2099-01-01',
          evidenceIds: [...data.records, ...data.items].map((row) => row.id),
        },
      ],
    });
  });
}

async function processCapability(
  userId: string,
  env: NodeJS.ProcessEnv,
  legacy: FakeLlm,
) {
  // Inventory enqueues every active member and scope. Make only this job due
  // for the worker poll so calls for other targets cannot mask a fallback.
  const cutoff = new Date('2000-01-01T00:00:00Z');
  const queued = await ownerDb()
    .update(agentJobs)
    .set({ createdAt: cutoff })
    .where(
      and(
        eq(agentJobs.kind, kind),
        eq(agentJobs.status, 'queued'),
        sql`${agentJobs.params}->>'userId' = ${userId}`,
      ),
    )
    .returning();
  expect(queued).toHaveLength(1);
  const [job] = queued;
  if (!job) throw new Error('缺少盘点能力挖掘任务');
  const selectClient = vi.fn(fixedTaskClients(env, legacy));
  const poll = () =>
    processAgentQueue(
      testDb(),
      testAgentDb(),
      legacy,
      cutoff,
      undefined,
      selectClient,
    );
  expect(await poll()).toBe(1);
  expect(await poll()).toBe(0);
  expect(selectClient.mock.calls).toEqual([[kind]]);
  const [terminal] = await testDb()
    .select()
    .from(agentJobs)
    .where(eq(agentJobs.id, job.id));
  if (!terminal?.runId) throw new Error('能力挖掘任务未领取');
  const [run] = await testDb()
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, terminal.runId));
  if (!run) throw new Error('缺少能力挖掘运行');
  return { job: terminal, run };
}

const suggestions = () => testDb().select().from(agentSuggestions);
const formalCapabilities = () => testDb().select().from(capabilities);
const auditFor = (id: string) =>
  testDb().select().from(auditEvents).where(eq(auditEvents.objectId, id));

test('PI capability mining filters evidence, preserves reviewer control and never falls back on HTTP 503', async () => {
  const db = testDb();
  const f = await fixture(db);
  await db
    .insert(scopeMembers)
    .values({ scopeId: f.scope.id, userId: f.leader.userId });
  await db
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.refProject.id));

  const allowed = await makeWorkItem(db, {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
    title: '虚构可发工作项',
    updatedAt: oldUpdate,
  });
  const authorOnly = await makeWorkItem(db, {
    scopeId: f.unrelated.id,
    ownerId: f.owner.userId,
    title: '虚构仅作者可见工作项',
  });
  const peerItem = await makeWorkItem(db, {
    scopeId: f.scope.id,
    ownerId: f.member.userId,
    title: '虚构他人工作项',
  });
  const own = await record(f.owner.userId, '虚构可发工作记录', {
    workItemId: allowed.id,
  });
  const blocked = await record(f.owner.userId, '虚构禁止外发记录', {
    workItemId: f.task.id,
  });
  const peer = await record(f.member.userId, '虚构他人工作记录', {
    workItemId: allowed.id,
  });

  const piModel = miningModel(candidateName);
  const gateway = fixedTaskGateway(piModel);
  const legacy = miningModel('虚构增量能力');
  const enabled = { ...gateway.env, AI_CAPABILITY_MINING_PI_ENABLED: 'true' };
  await f.api(f.admin).inventory.start();
  const first = await processCapability(f.owner.userId, enabled, legacy);
  const evidenceIds = [own.id, allowed.id].sort();
  expect(first.job.status).toBe('done');
  expect(first.run).toMatchObject({
    taskName: kind,
    status: 'succeeded',
    model: gateway.env.AI_MODEL,
    inputTokens: 19,
    outputTokens: 7,
    excludedScopeCount: 1,
    sourceIds: evidenceIds,
  });
  expect(gateway.requests).toHaveLength(1);
  expect(gateway.requests[0]?.stream).toBe(true);
  expect(gateway.requests[0]?.tools).toBeUndefined();
  const wire = JSON.stringify(gateway.requests[0]);
  for (const text of [own.doneText, allowed.title])
    expect(wire).toContain(text);
  for (const text of [
    authorOnly.title,
    f.task.title,
    blocked.doneText,
    peerItem.title,
    peer.doneText,
  ])
    expect(wire).not.toContain(text);
  for (const source of [
    own,
    allowed,
    authorOnly,
    f.task,
    blocked,
    peerItem,
    peer,
  ])
    expect(wire).not.toContain(source.id);
  expect(legacy.calls).toHaveLength(0);
  expect(legacy.chatCalls).toHaveLength(0);
  expect(await auditFor(first.run.id)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        action: 'agent.run.start',
        actorType: 'agent',
      }),
      expect.objectContaining({
        action: 'agent.run.finish',
        actorType: 'agent',
        after: { status: 'succeeded', reason: null, jobId: first.job.id },
      }),
    ]),
  );

  const pending = await suggestions();
  expect(pending).toMatchObject([
    {
      kind: 'capability_candidate',
      subjectType: 'user',
      subjectId: f.owner.userId,
      status: 'pending',
      proposedBy: null,
      runId: first.run.id,
      content: { name: candidateName, lastEvidenceDate: '2026-11-02' },
    },
  ]);
  const [candidate] = pending;
  if (!candidate) throw new Error('缺少待审能力候选');
  expect(candidate.evidenceIds.slice().sort()).toEqual(evidenceIds);
  expect(candidate.content).not.toHaveProperty('status');
  expect(await formalCapabilities()).toEqual([]);
  expect(await auditFor(candidate.id)).toContainEqual(
    expect.objectContaining({
      action: 'suggestion.create',
      actorType: 'agent',
    }),
  );
  const reviewer = f.api(f.leader).suggestion;
  expect((await reviewer.get({ id: candidate.id })).canDecide).toBe(true);
  expect(
    (await f.api(f.owner).suggestion.get({ id: candidate.id })).canDecide,
  ).toBe(false);
  expect(
    await reviewer.decide({
      id: candidate.id,
      expectedVersion: candidate.version,
      action: 'accept_adjusted',
      reason: '虚构审核通过',
      adjusted: { status: 'practicing', confidentialityChecked: true },
    }),
  ).toMatchObject({ status: 'accepted_adjusted' });
  const formal = await formalCapabilities();
  expect(formal).toMatchObject([
    {
      name: candidateName,
      userId: f.owner.userId,
      confirmedBy: f.leader.userId,
      status: 'practicing',
    },
  ]);
  const links = await db.select().from(capabilityEvidence);
  expect(links.map((link) => link.sourceId).sort()).toEqual(evidenceIds);

  const reviewed = await suggestions();
  const watermark = first.run.startedAt.toISOString();
  const fresh = await record(f.owner.userId, '虚构盘点后补填记录', {
    updatedAt: new Date(first.run.startedAt.getTime() + 1_000),
  });
  gateway.status = 503;
  await aiMining(db, new Date(), '2026-11-08');
  const failed = await processCapability(f.owner.userId, enabled, legacy);
  expect(failed.job).toMatchObject({
    status: 'failed',
    params: { since: watermark },
  });
  expect(failed.run).toMatchObject({
    status: 'failed',
    reason: 'model_http',
    finishedAt: expect.any(Date),
    inputTokens: null,
    outputTokens: null,
  });
  expect(gateway.requests).toHaveLength(2);
  expect(JSON.stringify(gateway.requests[1])).toContain(fresh.doneText);
  expect(piModel.calls).toHaveLength(1);
  expect(legacy.calls).toHaveLength(0);
  expect(legacy.chatCalls).toHaveLength(0);
  expect(await suggestions()).toEqual(reviewed);
  expect(await formalCapabilities()).toEqual(formal);
  expect(await auditFor(failed.run.id)).toContainEqual(
    expect.objectContaining({
      action: 'agent.run.finish',
      actorType: 'agent',
      after: { status: 'failed', reason: 'model_http', jobId: failed.job.id },
    }),
  );

  await aiMining(db, new Date(), '2026-11-15');
  const next = await processCapability(
    f.owner.userId,
    { ...gateway.env, AI_CAPABILITY_MINING_PI_ENABLED: 'false' },
    legacy,
  );
  expect(next.job.id).not.toBe(failed.job.id);
  expect(next.job).toMatchObject({
    status: 'done',
    params: { since: watermark },
  });
  expect(next.run).toMatchObject({
    status: 'succeeded',
    model: 'fake',
    sourceIds: [fresh.id],
  });
  expect(legacy.calls).toHaveLength(1);
  expect(gateway.requests).toHaveLength(2);
  expect(await suggestions()).toContainEqual(
    expect.objectContaining({
      status: 'pending',
      runId: next.run.id,
      evidenceIds: [fresh.id],
    }),
  );
  expect(await formalCapabilities()).toEqual(formal);
}, 30_000);

test('PI capability mining skips a member with evidence but no reviewer before calling either model', async () => {
  // The sole active admin has no group leader, manager or other admin.
  const admin = await makeUser(testDb(), {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  });
  await record(admin.userId, '虚构无审核人记录');
  const piModel = miningModel(candidateName);
  const gateway = fixedTaskGateway(piModel);
  const legacy = miningModel(candidateName);
  const inventory = callerFor(testDb(), admin).inventory;
  await inventory.start();
  const { job, run } = await processCapability(
    admin.userId,
    { ...gateway.env, AI_CAPABILITY_MINING_PI_ENABLED: 'true' },
    legacy,
  );
  expect(job.status).toBe('done');
  expect(run).toMatchObject({
    status: 'skipped',
    reason: 'no_reviewer',
    sourceIds: [],
    inputTokens: null,
    outputTokens: null,
  });
  expect(gateway.requests).toHaveLength(0);
  expect(piModel.calls).toHaveLength(0);
  expect(legacy.calls).toHaveLength(0);
  expect(legacy.chatCalls).toHaveLength(0);
  expect(await suggestions()).toEqual([]);
  expect(await inventory.progress()).toMatchObject({
    jobs: { skipped: 1 },
    noReviewer: [{ kind: 'member', id: admin.userId, name: '虚构成员' }],
  });
});
