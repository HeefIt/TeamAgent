import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { z } from 'zod';
import {
  enqueueAgentJob,
  processAgentQueue,
  registerAgentJobKind,
} from '../../src/core/agent/queue.js';
import type { AgentTaskDef } from '../../src/core/agent/run.js';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import type { Actor } from '../../src/core/authz.js';
import { runCommand } from '../../src/core/command.js';
import { LlmError } from '../../src/core/llm.js';
import {
  appSettings,
  auditEvents,
  notifications,
} from '../../src/core/schema.js';
import { callerFor } from '../helpers/caller.js';
import { ownerDb, testAgentDb, testDb } from '../helpers/db.js';
import { makeUser } from '../helpers/factory.js';
import { FakeLlm } from '../helpers/fakeLlm.js';

let actor: Actor;
let admin: Actor;
let stranger: Actor;
let kind: string;
const db = () => testDb();
const agent = () => testAgentDb();
const now = () => new Date();
let def: AgentTaskDef<null, { items: string[] }>;

beforeEach(async () => {
  await ownerDb().execute(sql`truncate users, agent_runs cascade`);
  actor = await makeUser(db(), { mustChangePassword: false });
  admin = await makeUser(db(), {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  });
  stranger = await makeUser(db(), { mustChangePassword: false });
  await db()
    .update(appSettings)
    .set({ value: 'true' })
    .where(eq(appSettings.key, 'ai_enabled'));
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
  kind = randomUUID();
  def = {
    feature: 'daily_summary',
    name: 'queue-demo',
    promptVersion: 'v1',
    instructions: 'JSON',
    load: async () => ({ data: null, sourceIds: [], excludedScopeCount: 0 }),
    schema: z.object({ items: z.array(z.string()) }),
    citationsOf: () => [],
    stripCitations: (out) => out,
    save: async (c) => {
      await c.audit({
        action: 'queue-demo.save',
        objectType: 'agent_run',
        objectId: c.runId,
        after: { saved: true },
      });
    },
  };
  registerAgentJobKind(kind, () => def);
});
afterEach(() => vi.unstubAllEnvs());

test.each(['model', 'save'])(
  'terminating the worker during %s never publishes success or partial output',
  async (stage) => {
    const job = await enqueue(undefined, 'interruption-fixture');
    const child = fork(
      fileURLToPath(
        new URL('../helpers/agent-interruption.ts', import.meta.url),
      ),
      [],
      {
        execArgv: ['--import', 'tsx'],
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: {
          ...process.env,
          TEST_APP_URL: db().$client.options.connectionString,
          TEST_AGENT_URL: agent().$client.options.connectionString,
          TEST_STAGE: stage,
          TEST_ACTOR_ID: actor.userId,
          AI_EXTERNAL_ENABLED: 'true',
        },
      },
    );
    const exited = once(child, 'exit');
    try {
      await Promise.race([
        once(child, 'message'),
        exited.then(() => {
          throw new Error('中断测试进程提前退出');
        }),
      ]);
      const during = await callerFor(db(), actor).agent.jobStatus(job);
      expect(during).toMatchObject({
        status: 'running',
        runId: expect.any(String),
      });
      expect(await db().select().from(agentRuns)).toEqual([
        expect.objectContaining({
          status: 'failed',
          reason: 'interrupted',
          finishedAt: null,
        }),
      ]);
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
    expect(await db().select().from(notifications)).toEqual([]);
    expect(
      await db()
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.action, 'interruption.save')),
    ).toEqual([]);
    expect(await db().select().from(agentRuns)).toEqual([
      expect.objectContaining({
        status: 'failed',
        reason: 'interrupted',
        finishedAt: null,
      }),
    ]);
    // 不自动重放中断任务；显式重新入队才能重试。
    expect(
      await processAgentQueue(
        db(),
        agent(),
        new FakeLlm(() => '{"items":[]}'),
        now(),
      ),
    ).toBe(0);
  },
);

function enqueue(key?: string, selectedKind = kind) {
  return runCommand(
    db(),
    { name: 'fixture.enqueue', actor, input: {}, key },
    (c) =>
      enqueueAgentJob(c, {
        feature: 'daily_summary',
        kind: selectedKind,
        params: { date: '2026-11-17' },
      }),
  );
}

async function interruptedJob(startedAt: Date, createdAt = startedAt) {
  const runId = randomUUID();
  const jobId = randomUUID();
  await db().insert(agentRuns).values({
    id: runId,
    feature: 'daily_summary',
    taskName: def.name,
    promptVersion: def.promptVersion,
    params: {},
    initiatorId: actor.userId,
    status: 'failed',
    reason: 'interrupted',
    startedAt,
  });
  await db().insert(agentJobs).values({
    id: jobId,
    feature: 'daily_summary',
    kind,
    params: {},
    initiatorId: actor.userId,
    status: 'running',
    runId,
    createdAt,
  });
  return { jobId, runId };
}

test('a queued job whose params contain dryRun runs as a normal run', async () => {
  await db()
    .update(appSettings)
    .set({ value: 'false' })
    .where(eq(appSettings.key, 'ai_enabled'));
  await runCommand(db(), { name: 'fixture.enqueue', actor, input: {} }, (c) =>
    enqueueAgentJob(c, {
      feature: def.feature,
      kind,
      params: { dryRun: true },
    }),
  );
  const fake = new FakeLlm(() => '{"items":[]}');
  expect(await processAgentQueue(db(), agent(), fake, now())).toBe(1);
  const [run] = await db().select().from(agentRuns);
  if (!run) throw new Error('缺少队列运行记录');
  expect(run).toMatchObject({ status: 'skipped', reason: 'ai_disabled' });
  expect(fake.calls).toHaveLength(0);
  const audits = await db()
    .select({ action: auditEvents.action })
    .from(auditEvents)
    .where(eq(auditEvents.objectId, run.id));
  expect(audits.map(({ action }) => action).sort()).toEqual([
    'agent.run.finish',
    'agent.run.start',
  ]);
});

test('expired running jobs fail before queued work; recent and exactly ten-minute runs are untouched', async () => {
  const at = new Date('2030-01-01T00:10:00.000Z');
  const stale = await interruptedJob(new Date('2029-12-31T23:59:59.999Z'));
  const boundary = await interruptedJob(new Date('2030-01-01T00:00:00.000Z'));
  // 很早入队但刚开始运行的任务不能按 created_at 误判。
  const recent = await interruptedJob(
    new Date('2030-01-01T00:09:00.000Z'),
    new Date('2029-12-30T00:00:00Z'),
  );
  const queued = await enqueue();
  const load = def.load;
  def.load = async (...args) => {
    expect(
      await callerFor(db(), actor).agent.jobStatus({ jobId: stale.jobId }),
    ).toMatchObject({ status: 'failed', reason: 'interrupted' });
    return load(...args);
  };
  const fake = new FakeLlm(() => '{"items":[]}');
  expect(await processAgentQueue(db(), agent(), fake, at)).toBe(1);
  expect(await callerFor(db(), actor).agent.jobStatus(queued)).toMatchObject({
    status: 'done',
  });
  expect(
    (
      await db().select().from(agentRuns).where(eq(agentRuns.id, stale.runId))
    )[0],
  ).toMatchObject({
    status: 'failed',
    reason: 'interrupted',
    finishedAt: at,
  });
  for (const job of [boundary, recent]) {
    expect(
      await callerFor(db(), actor).agent.jobStatus({ jobId: job.jobId }),
    ).toMatchObject({ status: 'running' });
    expect(
      (
        await db().select().from(agentRuns).where(eq(agentRuns.id, job.runId))
      )[0]?.finishedAt,
    ).toBeNull();
  }
  expect(fake.calls).toHaveLength(1);
});

test('recovery skips an expired run while the final transaction is saving', async () => {
  const { jobId } = await enqueue();
  const fake = new FakeLlm(() => '{"items":[]}');
  const save = def.save;
  def.save = async (c, out, meta) => {
    // 独立 worker 在首条输出写入之前回收；模拟已经过了 10 分钟。
    await processAgentQueue(
      db(),
      agent(),
      fake,
      new Date(Date.now() + 660_000),
      AbortSignal.abort(),
    );
    expect(
      await callerFor(db(), actor).agent.jobStatus({ jobId }),
    ).toMatchObject({ status: 'running' });
    await save(c, out, meta);
  };
  expect(await processAgentQueue(db(), agent(), fake, now())).toBe(1);
  expect(await callerFor(db(), actor).agent.jobStatus({ jobId })).toMatchObject(
    { status: 'done' },
  );
  expect(await db().select().from(agentRuns)).toMatchObject([
    { status: 'succeeded' },
  ]);
  expect(
    await db()
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, 'queue-demo.save')),
  ).toHaveLength(1);
});

test('recovery is audited once across concurrent polls and retry requires a new enqueue', async () => {
  const at = new Date('2030-01-01T00:10:00Z');
  const stale = await interruptedJob(new Date('2029-12-31T23:59:00Z'));
  const fake = new FakeLlm(() => '{"items":[]}');
  expect(
    await Promise.all([
      processAgentQueue(db(), agent(), fake, at),
      processAgentQueue(db(), agent(), fake, at),
    ]),
  ).toEqual([0, 0]);
  expect(
    await callerFor(db(), actor).agent.jobStatus({ jobId: stale.jobId }),
  ).toMatchObject({ status: 'failed', reason: 'interrupted' });
  expect(fake.calls).toEqual([]);
  const events = await db()
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectId, stale.jobId));
  expect(events).toEqual([
    expect.objectContaining({
      actorType: 'agent',
      actorId: null,
      reason: stale.runId,
      before: expect.objectContaining({ status: 'running' }),
      after: expect.objectContaining({ status: 'failed' }),
    }),
  ]);
  expect(await processAgentQueue(db(), agent(), fake, at)).toBe(0);
  expect(
    await db()
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, stale.jobId)),
  ).toHaveLength(1);
  const retry = await enqueue();
  expect(await processAgentQueue(db(), agent(), fake, at)).toBe(1);
  expect(await callerFor(db(), actor).agent.jobStatus(retry)).toMatchObject({
    status: 'done',
  });
  expect(
    await callerFor(db(), actor).agent.jobStatus({ jobId: stale.jobId }),
  ).toMatchObject({ status: 'failed', runId: stale.runId });
  expect(fake.calls).toHaveLength(1);
});

test('queued jobs run once; a failed job is marked failed and can be retried by enqueueing again', async () => {
  const first = await enqueue('once');
  expect(await enqueue('once')).toEqual(first);
  const bad = new FakeLlm(() => new LlmError('network'));
  expect(await processAgentQueue(db(), agent(), bad, now())).toBe(1);
  const failed = await callerFor(db(), actor).agent.jobStatus(first);
  expect(failed).toMatchObject({ status: 'failed', runId: expect.any(String) });
  expect((await db().select().from(agentRuns))[0]).toMatchObject({
    status: 'failed',
  });
  const second = await enqueue();
  const good = new FakeLlm(() => '{"items":[]}');
  const counts = await Promise.all([
    processAgentQueue(db(), agent(), good, now()),
    processAgentQueue(db(), agent(), good, now()),
  ]);
  expect(counts.reduce((a, b) => a + b, 0)).toBe(1);
  expect(good.calls).toHaveLength(1);
  expect(await callerFor(db(), actor).agent.jobStatus(second)).toMatchObject({
    status: 'done',
  });
  expect(await processAgentQueue(db(), agent(), good, now())).toBe(0);
  expect(
    await db()
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, 'queue-demo.save')),
  ).toHaveLength(1);
});

test('stopping during a model call finishes that job and leaves the next one queued', async () => {
  const first = await enqueue();
  const next = await enqueue();
  const stop = new AbortController();
  const fake = new FakeLlm(() => {
    stop.abort();
    return '{"items":[]}';
  });
  expect(await processAgentQueue(db(), agent(), fake, now(), stop.signal)).toBe(
    1,
  );
  const api = callerFor(db(), actor).agent;
  expect(await api.jobStatus(first)).toMatchObject({ status: 'done' });
  expect(await api.jobStatus(next)).toMatchObject({
    status: 'queued',
    runId: null,
  });
  expect(await processAgentQueue(db(), agent(), fake, now(), stop.signal)).toBe(
    0,
  );
});

test('jobStatus is visible to the initiator and admins only', async () => {
  const job = await enqueue();
  for (const allowed of [actor, admin])
    expect(await callerFor(db(), allowed).agent.jobStatus(job)).toMatchObject({
      status: 'queued',
    });
  await expect(
    callerFor(db(), stranger).agent.jobStatus(job),
  ).rejects.toMatchObject({
    code: 'FORBIDDEN',
    cause: { code: 'INACCESSIBLE' },
  });
  for (const who of [actor, admin])
    await expect(
      callerFor(db(), who).agent.jobStatus({ jobId: randomUUID() }),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: { code: 'INACCESSIBLE' },
    });
});

test('enqueue rolls back with its human command and is audited', async () => {
  await expect(
    runCommand(db(), { name: 'rollback', actor, input: {} }, async (c) => {
      await enqueueAgentJob(c, { feature: 'daily_summary', kind, params: {} });
      throw new Error('fixture rollback');
    }),
  ).rejects.toThrow('fixture rollback');
  expect(await db().select().from(agentJobs)).toEqual([]);
  const job = await enqueue();
  expect(await db().select().from(auditEvents)).toEqual([
    expect.objectContaining({
      action: 'agent.enqueue',
      actorId: actor.userId,
      objectId: job.jobId,
      before: null,
    }),
  ]);
});

test('unknown kinds and mismatched features fail without blocking subsequent jobs', async () => {
  const unknown = await enqueue(undefined, 'unknown-fixture');
  const mismatch = randomUUID();
  registerAgentJobKind(mismatch, () => ({ ...def, feature: 'intake' }));
  const wrong = await enqueue(undefined, mismatch);
  const good = await enqueue();
  const fake = new FakeLlm(() => '{"items":[]}');
  expect(await processAgentQueue(db(), agent(), fake, now())).toBe(3);
  for (const job of [unknown, wrong])
    expect(await callerFor(db(), actor).agent.jobStatus(job)).toMatchObject({
      status: 'failed',
    });
  expect(await callerFor(db(), actor).agent.jobStatus(good)).toMatchObject({
    status: 'done',
  });
  expect(fake.calls).toHaveLength(1);
});

test('admin.agentRuns.list is admin-only and paginates without omissions', async () => {
  for (let i = 0; i < 3; i++) await enqueue();
  // PostgreSQL created_at 有微秒精度；不要让同毫秒入队的最后一条被 JS Date 的领取上限排除。
  const {
    rows: [clock],
  } = await db().$client.query<{ cutoff: Date }>(
    "select clock_timestamp() + interval '1 millisecond' as cutoff",
  );
  if (!clock) throw new Error('缺少测试数据库时间');
  expect(
    await processAgentQueue(
      db(),
      agent(),
      new FakeLlm(() => '{"items":[]}'),
      clock.cutoff,
    ),
  ).toBe(3);
  await expect(
    callerFor(db(), actor).admin.agentRuns.list(),
  ).rejects.toMatchObject({
    code: 'FORBIDDEN',
    cause: { code: 'INACCESSIBLE' },
  });
  const caller = callerFor(db(), admin);
  const first = await caller.admin.agentRuns.list({ limit: 2 });
  expect(first.items).toHaveLength(2);
  expect(first.nextCursor).not.toBeNull();
  const second = await caller.admin.agentRuns.list({
    limit: 2,
    cursor: first.nextCursor ?? undefined,
  });
  expect(second.items).toHaveLength(1);
  expect(second.nextCursor).toBeNull();
  expect(new Set([...first.items, ...second.items].map((r) => r.id)).size).toBe(
    3,
  );
});

async function seedRunStatuses() {
  const unfinished = await interruptedJob(now());
  const failedId = randomUUID();
  const succeededId = randomUUID();
  const run = {
    feature: 'daily_summary',
    taskName: def.name,
    promptVersion: def.promptVersion,
    params: {},
    finishedAt: now(),
  } as const;
  await db()
    .insert(agentRuns)
    .values([
      { ...run, id: failedId, status: 'failed', reason: 'model_failed' },
      { ...run, id: succeededId, status: 'succeeded' },
    ]);
  return { failedId, unfinishedId: unfinished.runId };
}

test('the failed filter excludes runs that have not finished', async () => {
  const { failedId } = await seedRunStatuses();
  const { items } = await callerFor(db(), admin).admin.agentRuns.list({
    status: 'failed',
  });
  expect(items.map((run) => run.id)).toEqual([failedId]);
});

test('the unfinished filter returns only runs without finished_at', async () => {
  const { unfinishedId } = await seedRunStatuses();
  const { items } = await callerFor(db(), admin).admin.agentRuns.list({
    status: 'unfinished',
  });
  expect(items.map((run) => run.id)).toEqual([unfinishedId]);
});
