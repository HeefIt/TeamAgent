import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import * as jobs from './runner.js';

export const jobRouter = router({
  list: authedProcedure
    .input(
      z
        .object({
          limit: z.number().int().min(1).max(100).default(50),
          cursor: z
            .object({ startedAt: z.iso.datetime(), id: z.uuid() })
            .strict()
            .optional(),
          status: z
            .enum(['running', 'queued', 'succeeded', 'failed'])
            .optional(),
        })
        .strict()
        .default({ limit: 50 }),
    )
    .query(({ ctx, input }) => jobs.list(ctx.db, ctx.actor, input)),
  rerun: authedProcedure
    .input(
      z
        .object({
          id: z.uuid(),
          expectedVersion: z.number().int().positive(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      jobs.rerun(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
});
