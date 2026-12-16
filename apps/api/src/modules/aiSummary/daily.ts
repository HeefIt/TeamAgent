import { z } from 'zod';
import { registerAgentJobKind } from '../../core/agent/queue.js';
import { type Audience, audienceSchema, dailyContentSchema } from './schema.js';
import {
  loadPeriodSnapshot,
  type PeriodInput,
  summaryTaskDef,
} from './shared.js';

export type DailyInput = PeriodInput;
export const loadDailySnapshot = loadPeriodSnapshot;

export function dailySummaryDef(audience: Audience, date: string) {
  return summaryTaskDef(audience, date, {
    kind: 'daily',
    periodEnd: date,
    schema: dailyContentSchema,
    load: loadDailySnapshot,
  });
}

registerAgentJobKind('ai_daily_summary', (params) =>
  dailySummaryDef(
    audienceSchema.parse(params.audience),
    z.iso.date().parse(params.date),
  ),
);
