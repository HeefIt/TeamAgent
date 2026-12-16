import { addAbortListener } from 'node:events';
import {
  type AgentTool,
  runAgentLoop,
  type StreamFn,
} from '@earendil-works/pi-agent-core';
import {
  type AssistantMessage,
  createAssistantMessageEventStream,
  type Model,
} from '@earendil-works/pi-ai';
import type { ToolCall } from '../../core/llm.js';
import type { QaLoopHost } from './loopHost.js';

// PI 只调度，不做传输。这个模型标识没有注册的 provider。
const model: Model<'teamhub-qa-loop'> = {
  id: 'teamhub-qa-loop',
  name: 'TeamHub QA loop',
  api: 'teamhub-qa-loop',
  provider: 'teamhub-qa-loop',
  baseUrl: '',
  reasoning: false,
  input: ['text'],
  contextWindow: 0,
  maxTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

// PI 不会打断已挂起的宿主 Promise；取消后尽快结束调度，宿主仍负责其 I/O 的取消与收尾。
async function awaitHost<T>(signal: AbortSignal, call: () => Promise<T>) {
  signal.throwIfAborted();
  let listener: Disposable | undefined;
  const aborted = new Promise<never>((_, reject) => {
    listener = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    const result = await Promise.race([
      aborted,
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return call();
      }),
    ]);
    signal.throwIfAborted();
    return result;
  } finally {
    listener?.[Symbol.dispose]();
  }
}

export async function runPiQaLoop(h: QaLoopHost): Promise<void> {
  const { signal } = h;
  signal.throwIfAborted();
  const unknownTool = 'qa_unknown';
  const names = new Map(h.tools.map(({ name }, i) => [name, `qa_tool_${i}`]));
  const pending = new Map<string, ToolCall>();
  let nextId = 0;
  // 连非 Error（包括 undefined）也要原样交还 lane，不能进入 PI 文本。
  let terminal: { reason: unknown } | undefined;

  function bridgeTool(name: string): AgentTool {
    return {
      name,
      label: name,
      description: 'TeamHub QA dispatch',
      parameters: { type: 'object', additionalProperties: false },
      async execute(id) {
        try {
          if (!terminal) {
            const call = pending.get(id);
            if (!call || (names.get(call.name) ?? unknownTool) !== name)
              throw new Error('Invalid QA loop dispatch');
            pending.delete(id);
            // unknown 也交给 host 写进度和错误结果，但 host 不得执行它。
            await awaitHost(signal, () => h.tool(call));
          }
        } catch (reason) {
          terminal ??= { reason };
        }
        // 工具结果已由 host 写入唯一的业务历史，无需给 PI 保留副本。
        return {
          content: [],
          details: undefined,
          isError: !!terminal || name === unknownTool,
        };
      },
    };
  }

  const streamFn: StreamFn = async () => {
    const stream = createAssistantMessageEventStream();
    const message: AssistantMessage = {
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: Date.now(),
      content: [],
      usage: {
        ...model.cost,
        totalTokens: 0,
        cost: { ...model.cost, total: 0 },
      },
      stopReason: 'toolUse',
    };
    try {
      if (pending.size) throw new Error('Incomplete QA loop tool batch');
      const { toolCalls } = await awaitHost(signal, () => h.turn());
      if (!toolCalls.length) {
        message.stopReason = 'stop';
        stream.push({ type: 'done', reason: 'stop', message });
        return stream;
      }
      // PI 1.9.0 在工具执行前会转换参数，且会跳过未注册的工具。
      // 只向 PI 发内部名称、唯一 ID 和空参数；原调用（包括重复 ID 或畸形 JSON）不变。
      message.content = toolCalls.map((call) => {
        const id = String(++nextId);
        pending.set(id, call);
        return {
          type: 'toolCall',
          id,
          name: names.get(call.name) ?? unknownTool,
          arguments: {},
        };
      });
      stream.push({ type: 'done', reason: 'toolUse', message });
    } catch (reason) {
      terminal ??= { reason };
      const stopReason = signal.aborted ? 'aborted' : 'error';
      stream.push({
        type: 'error',
        reason: stopReason,
        error: {
          ...message,
          stopReason,
          errorMessage: 'TeamHub QA loop stopped',
        },
      });
    }
    return stream;
  };

  await runAgentLoop(
    [],
    { messages: [], tools: [...names.values(), unknownTool].map(bridgeTool) },
    {
      model,
      toolExecution: 'sequential',
      convertToLlm: () => [],
      // PI 只能在整批结束后停止；terminal 防止同批剩余调用进入 host。
      finishTurn: () =>
        terminal || signal.aborted ? { action: 'end' } : undefined,
    },
    async () => {},
    signal,
    streamFn,
  );
  if (terminal) throw terminal.reason;
  signal.throwIfAborted();
}
