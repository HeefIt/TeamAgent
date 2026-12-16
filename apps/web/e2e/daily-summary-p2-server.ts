import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createServer as createVite } from 'vite';
import { testDatabaseKey } from '../../api/src/core/agent/flags.js';
import { processAgentQueue } from '../../api/src/core/agent/queue.js';
import { createDb } from '../../api/src/core/db.js';
import { fixedTaskClients } from '../../api/src/core/fixedTaskClients.js';
import { buildServer } from '../../api/src/core/http.js';
import { appSettings } from '../../api/src/core/schema.js';
import { FakeLlm } from '../../api/tests/helpers/fakeLlm.js';
import { aiSummaryFixture, seedAiSummary } from './ai-summary-fixture.js';

// Only the standalone runner starts this server, with its freshly created DB port and password.
const port = Number(process.env.P2_BROWSER_PG_PORT);
const password = process.env.P2_BROWSER_PG_PASSWORD;
assert(
  process.send &&
    port > 0 &&
    port <= 65535 &&
    /^[a-f0-9]{48}$/.test(password ?? ''),
);
const dbUrl = `postgres://teamhub_owner:${password}@127.0.0.1:${port}/teamhub_p2_browser`;
const host = '127.0.0.1';
const model = 'fictional-p2-daily-model';
const token = 'fictional-p2-daily-key';
const inputTokens = 123;
const outputTokens = 45;
const scratch = await mkdtemp(join(tmpdir(), 'teamhub-p2-browser-'));
Object.assign(process.env, {
  ATTACHMENTS_DIR: scratch,
  AI_EXTERNAL_ENABLED: 'true',
  AI_REAL_DATA_ALLOWED: 'false',
  VITE_ICP_RECORD: '',
});
const owner = createDb(dbUrl);
function connectAs(role: 'app' | 'agent') {
  const url = new URL(dbUrl);
  url.searchParams.set('options', `-c role=teamhub_${role}`);
  return createDb(url.toString());
}
const app = connectAs('app');
const agent = connectAs('agent');
const api = buildServer(app);
const stop = new AbortController();
process.once('disconnect', () => stop.abort());
process.on('message', (message) => {
  if (message === 'stop') stop.abort();
});

// Hold the fake response until the browser sees /agent.jobStatus return running.
// This exercises real polling without tying assertions to a sleep or changing the UI.
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const gate = deferred();
const received = deferred();
stop.signal.addEventListener(
  'abort',
  () => {
    received.resolve();
    gate.resolve();
  },
  { once: true },
);
let requests = 0;
let validRequests = 0;
const fake = createHttpServer(async (req, res) => {
  try {
    if (req.method === 'POST' && req.url === '/release') {
      await received.promise;
      assert.equal(validRequests, 1);
      gate.resolve();
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ requests, streamed: true }));
      return;
    }
    if (req.method === 'GET' && req.url === '/evidence') {
      const { rows } = await owner.$client.query(`
        select j.id as "jobId", j.kind, j.status, r.status as "runStatus", r.reason,
          r.model, r.input_tokens as "inputTokens", r.output_tokens as "outputTokens", s.version
        from agent_jobs j join agent_runs r on j.run_id = r.id
        left join agent_summaries s on s.run_id = r.id order by j.created_at
      `);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(rows));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    assert.equal(++requests, 1);
    let body = '';
    for await (const chunk of req) body += String(chunk);
    const payload = JSON.parse(body);
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    assert.equal(req.headers.accept, 'text/event-stream');
    assert.equal(payload.model, model);
    assert.equal(payload.stream, true);
    assert.deepEqual(payload.response_format, { type: 'json_object' });
    assert.equal(payload.tools, undefined);
    const prompt = payload.messages.find(
      (m: { role: string }) => m.role === 'user',
    )?.content;
    assert.equal(typeof prompt, 'string');
    const data = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1));
    assert.equal(data.date, aiSummaryFixture.date);
    const records = data.records as {
      id: string;
      scopeId: string;
      body: { done: string };
    }[];
    assert.deepEqual(records.map((r) => r.body.done).sort(), [
      '虚构后补记录',
      '虚构摘要的原始依据',
    ]);
    assert(
      records.every(
        (r) => /^r\d+$/.test(r.id) && r.scopeId === records[0]?.scopeId,
      ),
    );
    const source = records.find((r) => r.body.done === '虚构摘要的原始依据');
    assert(source);
    const text = JSON.stringify({
      highlights: [
        {
          text: '虚构 PI 验收新摘要',
          why: '核对虚构记录',
          citations: [source.id],
        },
      ],
      progress: [
        {
          title: '虚构摘要项目',
          text: '核对虚构项目进展',
          scopeId: source.scopeId,
          citations: records.map((r) => r.id),
        },
      ],
      blocked: [],
      stillOpen: [],
      decisionsNeeded: [],
    });
    validRequests++;
    received.resolve();
    console.log(
      '[P2 browser] validated one fictional chat/completions request (SSE, JSON object, no tools)',
    );
    await gate.promise;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const frame = (contents: object) =>
      res.write(
        `data: ${JSON.stringify({ id: 'fictional-p2-stream', object: 'chat.completion.chunk', model, created: 0, ...contents })}\n\n`,
      );
    const split = Math.floor(text.length / 2);
    frame({
      choices: [
        {
          index: 0,
          delta: { role: 'assistant', content: text.slice(0, split) },
          finish_reason: null,
        },
      ],
    });
    frame({
      choices: [
        {
          index: 0,
          delta: { content: text.slice(split) },
          finish_reason: null,
        },
      ],
    });
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    frame({
      choices: [],
      usage: {
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens,
        total_tokens: inputTokens + outputTokens,
      },
    });
    res.end('data: [DONE]\n\n');
  } catch (error) {
    // The only client is a fictional fixture. Do not log submitted bodies or credentials.
    console.error(
      '[P2 browser] fixture request rejected:',
      (error as Error).stack?.split('\n').find((line) => line.includes('.ts:')),
    );
    received.resolve();
    res.writeHead(500).end();
  }
});

let vite: Awaited<ReturnType<typeof createVite>> | undefined;
try {
  await migrate(owner, {
    migrationsFolder: fileURLToPath(
      new URL('../../api/migrations/', import.meta.url),
    ),
  });
  await owner
    .insert(appSettings)
    .values({ key: testDatabaseKey, value: 'true' });
  await owner.$client.query(
    "update app_settings set value = 'true' where key = 'ai_enabled'",
  );
  await seedAiSummary(owner);
  await owner.$client.query('ANALYZE');
  fake.listen(0, host);
  await once(fake, 'listening');
  const modelOrigin = `http://${host}:${(fake.address() as AddressInfo).port}`;
  const legacy = new FakeLlm(() => {
    throw new Error('P2 daily summaries must not call legacy');
  });
  const daily = fixedTaskClients(
    {
      AI_DAILY_SUMMARY_PI_ENABLED: 'true',
      AI_BASE_URL: `${modelOrigin}/v1`,
      AI_MODEL: model,
      AI_API_KEY: token,
    },
    legacy,
  );
  const apiOrigin = await api.listen({ host, port: 0 });
  vite = await createVite({
    root: fileURLToPath(new URL('../', import.meta.url)),
    envFile: false,
    cacheDir: join(scratch, 'vite-cache'),
    server: {
      host,
      port: 0,
      strictPort: true,
      proxy: {
        '/api': {
          target: apiOrigin,
          rewrite: (path) => path.replace(/^\/api/, ''),
        },
      },
    },
  });
  await vite.listen();
  const webAddress = vite.httpServer?.address();
  assert(webAddress && typeof webAddress === 'object');
  const webOrigin = `http://${host}:${webAddress.port}`;
  process.send({ webOrigin, apiOrigin, modelOrigin });
  while (!stop.signal.aborted) {
    await processAgentQueue(app, agent, legacy, new Date(), stop.signal, daily);
    await delay(200, undefined, { signal: stop.signal }).catch(
      (err: unknown) => {
        if (!stop.signal.aborted) throw err;
      },
    );
  }
} finally {
  fake.close();
  fake.closeAllConnections();
  await Promise.allSettled([vite?.close(), api.close()]);
  await Promise.allSettled([
    owner.$client.end(),
    app.$client.end(),
    agent.$client.end(),
  ]);
  await rm(scratch, { recursive: true, force: true });
  if (process.connected) process.disconnect();
}
