import { readFile } from 'node:fs/promises';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import { weekStart } from '../../core/calendar.js';
import { AppError } from '../../core/errors.js';

export const mappingSchema = z
  .object({
    defaultRootOwner: z.string().min(1),
    roots: z.record(z.string().min(1), z.uuid()).default({}),
    isSynthetic: z.boolean().default(false),
  })
  .strict();
export type OaMapping = z.infer<typeof mappingSchema>;
export async function loadMapping(file: string): Promise<OaMapping> {
  const document = parseDocument(await readFile(file, 'utf8'), {
    uniqueKeys: true,
  });
  if (document.errors.length)
    throw new AppError('VALIDATION', '映射文件格式不正确');
  return mappingSchema.parse(document.toJS({ maxAliasCount: 0 }));
}

export function weekIdToWeekStart(weekId: string): string {
  const match = /^(\d{4})-W(\d{2})$/.exec(weekId);
  if (!match) throw new AppError('VALIDATION', 'ISO 周格式不正确');
  const year = Number(match[1]);
  const week = Number(match[2]);
  const jan4 = new Date(`${match[1]}-01-04T00:00:00Z`);
  const monday = new Date(jan4);
  monday.setUTCDate(
    jan4.getUTCDate() - ((jan4.getUTCDay() + 6) % 7) + (week - 1) * 7,
  );
  const thursday = new Date(monday);
  thursday.setUTCDate(monday.getUTCDate() + 3);
  if (week < 1 || week > 53 || thursday.getUTCFullYear() !== year)
    throw new AppError('VALIDATION', 'ISO 周不存在');
  monday.setUTCDate(monday.getUTCDate() - 1);
  return weekStart(monday.toISOString().slice(0, 10));
}
