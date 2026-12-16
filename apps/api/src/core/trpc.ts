import type { ErrorCode } from '@teamhub/shared';
import { initTRPC, TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';
import { ZodError } from 'zod';
import { users } from '../modules/org/schema.js';
import type { Actor } from './authz.js';
import type { Db } from './db.js';
import { AppError } from './errors.js';

export type Context = {
  db: Db;
  actor: Actor | null;
  idempotencyKey?: string;
  sessionId?: string;
  checkLoginRateLimit?: () => Promise<void>;
  setSession?: (token: string) => void;
  clearSession?: () => void;
};

function trpcCode(code: ErrorCode) {
  switch (code) {
    case 'UNAUTHENTICATED':
      return 'UNAUTHORIZED';
    case 'INACCESSIBLE':
    case 'MUST_CHANGE_PASSWORD':
    case 'TOTP_REQUIRED':
      return 'FORBIDDEN';
    case 'BASELINE_CONTROLLED':
    case 'STALE_VERSION':
    case 'OPERATION_CONFLICT':
    case 'IDEMPOTENCY_CONFLICT':
      return 'CONFLICT';
    default:
      return 'BAD_REQUEST';
  }
}

const t = initTRPC.context<Context>().create({
  errorFormatter({ shape, error }) {
    const appCode =
      error.cause instanceof AppError
        ? error.cause.code
        : error.cause instanceof ZodError
          ? 'VALIDATION'
          : undefined;
    return {
      ...shape,
      message:
        error.cause instanceof ZodError
          ? '输入不符合要求'
          : error.code === 'INTERNAL_SERVER_ERROR'
            ? '服务器内部错误'
            : shape.message,
      data: { ...shape.data, stack: undefined, appCode },
    };
  },
});

export const router = t.router;

export const publicProcedure = t.procedure.use(async ({ next }) => {
  const result = await next();
  if (!result.ok && result.error.cause instanceof AppError) {
    const cause = result.error.cause;
    throw new TRPCError({
      code: trpcCode(cause.code),
      message: cause.message,
      cause,
    });
  }
  return result;
});

export const authedProcedure = publicProcedure.use(
  async ({ ctx, path, next }) => {
    if (!ctx.actor) throw new AppError('UNAUTHENTICATED', '请先登录');
    const [user] = await ctx.db
      .select()
      .from(users)
      .where(eq(users.id, ctx.actor.userId));
    if (user?.status !== 'active') {
      throw new AppError('UNAUTHENTICATED', '请重新登录');
    }
    if (path !== 'auth.logout') {
      if (user.mustChangePassword && path !== 'auth.changePassword') {
        throw new AppError('MUST_CHANGE_PASSWORD', '请先修改初始密码');
      }
      if (
        ctx.actor.roles.includes('admin') &&
        !user.totpSecret &&
        !['auth.changePassword', 'auth.totpBegin', 'auth.totpEnable'].includes(
          path,
        )
      ) {
        throw new AppError('TOTP_REQUIRED', '请先启用两步验证');
      }
    }
    return next({ ctx: { ...ctx, actor: ctx.actor } });
  },
);
