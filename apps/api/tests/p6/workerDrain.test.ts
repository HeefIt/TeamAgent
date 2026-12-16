import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { eq } from 'drizzle-orm';
import { expect, inject, test } from 'vitest';
import { parse } from 'yaml';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import { agentSummaries } from '../../src/modules/aiSummary/schema.js';
import { qaAnswers, qaQuestions } from '../../src/modules/qa/schema.js';
import { testDb } from '../helpers/db.js';
import {
  actions,
  freshKey,
  pollOptions,
  prepare,
  setting,
  state,
  writeEvidence,
} from '../p5/harness.js';
import { fixture } from '../records/fixture.js';

const dbContainer = process.env.TEAMHUB_P6_DB_CONTAINER;
const modelPort = process.env.TEAMHUB_P6_MODEL_PORT;
const exec = promisify(execFile);
const role = (name: string, password: string, db: string) =>
  `postgres://${name}:${encodeURIComponent(password)}@127.0.0.1:5432/${db}`;
const imageTag = 'teamhub-pi-local:p5-api-worker-validated';
const routes = [
  'DAILY_SUMMARY',
  'WEEKLY_SUMMARY',
  'NEXT_DAY',
  'CAPABILITY_MINING',
  'ASSET_MINING',
  'INTAKE_DRAFT',
  'RECORD_ASSIST',
  'RISK_ANALYSIS',
  'RISK_SCAN',
  'QA',
];

type Call = {
  kind: 'fixed' | 'qa';
  stream: boolean;
  disconnected: boolean;
  finished: boolean;
};

async function docker(...args: string[]) {
  const { stdout } = await exec('docker', args, {
    windowsHide: true,
    timeout: 100_000,
  });
  return stdout.trim();
}

test.skipIf(!dbContainer || !modelPort)(
  'Linux SIGTERM lets a fixed request finish, cancels QA and leaves the next job to a rebuilt legacy worker',
  async ({ onTestFinished }) => {
    const baseDb = new URL(inject('templateDatabaseUrl'));
    if (
      !dbContainer ||
      !/^[a-f0-9]{64}$/.test(dbContainer) ||
      !modelPort ||
      !/^\d{2,5}$/.test(modelPort) ||
      baseDb.hostname !== '127.0.0.1' ||
      baseDb.username !== 'p0_owner' ||
      (await docker(
        'inspect',
        '--format',
        '{{index .Config.Labels "teamhub.acceptance"}}',
        dbContainer,
      )) !== 'p6-readiness' ||
      (await docker('port', dbContainer, '5432/tcp')) !==
        `127.0.0.1:${baseDb.port}` ||
      (await docker('port', dbContainer, '19110/tcp')) !==
        `127.0.0.1:${modelPort}`
    ) {
      throw new Error(
        'Use bash p0-baseline/run.sh --p6-readiness with its disposable database',
      );
    }
    const compose = parse(
      await readFile(
        new URL('../../../../deploy/compose.yml', import.meta.url),
        'utf8',
      ),
    );
    const { environment, stop_grace_period: grace } = compose.services.worker;
    expect(grace).toBe('90s');
    for (const route of routes) {
      const flag = `AI_${route}_PI_ENABLED`;
      expect(environment[flag]).toBe(`\${${flag}:-false}`);
    }
    const image = await docker(
      'image',
      'inspect',
      '--format',
      '{{.Id}}',
      imageTag,
    );
    expect(image).toMatch(/^sha256:[a-f0-9]{64}$/);
    const db = testDb();
    const database = (
      await db.$client.query<{ name: string }>(
        'select current_database() as name',
      )
    ).rows[0]?.name;
    if (!database || !/^teamhub_test_[a-f0-9]{32}$/.test(database))
      throw new Error('invalid fixture DB');

    const containers: string[] = [];
    onTestFinished(async () => {
      for (const id of containers.reverse()) await docker('rm', '--force', id);
    });
    async function start(args: string[], ...command: string[]) {
      const id = await docker(
        'run',
        '--detach',
        '--pull',
        'never',
        '--network',
        `container:${dbContainer}`,
        '--label',
        'teamhub.acceptance=p6-readiness',
        '--read-only',
        ...args,
        image,
        ...command,
      );
      containers.push(id);
      return id;
    }
    const worker = (pi: boolean) =>
      start(
        [
          '--stop-signal',
          'SIGTERM',
          '--stop-timeout',
          String(parseInt(grace, 10)),
          '--env',
          `DATABASE_URL=${role('teamhub_app', inject('appDatabasePassword'), database)}`,
          '--env',
          `DATABASE_URL_AGENT=${role('teamhub_agent', inject('agentDatabasePassword'), database)}`,
          '--env',
          'AI_BASE_URL=http://127.0.0.1:19110/v1',
          '--env',
          'AI_MODEL=p6-fictional',
          '--env',
          'AI_API_KEY=p6-local-only',
          '--env',
          'AI_EXTERNAL_ENABLED=true',
          '--env',
          'AI_REAL_DATA_ALLOWED=false',
          '--env',
          'OPENAI_LOG=off',
          '--env',
          `AI_DAILY_SUMMARY_PI_ENABLED=${pi}`,
          '--env',
          `AI_QA_PI_ENABLED=${pi}`,
        ],
        'node',
        'src/worker.js',
      );
    const model = `http://127.0.0.1:${modelPort}`;
    async function calls(): Promise<Call[]> {
      const response = await fetch(`${model}/state`, {
        signal: AbortSignal.timeout(2000),
      });
      if (!response.ok) throw new Error('fixture gateway not ready');
      return response.json() as Promise<Call[]>;
    }
    async function release(index: number) {
      const response = await fetch(`${model}/release/${index}`, {
        method: 'POST',
        signal: AbortSignal.timeout(2000),
      });
      expect(response.ok).toBe(true);
      await response.json();
    }

    const gateway = fileURLToPath(new URL('./gateway.cjs', import.meta.url));
    await start(
      [
        '--mount',
        `type=bind,source=${gateway},target=/p6-gateway.cjs,readonly`,
      ],
      'node',
      '/p6-gateway.cjs',
    );
    await expect.poll(calls, pollOptions).toEqual([]);
    await prepare('daily_summary');
    await setting('ai_feature_qa', 'true');
    const f = await fixture(db);
    await f.create();
    const params = {
      kind: 'daily',
      date: '2026-11-01',
      audience: { type: 'team' },
    } as const;
    const enqueue = () =>
      f.api(f.manager, freshKey()).aiSummary.regenerate(params);
    const initial = await enqueue();
    const question = await f
      .api(f.member)
      .qa.ask({ text: '虚构 P6 优雅退场问答' });
    const [queuedQuestion] = await db
      .select({ jobId: qaQuestions.jobId })
      .from(qaQuestions)
      .where(eq(qaQuestions.id, question.questionId));
    if (!queuedQuestion?.jobId) throw new Error('fixture QA job missing');
    const qaJob = queuedQuestion.jobId;

    const pi = await worker(true);
    await expect.poll(calls, pollOptions).toHaveLength(2);
    const captured = await calls();
    expect(captured.map(({ kind }) => kind).sort()).toEqual(['fixed', 'qa']);
    expect(
      captured.every(({ stream, disconnected }) => stream && !disconnected),
    ).toBe(true);
    const fixedIndex = captured.findIndex(({ kind }) => kind === 'fixed');
    const qaIndex = captured.findIndex(({ kind }) => kind === 'qa');
    const pending = await enqueue();
    expect(await state(pending.jobId)).toMatchObject({
      job: 'queued',
      runId: null,
    });
    expect(await state(initial.jobId)).toMatchObject({
      job: 'running',
      finishedAt: null,
    });
    expect(await state(qaJob)).toMatchObject({
      job: 'running',
      finishedAt: null,
    });

    const stopping = docker('stop', pi);
    // QA 的真实 HTTP 断开和数据库结算用来确认容器主进程已处理 SIGTERM，而非等待到强杀。
    void stopping.catch(() => undefined);
    await expect
      .poll(async () => (await calls())[qaIndex]?.disconnected, pollOptions)
      .toBe(true);
    await expect
      .poll(() => state(qaJob), pollOptions)
      .toMatchObject({
        job: 'failed',
        run: 'failed',
        reason: 'interrupted',
        finishedAt: expect.any(Date),
      });
    const drainedQa = await state(qaJob);
    expect(
      await db
        .select()
        .from(qaAnswers)
        .where(eq(qaAnswers.questionId, question.questionId)),
    ).toMatchObject([{ kind: 'failed', segments: [], unknowns: [] }]);
    expect(await state(initial.jobId)).toMatchObject({
      job: 'running',
      finishedAt: null,
    });
    expect(await state(pending.jobId)).toMatchObject({
      job: 'queued',
      runId: null,
    });
    expect(await calls()).toHaveLength(2);
    await release(fixedIndex);
    await stopping;
    expect(
      await docker(
        'inspect',
        '--format',
        '{{.State.ExitCode}} {{.State.Running}}',
        pi,
      ),
    ).toBe('0 false');
    const beforeRestart = await state(initial.jobId);
    expect(beforeRestart).toMatchObject({
      job: 'done',
      run: 'succeeded',
      inputTokens: 11,
      outputTokens: 3,
    });
    expect(await state(pending.jobId)).toMatchObject({
      job: 'queued',
      runId: null,
    });
    expect(await calls()).toHaveLength(2);

    const legacy = await worker(false);
    expect(legacy).not.toBe(pi);
    await expect.poll(calls, pollOptions).toHaveLength(3);
    expect((await calls())[2]).toMatchObject({ kind: 'fixed', stream: false });
    await release(2);
    await expect
      .poll(() => state(pending.jobId), pollOptions)
      .toMatchObject({
        job: 'done',
        run: 'succeeded',
        inputTokens: 11,
        outputTokens: 3,
      });
    await docker('stop', legacy);
    expect(
      await docker(
        'inspect',
        '--format',
        '{{.State.ExitCode}} {{.State.Running}}',
        legacy,
      ),
    ).toBe('0 false');
    const drainedPending = await state(pending.jobId);
    const saved = await db
      .select({
        id: agentSummaries.id,
        version: agentSummaries.version,
        runId: agentSummaries.runId,
      })
      .from(agentSummaries)
      .orderBy(agentSummaries.version);
    expect(saved.map(({ version, runId }) => [version, runId])).toEqual([
      [1, beforeRestart.runId],
      [2, drainedPending.runId],
    ]);
    expect(await db.select({ id: agentJobs.id }).from(agentJobs)).toHaveLength(
      3,
    );
    expect(await db.select({ id: agentRuns.id }).from(agentRuns)).toHaveLength(
      3,
    );
    const jobs = await Promise.all(
      [initial.jobId, qaJob, pending.jobId].map(async (id) => {
        const row = await state(id);
        expect(row.runId).toBeTruthy();
        const jobAudit = await actions(id);
        const runAudit = await actions(row.runId ?? '');
        expect(jobAudit).toEqual(['agent.enqueue', 'agent.job.claim']);
        expect(runAudit).toEqual(['agent.run.finish', 'agent.run.start']);
        return { jobId: id, ...row, jobAudit, runAudit };
      }),
    );
    const summaries = await Promise.all(
      saved.map(async (row) => ({ ...row, audit: await actions(row.id) })),
    );
    for (const row of summaries)
      expect(row.audit).toEqual(['aiSummary.generate']);
    const requests = await calls();
    expect(requests).toHaveLength(3);
    expect(requests[qaIndex]).toMatchObject({
      disconnected: true,
      finished: false,
    });
    await writeEvidence('worker-sigterm', {
      image,
      grace,
      initialWorker: pi,
      legacyWorker: legacy,
      bothExitCodes: [0, 0],
      qaInterrupted: drainedQa.reason,
      nextStillQueuedAfterPiExit: true,
      requests,
      jobs,
      summaries,
      defaultsOff: routes.length,
    });
  },
  120_000,
);
