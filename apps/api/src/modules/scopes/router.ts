import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import { normalizedUuid } from '../../core/uuid.js';
import { addItemRef, removeItemRef, scopeItems } from '../workitems/service.js';
import * as scopes from './service.js';

const id = z.uuid();
const expectedVersion = z.number().int().positive();
const name = z.string().trim().min(1).max(200);
const fields = z.object({
  name,
  goal: z.string().max(20000).optional(),
  scopeText: z.string().max(20000).optional(),
  priority: z.number().int().min(0).max(100).optional(),
  plannedStart: z.iso.date().nullable().optional(),
  plannedEnd: z.iso.date().nullable().optional(),
  isExternal: z.boolean().optional(),
  customerText: z.string().max(20000).nullable().optional(),
  acceptanceRequirements: z.string().max(20000).optional(),
  externalAiAllowed: z.boolean().optional(),
});
const listInput = z.object({
  limit: z.number().int().min(1).max(100).default(50),
  cursor: id.optional(),
  search: z.string().trim().max(200).optional(),
});
const membershipInput = z.object({ scopeId: id, userId: id });
const linkInput = z.object({ projectId: id, releaseId: id });
const itemRefInput = z.object({ projectId: id, workItemId: id });

export const scopeRouter = router({
  history: authedProcedure
    .input(
      z
        .object({ id: normalizedUuid, cursor: normalizedUuid.optional() })
        .strict(),
    )
    .query(({ ctx, input }) =>
      ctx.db.transaction((tx) => scopes.history(tx, ctx.actor, input), {
        isolationLevel: 'repeatable read',
        accessMode: 'read only',
      }),
    ),
  setExternalAi: authedProcedure
    .input(z.object({ scopeId: id, allowed: z.boolean() }).strict())
    .mutation(({ ctx, input }) =>
      scopes.setExternalAi(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  changeRootOwner: authedProcedure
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
      scopes.changeRootOwner(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  addItemRef: authedProcedure
    .input(itemRefInput.strict())
    .mutation(({ ctx, input }) =>
      addItemRef(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  removeItemRef: authedProcedure
    .input(itemRefInput.extend({ id, expectedVersion }).strict())
    .mutation(({ ctx, input }) =>
      removeItemRef(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  items: authedProcedure
    .input(z.object({ id }).strict())
    .query(({ ctx, input }) => scopeItems(ctx.db, ctx.actor, input)),
  members: authedProcedure
    .input(z.object({ scopeId: z.uuid() }).strict())
    .query(({ ctx, input }) => scopes.listMembers(ctx.db, ctx.actor, input)),
  create: authedProcedure
    .input(
      fields
        .extend({
          kind: z.enum(['project', 'release']),
          rootOwnerId: id,
          productId: id.optional(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      scopes.createScope(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  update: authedProcedure
    .input(fields.partial().extend({ id, expectedVersion }).strict())
    .mutation(({ ctx, input }) =>
      scopes.updateScope(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  get: authedProcedure
    .input(z.object({ id }))
    .query(({ ctx, input }) => scopes.getScope(ctx.db, ctx.actor, input)),
  list: authedProcedure
    .input(
      listInput
        .extend({
          kind: z.enum(['project', 'release']).optional(),
          status: z
            .enum([
              'draft',
              'active',
              'delivered',
              'published',
              'closed',
              'cancelled',
            ])
            .optional(),
          productId: id.optional(),
        })
        .default({ limit: 50 }),
    )
    .query(({ ctx, input }) => scopes.listScopes(ctx.db, ctx.actor, input)),
  close: authedProcedure
    .input(z.object({ id: normalizedUuid, expectedVersion }).strict())
    .mutation(({ ctx, input }) =>
      scopes.finishScope(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  cancel: authedProcedure
    .input(
      z
        .object({
          id: normalizedUuid,
          expectedVersion,
          reason: z.string().trim().min(1).max(20000),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      scopes.finishScope(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  activate: authedProcedure
    .input(z.object({ id, expectedVersion }))
    .mutation(({ ctx, input }) =>
      scopes.activateScope(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  addMember: authedProcedure
    .input(membershipInput)
    .mutation(({ ctx, input }) =>
      scopes.addMember(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  removeMember: authedProcedure
    .input(membershipInput.extend({ id, expectedVersion }))
    .mutation(({ ctx, input }) =>
      scopes.removeMember(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  linkRelease: authedProcedure
    .input(linkInput)
    .mutation(({ ctx, input }) =>
      scopes.linkRelease(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  unlinkRelease: authedProcedure
    .input(linkInput.extend({ id, expectedVersion }))
    .mutation(({ ctx, input }) =>
      scopes.unlinkRelease(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
});

export const productRouter = router({
  create: authedProcedure
    .input(z.object({ name, description: z.string().max(20000).optional() }))
    .mutation(({ ctx, input }) =>
      scopes.createProduct(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  list: authedProcedure
    .input(listInput.default({ limit: 50 }))
    .query(({ ctx, input }) => scopes.listProducts(ctx.db, input)),
});
