import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { processAgentQueue } from '../../src/core/agent/queue.js';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import { nextWorkday, todayInShanghai } from '../../src/core/calendar.js';
import { fixedTaskClients } from '../../src/core/fixedTaskClients.js';
import { appSettings, auditEvents } from '../../src/core/schema.js';
import { jobDefinitions } from '../../src/modules/jobs/definitions.js';
import { autoLinkCandidates } from '../../src/modules/recordAssist/autoLink.js';
import { recordAssists } from '../../src/modules/recordAssist/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { scopeMembers, scopes } from '../../src/modules/scopes/schema.js';
import { ownerDb, testAgentDb, testDb } from '../helpers/db.js';
import { makeProject, makeWorkItem } from '../helpers/factory.js';
import { FakeLlm } from '../helpers/fakeLlm.js';
import { fixedTaskGateway } from '../helpers/fixedTaskGateway.js';
import { fixture } from '../records/fixture.js';

const kind = 'ai_record_assist';
const reason = '虚构日报与候选工作项相关';
const unknownAlias = 'r9999';

beforeEach(async () => {
  // 本文件的独立虚构测试库，不让前一个用例留下候选或队列记录。
  await ownerDb().execute(sql`truncate users, agent_runs cascade`);
  await testDb()
    .update(appSettings)
    .set({ value: 'true', updatedAt: new Date('2000-01-01T00:00:00Z') })
    .where(
      inArray(appSettings.key, [
        'ai_enabled',
        'ai_feature_record_assist',
        'ai_feature_record_auto_link',
      ]),
    );
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
  vi.stubEnv('AI_REAL_DATA_ALLOWED', 'false');
  vi.stubEnv('OPENAI_LOG', 'off');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function linkModel(title: string, withInvalidTask = false) {
  return new FakeLlm((messages) => {
    const data = JSON.parse(
      messages.find((m) => m.role === 'user')?.content.split('\n')[1] ?? '{}',
    ) as { candidates: { title: string; id: string }[] };
    const alias = data.candidates.find((c) => c.title === title)?.id;
    if (!alias || !/^r\d+$/.test(alias)) throw new Error('缺少候选短别名');
    return JSON.stringify({
      link: { workItem: alias, reason },
      ...(withInvalidTask && {
        newTask: { title: '虚构无效任务', parent: unknownAlias, reason },
      }),
    });
  });
}

function worker(model: FakeLlm, legacy: FakeLlm) {
  const gateway = fixedTaskGateway(model);
  const poll = (flag = 'true') =>
    processAgentQueue(
      testDb(),
      testAgentDb(),
      legacy,
      new Date(Date.now() + 1000),
      undefined,
      fixedTaskClients(
        { ...gateway.env, AI_RECORD_ASSIST_PI_ENABLED: flag },
        legacy,
      ),
    );
  return { gateway, poll };
}

const jobsFor = (id: string) =>
  testDb()
    .select()
    .from(agentJobs)
    .where(
      and(
        eq(agentJobs.kind, kind),
        sql`${agentJobs.params}->>'recordId' = ${id}`,
      ),
    );

async function terminal(id: string, version: number) {
  const job = (await jobsFor(id)).find(
    (row) => row.params.recordVersion === version,
  );
  if (!job?.runId) throw new Error('未领取该版本的日报辅助作业');
  const [run] = await testDb()
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, job.runId));
  return { job, run };
}

const record = async (id: string) =>
  (await testDb().select().from(workRecords).where(eq(workRecords.id, id)))[0];
const assists = (id: string) =>
  testDb().select().from(recordAssists).where(eq(recordAssists.recordId, id));
const autoAudits = (id: string) =>
  testDb()
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.objectId, id),
        eq(auditEvents.action, 'record.autoLink'),
      ),
    );

async function autoLinkSchedule(createdAt: Date) {
  const job = jobDefinitions.find((j) => j.name === 'record_auto_link');
  if (!job) throw new Error('缺少次日默认关联任务');
  const day = todayInShanghai(createdAt);
  const next = await nextWorkday(testDb(), day);
  return {
    job,
    next,
    due: new Date(`${next}T08:15:00+08:00`),
    sameDay: new Date(`${day}T08:15:00+08:00`),
  };
}

test('PI record assist saves a private suggestion for the current version; only the next-workday system command links it once', async () => {
  const db = testDb();
  const f = await fixture(db);
  const api = f.api();
  const blocked = await makeWorkItem(db, {
    scopeId: f.unrelated.id,
    ownerId: f.owner.userId,
    title: '虚构禁外发工作项',
  });
  const hidden = await makeWorkItem(db, {
    scopeId: f.refProject.id,
    ownerId: f.refRoot.userId,
    title: '虚构不可读工作项',
  });
  await db
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.unrelated.id));
  const blockedRow = await api.record.create({
    ...f.fields(),
    workItemId: blocked.id,
    doneText: '虚构禁止外发日报',
  });
  expect(await jobsFor(blockedRow.id)).toEqual([]);
  const { id } = await api.record.create({
    ...f.fields(),
    workItemId: null,
    doneText: '虚构过时正文版本',
  });
  await api.record.update({
    id,
    expectedVersion: 1,
    doneText: '虚构当前正文版本',
  });
  expect((await jobsFor(id)).map((j) => j.params.recordVersion).sort()).toEqual(
    [1, 2],
  );
  expect(await api.recordAssist.get({ recordId: id })).toMatchObject({
    recordVersion: 2,
    checking: true,
    assist: null,
  });
  const before = await record(id);
  expect(before).toMatchObject({ workItemId: null, version: 2, scopeId: null });

  const legacy = new FakeLlm(() => '{}');
  const { gateway, poll } = worker(linkModel(f.task.title, true), legacy);
  expect(await poll()).toBe(2);
  const stale = await terminal(id, 1);
  expect(stale.job.status).toBe('done');
  expect(stale.run).toMatchObject({
    status: 'skipped',
    reason: 'record_changed',
  });
  const current = await terminal(id, 2);
  expect(current.job.status).toBe('done');
  expect(current.run).toMatchObject({
    status: 'partial',
    reason: 'dropped_citations (invalid_items=1) (non_uuid=1)',
    model: gateway.env.AI_MODEL,
    inputTokens: 19,
    outputTokens: 7,
  });
  expect(gateway.requests).toHaveLength(1);
  expect(gateway.requests[0]).toMatchObject({ stream: true });
  expect(gateway.requests[0]?.tools).toBeUndefined();
  expect(legacy.calls).toHaveLength(0);
  const wire = JSON.stringify(gateway.requests[0]);
  for (const value of ['虚构当前正文版本', f.task.title])
    expect(wire).toContain(value);
  for (const value of [
    '虚构过时正文版本',
    '虚构禁止外发日报',
    blocked.title,
    hidden.title,
    id,
    f.task.id,
    blocked.id,
    hidden.id,
    f.owner.userId,
    f.unrelated.name,
    f.refProject.name,
  ])
    expect(wire).not.toContain(value);

  const [suggestion] = await assists(id);
  expect(suggestion).toMatchObject({
    recordVersion: 2,
    runId: current.job.runId,
    linkStatus: 'pending',
    newTaskStatus: null,
  });
  if (!suggestion) throw new Error('缺少日报辅助建议');
  expect(suggestion.suggestions).toEqual({
    link: { workItem: f.task.id, reason },
  });
  expect(await api.recordAssist.get({ recordId: id })).toMatchObject({
    checking: false,
    assist: {
      id: suggestion.id,
      linkStatus: 'pending',
      items: [{ id: f.task.id, title: f.task.title }],
    },
  });
  await expect(
    f.api(f.admin).recordAssist.get({ recordId: id }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(await record(id)).toEqual(before);
  expect(await autoAudits(id)).toEqual([]);

  const { job, next, sameDay, due } = await autoLinkSchedule(
    suggestion.createdAt,
  );
  expect(await autoLinkCandidates(db, sameDay)).toEqual([]);
  expect(await job.dueRunKey(db, new Date(due.getTime() - 1))).toBeNull();
  expect(await job.dueRunKey(db, due)).toBe(next);
  expect(await autoLinkCandidates(db, due)).toEqual([
    { recordId: id, assistId: suggestion.id },
  ]);
  await job.run(db, due);
  await job.run(db, due);
  expect(await record(id)).toMatchObject({
    workItemId: f.task.id,
    version: 3,
    doneText: before?.doneText,
  });
  expect(await assists(id)).toMatchObject([
    { linkStatus: 'auto', version: suggestion.version + 1, respondedAt: due },
  ]);
  const audits = await autoAudits(id);
  expect(audits).toMatchObject([
    {
      actorType: 'system',
      actorId: null,
      before: { workItemId: null, version: 2 },
      after: { workItemId: f.task.id, version: 3 },
    },
  ]);
  expect(JSON.parse(audits[0]?.reason ?? 'null')).toEqual({
    recordAssistId: suggestion.id,
    runId: current.job.runId,
  });
  expect(await jobsFor(id)).toHaveLength(2);
  expect(await poll()).toBe(0);
  expect(gateway.requests).toHaveLength(1);
});

test.each(['before save', 'before auto-link'] as const)(
  'PI record assist honors target access revoked %s',
  async (when) => {
    const db = testDb();
    const f = await fixture(db);
    const scope = await makeProject(db, { rootOwnerId: f.root.userId });
    await db.insert(scopeMembers).values({
      scopeId: scope.id,
      userId: f.owner.userId,
    });
    const target = await makeWorkItem(db, {
      scopeId: scope.id,
      ownerId: f.member.userId,
      title: '虚构可撤权工作项',
    });
    const { id } = await f
      .api()
      .record.create({ ...f.fields(), workItemId: null });
    const before = await record(id);
    const revoke = () =>
      db
        .delete(scopeMembers)
        .where(
          and(
            eq(scopeMembers.scopeId, scope.id),
            eq(scopeMembers.userId, f.owner.userId),
          ),
        );
    const model = linkModel(target.title);
    if (when === 'before save') {
      const complete = model.complete.bind(model);
      vi.spyOn(model, 'complete').mockImplementationOnce(async (...args) => {
        const reply = await complete(...args);
        await revoke();
        return reply;
      });
    }
    const legacy = new FakeLlm(() => '{}');
    const { gateway, poll } = worker(model, legacy);
    expect(await poll()).toBe(1);
    const outcome = await terminal(id, 1);
    if (when === 'before save') {
      expect(outcome.job.status).toBe('failed');
      expect(outcome.run).toMatchObject({
        status: 'failed',
        reason: '生成期间来源权限变化',
      });
      expect(await assists(id)).toEqual([]);
    } else {
      expect(outcome.run).toMatchObject({ status: 'succeeded' });
      const [suggestion] = await assists(id);
      if (!suggestion) throw new Error('缺少待默认关联建议');
      const { job, due } = await autoLinkSchedule(suggestion.createdAt);
      expect(await autoLinkCandidates(db, due)).toEqual([
        { recordId: id, assistId: suggestion.id },
      ]);
      await revoke();
      await job.run(db, due);
      expect(await assists(id)).toEqual([suggestion]);
      expect(await f.api().recordAssist.get({ recordId: id })).toMatchObject({
        checking: false,
        assist: null,
      });
    }
    expect(await record(id)).toEqual(before);
    expect(await autoAudits(id)).toEqual([]);
    expect(legacy.calls).toHaveLength(0);
    expect(gateway.requests).toHaveLength(1);
  },
);

test('PI record assist HTTP 503 does not resend or save; only the next version runs on legacy after rollback', async () => {
  const f = await fixture(testDb());
  const api = f.api();
  const { id } = await api.record.create({ ...f.fields(), workItemId: null });
  const before = await record(id);
  const legacy = linkModel(f.task.title);
  const { gateway, poll } = worker(linkModel(f.task.title), legacy);
  gateway.status = 503;
  expect(await poll()).toBe(1);
  const failed = await terminal(id, 1);
  expect(failed.job.status).toBe('failed');
  expect(failed.run).toMatchObject({
    status: 'failed',
    reason: 'model_http',
    inputTokens: null,
    outputTokens: null,
  });
  expect(await assists(id)).toEqual([]);
  expect(await record(id)).toEqual(before);
  expect(await autoAudits(id)).toEqual([]);
  expect(await poll()).toBe(0);
  expect(gateway.requests).toHaveLength(1);
  expect(legacy.calls).toHaveLength(0);

  await api.record.update({
    id,
    expectedVersion: 1,
    doneText: '虚构回退后新正文',
  });
  expect(await poll('false')).toBe(1);
  const rolled = await terminal(id, 2);
  expect(rolled.job.id).not.toBe(failed.job.id);
  expect(rolled.job.status).toBe('done');
  expect(rolled.run).toMatchObject({ status: 'succeeded', model: 'fake' });
  expect((await terminal(id, 1)).job.status).toBe('failed');
  expect(await assists(id)).toMatchObject([
    {
      recordVersion: 2,
      runId: rolled.job.runId,
      linkStatus: 'pending',
      suggestions: { link: { workItem: f.task.id } },
    },
  ]);
  expect(await record(id)).toMatchObject({ workItemId: null, version: 2 });
  expect(gateway.requests).toHaveLength(1);
  expect(legacy.calls).toHaveLength(1);
});
