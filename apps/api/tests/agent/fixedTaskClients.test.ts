import { expect, test } from 'vitest';
import { fixedTaskClients } from '../../src/core/fixedTaskClients.js';
import { FakeLlm } from '../helpers/fakeLlm.js';

const legacy = new FakeLlm(() => '{}');
const flags = [
  ['AI_DAILY_SUMMARY_PI_ENABLED', 'ai_daily_summary'],
  ['AI_WEEKLY_SUMMARY_PI_ENABLED', 'ai_weekly_summary'],
  ['AI_NEXT_DAY_PI_ENABLED', 'ai_next_day'],
  ['AI_CAPABILITY_MINING_PI_ENABLED', 'ai_capability_mining'],
  ['AI_ASSET_MINING_PI_ENABLED', 'ai_asset_mining'],
  ['AI_INTAKE_DRAFT_PI_ENABLED', 'ai_intake_draft'],
  ['AI_RECORD_ASSIST_PI_ENABLED', 'ai_record_assist'],
  ['AI_RISK_ANALYSIS_PI_ENABLED', 'ai_risk_analysis'],
  ['AI_RISK_SCAN_PI_ENABLED', 'ai_risk_scan'],
] as const;
const kinds = flags.map(([, kind]) => kind);

test.each(flags)(
  '%s is opt-in, isolated and fixed at worker startup',
  (flag, kind) => {
    for (const value of [undefined, 'false', '1', 'TRUE', 'true']) {
      const env = { [flag]: value, AI_QA_PI_ENABLED: 'true' };
      const select = fixedTaskClients(env, legacy);
      env[flag] = 'changed';
      for (const other of [...kinds, 'ai_record_relink']) {
        expect(select(other) === legacy).toBe(
          other !== kind || value !== 'true',
        );
      }
    }
  },
);
