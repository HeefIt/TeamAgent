import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import { z } from 'zod';
import { JSON_OBJECT_INSTRUCTION, type LlmClient, LlmError } from './llm.js';
import { createPiTransport } from './piTransport.js';

const errorEnvelope = z.object({
  error: z.object({ param: z.string().nullish(), message: z.string() }),
});

async function explicitlyRejectsJsonFormat(
  response: Response,
): Promise<boolean> {
  const { data } = errorEnvelope.safeParse(
    await response.json().catch(() => null),
  );
  if (!data) return false;
  const { param, message } = data.error;
  // 不能仅凭正文同时提到 unsupported 和 response_format 就重发私有输入。
  return (
    /\bresponse_format['"`]?\s+(?:of type\s+['"`]?json_object['"`]?\s+)?(?:is\s+)?(?:not supported|unsupported|unknown|unrecognized)\b/i.test(
      message,
    ) ||
    /\b(?:does not support|(?:unsupported|unknown|unrecognized)(?:\s+(?:request\s+)?(?:parameter|argument|field)(?:\s+supplied)?)?)\s*:?\s*['"`]?response_format\b/i.test(
      message,
    ) ||
    (param === 'response_format' &&
      /^(?:(?:unsupported|unknown|unrecognized)(?:\s+(?:parameter|argument|field))?|not supported)[.!]?$/i.test(
        message.trim(),
      ))
  );
}

/** 仅负责固定任务传输；业务权限、预算和事务门禁由调用方执行。 */
export function createPiFixedComplete(
  env: NodeJS.ProcessEnv,
): LlmClient['complete'] {
  const runTurn = createPiTransport(env, 'teamhub-fixed');
  return (messages, options) =>
    runTurn(options, async (_model, send) => {
      const context = normalizeContext({
        systemPrompt: JSON_OBJECT_INSTRUCTION,
        messages: messages.map(({ role, content }) => ({
          role,
          content,
          timestamp: 0,
        })),
      });
      const first = await send(context, {
        onPayload: (payload) => ({
          ...(payload as object),
          response_format: { type: 'json_object' },
        }),
        canRetryHttp: explicitlyRejectsJsonFormat,
      });
      if (!first) await options.beforeRetry?.();
      const response = first ?? (await send(context));
      if (!response) throw new LlmError('http');
      const { result, model, usage } = response;
      if (
        result.stopReason !== 'stop' ||
        result.content.some((block) => block.type === 'toolCall')
      ) {
        throw new LlmError('network');
      }
      const text = result.content
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join('');
      if (!text) throw new LlmError('network');
      return { text, model, usage };
    });
}
