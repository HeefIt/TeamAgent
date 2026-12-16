import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import { normalizedUuid as id } from '../../core/uuid.js';
import { decisions, roles } from './schema.js';
import * as service from './service.js';

const target = z.object({ milestoneId: id }).strict();
const request = z.object({ requestId: id }).strict();
const reason = z.string().trim().max(20000);
export const milestoneRouter = router({
  requestClose: authedProcedure
    .input(target)
    .mutation(({ ctx, input }) =>
      service.requestClose(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  closeStatus: authedProcedure
    .input(target)
    .query(({ ctx, input }) => service.closeStatus(ctx.db, ctx.actor, input)),
  withdrawClose: authedProcedure
    .input(request)
    .mutation(({ ctx, input }) =>
      service.withdrawClose(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  reopen: authedProcedure
    .input(target.extend({ reason: reason.min(1), riskItemId: id }))
    .mutation(({ ctx, input }) =>
      service.reopen(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  decideClose: authedProcedure
    .input(
      request.extend({
        snapshotHash: z.string().regex(/^[0-9a-f]{64}$/),
        decision: z.enum(decisions),
        conditionResults: z
          .array(
            z
              .object({
                conditionVersionId: id,
                result: z.enum(['met', 'unmet']),
                note: reason.optional(),
              })
              .strict(),
          )
          .optional(),
        isException: z.boolean().optional(),
        reason: reason.optional(),
        asRoles: z.array(z.enum(roles)).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      service.decideClose(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
});
