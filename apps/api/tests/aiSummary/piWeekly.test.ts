import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { afterEach, expect, test, vi } from 'vitest';
import { processAgentQueue } from '../../src/core/agent/queue.js';
import { agentRuns } from '../../src/core/agent/schema.js';
import { fixedTaskClients } from '../../src/core/fixedTaskClients.js';
import { appSettings, auditEvents } from '../../src/core/schema.js';
import { agentSummaries } from '../../src/modules/aiSummary/schema.js';
import { weeklyPlanItems } from '../../src/modules/plans/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { scopes } from '../../src/modules/scopes/schema.js';
import { testAgentDb, testDb } from '../helpers/db.js';
import { makeWorkItem } from '../helpers/factory.js';
import { FakeLlm } from '../helpers/fakeLlm.js';
import { fixedTaskGateway } from '../helpers/fixedTaskGateway.js';
import { fixture } from '../records/fixture.js';

const start = '2026-11-08';
const empty = {
  highlights: [],
  progress: [],
  blocked: [],
  stillOpen: [],
  decisionsNeeded: [],
  nextWeek: [],
  planNotes: [],
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test('PI weekly: scope/week and export gates precede transport; merged links resolve, plan checks survive failure and rollback', async () => {
  const db = testDb();
  const f = await fixture(db);
  const api = f.api(f.manager);
  const params = {
    kind: 'weekly',
    audience: { type: 'scope', id: f.scope.id },
    date: '2026-11-10',
  } as const;
  await db
    .update(appSettings)
    .set({ value: 'true' })
    .where(
      inArray(appSettings.key, ['ai_enabled', 'ai_feature_weekly_summary']),
    );
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
  vi.stubEnv('AI_REAL_DATA_ALLOWED', 'false');
  vi.stubEnv('OPENAI_LOG', 'off');

  // f.task 有项目对版本节点的精确引用，所以虽属同一受众，其资料禁止外发。
  await db
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.refProject.id));
  const task = await makeWorkItem(db, {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
  });
  const base = {
    workDate: start,
    ownerId: f.owner.userId,
    createdBy: f.owner.userId,
    updatedBy: f.owner.userId,
    workItemId: task.id,
  };
  const records = await db
    .insert(workRecords)
    .values(
      Array.from({ length: 7 }, (_, i) => ({
        ...base,
        doneText: `虚构可发记录${i}`,
      })),
    )
    .returning();
  const omitted = await db
    .insert(workRecords)
    .values([
      { ...base, workItemId: f.task.id, doneText: '虚构禁外发正文' },
      {
        ...base,
        workItemId: null,
        scopeId: f.unrelated.id,
        doneText: '虚构受众外正文',
      },
      { ...base, workDate: '2026-11-07', doneText: '虚构周外正文' },
    ])
    .returning();
  const [plan] = await db
    .insert(weeklyPlanItems)
    .values({
      ownerId: f.owner.userId,
      workItemId: task.id,
      weekStart: start,
      detail: '虚构周计划',
    })
    .returning();
  if (!plan) throw new Error('缺少周计划夹具');

  const fakeModel = new FakeLlm((messages) => {
    const input = JSON.parse(
      messages.find((m) => m.role === 'user')?.content.split('\n')[1] ?? '{}',
    ) as {
      records: { id: string }[];
      plans: { id: string }[];
    };
    // 七条记录各提一个主题；业务上限为五组，合并入「其他」的引用不能丢失。
    return JSON.stringify({
      ...empty,
      progress: input.records.map(({ id }, i) => ({
        title: `主题${i}`,
        scopeId: null,
        text: '虚构进度',
        citations: [id],
      })),
      planNotes: input.plans.map(({ id }) => ({
        planItemId: id,
        note: '见计划核对',
      })),
      planChecks: input.plans.map(({ id }) => ({
        planItemId: id,
        completed: true,
      })),
    });
  });
  const gateway = fixedTaskGateway(fakeModel);
  const { requests, env } = gateway;
  const legacy = new FakeLlm(() => JSON.stringify(empty));
  async function job(flag: string) {
    const queued = await f
      .api(f.manager, randomUUID())
      .aiSummary.regenerate(params);
    await processAgentQueue(
      db,
      testAgentDb(),
      legacy,
      new Date(Date.now() + 1000),
      undefined,
      fixedTaskClients({ ...env, AI_WEEKLY_SUMMARY_PI_ENABLED: flag }, legacy),
    );
    const state = await api.agent.jobStatus(queued);
    if (!state.runId) throw new Error('未领取周汇总');
    const [run] = await db
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, state.runId));
    return { state, run };
  }
  const first = await job('true');
  expect(first.state.status).toBe('done');
  expect(first.run).toMatchObject({
    status: 'succeeded',
    inputTokens: 19,
    outputTokens: 7,
    excludedScopeCount: 1,
  });
  expect(first.run?.sourceIds.slice().sort()).toEqual(
    [...records.map((r) => r.id), plan.id].sort(),
  );
  expect(requests).toHaveLength(1);
  expect(requests[0]?.stream).toBe(true);
  expect(requests[0]?.tools).toBeUndefined();
  const wire = JSON.stringify(requests[0]);
  for (const r of records) expect(wire).toContain(r.doneText);
  for (const r of omitted) expect(wire).not.toContain(r.doneText);
  for (const r of [...records, ...omitted, plan])
    expect(wire).not.toContain(r.id);
  const view = await api.aiSummary.get(params);
  expect(view).toMatchObject({
    audience: params.audience,
    state: 'ready',
    periodStart: start,
    periodEnd: '2026-11-14',
    version: 1,
    planChecks: [{ planItemId: plan.id, completed: false }],
  });
  const groups = view.content.progress ?? [];
  expect(groups).toHaveLength(5);
  expect(groups.find((g) => g.title.endsWith('其他'))?.citations).toHaveLength(
    3,
  );
  expect(groups.flatMap((g) => g.citations).sort()).toEqual(
    records.map((r) => r.id).sort(),
  );
  // 与链接所指页面相同的账户、日期及查询，而不只检查引用字符串非空。
  const visible = await api.record.listDay({
    ownerId: f.owner.userId,
    workDate: start,
  });
  for (const r of records) {
    expect(view.citations).toContainEqual({
      id: r.id,
      href: `#/records/feedback/${r.ownerId}/${start}/${r.id}`,
    });
    expect(visible.items.some((item) => item.id === r.id)).toBe(true);
  }
  expect(view.citations).toContainEqual({
    id: plan.id,
    href: `#/weekly?date=${start}`,
  });
  expect(
    (await api.plan.listWeek({ weekStart: start })).items.some(
      (item) => item.id === plan.id,
    ),
  ).toBe(true);
  await expect(f.api(f.outsider).aiSummary.get(params)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  const [saved] = await db.select().from(agentSummaries);
  expect(saved?.runId).toBe(first.state.runId);
  if (!saved) throw new Error('缺少成功版本');
  expect(
    await db
      .select({ action: auditEvents.action })
      .from(auditEvents)
      .where(eq(auditEvents.objectId, saved.id)),
  ).toContainEqual({ action: 'aiSummary.generate' });

  gateway.status = 503;
  const failed = await job('true');
  expect(failed.state.status).toBe('failed');
  expect(failed.run).toMatchObject({ status: 'failed', reason: 'model_http' });
  expect(requests).toHaveLength(2);
  expect(legacy.calls).toHaveLength(0);
  expect((await api.aiSummary.versions(params)).map((v) => v.version)).toEqual([
    1,
  ]);
  await f.api(f.owner).plan.complete({ id: plan.id, expectedVersion: 1 });
  const rolled = await job('false');
  expect(rolled.run?.status).toBe('succeeded');
  expect(legacy.calls).toHaveLength(1);
  expect(requests).toHaveLength(2);
  expect(await api.aiSummary.get(params)).toMatchObject({
    version: 2,
    planChecks: [{ planItemId: plan.id, completed: true }],
  });
  const history = await api.aiSummary.get({ ...params, version: 1 });
  expect(history.planChecks).toEqual(view.planChecks);
  expect(history.content).toEqual(view.content);
  expect(history.citations).toEqual(view.citations);
}, 30_000);
