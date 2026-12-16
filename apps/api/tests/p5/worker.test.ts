import { rm } from 'node:fs/promises';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import { commandReceipts, notifications } from '../../src/core/schema.js';
import { agentSummaries } from '../../src/modules/aiSummary/schema.js';
import { ownerDb, testDb } from '../helpers/db.js';
import { fixture } from '../records/fixture.js';
import {
  actions,
  freshKey,
  listenModel,
  pollOptions,
  prepare,
  setting,
  startWorker,
  state,
  writeEvidence,
} from './harness.js';

const params = {
  kind: 'daily',
  date: '2026-11-01',
  audience: { type: 'team' },
} as const;
const summary = JSON.stringify({
  highlights: [],
  progress: [],
  blocked: [],
  stillOpen: [],
  decisionsNeeded: [],
});
const workers: Awaited<ReturnType<typeof startWorker>>[] = [];
let model: Awaited<ReturnType<typeof listenModel>> | undefined;

async function spawnWorker(options: Parameters<typeof startWorker>[1]) {
  if (!model) throw new Error('model not listening');
  const worker = await startWorker(model.url, options);
  workers.push(worker);
  return worker;
}

beforeEach(async () => {
  await ownerDb().execute(sql`truncate users, agent_runs cascade`);
});

afterEach(async (ctx) => {
  for (const worker of workers.splice(0)) {
    await worker.kill();
    if (ctx.task.result?.state === 'fail' && worker.logs())
      console.error(worker.logs());
    await rm(worker.home, { recursive: true, force: true });
  }
  await model?.close();
  model = undefined;
});

test('real PI worker is killed with SSE in flight; rebuilt legacy worker recovers without replay and drains backlog once', async () => {
  await prepare('daily_summary');
  const f = await fixture(testDb());
  await f.create();
  model = await listenModel();
  const submit = (key = freshKey()) =>
    f.api(f.manager, key).aiSummary.regenerate(params);
  const initial = await submit();
  const pi = await spawnWorker({ dailyPi: true });
  const piFirst = await model.next(0);
  expect(piFirst.body).toMatchObject({
    stream: true,
    response_format: { type: 'json_object' },
  });
  expect(piFirst.body.tools).toBeUndefined();
  piFirst.reply(summary);
  await expect
    .poll(() => state(initial.jobId), pollOptions)
    .toMatchObject({
      job: 'done',
      run: 'succeeded',
      inputTokens: 11,
      outputTokens: 3,
    });
  const piVersion = await f.api(f.manager).aiSummary.get(params);
  expect(piVersion).toMatchObject({ state: 'ready', version: 1 });

  const duplicateKey = freshKey();
  const [interrupted, duplicate] = await Promise.all([
    submit(duplicateKey),
    submit(duplicateKey),
  ]);
  expect(duplicate).toEqual(interrupted);
  const piHeld = await model.next(1);
  expect(piHeld.body.stream).toBe(true);
  piHeld.hold();
  const before = await state(interrupted.jobId);
  expect(before).toMatchObject({
    job: 'running',
    run: 'failed',
    reason: 'interrupted',
    finishedAt: null,
  });
  if (!before.runId) throw new Error('in-flight row has no runId');

  const backlog = [];
  for (let i = 0; i < 3; i++) backlog.push(await submit());
  const queuedWhileHeld = await Promise.all(
    backlog.map((row) => state(row.jobId)),
  );
  expect(
    queuedWhileHeld.every((row) => row.job === 'queued' && row.runId === null),
  ).toBe(true);
  expect(model.requests).toHaveLength(2);
  const killed = await pi.kill();
  expect(killed).toEqual({ code: null, signal: 'SIGKILL' });
  await expect.poll(piHeld.disconnected, pollOptions).toBe(true);
  expect(await state(interrupted.jobId)).toEqual(before);
  // 只推进孤立测试库的 started_at，不手工写任何终态；真实新 Worker 执行过期扫描。
  const aged = await ownerDb()
    .update(agentRuns)
    .set({ startedAt: new Date(Date.now() - 11 * 60_000) })
    .where(eq(agentRuns.id, before.runId))
    .returning({ id: agentRuns.id });
  expect(aged).toEqual([{ id: before.runId }]);

  const legacy = await spawnWorker({ dailyPi: false });
  expect(pi.pid).toBeDefined();
  expect(legacy.pid).toBeDefined();
  expect(legacy.pid).not.toBe(pi.pid);
  for (const [index, job] of backlog.entries()) {
    const request = await model.next(index + 2);
    expect(request.body.stream).toBeUndefined();
    expect(request.body.tools).toBeUndefined();
    if (index === 0) {
      const recovered = await state(interrupted.jobId);
      expect(recovered).toMatchObject({
        job: 'failed',
        run: 'failed',
        reason: 'interrupted',
        runId: before.runId,
      });
      expect(recovered.finishedAt).toBeInstanceOf(Date);
    }
    expect(await state(job.jobId)).toMatchObject({
      job: 'running',
      finishedAt: null,
    });
    request.reply(summary);
    await expect
      .poll(() => state(job.jobId), pollOptions)
      .toMatchObject({
        job: 'done',
        run: 'succeeded',
        inputTokens: 11,
        outputTokens: 3,
      });
  }
  const fresh = await submit();
  const afterRollback = await model.next(5);
  expect(afterRollback.body.stream).toBeUndefined();
  afterRollback.reply(summary);
  await expect
    .poll(() => state(fresh.jobId), pollOptions)
    .toMatchObject({ job: 'done', run: 'succeeded' });
  expect(await submit(duplicateKey)).toEqual(interrupted);
  const legacyExit = await legacy.kill();
  expect(legacyExit).toEqual({ code: null, signal: 'SIGKILL' });
  const notExported = await submit();
  const externalOff = await spawnWorker({ dailyPi: false, external: false });
  await expect
    .poll(() => state(notExported.jobId), pollOptions)
    .toMatchObject({
      job: 'done',
      run: 'skipped',
      reason: 'external_disabled',
    });
  await externalOff.kill();

  const jobs = [initial, interrupted, ...backlog, fresh, notExported];
  const states = await Promise.all(
    jobs.map(async ({ jobId }) => {
      const row = await state(jobId);
      if (!row.runId) throw new Error('missing run');
      const jobAudit = await actions(jobId);
      const runAudit = await actions(row.runId);
      expect(jobAudit).toEqual(
        jobId === interrupted.jobId
          ? ['agent.enqueue', 'agent.job.claim', 'agent.job.interrupted']
          : ['agent.enqueue', 'agent.job.claim'],
      );
      expect(runAudit).toEqual(
        jobId === interrupted.jobId
          ? ['agent.run.start']
          : ['agent.run.finish', 'agent.run.start'],
      );
      return { jobId, ...row, jobAudit, runAudit };
    }),
  );
  expect(new Set(states.map(({ runId }) => runId)).size).toBe(jobs.length);
  expect(
    await testDb().select({ id: agentJobs.id }).from(agentJobs),
  ).toHaveLength(jobs.length);
  expect(
    await testDb().select({ id: agentRuns.id }).from(agentRuns),
  ).toHaveLength(jobs.length);
  const receipts = await testDb()
    .select({ id: commandReceipts.id })
    .from(commandReceipts)
    .where(eq(commandReceipts.key, duplicateKey));
  expect(receipts).toHaveLength(1);
  const saved = await testDb()
    .select({
      id: agentSummaries.id,
      version: agentSummaries.version,
      runId: agentSummaries.runId,
    })
    .from(agentSummaries)
    .orderBy(agentSummaries.version);
  expect(saved.map(({ version, runId }) => [version, runId])).toEqual(
    states
      .filter(({ run }) => run === 'succeeded')
      .map(({ runId }, i) => [i + 1, runId]),
  );
  const summaryAudit = await Promise.all(
    saved.map(async (row) => ({ ...row, audit: await actions(row.id) })),
  );
  for (const row of summaryAudit)
    expect(row.audit).toEqual(['aiSummary.generate']);
  const notices = await testDb()
    .select({
      kind: notifications.kind,
      recipientId: notifications.recipientId,
      dedupeKey: notifications.dedupeKey,
    })
    .from(notifications);
  // Worker 同时跑常规定时器：关于页版本通知不是汇总副作用，且对同一收件人只出现一次。
  expect(notices.every(({ kind }) => kind === 'about_data_updated')).toBe(true);
  expect(
    new Set(
      notices.map(
        ({ recipientId, dedupeKey }) => `${recipientId}:${dedupeKey}`,
      ),
    ).size,
  ).toBe(notices.length);
  expect(
    await f.api(f.manager).aiSummary.get({ ...params, version: 1 }),
  ).toEqual(piVersion);
  expect(model.errors).toEqual([]);
  expect(model.requests.map(({ body }) => body.stream === true)).toEqual([
    true,
    true,
    false,
    false,
    false,
    false,
  ]);
  await writeEvidence('worker-rollback', {
    platform: process.platform,
    workers: [
      { pid: pi.pid, dailyPi: true, external: true, exit: killed },
      { pid: legacy.pid, dailyPi: false, external: true, exit: legacyExit },
      { pid: externalOff.pid, dailyPi: false, external: false },
    ],
    inFlightBeforeExit: before,
    inFlightDisconnected: piHeld.disconnected(),
    recovery:
      'Only started_at aged by 11 minutes after exit; new worker recovered via normal queue polling',
    queuedWhileHeld: backlog.map(({ jobId }) => jobId),
    requestPaths: model.requests.map(({ body }) =>
      body.stream === true ? 'PI SSE' : 'legacy JSON',
    ),
    states,
    summaryAudit,
    duplicateReceipts: receipts.length,
    summaryNotifications: 0,
    unrelatedAboutDataNotifications: notices.length,
    originalVersionReadable: true,
  });
}, 75_000);

test.each([true, false])(
  'closing the runtime external lock before a JSON-format rejection prevents resending (PI=%s)',
  async (dailyPi) => {
    await prepare('daily_summary');
    const f = await fixture(testDb());
    await f.create();
    model = await listenModel();
    const submit = () =>
      f.api(f.manager, freshKey()).aiSummary.regenerate(params);
    const held = await submit();
    await spawnWorker({ dailyPi });
    const first = await model.next(0);
    expect(first.body.stream === true).toBe(dailyPi);
    expect(first.body.response_format).toEqual({ type: 'json_object' });
    expect(await state(held.jobId)).toMatchObject({
      job: 'running',
      finishedAt: null,
    });
    // 两个 Worker 引擎都通过真实数据锁；条件在此测试库内修改且不引入真实数据。
    await setting('ai_test_database', 'false');
    const next = await submit();
    first.rejectJsonFormat();
    await expect
      .poll(async () => {
        if (model?.requests.length !== 1)
          throw new Error('model resent the in-flight payload');
        return state(held.jobId);
      }, pollOptions)
      .toMatchObject({
        job: 'done',
        run: 'skipped',
        reason: 'real_data_locked',
      });
    await expect
      .poll(() => state(next.jobId), pollOptions)
      .toMatchObject({
        job: 'done',
        run: 'skipped',
        reason: 'real_data_locked',
      });
    expect(model.requests).toHaveLength(1);
    expect(await testDb().select().from(agentSummaries)).toHaveLength(0);
    await writeEvidence(`worker-external-${dailyPi ? 'pi' : 'legacy'}`, {
      lock: 'ai_test_database=false, AI_REAL_DATA_ALLOWED=false',
      requests: model.requests.length,
      held: { ...held, ...(await state(held.jobId)) },
      next: { ...next, ...(await state(next.jobId)) },
      summaryWrites: 0,
    });
  },
);
