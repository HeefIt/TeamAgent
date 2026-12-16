import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import {
  completionFields,
  completions,
  hints,
  relatedIssues,
} from './assist.js';
import * as records from './service.js';

const id = z.uuid();
const fields = z.object({
  workDate: z.iso.date(),
  workItemId: id.nullable().optional(),
  scopeId: id.nullable().optional(),
  doneText: z
    .string()
    .min(1)
    .max(20000)
    .refine((s) => !!s.trim(), '已完成内容不能为空'),
  progressText: z.string().max(20000).optional(),
  outputText: z.string().max(20000).optional(),
  problemText: z.string().max(20000).optional(),
  helpText: z.string().max(20000).optional(),
  nextText: z.string().max(20000).optional(),
  unplanned: z.boolean().optional(),
  hours: z.number().nonnegative().nullable().optional(),
});
const page = z.object({
  limit: z.number().int().min(1).max(100).default(50),
  cursor: id.optional(),
});
export const recordRouter = router({
  create: authedProcedure
    .input(fields.strict())
    .mutation(({ ctx, input }) =>
      records.create(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  update: authedProcedure
    .input(
      fields
        .partial()
        .extend({
          id,
          expectedVersion: z.number().int().positive(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      records.update(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  listDay: authedProcedure
    .input(page.extend({ ownerId: id, workDate: z.iso.date() }).strict())
    .query(({ ctx, input }) => records.listDay(ctx.db, ctx.actor, input)),
  list: authedProcedure
    .input(
      page
        .extend({
          ownerId: id.optional(),
          dateFrom: z.iso.date().optional(),
          dateTo: z.iso.date().optional(),
          workItemId: id.optional(),
          scopeId: id.optional(),
        })
        .strict()
        .refine(
          (v) => !v.dateFrom || !v.dateTo || v.dateFrom <= v.dateTo,
          '日期范围不正确',
        )
        .default({ limit: 50 }),
    )
    .query(({ ctx, input }) => records.list(ctx.db, ctx.actor, input)),
  history: authedProcedure
    .input(page.extend({ id }).strict())
    .query(({ ctx, input }) => records.history(ctx.db, ctx.actor, input)),
  completions: authedProcedure
    .input(
      z
        .object({
          workItemId: id.nullable(),
          field: z.enum(completionFields),
          prefix: z.string().max(20000),
        })
        .strict(),
    )
    .query(({ ctx, input }) =>
      ctx.db.transaction((q) => completions(q, ctx.actor, input), {
        accessMode: 'read only',
        isolationLevel: 'repeatable read',
      }),
    ),
  relatedIssues: authedProcedure
    .input(z.object({ id }).strict())
    .query(({ ctx, input }) =>
      ctx.db.transaction((q) => relatedIssues(q, ctx.actor, input.id), {
        accessMode: 'read only',
        isolationLevel: 'repeatable read',
      }),
    ),
  hints: authedProcedure
    .input(z.object({ id }).strict())
    .query(({ ctx, input }) =>
      ctx.db.transaction((q) => hints(q, ctx.actor, input.id), {
        accessMode: 'read only',
        isolationLevel: 'repeatable read',
      }),
    ),
  todaySuggestions: authedProcedure
    .input(
      z
        .object({
          limit: page.shape.limit,
          taskCursor: id.optional(),
          recordCursor: id.optional(),
        })
        .strict()
        .default({ limit: 50 }),
    )
    .query(({ ctx, input }) =>
      records.todaySuggestions(ctx.db, ctx.actor, input),
    ),
});
