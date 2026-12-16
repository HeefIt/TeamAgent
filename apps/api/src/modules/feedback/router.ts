import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import * as feedback from './service.js';

const id = z.uuid();
const day = z.object({ ownerId: id, date: z.iso.date() });
const record = z.object({ recordId: id });
const text = z
  .string()
  .min(1)
  .max(20000)
  .refine((s) => Boolean(s.trim()), '留言不能为空');
const page = {
  limit: z.number().int().min(1).max(100).default(50),
  cursor: id.optional(),
};
export const feedbackRouter = router({
  commentDay: authedProcedure
    .input(day.extend({ text }).strict())
    .mutation(({ ctx, input }) =>
      feedback.commentDay(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  commentRecord: authedProcedure
    .input(record.extend({ text }).strict())
    .mutation(({ ctx, input }) =>
      feedback.commentRecord(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  deleteComment: authedProcedure
    .input(
      z.object({ id, expectedVersion: z.number().int().positive() }).strict(),
    )
    .mutation(({ ctx, input }) =>
      feedback.deleteComment(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  toggleReaction: authedProcedure
    .input(day.extend({ emoji: z.enum(feedback.EMOJIS) }).strict())
    .mutation(({ ctx, input }) =>
      feedback.toggleReaction(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  getDay: authedProcedure
    .input(z.union([day.extend(page).strict(), record.extend(page).strict()]))
    .query(({ ctx, input }) => feedback.getDay(ctx.db, ctx.actor, input)),
  markSeen: authedProcedure
    .input(
      z
        .object({
          target: z.union([day.strict(), record.strict()]),
          commentIds: z.array(id).max(100),
          snapshot: z
            .string()
            .max(20000)
            .regex(/^\d+:\d+:(?:\d+(?:,\d+)*)?$/),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      feedback.markSeen(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  unseenForMe: authedProcedure
    .input(z.object(page).strict().default({ limit: 50 }))
    .query(({ ctx, input }) => feedback.unseenForMe(ctx.db, ctx.actor, input)),
});
