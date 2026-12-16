import { readFileSync } from 'node:fs';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { workRecords } from '../records/schema.js';
import { products, scopes } from '../scopes/schema.js';
import { workItems } from '../workitems/schema.js';

const text = z.string().refine((value) => value.trim().length > 0);
const targetSchema = z.union([
  z.strictObject({ oaTaskId: text }),
  z.strictObject({
    scope: z.strictObject({
      kind: z.enum(['project', 'release']),
      name: text,
      product: text.optional(),
    }),
    path: z.array(text).min(1),
  }),
]);
const planSchema = z.strictObject({
  links: z.array(
    z.strictObject({
      oaReportId: text,
      expectedVersion: z.number().int().positive(),
      expected: targetSchema.nullable(),
      target: targetSchema,
    }),
  ),
});

export type RelinkPlan = z.infer<typeof planSchema>;
type RelinkTarget = z.infer<typeof targetSchema>;
export type RelinkRow = {
  oaReportId: string;
  recordId: string;
  targetId: string;
  expectedVersion: number;
  result: 'link' | 'already' | 'drifted' | 'would_create_issue';
};

export function loadRelinkPlan(file: string): RelinkPlan {
  let input: unknown;
  try {
    input = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new AppError('VALIDATION', 'INVALID_PLAN_JSON');
  }
  const parsed = planSchema.safeParse(input);
  if (parsed.success) return parsed.data;
  throw new AppError(
    'VALIDATION',
    parsed.error.issues
      .map((issue) => `INVALID_PLAN ${issue.path.join('.')}`)
      .join('\n'),
  );
}

async function resolveTarget(
  q: Queryable,
  target: RelinkTarget,
  errorPrefix: string,
  errors: string[],
) {
  function unique<T extends { id: string }>(candidates: T[], field: string) {
    if (candidates.length === 1) return candidates[0];
    const code = candidates.length ? 'AMBIGUOUS' : 'NOT_FOUND';
    errors.push(
      [errorPrefix, field, code, ...candidates.map(({ id }) => id)].join(' '),
    );
    return undefined;
  }

  const fields = { id: workItems.id, status: workItems.status };
  if ('oaTaskId' in target) {
    const items = await q
      .select(fields)
      .from(workItems)
      .where(
        and(
          eq(workItems.source, 'oa'),
          eq(workItems.sourceId, target.oaTaskId),
        ),
      )
      .orderBy(workItems.id);
    return unique(items, `oaTaskId ${target.oaTaskId}`);
  }

  const candidates = await q
    .select({ id: scopes.id })
    .from(scopes)
    .leftJoin(products, eq(products.id, scopes.productId))
    .where(
      and(
        eq(scopes.kind, target.scope.kind),
        eq(scopes.name, target.scope.name),
        target.scope.product === undefined
          ? undefined
          : eq(products.name, target.scope.product),
      ),
    )
    .orderBy(scopes.id);
  const scope = unique(candidates, 'scope');
  if (!scope) return;
  type Item = Pick<typeof workItems.$inferSelect, 'id' | 'status'>;
  let item: Item | undefined;
  for (const [index, title] of target.path.entries()) {
    const matches: Item[] = await q
      .select(fields)
      .from(workItems)
      .where(
        and(
          eq(workItems.scopeId, scope.id),
          eq(workItems.title, title),
          item ? eq(workItems.parentId, item.id) : isNull(workItems.parentId),
        ),
      )
      .orderBy(workItems.id);
    item = unique(matches, `path[${index}]`);
    if (!item) return;
  }
  return item;
}

export async function resolveRelinkPlan(
  q: Queryable,
  plan: RelinkPlan,
): Promise<{ rows: RelinkRow[] } | { errors: string[] }> {
  const records = await q
    .select({
      id: workRecords.id,
      sourceId: workRecords.sourceId,
      version: workRecords.version,
      scopeId: workRecords.scopeId,
      workItemId: workRecords.workItemId,
      riskItemId: workRecords.riskItemId,
      problemText: workRecords.problemText,
    })
    .from(workRecords)
    .where(
      and(
        eq(workRecords.source, 'oa'),
        inArray(
          workRecords.sourceId,
          plan.links.map((link) => link.oaReportId),
        ),
      ),
    );
  const bySourceId = new Map(
    records.map((record) => [record.sourceId, record]),
  );
  const seen = new Set<string>();
  const errors: string[] = [];
  const rows: RelinkRow[] = [];
  for (const link of plan.links) {
    const { oaReportId, expectedVersion } = link;
    if (seen.has(oaReportId)) errors.push(`${oaReportId} DUPLICATE_REPORT`);
    seen.add(oaReportId);
    const record = bySourceId.get(oaReportId);
    if (!record) errors.push(`${oaReportId} REPORT_NOT_FOUND`);
    const expected =
      link.expected === null
        ? null
        : await resolveTarget(
            q,
            link.expected,
            `${oaReportId} expected`,
            errors,
          );
    const target = await resolveTarget(q, link.target, oaReportId, errors);
    if (target?.status === 'cancelled')
      errors.push(`${oaReportId} TARGET_CANCELLED ${target.id}`);
    if (
      expected === undefined ||
      !target ||
      !record ||
      target.status === 'cancelled'
    )
      continue;

    let result: RelinkRow['result'];
    if (record.workItemId === target.id) result = 'already';
    else if (
      record.version !== expectedVersion ||
      record.scopeId !== null ||
      record.workItemId !== (expected?.id ?? null)
    )
      result = 'drifted';
    else if (record.riskItemId === null && record.problemText.trim())
      result = 'would_create_issue';
    else result = 'link';
    rows.push({
      oaReportId,
      recordId: record.id,
      targetId: target.id,
      expectedVersion,
      result,
    });
  }
  return errors.length ? { errors } : { rows };
}
