import { guardLlm } from './agent/txContext.js';
import type { LlmClient } from './llm.js';

export const fixedTaskPiFlags = {
  ai_daily_summary: 'AI_DAILY_SUMMARY_PI_ENABLED',
  ai_weekly_summary: 'AI_WEEKLY_SUMMARY_PI_ENABLED',
  ai_next_day: 'AI_NEXT_DAY_PI_ENABLED',
  ai_capability_mining: 'AI_CAPABILITY_MINING_PI_ENABLED',
  ai_asset_mining: 'AI_ASSET_MINING_PI_ENABLED',
  ai_intake_draft: 'AI_INTAKE_DRAFT_PI_ENABLED',
  ai_record_assist: 'AI_RECORD_ASSIST_PI_ENABLED',
  ai_risk_analysis: 'AI_RISK_ANALYSIS_PI_ENABLED',
  ai_risk_scan: 'AI_RISK_SCAN_PI_ENABLED',
} as const;

// 启动时固定开关和端点。队列为每个已领取的作业选一次客户端，不在执行中切换。
export function fixedTaskClients(env: NodeJS.ProcessEnv, legacy: LlmClient) {
  const enabled = new Set(
    Object.entries(fixedTaskPiFlags)
      .filter(([, flag]) => env[flag] === 'true')
      .map(([kind]) => kind),
  );
  const { AI_BASE_URL, AI_MODEL, AI_API_KEY } = env;
  const pi = guardLlm({
    async complete(messages, options) {
      const { createPiFixedComplete } = await import('./piFixedComplete.js');
      return createPiFixedComplete({ AI_BASE_URL, AI_MODEL, AI_API_KEY })(
        messages,
        options,
      );
    },
    async chat() {
      throw new Error('固定任务不支持工具对话');
    },
  });
  return (kind: string) => (enabled.has(kind) ? pi : legacy);
}
