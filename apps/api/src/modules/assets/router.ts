import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import * as assets from './service.js';

export const assetRouter = router({
  list: authedProcedure
    .input(assets.listSchema)
    .query(({ ctx, input }) => assets.list(ctx.db, ctx.actor, input)),
  get: authedProcedure
    .input(z.object({ id: z.uuid() }).strict())
    .query(({ ctx, input }) => assets.get(ctx.db, ctx.actor, input)),
  propose: authedProcedure
    .input(assets.proposeSchema)
    .mutation(({ ctx, input }) =>
      assets.propose(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  review: authedProcedure
    .input(assets.reviewSchema)
    .mutation(({ ctx, input }) =>
      assets.review(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  replace: authedProcedure
    .input(assets.replaceSchema)
    .mutation(({ ctx, input }) =>
      assets.replace(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
});
