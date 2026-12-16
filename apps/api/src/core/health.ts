import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Db } from './db.js';

export function registerHealth(server: FastifyInstance, db: Db) {
  server.get('/health', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      await db.execute(sql`select 1`);
      return { status: 'ok' };
    } catch {
      return reply.code(503).send({ status: 'unavailable' });
    }
  });
}
