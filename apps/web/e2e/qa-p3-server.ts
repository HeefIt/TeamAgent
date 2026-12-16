import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, eq, inArray } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createServer as createVite } from 'vite';
import { testDatabaseKey } from '../../api/src/core/agent/flags.js';
import { createDb } from '../../api/src/core/db.js';
import { buildServer } from '../../api/src/core/http.js';
import { appSettings } from '../../api/src/core/schema.js';
import { users } from '../../api/src/modules/org/schema.js';
import { scopeMembers } from '../../api/src/modules/scopes/schema.js';
import {
  type QaSeed,
  qaAnswerText,
  qaExcludedName,
  qaHiddenExcludedName,
  qaItemTitle,
  seedQa,
} from './qa-fixture.js';

const port = Number(process.env.P3_BROWSER_PG_PORT);
const password = process.env.P3_BROWSER_PG_PASSWORD;
assert(process.send && Number.isInteger(port) && port > 0 && port <= 65_535);
assert(/^[a-f0-9]{48}$/.test(password ?? ''));
const host = '127.0.0.1';
const dbUrl = `postgres://teamhub_owner:${password}@${host}:${port}/teamhub_p3_browser`;
const asRole = (role: 'app' | 'agent') => {
  const url = new URL(dbUrl);
  url.searchParams.set('options', `-c role=teamhub_${role}`);
  return url.toString();
};
const model = 'fictional-p3-qa-model';
const token = 'fictional-p3-qa-key';
const scratch = await mkdtemp(join(tmpdir(), 'teamhub-p3-browser-'));
const owner = createDb(dbUrl);
const app = createDb(asRole('app'));
const api = buildServer(app);
const stop = new AbortController();
process.once('disconnect', () => stop.abort());
process.on('message', (message) => {
  if (message === 'stop') stop.abort();
});

let member: QaSeed;
let requests = 0;
let completed = 0;
let rejected = false;
let alias: string;
let release!: () => void;
const finalReplyGate = new Promise<void>((resolve) => {
  release = resolve;
});

type ModelMessage = {
  role: string;
  content?: string;
  tool_call_id?: string;
  tool_calls?: { id: string }[];
};
const fake = createServer(async (req, res) => {
  const json = (value: unknown) =>
    res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify(value));
  try {
    if (req.method === 'GET' && req.url === '/session') {
      json(member);
      return;
    }
    if (req.method === 'POST' && req.url === '/release') {
      assert.equal(requests, 3);
      assert.equal(completed, 2);
      assert.equal(rejected, false);
      release();
      json({ released: true });
      return;
    }
    if (req.method === 'POST' && req.url === '/revoke') {
      assert.equal(completed, 3);
      await owner
        .delete(scopeMembers)
        .where(
          and(
            eq(scopeMembers.scopeId, member.projectId),
            eq(scopeMembers.userId, member.userId),
          ),
        );
      json({ revoked: true });
      return;
    }
    if (req.method === 'GET' && req.url === '/evidence') {
      const { rows } = await owner.$client.query(
        `
        select q.id as "questionId", q.hint_scope_id = $1 as "projectHintMatched",
          j.kind as "jobKind", j.status as "jobStatus", r.status as "runStatus", r.reason,
          r.model, r.input_tokens as "inputTokens", r.output_tokens as "outputTokens",
          a.kind as "answerKind", a.segments->0->'citations' = jsonb_build_array($2::text) as "citationMatched",
          (select json_agg(json_build_object('tool', s.tool, 'count', s.result_count) order by s.step_no)
            from qa_steps s where s.run_id = r.id) as steps
        from qa_questions q join agent_jobs j on q.job_id = j.id
        left join agent_runs r on j.run_id = r.id
        left join qa_answers a on q.id = a.question_id
        where q.user_id = $3 order by q.asked_at
      `,
        [member.projectId, member.itemId, member.userId],
      );
      json({ requests, completed, rejected, rows });
      return;
    }
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    const round = ++requests;
    assert(round <= 3);
    let body = '';
    for await (const chunk of req) body += String(chunk);
    const payload = JSON.parse(body) as {
      model: string;
      stream: boolean;
      messages: ModelMessage[];
      tools: { type: string; function: { name: string } }[];
    };
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    assert.equal(req.headers.accept, 'text/event-stream');
    assert.equal(payload.model, model);
    assert.equal(payload.stream, true);
    assert.equal(payload.tools.length, 13);
    assert(payload.tools.every((tool) => tool.type === 'function'));
    const names = payload.tools.map((tool) => tool.function.name);
    assert(
      names.includes('search') &&
        names.includes('work_item') &&
        names.includes('scope'),
    );
    for (const secret of [
      qaExcludedName,
      qaHiddenExcludedName,
      member.itemId,
      member.projectId,
    ])
      assert(!body.includes(secret));
    const question = payload.messages.find((m) => m.role === 'user')?.content;
    assert(question?.includes(qaItemTitle) && /提问页面：r\d+/.test(question));
    const results = payload.messages.filter((m) => m.role === 'tool');
    const assistantIds = payload.messages.flatMap(
      (m) => m.tool_calls?.map((call) => call.id) ?? [],
    );
    const priorIds =
      round === 1
        ? []
        : round === 2
          ? ['p3_search']
          : ['p3_search', 'p3_item', 'p3_scope'];
    assert.deepEqual(assistantIds, priorIds);
    assert.deepEqual(
      results.map((m) => m.tool_call_id),
      priorIds,
    );
    if (round === 2) {
      const search = JSON.parse(results[0]?.content ?? '{}').rows;
      assert.equal(search.length, 1);
      assert.equal(search[0]?.title, qaItemTitle);
      alias = search[0]?.id;
      assert.match(alias, /^r\d+$/);
    }
    if (round === 3) {
      const item = JSON.parse(results[1]?.content ?? '{}').rows;
      assert.equal(item.length, 1);
      assert.equal(item[0]?.title, qaItemTitle);
      assert.equal(item[0]?.id, alias);
      assert.equal(JSON.parse(results[2]?.content ?? '{}').rows.length, 1);
    }
    console.log(`[P3 browser] validated fictional PI SSE request ${round}/3`);
    if (round === 3) await finalReplyGate;
    if (stop.signal.aborted || res.destroyed) return;

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const frame = (contents: object) =>
      res.write(
        `data: ${JSON.stringify({
          id: `fictional-p3-stream-${round}`,
          object: 'chat.completion.chunk',
          model,
          created: 0,
          ...contents,
        })}\n\n`,
      );
    const delta = (content: object, finish_reason: string | null = null) =>
      frame({ choices: [{ index: 0, delta: content, finish_reason }] });
    const tool = (index: number, id: string, name: string, args: object) => {
      const data = JSON.stringify(args);
      delta({
        tool_calls: [
          {
            index,
            id,
            type: 'function',
            function: { name, arguments: data.slice(0, 5) },
          },
        ],
      });
      delta({
        tool_calls: [{ index, function: { arguments: data.slice(5) } }],
      });
    };
    delta({ role: 'assistant' });
    if (round === 1) tool(0, 'p3_search', 'search', { keyword: qaItemTitle });
    if (round === 2) {
      tool(0, 'p3_item', 'work_item', { action: 'get', id: alias });
      tool(1, 'p3_scope', 'scope', { action: 'list' });
    }
    if (round === 3) {
      const data = JSON.stringify({
        kind: 'answer',
        segments: [{ text: qaAnswerText, citations: [alias] }],
        unknowns: [],
      });
      const midpoint = Math.floor(data.length / 2);
      delta({ content: data.slice(0, midpoint) });
      delta({ content: data.slice(midpoint) });
    }
    delta({}, round === 3 ? 'stop' : 'tool_calls');
    frame({
      choices: [],
      usage: {
        prompt_tokens: round * 10,
        completion_tokens: round,
        total_tokens: round * 11,
      },
    });
    completed++;
    res.end('data: [DONE]\n\n');
  } catch (error) {
    rejected = true;
    // Do not log the payload, credentials, or values from failed assertions.
    console.error(
      '[P3 browser] fixture rejected request:',
      (error as Error).stack
        ?.split('\n')
        .find((line) => line.includes('qa-p3-server.ts:')),
    );
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

let vite: Awaited<ReturnType<typeof createVite>> | undefined;
let workerStarted = false;
try {
  await migrate(owner, {
    migrationsFolder: fileURLToPath(
      new URL('../../api/migrations/', import.meta.url),
    ),
  });
  await owner
    .insert(appSettings)
    .values({ key: testDatabaseKey, value: 'true' });
  // The real worker also ticks scheduled jobs; keep all non-QA model work off.
  await owner.$client.query(
    "update app_settings set value = 'false' where key like 'ai_feature_%'",
  );
  await owner
    .update(appSettings)
    .set({ value: 'true' })
    .where(inArray(appSettings.key, ['ai_enabled', 'ai_feature_qa']));
  const [root] = await owner
    .insert(users)
    .values({
      loginName: 'fictional-p3-qa-root',
      displayName: '虚构项目负责人',
      mustChangePassword: false,
    })
    .returning({ id: users.id });
  assert(root);
  member = await seedQa(owner, root.id);
  await owner.$client.query('ANALYZE');
  fake.listen(0, host);
  await once(fake, 'listening');
  const modelOrigin = `http://${host}:${(fake.address() as AddressInfo).port}`;
  Object.assign(process.env, {
    DATABASE_URL: asRole('app'),
    DATABASE_URL_AGENT: asRole('agent'),
    ATTACHMENTS_DIR: scratch,
    AI_EXTERNAL_ENABLED: 'true',
    AI_REAL_DATA_ALLOWED: 'false',
    AI_QA_PI_ENABLED: 'true',
    AI_BASE_URL: `${modelOrigin}/v1`,
    AI_MODEL: model,
    AI_API_KEY: token,
    OPENAI_LOG: 'off',
    VITE_ICP_RECORD: '',
  });
  const apiOrigin = await api.listen({ host, port: 0 });
  vite = await createVite({
    root: fileURLToPath(new URL('../', import.meta.url)),
    envDir: false,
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
  const address = vite.httpServer?.address();
  assert(address && typeof address === 'object');
  // Start exactly the production worker entry, using only the disposable DB and loopback model.
  await import('../../api/src/worker.js');
  workerStarted = true;
  process.send({
    webOrigin: `http://${host}:${address.port}`,
    apiOrigin,
    modelOrigin,
  });
  if (!stop.signal.aborted) await once(stop.signal, 'abort');
} finally {
  if (workerStarted) process.emit('SIGTERM', 'SIGTERM');
  release();
  fake.close();
  fake.closeAllConnections();
  await Promise.allSettled([vite?.close(), api.close()]);
  await Promise.allSettled([owner.$client.end(), app.$client.end()]);
  await rm(scratch, { recursive: true, force: true });
  if (process.connected) process.disconnect();
}
