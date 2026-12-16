import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { appRouter } from '../../router.js';
import { resolveSession, SESSION_COOKIE } from '../auth/service.js';
import { download } from './service.js';

export function registerFileRoutes(app: FastifyInstance, db: Db) {
  app.get('/attachments/:id', async (req, reply) => {
    const deny = () =>
      reply.code(403).send({
        code: 'FORBIDDEN',
        appCode: 'INACCESSIBLE',
        message: '无权访问或对象不存在',
      });
    const parsed = z.object({ id: z.uuid() }).safeParse(req.params);
    if (!parsed.success) return deny();
    const token = req.cookies[SESSION_COOKIE];
    const session = token ? await resolveSession(db, token) : null;
    if (!session) return deny();
    try {
      // 复用 authedProcedure 的在职、首次改密和管理员两步验证门禁。
      await appRouter.createCaller({ db, actor: session.actor }).auth.me();
      const file = await download(db, session.actor, parsed.data.id);
      return reply
        .header('Cache-Control', 'no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .header(
          'Content-Disposition',
          `attachment; filename="oa-export.json"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
        )
        .type(file.mime)
        .send(file.data);
    } catch (error) {
      if (
        error instanceof AppError ||
        (error instanceof Error &&
          'code' in error &&
          ['FORBIDDEN', 'UNAUTHORIZED'].includes(String(error.code)))
      )
        return deny();
      throw error;
    }
  });
}
