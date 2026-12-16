import { inspect } from 'node:util';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ChatMessage, ToolSpec } from '../../src/core/llm.js';
import { createPiQaChat } from '../../src/core/piQaChat.js';

// 只替换网络边界；真正的 PI 1.9.0 provider 构建请求并解析 SSE。
const env = {
  AI_BASE_URL: 'https://fixture.invalid/v1/',
  AI_API_KEY: 'fixture-configured-key',
  AI_MODEL: 'fixture-alias',
};
const messages: ChatMessage[] = [
  { role: 'system', content: '根据虚构资料回答' },
  { role: 'user', content: '上一个问题' },
  { role: 'assistant', content: '上一个答案', toolCalls: [] },
  { role: 'user', content: '虚构的追问' },
];
const tools: ToolSpec[] = [
  {
    name: 'fixtureLookup',
    description: '虚构查询',
    parameters: { type: 'object', properties: { alias: { type: 'string' } } },
  },
  {
    name: 'fixtureList',
    description: '虚构列表',
    parameters: { type: 'object' },
  },
];
const options = { tools, maxTokens: 111, timeoutMs: 1000 };
const usage = {
  prompt_tokens: 90,
  completion_tokens: 6,
  prompt_tokens_details: { cached_tokens: 21, cache_write_tokens: 5 },
  completion_tokens_details: { reasoning_tokens: 2 },
};
const answer =
  '{"kind":"answer","segments":[{"text":"虚构结果","citations":["r1"]}],"unknowns":[]}';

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

function finish(reportedUsage: unknown = usage) {
  return `${chunk({ choices: [], usage: reportedUsage })}data: [DONE]\n\n`;
}

function tool(index: number, id: string, name: string, args: unknown) {
  return { index, id, type: 'function', function: { name, arguments: args } };
}

function calls(...toolCalls: object[]) {
  return choice({ tool_calls: toolCalls });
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

test('replays follow-up, serial and interleaved tool history; final round has no tools', async () => {
  const fetch = stubFetch()
    .mockResolvedValueOnce(
      sse(
        choice({ content: '查找资料', reasoning_content: '不要重放这段推理' }) +
          calls(tool(0, 'call-a', 'fixtureLookup', '{"alias":')) +
          calls({ index: 0, function: { arguments: '"r1"}' } }) +
          choice({}, 'tool_calls') +
          finish(),
      ),
    )
    .mockResolvedValueOnce(
      sse(
        calls(
          tool(0, 'call-b', 'fixtureLookup', '{ '),
          tool(1, 'call-c', 'fixtureList', '{'),
        ) +
          calls({ index: 1, function: { arguments: '}' } }) +
          calls({ index: 0, function: { arguments: '"alias": "r2" }' } }) +
          choice({}, 'tool_calls') +
          finish(),
      ),
    )
    .mockResolvedValueOnce(
      sse(
        choice({ content: answer.slice(0, 20) }) +
          choice({ content: answer.slice(20), reasoning_content: '无关推理' }) +
          // Some gateways report usage in the first choice rather than a standalone chunk.
          chunk({
            choices: [{ index: 0, delta: {}, finish_reason: 'stop', usage }],
          }) +
          'data: [DONE]\n\n',
      ),
    );
  const chat = createPiQaChat(env);
  const first = await chat(messages, options);
  expect(first).toEqual({
    content: '查找资料',
    toolCalls: [
      { id: 'call-a', name: 'fixtureLookup', arguments: '{"alias":"r1"}' },
    ],
    model: 'fixture-resolved',
    usage: { inputTokens: 90, outputTokens: 6 },
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  const history: ChatMessage[] = [
    ...messages,
    { role: 'assistant', content: first.content, toolCalls: first.toolCalls },
    { role: 'tool', toolCallId: 'call-a', content: '虚构资料 A' },
  ];
  const second = await chat(history, options);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(second).toMatchObject({
    content: null,
    toolCalls: [
      { id: 'call-b', name: 'fixtureLookup', arguments: '{ "alias": "r2" }' },
      { id: 'call-c', name: 'fixtureList', arguments: '{}' },
    ],
  });
  await expect(
    chat(
      [
        ...history,
        {
          role: 'assistant',
          content: second.content,
          toolCalls: second.toolCalls,
        },
        { role: 'tool', toolCallId: 'call-b', content: '虚构资料 B' },
        { role: 'tool', toolCallId: 'call-c', content: '虚构资料 C' },
        { role: 'system', content: '工具轮次已用尽，直接回答' },
      ],
      { ...options, tools: [] },
    ),
  ).resolves.toEqual({
    content: answer,
    toolCalls: [],
    model: 'fixture-resolved',
    usage: { inputTokens: 90, outputTokens: 6 },
  });
  expect(fetch).toHaveBeenCalledTimes(3);

  const requests = fetch.mock.calls.map(([url, init]) => {
    expect(url).toBe('https://fixture.invalid/v1/chat/completions');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(new Headers(init?.headers).get('authorization')).toBe(
      `Bearer ${env.AI_API_KEY}`,
    );
    const body = JSON.parse(String(init?.body));
    expect(String(init?.body)).not.toContain('推理');
    expect(body).toMatchObject({
      model: env.AI_MODEL,
      stream: true,
      max_tokens: options.maxTokens,
      stream_options: { include_usage: true },
    });
    expect(body).not.toHaveProperty('response_format');
    return body;
  });
  const [initial, continued, final] = requests;
  for (const request of [initial, continued]) {
    expect(request.tools).toEqual(
      tools.map((fn) => ({ type: 'function', function: fn })),
    );
    expect(request.tool_choice).toBe('auto');
  }
  expect(initial.messages).toEqual([
    { role: 'system', content: expect.stringContaining('JSON 对象') },
    ...messages.map(({ role, content }) => ({ role, content })),
  ]);
  expect(continued.messages).toEqual([
    ...initial.messages,
    {
      role: 'assistant',
      content: '查找资料',
      tool_calls: [
        {
          id: 'call-a',
          type: 'function',
          function: { name: 'fixtureLookup', arguments: '{"alias":"r1"}' },
        },
      ],
    },
    { role: 'tool', tool_call_id: 'call-a', content: '虚构资料 A' },
  ]);
  expect(final.messages).toEqual([
    ...continued.messages,
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'call-b',
          type: 'function',
          function: { name: 'fixtureLookup', arguments: '{"alias":"r2"}' },
        },
        {
          id: 'call-c',
          type: 'function',
          function: { name: 'fixtureList', arguments: '{}' },
        },
      ],
    },
    { role: 'tool', tool_call_id: 'call-b', content: '虚构资料 B' },
    { role: 'tool', tool_call_id: 'call-c', content: '虚构资料 C' },
    { role: 'system', content: '工具轮次已用尽，直接回答' },
  ]);
  expect(final).not.toHaveProperty('tools');
  expect(final).not.toHaveProperty('tool_choice');
});

test.each([
  '{"alias":"r1"',
  '{"alias":"r1",}',
  '{} trailing',
  '',
  '[]',
  'null',
  { alias: 'r1' },
])(
  'rejects malformed tool arguments rather than executing repaired input: %j',
  async (args) => {
    const fetch = stubFetch().mockResolvedValueOnce(
      sse(
        calls(tool(0, 'call-a', 'fixtureLookup', args)) +
          choice({}, 'tool_calls') +
          finish(),
      ),
    );
    await expect(createPiQaChat(env)(messages, options)).rejects.toMatchObject({
      kind: 'network',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

test('rejects malformed tool history before sending it', async () => {
  const fetch = stubFetch();
  await expect(
    createPiQaChat(env)(
      [
        ...messages,
        {
          role: 'assistant',
          content: null,
          toolCalls: [{ id: 'call-a', name: 'fixtureLookup', arguments: '{' }],
        },
        { role: 'tool', toolCallId: 'call-a', content: '虚构参数错误' },
      ],
      options,
    ),
  ).rejects.toMatchObject({ kind: 'network' });
  expect(fetch).not.toHaveBeenCalled();
});

test.each(['length', 'content_filter', 'tool_calls', null])(
  'rejects incomplete or inconsistent stops (%s)',
  async (stop) => {
    const fetch = stubFetch().mockResolvedValueOnce(
      sse(choice({ content: answer }, stop) + finish()),
    );
    await expect(createPiQaChat(env)(messages, options)).rejects.toMatchObject({
      kind: 'network',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

test.each([null, {}, { ...usage, completion_tokens: 112 }])(
  'rejects missing, malformed or over-budget usage: %j',
  async (reportedUsage) => {
    stubFetch().mockResolvedValueOnce(
      sse(choice({ content: answer }, 'stop') + finish(reportedUsage)),
    );
    await expect(createPiQaChat(env)(messages, options)).rejects.toMatchObject({
      kind: 'network',
    });
  },
);

test('rejects unexpected calls even when the model responds with a tool stop', async () => {
  const fetch = stubFetch().mockResolvedValueOnce(
    sse(
      calls(tool(0, 'call-a', 'fixtureLookup', '{}')) +
        choice({}, 'tool_calls') +
        finish(),
    ),
  );
  await expect(
    createPiQaChat(env)(messages, { ...options, tools: [] }),
  ).rejects.toMatchObject({ kind: 'network' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

test.each([
  () =>
    Response.json(
      { error: { param: 'response_format', message: 'unsupported parameter' } },
      { status: 422 },
    ),
  () =>
    new Response('fixture provider private detail', {
      status: 503,
      headers: { 'x-should-retry': 'true', 'Retry-After': '0' },
    }),
  () => Response.redirect('https://other.invalid/receive', 307),
])('does not retry or follow upstream HTTP failures', async (failure) => {
  const fetch = stubFetch().mockResolvedValueOnce(failure());
  await expect(createPiQaChat(env)(messages, options)).rejects.toMatchObject({
    kind: 'http',
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]?.[1]?.redirect).toBe('error');
});

test('does not send placeholder or ambient credentials to a no-key gateway', async () => {
  vi.stubEnv('OPENAI_API_KEY', 'fixture-ambient-key');
  vi.stubEnv('OPENAI_ADMIN_KEY', 'fixture-ambient-admin');
  vi.stubEnv('OPENAI_ORG_ID', 'fixture-ambient-org');
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', 'api-key: fixture-ambient-header');
  const fetch = stubFetch().mockResolvedValueOnce(
    sse(choice({ content: answer }, 'stop') + finish()),
  );
  await createPiQaChat({ ...env, AI_API_KEY: undefined })(messages, options);
  const [url, init] = fetch.mock.calls[0] ?? [];
  expect([...new Headers(init?.headers).keys()].sort()).toEqual([
    'accept',
    'content-type',
  ]);
  expect(`${url} ${String(init?.body)}`).not.toMatch(
    /fixture-ambient|pi-sdk-no-auth/,
  );
});

test('never logs or exposes raw gateway errors; refuses unsafe SDK logging before sending', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetch = stubFetch().mockResolvedValueOnce(
    sse('data: fixture-private-detail\n\n'),
  );
  const error: unknown = await createPiQaChat(env)(messages, options).catch(
    (e: unknown) => e,
  );
  expect(error).toMatchObject({ name: 'LlmError', kind: 'network' });
  expect(error).not.toHaveProperty('cause');
  expect(inspect(error)).not.toContain('fixture-private-detail');
  vi.stubEnv('OPENAI_LOG', undefined);
  await expect(createPiQaChat(env)(messages, options)).rejects.toMatchObject({
    kind: 'network',
  });
  vi.stubEnv('OPENAI_LOG', 'debug');
  await expect(createPiQaChat(env)(messages, options)).rejects.toMatchObject({
    kind: 'network',
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(log).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
});

test('upstream stop aborts a stalled request and pre-aborted turns do not send', async () => {
  vi.useFakeTimers();
  const fetch = stubFetch().mockImplementationOnce(() => new Promise(() => {}));
  const stop = new AbortController();
  const chat = createPiQaChat(env);
  const pending = chat(messages, { ...options, signal: stop.signal });
  const rejected = expect(pending).rejects.toMatchObject({ kind: 'timeout' });
  await vi.advanceTimersByTimeAsync(10);
  const signal = fetch.mock.calls[0]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);
  stop.abort(new Error('fixture-private-reason'));
  await rejected;
  expect(signal?.aborted).toBe(true);
  await expect(
    chat(messages, { ...options, signal: stop.signal }),
  ).rejects.toMatchObject({ kind: 'timeout' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('the absolute turn deadline covers an active SSE body and cancels the read', async () => {
  vi.useFakeTimers();
  const cancel = vi.fn();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(choice({ content: '{' })));
    },
    cancel,
  });
  const fetch = stubFetch().mockResolvedValueOnce(sse(body));
  const rejected = expect(
    createPiQaChat(env)(messages, options),
  ).rejects.toMatchObject({ kind: 'timeout' });
  await vi.advanceTimersByTimeAsync(options.timeoutMs);
  await rejected;
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
