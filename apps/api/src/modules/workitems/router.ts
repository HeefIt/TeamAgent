import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import { workItemTitle } from './fields.js';
import * as items from './service.js';

const id = z.uuid();
const expectedVersion = z.number().int().positive();
const versioned = z.object({ id, expectedVersion });
const page = z.object({
  limit: z.number().int().min(1).max(100).default(50),
  cursor: id.optional(),
});
const fields = z.object({
  type: z.enum(['work_package', 'task', 'milestone', 'deliverable']),
  title: workItemTitle,
  description: z.string().max(20000).optional(),
  ownerId: id,
  domainId: id.nullable().optional(),
  parentId: id.nullable().optional(),
  priority: z.number().int().min(0).max(100).optional(),
  plannedStart: z.iso.date().nullable().optional(),
  plannedDue: z.iso.date().nullable().optional(),
  estimateHours: z.number().min(0).nullable().optional(),
  acceptanceOwnerId: id.nullable().optional(),
  isExternalCommitment: z.boolean().optional(),
  collaboratorIds: z.array(id).max(100).optional(),
  resourceNeeds: z
    .array(
      z
        .object({
          kind: z.string().trim().min(1).max(100),
          description: z.string().max(20000).nullable().optional(),
        })
        .strict(),
    )
    .max(100)
    .optional(),
});

export const workItemRouter = router({
  changeAcceptanceOwner: authedProcedure
    .input(
      z
        .object({
          id,
          expectedVersion,
          newOwnerId: id,
          reason: z.string().trim().min(1).max(20000),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      items.changeAcceptanceOwner(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  create: authedProcedure
    .input(fields.extend({ scopeId: id }).strict())
    .mutation(({ ctx, input }) =>
      items.createItem(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  update: authedProcedure
    .input(
      fields
        .partial()
        .extend({
          id,
          expectedVersion,
          reason: z.string().trim().min(1).max(20000).optional(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      items.updateItem(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  setStatus: authedProcedure
    .input(
      versioned
        .extend({ status: z.enum(['todo', 'in_progress', 'done']) })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      items.setStatus(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  cancel: authedProcedure
    .input(
      versioned
        .extend({
          reason: z.string().trim().min(1).max(20000),
          replacedById: id.nullable().optional(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      items.cancelItem(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  confirmRecheck: authedProcedure
    .input(versioned.extend({ stillDone: z.boolean() }).strict())
    .mutation(({ ctx, input }) =>
      items.confirmRecheck(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  move: authedProcedure
    .input(versioned.extend({ scopeId: id, parentId: id.nullable() }).strict())
    .mutation(({ ctx, input }) =>
      items.moveItem(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  tree: authedProcedure
    .input(z.object({ scopeId: id }).strict())
    .query(({ ctx, input }) => items.tree(ctx.db, ctx.actor, input)),
  get: authedProcedure
    .input(z.object({ id }).strict())
    .query(({ ctx, input }) => items.getItem(ctx.db, ctx.actor, input)),
  history: authedProcedure
    .input(page.extend({ id }).strict())
    .query(({ ctx, input }) => items.history(ctx.db, ctx.actor, input)),
  mine: authedProcedure
    .input(
      page
        .extend({
          needsRecheck: z.boolean().optional(),
          status: z
            .enum(['todo', 'in_progress', 'done', 'cancelled'])
            .optional(),
        })
        .strict()
        .default({ limit: 50 }),
    )
    .query(({ ctx, input }) => items.mine(ctx.db, ctx.actor, input)),
});
