import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import { normalizedUuid } from '../../core/uuid.js';
import * as dependencies from './service.js';

const decision = z.object({
  id: normalizedUuid,
  basis: z.string().trim().max(20000),
  expectedVersion: z.number().int().positive(),
});

export const dependencyRouter = router({
  create: authedProcedure
    .input(
      z
        .object({
          upstreamId: normalizedUuid,
          downstreamId: normalizedUuid,
          kind: z.enum(['completion', 'acceptance', 'condition']).optional(),
          conditionText: z.string().trim().max(20000).optional(),
          confirmerId: normalizedUuid.optional(),
          expectedVersion: z.number().int().positive().optional(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      dependencies.create(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  cancel: authedProcedure
    .input(
      z
        .object({
          id: normalizedUuid,
          reason: z.string().trim().min(1).max(20000),
          expectedVersion: z.number().int().positive(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      dependencies.cancel(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  listFor: authedProcedure
    .input(z.object({ workItemId: normalizedUuid }).strict())
    .query(({ ctx, input }) => dependencies.listFor(ctx.db, ctx.actor, input)),
  confirmCondition: authedProcedure
    .input(decision.strict())
    .mutation(({ ctx, input }) =>
      dependencies.confirmCondition(
        ctx.db,
        ctx.actor,
        input,
        ctx.idempotencyKey,
      ),
    ),
  resolveReview: authedProcedure
    .input(decision.extend({ keep: z.boolean() }).strict())
    .mutation(({ ctx, input }) =>
      dependencies.resolveReview(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
});
