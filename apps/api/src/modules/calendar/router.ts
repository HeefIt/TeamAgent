import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import * as events from './service.js';

const id = z.uuid();
const fields = z.object({
  title: z.string().trim().min(1).max(200),
  startDate: z.iso.date(),
  startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  endTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  location: z.string().max(500).optional(),
  meetingUrl: z.string().max(2000).optional(),
  description: z.string().max(20000).optional(),
  recurrence: z.enum(['none', 'weekly']).optional(),
  recurrenceEnd: z.iso.date().nullable().optional(),
  participantUserIds: z.array(id).max(100).optional(),
});
const version = z.object({ id, expectedVersion: z.number().int().positive() });
const page = z.object({
  limit: z.number().int().min(1).max(100).default(50),
  cursor: id.optional(),
});
export const eventRouter = router({
  create: authedProcedure
    .input(fields.strict())
    .mutation(({ ctx, input }) =>
      events.create(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  update: authedProcedure
    .input(fields.partial().extend(version.shape).strict())
    .mutation(({ ctx, input }) =>
      events.update(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  cancel: authedProcedure
    .input(version.strict())
    .mutation(({ ctx, input }) =>
      events.cancel(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  listRange: authedProcedure
    .input(
      page
        .extend({ from: z.iso.date(), to: z.iso.date(), id: id.optional() })
        .strict(),
    )
    .query(({ ctx, input }) => events.listRange(ctx.db, ctx.actor, input)),
  today: authedProcedure
    .input(page.strict().default({ limit: 50 }))
    .query(({ ctx, input }) => events.today(ctx.db, ctx.actor, input)),
  setOccurrenceState: authedProcedure
    .input(
      z
        .object({
          eventId: id,
          date: z.iso.date(),
          expectedVersion: z.number().int().nonnegative(),
          state: z.enum(['done', 'dismissed']),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      events.setOccurrenceState(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
});
