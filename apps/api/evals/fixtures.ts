import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { eq, getTableColumns } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { PgTable } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { testDatabaseKey } from '../src/core/agent/flags.js';
import { agentRuns } from '../src/core/agent/schema.js';
import { addDays, todayInShanghai, weekStart } from '../src/core/calendar.js';
import { createDb, type Db } from '../src/core/db.js';
import { appSettings } from '../src/core/schema.js';
import { alerts } from '../src/modules/alerts/schema.js';
import { assets } from '../src/modules/assets/schema.js';
import { userRoles } from '../src/modules/auth/schema.js';
import { baselineVersions } from '../src/modules/baselines/schema.js';
import { capabilities } from '../src/modules/capabilities/schema.js';
import {
  acceptanceConditions,
  acceptanceConditionVersions,
} from '../src/modules/conditions/schema.js';
import { dependencies } from '../src/modules/dependencies/schema.js';
import { intakeAssessments } from '../src/modules/intake/schema.js';
import { memos } from '../src/modules/memos/schema.js';
import {
  groups,
  users,
  userUnavailability,
} from '../src/modules/org/schema.js';
import { weeklyPlanItems } from '../src/modules/plans/schema.js';
import { workRecords } from '../src/modules/records/schema.js';
import { riskItemLinks, riskItems } from '../src/modules/risks/schema.js';
import {
  products,
  scopeMembers,
  scopes,
} from '../src/modules/scopes/schema.js';
import { agentSuggestions } from '../src/modules/suggestions/schema.js';
import { workItems } from '../src/modules/workitems/schema.js';

// 顺序遵循外键；fixture 只接受这些业务表的行，不接受 SQL 或导入文件。
const tables: Record<string, PgTable> = {
  groups,
  users,
  userUnavailability,
  userRoles,
  products,
  scopes,
  scopeMembers,
  baselineVersions,
  workItems,
  // 当前版本的反向外键延迟到事务提交时检查。
  acceptanceConditions,
  acceptanceConditionVersions,
  dependencies,
  riskItems,
  riskItemLinks,
  workRecords,
  weeklyPlanItems,
  capabilities,
  assets,
  intakeAssessments,
  memos,
  agentRuns,
  alerts,
  agentSuggestions,
};
const fixtureSchema = z.record(
  z.string(),
  z.array(z.record(z.string(), z.unknown())),
);
const migrationsFolder = fileURLToPath(
  new URL('../migrations', import.meta.url),
);

function resolveDateValues(value: unknown, today: string): unknown {
  if (Array.isArray(value))
    return value.map((item) => resolveDateValues(item, today));
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        resolveDateValues(item, today),
      ]),
    );
  if (typeof value !== 'string') return value;
  if (value === '@today') return today;
  const token = /^@(day|workday)([+-]\d+)$/.exec(value);
  if (!token || token[0] !== value) return value;
  const offset = Number(token[2]);
  if (token[1] === 'day' || offset === 0) return addDays(today, offset);

  // 默认工作周周日到周四。周末向前数时从周四之后开始，
  // 向后数时从下个周日之前开始。
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
  const start = weekday < 5 ? weekday : offset > 0 ? 4 : 5;
  const target = start + offset;
  const withinWeek = ((target % 5) + 5) % 5;
  return addDays(weekStart(today), Math.floor(target / 5) * 7 + withinWeek);
}

export function resolveRelativeDates(value: unknown, now = new Date()) {
  return resolveDateValues(value, todayInShanghai(now));
}

export async function readFixture(path: string) {
  const fixture = fixtureSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  if (Object.keys(fixture).some((name) => !Object.hasOwn(tables, name)))
    throw new Error('评测 fixture 含未知的表');
  return fixture;
}

export async function seedFixture(db: Db, path: string, now = new Date()) {
  const fixture = await readFixture(path);
  const today = todayInShanghai(now);
  await db.transaction(async (tx) => {
    const groupLeaders: { groupId: string; leaderId: string }[] = [];
    for (const [name, table] of Object.entries(tables)) {
      const rows = fixture[name];
      if (!rows?.length) continue;
      const columns = getTableColumns(table);
      const values = rows.map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([key, raw]) => {
            if (!Object.hasOwn(columns, key))
              throw new Error('评测 fixture 含未知的列');
            const value = resolveDateValues(raw, today);
            if (value !== null && columns[key]?.dataType === 'date') {
              const timestamp =
                typeof raw === 'string' &&
                typeof value === 'string' &&
                value !== raw
                  ? `${value}T00:00:00+08:00`
                  : value;
              return [
                key,
                new Date(z.iso.datetime({ offset: true }).parse(timestamp)),
              ];
            }
            return [key, value];
          }),
        ),
      );
      if (table === groups) {
        // 小组和用户互相引用，等用户写入后再设置组长。
        for (const group of values) {
          if (group.leaderId == null) continue;
          const groupId = z
            .string()
            .parse(group.id === undefined ? randomUUID() : group.id);
          groupLeaders.push({
            groupId,
            leaderId: z.string().parse(group.leaderId),
          });
          group.id = groupId;
          delete group.leaderId;
        }
      }
      if (table === agentSuggestions) {
        const rejected = [];
        for (const row of values) {
          if (row.status !== 'rejected') continue;
          rejected.push({
            id: z.uuid().parse(row.id),
            decidedBy: z.uuid().parse(row.decidedBy),
            decidedAt: z.date().parse(row.decidedAt),
            reason: z.string().min(1).parse(row.reason),
          });
          // 新建议必须先以待审状态入库，再补上虚构的人工驳回决定。
          row.status = 'pending';
          delete row.decidedBy;
          delete row.decidedAt;
          delete row.reason;
        }
        await tx.insert(table).values(values);
        for (const { id, ...decision } of rejected)
          await tx
            .update(agentSuggestions)
            .set({ ...decision, status: 'rejected', version: 2 })
            .where(eq(agentSuggestions.id, id));
        continue;
      }
      await tx.insert(table).values(values);
    }
    for (const { groupId, leaderId } of groupLeaders)
      await tx.update(groups).set({ leaderId }).where(eq(groups.id, groupId));
    await tx
      .update(appSettings)
      .set({ value: 'true' })
      .where(eq(appSettings.key, 'ai_enabled'));
  });
}

export async function withFixtureDb<T>(
  path: string,
  run: (db: Db) => Promise<T>,
  now = new Date(),
) {
  // CLI 的虚构样例只使用本机开发库。
  const adminUrl = 'postgres://teamhub_owner:dev@localhost:54329/teamhub';
  const name = `teamhub_eval_${randomUUID().replaceAll('-', '')}`;
  async function maintenance(statement: string) {
    // CLI 的维护连接只在执行建库或删库语句时占用一个连接。
    const admin = createDb(adminUrl, 1);
    try {
      await admin.$client.query(statement);
    } finally {
      await admin.$client.end();
    }
  }
  await maintenance(`CREATE DATABASE "${name}"`);
  try {
    const url = new URL(adminUrl);
    url.pathname = `/${name}`;
    const db = createDb(url.toString(), 1);
    try {
      await migrate(db, { migrationsFolder });
      await db
        .insert(appSettings)
        .values({ key: testDatabaseKey, value: 'true' });
      await seedFixture(db, path, now);
      return await run(db);
    } finally {
      await db.$client.end();
    }
  } finally {
    await maintenance(`DROP DATABASE "${name}"`);
  }
}
