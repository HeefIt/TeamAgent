import { eq, sql } from 'drizzle-orm';
import { importBatches } from '../../modules/files/schema.js';
import { scopes } from '../../modules/scopes/schema.js';
import type { Queryable } from '../db.js';
import { appSettings } from '../schema.js';
import { getSetting } from '../settings.js';

export type AiFeature =
  | 'daily_summary'
  | 'weekly_summary'
  | 'capability_mining'
  | 'intake'
  | 'next_day'
  | 'record_assist'
  | 'qa'
  | 'risk_assist'
  | 'alerts';

export async function aiEnabled(
  q: Queryable,
  feature: AiFeature,
): Promise<boolean> {
  return (
    (await getSetting(q, 'ai_enabled')) === 'true' &&
    (await getSetting(q, `ai_feature_${feature}`)) === 'true'
  );
}

export type ExternalCheck =
  | { ok: true }
  | { ok: false; reason: 'external_disabled' | 'real_data_locked' };

export const testDatabaseKey = 'ai_test_database';

function checkExternalCall(
  env: NodeJS.ProcessEnv,
  testDataOnly: boolean,
): ExternalCheck {
  if (env.AI_EXTERNAL_ENABLED !== 'true')
    return { ok: false, reason: 'external_disabled' };
  if (!testDataOnly && env.AI_REAL_DATA_ALLOWED !== 'true')
    return { ok: false, reason: 'real_data_locked' };
  return { ok: true };
}

export async function externalCallRuntime(
  q: Queryable,
  env: NodeJS.ProcessEnv,
) {
  const {
    rows: [state],
  } = await q.execute<{
    isTestDatabase: boolean;
    hasRealImportBatch: boolean;
  }>(sql`select
    exists(select 1 from ${appSettings}
           where ${appSettings.key} = ${testDatabaseKey} and ${appSettings.value} = 'true') as "isTestDatabase",
    exists(select 1 from ${importBatches}
           where ${importBatches.isSynthetic} = false) as "hasRealImportBatch"`);
  if (!state) throw new Error('无法读取真实数据护栏状态');
  return {
    ...state,
    realDataAllowed: env.AI_REAL_DATA_ALLOWED === 'true',
    external: checkExternalCall(
      env,
      state.isTestDatabase && !state.hasRealImportBatch,
    ),
  };
}

export async function externalCallAllowed(
  q: Queryable,
  env: NodeJS.ProcessEnv,
): Promise<ExternalCheck> {
  const check = checkExternalCall(env, false);
  if (check.ok || check.reason === 'external_disabled') return check;
  return (await externalCallRuntime(q, env)).external;
}

export async function externalExcludedScopeIds(
  q: Queryable,
): Promise<Set<string>> {
  const excluded = await q
    .select({ id: scopes.id })
    .from(scopes)
    .where(eq(scopes.externalAiAllowed, false));
  return new Set(excluded.map((scope) => scope.id));
}
