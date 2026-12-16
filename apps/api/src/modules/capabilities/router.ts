import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import * as capabilities from './service.js';

export const capabilityRouter = router({
  mine: authedProcedure
    .input(capabilities.pageSchema.default({ limit: 20 }))
    .query(({ ctx, input }) => capabilities.mine(ctx.db, ctx.actor, input)),
  forUser: authedProcedure
    .input(capabilities.pageSchema.extend({ userId: z.uuid() }))
    .query(({ ctx, input }) => capabilities.forUser(ctx.db, ctx.actor, input)),
  forGroup: authedProcedure
    .input(capabilities.pageSchema.extend({ groupId: z.uuid() }))
    .query(({ ctx, input }) => capabilities.forGroup(ctx.db, ctx.actor, input)),
  search: authedProcedure
    .input(capabilities.searchSchema)
    .query(({ ctx, input }) => capabilities.search(ctx.db, ctx.actor, input)),
  update: authedProcedure
    .input(capabilities.updateSchema)
    .mutation(({ ctx, input }) =>
      capabilities.update(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  requestCorrection: authedProcedure
    .input(capabilities.correctionSchema)
    .mutation(({ ctx, input }) =>
      capabilities.requestCorrection(
        ctx.db,
        ctx.actor,
        input,
        ctx.idempotencyKey,
      ),
    ),
  handleCorrection: authedProcedure
    .input(capabilities.handleSchema)
    .mutation(({ ctx, input }) =>
      capabilities.handleCorrection(
        ctx.db,
        ctx.actor,
        input,
        ctx.idempotencyKey,
      ),
    ),
});
