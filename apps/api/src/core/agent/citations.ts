export function droppedCitations(
  citations: string[],
  sourceIds: string[],
): Set<string> {
  const allowed = new Set(sourceIds);
  return new Set(citations.filter((id) => !allowed.has(id)));
}

// 模型资料与响应都是 JSON。仅转换标识字段，保留正文中碰巧等于别名的文字。
export function mapIdFields<T>(
  data: T,
  map: (id: string) => string,
  additionalFields?: ReadonlySet<string>,
): T {
  function visit(value: unknown, key: string): unknown {
    if (Array.isArray(value)) return value.map((v) => visit(v, key));
    if (value !== null && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, visit(v, k)]),
      );
    return typeof value === 'string' &&
      (key === 'id' ||
        key === 'citations' ||
        /Ids?$/.test(key) ||
        additionalFields?.has(key))
      ? map(value)
      : value;
  }
  return visit(data, '') as T;
}

const references = new Set([
  'citations',
  'lateRecordIds',
  'referenceIds',
  'evidenceIds',
  'sourceCandidateIds',
  'affectedUserIds',
  'sourceScopeId',
  'sourceWorkItemId',
  'workItemId',
  'planItemId',
  'userId',
  'assetId',
]);

export function collectReferences(
  value: unknown,
  fields: ReadonlySet<string> = references,
): string[] {
  if (Array.isArray(value))
    return value.flatMap((item) => collectReferences(item, fields));
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, field]) => {
    if (key === 'missing') return [];
    if (!fields.has(key)) return collectReferences(field, fields);
    if (typeof field === 'string') return [field];
    return Array.isArray(field)
      ? field.filter((id): id is string => typeof id === 'string')
      : [];
  });
}
