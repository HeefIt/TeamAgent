import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import { quadrantSchema, responseSchema } from './schema.js';
import { board, place, regenerate, respond } from './service.js';

export const quadrantRouter = router({
  my: authedProcedure
    .input(z.object({ date: z.iso.date() }).strict())
    .query(({ ctx, input }) => board(ctx.db, ctx.actor, input.date)),
  place: authedProcedure
    .input(
      z
        .object({
          workItemId: z.uuid(),
          quadrant: quadrantSchema,
          expectedVersion: z.number().int().nonnegative(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      place(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  respond: authedProcedure
    .input(
      z
        .object({
          forDate: z.iso.date(),
          response: responseSchema,
          expectedRunId: z.uuid(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      respond(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  regenerate: authedProcedure
    .input(z.object({ forDate: z.iso.date() }).strict())
    .mutation(({ ctx, input }) =>
      regenerate(ctx.db, ctx.actor, input.forDate, ctx.idempotencyKey),
    ),
});
