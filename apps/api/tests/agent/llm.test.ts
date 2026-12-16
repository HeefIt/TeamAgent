import { Writable } from 'node:stream';
import { inspect } from 'node:util';
import Fastify from 'fastify';
import { afterEach, expect, test, vi } from 'vitest';
import { guardLlm, withTransaction } from '../../src/core/agent/txContext.js';
import {
  type ChatMessage,
  createLlm,
  LlmError,
  type LlmMessage,
} from '../../src/core/llm.js';
import { FakeLlm } from '../helpers/fakeLlm.js';

const env = {
  AI_BASE_URL: 'https://model.invalid/v1/',
  AI_MODEL: 'fixture-model',
  AI_API_KEY: 'fixture-secret-key',
};
const messages: LlmMessage[] = [
  { role: 'system', content: '返回 JSON' },
  { role: 'user', content: '虚构私密消息正文' },
];
const options = { maxTokens: 123, timeoutMs: 1000 };
function response() {
  return Response.json({
    choices: [{ message: { content: '{"ok":true}' } }],
    model: 'fixture-model',
    usage: { prompt_tokens: 7, completion_tokens: 3 },
  });
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test('createLlm posts chat/completions with the key in the header only', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response());
  vi.stubGlobal('fetch', fetch);
  expect(await createLlm(env).complete(messages, options)).toEqual({
    text: '{"ok":true}',
    model: 'fixture-model',
    usage: { inputTokens: 7, outputTokens: 3 },
  });
  const [url, request] = fetch.mock.calls[0] ?? [];
  expect(url).toBe('https://model.invalid/v1/chat/completions');
  expect(request).toMatchObject({
    method: 'POST',
    redirect: 'error',
    headers: {
      Authorization: 'Bearer fixture-secret-key',
      'Content-Type': 'application/json',
    },
  });
  const body = JSON.parse(String(request?.body));
  expect(body).toMatchObject({
    model: 'fixture-model',
    max_tokens: 123,
    response_format: { type: 'json_object' },
  });
  expect(body.messages).toEqual(expect.arrayContaining(messages));
  expect(String(request?.body)).not.toContain(env.AI_API_KEY);
  expect(String(url)).not.toContain(env.AI_API_KEY);
  expect(request?.signal).toBeInstanceOf(AbortSignal);
});

test('createLlm times out with LlmError timeout', async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>().mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new Error('private transport detail')),
            { once: true },
          );
        }),
    ),
  );
  const pending = createLlm(env).complete(messages, options);
  const assertion = expect(pending).rejects.toMatchObject({
    name: 'LlmError',
    kind: 'timeout',
  });
  await vi.advanceTimersByTimeAsync(1000);
  await assertion;
  expect(vi.getTimerCount()).toBe(0);
});

test('missing base URL fails lazily without fetching', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('fetch', fetch);
  const client = createLlm({});
  await expect(client.complete(messages, options)).rejects.toMatchObject({
    kind: 'network',
  });
  expect(fetch).not.toHaveBeenCalled();
});

test.each(['http', 'network', 'malformed'] as const)(
  'logger output never contains the key or the message content (%s)',
  async (kind) => {
    const sensitive = `${env.AI_API_KEY} ${messages[1]?.content}`;
    const fetch = vi.fn<typeof globalThis.fetch>();
    if (kind === 'http')
      fetch.mockResolvedValue(new Response(sensitive, { status: 500 }));
    if (kind === 'network') fetch.mockRejectedValue(new Error(sensitive));
    if (kind === 'malformed') fetch.mockResolvedValue(new Response(sensitive));
    vi.stubGlobal('fetch', fetch);
    const consoleSpies = (
      ['log', 'error', 'warn', 'info', 'debug'] as const
    ).map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
    let logged = '';
    const server = Fastify({
      logger: {
        stream: new Writable({
          write(chunk, _encoding, done) {
            logged += chunk.toString();
            done();
          },
        }),
      },
    });
    try {
      const error = await createLlm(env)
        .complete(messages, options)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(LlmError);
      expect(error).toMatchObject({
        kind: kind === 'http' ? 'http' : 'network',
      });
      server.log.error({ err: error }, '模型调用失败');
      const output = `${inspect(error)} ${JSON.stringify(error)} ${logged} ${inspect(consoleSpies.flatMap((s) => s.mock.calls))}`;
      expect(output).toContain('模型调用失败');
      expect(output).not.toContain(env.AI_API_KEY);
      expect(output).not.toContain(messages[1]?.content);
      expect(error).not.toHaveProperty('cause');
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      await server.close();
    }
  },
);

test('unsupported response_format falls back once with a JSON instruction', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      Response.json(
        {
          error: { param: 'response_format', message: 'unsupported parameter' },
        },
        { status: 400 },
      ),
    )
    .mockResolvedValueOnce(response());
  vi.stubGlobal('fetch', fetch);
  expect((await createLlm(env).complete(messages, options)).text).toBe(
    '{"ok":true}',
  );
  expect(fetch).toHaveBeenCalledTimes(2);
  const fallback = JSON.parse(String(fetch.mock.calls[1]?.[1]?.body));
  expect(fallback).not.toHaveProperty('response_format');
  expect(fallback.messages).toEqual(expect.arrayContaining(messages));
  expect(
    fallback.messages.some(
      (m: LlmMessage) => m.role === 'system' && /JSON/.test(m.content),
    ),
  ).toBe(true);
});

test('bad response envelopes fail without returning partial output', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ choices: [], model: 'fixture-model' }),
      ),
  );
  await expect(
    createLlm(env).complete(messages, options),
  ).rejects.toMatchObject({ kind: 'network' });
});

test('FakeLlm records independent call snapshots and propagates scripted errors', async () => {
  const fake = new FakeLlm((input) =>
    JSON.stringify({ text: input[0]?.content }),
  );
  const input: LlmMessage[] = [{ role: 'user', content: '虚构输入' }];
  expect((await fake.complete(input, options)).text).toBe(
    '{"text":"虚构输入"}',
  );
  const first = input[0];
  if (!first) throw new Error('缺少测试消息');
  first.content = '修改后的输入';
  expect(fake.calls).toEqual([[{ role: 'user', content: '虚构输入' }]]);
  const error = new LlmError('http');
  const failed = new FakeLlm(() => error);
  await expect(failed.complete(messages, options)).rejects.toBe(error);
  expect(failed.calls).toEqual([messages]);
});

const tools = [
  {
    name: 'lookup',
    description: '查找虚构记录',
    parameters: { type: 'object' },
  },
];
const chatOptions = { ...options, tools };
const toolCall = {
  id: 'call-1',
  name: 'lookup',
  arguments: '{"q":"虚构参数"}',
};
const providerCall = {
  id: 'call-1',
  type: 'function',
  function: { name: 'lookup', arguments: '{"q":"虚构参数"}' },
};
const history: ChatMessage[] = [
  ...messages,
  { role: 'assistant', content: null, toolCalls: [toolCall] },
  { role: 'tool', toolCallId: 'call-1', content: '虚构工具结果' },
];

function toolResponse(args = providerCall.function.arguments) {
  return Response.json({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          content: null,
          tool_calls: [
            { ...providerCall, function: { name: 'lookup', arguments: args } },
          ],
        },
      },
    ],
    model: 'fixture-returned-model',
    usage: { prompt_tokens: 9, completion_tokens: 4 },
  });
}

test('chat sends tools, tool_choice and json format, and maps tool calls back', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(toolResponse());
  vi.stubGlobal('fetch', fetch);
  expect(await createLlm(env).chat(messages, chatOptions)).toEqual({
    content: null,
    toolCalls: [toolCall],
    model: 'fixture-returned-model',
    usage: { inputTokens: 9, outputTokens: 4 },
  });
  const [url, request] = fetch.mock.calls[0] ?? [];
  expect(url).toBe('https://model.invalid/v1/chat/completions');
  expect(request).toMatchObject({
    method: 'POST',
    redirect: 'error',
    headers: { Authorization: 'Bearer fixture-secret-key' },
  });
  expect(JSON.parse(String(request?.body))).toEqual({
    messages,
    model: env.AI_MODEL,
    max_tokens: options.maxTokens,
    tools: [{ type: 'function', function: tools[0] }],
    tool_choice: 'auto',
    response_format: { type: 'json_object' },
  });
});

test('chat converts assistant tool calls and tool results into the provider format', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response());
  vi.stubGlobal('fetch', fetch);
  const result = await createLlm(env).chat(history, { ...options, tools: [] });
  expect(result).toMatchObject({ content: '{"ok":true}', toolCalls: [] });
  const body = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
  expect(body.messages).toEqual([
    ...messages,
    { role: 'assistant', content: null, tool_calls: [providerCall] },
    { role: 'tool', tool_call_id: 'call-1', content: '虚构工具结果' },
  ]);
  expect(body).not.toHaveProperty('tools');
  expect(body).not.toHaveProperty('tool_choice');
});

test('chat retries without response_format when the provider rejects it', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      Response.json(
        {
          error: { message: 'response_format not supported' },
        },
        { status: 422 },
      ),
    )
    .mockResolvedValueOnce(toolResponse());
  vi.stubGlobal('fetch', fetch);
  expect((await createLlm(env).chat(messages, chatOptions)).toolCalls).toEqual([
    toolCall,
  ]);
  expect(fetch).toHaveBeenCalledTimes(2);
  const first = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
  const retry = JSON.parse(String(fetch.mock.calls[1]?.[1]?.body));
  expect(first).toEqual({ ...retry, response_format: { type: 'json_object' } });
  expect(retry).not.toHaveProperty('response_format');
  expect(retry.messages).toEqual(messages);
});

test('chat errors never carry provider bodies, arguments or message text', async () => {
  vi.useFakeTimers();
  const secrets = [
    '虚构供应商报错',
    '虚构参数',
    '虚构私密消息正文',
    '虚构工具结果',
    env.AI_API_KEY,
  ];
  const detail = secrets.join(' ');
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(detail, { status: 400 }))
    .mockRejectedValueOnce(new Error(detail))
    .mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new Error(detail)),
            { once: true },
          );
        }),
    );
  vi.stubGlobal('fetch', fetch);
  let logged = '';
  const server = Fastify({
    logger: {
      stream: new Writable({
        write(chunk, _encoding, done) {
          logged += chunk.toString();
          done();
        },
      }),
    },
  });
  const spies = (['log', 'warn', 'error', 'debug', 'info'] as const).map(
    (method) => vi.spyOn(console, method).mockImplementation(() => {}),
  );
  try {
    for (const kind of ['http', 'network', 'timeout']) {
      const pending = createLlm(env)
        .chat(history, chatOptions)
        .catch((e: unknown) => e);
      if (kind === 'timeout')
        await vi.advanceTimersByTimeAsync(options.timeoutMs);
      const error = await pending;
      expect(error).toBeInstanceOf(LlmError);
      expect(error).toMatchObject({ kind });
      expect(error).not.toHaveProperty('cause');
      server.log.error({ err: error }, '模型调用失败');
      const output = `${inspect(error)} ${JSON.stringify(error)} ${logged} ${inspect(spies.flatMap((s) => s.mock.calls))}`;
      for (const secret of secrets) expect(output).not.toContain(secret);
    }
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await server.close();
  }
});

test('chat keeps malformed tool arguments as raw text', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(toolResponse('{oops')));
  expect((await createLlm(env).chat(messages, chatOptions)).toolCalls).toEqual([
    { ...toolCall, arguments: '{oops' },
  ]);
});

test('chat returns the answer with no tool calls when tool_calls is null', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      Response.json({
        choices: [{ message: { content: '虚构回答', tool_calls: null } }],
        model: 'fixture-returned-model',
        usage: { prompt_tokens: 11, completion_tokens: 4 },
      }),
    ),
  );
  expect(await createLlm(env).chat(messages, chatOptions)).toEqual({
    content: '虚构回答',
    toolCalls: [],
    model: 'fixture-returned-model',
    usage: { inputTokens: 11, outputTokens: 4 },
  });
});

test('chat rejects a response without usage', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      Response.json({
        choices: [{ message: { content: '虚构回答' } }],
        model: 'fixture-model',
      }),
    ),
  );
  await expect(
    createLlm(env).chat(messages, chatOptions),
  ).rejects.toMatchObject({ kind: 'network' });
});

test('guardLlm rejects chat inside a transaction', async () => {
  const fake = new FakeLlm(
    () => '',
    () => ({}),
  );
  await expect(
    withTransaction(() => guardLlm(fake).chat(messages, chatOptions)),
  ).rejects.toThrow('事务内禁止调用模型');
  expect(fake.chatCalls).toEqual([]);
});

test('FakeLlm chat records snapshots and fills only missing result fields', async () => {
  const error = new Error('虚构脚本错误');
  const result = {
    content: '',
    toolCalls: [toolCall],
    model: 'fixture-model',
    usage: { inputTokens: 5, outputTokens: 3 },
  };
  const fake = new FakeLlm(
    () => '',
    (input, specs) => {
      if (!specs.length) return error;
      return input.pop() ? result : {};
    },
  );
  expect(await fake.chat(history, chatOptions)).toEqual(result);
  expect(fake.chatCalls).toEqual([{ messages: history, tools }]);
  expect(fake.chatCalls[0]?.messages).not.toBe(history);
  expect(fake.chatCalls[0]?.tools).not.toBe(tools);
  expect(await fake.chat([], chatOptions)).toEqual({
    content: null,
    toolCalls: [],
    model: 'fake',
    usage: { inputTokens: 0, outputTokens: 0 },
  });
  await expect(fake.chat(messages, { ...options, tools: [] })).rejects.toBe(
    error,
  );
  await expect(
    new FakeLlm(() => '').chat(messages, chatOptions),
  ).rejects.toThrow('未配置 chat 脚本');
});
