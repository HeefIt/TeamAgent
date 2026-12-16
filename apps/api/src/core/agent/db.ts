import { createDb, type Db } from '../db.js';

export function agentDb(
  url = process.env.DATABASE_URL_AGENT,
  max?: number,
): Db {
  if (!url) throw new Error('未配置 DATABASE_URL_AGENT');
  return createDb(url, max);
}
