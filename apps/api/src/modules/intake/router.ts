import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import {
  create,
  createSchema,
  decisionSchema,
  get,
  list,
  listSchema,
  recordDecision,
  requestDraft,
} from './service.js';

export const intakeRouter = router({
  create: authedProcedure
    .input(createSchema)
    .mutation(({ ctx, input }) =>
      create(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  list: authedProcedure
    .input(listSchema.prefault({}))
    .query(({ ctx, input }) => list(ctx.db, ctx.actor, input)),
  get: authedProcedure
    .input(
      z
        .object({
          id: z.uuid(),
          version: z.number().int().positive().optional(),
        })
        .strict(),
    )
    .query(({ ctx, input }) => get(ctx.db, ctx.actor, input.id, input.version)),
  requestDraft: authedProcedure
    .input(z.object({ id: z.uuid() }).strict())
    .mutation(({ ctx, input }) =>
      requestDraft(ctx.db, ctx.actor, input.id, ctx.idempotencyKey),
    ),
  recordDecision: authedProcedure
    .input(decisionSchema)
    .mutation(({ ctx, input }) =>
      recordDecision(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
});
