import { z } from 'zod';
import { guardLlm } from './agent/txContext.js';

export const JSON_OBJECT_INSTRUCTION =
  '只返回有效的 JSON 对象，不要包含 Markdown 或额外说明。';

export type LlmMessage = { role: 'system' | 'user'; content: string };
export type LlmResult = {
  text: string;
  model: string;
  usage: { inputTokens: number; outputTokens: number };
};
export type ToolCall = { id: string; name: string; arguments: string };
export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; toolCalls: ToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string };
export type ToolSpec = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};
export type ChatResult = {
  content: string | null;
  toolCalls: ToolCall[];
  model: string;
  usage: { inputTokens: number; outputTokens: number };
};
type RetryGuard = () => Promise<void>;
export class ModelRequestBlocked extends Error {
  constructor(
    readonly reason:
      | 'ai_disabled'
      | 'external_disabled'
      | 'real_data_locked'
      | 'source_access_changed'
      | 'question_expired',
  ) {
    super(reason);
  }
}

export interface LlmClient {
  complete(
    messages: LlmMessage[],
    o: { maxTokens: number; timeoutMs: number; beforeRetry?: RetryGuard },
  ): Promise<LlmResult>;
  chat(
    messages: ChatMessage[],
    o: {
      tools: ToolSpec[];
      maxTokens: number;
      timeoutMs: number;
      signal?: AbortSignal;
      beforeRetry?: RetryGuard;
    },
  ): Promise<ChatResult>;
}

export class LlmError extends Error {
  constructor(public readonly kind: 'timeout' | 'http' | 'network') {
    // 不保留供应商正文、底层异常 cause、地址或请求参数。
    super(
      {
        timeout: '模型调用超时',
        http: '模型服务请求失败',
        network: '模型服务连接或响应异常',
      }[kind],
    );
    this.name = 'LlmError';
  }
}

const usageSchema = z
  .object({
    prompt_tokens: z.number().int().nonnegative(),
    completion_tokens: z.number().int().nonnegative(),
  })
  .transform(({ prompt_tokens, completion_tokens }) => ({
    inputTokens: prompt_tokens,
    outputTokens: completion_tokens,
  }));

const completionSchema = z.object({
  choices: z
    .array(z.object({ message: z.object({ content: z.string() }) }))
    .min(1),
  model: z.string(),
  usage: usageSchema,
});

const chatMessageSchema = z.object({
  content: z.string().nullable(),
  tool_calls: z
    .array(
      z.object({
        id: z.string(),
        type: z.literal('function'),
        function: z.object({ name: z.string(), arguments: z.string() }),
      }),
    )
    .nullish(),
});
const chatSchema = completionSchema.extend({
  choices: z.array(z.object({ message: chatMessageSchema })).min(1),
});

function toProviderMessage(message: ChatMessage) {
  const { role, content } = message;
  if (role === 'tool')
    return { role, content, tool_call_id: message.toolCallId };
  if (role === 'assistant' && message.toolCalls.length > 0) {
    return {
      role,
      content,
      tool_calls: message.toolCalls.map(({ id, name, arguments: args }) => ({
        id,
        type: 'function',
        function: { name, arguments: args },
      })),
    };
  }
  return { role, content };
}

async function unsupportedJsonFormat(response: Response): Promise<boolean> {
  if (response.status !== 400 && response.status !== 422) return false;
  const parsed = z
    .object({
      error: z.object({
        param: z.string().optional(),
        message: z.string().optional(),
      }),
    })
    .safeParse(await response.json().catch(() => null));
  if (!parsed.success) return false;
  const { param, message = '' } = parsed.data.error;
  return (
    (param === 'response_format' || message.includes('response_format')) &&
    /unsupported|not supported|unknown|unrecognized/i.test(message)
  );
}

export function createLlm(env: NodeJS.ProcessEnv): LlmClient {
  const base = env.AI_BASE_URL?.replace(/\/+$/, '');
  const model = env.AI_MODEL;
  const apiKey = env.AI_API_KEY;
  async function request(
    body: Record<string, unknown>,
    timeoutMs: number,
    deadline?: AbortSignal,
    beforeRetry?: RetryGuard,
  ): Promise<unknown> {
    if (!base) throw new LlmError('network');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const signal = deadline
      ? AbortSignal.any([controller.signal, deadline])
      : controller.signal;
    try {
      const send = (jsonFormat: boolean) =>
        fetch(`${base}/chat/completions`, {
          method: 'POST',
          // 不将消息或凭据随重定向发送到另一个地址。
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
          },
          body: JSON.stringify({
            model,
            ...body,
            ...(jsonFormat ? { response_format: { type: 'json_object' } } : {}),
          }),
          signal,
        });
      let response = await send(true);
      if (!response.ok && (await unsupportedJsonFormat(response))) {
        await beforeRetry?.();
        response = await send(false);
      }
      if (!response.ok) throw new LlmError('http');
      return await response.json();
    } catch (error) {
      if (signal.aborted) throw new LlmError('timeout');
      if (error instanceof LlmError || error instanceof ModelRequestBlocked)
        throw error;
      throw new LlmError('network');
    } finally {
      clearTimeout(timer);
    }
  }

  return guardLlm({
    async complete(messages, o) {
      const raw = await request(
        {
          messages: [
            {
              role: 'system',
              content: JSON_OBJECT_INSTRUCTION,
            },
            ...messages,
          ],
          max_tokens: o.maxTokens,
        },
        o.timeoutMs,
        undefined,
        o.beforeRetry,
      );
      // 这里只校验传输结构；业务 JSON 和引用由 worker 按具体任务的 Zod schema 校验。
      const parsed = completionSchema.safeParse(raw);
      const first = parsed.data?.choices[0];
      if (!parsed.success || !first) throw new LlmError('network');
      return {
        text: first.message.content,
        model: parsed.data.model,
        usage: parsed.data.usage,
      };
    },
    async chat(messages, o) {
      const raw = await request(
        {
          messages: messages.map(toProviderMessage),
          max_tokens: o.maxTokens,
          ...(o.tools.length > 0
            ? {
                tools: o.tools.map((tool) => ({
                  type: 'function',
                  function: tool,
                })),
                tool_choice: 'auto',
              }
            : {}),
        },
        o.timeoutMs,
        o.signal,
        o.beforeRetry,
      );
      const parsed = chatSchema.safeParse(raw);
      const first = parsed.data?.choices[0];
      if (!parsed.success || !first) throw new LlmError('network');
      return {
        content: first.message.content,
        toolCalls: (first.message.tool_calls ?? []).map(
          ({ id, function: fn }) => ({
            id,
            name: fn.name,
            arguments: fn.arguments,
          }),
        ),
        model: parsed.data.model,
        usage: parsed.data.usage,
      };
    },
  });
}
