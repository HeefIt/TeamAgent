import { inspect } from 'node:util';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  JSON_OBJECT_INSTRUCTION,
  type LlmMessage,
} from '../../src/core/llm.js';
import { createPiFixedComplete } from '../../src/core/piFixedComplete.js';

// Stub only fetch: request building, SSE parsing and final stop reasons use PI 1.9.0.
const env = {
  AI_BASE_URL: 'https://model.invalid/v1/',
  AI_MODEL: 'fixture-alias',
  AI_API_KEY: 'fixture-secret-key',
};
const messages: LlmMessage[] = [
  { role: 'system', content: '虚构系统指令' },
  { role: 'user', content: '虚构私密正文' },
  { role: 'system', content: '另一条系统指令' },
  { role: 'user', content: '虚构用户补充' },
];
const options = { maxTokens: 123, timeoutMs: 1000 };
const usage = { prompt_tokens: 11, completion_tokens: 3 };

function chunk(fields: object) {
  return `data: ${JSON.stringify({ id: 'fixture', model: 'fixture-resolved', ...fields })}\n\n`;
}

function choice(delta: object, finish: string | null = null) {
  return chunk({ choices: [{ index: 0, delta, finish_reason: finish }] });
}

function sse(body: BodyInit) {
  return new Response(body, {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function answer(reportedUsage: unknown = usage) {
  return sse(
    choice({ content: '{"ok":' }) +
      choice({ reasoning_content: '不应返回的推理', content: 'true}' }) +
      choice({}, 'stop') +
      chunk({ choices: [], usage: reportedUsage }) +
      'data: [DONE]\n\n',
  );
}

function formatError(status = 400) {
  return Response.json(
    { error: { param: 'response_format', message: 'unsupported parameter' } },
    { status },
  );
}

function stubFetch() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

beforeEach(() => vi.stubEnv('OPENAI_LOG', 'off'));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test('sends one JSON-mode SSE request without tools, preserves roles and returns raw usage totals', async () => {
  const fetch = stubFetch().mockResolvedValueOnce(
    answer({
      ...usage,
      prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 2 },
      completion_tokens_details: { reasoning_tokens: 1 },
    }),
  );

  expect(await createPiFixedComplete(env)(messages, options)).toEqual({
    text: '{"ok":true}',
    model: 'fixture-resolved',
    usage: { inputTokens: 11, outputTokens: 3 },
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0] ?? [];
  expect(url).toBe('https://model.invalid/v1/chat/completions');
  expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
  expect(new Headers(init?.headers).get('authorization')).toBe(
    'Bearer fixture-secret-key',
  );
  expect(JSON.parse(String(init?.body))).toEqual({
    model: env.AI_MODEL,
    messages: [
      { role: 'system', content: JSON_OBJECT_INSTRUCTION },
      ...messages,
    ],
    max_tokens: options.maxTokens,
    response_format: { type: 'json_object' },
    stream: true,
    stream_options: { include_usage: true },
  });
});

test('no-key endpoints receive neither a placeholder nor ambient SDK credentials', async () => {
  vi.stubEnv('OPENAI_API_KEY', 'ambient-api-key');
  vi.stubEnv('OPENAI_ADMIN_KEY', 'ambient-admin-key');
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', 'api-key: ambient-header-key');
  const fetch = stubFetch().mockResolvedValueOnce(answer());
  await createPiFixedComplete({ ...env, AI_API_KEY: undefined })(
    messages,
    options,
  );
  const [url, init] = fetch.mock.calls[0] ?? [];
  expect([...new Headers(init?.headers).keys()].sort()).toEqual([
    'accept',
    'content-type',
  ]);
  expect(`${url} ${String(init?.body)}`).not.toMatch(/ambient-|pi-sdk-no-auth/);
});

test('retries once only for explicit format rejection, preserving the same fixed task', async () => {
  const fetch = stubFetch()
    .mockResolvedValueOnce(
      Response.json(
        {
          error: {
            message:
              "Unrecognized request argument supplied: 'response_format'",
          },
        },
        { status: 422 },
      ),
    )
    .mockResolvedValueOnce(answer());
  await expect(
    createPiFixedComplete(env)(messages, options),
  ).resolves.toMatchObject({
    text: '{"ok":true}',
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  const [first, second] = fetch.mock.calls.map(([, init]) =>
    JSON.parse(String(init?.body)),
  );
  expect(first).toEqual({
    ...second,
    response_format: { type: 'json_object' },
  });
  expect(second).not.toHaveProperty('response_format');
  expect(second.messages[0]).toEqual({
    role: 'system',
    content: JSON_OBJECT_INSTRUCTION,
  });

  fetch
    .mockClear()
    .mockResolvedValueOnce(formatError())
    .mockResolvedValueOnce(formatError());
  await expect(
    createPiFixedComplete(env)(messages, options),
  ).rejects.toMatchObject({ kind: 'http' });
  expect(fetch).toHaveBeenCalledTimes(2);
});

test.each([
  [
    'unrelated unsupported error',
    () =>
      Response.json(
        {
          error: {
            param: 'response_format',
            message: 'Unknown model; response_format was supplied',
          },
        },
        { status: 400 },
      ),
  ],
  [
    'invalid format, not unsupported',
    () =>
      Response.json(
        { error: { message: 'Invalid response_format value' } },
        { status: 422 },
      ),
  ],
  [
    'upstream 503 even if it suggests retrying',
    () =>
      new Response('fixture', {
        status: 503,
        headers: { 'Retry-After': '0', 'x-should-retry': 'true' },
      }),
  ],
  [
    'redirect response',
    () => Response.redirect('https://other.invalid/receive', 307),
  ],
] as const)('does not retry or follow %s', async (_name, respond) => {
  const fetch = stubFetch().mockResolvedValueOnce(respond());
  await expect(
    createPiFixedComplete(env)(messages, options),
  ).rejects.toMatchObject({ kind: 'http' });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]?.[1]?.redirect).toBe('error');
});

test.each([
  null,
  {},
  { prompt_tokens: 0 },
  { ...usage, completion_tokens: -1 },
  { ...usage, prompt_tokens: '11' },
])(
  'fails closed instead of returning default or malformed usage: %j',
  async (reportedUsage) => {
    const fetch = stubFetch().mockResolvedValueOnce(answer(reportedUsage));
    await expect(
      createPiFixedComplete(env)(messages, options),
    ).rejects.toMatchObject({ kind: 'network' });
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

test.each(['length', 'tool_calls', 'content_filter', 'stop'])(
  'rejects unusable fixed-task results (finish_reason=%s)',
  async (finish) => {
    // Even a plausible text result must not mask an unsolicited tool block.
    const delta =
      finish === 'stop'
        ? {
            content: '{}',
            tool_calls: [
              {
                index: 0,
                id: 'fixture-tool',
                type: 'function',
                function: { name: 'fixture', arguments: '{}' },
              },
            ],
          }
        : { content: '{}' };
    const fetch = stubFetch().mockResolvedValueOnce(
      sse(
        choice(delta, finish) +
          chunk({ choices: [], usage }) +
          'data: [DONE]\n\n',
      ),
    );
    await expect(
      createPiFixedComplete(env)(messages, options),
    ).rejects.toMatchObject({ kind: 'network' });
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

test('rejects output exceeding the requested token cap', async () => {
  const fetch = stubFetch().mockResolvedValueOnce(answer());
  await expect(
    createPiFixedComplete(env)(messages, { ...options, maxTokens: 2 }),
  ).rejects.toMatchObject({ kind: 'network' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('fallback and an active SSE response are bounded by the original deadline', async () => {
  vi.useFakeTimers();
  const cancel = vi.fn();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(choice({ content: '{' })));
    },
    cancel,
  });
  const fetch = stubFetch()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => setTimeout(() => resolve(formatError()), 750)),
    )
    .mockResolvedValueOnce(sse(body));
  const pending = createPiFixedComplete(env)(messages, options);
  const rejected = expect(pending).rejects.toMatchObject({ kind: 'timeout' });
  await vi.advanceTimersByTimeAsync(750);
  expect(fetch).toHaveBeenCalledTimes(2);
  const signal = fetch.mock.calls[1]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(250);
  await rejected;
  expect(signal?.aborted).toBe(true);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

test('errors expose only LlmError kind, not secrets, provider text or causes', async () => {
  const privateDetail = `${env.AI_API_KEY} ${env.AI_BASE_URL} ${messages[1]?.content} fixture-provider-detail`;
  const fetch = stubFetch()
    .mockRejectedValueOnce(new Error(privateDetail))
    .mockResolvedValueOnce(
      Response.json({ error: { message: privateDetail } }, { status: 400 }),
    )
    .mockResolvedValueOnce(sse(chunk({ error: { message: privateDetail } })));
  for (const kind of ['network', 'http', 'network']) {
    const error: unknown = await createPiFixedComplete(env)(
      messages,
      options,
    ).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'LlmError', kind });
    expect(error).not.toHaveProperty('cause');
    for (const detail of privateDetail.split(' '))
      expect(inspect(error)).not.toContain(detail);
  }
  expect(fetch).toHaveBeenCalledTimes(3);
});

test('bad configuration and unsafe SDK logging fail closed before any request', async () => {
  const fetch = stubFetch();
  for (const badEnv of [
    {},
    { ...env, AI_BASE_URL: 'https://user:secret@model.invalid/v1' },
    { ...env, AI_MODEL: '' },
  ]) {
    await expect(
      createPiFixedComplete(badEnv)(messages, options),
    ).rejects.toMatchObject({ kind: 'network' });
  }
  vi.stubEnv('OPENAI_LOG', 'debug');
  await expect(
    createPiFixedComplete(env)(messages, options),
  ).rejects.toMatchObject({ kind: 'network' });
  expect(fetch).not.toHaveBeenCalled();
});
