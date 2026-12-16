import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { expect, inject } from 'vitest';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import { addDays, todayInShanghai } from '../../src/core/calendar.js';
import {
  appSettings,
  auditEvents,
  calendarExceptions,
} from '../../src/core/schema.js';
import { ownerDb, testDb } from '../helpers/db.js';

const loopback = '127.0.0.1';
const workerEntry = fileURLToPath(
  new URL('../../dist/src/worker.js', import.meta.url),
);
const localWorkerEntry = fileURLToPath(
  new URL('../../dist/src/workerLocal.js', import.meta.url),
);
export const pollOptions = { timeout: 16_000, interval: 100 };

export async function prepare(feature: 'daily_summary' | 'qa') {
  // 普通 Worker 照常启动定时器，但这些虚构日期不是工作日，不会产生无关定时汇总。
  const today = todayInShanghai(new Date());
  await ownerDb()
    .insert(calendarExceptions)
    .values(
      [-1, 0, 1].map((offset) => ({
        date: addDays(today, offset),
        isWorkday: false,
        reason: 'P5 fixture',
      })),
    )
    .onConflictDoNothing();
  await ownerDb().execute(
    sql`update app_settings set value = 'false' where key like 'ai_feature_%'`,
  );
  await setting(`ai_feature_${feature}`, 'true');
  await setting('ai_enabled', 'true');
  await setting('ai_test_database', 'true');
}

export async function setting(key: string, value: string) {
  const [row] = await testDb()
    .update(appSettings)
    .set({ value })
    .where(eq(appSettings.key, key))
    .returning({ key: appSettings.key });
  expect(row?.key).toBe(key);
}

export async function state(jobId: string) {
  const [row] = await testDb()
    .select({
      job: agentJobs.status,
      runId: agentRuns.id,
      run: agentRuns.status,
      reason: agentRuns.reason,
      finishedAt: agentRuns.finishedAt,
      inputTokens: agentRuns.inputTokens,
      outputTokens: agentRuns.outputTokens,
    })
    .from(agentJobs)
    .leftJoin(agentRuns, eq(agentJobs.runId, agentRuns.id))
    .where(eq(agentJobs.id, jobId));
  if (!row) throw new Error('P5 job missing');
  return row;
}

export async function actions(id: string) {
  return (
    await testDb()
      .select({ action: auditEvents.action })
      .from(auditEvents)
      .where(eq(auditEvents.objectId, id))
  )
    .map(({ action }) => action)
    .sort();
}

export async function writeEvidence(name: string, data: object) {
  const dir = process.env.TEAMHUB_P5_EVIDENCE_DIR;
  if (!dir) throw new Error('Use bash p0-baseline/run.sh --p5');
  await mkdir(dir, { recursive: true });
  const time = new Date().toISOString().replace(/[:.]/g, '-');
  await writeFile(
    join(dir, `${name}-${time}.json`),
    `${JSON.stringify(data, null, 2)}\n`,
    { flag: 'wx' },
  );
}

export const workerPiRoutes = [
  'DAILY_SUMMARY',
  'QA',
  'WEEKLY_SUMMARY',
  'NEXT_DAY',
  'CAPABILITY_MINING',
  'ASSET_MINING',
  'INTAKE_DRAFT',
  'RECORD_ASSIST',
  'RISK_ANALYSIS',
  'RISK_SCAN',
] as const;
export type WorkerPiRoute = (typeof workerPiRoutes)[number];

export async function startWorker(
  baseUrl: string,
  options: {
    dailyPi?: boolean;
    qaPi?: boolean;
    external?: boolean;
    piRoutes?: readonly WorkerPiRoute[];
    localEntry?: boolean;
  } = {},
) {
  const owner = new URL(inject('templateDatabaseUrl'));
  const model = new URL(baseUrl);
  const result = await testDb().$client.query<{ name: string }>(
    'select current_database() as name',
  );
  const name = result.rows[0]?.name;
  if (
    owner.hostname !== loopback ||
    owner.username !== 'p0_owner' ||
    !name ||
    !/^teamhub_test_[a-f0-9]{32}$/.test(name) ||
    model.origin !== `http://${loopback}:${model.port}` ||
    model.pathname !== '/v1'
  ) {
    throw new Error('P5 requires its disposable DB and loopback model server');
  }
  const home = await mkdtemp(join(tmpdir(), 'teamhub-p5-worker-'));
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TZ']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  owner.pathname = `/${name}`;
  owner.username = 'teamhub_app';
  owner.password = inject('appDatabasePassword');
  env.DATABASE_URL = owner.toString();
  owner.username = 'teamhub_agent';
  owner.password = inject('agentDatabasePassword');
  env.DATABASE_URL_AGENT = owner.toString();
  const piFlags = Object.fromEntries(
    workerPiRoutes.flatMap((route) => {
      const enabled =
        options.piRoutes?.includes(route) ??
        (options.localEntry === true ||
          (route === 'DAILY_SUMMARY' && options.dailyPi === true) ||
          (route === 'QA' && options.qaPi === true));
      // 对本机入口只注入显式回退项，真实进程必须用默认值选择其他路径。
      return options.localEntry && enabled
        ? []
        : [[`AI_${route}_PI_ENABLED`, String(enabled)]];
    }),
  );
  const child = spawn(
    process.execPath,
    [options.localEntry ? localWorkerEntry : workerEntry],
    {
      cwd: home,
      env: {
        ...env,
        HOME: home,
        USERPROFILE: home,
        APPDATA: join(home, 'appdata'),
        LOCALAPPDATA: join(home, 'localappdata'),
        XDG_CONFIG_HOME: join(home, 'config'),
        XDG_DATA_HOME: join(home, 'data'),
        XDG_CACHE_HOME: join(home, 'cache'),
        PI_CODING_AGENT_DIR: join(home, 'pi'),
        ...(options.localEntry ? {} : { OPENAI_LOG: 'off' }),
        AI_BASE_URL: baseUrl,
        AI_MODEL: 'p5-fictional',
        AI_API_KEY: 'p5-local-only',
        AI_EXTERNAL_ENABLED: String(options.external ?? true),
        AI_REAL_DATA_ALLOWED: 'false',
        ...piFlags,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  let logs = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    logs += chunk;
  });
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    logs += chunk;
  });
  let closed = false;
  const exited = new Promise<{ code: number | null; signal: string | null }>(
    (resolve) => {
      child.once('error', (err) => {
        logs += err.message;
      });
      child.once('close', (code, signal) => {
        closed = true;
        resolve({ code, signal });
      });
    },
  );
  return {
    home,
    pid: child.pid,
    logs: () => logs,
    piFlags,
    async stopIdle() {
      if (!closed)
        child.kill(process.platform === 'win32' ? 'SIGKILL' : 'SIGTERM');
      return exited;
    },
    async kill() {
      // Windows Node 的 SIGTERM 也会强杀，这里的验收明确用真实强杀，不假装优雅停机。
      if (!closed) child.kill('SIGKILL');
      return exited;
    },
  };
}

export type ModelBody = {
  stream?: boolean;
  response_format?: unknown;
  store?: boolean;
  tools?: unknown[];
  messages: Array<{ role: string; content: unknown }>;
};
const usage = { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 };

export async function listenModel() {
  const errors: string[] = [];
  const requests: {
    body: ModelBody;
    disconnected: () => boolean;
    hold: () => void;
    rejectJsonFormat: () => void;
    reply: (text: string, responseModel?: string) => void;
    tool: (name: string, args: object) => void;
  }[] = [];
  const server = createServer(async (req, res) => {
    try {
      if (req.url !== '/v1/chat/completions' || req.method !== 'POST')
        throw new Error('unexpected request');
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body: ModelBody = JSON.parse(
        Buffer.concat(chunks).toString('utf8'),
      );
      let disconnected = false;
      res.once('close', () => {
        disconnected = !res.writableFinished;
      });
      let responseModel = 'p5-fictional';
      const part = (
        delta: object,
        finish: string | null,
        used?: typeof usage,
      ) =>
        `data: ${JSON.stringify({ id: 'p5-fixture-call', object: 'chat.completion.chunk', model: responseModel, created: 1, choices: [{ index: 0, delta, finish_reason: finish }], usage: used })}\n\n`;
      const sse = (delta: object, finish: string) => {
        res.setHeader('content-type', 'text/event-stream');
        res.end(
          `${part(delta, null)}${part({}, finish, usage)}data: [DONE]\n\n`,
        );
      };
      const json = (payload: object) => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(payload));
      };
      requests.push({
        body,
        disconnected: () => disconnected,
        hold() {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(': pending\n\n');
        },
        rejectJsonFormat() {
          res.statusCode = 400;
          json({
            error: {
              param: 'response_format',
              message: 'response_format is not supported',
            },
          });
        },
        reply(text, name) {
          responseModel = name ?? responseModel;
          if (body.stream) sse({ role: 'assistant', content: text }, 'stop');
          else
            json({
              model: responseModel,
              usage,
              choices: [{ message: { content: text } }],
            });
        },
        tool(name, args) {
          const call = {
            id: 'call_fixture',
            type: 'function',
            function: { name, arguments: JSON.stringify(args) },
          };
          if (body.stream)
            sse(
              { role: 'assistant', tool_calls: [{ index: 0, ...call }] },
              'tool_calls',
            );
          else
            json({
              model: 'p5-fictional',
              usage,
              choices: [{ message: { content: null, tool_calls: [call] } }],
            });
        },
      });
    } catch {
      errors.push('invalid mock-model request');
      res.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, loopback, resolve);
  });
  const addr = server.address();
  if (typeof addr !== 'object' || !addr)
    throw new Error('loopback bind failed');
  return {
    url: `http://${loopback}:${addr.port}/v1`,
    requests,
    errors,
    async next(index: number) {
      await expect
        .poll(() => requests.length, pollOptions)
        .toBeGreaterThan(index);
      const request = requests[index];
      if (!request) throw new Error('missing model request');
      return request;
    },
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}

export const freshKey = randomUUID;
