import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { afterEach, expect, test, vi } from 'vitest';
import { processAgentQueue } from '../../src/core/agent/queue.js';
import { agentRuns } from '../../src/core/agent/schema.js';
import { fixedTaskClients } from '../../src/core/fixedTaskClients.js';
import { appSettings, auditEvents } from '../../src/core/schema.js';
import {
  quadrantPlacements,
  quadrantSuggestions,
} from '../../src/modules/quadrant/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testAgentDb, testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';
import { FakeLlm } from '../helpers/fakeLlm.js';
import { fixedTaskGateway } from '../helpers/fixedTaskGateway.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test('next-day PI advice stays separate from member placements; failure saves nothing and the next legacy job succeeds', async () => {
  const db = testDb();
  const member = await makeUser(db, { mustChangePassword: false });
  const other = await makeUser(db);
  const scope = await makeProject(db, { rootOwnerId: member.userId });
  const restricted = await makeProject(db, {
    rootOwnerId: member.userId,
    externalAiAllowed: false,
  });
  const api = () => callerFor(db, member, randomUUID());
  const date = '2026-11-01';
  const board = () => api().quadrant.my({ date });
  await db
    .update(appSettings)
    .set({ value: 'true' })
    .where(inArray(appSettings.key, ['ai_enabled', 'ai_feature_next_day']));
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
  vi.stubEnv('AI_REAL_DATA_ALLOWED', 'false');
  vi.stubEnv('OPENAI_LOG', 'off');
  const manual = await Promise.all(
    ['虚构手工甲', '虚构手工乙'].map((title) =>
      makeWorkItem(db, { ownerId: member.userId, scopeId: scope.id, title }),
    ),
  );
  for (const item of manual)
    await api().quadrant.place({
      workItemId: item.id,
      quadrant: 'important',
      expectedVersion: 0,
    });
  const waiting = await makeWorkItem(db, {
    ownerId: member.userId,
    scopeId: scope.id,
    title: '虚构等待项',
  });
  const peerTask = await makeWorkItem(db, {
    ownerId: other.userId,
    scopeId: scope.id,
    title: '同项目其他成员的虚构任务',
  });
  const foreign = await makeWorkItem(db, {
    ownerId: other.userId,
    scopeId: restricted.id,
    title: '虚构禁发前置',
  });
  await api().dependency.create({
    upstreamId: foreign.id,
    downstreamId: waiting.id,
  });
  const before = await board();
  const placed = () =>
    db.select().from(quadrantPlacements).orderBy(quadrantPlacements.workItemId);
  const placements = await placed();
  expect(placements).toHaveLength(2);
  const manualOrder = before.cells
    .filter((c) => c.source === 'member')
    .map((c) => c.title);
  const fake = new FakeLlm((messages) => {
    const data = JSON.parse(
      messages.find((m) => m.role === 'user')?.content.split('\n')[1] ?? '{}',
    ) as { tasks: { workItemId: string; title: string }[] };
    // 与手工象限及卡片排列相反的推荐；还试图给实际阻塞的任务排序。
    return JSON.stringify({
      items: data.tasks.map((t) => ({
        workItemId: t.workItemId,
        quadrant: 'urgent',
        reason: '虚构建议',
        prep: false,
        order: t.title === manualOrder[0] ? 2 : 1,
      })),
    });
  });
  const gateway = fixedTaskGateway(fake);
  const legacy = new FakeLlm(() => JSON.stringify({ items: [] }));
  async function dispatch(flag: string) {
    const queued = await api().quadrant.regenerate({ forDate: date });
    await processAgentQueue(
      db,
      testAgentDb(),
      legacy,
      new Date(Date.now() + 1000),
      undefined,
      fixedTaskClients(
        { ...gateway.env, AI_NEXT_DAY_PI_ENABLED: flag },
        legacy,
      ),
    );
    const job = await api().agent.jobStatus(queued);
    if (!job.runId) throw new Error('未领取次日建议作业');
    const [run] = await db
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, job.runId));
    return { job, run, runId: job.runId };
  }
  const success = await dispatch('true');
  expect(success.job.status).toBe('done');
  expect(success.run).toMatchObject({
    status: 'succeeded',
    inputTokens: 19,
    outputTokens: 7,
    excludedScopeCount: 1,
  });
  expect(gateway.requests).toHaveLength(1);
  expect(gateway.requests[0]?.stream).toBe(true);
  expect(gateway.requests[0]?.tools).toBeUndefined();
  const wire = JSON.stringify(gateway.requests);
  expect(wire).not.toContain(foreign.title);
  expect(wire).not.toContain(peerTask.title);
  for (const it of [...manual, waiting, foreign, peerTask])
    expect(wire).not.toContain(it.id);
  expect(success.run?.sourceIds.slice().sort()).toEqual(
    [...manual.map((it) => it.id), waiting.id].sort(),
  );
  const view = await board();
  expect(view.state).toBe('ready');
  expect(
    view.cells
      .filter((c) => c.source === 'member' && c.quadrant === 'important')
      .map((c) => c.title),
  ).toEqual(manualOrder);
  expect(view.cells.find((c) => c.workItemId === waiting.id)).toMatchObject({
    source: 'ai',
    order: null,
    waitingOn: [{ id: foreign.id }],
  });
  expect(await placed()).toEqual(placements);
  const saved = await db.select().from(quadrantSuggestions);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({
    userId: member.userId,
    forDate: date,
    runId: success.runId,
  });
  expect(saved[0]?.items.map((i) => i.workItemId).sort()).toEqual(
    success.run?.sourceIds.slice().sort(),
  );
  expect(
    await db
      .select({ action: auditEvents.action })
      .from(auditEvents)
      .where(eq(auditEvents.objectId, success.runId)),
  ).toContainEqual({ action: 'quadrant.generate' });
  gateway.status = 503;
  const failed = await dispatch('true');
  expect(failed.job.status).toBe('failed');
  expect(failed.run).toMatchObject({ status: 'failed', reason: 'model_http' });
  expect(await db.select().from(quadrantSuggestions)).toEqual(saved);
  expect(legacy.calls).toHaveLength(0);
  const rolled = await dispatch('false');
  expect(rolled.job.status).toBe('done');
  expect(rolled.run?.status).toBe('succeeded');
  expect(legacy.calls).toHaveLength(1);
  expect(gateway.requests).toHaveLength(2);
  expect(await board()).toMatchObject({ state: 'ready', runId: rolled.runId });
  expect(await placed()).toEqual(placements);
}, 30_000);
