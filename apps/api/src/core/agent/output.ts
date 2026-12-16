import { z } from 'zod';

export const modelText = (schema: z.ZodString) =>
  z.preprocess((value) => {
    if (!Array.isArray(value) || !value.every((s) => typeof s === 'string'))
      return value;
    return value.some((s) => s.trim().length > 0) ? value.join('；') : '';
  }, schema);

// 使用同一份 schema 校验顶层、数量上限和条目。只有能定位到条目下标的错误可恢复。
export function parseModelOutput<T>(
  schema: z.ZodType<T>,
  json: unknown,
  lists: readonly string[] = [],
) {
  const discarded: unknown[] = [];
  if (!lists.length)
    return { output: schema.parse(json), submitted: 0, valid: 0, discarded };
  const parsed = schema.safeParse(json);
  const rows = z.record(z.string(), z.unknown()).parse(json);
  const invalidIndices = new Map<string, Set<number>>();
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const [key, index] = issue.path;
      if (
        typeof key !== 'string' ||
        !lists.includes(key) ||
        typeof index !== 'number'
      )
        throw parsed.error;
      const indices = invalidIndices.get(key) ?? new Set<number>();
      indices.add(index);
      invalidIndices.set(key, indices);
    }
  }
  let submitted = 0;
  for (const key of lists) {
    const items = rows[key];
    if (!Array.isArray(items)) throw new Error('缺少条目列表');
    submitted += items.length;
    const indices = invalidIndices.get(key);
    if (indices) {
      for (const index of indices) discarded.push(items[index]);
      rows[key] = items.filter((_, i) => !indices.has(i));
    }
  }
  const output = parsed.success ? parsed.data : schema.parse(rows);
  let valid = 0;
  for (const [key, items] of Object.entries(output ?? {})) {
    if (lists.includes(key) && Array.isArray(items)) valid += items.length;
  }
  return { output, submitted, valid, discarded };
}
