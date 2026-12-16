import { createDb } from './core/db.js';
import { buildServer } from './core/http.js';

const db = createDb(
  process.env.DATABASE_URL ??
    'postgres://teamhub_app:dev@localhost:54329/teamhub',
);
const server = buildServer(db);
server.addHook('onClose', async () => {
  await db.$client.end();
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close().catch(() => {
      process.exitCode = 1;
    });
  });
}
try {
  await server.listen({
    host: process.env.HOST ?? '127.0.0.1',
    port: Number(process.env.PORT ?? 3000),
  });
} catch {
  console.error('服务启动失败，请检查配置');
  await server.close();
  process.exitCode = 1;
}
