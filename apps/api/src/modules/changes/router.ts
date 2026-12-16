import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import { normalizedUuid } from '../../core/uuid.js';
import { applyIfReady, decide, recordExternalConfirmation } from './decide.js';
import { changeCursor } from './pagination.js';
import { ChangePayload } from './payload.js';
import { confirmationForms, decisionKinds } from './schema.js';
import * as service from './service.js';

const text = z.string().trim().min(1).max(20000);
const change = z
  .object({
    title: text.max(200),
    reason: text,
    impact: text,
    payload: ChangePayload,
    marksExternal: z.boolean(),
  })
  .strict();
const version = z.number().int().positive();
const snapshot = {
  isolationLevel: 'repeatable read',
  accessMode: 'read only',
} as const;
export const changeRequestRouter = router({
  applyIfReady: authedProcedure
    .input(
      z.object({ id: normalizedUuid, revisionId: normalizedUuid }).strict(),
    )
    .mutation(({ ctx, input }) =>
      applyIfReady(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  decide: authedProcedure
    .input(
      z
        .object({
          id: normalizedUuid,
          revisionId: normalizedUuid,
          scopeId: normalizedUuid,
          kind: z.enum(decisionKinds),
          comment: z.string().trim().max(20000).optional(),
          marksExternal: z.boolean().optional(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      decide(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  recordExternalConfirmation: authedProcedure
    .input(
      z
        .object({
          id: normalizedUuid,
          revisionId: normalizedUuid,
          form: z.enum(confirmationForms),
          confirmer: text,
          confirmedOn: z.iso.date(),
          content: text,
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      recordExternalConfirmation(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  preview: authedProcedure
    .input(change)
    .query(({ ctx, input }) =>
      ctx.db.transaction(
        (tx) => service.preview(tx, ctx.actor, input),
        snapshot,
      ),
    ),
  submit: authedProcedure
    .input(change)
    .mutation(({ ctx, input }) =>
      service.submit(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  revise: authedProcedure
    .input(change.extend({ id: normalizedUuid, expectedRevisionNo: version }))
    .mutation(({ ctx, input }) =>
      service.revise(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  withdraw: authedProcedure
    .input(z.object({ id: normalizedUuid, expectedVersion: version }).strict())
    .mutation(({ ctx, input }) =>
      service.withdraw(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  get: authedProcedure
    .input(z.object({ id: normalizedUuid }).strict())
    .query(({ ctx, input }) =>
      ctx.db.transaction(
        (tx) => service.get(tx, ctx.actor, input.id),
        snapshot,
      ),
    ),
  listForScope: authedProcedure
    .input(
      z.object({ scopeId: normalizedUuid, cursor: changeCursor.optional() }),
    )
    .query(({ ctx, input }) =>
      ctx.db.transaction(
        (tx) =>
          service.listForScope(tx, ctx.actor, input.scopeId, input.cursor),
        snapshot,
      ),
    ),
});
