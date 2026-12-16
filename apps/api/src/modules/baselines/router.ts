import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import { normalizedUuid } from '../../core/uuid.js';
import { compare } from './compare.js';
import {
  BaselineContent,
  BaselineDraft,
  ExternalCommitment,
} from './content.js';
import * as baselines from './service.js';

const target = z.object({ scopeId: normalizedUuid }).strict();
export const baselineRouter = router({
  compare: authedProcedure.input(target).query(({ ctx, input }) =>
    ctx.db.transaction((tx) => compare(tx, ctx.actor, input.scopeId), {
      isolationLevel: 'repeatable read',
      accessMode: 'read only',
    }),
  ),
  confirm: authedProcedure
    .input(
      target.extend({
        expectedVersion: z.number().int().positive(),
        externalItemIds: z.array(normalizedUuid),
        externalCommitments: z.array(
          ExternalCommitment.omit({ id: true }).strict(),
        ),
        resources: BaselineContent.shape.resources,
      }),
    )
    .mutation(({ ctx, input }) =>
      baselines.confirm(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  correctText: authedProcedure
    .input(
      target.extend({
        expectedBaselineVersionId: normalizedUuid,
        draft: BaselineDraft,
        reason: z.string().trim().min(1).max(20000),
      }),
    )
    .mutation(({ ctx, input }) =>
      baselines.correctText(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  current: authedProcedure
    .input(target)
    .query(({ ctx, input }) =>
      baselines.current(ctx.db, ctx.actor, input.scopeId),
    ),
  versions: authedProcedure
    .input(target)
    .query(({ ctx, input }) =>
      baselines.listVersions(ctx.db, ctx.actor, input.scopeId),
    ),
  version: authedProcedure
    .input(z.object({ versionId: normalizedUuid }).strict())
    .query(({ ctx, input }) =>
      baselines.version(ctx.db, ctx.actor, input.versionId),
    ),
});
