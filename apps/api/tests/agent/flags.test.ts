import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import {
  aiEnabled,
  externalCallAllowed,
  externalExcludedScopeIds,
} from '../../src/core/agent/flags.js';
import type { Actor } from '../../src/core/authz.js';
import { appSettings, auditEvents } from '../../src/core/schema.js';
import { getSetting } from '../../src/core/settings.js';
import { attachments, importBatches } from '../../src/modules/files/schema.js';
import { runImport } from '../../src/modules/importer/run.js';
import { scopes } from '../../src/modules/scopes/schema.js';
import { callerFor } from '../helpers/caller.js';
import { ownerDb, testDb } from '../helpers/db.js';
import { makeProject, makeRelease, makeUser } from '../helpers/factory.js';

const db = () => testDb();
let admin: Actor;
let manager: Actor;
let root: Actor;
let temp: string;
beforeAll(async () => {
  // 在任何测试重置之前检查实际迁移值，不能用测试初始化掩盖错误的默认值。
  expect(await getSetting(db(), 'ai_enabled')).toBe('false');
  for (const feature of [
    'daily_summary',
    'weekly_summary',
    'capability_mining',
    'intake',
    'next_day',
  ]) {
    expect(await getSetting(db(), `ai_feature_${feature}`)).toBe('true');
  }
});
beforeEach(async () => {
  await ownerDb().execute(sql`truncate users cascade`);
  await db()
    .update(appSettings)
    .set({ value: 'false' })
    .where(eq(appSettings.key, 'ai_enabled'));
  await db()
    .update(appSettings)
    .set({ value: 'true' })
    .where(eq(appSettings.key, 'ai_feature_intake'));
  admin = await makeUser(db(), {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  });
  manager = await makeUser(db(), {
    roles: ['team_manager'],
    mustChangePassword: false,
  });
  root = await makeUser(db(), { mustChangePassword: false });
  temp = await mkdtemp(join(tmpdir(), 'teamhub-ai-flags-'));
  vi.stubEnv('ATTACHMENTS_DIR', join(temp, 'attachments'));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  if (temp) await rm(temp, { recursive: true, force: true });
});

async function insertImportBatch(isSynthetic?: boolean) {
  const [attachment] = await db()
    .insert(attachments)
    .values({
      storageKey: randomUUID(),
      filename: 'fiction.json',
      mime: 'application/json',
      size: 2,
      sha256: 'fictional-hash',
      uploadedBy: admin.userId,
    })
    .returning();
  if (!attachment) throw new Error('缺少测试附件');
  await db()
    .insert(importBatches)
    .values({
      attachmentId: attachment.id,
      sourceFileSha256: randomUUID(),
      mappingSha256: randomUUID(),
      counts: {},
      perOwner: {},
      anomalies: [],
      rowStates: {},
      createdBy: admin.userId,
      ...(isSynthetic === undefined ? {} : { isSynthetic }),
    });
}

test('external calls need AI_EXTERNAL_ENABLED', async () => {
  for (const env of [
    {},
    { AI_EXTERNAL_ENABLED: 'false' },
    { AI_EXTERNAL_ENABLED: 'TRUE', AI_REAL_DATA_ALLOWED: 'true' },
  ]) {
    expect(await externalCallAllowed(db(), env)).toEqual({
      ok: false,
      reason: 'external_disabled',
    });
  }
});

test('an unmarked database with no imports requires explicit real-data approval', async () => {
  const [marker] = await ownerDb()
    .delete(appSettings)
    .where(eq(appSettings.key, 'ai_test_database'))
    .returning();
  try {
    expect(await db().select().from(importBatches)).toHaveLength(0);
    const env = { AI_EXTERNAL_ENABLED: 'true' };
    expect(await externalCallAllowed(db(), env)).toEqual({
      ok: false,
      reason: 'real_data_locked',
    });
    expect(
      await externalCallAllowed(db(), { ...env, AI_REAL_DATA_ALLOWED: 'true' }),
    ).toEqual({ ok: true });
    await insertImportBatch(true);
    expect(await externalCallAllowed(db(), env)).toEqual({
      ok: false,
      reason: 'real_data_locked',
    });
  } finally {
    if (marker) await ownerDb().insert(appSettings).values(marker);
  }
});

test('a non-synthetic import batch locks even a marked test database until AI_REAL_DATA_ALLOWED', async () => {
  expect(await getSetting(db(), 'ai_test_database')).toBe('true');
  await insertImportBatch(false);
  expect(
    await externalCallAllowed(db(), { AI_EXTERNAL_ENABLED: 'true' }),
  ).toEqual({ ok: false, reason: 'real_data_locked' });
  expect(
    await externalCallAllowed(db(), {
      AI_EXTERNAL_ENABLED: 'true',
      AI_REAL_DATA_ALLOWED: 'true',
    }),
  ).toEqual({ ok: true });
});

test('a marked test database permits empty and synthetic-only import histories', async () => {
  expect(await getSetting(db(), 'ai_test_database')).toBe('true');
  expect(
    await externalCallAllowed(db(), { AI_EXTERNAL_ENABLED: 'true' }),
  ).toEqual({ ok: true });
  await insertImportBatch(true);
  expect(
    await externalCallAllowed(db(), { AI_EXTERNAL_ENABLED: 'true' }),
  ).toEqual({ ok: true });
  await insertImportBatch();
  expect(
    await externalCallAllowed(db(), {
      AI_EXTERNAL_ENABLED: 'true',
      AI_REAL_DATA_ALLOWED: 'TRUE',
    }),
  ).toEqual({ ok: false, reason: 'real_data_locked' });
});

test('import without --synthetic records a real batch', async () => {
  const file = fileURLToPath(
    new URL('../fixtures/oa-sample.json', import.meta.url),
  );
  const mapping = {
    defaultRootOwner: admin.userId,
    roots: {},
    isSynthetic: false,
  };
  await runImport(db(), { file, mapping, actor: admin, dryRun: false });
  expect(
    await db()
      .select({ synthetic: importBatches.isSynthetic })
      .from(importBatches),
  ).toEqual([{ synthetic: false }]);
  await runImport(db(), {
    file,
    mapping,
    actor: admin,
    dryRun: false,
    synthetic: true,
  });
  const batches = await db().select().from(importBatches);
  expect(batches).toHaveLength(2);
  expect(batches.map((b) => b.isSynthetic).sort()).toEqual([false, true]);
  await runImport(db(), {
    file,
    mapping,
    actor: admin,
    dryRun: false,
    synthetic: true,
  });
  expect(await db().select().from(importBatches)).toHaveLength(2);
  expect(
    await externalCallAllowed(db(), { AI_EXTERNAL_ENABLED: 'true' }),
  ).toEqual({ ok: false, reason: 'real_data_locked' });
  const audit = await db()
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.action, 'import.oa'));
  expect(
    audit.map((e) => (e.after as { isSynthetic: boolean }).isSynthetic).sort(),
  ).toEqual([false, true]);
});

test.each([false, true])(
  'CLI --synthetic=%s persists the explicit classification',
  async (synthetic) => {
    const mappingFile = join(temp, 'mapping.yaml');
    await writeFile(
      mappingFile,
      `defaultRootOwner: ${admin.userId}\nisSynthetic: ${synthetic}\n`,
    );
    await promisify(execFile)(
      process.execPath,
      [
        '--import',
        'tsx',
        'src/cli/import-oa.ts',
        '--file',
        fileURLToPath(new URL('../fixtures/oa-sample.json', import.meta.url)),
        '--mapping',
        mappingFile,
        ...(synthetic ? ['--synthetic'] : []),
      ],
      {
        env: {
          ...process.env,
          DATABASE_URL: db().$client.options.connectionString,
        },
      },
    );
    expect(
      await db()
        .select({ synthetic: importBatches.isSynthetic })
        .from(importBatches),
    ).toEqual([{ synthetic }]);
  },
);

test('ai is disabled by default; a feature switch can turn one feature off', async () => {
  expect(await getSetting(db(), 'ai_enabled')).toBe('false');
  for (const feature of [
    'daily_summary',
    'weekly_summary',
    'capability_mining',
    'intake',
    'next_day',
  ] as const) {
    expect(await getSetting(db(), `ai_feature_${feature}`)).toBe('true');
    expect(await aiEnabled(db(), feature)).toBe(false);
  }
  await db()
    .update(appSettings)
    .set({ value: 'true' })
    .where(eq(appSettings.key, 'ai_enabled'));
  expect(await aiEnabled(db(), 'intake')).toBe(true);
  await db()
    .update(appSettings)
    .set({ value: 'false' })
    .where(eq(appSettings.key, 'ai_feature_intake'));
  expect(await aiEnabled(db(), 'intake')).toBe(false);
  expect(await aiEnabled(db(), 'daily_summary')).toBe(true);
  for (const [key, value] of Object.entries({
    summary_time: '08:30',
    weekly_summary_time: '17:00',
    next_day_time: '08:00',
    review_cycle_days: '180',
    mining_time: '09:00',
  }))
    expect(await getSetting(db(), key)).toBe(value);
});

test('only admins change AI settings', async () => {
  const caller = callerFor(db(), admin, 'ai-setting-on');
  const settings = await caller.admin.aiSettings.get();
  const before = settings.find((s) => s.key === 'ai_enabled');
  expect(before).toBeDefined();
  const input = {
    key: 'ai_enabled' as const,
    value: 'true',
    version: before?.version ?? 0,
  };
  await expect(
    callerFor(db(), manager).admin.aiSettings.set(input),
  ).rejects.toMatchObject({
    code: 'FORBIDDEN',
    cause: { code: 'INACCESSIBLE' },
  });
  await expect(
    callerFor(db(), manager).admin.aiSettings.get(),
  ).rejects.toMatchObject({
    code: 'FORBIDDEN',
    cause: { code: 'INACCESSIBLE' },
  });
  const after = await caller.admin.aiSettings.set(input);
  expect(after).toMatchObject({
    key: 'ai_enabled',
    value: 'true',
    version: input.version + 1,
  });
  expect(await caller.admin.aiSettings.set(input)).toEqual(after);
  await expect(
    callerFor(db(), admin).admin.aiSettings.set({ ...input, value: 'false' }),
  ).rejects.toMatchObject({ cause: { code: 'STALE_VERSION' } });
  const events = await db()
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.action, 'admin.aiSettings.set'));
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    actorId: admin.userId,
    actingAs: 'admin',
    before: { value: 'false' },
    after: { value: 'true' },
  });
});

test('AI settings reject invalid values and unrelated settings', async () => {
  const caller = callerFor(db(), admin);
  for (const input of [
    { key: 'ai_enabled', value: 'yes' },
    { key: 'weekly_summary_time', value: '24:00' },
    { key: 'review_cycle_days', value: '0' },
    { key: 'review_cycle_days', value: '1.5' },
  ] as const) {
    await expect(
      caller.admin.aiSettings.set({ ...input, version: 1 }),
    ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  }
  expect(
    (await caller.admin.aiSettings.get()).some(
      (s) => s.key === 'work_hours_start',
    ),
  ).toBe(false);
  const before = (await caller.admin.aiSettings.get()).find(
    (s) => s.key === 'mining_time',
  );
  expect(
    await caller.admin.aiSettings.set({
      key: 'mining_time',
      value: '10:15',
      version: before?.version ?? 0,
    }),
  ).toMatchObject({ value: '10:15' });
  // 还原本测试改变的时间，其他测试检查迁移默认值。
  await db()
    .update(appSettings)
    .set({ value: '09:00' })
    .where(eq(appSettings.key, 'mining_time'));
});

test('administrators can inspect the guard but cannot edit the test database marker', async () => {
  const caller = callerFor(db(), admin);
  vi.stubEnv('AI_REAL_DATA_ALLOWED', 'false');
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
  await insertImportBatch(false);
  expect(await caller.admin.aiSettings.runtime()).toEqual({
    external: { ok: false, reason: 'real_data_locked' },
    isTestDatabase: true,
    hasRealImportBatch: true,
    realDataAllowed: false,
  });
  expect(
    (await caller.admin.aiSettings.get()).map((row) => row.key),
  ).not.toContain('ai_test_database');
  const input = { key: 'ai_test_database', value: 'false', version: 1 };
  await expect(caller.admin.aiSettings.set(input)).rejects.toMatchObject({
    cause: { code: 'VALIDATION' },
  });
  await expect(caller.org.setSetting(input)).rejects.toMatchObject({
    cause: { code: 'VALIDATION' },
  });
  expect(await getSetting(db(), input.key)).toBe('true');
});

test('root owner can turn off external AI for a scope; it is audited', async () => {
  const project = await makeProject(db(), { rootOwnerId: root.userId });
  const release = await makeRelease(db(), {
    rootOwnerId: root.userId,
    externalAiAllowed: false,
  });
  const caller = callerFor(db(), root, 'scope-ai-off');
  const result = await caller.scope.setExternalAi({
    scopeId: project.id,
    allowed: false,
  });
  expect(
    await caller.scope.setExternalAi({ scopeId: project.id, allowed: false }),
  ).toEqual(result);
  expect(await externalExcludedScopeIds(db())).toEqual(
    new Set([project.id, release.id]),
  );
  const events = await db()
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.action, 'scope.setExternalAi'));
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    actorId: root.userId,
    actingAs: 'root_owner',
    objectId: project.id,
    before: { externalAiAllowed: true },
    after: { externalAiAllowed: false },
  });
  await callerFor(db(), admin).scope.setExternalAi({
    scopeId: project.id,
    allowed: true,
  });
  expect(await externalExcludedScopeIds(db())).toEqual(new Set([release.id]));
});

test('scope external AI denies managers, strangers and missing scopes', async () => {
  const project = await makeProject(db(), { rootOwnerId: root.userId });
  for (const actor of [
    manager,
    await makeUser(db(), { mustChangePassword: false }),
  ]) {
    await expect(
      callerFor(db(), actor).scope.setExternalAi({
        scopeId: project.id,
        allowed: false,
      }),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: { code: 'INACCESSIBLE' },
    });
  }
  for (const actor of [root, admin]) {
    await expect(
      callerFor(db(), actor).scope.setExternalAi({
        scopeId: randomUUID(),
        allowed: false,
      }),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: { code: 'INACCESSIBLE' },
    });
  }
});

test('create and update cannot bypass root-owner external AI permissions or audit', async () => {
  const input = {
    kind: 'project' as const,
    name: '虚构项目',
    rootOwnerId: root.userId,
  };
  for (const allowed of [false, true]) {
    await expect(
      callerFor(db(), manager).scope.create({
        ...input,
        externalAiAllowed: allowed,
      }),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: { code: 'INACCESSIBLE' },
    });
  }
  expect(await db().select().from(scopes)).toEqual([]);
  const created = await callerFor(db(), manager).scope.create(input);
  await expect(
    callerFor(db(), manager).scope.update({
      id: created.id,
      expectedVersion: created.version,
      externalAiAllowed: false,
    }),
  ).rejects.toMatchObject({
    code: 'FORBIDDEN',
    cause: { code: 'INACCESSIBLE' },
  });
  const updated = await callerFor(db(), root).scope.update({
    id: created.id,
    expectedVersion: created.version,
    externalAiAllowed: false,
  });
  expect(updated.externalAiAllowed).toBe(false);
  const selfOwned = await callerFor(db(), manager).scope.create({
    ...input,
    rootOwnerId: manager.userId,
    externalAiAllowed: false,
  });
  const adminCreated = await callerFor(db(), admin).scope.create({
    ...input,
    externalAiAllowed: false,
  });
  const audit = await db().select().from(auditEvents);
  expect(audit).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        action: 'scope.update',
        actingAs: 'root_owner',
        before: expect.objectContaining({ externalAiAllowed: true }),
        after: expect.objectContaining({ externalAiAllowed: false }),
      }),
      expect.objectContaining({
        action: 'scope.create',
        objectId: selfOwned.id,
        actingAs: 'root_owner',
        after: expect.objectContaining({ externalAiAllowed: false }),
      }),
      expect.objectContaining({
        action: 'scope.create',
        objectId: adminCreated.id,
        actingAs: 'admin',
        after: expect.objectContaining({ externalAiAllowed: false }),
      }),
    ]),
  );
  await db()
    .update(scopes)
    .set({ rootOwnerId: manager.userId })
    .where(eq(scopes.id, created.id));
  await expect(
    callerFor(db(), root).scope.setExternalAi({
      scopeId: created.id,
      allowed: true,
    }),
  ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
});
