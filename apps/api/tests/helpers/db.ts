import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, inject } from 'vitest';
import { createDb, type Db } from '../../src/core/db.js';

declare module 'vitest' {
  interface ProvidedContext {
    templateDatabaseUrl: string;
    appDatabasePassword: string;
    agentDatabasePassword: string;
  }
}

let app: Db;
let owner: Db;
let agent: Db;
let databaseCreated = false;
const databaseName = `teamhub_test_${randomUUID().replaceAll('-', '')}`;

function connect(url: string): Db {
  const db = createDb(url);
  const execute = db.execute.bind(db);
  db.execute = <TRow extends Record<string, unknown> = Record<string, unknown>>(
    input: Parameters<Db['execute']>[0],
  ) => {
    const query = execute<TRow>(input);
    const run = query.execute.bind(query);
    // Drizzle 把 PostgreSQL 错误放在 cause；保留 brief 对数据库错误文本的断言。
    query.execute = async () => {
      try {
        return await run();
      } catch (error) {
        if (error instanceof Error && error.cause instanceof Error) {
          throw error.cause;
        }
        throw error;
      }
    };
    return query;
  };
  return db;
}

beforeAll(async () => {
  const url = new URL(inject('templateDatabaseUrl'));
  const templateName = url.pathname.slice(1);
  url.pathname = '/postgres';
  const admin = createDb(url.toString());
  try {
    await admin.$client.query(
      `CREATE DATABASE "${databaseName}" TEMPLATE "${templateName}"`,
    );
    databaseCreated = true;
  } finally {
    await admin.$client.end();
  }
  url.pathname = `/${databaseName}`;
  owner = connect(url.toString());
  url.username = 'teamhub_app';
  url.password = inject('appDatabasePassword');
  app = connect(url.toString());
  url.username = 'teamhub_agent';
  url.password = inject('agentDatabasePassword');
  agent = connect(url.toString());
}, 60_000);

afterAll(async () => {
  await Promise.all([
    app?.$client.end(),
    owner?.$client.end(),
    agent?.$client.end(),
  ]);
  const url = new URL(inject('templateDatabaseUrl'));
  url.pathname = '/postgres';
  const admin = createDb(url.toString());
  try {
    if (databaseCreated) {
      await admin.$client.query(`DROP DATABASE "${databaseName}"`);
    }
  } finally {
    await admin.$client.end();
  }
}, 60_000);

export function testDb(): Db {
  return app;
}

export function ownerDb(): Db {
  return owner;
}

export function testAgentDb(): Db {
  return agent;
}
