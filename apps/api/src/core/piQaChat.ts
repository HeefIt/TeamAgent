import type {JsonObject, Message, Model} from '@earendil-works/pi-ai';
import {normalizeContext} from '@earendil-works/pi-ai/utils/transcript';
import {z} from 'zod';
import {
    type ChatMessage,
    type LlmClient,
    LlmError,
    type ToolCall,
} from './llm.js';
import {createPiTransport} from './piTransport.js';

function parseArguments(raw: string): JsonObject {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new LlmError('network');
    }
    return value as JsonObject;
}

function toTranscript(
    messages: ChatMessage[],
    {id, provider, api}: Model<'openai-completions'>,
): Message[] {
    const pending = new Map<string, string>();
    const history = messages.map((message): Message => {
        switch (message.role) {
            case 'system':
                return {role: 'system', content: message.content, timestamp: 0};
            case 'tool': {
                const toolName = pending.get(message.toolCallId);
                if (!toolName) throw new LlmError('network');
                pending.delete(message.toolCallId);
                return {
                    role: 'toolResult',
                    toolName,
                    toolCallId: message.toolCallId,
                    content: [{type: 'text', text: message.content}],
                    isError: false,
                    timestamp: 0,
                };
            }
            case 'user':
                if (pending.size) throw new LlmError('network');
                return {role: 'user', content: message.content, timestamp: 0};
            case 'assistant':
                // 不让 PI 为不完整的工具历史填充合成结果。
                if (pending.size) throw new LlmError('network');
                return {
                    role: 'assistant',
                    api,
                    provider,
                    model: id,
                    stopReason: message.toolCalls.length ? 'toolUse' : 'stop',
                    usage: {
                        input: 0,
                        output: 0,
                        cacheRead: 0,
                        cacheWrite: 0,
                        totalTokens: 0,
                        cost: {
                            input: 0,
                            output: 0,
                            cacheRead: 0,
                            cacheWrite: 0,
                            total: 0,
                        },
                    },
                    content: [
                        ...(message.content === null
                            ? []
                            : [{type: 'text' as const, text: message.content}]),
                        ...message.toolCalls.map((call) => {
                            if (!call.id || !call.name || pending.has(call.id)) {
                                throw new LlmError('network');
                            }
                            pending.set(call.id, call.name);
                            return {
                                type: 'toolCall' as const,
                                id: call.id,
                                name: call.name,
                                arguments: parseArguments(call.arguments),
                            };
                        }),
                    ],
                    timestamp: 0,
                };
            default:
                throw new LlmError('network');
        }
    });
    if (pending.size) throw new LlmError('network');
    return history;
}

const toolDelta = z.object({
    index: z.number().int().nonnegative(),
    id: z.string().min(1).optional(),
    type: z.literal('function').optional(),
    custom: z.never().optional(),
    function: z
        .object({
            name: z.string().min(1).optional(),
            arguments: z.string().optional(),
        })
        .optional(),
});
const chatChunk = z.object({
    choices: z
        .array(
            z.object({
                delta: z
                    .object({
                        content: z.string().nullish(),
                        function_call: z.null().optional(),
                        tool_calls: z.array(toolDelta).nullish(),
                    })
                    .nullish(),
            }),
        )
        .max(1)
        .optional(),
});

/** 单轮传输：工具执行、业务答案校验及每轮外发授权由 QA 调用方负责。 */
export function createPiQaChat(env: NodeJS.ProcessEnv): LlmClient['chat'] {
    const runTurn = createPiTransport(env, 'teamhub-qa');
    return (messages, {tools, ...options}) =>
        runTurn(options, async (model, send) => {
            const context = normalizeContext({
                // 不探测 response_format 或重发；允许工具调用，只要求最终回答使用 JSON。
                systemPrompt:
                    '如需查询可调用本轮提供的工具；不调用工具时，只返回有效的 JSON 对象，不要包含 Markdown 或额外说明。',
                messages: toTranscript(messages, model),
                // 只有本轮声明可用；历史调用只是消息，不是声明。
                tools: tools.map(({name, description, parameters}) => ({
                    name,
                    description,
                    parameters,
                })),
            });
            const rawCalls = new Map<number, ToolCall>();
            const response = await send(context, {
                ...(tools.length ? {toolChoice: 'auto' as const} : {}),
                onProviderStreamEvent: (event) => {
                    const chunk = chatChunk.safeParse(event).data;
                    if (!chunk) throw new LlmError('network');
                    for (const {index, id, function: fn} of chunk.choices?.[0]?.delta
                        ?.tool_calls ?? []) {
                        const call = rawCalls.get(index) ?? {
                            id: '',
                            name: '',
                            arguments: '',
                        };
                        if (
                            (id && call.id && id !== call.id) ||
                            (fn?.name && call.name && fn.name !== call.name)
                        ) {
                            throw new LlmError('network');
                        }
                        call.id = id ?? call.id;
                        call.name = fn?.name ?? call.name;
                        call.arguments += fn?.arguments ?? '';
                        rawCalls.set(index, call);
                    }
                },
            });
            if (!response) throw new LlmError('network');
            const {result, usage} = response;
            const blocks = result.content.filter(
                (block) => block.type === 'toolCall',
            );
            if (
                blocks.length !== rawCalls.size ||
                (blocks.length
                    ? !tools.length || result.stopReason !== 'toolUse'
                    : result.stopReason !== 'stop')
            ) {
                throw new LlmError('network');
            }
            const parsedNames = new Map(blocks.map(({id, name}) => [id, name]));
            const toolCalls = [...rawCalls]
                .sort(([a], [b]) => a - b)
                .map(([, call]) => {
                    if (
                        !call.id ||
                        !call.name ||
                        parsedNames.get(call.id) !== call.name
                    ) {
                        throw new LlmError('network');
                    }
                    parsedNames.delete(call.id);
                    // SDK 的宽松解析只用于流式展示，绝不采用其补全后的参数执行工具。
                    parseArguments(call.arguments);
                    return call;
                });
            const content = result.content
                .flatMap((block) => (block.type === 'text' ? [block.text] : []))
                .join('');
            if (!content.trim() && !toolCalls.length) throw new LlmError('network');
            return {
                content: content || null,
                toolCalls,
                model: response.model,
                usage,
            };
        });
}
