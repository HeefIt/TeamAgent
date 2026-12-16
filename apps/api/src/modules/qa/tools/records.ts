import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Queryable } from '../../../core/db.js';
import { associatedScopes } from '../../aiSummary/shared.js';
import { workRecords } from '../../records/schema.js';
import { itemScopes } from '../sourceScopes.js';
import { aliasId, cursorPage, pageArgs, registerQaTool } from './registry.js';

export async function recordRows<
  T extends { id: string; riskItemId: string | null },
>(q: Queryable, items: T[]) {
  const { records } = await associatedScopes(
    q,
    items.map((r) => r.id),
    items.flatMap((r) => (r.riskItemId ? [r.riskItemId] : [])),
  );
  return items.map((row) => ({
    ...row,
    type: 'record',
    scopeIds: [...(records.get(row.id) ?? [])],
  }));
}
export async function planRows<T extends { workItemId: string | null }>(
  q: Queryable,
  items: T[],
) {
  const scopes = await itemScopes(
    q,
    items.flatMap((r) => (r.workItemId ? [r.workItemId] : [])),
  );
  return items.map((row) => ({
    ...row,
    type: 'weekly_plan',
    scopeIds: row.workItemId ? (scopes.get(row.workItemId) ?? []) : [],
  }));
}

export function registerRecords() {
  registerQaTool({
    name: 'records',
    description:
      'list 查可见日报，可按 ownerId（人员别名）、workItemId、scopeId 或日期范围 dateFrom、dateTo 筛选。getDay 用 recordId 查该日报的留言。' +
      'listWeek 用 weekStart 查指定周的计划，可用 ownerId 限定成员；listMine 用 weekStart 查提问人自己的周计划。日期用 YYYY-MM-DD，weekStart 填该周周日。',
    args: z.union([
      z.strictObject({
        action: z.literal('list'),
        ...pageArgs,
        ownerId: aliasId.optional(),
        workItemId: aliasId.optional(),
        scopeId: aliasId.optional(),
        dateFrom: z.iso.date().optional(),
        dateTo: z.iso.date().optional(),
      }),
      z.strictObject({
        action: z.literal('getDay'),
        ...pageArgs,
        recordId: aliasId,
      }),
      z.strictObject({
        action: z.literal('listWeek'),
        ...pageArgs,
        weekStart: z.iso.date(),
        ownerId: aliasId.optional(),
      }),
      z.strictObject({
        action: z.literal('listMine'),
        ...pageArgs,
        weekStart: z.iso.date(),
      }),
    ]),
    async run(caller, args, q) {
      if (args.action === 'list') {
        const { action, ...input } = args;
        const page = await caller.record.list(input);
        return cursorPage(await recordRows(q, page.items), page.nextCursor);
      }
      if (args.action === 'getDay') {
        const { action, ...input } = args;
        const page = await caller.feedback.getDay(input);
        const sources = await q
          .select({ id: workRecords.id, riskItemId: workRecords.riskItemId })
          .from(workRecords)
          .where(eq(workRecords.id, input.recordId));
        return cursorPage(
          (await recordRows(q, sources)).map(({ id, scopeIds }) => ({
            id,
            type: 'feedback',
            citations: [{ type: 'record', id, scopeIds: [] }],
            comments: page.comments,
            scopeIds,
          })),
          page.nextCursor,
        );
      }
      const { action, ...input } = args;
      const page =
        action === 'listWeek'
          ? await caller.plan.listWeek(input)
          : await caller.plan.listMine(input);
      return cursorPage(await planRows(q, page.items), page.nextCursor);
    },
  });
}
