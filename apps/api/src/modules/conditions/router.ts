import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import { normalizedUuid as id } from '../../core/uuid.js';
import { conditionKinds } from './schema.js';
import * as conditions from './service.js';

const text = z.string().trim().min(1).max(20000);
const versioned = z.object({
  id,
  expectedVersion: z.number().int().positive(),
});
export const conditionRouter = router({
  create: authedProcedure
    .input(
      z
        .object({
          scopeId: id,
          workItemId: id.nullable(),
          kind: z.enum(conditionKinds),
          text,
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      conditions.create(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  revise: authedProcedure
    .input(versioned.extend({ text }).strict())
    .mutation(({ ctx, input }) =>
      conditions.change(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  deactivate: authedProcedure
    .input(versioned.extend({ reason: text }).strict())
    .mutation(({ ctx, input }) =>
      conditions.change(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  list: authedProcedure
    .input(
      z.union([
        z.object({ workItemId: id }).strict(),
        z.object({ releaseId: id }).strict(),
      ]),
    )
    .query(({ ctx, input }) => conditions.list(ctx.db, ctx.actor, input)),
  history: authedProcedure
    .input(z.object({ id }).strict())
    .query(({ ctx, input }) => conditions.history(ctx.db, ctx.actor, input.id)),
});
