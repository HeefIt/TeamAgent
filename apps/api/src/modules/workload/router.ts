import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import { forUsers } from './service.js';

export const workloadRouter = router({
  forUsers: authedProcedure
    .input(
      z
        .object({
          userIds: z.array(z.uuid()).min(1).max(100),
          until: z.iso.date(),
        })
        .strict(),
    )
    .query(({ ctx, input }) => forUsers(ctx.db, ctx.actor, input)),
});
