import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { TestProject } from 'vitest/node';
import { testDatabaseKey } from '../src/core/agent/flags.js';
import { createDb } from '../src/core/db.js';
import { appSettings } from '../src/core/schema.js';

export default async function setup(project: TestProject) {
  const ownerUrl = new URL(
    project.config.env.DATABASE_URL ??
      'postgres://teamhub_owner:dev@localhost:54329/teamhub',
  );
  const templateName = `teamhub_test_template_${randomUUID().replaceAll('-', '')}`;
  const admin = createDb(ownerUrl.toString());
  let templateCreated = false;
  const cleanup = async () => {
    try {
      if (templateCreated) {
        await admin.$client.query(`DROP DATABASE "${templateName}"`);
      }
    } finally {
      await admin.$client.end();
    }
  };

  try {
    await admin.$client.query(`CREATE DATABASE "${templateName}"`);
    templateCreated = true;
    ownerUrl.pathname = `/${templateName}`;
    const template = createDb(ownerUrl.toString());
    try {
      await migrate(template, {
        migrationsFolder: fileURLToPath(
          new URL('../migrations', import.meta.url),
        ),
      });
      await template
        .insert(appSettings)
        .values({ key: testDatabaseKey, value: 'true' });
      // 迁移不保存登录密码；仅为本地集成测试初始化尚未设置密码的账号。
      // 已有账号的密码保持原样，可用 TEST_DATABASE_APP_PASSWORD 匹配。
      const appPassword =
        process.env.TEST_DATABASE_APP_PASSWORD ?? 'teamhub-test-only';
      const passwordSetup = await template.$client.query<{ statement: string }>(
        `SELECT format('ALTER ROLE teamhub_app PASSWORD %L', $1::text) AS statement
         FROM pg_authid WHERE rolname = 'teamhub_app' AND rolpassword IS NULL`,
        [appPassword],
      );
      if (passwordSetup.rows[0]) {
        await template.$client.query(passwordSetup.rows[0].statement);
      }
      project.provide('appDatabasePassword', appPassword);
      const agentPassword =
        process.env.TEST_DATABASE_AGENT_PASSWORD ?? 'teamhub-agent-test-only';
      const agentPasswordSetup = await template.$client.query<{
        statement: string;
      }>(
        `SELECT format('ALTER ROLE teamhub_agent PASSWORD %L', $1::text) AS statement
         FROM pg_authid WHERE rolname = 'teamhub_agent' AND rolpassword IS NULL`,
        [agentPassword],
      );
      if (agentPasswordSetup.rows[0]) {
        await template.$client.query(agentPasswordSetup.rows[0].statement);
      }
      project.provide('agentDatabasePassword', agentPassword);
    } finally {
      await template.$client.end();
    }
    project.provide('templateDatabaseUrl', ownerUrl.toString());
    return cleanup;
  } catch (error) {
    await cleanup();
    throw error;
  }
}
