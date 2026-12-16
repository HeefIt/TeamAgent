import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import { normalizedUuid } from '../../core/uuid.js';
import { changeCursor } from '../changes/pagination.js';
import * as center from './service.js';

export const centerPages = z
  .object({
    cursors: z
      .object({
        tasks: z.uuid().optional(),
        members: z.uuid().optional(),
        availability: z.uuid().optional(),
        records: z.uuid().optional(),
        weekPlan: z.uuid().optional(),
        risks: z.uuid().optional(),
        rechecks: z.uuid().optional(),
        acceptance: normalizedUuid.optional(),
        blocking_judgement: normalizedUuid.optional(),
        close_confirmation: normalizedUuid.optional(),
        dependency_review: normalizedUuid.optional(),
        condition_confirmation: normalizedUuid.optional(),
        change_approval: normalizedUuid.optional(),
        downstream_confirmation: normalizedUuid.optional(),
        external_confirmation: normalizedUuid.optional(),
        recheck_decision: normalizedUuid.optional(),
        changes: changeCursor.optional(),
        blockers: z.uuid().optional(),
        events: z.uuid().optional(),
        mentions: z.uuid().optional(),
        feedback: z.uuid().optional(),
        scopes: z.uuid().optional(),
        milestones: z.uuid().optional(),
        domains: z.uuid().optional(),
        pending: z.uuid().optional(),
        majorRisks: z.uuid().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export const centerRouter = router({
  my: authedProcedure
    .input(centerPages.optional())
    .query(({ ctx, input }) => center.my(ctx.db, ctx.actor, input)),
  groupLead: authedProcedure
    .input(centerPages.extend({ groupId: z.uuid() }))
    .query(({ ctx, input }) => center.groupLead(ctx.db, ctx.actor, input)),
  scopeOwner: authedProcedure
    .input(centerPages.optional())
    .query(({ ctx, input }) => center.scopeOwner(ctx.db, ctx.actor, input)),
  teamManager: authedProcedure
    .input(centerPages.optional())
    .query(({ ctx, input }) => center.teamManager(ctx.db, ctx.actor, input)),
});
