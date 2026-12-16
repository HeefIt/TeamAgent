import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import { normalizedUuid } from '../../core/uuid.js';
import * as risks from './service.js';

const id = z.uuid();
const versioned = z.object({
  id,
  expectedVersion: z.number().int().positive(),
});
const level = z.enum(['L1', 'L2', 'L3']);
const kind = z.enum(['risk', 'issue', 'blocker']);
const status = z.enum(['open', 'in_progress', 'deferred', 'closed']);
const link = z
  .object({ scopeId: id, workItemId: id.nullable().optional() })
  .strict();
const createLink = link.extend({
  scopeId: id.optional(),
  milestoneClosureId: normalizedUuid.optional(),
  releasePublicationId: normalizedUuid.optional(),
  projectDeliveryId: normalizedUuid.optional(),
});
const fields = z.object({
  title: z.string().trim().min(1).max(200),
  impact: z.string().max(20000).optional(),
  response: z.string().max(20000).optional(),
  occurred: z.boolean().optional(),
  dueDate: z.iso.date().nullable().optional(),
  dueReason: z.string().max(20000).nullable().optional(),
});
const page = z.object({
  limit: z.number().int().min(1).max(100).default(50),
  cursor: id.optional(),
});

export const riskRouter = router({
  create: authedProcedure
    .input(
      fields
        .extend({
          kind,
          level: level.default('L1'),
          handlerId: id,
          links: z.array(createLink).max(100).optional(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      risks.create(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  update: authedProcedure
    .input(
      fields
        .partial()
        .extend({
          ...versioned.shape,
          status: z.enum(['open', 'in_progress']).optional(),
          addLinks: z.array(link).max(100).optional(),
          removeLinks: z.array(versioned.strict()).max(100).optional(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      risks.update(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  assign: authedProcedure
    .input(versioned.extend({ handlerId: id }).strict())
    .mutation(({ ctx, input }) =>
      risks.assign(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  setLevel: authedProcedure
    .input(versioned.extend({ level }).strict())
    .mutation(({ ctx, input }) =>
      risks.setLevel(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  close: authedProcedure
    .input(
      versioned
        .extend({ closeResult: z.string().trim().min(1).max(20000) })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      risks.close(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  reopen: authedProcedure
    .input(versioned.strict())
    .mutation(({ ctx, input }) =>
      risks.reopen(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  defer: authedProcedure
    .input(versioned.extend({ deferredUntil: z.iso.date() }).strict())
    .mutation(({ ctx, input }) =>
      risks.defer(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  undefer: authedProcedure
    .input(versioned.strict())
    .mutation(({ ctx, input }) =>
      risks.undefer(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  judgeBlocking: authedProcedure
    .input(
      versioned
        .extend({
          blocksClosure: z.boolean(),
          basis: z.string().trim().max(20000).optional(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      risks.judgeBlocking(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  addComment: authedProcedure
    .input(
      versioned.extend({ text: z.string().trim().min(1).max(20000) }).strict(),
    )
    .mutation(({ ctx, input }) =>
      risks.addComment(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  get: authedProcedure
    .input(z.object({ id }).strict())
    .query(({ ctx, input }) => risks.get(ctx.db, ctx.actor, input)),
  list: authedProcedure
    .input(
      page
        .extend({
          status: status.optional(),
          kind: kind.optional(),
          level: level.optional(),
          scopeId: id.optional(),
        })
        .strict()
        .default({ limit: 50 }),
    )
    .query(({ ctx, input }) => risks.list(ctx.db, ctx.actor, input)),
  history: authedProcedure
    .input(page.extend({ id }).strict())
    .query(({ ctx, input }) => risks.history(ctx.db, ctx.actor, input)),
});
