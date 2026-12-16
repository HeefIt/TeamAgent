import { inArray } from 'drizzle-orm';
import type { Queryable } from '../../core/db.js';
import { appSettings } from '../../core/schema.js';
import { ABOUT_DATA, type AboutFeatureKey } from './content.js';

const featuresInOrder = ABOUT_DATA.sections
  .flatMap((section) => section.blocks)
  .filter((block) => block.kind === 'feature')
  .map((block) => block.feature)
  .filter((feature) => feature !== null);

export async function enabledAboutFeatures(
  q: Queryable,
): Promise<{ enabled: boolean; features: AboutFeatureKey[] }> {
  const rows = await q
    .select({ key: appSettings.key, value: appSettings.value })
    .from(appSettings)
    .where(
      inArray(appSettings.key, [
        'ai_enabled',
        ...featuresInOrder.map((feature) => `ai_feature_${feature}`),
      ]),
    );
  const enabledKeys = new Set(
    rows.filter(({ value }) => value === 'true').map(({ key }) => key),
  );
  if (!enabledKeys.has('ai_enabled')) return { enabled: false, features: [] };

  const recordAssist = enabledKeys.has('ai_feature_record_assist');
  const features = featuresInOrder.filter(
    (feature) =>
      enabledKeys.has(`ai_feature_${feature}`) &&
      (feature !== 'record_auto_link' || recordAssist),
  );
  return { enabled: true, features };
}
