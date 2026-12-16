import type { ChatResult, ToolCall, ToolSpec } from '../../core/llm.js';

/** 每题独立。驱动只调度；权限投影、实际请求、记账、结果和历史都归宿主。 */
export interface QaLoopHost {
  tools: ToolSpec[];
  signal: AbortSignal;
  /** 返回无工具的响应表示已完成；门禁、中断和故障直接终止驱动。 */
  turn(): Promise<ChatResult>;
  tool(call: ToolCall): Promise<string>;
}

export async function runLegacyQaLoop(host: QaLoopHost): Promise<void> {
  while (true) {
    const response = await host.turn();
    if (!response.toolCalls.length) return;
    for (const call of response.toolCalls) await host.tool(call);
  }
}
