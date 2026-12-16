import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import * as memos from './service.js';

const id = z.uuid();
const text = z
  .string()
  .min(1)
  .max(20000)
  .refine((s) => Boolean(s.trim()), '内容不能为空');
const fields = z.object({
  kind: z.enum(['weekly', 'long_term']),
  weekStart: z.iso.date().nullable().optional(),
  text,
  color: z
    .string()
    .regex(/^#[\da-f]{6}$/i)
    .optional(),
  priority: z.enum(['low', 'normal', 'high']).optional(),
});
const version = z.object({ id, expectedVersion: z.number().int().positive() });
const page = z.object({
  limit: z.number().int().min(1).max(100).default(50),
  cursor: id.optional(),
});
export const memoRouter = router({
  create: authedProcedure
    .input(
      fields
        .extend({
          mentionAll: z.boolean().optional(),
          mentionUserIds: z.array(id).max(100).optional(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      memos.create(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  update: authedProcedure
    .input(fields.partial().extend(version.shape).strict())
    .mutation(({ ctx, input }) =>
      memos.update(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  complete: authedProcedure
    .input(version.strict())
    .mutation(({ ctx, input }) =>
      memos.complete(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  setMentionState: authedProcedure
    .input(
      z
        .object({
          memoId: id,
          expectedVersion: z.number().int().positive(),
          state: z.enum(['done', 'dismissed']),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      memos.setMentionState(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  addComment: authedProcedure
    .input(z.object({ memoId: id, text }).strict())
    .mutation(({ ctx, input }) =>
      memos.addComment(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  list: authedProcedure
    .input(
      page
        .extend({
          id: id.optional(),
          kind: z.enum(['weekly', 'long_term']).optional(),
          weekStart: z.iso.date().optional(),
          commentLimit: z.number().int().min(1).max(100).optional(),
          commentCursor: id.optional(),
        })
        .strict()
        .default({ limit: 50 }),
    )
    .query(({ ctx, input }) => memos.list(ctx.db, ctx.actor, input)),
  mentionsForMe: authedProcedure
    .input(page.strict().default({ limit: 50 }))
    .query(({ ctx, input }) => memos.mentionsForMe(ctx.db, ctx.actor, input)),
});
