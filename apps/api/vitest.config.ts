import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: ['./tests/global-setup.ts'],
    // 集成测试共享本地 PostgreSQL；限制并行文件，为连接和建删库的检查点留出余量。
    maxWorkers: Math.min(16, availableParallelism()),
    // 集成测试单独跑多在 1–4 秒，全量并发下常被拉长到 5 秒以上；默认 5 秒在本机反复误报超时。
    testTimeout: 15_000,
    env: {
      DATABASE_URL:
        process.env.DATABASE_URL ??
        'postgres://teamhub_owner:dev@localhost:54329/teamhub',
    },
  },
});
