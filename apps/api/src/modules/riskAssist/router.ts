import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import { normalizedUuid } from '../../core/uuid.js';
import { candidateCount } from '../suggestions/service.js';
import {
  analysisAvailability,
  analysisFor,
  requestAnalysis,
} from './service.js';

const riskInput = z.object({ riskItemId: normalizedUuid }).strict();

export const riskAssistRouter = router({
  requestAnalysis: authedProcedure
    .input(riskInput)
    .mutation(({ ctx, input }) =>
      requestAnalysis(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  analysis: authedProcedure
    .input(riskInput)
    .query(({ ctx, input }) => analysisFor(ctx.db, ctx.actor, input)),
  analysisAvailability: authedProcedure
    .input(riskInput)
    .query(({ ctx, input }) => analysisAvailability(ctx.db, ctx.actor, input)),
  candidateCount: authedProcedure
    .input(z.object({ scopeId: normalizedUuid }).strict())
    .query(({ ctx, input }) => candidateCount(ctx.db, ctx.actor, input)),
});
