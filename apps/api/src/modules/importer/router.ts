import { and, desc, eq, lt, or } from 'drizzle-orm';
import { z } from 'zod';
import { authorize } from '../../core/authz.js';
import { AppError } from '../../core/errors.js';
import { authedProcedure, router } from '../../core/trpc.js';
import { importBatches } from '../files/schema.js';

export const importerRouter = router({
  list: authedProcedure
    .input(
      z
        .object({
          limit: z.number().int().min(1).max(100).default(20),
          cursor: z
            .object({ createdAt: z.iso.datetime(), id: z.uuid() })
            .strict()
            .optional(),
        })
        .strict()
        .default({ limit: 20 }),
    )
    .query(async ({ ctx, input }) => {
      await authorize(ctx.db, ctx.actor, async () => null);
      const rows = await ctx.db
        .select({
          id: importBatches.id,
          createdAt: importBatches.createdAt,
          createdBy: importBatches.createdBy,
          counts: importBatches.counts,
          isSynthetic: importBatches.isSynthetic,
          attachmentId: importBatches.attachmentId,
        })
        .from(importBatches)
        .where(
          input.cursor
            ? or(
                lt(importBatches.createdAt, new Date(input.cursor.createdAt)),
                and(
                  eq(importBatches.createdAt, new Date(input.cursor.createdAt)),
                  lt(importBatches.id, input.cursor.id),
                ),
              )
            : undefined,
        )
        .orderBy(desc(importBatches.createdAt), desc(importBatches.id))
        .limit(input.limit + 1);
      const items = rows.slice(0, input.limit);
      const last = items.at(-1);
      return {
        items,
        nextCursor:
          rows.length > input.limit && last
            ? { createdAt: last.createdAt.toISOString(), id: last.id }
            : null,
      };
    }),
  anomalies: authedProcedure
    .input(
      z
        .object({
          id: z.uuid(),
          offset: z.number().int().min(0).default(0),
          limit: z.number().int().min(1).max(100).default(20),
        })
        .strict(),
    )
    .query(async ({ ctx, input }) => {
      await authorize(ctx.db, ctx.actor, async () => null);
      const [batch] = await ctx.db
        .select({ anomalies: importBatches.anomalies })
        .from(importBatches)
        .where(eq(importBatches.id, input.id));
      if (!batch) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
      return {
        items: batch.anomalies.slice(input.offset, input.offset + input.limit),
        nextOffset:
          input.offset + input.limit < batch.anomalies.length
            ? input.offset + input.limit
            : null,
      };
    }),
});
