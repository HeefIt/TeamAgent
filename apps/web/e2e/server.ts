import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hash } from '@node-rs/argon2';
import { and, eq, notInArray } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createServer } from 'vite';
import { testDatabaseKey } from '../../api/src/core/agent/flags.js';
import { processAgentQueue } from '../../api/src/core/agent/queue.js';
import { agentJobs } from '../../api/src/core/agent/schema.js';
import { createDb } from '../../api/src/core/db.js';
import { buildServer } from '../../api/src/core/http.js';
import type { LlmClient } from '../../api/src/core/llm.js';
import { appSettings, notifications } from '../../api/src/core/schema.js';
import { sessions, userRoles } from '../../api/src/modules/auth/schema.js';
import { tokenHash } from '../../api/src/modules/auth/service.js';
import { groups, users } from '../../api/src/modules/org/schema.js';
import { workRecords } from '../../api/src/modules/records/schema.js';
import { seedAiSummary } from './ai-summary-fixture.js';
import { registerAlertsFixture } from './alerts-fixture.js';
import { seedAssets } from './assets-fixture.js';
import { seedBusinessDraft } from './intake-fixture.js';
import { seedM1 } from './m1-fixture.js';
import {
  registerMaSteps,
  seedMaCalendar,
  seedMaCandidates,
} from './ma-fixture.js';
import { apiOrigin, apiPort, webPort } from './origin.js';
import { registerQaFixture } from './qa-fixture.js';
import { seedQuadrant } from './quadrant-fixture.js';
import {
  registerRecordAssistFixture,
  seedRecordAssistMember,
} from './record-assist-fixture.js';
import { registerRiskAssistFixture } from './risk-assist-fixture.js';
import { icpSessions, planSessions, recordSessions, seed } from './seed.js';
import { seedSuggestions } from './suggestions-fixture.js';

// 隔离脚本只传临时容器的本机端口与一次性密码，绝不消费 DATABASE_URL。
const adminUrl = new URL('postgres://teamhub_owner@127.0.0.1/postgres');
const port = process.env.TEAMHUB_E2E_PORT;
const password = process.env.TEAMHUB_E2E_PASSWORD;
if (port !== undefined || password !== undefined) {
  if (!port || !/^\d{4,5}$/.test(port) || Number(port) > 65535 || !password)
    throw new Error('隔离测试库参数不完整');
  adminUrl.port = port;
  adminUrl.password = password;
} else {
  // 保留原本地 compose 启动方式。
  adminUrl.port = '54329';
  adminUrl.password = 'dev';
}
const admin = createDb(adminUrl.toString());
const attachmentRoot = await mkdtemp(join(tmpdir(), 'teamhub-e2e-'));
process.env.ATTACHMENTS_DIR = attachmentRoot;
process.env.AI_EXTERNAL_ENABLED = 'false';
process.env.AI_REAL_DATA_ALLOWED = 'false';
const databaseName = `teamhub_e2e_${randomUUID().replaceAll('-', '')}`;
const testUrl = new URL(adminUrl);
testUrl.pathname = `/${databaseName}`;
let created = false;
const owner = createDb(testUrl.toString());
const appUrl = new URL(testUrl);
appUrl.searchParams.set('options', '-c role=teamhub_app');
const app = createDb(appUrl.toString());
const agentUrl = new URL(testUrl);
agentUrl.searchParams.set('options', '-c role=teamhub_agent');
const agent = createDb(agentUrl.toString());
const api = buildServer(app);

let pendingMaQueue: Promise<number> = Promise.resolve(0);
function runMaQueue(llm: LlmClient, jobIds: string[]) {
  if (!jobIds.length) return Promise.resolve(0);
  // 测试页面超时后，先等上次请求收尾，再切换本进程的外发测试开关。
  const run = pendingMaQueue
    .catch(() => 0)
    .then(async () => {
      await owner.$client.query('ANALYZE');
      return owner.transaction(async (tx) => {
        // 保留其他用例的任务，真实 worker 通过 SKIP LOCKED 领取当前步骤的任务。
        // 持锁期间其他步骤不能修改排队中的任务。
        await tx
          .select({ id: agentJobs.id })
          .from(agentJobs)
          .where(
            and(
              eq(agentJobs.status, 'queued'),
              notInArray(agentJobs.id, jobIds),
            ),
          )
          .for('update');
        const previous = process.env.AI_EXTERNAL_ENABLED;
        try {
          process.env.AI_EXTERNAL_ENABLED = 'true';
          const now = new Date();
          const results = await Promise.allSettled(
            Array.from({ length: Math.min(3, jobIds.length) }, () =>
              processAgentQueue(app, agent, llm, now),
            ),
          );
          return results.reduce((processed, result) => {
            if (result.status === 'rejected') throw result.reason;
            return processed + result.value;
          }, 0);
        } finally {
          if (previous === undefined) delete process.env.AI_EXTERNAL_ENABLED;
          else process.env.AI_EXTERNAL_ENABLED = previous;
        }
      });
    });
  pendingMaQueue = run;
  return run;
}
registerMaSteps(api, app, agent, runMaQueue);
registerRecordAssistFixture(api, app, agent);
registerRiskAssistFixture(api, app, agent, runMaQueue);
registerAlertsFixture(api, app);
// 普通 E2E 始终使用空值，避免本机环境或 .env 影响测试结果。
process.env.VITE_ICP_RECORD = '';
const vite = await createServer({
  configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
  server: {
    strictPort: true,
    port: webPort,
    proxy: {
      '/api': {
        target: apiOrigin,
        rewrite: (path) => path.replace(/^\/api/, ''),
      },
    },
  },
});
let stopping: Promise<void> | undefined;
let cleaning: Promise<void> | undefined;
function cleanupDatabase() {
  cleaning ??= (async () => {
    await Promise.all([
      app.$client.end(),
      agent.$client.end(),
      owner.$client.end(),
    ]);
    try {
      if (created) await admin.$client.query(`DROP DATABASE "${databaseName}"`);
    } finally {
      await admin.$client.end();
      await rm(attachmentRoot, { recursive: true, force: true });
    }
  })();
  return cleaning;
}
// 仅存在于 E2E 进程，由 globalTeardown 在强制结束进程前清理本次专用库。
api.post('/__e2e/cleanup', async (request, reply) => {
  if (request.headers['x-teamhub-csrf'] !== '1') {
    return reply.code(403).send({ ok: false });
  }
  await cleanupDatabase();
  return { ok: true };
});
function stop() {
  stopping ??= (async () => {
    await vite.close();
    await api.close();
    await cleanupDatabase();
  })();
  return stopping;
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    stop().catch(() => {
      console.error('测试服务清理失败');
      process.exitCode = 1;
    });
  });
}
try {
  await admin.$client.query(`CREATE DATABASE "${databaseName}"`);
  created = true;
  await migrate(owner, {
    migrationsFolder: fileURLToPath(
      new URL('../../api/migrations', import.meta.url),
    ),
  });
  await owner
    .insert(appSettings)
    .values({ key: testDatabaseKey, value: 'true' });
  const seededSessions: Record<string, string> = {
    ...recordSessions,
    ...icpSessions,
  };
  for (const [name, account] of Object.entries(seed)) {
    const [user] = await owner
      .insert(users)
      .values({
        loginName: account.login,
        displayName: name === 'member' ? '初次登录成员' : '测试成员',
        passwordHash: await hash(
          'oneTimePassword' in account
            ? account.oneTimePassword
            : account.password,
          { algorithm: 2 },
        ),
        mustChangePassword: 'oneTimePassword' in account,
        totpSecret: 'secret' in account ? account.secret : null,
      })
      .returning({ id: users.id });
    if (!user) throw new Error('测试账号初始化失败');
    if (name === 'admin' || name === 'setupAdmin' || name === 'icpSetupAdmin') {
      await owner.insert(userRoles).values({ userId: user.id, role: 'admin' });
    }
    const sessionToken = seededSessions[name];
    if (sessionToken) {
      await owner.insert(sessions).values({
        userId: user.id,
        tokenHash: tokenHash(sessionToken),
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60_000),
      });
    }
    if (name === 'other') {
      await owner.insert(notifications).values({
        recipientId: user.id,
        kind: 'about_data_updated',
        title: 'AI 与数据说明已更新（第 2 版）',
        objectType: 'about_data',
        objectId: null,
        dedupeKey: 'about_data:v2',
      });
      await owner.insert(workRecords).values(
        [
          ['虚构截止前周五记录', '2026-11-13T21:00:00+08:00'],
          ['虚构截止时刻记录', '2026-11-15T08:30:00+08:00'],
          ['虚构截止后周日记录', '2026-11-15T09:00:00+08:00'],
        ].map(([doneText, submittedAt]) => ({
          ownerId: user.id,
          createdBy: user.id,
          updatedBy: user.id,
          workDate: '2026-11-12',
          doneText: doneText as string,
          submittedAt: new Date(submittedAt as string),
        })),
      );
    }
  }
  // 周计划场景使用普通成员及其直属组长，不额外消费登录接口的限流次数。
  const [planLeader] = await owner
    .insert(users)
    .values({
      loginName: 'fictional-plan-leader',
      displayName: '虚构计划组长',
      mustChangePassword: false,
    })
    .returning({ id: users.id });
  if (!planLeader) throw new Error('未创建周计划组长');
  const [planGroup] = await owner
    .insert(groups)
    .values({
      name: '虚构计划小组',
      leaderId: planLeader.id,
    })
    .returning({ id: groups.id });
  if (!planGroup) throw new Error('未创建周计划小组');
  const [planOwner] = await owner
    .insert(users)
    .values({
      loginName: 'fictional-plan-owner',
      displayName: '虚构计划成员',
      mustChangePassword: false,
      groupId: planGroup.id,
    })
    .returning({ id: users.id });
  if (!planOwner) throw new Error('未创建周计划成员');
  await owner.insert(sessions).values([
    {
      userId: planLeader.id,
      tokenHash: tokenHash(planSessions.leader),
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60_000),
    },
    {
      userId: planOwner.id,
      tokenHash: tokenHash(planSessions.owner),
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60_000),
    },
  ]);
  // 确保账号超过一页，新增账号不能依赖随机 UUID 恰好出现在首页。
  await owner.insert(users).values(
    Array.from({ length: 21 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      loginName: `fictional-pagination-${index + 1}`,
      displayName: `虚构分页成员${index + 1}`,
    })),
  );
  await owner.insert(users).values({
    loginName: 'fictional-departed',
    displayName: '虚构已离职成员',
    status: 'departed',
  });
  const result = await owner.$client.query<{ id: string }>(
    'select id from users where login_name = $1',
    [seed.admin.login],
  );
  const adminId = result.rows[0]?.id;
  if (!adminId) throw new Error('缺少合成管理员');
  registerQaFixture(api, app, agent, adminId);
  // FakeLlm 草稿在 OA 导入场景建批次前生成，沿用 worker 的外发门禁。
  await seedBusinessDraft(app, adminId, runMaQueue);
  await seedQuadrant(app, agent);
  await seedM1(app, adminId);
  await seedSuggestions(app);
  await seedAssets(app);
  await seedAiSummary(app);
  await seedMaCandidates(app, agent);
  await seedMaCalendar(app);
  await seedRecordAssistMember(owner);
  await api.listen({ host: '127.0.0.1', port: apiPort });
  await vite.listen();
} catch {
  console.error('测试服务启动失败');
  await stop();
  process.exitCode = 1;
}
