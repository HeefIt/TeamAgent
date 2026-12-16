import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import { normalizedUuid } from '../../core/uuid.js';
import * as delegations from './service.js';

const target = z.object({ scopeId: normalizedUuid }).strict();
export const delegationRouter = router({
  create: authedProcedure
    .input(
      target.extend({
        delegateId: normalizedUuid,
        validFrom: z.iso.date(),
        validTo: z.iso.date(),
      }),
    )
    .mutation(({ ctx, input }) =>
      delegations.create(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  end: authedProcedure
    .input(
      z
        .object({
          id: normalizedUuid,
          expectedVersion: z.number().int().positive(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      delegations.end(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  list: authedProcedure
    .input(target)
    .query(({ ctx, input }) =>
      delegations.list(ctx.db, ctx.actor, input.scopeId),
    ),
});
