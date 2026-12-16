import { asc, eq, inArray } from 'drizzle-orm';
import type { Queryable, Tx } from './db.js';
import { AppError } from './errors.js';
import { appSettings } from './schema.js';

const dailyTimes = ['record_auto_link_time', 'risk_scan_time', 'summary_time'];

export async function lockSettingForUpdate(
  tx: Tx,
  input: { key: string; value: string; version: number },
  source: 'org' | 'ai',
) {
  const paired = dailyTimes.includes(input.key);
  // 两个管理入口都按 key 升序锁住三个时间，然后使用锁后的配对值。
  const rows = await tx
    .select()
    .from(appSettings)
    .where(inArray(appSettings.key, paired ? dailyTimes : [input.key]))
    .orderBy(asc(appSettings.key))
    .for('update');
  const before = rows.find((row) => row.key === input.key);
  if (!before) throw new AppError('VALIDATION', '配置项不存在');
  if (before.version !== input.version)
    throw new AppError('STALE_VERSION', '内容已被修改，请刷新后重试');
  if (paired) {
    const [link, scan, summary] = rows.map((row) =>
      row.key === input.key ? input.value : row.value,
    );
    if (
      (input.key === 'record_auto_link_time' || input.key === 'summary_time') &&
      (!link || !summary || link >= summary)
    )
      throw new AppError(
        'VALIDATION',
        source === 'org'
          ? '默认绑定时间必须早于日汇总时间，请在「管理 → AI 设置」中修改默认绑定时间'
          : '默认绑定时间必须早于日汇总时间',
      );
    if (
      (input.key === 'summary_time' || input.key === 'risk_scan_time') &&
      (!summary || !scan || summary >= scan)
    )
      throw new AppError(
        'VALIDATION',
        source === 'org'
          ? '每日风险扫描时间必须晚于日汇总时间，请在「管理 → AI 设置」中修改每日风险扫描时间'
          : '每日风险扫描时间必须晚于日汇总时间',
      );
  }
  return before;
}

export async function getSetting(q: Queryable, key: string): Promise<string> {
  const [setting] = await q
    .select()
    .from(appSettings)
    .where(eq(appSettings.key, key));
  if (!setting) throw new AppError('VALIDATION', '配置项不存在');
  return setting.value;
}
