import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import * as summary from './service.js';

const day = z.object({ date: z.iso.date() });
export const summaryRouter = router({
  forScope: authedProcedure
    .input(day.extend({ scopeId: z.uuid() }).strict())
    .query(({ ctx, input }) => summary.forScope(ctx.db, ctx.actor, input)),
  forGroup: authedProcedure
    .input(day.extend({ groupId: z.uuid() }).strict())
    .query(({ ctx, input }) => summary.forGroup(ctx.db, ctx.actor, input)),
  forTeam: authedProcedure
    .input(day.strict())
    .query(({ ctx, input }) => summary.forTeam(ctx.db, ctx.actor, input)),
  targets: authedProcedure
    .input(
      z
        .object({
          kind: z.enum(['scope', 'group']),
          search: z.string().trim().max(200).optional(),
          cursor: z.uuid().optional(),
          limit: z.number().int().min(1).max(100).default(20),
        })
        .strict(),
    )
    .query(({ ctx, input }) => summary.targets(ctx.db, ctx.actor, input)),
});
