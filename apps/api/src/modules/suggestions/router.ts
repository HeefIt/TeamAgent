import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import { normalizedUuid } from '../../core/uuid.js';
import * as suggestions from './service.js';

export const suggestionRouter = router({
  listForMe: authedProcedure
    .input(
      z
        .object({
          limit: z.number().int().min(1).max(100).default(50),
          cursor: z.uuid().optional(),
          scopeId: normalizedUuid.optional(),
        })
        .strict()
        .default({ limit: 50 }),
    )
    .query(({ ctx, input }) => suggestions.listForMe(ctx.db, ctx.actor, input)),
  get: authedProcedure
    .input(z.object({ id: z.uuid() }).strict())
    .query(({ ctx, input }) => suggestions.get(ctx.db, ctx.actor, input)),
  decide: authedProcedure
    .input(suggestions.decisionSchema)
    .mutation(({ ctx, input }) =>
      suggestions.decide(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  memberNote: authedProcedure
    .input(suggestions.memberNoteSchema)
    .mutation(({ ctx, input }) =>
      suggestions.memberNote(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
});
