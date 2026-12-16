import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { afterEach, expect, test, vi } from 'vitest';
import { processAgentQueue } from '../../src/core/agent/queue.js';
import { agentRuns } from '../../src/core/agent/schema.js';
import { todayInShanghai } from '../../src/core/calendar.js';
import { fixedTaskClients } from '../../src/core/fixedTaskClients.js';
import { appSettings, auditEvents } from '../../src/core/schema.js';
import {
  type IntakeDraftContent,
  intakeAssessments,
  intakeDrafts,
} from '../../src/modules/intake/schema.js';
import type { IntakeInput } from '../../src/modules/intake/sources.js';
import {
  workItemCollaborators,
  workItems,
} from '../../src/modules/workitems/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testAgentDb, testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';
import { FakeLlm } from '../helpers/fakeLlm.js';
import { fixedTaskGateway } from '../helpers/fixedTaskGateway.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test('PI intake filters business input and citations, saves only a draft, and rolls back to legacy for a new job after HTTP 503', async () => {
  const db = testDb();
  await db
    .update(appSettings)
    .set({ value: 'true' })
    .where(inArray(appSettings.key, ['ai_enabled', 'ai_feature_intake']));
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
  vi.stubEnv('AI_REAL_DATA_ALLOWED', 'false');
  vi.stubEnv('OPENAI_LOG', 'off');

  const business = await makeUser(db, {
    roles: ['business'],
    mustChangePassword: false,
  });
  const engineer = await makeUser(db, { displayName: '虚构样机工程师' });
  const visibleProject = await makeProject(db, {
    rootOwnerId: engineer.userId,
    isExternal: true,
    name: '虚构公开原型项目',
  });
  // 允许外发但业务发起人无权读取：这里验证发起人的权限，不是外发开关。
  const privateProject = await makeProject(db, {
    rootOwnerId: engineer.userId,
    isExternal: false,
    externalAiAllowed: true,
    name: '虚构私有极光项目',
  });
  const deadline = todayInShanghai();
  const reference = await makeWorkItem(db, {
    scopeId: visibleProject.id,
    ownerId: business.userId,
    title: '虚构公开接口样例',
    status: 'done',
  });
  const privateTask = await makeWorkItem(db, {
    scopeId: privateProject.id,
    ownerId: engineer.userId,
    title: '虚构私有极光校准工序',
    plannedStart: deadline,
    plannedDue: deadline,
  });
  const api = callerFor(db, business);
  const { id } = await api.intake.create({
    title: '虚构承接评估',
    requirementsText: '交付样机并核对接口',
    deadline,
  });
  const savedDrafts = () =>
    db
      .select()
      .from(intakeDrafts)
      .where(eq(intakeDrafts.assessmentId, id))
      .orderBy(intakeDrafts.version);
  const formalState = async () => ({
    assessment: await db
      .select()
      .from(intakeAssessments)
      .where(eq(intakeAssessments.id, id)),
    items: await db.select().from(workItems).orderBy(workItems.id),
    collaborators: await db
      .select()
      .from(workItemCollaborators)
      .orderBy(workItemCollaborators.id),
  });
  const before = await formalState();
  expect(before.assessment).toMatchObject([
    { createdBy: business.userId, decision: null, decidedBy: null, version: 1 },
  ]);

  const output = (title: string): IntakeDraftContent => ({
    breakdown: [{ title, notes: '核对虚构接口', referenceIds: [] }],
    candidates: [],
    conflicts: [],
    reusableAssets: [],
    conclusion: 'conditional',
    risks: [],
    gaps: [],
    adjustments: [],
  });
  const unknownAlias = 'r999999';
  const piModel = new FakeLlm((messages) => {
    const prompt = messages.find((message) => message.role === 'user')?.content;
    const input = JSON.parse(prompt?.split('\n')[1] ?? '{}') as IntakeInput;
    const item = input.history.find((item) => item.title === reference.title);
    const person = input.people.find(
      (person) => person.name === '虚构样机工程师',
    );
    if (!item || !person) throw new Error('缺少承接评估夹具');
    expect(item.id).toMatch(/^r\d+$/);
    expect(person.commitments).toEqual([
      { occupied: true, start: deadline, due: deadline },
    ]);
    return JSON.stringify({
      ...output('PI 虚构任务拆分'),
      breakdown: [
        {
          title: 'PI 虚构任务拆分',
          notes: '核对虚构接口',
          referenceIds: [item.id, unknownAlias, privateTask.id, person.id],
        },
      ],
      candidates: [
        {
          userId: person.id,
          breakdownIndex: 0,
          reason: '建议复核',
          evidenceIds: [],
        },
      ],
      // 即使模型猜出项目名，占用冲突也只能以公开占位文字落库。
      conflicts: [{ userId: person.id, text: privateProject.name }],
      risks: [{ text: '复核样机交期', citations: [item.id, unknownAlias] }],
    });
  });
  const gateway = fixedTaskGateway(piModel);
  const legacy = new FakeLlm(() => JSON.stringify(output('旧版虚构任务拆分')));
  const poll = (flag: 'true' | 'false') =>
    processAgentQueue(
      db,
      testAgentDb(),
      legacy,
      new Date(Date.now() + 1000),
      undefined,
      fixedTaskClients(
        { ...gateway.env, AI_INTAKE_DRAFT_PI_ENABLED: flag },
        legacy,
      ),
    );
  async function dispatch(flag: 'true' | 'false') {
    const queued = await callerFor(
      db,
      business,
      randomUUID(),
    ).intake.requestDraft({ id });
    expect(await api.agent.jobStatus(queued)).toMatchObject({
      kind: 'ai_intake_draft',
      initiatorId: business.userId,
      status: 'queued',
      runId: null,
    });
    expect(await poll(flag)).toBe(1);
    const job = await api.agent.jobStatus(queued);
    if (!job.runId) throw new Error('未领取承接评估作业');
    const [run] = await db
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, job.runId));
    return { job, run, runId: job.runId };
  }
  const auditFor = (objectId: string) =>
    db.select().from(auditEvents).where(eq(auditEvents.objectId, objectId));
  const draftAudit = async () =>
    (await auditFor(id)).filter((event) => event.action === 'intake.draft');
  const privateValues = [
    privateProject.id,
    privateProject.name,
    privateTask.id,
    privateTask.title,
  ];

  const first = await dispatch('true');
  expect(first.job.status).toBe('done');
  expect(first.run).toMatchObject({
    model: gateway.env.AI_MODEL,
    inputTokens: 19,
    outputTokens: 7,
    status: 'partial',
    reason: 'dropped_citations (non_uuid=1)',
    droppedCitations: [privateTask.id],
  });
  expect(first.run?.sourceIds).toContain(reference.id);
  expect(first.run?.sourceIds).not.toContain(privateTask.id);
  expect(first.run?.sourceIds).not.toContain(privateProject.id);
  expect(legacy.calls).toHaveLength(0);
  expect(gateway.requests).toHaveLength(1);
  expect(gateway.requests[0]?.stream).toBe(true);
  expect(gateway.requests[0]?.tools).toBeUndefined();
  const wire = JSON.stringify(gateway.requests[0]);
  expect(wire).toContain(reference.title);
  expect(wire).toContain(visibleProject.name);
  expect(wire).not.toContain(reference.id);
  for (const value of privateValues) expect(wire).not.toContain(value);

  const drafts = await savedDrafts();
  const expectedContent = {
    conclusion: 'conditional',
    breakdown: [{ title: 'PI 虚构任务拆分', referenceIds: [reference.id] }],
    candidates: [
      { userId: engineer.userId, breakdownIndex: 0, evidenceIds: [] },
    ],
    conflicts: [{ userId: engineer.userId, text: '某段时间被占用' }],
    risks: [{ text: '复核样机交期', citations: [reference.id] }],
  };
  expect(drafts).toMatchObject([
    {
      version: 1,
      runId: first.runId,
      content: expectedContent,
      corrections: expect.arrayContaining([
        '已移除不属于本次输入的引用或候选。',
        '已移除非工作项的拆分参考。',
      ]),
    },
  ]);
  const view = await api.intake.get({ id });
  expect(view).toMatchObject({
    state: 'ready',
    canDecide: false,
    draft: { version: 1, restricted: false, content: expectedContent },
  });
  const persistedAndVisible = JSON.stringify({ drafts, view });
  for (const value of [...privateValues, unknownAlias])
    expect(persistedAndVisible).not.toContain(value);
  expect(await formalState()).toEqual(before);
  const firstDraftAudit = await draftAudit();
  expect(firstDraftAudit).toMatchObject([
    { actorType: 'agent', after: { version: 1, runId: first.runId } },
  ]);

  gateway.status = 503;
  const failed = await dispatch('true');
  expect(failed.job.status).toBe('failed');
  expect(failed.run).toMatchObject({
    status: 'failed',
    reason: 'model_http',
    model: null,
    inputTokens: null,
    outputTokens: null,
  });
  expect(await auditFor(failed.runId)).toContainEqual(
    expect.objectContaining({
      action: 'agent.run.finish',
      after: { status: 'failed', reason: 'model_http', jobId: failed.job.id },
    }),
  );
  expect(await savedDrafts()).toEqual(drafts);
  expect(await draftAudit()).toEqual(firstDraftAudit);
  expect(await poll('true')).toBe(0);
  expect(gateway.requests).toHaveLength(2);
  expect(piModel.calls).toHaveLength(1);
  expect(legacy.calls).toHaveLength(0);

  // 保持 PI 网关故障；关旗后仅新入队的作业走旧客户端。
  const rolled = await dispatch('false');
  expect(rolled.job.id).not.toBe(failed.job.id);
  expect(rolled.job.status).toBe('done');
  expect(rolled.run).toMatchObject({ status: 'succeeded', model: 'fake' });
  expect(gateway.requests).toHaveLength(2);
  expect(legacy.calls).toHaveLength(1);
  const rolledDrafts = await savedDrafts();
  expect(rolledDrafts).toHaveLength(2);
  expect(rolledDrafts[0]).toEqual(drafts[0]);
  expect(rolledDrafts[1]).toMatchObject({
    version: 2,
    runId: rolled.runId,
    content: { breakdown: [{ title: '旧版虚构任务拆分' }] },
  });
  expect((await api.agent.jobStatus({ jobId: failed.job.id })).status).toBe(
    'failed',
  );
  expect(await formalState()).toEqual(before);
}, 30_000);
