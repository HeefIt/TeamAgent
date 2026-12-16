import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import { normalizedUuid as id } from '../../core/uuid.js';
import * as delivery from './service.js';

const release = z.object({ releaseId: id }).strict();
const note = z.string().trim().max(20000).optional();

const project = z.object({ projectId: id }).strict();
const requiredText = z.string().trim().min(1).max(20000);
const preview = project.extend({
  kind: z.enum(['partial', 'complete']),
  items: z.array(z.object({ deliverableId: id, revisionId: id }).strict()),
  fulfilledOutstandingIds: z.array(id).optional(),
});
export const deliveryRouter = router({
  listForProject: authedProcedure
    .input(project)
    .query(({ ctx, input }) =>
      delivery.listForProject(ctx.db, ctx.actor, input),
    ),
  previewDelivery: authedProcedure
    .input(preview)
    .query(({ ctx, input }) =>
      delivery.previewDelivery(ctx.db, ctx.actor, input),
    ),
  recordDelivery: authedProcedure
    .input(
      preview.extend({
        customerConclusion: requiredText,
        outstanding: z
          .array(
            z
              .object({ text: requiredText, ownerId: id, plan: requiredText })
              .strict(),
          )
          .optional(),
        acknowledgedWarnings: z.array(z.string()),
        expectedVersion: z.number().int().positive(),
      }),
    )
    .mutation(({ ctx, input }) =>
      delivery.recordDelivery(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  publishRelease: authedProcedure
    .input(
      release.extend({
        expectedVersion: z.number().int().positive(),
        conditionResults: z.array(
          z
            .object({
              conditionVersionId: id,
              result: z.enum(['met', 'unmet']),
              note,
            })
            .strict(),
        ),
        note,
      }),
    )
    .mutation(({ ctx, input }) =>
      delivery.publishRelease(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  publications: authedProcedure
    .input(release)
    .query(({ ctx, input }) => delivery.publications(ctx.db, ctx.actor, input)),
});
