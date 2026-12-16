import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { TRPCError } from '@trpc/server';
import {
  type CreateFastifyContextOptions,
  fastifyTRPCPlugin,
} from '@trpc/server/adapters/fastify';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  resolveSession,
  SESSION_COOKIE,
  SESSION_SECONDS,
} from '../modules/auth/service.js';
import { registerFileRoutes } from '../modules/files/routes.js';
import { appRouter } from '../router.js';
import type { Db } from './db.js';
import { registerHealth } from './health.js';
import type { Context } from './trpc.js';

export function buildServer(db: Db): FastifyInstance {
  const server = Fastify({
    // Fastify 默认不记录正文；序列化器进一步去掉查询串、Cookie 和所有请求头。
    logger: {
      serializers: {
        req(req) {
          return {
            method: req.method,
            url: req.url?.split('?')[0],
            remoteAddress: req.ip,
          };
        },
        res(res) {
          return { statusCode: res.statusCode };
        },
      },
    },
    bodyLimit: 64 * 1024,
    trustProxy: process.env.TRUSTED_PROXY_CIDRS
      ? process.env.TRUSTED_PROXY_CIDRS.split(',').map((value) => value.trim())
      : false,
  });
  registerHealth(server, db);
  server.register(async (app) => {
    await app.register(cookie);
    registerFileRoutes(app, db);
    await app.register(rateLimit, { global: false });
    const loginLimit = app.createRateLimit({
      max: 30,
      timeWindow: 10 * 60_000,
    });
    app.addHook('onRequest', async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (
        !['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
        req.headers['x-teamhub-csrf'] !== '1'
      ) {
        return reply.code(403).send({ error: '缺少有效的安全请求头' });
      }
    });
    await app.register(fastifyTRPCPlugin, {
      prefix: '/trpc',
      trpcOptions: {
        router: appRouter,
        allowBatching: false,
        allowMethodOverride: true,
        createContext: async ({
          req,
          res,
        }: CreateFastifyContextOptions): Promise<Context> => {
          const token = req.cookies[SESSION_COOKIE];
          const session = token ? await resolveSession(db, token) : null;
          const key = req.headers['idempotency-key'];
          const cookieOptions = {
            path: '/',
            httpOnly: true,
            sameSite: 'lax' as const,
            secure: process.env.COOKIE_SECURE === 'true',
          };
          return {
            db,
            actor: session?.actor ?? null,
            sessionId: session?.sessionId,
            idempotencyKey: typeof key === 'string' ? key : undefined,
            checkLoginRateLimit: async () => {
              const limit = await loginLimit(req);
              if (!limit.isAllowed && limit.isExceeded) {
                res.header('Retry-After', limit.ttlInSeconds);
                throw new TRPCError({
                  code: 'TOO_MANY_REQUESTS',
                  message: '登录尝试过于频繁，请稍后重试',
                });
              }
            },
            setSession: (value) => {
              res.setCookie(SESSION_COOKIE, value, {
                ...cookieOptions,
                maxAge: SESSION_SECONDS,
              });
            },
            clearSession: () => {
              res.clearCookie(SESSION_COOKIE, cookieOptions);
            },
          };
        },
      },
    });
  });
  return server;
}
