import type { AssistantMessage, Model } from '@earendil-works/pi-ai';
import {
  type OpenAICompletionsOptions,
  stream,
} from '@earendil-works/pi-ai/api/openai-completions';
import type { TranscriptContext } from '@earendil-works/pi-ai/utils/transcript';
import { z } from 'zod';
import { LlmError, ModelRequestBlocked } from './llm.js';

const usageSchema = z
  .object({
    prompt_tokens: z.number().int().nonnegative(),
    completion_tokens: z.number().int().nonnegative(),
  })
  .transform(({ prompt_tokens, completion_tokens }) => ({
    inputTokens: prompt_tokens,
    outputTokens: completion_tokens,
  }));
const usageField = z.object({ usage: z.unknown().optional() });
const usageChunk = usageField.extend({
  choices: z.array(usageField).optional().catch(undefined),
});

function httpBase(configured: string | undefined): string | undefined {
  if (!configured) return undefined;
  try {
    const url = new URL(configured);
    if (
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      url.username ||
      url.password ||
      url.href.includes('?') ||
      url.href.includes('#')
    ) {
      return undefined;
    }
    return url.href.replace(/\/+$/, '');
  } catch {
    return undefined;
  }
}

type TurnOptions = {
  maxTokens: number;
  timeoutMs: number;
  signal?: AbortSignal;
};
type AttemptOptions = Pick<
  OpenAICompletionsOptions,
  'onPayload' | 'onProviderStreamEvent' | 'toolChoice'
> & {
  // 仅固定任务可以在确定网关不支持 JSON 模式时再尝试一次。
  canRetryHttp?: (response: Response) => Promise<boolean>;
};
type Attempt = (
  context: TranscriptContext,
  options?: AttemptOptions,
) => Promise<
  | {
      result: AssistantMessage;
      usage: z.output<typeof usageSchema>;
      model: string;
    }
  | undefined
>;

/** 固定端点、凭据、期限和线上用量；每次 send 最多发出一次 HTTP 请求。 */
export function createPiTransport(
  env: NodeJS.ProcessEnv,
  provider: 'teamhub-fixed' | 'teamhub-qa',
) {
  const baseUrl = httpBase(env.AI_BASE_URL);
  const id = env.AI_MODEL?.trim();
  const apiKey = env.AI_API_KEY?.trim();

  return async function runTurn<T>(
    { maxTokens, timeoutMs, signal: upstream }: TurnOptions,
    run: (model: Model<'openai-completions'>, send: Attempt) => Promise<T>,
  ): Promise<T> {
    // PI 1.9.0 无 SDK logger 注入点，QA 要求关闭 SDK 的全部日志（包括坏 SSE 时的 error）。
    const sdkLog = process.env.OPENAI_LOG;
    const unsafeLog =
      provider === 'teamhub-qa'
        ? sdkLog !== 'off'
        : sdkLog && !['off', 'error', 'warn'].includes(sdkLog);
    if (
      !baseUrl ||
      !id ||
      unsafeLog ||
      !Number.isSafeInteger(maxTokens) ||
      maxTokens <= 0 ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > 2_147_483_647
    ) {
      throw new LlmError('network');
    }

    const model: Model<'openai-completions'> = {
      id,
      name: id,
      api: 'openai-completions',
      provider,
      baseUrl,
      reasoning: false,
      input: ['text'],
      // 不猜测网关所选模型的上下文窗；输出上限由调用方提供。
      contextWindow: 0,
      maxTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: {
        maxTokensField: 'max_tokens',
        supportsStore: false,
        supportsMidConvoSystemMessages: true,
        requiresToolsWithToolHistory: false,
      },
    };
    const endpoint = `${baseUrl}/chat/completions`;
    const controller = new AbortController();
    const signal = upstream
      ? AbortSignal.any([controller.signal, upstream])
      : controller.signal;
    const deadline = performance.now() + timeoutMs;
    function checkDeadline() {
      if (signal.aborted || performance.now() >= deadline) {
        controller.abort();
        throw new LlmError('timeout');
      }
    }

    let remainingAttempts = provider === 'teamhub-qa' ? 1 : 2;
    async function send(
      context: TranscriptContext,
      { canRetryHttp, onProviderStreamEvent, ...options }: AttemptOptions = {},
    ) {
      checkDeadline();
      if (remainingAttempts-- <= 0) throw new LlmError('network');
      let sent = false;
      let httpFailure = false;
      let retry = false;
      let usage: z.output<typeof usageSchema> | undefined;
      const result = await stream(model, context, {
        ...options,
        // SDK 构造要求非空 key；实际传输只写显式配置的凭据。
        apiKey: 'pi-sdk-no-auth',
        env: {},
        maxTokens,
        maxRetries: 0,
        timeoutMs,
        signal,
        cacheRetention: 'none',
        identity: { attribution: null },
        onProviderStreamEvent: async (event, model) => {
          checkDeadline();
          const chunk = usageChunk.safeParse(event).data;
          const raw = chunk?.usage ?? chunk?.choices?.[0]?.usage;
          // PI 缺失 usage 时默认 0，且 input 扣除了缓存读写。用线上总数与 legacy 对账。
          if (raw != null) usage = usageSchema.safeParse(raw).data;
          await onProviderStreamEvent?.(event, model);
        },
        fetch: async (url, init) => {
          checkDeadline();
          if (sent || String(url) !== endpoint || init?.method !== 'POST') {
            throw new LlmError('network');
          }
          sent = true;
          const response = await fetch(endpoint, {
            method: 'POST',
            body: init.body,
            signal: init.signal
              ? AbortSignal.any([signal, init.signal])
              : signal,
            redirect: 'error',
            // 不转发 SDK（包括其进程环境）附加的认证或自定义请求头。
            headers: {
              'Content-Type': 'application/json',
              Accept: 'text/event-stream',
              ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
            },
          });
          if (signal.aborted || performance.now() >= deadline) {
            void response.body?.cancel().catch(() => {});
            checkDeadline();
          }
          if (response.ok) return response;
          httpFailure = true;
          if (
            canRetryHttp &&
            (response.status === 400 || response.status === 422)
          ) {
            retry = await canRetryHttp(response);
          } else {
            void response.body?.cancel().catch(() => {});
          }
          // SDK 无需接触供应商错误正文、响应头或响应地址。
          return new Response(null, { status: response.status });
        },
      }).result();

      checkDeadline();
      if (retry) return undefined;
      if (httpFailure) throw new LlmError('http');
      if (!sent || !usage || usage.outputTokens > maxTokens) {
        throw new LlmError('network');
      }
      return { result, usage, model: result.responseModel ?? result.model };
    }

    checkDeadline();
    let onAbort: () => void = () => {};
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new LlmError('timeout'));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const value = await Promise.race([run(model, send), aborted]);
      checkDeadline();
      return value;
    } catch (error) {
      checkDeadline();
      if (error instanceof LlmError || error instanceof ModelRequestBlocked)
        throw error;
      throw new LlmError('network');
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  };
}
