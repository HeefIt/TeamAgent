import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { and, count, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Actor } from '../../src/core/authz.js';
import { buildServer } from '../../src/core/http.js';
import { auditEvents } from '../../src/core/schema.js';
import { sessions, userRoles } from '../../src/modules/auth/schema.js';
import { login, tokenHash } from '../../src/modules/auth/service.js';
import {
  eventOccurrenceStates,
  eventParticipants,
  events,
} from '../../src/modules/calendar/schema.js';
import {
  comments,
  dayThreads,
  reactions,
} from '../../src/modules/feedback/schema.js';
import { attachments, importBatches } from '../../src/modules/files/schema.js';
import {
  loadMapping,
  type OaMapping,
  weekIdToWeekStart,
} from '../../src/modules/importer/mapping.js';
import { runImport } from '../../src/modules/importer/run.js';
import { memoMentions, memos } from '../../src/modules/memos/schema.js';
import { groups, users } from '../../src/modules/org/schema.js';
import { weeklyPlanItems } from '../../src/modules/plans/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { visibleRecordsWhere } from '../../src/modules/records/visibility.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
import { scopeMembers, scopes } from '../../src/modules/scopes/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { callerFor } from '../helpers/caller.js';
import { ownerDb, testDb } from '../helpers/db.js';
import { makeProject, makeRelease, makeUser } from '../helpers/factory.js';

const fixtureFile = fileURLToPath(
  new URL('../fixtures/oa-sample.json', import.meta.url),
);
const sample = JSON.parse(await readFile(fixtureFile, 'utf8'));
let admin: Actor;
let mapping: OaMapping;
let temp: string;
let file: string;
const db = () => testDb();
const run = (dryRun = false) =>
  runImport(db(), { file, mapping, dryRun, actor: admin, synthetic: true });
function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('缺少预期的合成测试数据');
  return value;
}
const recordBySourceId = async (id: string) =>
  required(
    (
      await db().select().from(workRecords).where(eq(workRecords.sourceId, id))
    )[0],
  );
const importedUser = async (id: string) =>
  required((await db().select().from(users).where(eq(users.sourceId, id)))[0]);
const tables = {
  users,
  scopes,
  workItems,
  workRecords,
  riskItems,
  riskItemLinks,
  weeklyPlanItems,
  memos,
  memoMentions,
  events,
  eventParticipants,
  eventOccurrenceStates,
  dayThreads,
  comments,
  reactions,
  attachments,
  importBatches,
  auditEvents,
  userRoles,
};
async function counts() {
  return Object.fromEntries(
    await Promise.all(
      Object.entries(tables).map(async ([name, table]) => [
        name,
        required((await db().select({ n: count() }).from(table))[0]).n,
      ]),
    ),
  );
}
async function changeSample(change: (value: typeof sample) => void) {
  const next = structuredClone(sample);
  change(next);
  await writeFile(file, JSON.stringify(next));
}
beforeEach(async () => {
  await ownerDb().execute(sql`truncate users cascade`);
  admin = await makeUser(db(), {
    loginName: 'synthetic-admin',
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'synthetic-test-secret',
  });
  mapping = await loadMapping(
    fileURLToPath(new URL('../fixtures/oa-mapping.yaml', import.meta.url)),
  );
  temp = await mkdtemp(join(tmpdir(), 'teamhub-import-test-'));
  file = join(temp, 'synthetic.json');
  await writeFile(file, JSON.stringify(sample));
  vi.stubEnv('ATTACHMENTS_DIR', join(temp, 'attachments'));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(temp, { recursive: true, force: true });
});

test('a mapping with isSynthetic: true but no --synthetic is rejected before any write', async () => {
  const before = await counts();
  await expect(
    runImport(db(), {
      file,
      mapping: { ...mapping, isSynthetic: true },
      dryRun: false,
      actor: admin,
    }),
  ).rejects.toMatchObject({
    code: 'VALIDATION',
    message:
      '映射文件里的 isSynthetic 不起作用；导入虚构数据请在命令里加 --synthetic',
  });
  expect(await counts()).toEqual(before);
  expect(await readdir(temp)).toEqual(['synthetic.json']);
});

test('a mapping with isSynthetic: false or without the field imports as real data', async () => {
  const mappingFile = join(temp, 'mapping.yaml');
  const yaml = 'defaultRootOwner: synthetic-admin\n';
  await writeFile(mappingFile, `${yaml}isSynthetic: false\n`);
  await runImport(db(), {
    file,
    mapping: await loadMapping(mappingFile),
    dryRun: false,
    actor: admin,
  });
  expect(await db().select().from(importBatches)).toMatchObject([
    { isSynthetic: false },
  ]);
  await changeSample((s) => {
    s.dailyReports[0].id = 'rep-no-flag';
  });
  await writeFile(mappingFile, yaml);
  await runImport(db(), {
    file,
    mapping: await loadMapping(mappingFile),
    dryRun: false,
    actor: admin,
  });
  expect(await db().select().from(importBatches)).toMatchObject([
    { isSynthetic: false },
    { isSynthetic: false },
  ]);
  expect((await recordBySourceId('rep-no-flag')).source).toBe('oa');
});

test('missing OA users are reported in dry-run and imported as departed placeholders with historical ownership', async () => {
  const before = await counts();
  const preview = await run(true);
  expect(await counts()).toEqual(before);
  expect(await readdir(temp)).toEqual(['synthetic.json']);
  const report = await run();
  expect(report).toEqual({ ...preview, dryRun: false });
  const missing = required(
    report.anomalies.find((a) => a.kind === 'user_missing'),
  );
  expect(missing.ref).toBe('u-missing');
  expect(missing.note).toContain('共 2 次');
  expect(missing.note).toContain('dailyReports.ownerId（1 次）');
  expect(missing.note).toContain('dailyReports.createdById（1 次）');
  expect(
    report.anomalies.filter((a) => a.kind === 'user_missing'),
  ).toHaveLength(1);
  // 导出计数仍用于和原文件核对，占位账号不冒充导出中的用户。
  expect(report.counts.users).toBe(3);
  expect(report.counts.dailyReports).toBe(7);
  expect(report.perOwner['u-missing']?.dailyReports).toBe(1);
  const placeholder = await importedUser('u-missing');
  expect(placeholder).toMatchObject({
    displayName: '未知 OA 用户（u-missing）',
    loginName: '未知 OA 用户（u-missing）',
    status: 'departed',
    source: 'oa',
    sourceId: 'u-missing',
    passwordHash: null,
    totpSecret: null,
    mustChangePassword: true,
    departedAt: null,
  });
  expect(
    await db()
      .select()
      .from(userRoles)
      .where(eq(userRoles.userId, placeholder.id)),
  ).toEqual([]);
  await expect(
    login(db(), {
      loginName: placeholder.loginName,
      password: 'synthetic-never-import',
    }),
  ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  const record = await recordBySourceId('rep-missing-user');
  expect(record).toMatchObject({
    ownerId: placeholder.id,
    createdBy: placeholder.id,
    updatedBy: (await importedUser('u-a')).id,
    doneText: '虚构缺失用户的历史记录',
  });
  expect(
    (
      await db()
        .select()
        .from(riskItems)
        .where(eq(riskItems.id, required(record.riskItemId)))
    )[0],
  ).toMatchObject({
    status: 'open',
    handlerId: (await importedUser('u-a')).id,
  });
  expect(report.anomalies).toContainEqual(
    expect.objectContaining({
      kind: 'handler_departed',
      ref: 'rep-missing-user',
      note: expect.stringContaining('未知 OA 用户（u-missing）'),
    }),
  );
  expect(
    (await db().select().from(importBatches))[0]?.anomalies,
  ).toContainEqual(missing);
  expect(
    (
      await db()
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.action, 'import.oa'))
    )[0]?.after,
  ).toMatchObject({
    anomalies: expect.arrayContaining([missing]),
  });
});
test('missing OA users reuse one placeholder across identical and changed imports and retain local edits', async () => {
  await run();
  const placeholder = await importedUser('u-missing');
  const before = await counts();
  await run();
  expect(await counts()).toEqual(before);
  await db()
    .update(users)
    .set({ displayName: '本地补录的历史姓名', version: 2 })
    .where(eq(users.id, placeholder.id));
  await changeSample((s) => {
    s.dailyReports.find(
      (r: { id: string }) => r.id === 'rep-missing-user',
    ).updatedAt = '2099-01-01T00:00:00Z';
    s.memos[0].mentionUserIds.push('u-missing');
    s.memos[0].updatedAt = '2099-01-01T00:00:00Z';
  });
  const preview = await run(true);
  const report = await run();
  expect(report.anomalies).toEqual(preview.anomalies);
  expect((await counts()).users).toBe(before.users);
  expect(await importedUser('u-missing')).toMatchObject({
    id: placeholder.id,
    displayName: '本地补录的历史姓名',
    status: 'departed',
    passwordHash: null,
  });
  expect(report.anomalies).toContainEqual(
    expect.objectContaining({
      kind: 'user_missing',
      ref: 'u-missing',
      note: expect.stringContaining('共 3 次'),
    }),
  );
  expect(report.anomalies).toContainEqual(
    expect.objectContaining({
      kind: 'local_modified',
      ref: 'u-missing',
    }),
  );
});
test('missing OA user placeholder logins cannot collide with or inherit an existing administrator account', async () => {
  const existing = await makeUser(db(), {
    loginName: '未知 OA 用户（u-missing）',
    roles: ['admin'],
  });
  await run();
  const placeholder = await importedUser('u-missing');
  expect(placeholder.id).not.toBe(existing.userId);
  expect(placeholder.loginName).toBe('未知 OA 用户（u-missing）_2');
  expect(placeholder.status).toBe('departed');
  expect(
    await db()
      .select()
      .from(userRoles)
      .where(eq(userRoles.userId, placeholder.id)),
  ).toEqual([]);
});
test.each([
  ['tasks', 'ownerId'],
  ['tasks', 'createdById'],
  ['dailyReports', 'ownerId'],
  ['dailyReports', 'createdById'],
  ['dailyReports', 'updatedById'],
  ['dailyReports', 'resolvedById'],
  ['weeklyPlans', 'ownerId'],
  ['weeklyPlans', 'createdById'],
  ['weeklyPlans', 'updatedById'],
  ['weeklyPlans', 'approvedById'],
  ['memos', 'createdById'],
  ['memos', 'updatedById'],
  ['memos', 'completedById'],
  ['events', 'createdById'],
  ['events', 'updatedById'],
  ['dayThreads', 'ownerId'],
  ['dayThreads', 'createdById'],
  ['dayThreads', 'updatedById'],
  ['aiReminders', 'ownerId'],
  ['auditLog', 'actorId'],
] as const)(
  'missing OA user referenced by %s.%s gets its own placeholder and field count',
  async (collection, field) => {
    await changeSample((s) => {
      s[collection][0][field] = 'u-other-missing';
    });
    const preview = await run(true);
    const report = await run();
    expect(report.anomalies).toEqual(preview.anomalies);
    expect(await importedUser('u-other-missing')).toMatchObject({
      displayName: '未知 OA 用户（u-other-missing）',
      status: 'departed',
      passwordHash: null,
    });
    const anomaly = required(
      report.anomalies.find(
        (a) => a.kind === 'user_missing' && a.ref === 'u-other-missing',
      ),
    );
    expect(anomaly.note).toContain('共 1 次');
    expect(anomaly.note).toContain(`${collection}.${field}（1 次）`);
  },
);
test('missing OA users in nested references are counted per occurrence without losing comments, mentions or reactions', async () => {
  await changeSample((s) => {
    s.users[0].visiblePeerIds = ['u-nested-missing'];
    s.dailyReports[0].comments[0].authorId = 'u-nested-missing';
    s.memos[0].comments[0].authorId = 'u-nested-missing';
    s.memos[0].mentionUserIds = ['u-nested-missing', 'u-nested-missing'];
    s.memos[0].dismissedMentionByIds = ['u-nested-missing'];
    s.memos[0].mentionDoneByIds = ['u-nested-missing'];
    s.events[0].participantIds.push('u-nested-missing');
    s.events[0].dismissedByIds = ['u-nested-missing'];
    s.events[0].doneMentionDatesByUser = {
      'u-nested-missing': ['2026-11-01', '2026-11-08'],
    };
    s.events[0].dismissedMentionDatesByUser = {
      'u-nested-missing': ['2026-11-15'],
    };
    s.dayThreads[0].comments[0].authorId = 'u-nested-missing';
    s.dayThreads[0].reactions = {
      '👍': ['u-nested-missing', 'u-nested-missing'],
      '❤️': ['u-nested-missing'],
    };
  });
  const preview = await run(true);
  const report = await run();
  expect(report.anomalies).toEqual(preview.anomalies);
  const placeholder = await importedUser('u-nested-missing');
  const anomaly = required(
    report.anomalies.find(
      (a) => a.kind === 'user_missing' && a.ref === 'u-nested-missing',
    ),
  );
  expect(anomaly.note).toContain('共 15 次');
  for (const [path, count] of [
    ['users.visiblePeerIds', 1],
    ['dailyReports.comments.authorId', 1],
    ['memos.comments.authorId', 1],
    ['memos.mentionUserIds', 2],
    ['memos.dismissedMentionByIds', 1],
    ['memos.mentionDoneByIds', 1],
    ['events.participantIds', 1],
    ['events.dismissedByIds', 1],
    ['events.doneMentionDatesByUser', 1],
    ['events.dismissedMentionDatesByUser', 1],
    ['dayThreads.comments.authorId', 1],
    ['dayThreads.reactions.👍', 2],
    ['dayThreads.reactions.❤️', 1],
  ] as const)
    expect(anomaly.note).toContain(`${path}（${count} 次）`);
  expect(
    await db()
      .select()
      .from(comments)
      .where(eq(comments.authorId, placeholder.id)),
  ).toHaveLength(3);
  expect(
    await db()
      .select()
      .from(memoMentions)
      .where(eq(memoMentions.userId, placeholder.id)),
  ).toMatchObject([{ state: 'done' }]);
  expect(
    await db()
      .select()
      .from(eventParticipants)
      .where(eq(eventParticipants.userId, placeholder.id)),
  ).toMatchObject([{ active: false }]);
  expect(
    await db()
      .select()
      .from(eventOccurrenceStates)
      .where(eq(eventOccurrenceStates.userId, placeholder.id)),
  ).toHaveLength(3);
  expect(
    await db()
      .select()
      .from(reactions)
      .where(eq(reactions.userId, placeholder.id)),
  ).toHaveLength(2);
  const before = await counts();
  await run();
  expect(await counts()).toEqual(before);
});

test('real-shaped exports keep every collection and report each placeholder in dry-run and import', async () => {
  const before = await counts();
  const preview = await run(true);
  expect(await counts()).toEqual(before);
  const report = await run();
  expect(preview.counts).toEqual({
    users: 3,
    tasks: 5,
    dailyReports: 7,
    weeklyPlans: 2,
    memos: 2,
    events: 1,
    dayThreads: 1,
  });
  expect(report.counts).toEqual(preview.counts);
  expect(report.anomalies).toEqual(preview.anomalies);
  for (const [kind, refs] of [
    ['login_name_collision', ['u-b']],
    ['event_time_missing', ['event-week']],
    ['resolved_without_solution', ['rep-left-closed']],
    ['empty_detail', ['rep-plain', 'plan-orphan']],
  ] as const)
    expect(
      report.anomalies.filter((a) => a.kind === kind).map((a) => a.ref),
    ).toEqual(refs);
  expect(report.anomalies.filter((a) => a.kind === 'unknown_field')).toEqual(
    [],
  );
  expect(await counts()).toMatchObject({
    users: 5,
    workItems: 5,
    workRecords: 7,
    riskItems: 6,
    weeklyPlanItems: 2,
    memos: 2,
    events: 1,
    dayThreads: 1,
    reactions: 3,
  });
});
test('users without usernames get distinct name-based logins stable across reordered imports', async () => {
  const report = await run();
  const a = await importedUser('u-a');
  const b = await importedUser('u-b');
  expect(a.loginName).toBe('虚构甲');
  expect(b.loginName).toBe('虚构甲_2');
  expect(b.displayName).toBe('虚构甲');
  expect(report.anomalies).toContainEqual(
    expect.objectContaining({ kind: 'login_name_collision', ref: 'u-b' }),
  );
  await changeSample((s) => {
    s.users.reverse();
    for (const u of s.users) u.updatedAt = '2099-01-01T00:00:00Z';
  });
  await run();
  expect(await importedUser('u-a')).toMatchObject({
    id: a.id,
    loginName: a.loginName,
  });
  expect(await importedUser('u-b')).toMatchObject({
    id: b.id,
    loginName: b.loginName,
  });
  expect((await counts()).users).toBe(5);
});
test('login suffixes avoid existing local accounts and other exported names without granting roles', async () => {
  const local = await makeUser(db(), { loginName: '虚构甲', roles: ['admin'] });
  await makeUser(db(), { loginName: '虚构甲_2' });
  await changeSample((s) => {
    s.users.push({
      id: 'u-suffix',
      name: '虚构甲_3',
      color: '#ffffff',
      createdAt: '2026-05-01T08:00:00+08:00',
    });
  });
  const preview = await run(true);
  const report = await run();
  expect(report.anomalies).toEqual(preview.anomalies);
  expect((await importedUser('u-a')).loginName).toBe('虚构甲_4');
  expect((await importedUser('u-b')).loginName).toBe('虚构甲_5');
  expect((await importedUser('u-suffix')).loginName).toBe('虚构甲_3');
  expect(
    (await db().select().from(userRoles)).map((r) => r.userId).sort(),
  ).toEqual([admin.userId, local.userId].sort());
  const snapshot = await counts();
  await run();
  expect(await counts()).toEqual(snapshot);
});
test('memos use createdById and mentionUserIds and retain author counts', async () => {
  const report = await run();
  const a = await importedUser('u-a');
  const b = await importedUser('u-b');
  const memo = required(
    (await db().select().from(memos).where(eq(memos.sourceId, 'memo-long')))[0],
  );
  expect(memo.createdBy).toBe(a.id);
  expect(
    (
      await db()
        .select()
        .from(memoMentions)
        .where(eq(memoMentions.memoId, memo.id))
    ).map((r) => ({ userId: r.userId, state: r.state })),
  ).toEqual(
    expect.arrayContaining([
      { userId: a.id, state: 'dismissed' },
      { userId: b.id, state: 'done' },
    ]),
  );
  expect(report.perOwner['u-a']).toMatchObject({ memos: 1, events: 1 });
  expect(report.perOwner['u-b']).toMatchObject({ memos: 1 });
});
test('missing memo completion metadata is inferred from its creator and update time and reported', async () => {
  await changeSample((s) => {
    delete s.memos[1].completedById;
    delete s.memos[1].completedAt;
  });
  const preview = await run(true);
  const report = await run();
  expect(report.anomalies).toEqual(preview.anomalies);
  expect(report.anomalies).toContainEqual(
    expect.objectContaining({
      kind: 'memo_completion_inferred',
      ref: 'memo-week',
      note: expect.stringContaining('completedById'),
    }),
  );
  expect(report.anomalies).toContainEqual(
    expect.objectContaining({
      kind: 'memo_completion_inferred',
      ref: 'memo-week',
      note: expect.stringContaining('2026-11-01T00:00:00.000Z'),
    }),
  );
  expect(
    (await db().select().from(memos).where(eq(memos.sourceId, 'memo-week')))[0],
  ).toMatchObject({
    completed: true,
    completedBy: (await importedUser('u-b')).id,
    completedAt: new Date('2026-11-01T00:00:00Z'),
  });
});
test('locally renamed logins stay protected without being misreported as OA name collisions', async () => {
  await run();
  const a = await importedUser('u-a');
  await db()
    .update(users)
    .set({ loginName: '本地登录名', version: 2 })
    .where(eq(users.id, a.id));
  await changeSample((s) => {
    s.users[0].updatedAt = '2099-01-01T00:00:00Z';
  });
  const report = await run();
  expect((await importedUser('u-a')).loginName).toBe('本地登录名');
  expect(report.anomalies).toContainEqual(
    expect.objectContaining({
      kind: 'local_modified',
      ref: 'u-a',
    }),
  );
  expect(report.anomalies).not.toContainEqual(
    expect.objectContaining({
      kind: 'login_name_collision',
      ref: 'u-a',
    }),
  );
});
test.each([
  [undefined, undefined, '00:00:00', '23:59:00', true],
  ['09:00', undefined, '00:00:00', '23:59:00', true],
  [undefined, '10:00', '00:00:00', '23:59:00', true],
  ['09:00', '10:00', '09:00:00', '10:00:00', false],
] as const)(
  'event times %s / %s map to %s / %s with an explicit missing-time report',
  async (startTime, endTime, start, end, missing) => {
    await changeSample((s) => {
      s.events[0].startTime = startTime;
      s.events[0].endTime = endTime;
    });
    const report = await run();
    expect((await db().select().from(events))[0]).toMatchObject({
      createdBy: (await importedUser('u-a')).id,
      startDate: '2026-11-01',
      startTime: start,
      endTime: end,
      recurrence: 'weekly',
      recurrenceEnd: null,
    });
    expect(
      report.anomalies.filter((a) => a.kind === 'event_time_missing'),
    ).toHaveLength(missing ? 1 : 0);
  },
);
test('resolved reports without a solution remain closed with the specified placeholder', async () => {
  await run();
  const record = await recordBySourceId('rep-left-closed');
  expect(
    (
      await db()
        .select()
        .from(riskItems)
        .where(eq(riskItems.id, required(record.riskItemId)))
    )[0],
  ).toMatchObject({
    status: 'closed',
    closeResult: '（OA 中已标记解决，未填写解决说明）',
    resolvedBy: (await importedUser('u-left')).id,
    resolvedAt: new Date('2026-05-07T11:00:00Z'),
  });
});
test.each(['', ' \n '])(
  'empty detail %j is retained as a reported placeholder',
  async (detail) => {
    await changeSample((s) => {
      s.dailyReports.find((r: { id: string }) => r.id === 'rep-plain').detail =
        detail;
      s.weeklyPlans[1].detail = detail;
    });
    const report = await run();
    expect((await recordBySourceId('rep-plain')).doneText).toBe(
      '（OA 原文为空）',
    );
    expect(
      (
        await db()
          .select()
          .from(weeklyPlanItems)
          .where(eq(weeklyPlanItems.sourceId, 'plan-orphan'))
      )[0]?.detail,
    ).toBe('（OA 原文为空）');
    expect(
      report.anomalies
        .filter((a) => a.kind === 'empty_detail')
        .map((a) => a.ref),
    ).toEqual(['rep-plain', 'plan-orphan']);
  },
);
test('object reactions expand every emoji/user pair and remain idempotent in a new batch', async () => {
  await run();
  const a = await importedUser('u-a');
  const b = await importedUser('u-b');
  expect(
    (await db().select().from(reactions)).map((r) => ({
      emoji: r.emoji,
      userId: r.userId,
    })),
  ).toEqual(
    expect.arrayContaining([
      { emoji: '👍', userId: a.id },
      { emoji: '👍', userId: b.id },
      { emoji: '❤️', userId: b.id },
    ]),
  );
  await changeSample((s) => {
    s.dayThreads[0].updatedAt = '2099-01-01T00:00:00Z';
  });
  await run();
  expect(await db().select().from(reactions)).toHaveLength(3);
});
test('unknown fields in ignored collections and comments are still reported', async () => {
  await changeSample((s) => {
    s.aiReminders[0].syntheticUnknown = true;
    s.auditLog[0].syntheticUnknown = true;
    s.dayThreads[0].comments[0].syntheticUnknown = true;
  });
  const report = await run(true);
  expect(report.anomalies.filter((a) => a.kind === 'unknown_field')).toEqual(
    expect.arrayContaining([
      {
        kind: 'unknown_field',
        ref: 'ai-synthetic',
        note: 'aiReminders.syntheticUnknown',
      },
      {
        kind: 'unknown_field',
        ref: 'audit-synthetic',
        note: 'auditLog.syntheticUnknown',
      },
      {
        kind: 'unknown_field',
        ref: 'comment-day',
        note: 'dayThreads.comments.syntheticUnknown',
      },
    ]),
  );
});
test('inferred task owners and plan completion timestamps are reported per row', async () => {
  const report = await run();
  expect(
    report.anomalies
      .filter((a) => a.kind === 'owner_missing')
      .map((a) => a.ref),
  ).toEqual(['task-root', 'task-leaf', 'task-left-child']);
  expect(report.anomalies).toContainEqual(
    expect.objectContaining({
      kind: 'plan_completed_at_inferred',
      ref: 'plan-sunday',
      note: expect.stringContaining('2026-11-01T02:00:00.000Z'),
    }),
  );
  expect(
    (
      await db()
        .select()
        .from(weeklyPlanItems)
        .where(eq(weeklyPlanItems.sourceId, 'plan-sunday'))
    )[0]?.completedAt,
  ).toEqual(new Date('2026-11-01T02:00:00Z'));
});

test('every daily report is imported, including same-task duplicates', async () => {
  const r = await run();
  expect(r.counts.dailyReports).toBe(sample.dailyReports.length);
  expect((await counts()).workRecords).toBe(sample.dailyReports.length);
});
test('author, work date and real submit time are kept and marked as OA', async () => {
  await run();
  const row = await recordBySourceId('rep-z');
  expect(row).toMatchObject({
    source: 'oa',
    workDate: '2026-05-09',
    ownerId: (await importedUser('u-a')).id,
    createdBy: (await importedUser('u-b')).id,
    updatedBy: (await importedUser('u-a')).id,
  });
  expect(row.submittedAt.toISOString()).toBe('2026-05-09T00:59:02.630Z');
});
test('+08:00 timestamps convert correctly', async () => {
  await run();
  expect((await recordBySourceId('rep-offset')).submittedAt.toISOString()).toBe(
    '2026-05-11T00:30:00.000Z',
  );
});
test('notes become issues: resolved ones are closed with solution, others stay open for the handler', async () => {
  await run();
  const rows = await db().select().from(riskItems);
  const resolved = (await recordBySourceId('rep-z')).riskItemId;
  expect(rows.find((r) => r.id === resolved)).toMatchObject({
    status: 'closed',
    closeResult: '合成解决办法',
  });
  expect(rows.find((r) => r.id !== resolved)).toMatchObject({ status: 'open' });
  expect(rows.every((r) => !!r.handlerId)).toBe(true);
  // 关闭人和时间不能被塞进 blocks_closure 的判断字段。
  expect(rows.find((r) => r.id === resolved)).toMatchObject({
    resolvedBy: (await importedUser('u-b')).id,
    resolvedAt: new Date('2026-05-10T00:00:00Z'),
    judgedBy: null,
  });
});
test('OA report comments always go to the record, even when notes exist', async () => {
  await run();
  const rows = await db().select().from(comments);
  expect(rows.filter((r) => r.workRecordId)).toHaveLength(3);
  expect(rows.filter((r) => r.riskItemId)).toHaveLength(0);
  const member = await makeUser(db(), { mustChangePassword: false });
  const [scope] = await db().select().from(scopes);
  await db()
    .insert(scopeMembers)
    .values({ scopeId: required(scope).id, userId: member.userId });
  const row = await recordBySourceId('rep-z');
  await expect(
    callerFor(db(), member).feedback.getDay({ recordId: row.id }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
});
test('the task tree keeps its hierarchy and missing owners inherit from the nearest ancestor', async () => {
  await run();
  const rows = await db().select().from(workItems);
  const root = required(rows.find((r) => r.sourceId === 'task-root'));
  const middle = required(rows.find((r) => r.sourceId === 'task-middle'));
  const leaf = required(rows.find((r) => r.sourceId === 'task-leaf'));
  expect(root).toMatchObject({
    parentId: null,
    ownerId: admin.userId,
    status: 'in_progress',
  });
  expect(middle.parentId).toBe(root.id);
  expect(leaf).toMatchObject({
    parentId: middle.id,
    ownerId: middle.ownerId,
    scopeId: root.scopeId,
  });
});
test('a plan with an unknown taskId imports unlinked and is reported', async () => {
  const r = await run();
  expect(r.anomalies).toContainEqual(
    expect.objectContaining({ kind: 'plan_task_missing', ref: 'plan-orphan' }),
  );
  expect(
    (
      await db()
        .select()
        .from(weeklyPlanItems)
        .where(eq(weeklyPlanItems.sourceId, 'plan-orphan'))
    )[0]?.workItemId,
  ).toBeNull();
});
test('a daily report with an unknown taskId imports as a record without a work item and is reported', async () => {
  const r = await run();
  expect(r.anomalies).toContainEqual(
    expect.objectContaining({ kind: 'record_task_missing', ref: 'rep-orphan' }),
  );
  expect(await recordBySourceId('rep-orphan')).toMatchObject({
    workItemId: null,
    scopeId: null,
  });
});
test('the top-level shape and the state-wrapped shape import the same', async () => {
  const top = await run(true);
  await writeFile(file, JSON.stringify({ state: sample }));
  expect(await run(true)).toEqual(top);
});
test('OA permission fields grant nothing', async () => {
  const r = await run();
  const a = await importedUser('u-a');
  expect(
    await db().select().from(userRoles).where(eq(userRoles.userId, a.id)),
  ).toEqual([]);
  expect(
    r.anomalies
      .filter((x) => x.kind === 'unknown_field')
      .map((x) => x.note)
      .join(' '),
  ).not.toMatch(
    /isAdmin|visiblePeerIds|role|reportSeen|canRegister|color|password/,
  );
  const rows = await db()
    .select()
    .from(workRecords)
    .where(await visibleRecordsWhere(db(), { userId: a.id, roles: [] }));
  expect(rows.every((r) => r.ownerId === a.id)).toBe(true);
});
test('decimal hours are kept and a report over 24 hours is imported and reported', async () => {
  const r = await run();
  expect((await recordBySourceId('rep-z')).hours).toBe(0.5);
  expect((await recordBySourceId('rep-offset')).hours).toBe(25.5);
  expect(r.anomalies).toContainEqual(
    expect.objectContaining({ kind: 'hours_over_24', ref: 'rep-offset' }),
  );
});
test('long-term memos import as long_term without week_start', async () => {
  await run();
  expect(
    (await db().select().from(memos).where(eq(memos.sourceId, 'memo-long')))[0],
  ).toMatchObject({ kind: 'long_term', weekStart: null });
});
test('issues from notes link to the mapped work item; an orphan report issue has no link', async () => {
  await run();
  const row = await recordBySourceId('rep-z');
  expect(
    await db()
      .select()
      .from(riskItemLinks)
      .where(eq(riskItemLinks.riskItemId, required(row.riskItemId))),
  ).toMatchObject([{ workItemId: row.workItemId, scopeId: null }]);
  expect(
    await db()
      .select()
      .from(riskItemLinks)
      .where(
        eq(
          riskItemLinks.riskItemId,
          required((await recordBySourceId('rep-orphan')).riskItemId),
        ),
      ),
  ).toEqual([]);
});
test('re-import updates a row only when its OA updatedAt is after the previous batch', async () => {
  await run();
  await changeSample((s) => {
    s.dailyReports[0].detail = '未更新的 OA 内容';
  });
  await run();
  expect((await recordBySourceId('rep-z')).doneText).toBe('合成记录一');
  await changeSample((s) => {
    s.dailyReports[0].detail = '新的 OA 内容';
    s.dailyReports[0].updatedAt = '2099-01-01T00:00:00Z';
  });
  await run();
  expect((await recordBySourceId('rep-z')).doneText).toBe('新的 OA 内容');
});
test('re-importing the same export reports no oa_not_newer for events', async () => {
  await changeSample((s) => {
    s.events.push({
      ...s.events[0],
      id: 'event-timed',
      startTime: '09:00',
      endTime: '10:30:45',
    });
  });
  await run();
  const readEvents = () => db().select().from(events).orderBy(events.sourceId);
  const before = await readEvents();
  expect(before).toMatchObject([
    {
      sourceId: 'event-timed',
      startTime: '09:00:00',
      endTime: '10:30:45',
    },
    {
      sourceId: 'event-week',
      startTime: '00:00:00',
      endTime: '23:59:00',
    },
  ]);

  for (const dryRun of [true, false]) {
    const report = await run(dryRun);
    expect(
      report.anomalies.filter(
        (a) =>
          a.kind === 'oa_not_newer' &&
          (a.ref === 'event-timed' || a.ref === 'event-week'),
      ),
    ).toEqual([]);
    expect(await readEvents()).toEqual(before);
  }
});
test('re-importing the same event export accepts PostgreSQL time carry from a 60th second', async () => {
  await changeSample((s) => {
    s.events[0].startTime = '09:00:60';
    s.events[0].endTime = '23:59:60';
  });
  await run();
  const before = await db().select().from(events);
  expect(before).toMatchObject([
    { sourceId: 'event-week', startTime: '09:01:00', endTime: '24:00:00' },
  ]);

  for (const dryRun of [true, false]) {
    const report = await run(dryRun);
    expect
      .soft(report.anomalies)
      .not.toContainEqual(
        expect.objectContaining({ kind: 'oa_not_newer', ref: 'event-week' }),
      );
    expect(await db().select().from(events)).toEqual(before);
  }
});
test.each(['09:60:00', '09:00:61'])(
  'event time %s outside the PostgreSQL range is rejected',
  async (startTime) => {
    await changeSample((s) => {
      s.events[0].startTime = startTime;
      s.events[0].endTime = '23:59:00';
    });
    await expect(run()).rejects.toMatchObject({ cause: { code: '22008' } });
    expect(await db().select().from(events)).toEqual([]);
  },
);
test('an event whose time really changed still reports oa_not_newer when OA is not newer', async () => {
  await changeSample((s) => {
    s.events[0].startTime = '00:00:00';
    s.events[0].endTime = '23:59:00';
  });
  await run();
  const before = await db().select().from(events);
  const batch = required((await db().select().from(importBatches))[0]);
  await changeSample((s) => {
    s.events[0].startTime = '00:00:01';
    s.events[0].endTime = '23:59:00';
    s.events[0].updatedAt = batch.createdAt.toISOString();
  });

  const report = await run();
  expect(report.anomalies).toContainEqual(
    expect.objectContaining({ kind: 'oa_not_newer', ref: 'event-week' }),
  );
  expect(await db().select().from(events)).toEqual(before);
});
test('dry run counts plans created on a Sunday', async () => {
  const r = await run(true);
  expect(r.counts.weeklyPlans).toBe(sample.weeklyPlans.length);
  expect(
    r.anomalies.filter((a) => a.kind === 'plan_created_on_sunday'),
  ).toHaveLength(1);
});
test('deleted OA users become departed accounts that cannot log in', async () => {
  await run();
  const u = await importedUser('u-left');
  expect(u).toMatchObject({ status: 'departed', passwordHash: null });
  await expect(
    login(db(), { loginName: u.loginName, password: 'synthetic-never-import' }),
  ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
});
test('dry-run and import reassign departed owners consistently without reassigning history', async () => {
  const before = await counts();
  const preview = await run(true);
  expect(await counts()).toEqual(before);
  const report = await run();
  for (const result of [preview, report]) {
    expect(
      result.anomalies
        .filter((a) => ['owner_departed', 'handler_departed'].includes(a.kind))
        .map(({ kind, ref }) => ({ kind, ref })),
    ).toEqual([
      { kind: 'owner_departed', ref: 'task-left' },
      { kind: 'handler_departed', ref: 'rep-left-open' },
      { kind: 'handler_departed', ref: 'rep-missing-user' },
    ]);
    for (const anomaly of result.anomalies.filter(
      (a) =>
        ['task-left', 'rep-left-open'].includes(a.ref) &&
        ['owner_departed', 'handler_departed'].includes(a.kind),
    )) {
      expect(anomaly.note).toContain('u-left');
      expect(anomaly.note).toContain('虚构离职成员');
      expect(anomaly.note).toContain('synthetic-admin');
      expect(anomaly.note).toContain('改派');
    }
  }
  expect(report).toEqual({ ...preview, dryRun: false });
  const departed = await importedUser('u-left');
  expect(
    (await db().select().from(workItems))
      .filter((r) => r.sourceId?.startsWith('task-left'))
      .map((r) => r.ownerId),
  ).toEqual([admin.userId, admin.userId]);
  expect(
    await db()
      .select()
      .from(riskItems)
      .where(eq(riskItems.sourceId, 'rep-left-open')),
  ).toMatchObject([{ handlerId: admin.userId, status: 'open' }]);
  expect(await recordBySourceId('rep-left-open')).toMatchObject({
    ownerId: departed.id,
    createdBy: departed.id,
    updatedBy: departed.id,
  });
  expect(
    await db()
      .select()
      .from(riskItems)
      .where(eq(riskItems.sourceId, 'rep-left-closed')),
  ).toMatchObject([
    { handlerId: departed.id, resolvedBy: departed.id, status: 'closed' },
  ]);
});
test.each(['clean', 'locally-edited'] as const)(
  'OA departure is reported but never changes an existing %s active account',
  async (mode) => {
    await run();
    const original = await importedUser('u-a');
    if (mode === 'locally-edited')
      await db()
        .update(users)
        .set({ displayName: '虚构本地姓名', version: 2 })
        .where(eq(users.id, original.id));
    await changeSample((s) => {
      s.users[0].deletedAt = '2026-11-01T00:00:00Z';
      s.users[0].updatedAt = '2099-01-01T00:00:00Z';
    });
    const before = await importedUser('u-a');
    const preview = await run(true);
    expect(await importedUser('u-a')).toEqual(before);
    const report = await run();
    for (const result of [preview, report])
      expect(result.anomalies).toContainEqual(
        expect.objectContaining({
          kind: 'user_departed_in_oa',
          ref: 'u-a',
        }),
      );
    expect(await importedUser('u-a')).toMatchObject({
      status: 'active',
      departedAt: null,
      displayName: before.displayName,
    });
    expect(report.anomalies).not.toContainEqual(
      expect.objectContaining({
        kind: 'owner_departed',
        ref: 'task-middle',
      }),
    );
  },
);
test.each([
  ['project', 'ancestor', 'done'],
  ['release', 'ancestor', 'cancelled'],
  ['project', 'scope', 'cancelled'],
  ['release', 'scope', 'done'],
  ['project', 'default', 'done'],
  ['release', 'default', 'cancelled'],
] as const)(
  '%s ownership falls back to the nearest active %s past a %s departed ancestor',
  async (kind, fallback, historicalStatus) => {
    const fixture = JSON.parse(
      await readFile(
        new URL('../fixtures/oa-owner-fallback.json', import.meta.url),
        'utf8',
      ),
    );
    // 先导入祖先，再合成 TeamHub 历史状态；OA 本身的任务只有 active。
    await writeFile(
      file,
      JSON.stringify({
        ...fixture,
        tasks: fixture.tasks.slice(0, 2),
        dailyReports: [],
      }),
    );
    const scopeOwner = await makeUser(db(), {
      displayName: '虚构项目版本负责人',
      status: fallback === 'default' ? 'departed' : 'active',
    });
    const scope = await (kind === 'project' ? makeProject : makeRelease)(db(), {
      rootOwnerId: scopeOwner.userId,
    });
    mapping.roots = { root: scope.id };
    await run();
    const departed = await importedUser('u-left');
    // 祖先的现任负责人也可能不是 OA 导入账号，不能只检查 OA users 集合。
    const ancestor = await makeUser(db(), {
      displayName: '虚构本地祖先负责人',
    });
    await db()
      .update(workItems)
      .set({
        ownerId: fallback === 'ancestor' ? ancestor.userId : departed.id,
        status: 'done',
        version: 2,
      })
      .where(eq(workItems.sourceId, 'root'));
    await db()
      .update(workItems)
      .set({
        ownerId: departed.id,
        status: historicalStatus,
        cancelReason: historicalStatus === 'cancelled' ? '虚构历史取消' : null,
        version: 2,
      })
      .where(eq(workItems.sourceId, 'middle'));
    const history = await db().select().from(workItems);
    await writeFile(file, JSON.stringify(fixture));
    const before = await counts();
    const preview = await run(true);
    expect(await counts()).toEqual(before);
    const report = await run();
    expect(report).toEqual({ ...preview, dryRun: false });
    const expected =
      fallback === 'ancestor'
        ? ancestor.userId
        : fallback === 'scope'
          ? scopeOwner.userId
          : admin.userId;
    const items = await db().select().from(workItems);
    for (const old of history)
      expect(items.find((row) => row.id === old.id)).toEqual(old);
    for (const ref of ['leaf', 'missing-owner'])
      expect(items.find((row) => row.sourceId === ref)?.ownerId).toBe(expected);
    const issues = await db().select().from(riskItems);
    for (const ref of ['linked', 'historical-task'])
      expect(issues.find((row) => row.sourceId === ref)?.handlerId).toBe(
        expected,
      );
    for (const ref of ['unlinked', 'missing-task'])
      expect(issues.find((row) => row.sourceId === ref)?.handlerId).toBe(
        admin.userId,
      );
    const anomaly = required(
      report.anomalies.find(
        (a) => a.kind === 'owner_departed' && a.ref === 'leaf',
      ),
    );
    expect(anomaly.note).toContain('u-left');
    expect(anomaly.note).toContain('虚构原负责人');
    expect(anomaly.note).toContain(
      fallback === 'ancestor'
        ? '虚构本地祖先负责人'
        : fallback === 'scope'
          ? '虚构项目版本负责人'
          : 'synthetic-admin',
    );
    expect(
      report.anomalies.filter(
        (a) =>
          a.kind === 'owner_departed' && ['root', 'middle'].includes(a.ref),
      ),
    ).toEqual([]);
    expect(await recordBySourceId('linked')).toMatchObject({
      ownerId: departed.id,
      createdBy: departed.id,
      updatedBy: departed.id,
    });
    expect(
      await db()
        .select()
        .from(comments)
        .where(eq(comments.sourceId, 'historical-comment')),
    ).toMatchObject([{ authorId: departed.id }]);
    const audits = await db().select().from(auditEvents);
    expect(audits.every((row) => row.actorId === admin.userId)).toBe(true);
    const snapshot = await counts();
    await run();
    expect(await counts()).toEqual(snapshot);
    expect(await db().select().from(workItems)).toEqual(items);
    expect(await db().select().from(riskItems)).toEqual(issues);
    expect(await db().select().from(auditEvents)).toEqual(audits);
  },
);
test('a locally edited unfinished task is reported, not reassigned or overwritten', async () => {
  await run();
  const departed = await importedUser('u-left');
  await db()
    .update(workItems)
    .set({ ownerId: departed.id, title: '虚构本地编辑', version: 2 })
    .where(eq(workItems.sourceId, 'task-left'));
  const before = await db()
    .select()
    .from(workItems)
    .where(eq(workItems.sourceId, 'task-left'));
  await changeSample((s) => {
    s.tasks.find((t: { id: string }) => t.id === 'task-left').updatedAt =
      '2099-01-01T00:00:00Z';
  });
  const preview = await run(true);
  const report = await run();
  expect(report).toEqual({ ...preview, dryRun: false });
  for (const kind of ['local_modified', 'owner_departed'])
    expect(report.anomalies).toContainEqual(
      expect.objectContaining({ kind, ref: 'task-left' }),
    );
  expect(
    await db()
      .select()
      .from(workItems)
      .where(eq(workItems.sourceId, 'task-left')),
  ).toEqual(before);
});
test.each([
  ['done', false],
  ['cancelled', false],
  ['deferred', false],
  ['deferred', true],
  ['closed', false],
] as const)(
  'an unchanged imported %s baseline preserves history or deferral (OA resolved: %s)',
  async (status, resolved) => {
    await run();
    const departed = await importedUser('u-left');
    const isIssue = status === 'deferred' || status === 'closed';
    const table = isIssue ? riskItems : workItems;
    const ref = isIssue ? 'rep-left-open' : 'task-left';
    const [baseline] = isIssue
      ? await db()
          .update(riskItems)
          .set({
            handlerId: departed.id,
            status,
            deferredUntil: status === 'deferred' ? '2099-02-01' : null,
            deferredFrom: status === 'deferred' ? 'in_progress' : null,
            closeResult: status === 'closed' ? '虚构已关闭历史' : null,
          })
          .where(eq(riskItems.sourceId, ref))
          .returning()
      : await db()
          .update(workItems)
          .set({
            ownerId: departed.id,
            status,
            cancelReason: status === 'cancelled' ? '虚构历史取消' : null,
          })
          .where(eq(workItems.sourceId, ref))
          .returning();
    // 手工合成已导入基线，隔离“状态/改派”与“本地修改保护”两项规则。
    // OA 原始格式不携带这些状态，不为测试扩展输入契约。
    const row = required(baseline);
    const batch = required((await db().select().from(importBatches))[0]);
    const key = JSON.stringify([isIssue ? 'risk_items' : 'work_items', ref]);
    const state = required(batch.rowStates[key]);
    state.fingerprint = createHash('sha256')
      .update(JSON.stringify(row, Object.keys(row).sort()))
      .digest('hex');
    await db()
      .update(importBatches)
      .set({ rowStates: batch.rowStates })
      .where(eq(importBatches.id, batch.id));
    await changeSample((s) => {
      const rows = isIssue ? s.dailyReports : s.tasks;
      const next = rows.find((entry: { id: string }) => entry.id === ref);
      next.updatedAt = '2099-01-01T00:00:00Z';
      if (resolved) {
        next.resolved = true;
        next.solution = '虚构 OA 解决办法';
        next.resolvedById = 'u-left';
        next.resolvedAt = '2099-01-01T00:00:00Z';
      }
    });
    const preview = await run(true);
    expect(await db().select().from(table).where(eq(table.id, row.id))).toEqual(
      [row],
    );
    const report = await run();
    expect(report).toEqual({ ...preview, dryRun: false });
    expect(report.anomalies).not.toContainEqual(
      expect.objectContaining({ kind: 'local_modified', ref }),
    );
    const [after] = await db().select().from(table).where(eq(table.id, row.id));
    if (status === 'deferred' && !resolved) {
      expect(after).toMatchObject({
        handlerId: admin.userId,
        status,
        deferredUntil: '2099-02-01',
        deferredFrom: 'in_progress',
      });
      expect(report.anomalies).toContainEqual(
        expect.objectContaining({
          kind: 'handler_departed',
          ref,
          note: expect.stringContaining('改派为'),
        }),
      );
    } else {
      expect(after).toMatchObject(
        isIssue
          ? {
              handlerId: departed.id,
              status: 'closed',
              deferredUntil: null,
              deferredFrom: null,
              closeResult: resolved ? '虚构 OA 解决办法' : '虚构已关闭历史',
            }
          : { ownerId: departed.id, status },
      );
      expect(report.anomalies).not.toContainEqual(
        expect.objectContaining({
          kind: isIssue ? 'handler_departed' : 'owner_departed',
          ref,
        }),
      );
    }
    await run();
    expect(await db().select().from(table).where(eq(table.id, row.id))).toEqual(
      [after],
    );
  },
);
test('departed calendar participants import inactive while active participants remain active', async () => {
  await run();
  const left = await importedUser('u-left');
  const a = await importedUser('u-a');
  const participants = await db().select().from(eventParticipants);
  expect(participants.find((p) => p.userId === left.id)).toMatchObject({
    active: false,
  });
  expect(participants.find((p) => p.userId === a.id)).toMatchObject({
    active: true,
  });
});
test.each(['open', 'deferred', 'closed'] as const)(
  'a locally edited record still reports its departed handler when the preserved issue is %s',
  async (status) => {
    await run();
    const record = await recordBySourceId('rep-left-open');
    await callerFor(db(), admin).record.update({
      id: record.id,
      expectedVersion: record.version,
      doneText: '虚构本地记录修改',
    });
    const issue = await callerFor(db(), admin).risk.get({
      id: required(record.riskItemId),
    });
    if (status === 'deferred')
      await callerFor(db(), admin).risk.defer({
        id: issue.id,
        expectedVersion: issue.version,
        deferredUntil: '2099-01-01',
      });
    if (status === 'closed')
      await callerFor(db(), admin).risk.close({
        id: issue.id,
        expectedVersion: issue.version,
        closeResult: '虚构本地关闭',
      });
    // 模拟已有的离职处理人；本地修改保护优先于自动改派。
    await db()
      .update(riskItems)
      .set({ handlerId: (await importedUser('u-left')).id })
      .where(eq(riskItems.id, issue.id));
    const before = await db()
      .select()
      .from(riskItems)
      .where(eq(riskItems.id, issue.id));
    for (const dryRun of [true, false]) {
      const report = await run(dryRun);
      expect(
        report.anomalies.filter(
          (a) => a.kind === 'handler_departed' && a.ref === 'rep-left-open',
        ),
      ).toHaveLength(status === 'closed' ? 0 : 1);
      if (status !== 'closed') {
        const note = required(
          report.anomalies.find(
            (a) => a.kind === 'handler_departed' && a.ref === 'rep-left-open',
          ),
        ).note;
        expect(note).toContain('未改派');
        expect(note).toContain('synthetic-admin');
      }
    }
    expect(
      await db().select().from(riskItems).where(eq(riskItems.id, issue.id)),
    ).toEqual(before);
    expect(await recordBySourceId('rep-left-open')).toMatchObject({
      doneText: '虚构本地记录修改',
      riskItemId: record.riskItemId,
    });
  },
);
test('no OA password is ever imported and active accounts need a one-time password', async () => {
  await changeSample((s) => {
    s.users[0].password = 'synthetic-never-import';
    s.users[0].passwordHash = 'synthetic-never-import';
  });
  await run();
  const u = await importedUser('u-a');
  expect(u).toMatchObject({
    passwordHash: null,
    mustChangePassword: true,
    totpSecret: null,
  });
  await expect(
    login(db(), { loginName: u.loginName, password: 'synthetic-never-import' }),
  ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
});
test('memo mention states and event occurrence states are mapped', async () => {
  await run();
  expect(
    (await db().select().from(memoMentions)).map((r) => r.state).sort(),
  ).toEqual(['dismissed', 'done']);
  expect(
    (await db().select().from(eventOccurrenceStates))
      .map((r) => [r.date, r.state])
      .sort(),
  ).toEqual([
    ['2026-11-01', 'done'],
    ['2026-11-08', 'dismissed'],
  ]);
  expect((await db().select().from(events))[0]).toMatchObject({
    recurrence: 'weekly',
    meetingUrl: 'https://example.invalid/meeting',
    description: '纯合成说明',
  });
});
test('day threads keep comments, reactions and owner_seen_at', async () => {
  await run();
  const [day] = await db().select().from(dayThreads);
  expect(day?.ownerSeenAt?.toISOString()).toBe('2026-05-11T04:00:00.000Z');
  expect(
    await db()
      .select()
      .from(comments)
      .where(eq(comments.dayThreadId, required(day).id)),
  ).toHaveLength(1);
  expect(await db().select().from(reactions)).toHaveLength(3);
});
test('aiReminders are not imported and the raw file is archived as an admin-only attachment', async () => {
  const report = await run();
  expect(report.counts.aiReminders ?? 0).toBe(0);
  const [attachment] = await db().select().from(attachments);
  expect(attachment).toBeTruthy();
  expect(
    await readFile(
      join(temp, 'attachments', required(attachment).storageKey),
      'utf8',
    ),
  ).toBe(await readFile(file, 'utf8'));
  const app = buildServer(db());
  try {
    for (const [actor, status] of [
      [admin, 200],
      [await makeUser(db(), { mustChangePassword: false }), 403],
    ] as const) {
      const token = randomUUID();
      await db()
        .insert(sessions)
        .values({
          userId: actor.userId,
          tokenHash: tokenHash(token),
          expiresAt: new Date(Date.now() + 60000),
        });
      const response = await app.inject({
        url: `/attachments/${required(attachment).id}`,
        cookies: { teamhub_session: token },
      });
      expect(response.statusCode).toBe(status);
      if (status === 200)
        expect(response.body).toBe(await readFile(file, 'utf8'));
      else
        expect(response.json()).toMatchObject({
          code: 'FORBIDDEN',
          appCode: 'INACCESSIBLE',
        });
    }
    expect(
      (await app.inject({ url: `/attachments/${required(attachment).id}` }))
        .statusCode,
    ).toBe(403);
  } finally {
    await app.close();
  }
});
test('imported records follow the same visibility rules', async () => {
  await run();
  const owner = await importedUser('u-b');
  const leader = await makeUser(db());
  const manager = await makeUser(db(), { roles: ['team_manager'] });
  const stranger = await makeUser(db());
  const [group] = await db()
    .insert(groups)
    .values({ name: '合成小组', leaderId: leader.userId })
    .returning();
  await db()
    .update(users)
    .set({ groupId: required(group).id })
    .where(eq(users.id, owner.id));
  const orphan = await recordBySourceId('rep-orphan');
  const cases: [Actor, boolean][] = [
    [{ userId: owner.id, roles: [] }, true],
    [leader, true],
    [manager, true],
    [stranger, false],
  ];
  for (const [actor, visible] of cases) {
    const rows = await db()
      .select()
      .from(workRecords)
      .where(
        and(
          eq(workRecords.id, orphan.id),
          await visibleRecordsWhere(db(), actor),
        ),
      );
    expect(rows.length).toBe(visible ? 1 : 0);
  }
});
test('re-running the same file creates no duplicates', async () => {
  await run();
  const before = await counts();
  await run();
  expect(await counts()).toEqual(before);
  expect(await readdir(join(temp, 'attachments'))).toHaveLength(1);
});
test('re-import does not overwrite rows edited in TeamHub and reports them', async () => {
  await run();
  const row = await recordBySourceId('rep-z');
  await callerFor(db(), admin).record.update({
    id: row.id,
    expectedVersion: row.version,
    doneText: 'TeamHub 手工修改',
  });
  await changeSample((s) => {
    s.dailyReports[0].detail = 'OA 覆盖尝试';
    s.dailyReports[0].updatedAt = '2099-01-01T00:00:00Z';
  });
  const r = await run();
  expect((await recordBySourceId('rep-z')).doneText).toBe('TeamHub 手工修改');
  expect(r.anomalies).toContainEqual(
    expect.objectContaining({ kind: 'local_modified', ref: 'rep-z' }),
  );
});
test('dry run writes nothing and reports per-owner counts', async () => {
  const before = await counts();
  const r = await run(true);
  expect(await counts()).toEqual(before);
  expect(await readdir(temp)).toEqual(['synthetic.json']);
  expect(r.perOwner['u-a']?.dailyReports).toBe(2);
  expect(r.perOwner['u-b']?.dailyReports).toBe(1);
});
test('unknown fields are reported, not dropped silently', async () => {
  await changeSample((s) => {
    s.dailyReports[0].syntheticUnknown = '仅用于未知字段测试';
  });
  const r = await run(true);
  expect(r.anomalies).toContainEqual({
    kind: 'unknown_field',
    ref: 'rep-z',
    note: 'dailyReports.syntheticUnknown',
  });
});
test('weekIdToWeekStart maps 2026-W44 to the Sunday before its Monday', () => {
  expect(weekIdToWeekStart('2026-W44')).toBe('2026-10-25');
  expect(() => weekIdToWeekStart('2026-W99')).toThrow();
});
test('mapping roots accepts existing projects and releases', async () => {
  const project = await makeProject(db(), { rootOwnerId: admin.userId });
  const release = await makeRelease(db(), { rootOwnerId: admin.userId });
  for (const scope of [project, release]) {
    mapping.roots = { 'task-root': scope.id };
    const r = await run(true);
    expect(r.counts.tasks).toBe(sample.tasks.length);
  }
  mapping.roots = { 'task-root': release.id };
  await run();
  expect(
    (await db().select().from(workItems)).every(
      (r) => r.scopeId === release.id,
    ),
  ).toBe(true);
});
test('invalid task parent references roll back all rows and remove the staged archive', async () => {
  const before = await counts();
  await changeSample((s) => {
    s.tasks[0].parentId = 'no-such-parent';
  });
  await expect(run()).rejects.toMatchObject({
    code: 'VALIDATION',
    message: 'OA 任务父节点不存在',
  });
  expect(await counts()).toEqual(before);
  expect(await readdir(join(temp, 'attachments'))).toEqual([]);
});
test('simultaneous imports are idempotent', async () => {
  await Promise.all([run(), run()]);
  expect((await counts()).workRecords).toBe(sample.dailyReports.length);
  expect((await counts()).importBatches).toBe(1);
});
test('batch list is bounded and admin-only', async () => {
  await run();
  expect(
    (await callerFor(db(), admin).importer.list({ limit: 1 })).items,
  ).toHaveLength(1);
  const member = await makeUser(db(), { mustChangePassword: false });
  await expect(
    callerFor(db(), member).importer.list({ limit: 1 }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
});
test('stale OA notes do not create an issue on a record whose imported text is unchanged', async () => {
  await run();
  const before = (await counts()).riskItems;
  await changeSample((s) => {
    s.dailyReports[3].notes = '没有更新时间的旧系统新问题';
  });
  await run();
  expect(await recordBySourceId('rep-plain')).toMatchObject({
    problemText: '',
    riskItemId: null,
  });
  expect((await counts()).riskItems).toBe(before);
});
test('a newer orphaned report removes only its unchanged imported issue link', async () => {
  await run();
  await changeSample((s) => {
    s.dailyReports[0].taskId = 'now-missing';
    s.dailyReports[0].updatedAt = '2099-01-01T00:00:00Z';
  });
  await run();
  const row = await recordBySourceId('rep-z');
  expect(row.workItemId).toBeNull();
  expect(
    await db()
      .select()
      .from(riskItemLinks)
      .where(eq(riskItemLinks.riskItemId, required(row.riskItemId))),
  ).toEqual([]);
});
test('per-owner task counts include inherited owners', async () => {
  const r = await run(true);
  expect(r.perOwner['u-a']?.tasks).toBe(2);
  expect(r.perOwner['synthetic-admin']?.tasks).toBe(3);
  expect(r.perOwner['u-left']?.tasks ?? 0).toBe(0);
});
test('local edits of comments and mention states are preserved', async () => {
  await run();
  const [comment] = await db()
    .select()
    .from(comments)
    .where(eq(comments.sourceId, 'comment-memo'));
  const [mention] = await db()
    .select()
    .from(memoMentions)
    .where(eq(memoMentions.userId, (await importedUser('u-a')).id));
  await db()
    .update(comments)
    .set({ text: '本地修改留言', version: 2 })
    .where(eq(comments.id, required(comment).id));
  await db()
    .update(memoMentions)
    .set({ state: 'pending', version: 2 })
    .where(eq(memoMentions.id, required(mention).id));
  await changeSample((s) => {
    s.memos[0].updatedAt = '2099-01-01T00:00:00Z';
    s.memos[0].comments[0].updatedAt = '2099-01-01T00:00:00Z';
  });
  const r = await run();
  expect(
    (
      await db()
        .select()
        .from(comments)
        .where(eq(comments.id, required(comment).id))
    )[0]?.text,
  ).toBe('本地修改留言');
  expect(
    (
      await db()
        .select()
        .from(memoMentions)
        .where(eq(memoMentions.id, required(mention).id))
    )[0]?.state,
  ).toBe('pending');
  expect(
    r.anomalies.filter((a) => a.kind === 'local_modified').length,
  ).toBeGreaterThanOrEqual(2);
});
test('permission is checked even for dry-run and arbitrary attachment ids', async () => {
  const member = await makeUser(db(), { mustChangePassword: false });
  await expect(
    runImport(db(), {
      file,
      mapping,
      dryRun: true,
      actor: member,
      synthetic: true,
    }),
  ).rejects.toMatchObject({ code: 'INACCESSIBLE' });
  const app = buildServer(db());
  try {
    const response = await app.inject({ url: `/attachments/${randomUUID()}` });
    expect(response.statusCode).toBe(403);
  } finally {
    await app.close();
  }
});
test('the CLI resolves the existing administrator and prints only a dry-run report', async () => {
  const before = await counts();
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      '--import',
      'tsx',
      'src/cli/import-oa.ts',
      '--file',
      file,
      '--mapping',
      fileURLToPath(new URL('../fixtures/oa-mapping.yaml', import.meta.url)),
      '--dry-run',
      '--synthetic',
    ],
    {
      env: {
        ...process.env,
        DATABASE_URL: db().$client.options.connectionString,
      },
    },
  );
  expect(JSON.parse(stdout)).toMatchObject({
    dryRun: true,
    counts: { dailyReports: sample.dailyReports.length },
  });
  expect(stdout).not.toContain('synthetic-never-import');
  expect(await counts()).toEqual(before);
});
test('import preserves text verbatim, including whitespace and HTML-like content', async () => {
  const text = '  <img src=x onerror=alert(1)>  ';
  await changeSample((s) => {
    s.dailyReports[0].detail = text;
    s.dailyReports[0].comments[0].text = text;
  });
  await run();
  expect((await recordBySourceId('rep-z')).doneText).toBe(text);
  expect(
    (
      await db()
        .select()
        .from(comments)
        .where(eq(comments.sourceId, 'comment-resolved'))
    )[0]?.text,
  ).toBe(text);
});

// 审查 1：第二份合成导出的关联集合是目标集合，不只是新增列表。
async function associationSnapshot() {
  return {
    participants: await db()
      .select()
      .from(eventParticipants)
      .orderBy(eventParticipants.id),
    occurrences: await db()
      .select()
      .from(eventOccurrenceStates)
      .orderBy(eventOccurrenceStates.id),
    mentions: await db().select().from(memoMentions).orderBy(memoMentions.id),
  };
}
test.each(['clean', 'local-children', 'local-parents'] as const)(
  'newer OA withdrawals sync associations while preserving %s edits',
  async (mode) => {
    await run();
    const a = await importedUser('u-a');
    const b = await importedUser('u-b');
    const event = required((await db().select().from(events))[0]);
    const memo = required(
      (
        await db().select().from(memos).where(eq(memos.sourceId, 'memo-long'))
      )[0],
    );
    if (mode === 'local-children') {
      await db()
        .update(eventParticipants)
        .set({ version: 2 })
        .where(eq(eventParticipants.userId, a.id));
      await db()
        .update(eventOccurrenceStates)
        .set({ state: 'dismissed', version: 2 })
        .where(eq(eventOccurrenceStates.userId, a.id));
      await db()
        .update(memoMentions)
        .set({ state: 'done', version: 2 })
        .where(eq(memoMentions.userId, a.id));
    }
    if (mode === 'local-parents') {
      await callerFor(db(), admin).event.update({
        id: event.id,
        expectedVersion: event.version,
        title: '本地日程标题',
      });
      await callerFor(db(), admin).memo.update({
        id: memo.id,
        expectedVersion: memo.version,
        text: '本地备忘正文',
      });
    }
    // 非导入创建的子行不属于 OA 差异同步的删除范围。
    await db()
      .insert(eventParticipants)
      .values({ eventId: event.id, userId: admin.userId });
    await db().insert(eventOccurrenceStates).values({
      eventId: event.id,
      userId: admin.userId,
      date: '2026-11-01',
      state: 'done',
    });
    await db()
      .insert(memoMentions)
      .values({ memoId: memo.id, userId: admin.userId });
    await changeSample((s) => {
      s.events[0].updatedAt = '2099-01-01T00:00:00Z';
      s.events[0].participantIds = [];
      s.events[0].doneMentionDatesByUser = {};
      s.events[0].dismissedMentionDatesByUser = {};
      s.memos[0].updatedAt = '2099-01-01T00:00:00Z';
      s.memos[0].mentionUserIds = [];
      s.memos[0].dismissedMentionByIds = [];
      s.memos[0].mentionDoneByIds = [];
    });
    const before = await associationSnapshot();
    await run(true);
    expect(await associationSnapshot()).toEqual(before);
    const report = await run();
    const after = await associationSnapshot();
    expect(after.participants.some((p) => p.userId === b.id && p.active)).toBe(
      false,
    );
    expect(after.occurrences.some((p) => p.userId === b.id)).toBe(false);
    expect(after.mentions.some((p) => p.userId === b.id)).toBe(false);
    for (const rows of Object.values(after))
      expect(rows.some((r) => r.userId === admin.userId)).toBe(true);
    if (mode === 'local-children') {
      expect(after.participants.find((p) => p.userId === a.id)).toEqual(
        before.participants.find((p) => p.userId === a.id),
      );
      expect(after.occurrences.find((p) => p.userId === a.id)).toEqual(
        before.occurrences.find((p) => p.userId === a.id),
      );
      expect(after.mentions.find((p) => p.userId === a.id)).toEqual(
        before.mentions.find((p) => p.userId === a.id),
      );
      for (const ref of [
        JSON.stringify(['event-week', 'u-a']),
        JSON.stringify(['event-week', 'u-a', '2026-11-01']),
        JSON.stringify(['memo-long', 'u-a']),
      ]) {
        expect(report.anomalies).toContainEqual(
          expect.objectContaining({ kind: 'local_modified', ref }),
        );
      }
    } else {
      expect(
        after.participants.some((p) => p.userId === a.id && p.active),
      ).toBe(false);
      expect(after.occurrences.some((p) => p.userId === a.id)).toBe(false);
      expect(after.mentions.some((p) => p.userId === a.id)).toBe(false);
    }
    if (mode === 'local-parents') {
      expect((await db().select().from(events))[0]?.title).toBe('本地日程标题');
      expect(
        (await db().select().from(memos).where(eq(memos.id, memo.id)))[0]?.text,
      ).toBe('本地备忘正文');
    }
    const savedCounts = await counts();
    await run();
    expect(await counts()).toEqual(savedCounts);
    expect(await associationSnapshot()).toEqual(after);
  },
);
test('newer OA resets handled memo mentions and event occurrences to pending', async () => {
  await run();
  await changeSample((s) => {
    s.events[0].updatedAt = '2099-01-01T00:00:00Z';
    s.events[0].doneMentionDatesByUser = {};
    s.events[0].dismissedMentionDatesByUser = {};
    s.memos[0].updatedAt = '2099-01-01T00:00:00Z';
    s.memos[0].dismissedMentionByIds = [];
    s.memos[0].mentionDoneByIds = [];
  });
  await run();
  expect(await db().select().from(eventOccurrenceStates)).toEqual([]);
  const left = await importedUser('u-left');
  expect(
    (await db().select().from(eventParticipants))
      .filter((p) => p.userId !== left.id)
      .every((p) => p.active),
  ).toBe(true);
  expect((await db().select().from(memoMentions)).map((m) => m.state)).toEqual([
    'pending',
    'pending',
  ]);
});
test('old handling flags do not keep a removed participant or memo mention active', async () => {
  await run();
  const b = await importedUser('u-b');
  await changeSample((s) => {
    s.events[0].updatedAt = '2099-01-01T00:00:00Z';
    s.events[0].participantIds = ['u-a'];
    s.memos[0].updatedAt = '2099-01-01T00:00:00Z';
    s.memos[0].mentionUserIds = ['u-a'];
  });
  await run();
  expect(
    (
      await db()
        .select()
        .from(eventParticipants)
        .where(eq(eventParticipants.userId, b.id))
    )[0]?.active,
  ).toBe(false);
  expect(
    await db().select().from(memoMentions).where(eq(memoMentions.userId, b.id)),
  ).toEqual([]);
});

// 审查 2：父行的本地修改不阻止独立的新留言/回应。
test.each(['record', 'memo', 'thread'] as const)(
  'OA imports independent children after a local %s edit or read acknowledgement',
  async (kind) => {
    await run();
    const record = await recordBySourceId('rep-z');
    const memo = required(
      (
        await db().select().from(memos).where(eq(memos.sourceId, 'memo-long'))
      )[0],
    );
    const thread = required((await db().select().from(dayThreads))[0]);
    if (kind === 'record')
      await callerFor(db(), admin).record.update({
        id: record.id,
        expectedVersion: record.version,
        doneText: '本地记录正文',
      });
    if (kind === 'memo')
      await callerFor(db(), admin).memo.update({
        id: memo.id,
        expectedVersion: memo.version,
        text: '本地备忘正文',
      });
    if (kind === 'thread') {
      const owner = await importedUser('u-a');
      await db()
        .update(users)
        .set({ mustChangePassword: false })
        .where(eq(users.id, owner.id));
      await callerFor(db(), admin).feedback.commentDay({
        ownerId: owner.id,
        date: thread.workDate,
        text: '用于真实标记已读操作的合成反馈',
      });
      const api = callerFor(db(), { userId: owner.id, roles: [] });
      const shown = await api.feedback.getDay({
        ownerId: owner.id,
        date: thread.workDate,
      });
      await api.feedback.markSeen(required(shown.seen));
    }
    const parentTable =
      kind === 'record' ? workRecords : kind === 'memo' ? memos : dayThreads;
    const parentId =
      kind === 'record' ? record.id : kind === 'memo' ? memo.id : thread.id;
    const [before] = await db()
      .select()
      .from(parentTable)
      .where(eq(parentTable.id, parentId));
    const oldCommentId =
      kind === 'record'
        ? 'comment-resolved'
        : kind === 'memo'
          ? 'comment-memo'
          : 'comment-day';
    await db()
      .update(comments)
      .set({ text: '本地留言必须保留', version: 2 })
      .where(eq(comments.sourceId, oldCommentId));
    await changeSample((s) => {
      const parent =
        kind === 'record'
          ? s.dailyReports[0]
          : kind === 'memo'
            ? s.memos[0]
            : s.dayThreads[0];
      parent.updatedAt = '2099-01-01T00:00:00Z';
      parent.comments[0].updatedAt = '2099-01-01T00:00:00Z';
      parent.comments.push({
        id: `new-${kind}-comment`,
        authorId: 'u-b',
        text: '第二次导入的独立留言',
        createdAt: '2099-01-01T00:00:00Z',
      });
      if (kind === 'thread') parent.reactions['✅'] = ['u-a'];
    });
    const report = await run();
    expect(
      (
        await db()
          .select()
          .from(parentTable)
          .where(eq(parentTable.id, parentId))
      )[0],
    ).toEqual(before);
    const imported = await db()
      .select()
      .from(comments)
      .where(eq(comments.sourceId, `new-${kind}-comment`));
    expect(imported).toHaveLength(1);
    expect(imported[0]).toMatchObject({
      [kind === 'record'
        ? 'workRecordId'
        : kind === 'memo'
          ? 'memoId'
          : 'dayThreadId']: parentId,
      riskItemId: null,
    });
    expect(
      (
        await db()
          .select()
          .from(comments)
          .where(eq(comments.sourceId, oldCommentId))
      )[0]?.text,
    ).toBe('本地留言必须保留');
    expect(report.anomalies).toContainEqual(
      expect.objectContaining({ kind: 'local_modified', ref: oldCommentId }),
    );
    if (kind === 'thread')
      expect(await db().select().from(reactions)).toHaveLength(4);
    const saved = await counts();
    await run();
    expect(await counts()).toEqual(saved);
  },
);
test.each(['record', 'memo', 'thread'] as const)(
  'OA does not recreate children of a locally deleted %s parent',
  async (kind) => {
    await run();
    const record = await recordBySourceId('rep-plain');
    const memo = required(
      (
        await db().select().from(memos).where(eq(memos.sourceId, 'memo-long'))
      )[0],
    );
    const thread = required((await db().select().from(dayThreads))[0]);
    const parentTable =
      kind === 'record' ? workRecords : kind === 'memo' ? memos : dayThreads;
    const parentId =
      kind === 'record' ? record.id : kind === 'memo' ? memo.id : thread.id;
    const commentTarget =
      kind === 'record'
        ? comments.workRecordId
        : kind === 'memo'
          ? comments.memoId
          : comments.dayThreadId;
    await db().delete(comments).where(eq(commentTarget, parentId));
    if (kind === 'memo')
      await db().delete(memoMentions).where(eq(memoMentions.memoId, parentId));
    if (kind === 'thread')
      await db().delete(reactions).where(eq(reactions.dayThreadId, parentId));
    await db().delete(parentTable).where(eq(parentTable.id, parentId));
    await changeSample((s) => {
      const parent =
        kind === 'record'
          ? s.dailyReports[3]
          : kind === 'memo'
            ? s.memos[0]
            : s.dayThreads[0];
      parent.updatedAt = '2099-01-01T00:00:00Z';
      parent.comments.push({
        id: 'must-not-import',
        authorId: 'u-b',
        text: '已删除父行上的合成留言',
      });
    });
    const report = await run();
    expect(
      await db().select().from(parentTable).where(eq(parentTable.id, parentId)),
    ).toEqual([]);
    expect(
      await db()
        .select()
        .from(comments)
        .where(eq(comments.sourceId, 'must-not-import')),
    ).toEqual([]);
    expect(report.anomalies).toContainEqual(
      expect.objectContaining({
        kind: 'local_modified',
        ref:
          kind === 'record'
            ? 'rep-plain'
            : kind === 'memo'
              ? 'memo-long'
              : 'day-a',
      }),
    );
  },
);

// 审查 3：父对象的旧/缺失更新时间不能通过新增子行绕过更新门槛。
test.each(['missing', 'older', 'equal'] as const)(
  'OA %s parent timestamps reject added and removed derived states but still import independent comments',
  async (time) => {
    await run();
    const batch = required((await db().select().from(importBatches))[0]);
    const before = await associationSnapshot();
    await changeSample((s) => {
      const timestamp =
        time === 'missing'
          ? undefined
          : time === 'older'
            ? '2026-01-01T00:00:00Z'
            : batch.createdAt.toISOString();
      s.events[0].updatedAt = timestamp;
      s.events[0].participantIds = ['u-a', 'u-left'];
      s.events[0].doneMentionDatesByUser = { 'u-a': ['2026-11-15'] };
      s.events[0].dismissedMentionDatesByUser = {};
      s.memos[0].updatedAt = timestamp;
      s.memos[0].mentionUserIds = ['u-left'];
      s.memos[0].mentionDoneByIds = ['u-left'];
      s.memos[0].dismissedMentionByIds = [];
      s.memos[0].comments.push({
        id: 'independent-stale-parent',
        authorId: 'u-b',
        text: '父对象没有新时间的独立留言',
      });
    });
    const report = await run();
    expect(await associationSnapshot()).toEqual(before);
    for (const ref of ['event-week', 'memo-long'])
      expect(report.anomalies).toContainEqual(
        expect.objectContaining({ kind: 'oa_not_newer', ref }),
      );
    expect(
      await db()
        .select()
        .from(comments)
        .where(eq(comments.sourceId, 'independent-stale-parent')),
    ).toHaveLength(1);
  },
);
