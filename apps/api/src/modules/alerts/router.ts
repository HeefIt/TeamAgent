import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import { normalizedUuid } from '../../core/uuid.js';
import * as alerts from './service.js';

const id = z.object({ id: normalizedUuid }).strict();
const versioned = id.extend({ expectedVersion: z.number().int().positive() });
const risk = z
  .object({
    kind: z.enum(['risk', 'issue', 'blocker']),
    title: z.string().trim().min(1).max(alerts.REGISTRATION_TITLE_LIMIT),
    impact: z.string().max(20000),
    level: z.enum(['L1', 'L2', 'L3']),
    handlerId: normalizedUuid,
    response: z.string().max(20000),
    links: z
      .array(
        z
          .object({ workItemId: normalizedUuid, scopeId: normalizedUuid })
          .strict(),
      )
      .max(100),
  })
  .strict();

export const alertRouter = router({
  list: authedProcedure
    .input(
      z
        .object({
          tab: z.enum(['mine', 'scopes']),
          state: z
            .enum([
              'active',
              'open',
              'registered',
              'resolved',
              'false_alarm',
              'stale',
            ])
            .optional(),
          level: z.enum(['L1', 'L2', 'L3']).optional(),
          scopeId: normalizedUuid.optional(),
          cursor: normalizedUuid.optional(),
          limit: z.number().int().min(1).max(100).optional(),
        })
        .strict(),
    )
    .query(({ ctx, input }) => alerts.list(ctx.db, ctx.actor, input)),
  get: authedProcedure
    .input(id)
    .query(({ ctx, input }) => alerts.get(ctx.db, ctx.actor, input)),
  acknowledge: authedProcedure
    .input(id)
    .mutation(({ ctx, input }) =>
      alerts.acknowledge(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  markFalseAlarm: authedProcedure
    .input(versioned.extend({ reason: z.string().max(20000) }))
    .mutation(({ ctx, input }) =>
      alerts.markFalseAlarm(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  revokeFalseAlarm: authedProcedure
    .input(versioned)
    .mutation(({ ctx, input }) =>
      alerts.revokeFalseAlarm(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  registrationDraft: authedProcedure
    .input(id)
    .query(({ ctx, input }) =>
      alerts.registrationDraft(ctx.db, ctx.actor, input),
    ),
  register: authedProcedure
    .input(versioned.extend({ risk }))
    .mutation(({ ctx, input }) =>
      alerts.register(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  unacknowledgedCount: authedProcedure.query(({ ctx }) =>
    alerts.unacknowledgedCount(ctx.db, ctx.actor),
  ),
  scopeAlertCount: authedProcedure
    .input(z.object({ scopeId: normalizedUuid }).strict())
    .query(({ ctx, input }) =>
      alerts.scopeAlertCount(ctx.db, ctx.actor, input),
    ),
});
