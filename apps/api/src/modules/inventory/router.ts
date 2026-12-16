import { authedProcedure, router } from '../../core/trpc.js';
import { progress, start } from './service.js';

export const inventoryRouter = router({
  start: authedProcedure.mutation(({ ctx }) =>
    start(ctx.db, ctx.actor, ctx.idempotencyKey),
  ),
  progress: authedProcedure.query(({ ctx }) => progress(ctx.db, ctx.actor)),
});
