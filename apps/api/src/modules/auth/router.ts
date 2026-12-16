import { z } from 'zod';
import { authedProcedure, publicProcedure, router } from '../../core/trpc.js';
import * as auth from './service.js';

export const authRouter = router({
  login: publicProcedure
    .use(async ({ ctx, next }) => {
      await ctx.checkLoginRateLimit?.();
      return next();
    })
    .input(
      z.object({
        loginName: z.string().min(1).max(200),
        password: z.string().min(1).max(1024),
        code: z.string().max(100).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { token } = await auth.login(ctx.db, input);
      ctx.setSession?.(token);
      return { ok: true };
    }),
  logout: authedProcedure.mutation(async ({ ctx }) => {
    const result = await auth.logout(
      ctx.db,
      ctx.actor,
      ctx.sessionId,
      ctx.idempotencyKey,
    );
    ctx.clearSession?.();
    return result;
  }),
  me: authedProcedure.query(({ ctx }) => auth.me(ctx.db, ctx.actor)),
  changePassword: authedProcedure
    .input(
      z.object({
        currentPassword: z.string().max(1024),
        newPassword: z.string().max(1024),
      }),
    )
    .mutation(({ ctx, input }) =>
      auth.changePassword(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  totpBegin: authedProcedure.mutation(({ ctx }) =>
    auth.totpBegin(ctx.db, ctx.actor),
  ),
  totpEnable: authedProcedure
    .input(z.object({ secret: z.string().max(100), code: z.string().max(100) }))
    .mutation(({ ctx, input }) =>
      auth.totpEnable(
        ctx.db,
        ctx.actor,
        input,
        ctx.idempotencyKey,
        ctx.sessionId,
      ),
    ),
});
