import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import { normalizedUuid } from '../../core/uuid.js';
import {
  ask,
  askInput,
  getConversation,
  getShared,
  listConversations,
  listShared,
  listSkills,
  markReviewed,
  questionStatus,
  share,
  shareInput,
  unshare,
} from './service.js';

const questionInput = z.strictObject({ questionId: normalizedUuid });

export const qaRouter = router({
  skills: authedProcedure.query(({ ctx }) => listSkills(ctx.db)),
  ask: authedProcedure
    .input(askInput)
    .mutation(({ ctx, input }) =>
      ask(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  conversations: authedProcedure
    .input(z.strictObject({ cursor: normalizedUuid.optional() }).default({}))
    .query(({ ctx, input }) => listConversations(ctx.db, ctx.actor, input)),
  conversation: authedProcedure
    .input(z.strictObject({ id: normalizedUuid }))
    .query(({ ctx, input }) => getConversation(ctx.db, ctx.actor, input)),
  status: authedProcedure
    .input(z.strictObject({ conversationId: normalizedUuid }))
    .query(({ ctx, input }) => questionStatus(ctx.db, ctx.actor, input)),
  share: authedProcedure
    .input(shareInput)
    .mutation(({ ctx, input }) =>
      share(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  unshare: authedProcedure
    .input(questionInput)
    .mutation(({ ctx, input }) =>
      unshare(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  sharedList: authedProcedure
    .input(
      z
        .strictObject({
          cursor: z
            .strictObject({
              sharedAt: z.iso.datetime(),
              questionId: normalizedUuid,
            })
            .optional(),
        })
        .default({}),
    )
    .query(({ ctx, input }) => listShared(ctx.db, ctx.actor, input)),
  shared: authedProcedure
    .input(questionInput)
    .query(({ ctx, input }) => getShared(ctx.db, ctx.actor, input)),
  markReviewed: authedProcedure
    .input(questionInput)
    .mutation(({ ctx, input }) =>
      markReviewed(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
});
