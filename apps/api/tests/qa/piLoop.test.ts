import { expect, test, vi } from 'vitest';
import type {
  ChatMessage,
  ChatResult,
  ToolCall,
  ToolSpec,
} from '../../src/core/llm.js';
import { runPiQaLoop } from '../../src/modules/qa/piLoop.js';
import { FakeLlm } from '../helpers/fakeLlm.js';

const tools: ToolSpec[] = [
  {
    name: 'lookup',
    description: '查询虚构数据',
    parameters: {
      type: 'object',
      properties: { limit: { type: 'integer' } },
      required: ['limit'],
    },
  },
];

function call(args: string, name = 'lookup'): ToolCall {
  return { id: 'repeated-id', name, arguments: args };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('PI 串行驱动多轮；原始调用逐个交给 host，后续模型只看 host 历史', async () => {
  const first = [
    call(' { "limit": 1 } '),
    call('{"limit":1}', 'qa_tool_0'), // 模型不能直接调用 PI 的内部名称。
    call('{"limit":"2"}'), // PI 的参数强制转换可能把字符串变成整数。
    call('{"limit":2'),
  ];
  const second = [call('{"limit":3}')];
  const results = [
    '{"rows":[1]}',
    '{"error":"没有这个工具"}',
    '{"error":"参数无效"}',
    '{"error":"参数无效"}',
    '{"rows":[3]}',
  ];
  const replies: Partial<ChatResult>[] = [
    { toolCalls: first, content: '第一轮' },
    { toolCalls: second },
    { content: '{"answer":"虚构结果"}' },
  ];
  const llm = new FakeLlm(
    () => '',
    () => replies.shift() ?? new Error('模型调用重复'),
  );
  const started = deferred<void>();
  const release = deferred<void>();
  const signal = new AbortController().signal;
  const question = { role: 'user', content: '虚构问题' } as const;
  const messages: ChatMessage[] = [question];
  const tool = vi.fn(async (request: ToolCall) => {
    const i = tool.mock.calls.length - 1;
    if (!i) {
      started.resolve();
      await release.promise;
    }
    const content = results[i] ?? '调用重复';
    messages.push({ role: 'tool', toolCallId: request.id, content });
    return content;
  });
  const run = runPiQaLoop({
    signal,
    tools,
    tool,
    async turn() {
      const result = await llm.chat(messages, {
        tools,
        maxTokens: 100,
        timeoutMs: 1000,
      });
      if (!result.toolCalls.length) return result;
      messages.push({
        role: 'assistant',
        content: result.content,
        toolCalls: result.toolCalls,
      });
      return result;
    },
  });
  const finished = expect(run).resolves.toBeUndefined();
  await started.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(tool).toHaveBeenCalledTimes(1);
  expect(llm.chatCalls).toEqual([{ tools, messages: [question] }]);
  release.resolve();
  await finished;
  expect(tool.mock.calls).toEqual(
    [...first, ...second].map((request) => [request]),
  );
  expect(llm.chatCalls).toEqual([
    { tools, messages: [question] },
    { tools, messages: messages.slice(0, 6) },
    { tools, messages },
  ]);
  expect(
    messages
      .filter(({ role }) => role === 'tool')
      .map(({ content }) => content),
  ).toEqual(results);
});

test('工具抛错原样交还 lane，短路同批后续工具和下一次模型调用', async () => {
  const failure = new Error('私有工具异常');
  const tool = vi.fn(async () => {
    throw failure;
  });
  const turn = vi.fn(
    async (): Promise<ChatResult> => ({
      content: null,
      toolCalls: [call('{"limit":1}'), call('{"limit":2}')],
      model: 'fixture',
      usage: { inputTokens: 0, outputTokens: 0 },
    }),
  );
  await expect(
    runPiQaLoop({ signal: new AbortController().signal, tools, turn, tool }),
  ).rejects.toBe(failure);
  expect(turn).toHaveBeenCalledTimes(1);
  expect(tool).toHaveBeenCalledTimes(1);
});

test.each(['turn', 'tool'] as const)(
  '取消挂起的 %s，不再启动任何 host 调用',
  async (phase) => {
    const controller = new AbortController();
    const started = deferred<void>();
    const waiting = deferred<never>();
    const pause = () => {
      started.resolve();
      return waiting.promise;
    };
    const tool = vi.fn(pause);
    const turn = vi.fn(
      async (): Promise<ChatResult> =>
        phase === 'turn'
          ? pause()
          : {
              content: null,
              toolCalls: [call('{"limit":1}'), call('{"limit":2}')],
              model: 'fixture',
              usage: { inputTokens: 0, outputTokens: 0 },
            },
    );
    const run = runPiQaLoop({ signal: controller.signal, tools, turn, tool });
    const reason = new DOMException('测试期限', 'TimeoutError');
    const finished = expect(run).rejects.toBe(reason);
    await started.promise;
    controller.abort(reason);
    await finished;
    waiting.reject(new Error('迟到的宿主错误'));
    expect(turn).toHaveBeenCalledTimes(1);
    expect(tool).toHaveBeenCalledTimes(phase === 'tool' ? 1 : 0);
  },
);

test('启动前已取消时不调用 host', async () => {
  const reason = { cancelled: true };
  const turn = vi.fn<() => Promise<ChatResult>>();
  const tool = vi.fn<(request: ToolCall) => Promise<string>>();
  await expect(
    runPiQaLoop({ signal: AbortSignal.abort(reason), tools, turn, tool }),
  ).rejects.toBe(reason);
  expect(turn).not.toHaveBeenCalled();
  expect(tool).not.toHaveBeenCalled();
});
