import type {
  ChatMessage,
  ChatResult,
  LlmClient,
  LlmMessage,
  LlmResult,
  ToolSpec,
} from '../../src/core/llm.js';

export class FakeLlm implements LlmClient {
  calls: LlmMessage[][] = [];
  chatCalls: { messages: ChatMessage[]; tools: ToolSpec[] }[] = [];

  constructor(
    private readonly script: (messages: LlmMessage[]) => string | Error,
    private readonly chatScript?: (
      messages: ChatMessage[],
      tools: ToolSpec[],
    ) => Partial<ChatResult> | Error,
  ) {}

  async complete(
    messages: LlmMessage[],
    _o: { maxTokens: number; timeoutMs: number },
  ): Promise<LlmResult> {
    this.calls.push(structuredClone(messages));
    const result = this.script(structuredClone(messages));
    if (result instanceof Error) throw result;
    return {
      text: result,
      model: 'fake',
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  async chat(
    messages: ChatMessage[],
    o: { tools: ToolSpec[]; maxTokens: number; timeoutMs: number },
  ): Promise<ChatResult> {
    this.chatCalls.push(structuredClone({ messages, tools: o.tools }));
    if (!this.chatScript) throw new Error('未配置 chat 脚本');
    const result = this.chatScript(
      structuredClone(messages),
      structuredClone(o.tools),
    );
    if (result instanceof Error) throw result;
    return {
      content: result.content ?? null,
      toolCalls: result.toolCalls ?? [],
      model: result.model ?? 'fake',
      usage: result.usage ?? { inputTokens: 0, outputTokens: 0 },
    };
  }
}

// 用例可按数据库夹具 ID 描述预期对象；只将显式给出的来源替换为脚本化响应的短别名。
export function fixtureAliases(sourceIds: string[]) {
  const aliases = new Map(
    [...new Set(sourceIds)].sort().map((id, i) => [id, `r${i + 1}`]),
  );
  return (id: string) => aliases.get(id) ?? id;
}
export function fixtureResponse(value: unknown, sourceIds: string[]) {
  const alias = fixtureAliases(sourceIds);
  return JSON.stringify(value, (_key, v) =>
    typeof v === 'string' ? alias(v) : v,
  );
}
