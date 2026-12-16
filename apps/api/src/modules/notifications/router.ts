import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import * as notifications from './service.js';

export const notificationRouter = router({
  list: authedProcedure
    .input(
      z
        .object({
          limit: z.number().int().min(1).max(100).default(50),
          cursor: z
            .object({ createdAt: z.iso.datetime(), id: z.uuid() })
            .strict()
            .optional(),
          unreadOnly: z.boolean().optional(),
        })
        .strict()
        .default({ limit: 50 }),
    )
    .query(({ ctx, input }) => notifications.list(ctx.db, ctx.actor, input)),
  unreadCount: authedProcedure.query(({ ctx }) =>
    notifications.unreadCount(ctx.db, ctx.actor),
  ),
  markRead: authedProcedure
    .input(
      z
        .object({
          id: z.uuid(),
          expectedVersion: z.number().int().positive(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      notifications.markRead(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
});
