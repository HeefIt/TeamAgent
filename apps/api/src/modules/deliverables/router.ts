import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import { normalizedUuid as id } from '../../core/uuid.js';
import { conclusions, revisionKinds } from './schema.js';
import * as service from './service.js';

const text = z.string().trim().max(20000);
const revisionLabel = z.string().trim().min(1).max(200);
export const deliverableRouter = router({
  keepConclusion: authedProcedure
    .input(
      z
        .object({
          recheckId: id,
          reason: text.min(1),
          expectedVersion: z.number().int().positive(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      service.keepConclusion(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  referenceOptions: authedProcedure
    .input(z.object({ deliverableId: id }).strict())
    .query(({ ctx, input }) =>
      service.referenceOptions(ctx.db, ctx.actor, input.deliverableId),
    ),
  referenceRevision: authedProcedure
    .input(
      z
        .object({
          deliverableId: id,
          sourceRevisionId: id,
          label: revisionLabel,
          note: text.optional(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      service.referenceRevision(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  submitRevision: authedProcedure
    .input(
      z
        .object({
          deliverableId: id,
          label: revisionLabel,
          kind: z.enum(revisionKinds),
          location: text.optional(),
          gitCommit: text.optional(),
          gitTag: text.optional(),
          note: text.optional(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      service.submitRevision(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  startReview: authedProcedure
    .input(z.object({ revisionId: id }).strict())
    .mutation(({ ctx, input }) =>
      service.startReview(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  recordAcceptance: authedProcedure
    .input(
      z
        .object({
          revisionId: id,
          conclusion: z.enum(conclusions),
          conditionResults: z.array(
            z
              .object({
                conditionVersionId: id,
                result: z.enum(['met', 'unmet']),
                note: text.optional(),
              })
              .strict(),
          ),
          findings: text.optional(),
          correctsRecordId: id.optional(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      service.recordAcceptance(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  get: authedProcedure
    .input(z.object({ deliverableId: id }).strict())
    .query(({ ctx, input }) =>
      service.get(ctx.db, ctx.actor, input.deliverableId),
    ),
});
