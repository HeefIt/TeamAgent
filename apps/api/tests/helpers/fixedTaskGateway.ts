import { expect, vi } from 'vitest';
import type { LlmMessage } from '../../src/core/llm.js';
import type { FakeLlm } from './fakeLlm.js';

// 不打开网络连接；真实 PI 客户端仍需生成请求并解析 SSE、结束原因及用量。
export function fixedTaskGateway(model: FakeLlm) {
  const env = { AI_BASE_URL: 'http://127.0.0.1:1/v1', AI_MODEL: 'fixture' };
  const requests: {
    stream?: boolean;
    tools?: unknown;
    messages: LlmMessage[];
  }[] = [];
  const gateway = { env, requests, status: 200 };
  vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(url, init);
    expect(request.url).toBe(`${env.AI_BASE_URL}/chat/completions`);
    const body = JSON.parse(await request.text());
    requests.push(body);
    if (gateway.status !== 200)
      return new Response(null, { status: gateway.status });
    const { text } = await model.complete(body.messages, {
      maxTokens: 4096,
      timeoutMs: 1000,
    });
    const event = (
      delta: object,
      finish_reason: string | null,
      usage?: object,
    ) =>
      `data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: env.AI_MODEL, choices: [{ index: 0, delta, finish_reason }], usage })}\n\n`;
    return new Response(
      event({ role: 'assistant', content: text }, null) +
        event({}, 'stop', {
          prompt_tokens: 19,
          completion_tokens: 7,
          total_tokens: 26,
        }) +
        'data: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } },
    );
  });
  return gateway;
}
