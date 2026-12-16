import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import * as plans from './service.js';

const id = z.uuid();
const fields = z.object({
  weekStart: z.iso.date(),
  detail: z
    .string()
    .min(1)
    .max(20000)
    .refine((s) => !!s.trim(), '计划内容不能为空'),
  workItemId: id.nullable().optional(),
});
const version = z.object({ id, expectedVersion: z.number().int().positive() });
const page = z.object({
  weekStart: z.iso.date(),
  limit: z.number().int().min(1).max(100).default(50),
  cursor: id.optional(),
});
export const planRouter = router({
  create: authedProcedure
    .input(fields.strict())
    .mutation(({ ctx, input }) =>
      plans.create(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  update: authedProcedure
    .input(fields.partial().extend(version.shape).strict())
    .mutation(({ ctx, input }) =>
      plans.update(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  complete: authedProcedure
    .input(version.strict())
    .mutation(({ ctx, input }) =>
      plans.complete(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  cancel: authedProcedure
    .input(version.strict())
    .mutation(({ ctx, input }) =>
      plans.cancel(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  review: authedProcedure
    .input(
      version
        .extend({
          reviewComment: z.string().max(20000),
          confirmed: z.boolean(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      plans.review(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  listWeek: authedProcedure
    .input(page.extend({ ownerId: id.optional() }).strict())
    .query(({ ctx, input }) => plans.listWeek(ctx.db, ctx.actor, input)),
  listMine: authedProcedure
    .input(page.strict())
    .query(({ ctx, input }) => plans.listMine(ctx.db, ctx.actor, input)),
});
