import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import { getForRecord, respond, totals } from './service.js';

export const recordAssistRouter = router({
  get: authedProcedure
    .input(z.object({ recordId: z.uuid() }).strict())
    .query(({ ctx, input }) =>
      ctx.db.transaction((q) => getForRecord(q, ctx.actor, input.recordId), {
        accessMode: 'read only',
        isolationLevel: 'repeatable read',
      }),
    ),
  respond: authedProcedure
    .input(
      z
        .object({
          id: z.uuid(),
          kind: z.enum(['link', 'newTask', 'blocker', 'dependency']),
          response: z.enum(['accepted', 'dismissed']),
          expectedVersion: z.number().int().positive(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) => respond(ctx.db, ctx.actor, input)),
  totals: authedProcedure.query(({ ctx }) => totals(ctx.db, ctx.actor)),
});
