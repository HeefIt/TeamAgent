import { randomUUID } from 'node:crypto';
import { and, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { beforeEach, expect, test } from 'vitest';
import { runCommand } from '../../src/core/command.js';
import type { Db } from '../../src/core/db.js';
import {
  appSettings,
  auditEvents,
  notifications,
} from '../../src/core/schema.js';
import { userRoles } from '../../src/modules/auth/schema.js';
import {
  capabilities,
  capabilityCorrections,
  capabilityEvidence,
} from '../../src/modules/capabilities/schema.js';
import {
  capabilityReviewers,
  confirmedCapabilitiesOf,
  singlePointCapabilities,
} from '../../src/modules/capabilities/service.js';
import { jobDefinitions } from '../../src/modules/jobs/definitions.js';
import { domains, groups, users } from '../../src/modules/org/schema.js';
import { agentSuggestions } from '../../src/modules/suggestions/schema.js';
import { createSuggestion } from '../../src/modules/suggestions/service.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { testAgentDb, testDb } from '../helpers/db.js';
import { makeUser, makeWorkItem } from '../helpers/factory.js';
import { fixture } from '../records/fixture.js';

let db: Db;
let f: Awaited<ReturnType<typeof fixture>>;
let evidenceId: string;
let domainId: string;
const sourceRecordText = '虚构客户秘密正文：价格九十九，禁止出现在反查结果';
const candidate = () => ({
  name: '嵌入式驱动',
  domain: '虚构电子领域',
  scope: '虚构设备的驱动调试',
  experience: '完成虚构驱动联调',
  independentScope: '可独立定位基础时序问题，复杂问题与同事协作',
  limits: '未验证量产环境',
  lastEvidenceDate: '2026-05-01',
  evidenceIds: [evidenceId],
});

async function create(
  patch: Record<string, unknown> = {},
  subjectId = f.owner.userId,
) {
  const content = { ...candidate(), ...patch };
  return runCommand(
    db,
    { name: 'test.capability', actor: f.owner, input: content },
    (c) =>
      createSuggestion(c, {
        kind: 'capability_candidate',
        subjectType: 'user',
        subjectId,
        content,
        evidenceIds: content.evidenceIds,
        runId: null,
        proposedBy: f.owner.userId,
      }),
  );
}

async function accept(
  adjusted: Record<string, unknown> = { status: 'independent' },
) {
  const s = await create();
  const shown = await f.api(f.leader).suggestion.get(s);
  await f.api(f.leader).suggestion.decide({
    ...s,
    expectedVersion: 1,
    action: 'accept_adjusted',
    reason: '虚构审核确认',
    adjusted: {
      confidentialityChecked: true,
      ...(shown.capabilityVersion != null
        ? { capabilityVersion: shown.capabilityVersion }
        : {}),
      ...adjusted,
    },
  });
  const [row] = await db
    .select()
    .from(capabilities)
    .where(eq(capabilities.userId, f.owner.userId));
  if (!row) throw new Error('未建立正式能力');
  return row;
}

async function inaccessible(p: Promise<unknown>) {
  await expect(p).rejects.toMatchObject({
    code: 'FORBIDDEN',
    cause: { code: 'INACCESSIBLE' },
  });
}

beforeEach(async () => {
  db = testDb();
  f = await fixture(db);
  evidenceId = (await f.create({ doneText: sourceRecordText })).id;
  const [domain] = await db
    .insert(domains)
    .values({ name: `虚构电子领域-${randomUUID()}` })
    .returning();
  if (!domain) throw new Error('未创建虚构领域');
  domainId = domain.id;
  // 同一测试文件的用例共用库，领域名称用唯一值，再由 create 的候选值指定。
  await db
    .update(domains)
    .set({ name: `虚构旧领域-${randomUUID()}` })
    .where(eq(domains.name, '虚构电子领域'));
  await db
    .update(domains)
    .set({ name: '虚构电子领域' })
    .where(eq(domains.id, domainId));
});

test('AT-02: candidate → member note → lead accepts → formal record with evidence', async () => {
  const s = await create();
  await f.api().suggestion.memberNote({
    ...s,
    expectedVersion: 1,
    kind: 'confirm',
    text: '虚构本人确认',
  });
  await f.api(f.leader).suggestion.decide({
    ...s,
    expectedVersion: 2,
    action: 'accept_adjusted',
    reason: '虚构审核',
    adjusted: {
      status: 'collaborative',
      confidentialityChecked: true,
      experience: '人工脱敏后的经验',
    },
  });
  const result = await f.api().capability.mine({});
  expect(result.items).toEqual([
    expect.objectContaining({
      userId: f.owner.userId,
      name: '嵌入式驱动',
      domainId,
      experienceText: '人工脱敏后的经验',
      status: 'collaborative',
      confirmedBy: f.leader.userId,
      version: 1,
      independentScope: candidate().independentScope,
      evidence: [
        { kind: 'work_record', id: evidenceId, title: '2026-11-01 工作记录' },
      ],
    }),
  ]);
  const row = result.items[0];
  expect(row?.confirmedAt).toBeTruthy();
  expect(
    await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, row?.id ?? randomUUID())),
  ).toEqual([
    expect.objectContaining({
      actorId: f.leader.userId,
      action: 'capability.accept',
      before: null,
    }),
  ]);
});

test('accepting a new capability requires the reviewer to pick a status', async () => {
  const s = await create();
  for (const adjusted of [
    { confidentialityChecked: true },
    { status: 'needs_recheck', confidentialityChecked: true },
    { status: 'independent' },
    { status: 'independent', confidentialityChecked: false },
  ]) {
    await expect(
      f.api(f.admin).suggestion.decide({
        ...s,
        expectedVersion: 1,
        action: 'accept_adjusted',
        reason: '',
        adjusted,
      }),
    ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  }
  await expect(
    f.api(f.leader).suggestion.decide({
      ...s,
      expectedVersion: 1,
      action: 'accept',
      reason: '',
    }),
  ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  await f.api(f.leader).suggestion.decide({
    ...s,
    expectedVersion: 1,
    action: 'accept_adjusted',
    reason: '',
    adjusted: { status: 'collaborative', confidentialityChecked: true },
  });
  expect((await f.api().capability.mine({})).items[0]?.status).toBe(
    'collaborative',
  );
});

test('accepting an update keeps the existing status unless the reviewer changes it', async () => {
  const row = await accept({ status: 'collaborative' });
  await accept({ experience: '新增虚构经验' });
  expect((await f.api().capability.mine({})).items).toEqual([
    expect.objectContaining({
      id: row.id,
      status: 'collaborative',
      version: 2,
      experienceText: '新增虚构经验',
    }),
  ]);
  await accept({ status: 'independent' });
  expect((await f.api().capability.mine({})).items[0]?.status).toBe(
    'independent',
  );
  expect(
    await db
      .select()
      .from(capabilityEvidence)
      .where(eq(capabilityEvidence.capabilityId, row.id)),
  ).toHaveLength(1);
});

test('an update without a capability version cannot overwrite a newer manual correction', async () => {
  const row = await accept();
  const s = await create({ experience: '虚构候选中的旧描述' });
  const shown = await f.api(f.leader).suggestion.get(s);
  await f.api(f.leader).capability.update({
    id: row.id,
    expectedVersion: 1,
    experienceText: '另一端已保存的人工更正',
    confidentialityChecked: true,
  });
  await expect(
    f.api(f.leader).suggestion.decide({
      ...s,
      expectedVersion: shown.version,
      action: 'accept_adjusted',
      reason: '',
      adjusted: {
        experience: '审核页面的旧描述',
        confidentialityChecked: true,
      },
    }),
  ).rejects.toMatchObject({ cause: { code: 'STALE_VERSION' } });
  expect((await f.api().capability.mine({})).items[0]).toMatchObject({
    id: row.id,
    version: 2,
    experienceText: '另一端已保存的人工更正',
  });
  expect(
    (
      await db
        .select()
        .from(agentSuggestions)
        .where(eq(agentSuggestions.id, s.id))
    )[0]?.status,
  ).toBe('pending');
});

test('the reviewed capability version is required for updates, including admin acceptance', async () => {
  const row = await accept({ status: 'collaborative' });
  const s = await create({ experience: '虚构更新候选描述' });
  const shown = await f.api(f.leader).suggestion.get(s);
  expect(shown).toMatchObject({
    capabilityStatus: 'collaborative',
    capabilityVersion: 1,
  });
  expect((await f.api(f.leader).suggestion.listForMe({})).items).toContainEqual(
    expect.objectContaining({ id: s.id, capabilityVersion: 1 }),
  );
  const evidenceBefore = await db
    .select()
    .from(capabilityEvidence)
    .where(eq(capabilityEvidence.capabilityId, row.id));
  const auditBefore = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectId, row.id));
  // 即使正式记录尚未变化，更新也必须携带读取时的版本。
  await expect(
    f.api(f.leader).suggestion.decide({
      ...s,
      expectedVersion: shown.version,
      action: 'accept_adjusted',
      reason: '',
      adjusted: { confidentialityChecked: true },
    }),
  ).rejects.toMatchObject({ cause: { code: 'STALE_VERSION' } });
  await f.api(f.leader).capability.update({
    id: row.id,
    expectedVersion: 1,
    experienceText: '经人工更正的描述',
    confidentialityChecked: true,
  });
  for (const actor of [f.leader, f.admin]) {
    for (const capabilityVersion of [
      undefined,
      null,
      shown.capabilityVersion,
      '2',
      0,
    ]) {
      await expect(
        f.api(actor).suggestion.decide({
          ...s,
          expectedVersion: shown.version,
          action: 'accept_adjusted',
          reason: '',
          adjusted: { confidentialityChecked: true, capabilityVersion },
        }),
      ).rejects.toMatchObject({ cause: { code: 'STALE_VERSION' } });
    }
  }
  expect((await f.api().capability.mine({})).items[0]).toMatchObject({
    version: 2,
    experienceText: '经人工更正的描述',
    status: 'collaborative',
  });
  expect(
    await db
      .select()
      .from(capabilityEvidence)
      .where(eq(capabilityEvidence.capabilityId, row.id)),
  ).toEqual(evidenceBefore);
  expect(
    await db.select().from(auditEvents).where(eq(auditEvents.objectId, row.id)),
  ).toHaveLength(auditBefore.length + 1);
  expect(
    await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.objectId, s.id),
          eq(auditEvents.action, 'suggestion.decide'),
        ),
      ),
  ).toEqual([]);
  const refreshed = await f.api(f.leader).suggestion.get(s);
  expect(refreshed.capabilityVersion).toBe(2);
  await f.api(f.leader).suggestion.decide({
    ...s,
    expectedVersion: refreshed.version,
    action: 'accept_adjusted',
    reason: '重新核对后采纳',
    adjusted: {
      confidentialityChecked: true,
      capabilityVersion: refreshed.capabilityVersion,
    },
  });
  expect((await f.api().capability.mine({})).items[0]).toMatchObject({
    version: 3,
    experienceText: '虚构更新候选描述',
    status: 'collaborative',
  });
});

test('two candidates reviewed against the same formal capability version cannot both overwrite it', async () => {
  const row = await accept();
  const first = await create({ experience: '虚构候选甲' });
  const second = await create({ experience: '虚构候选乙' });
  const results = await Promise.allSettled(
    [first, second].map((s) =>
      f.api(f.leader).suggestion.decide({
        ...s,
        expectedVersion: 1,
        action: 'accept_adjusted',
        reason: '',
        adjusted: { confidentialityChecked: true, capabilityVersion: 1 },
      }),
    ),
  );
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter((r) => r.status === 'rejected')).toEqual([
    expect.objectContaining({
      reason: expect.objectContaining({
        cause: expect.objectContaining({ code: 'STALE_VERSION' }),
      }),
    }),
  ]);
  expect((await f.api().capability.mine({})).items[0]).toMatchObject({
    id: row.id,
    version: 2,
  });
  const suggestions = await db
    .select()
    .from(agentSuggestions)
    .where(sql`${agentSuggestions.id} in (${first.id}, ${second.id})`);
  expect(suggestions.map((s) => s.status).sort()).toEqual([
    'accepted_adjusted',
    'pending',
  ]);
});

test('a team manager outside any group gets admins as capability reviewers, never themself', async () => {
  const second = await makeUser(db, { roles: ['admin'] });
  const rollback = new Error('回滚临时审核人设置');
  await expect(
    db.transaction(async (tx) => {
      // 只在本事务中调整在职账号和角色，结束时回滚。
      await tx
        .update(users)
        .set({ status: 'departed' })
        .where(
          notInArray(users.id, [
            f.manager.userId,
            f.admin.userId,
            second.userId,
          ]),
        );
      await tx
        .insert(userRoles)
        .values({ userId: f.manager.userId, role: 'admin' });
      expect(await capabilityReviewers(tx, f.manager.userId)).toEqual(
        [f.admin.userId, second.userId].sort(),
      );
      await tx
        .update(users)
        .set({ status: 'departed' })
        .where(inArray(users.id, [f.admin.userId, second.userId]));
      expect(await capabilityReviewers(tx, f.manager.userId)).toEqual([]);
      throw rollback;
    }),
  ).rejects.toBe(rollback);
  expect(
    await db
      .select({ status: users.status })
      .from(users)
      .where(eq(users.id, f.owner.userId)),
  ).toEqual([{ status: 'active' }]);
});

test('the reviewer is the direct lead; members without a group lead go to team managers', async () => {
  expect(await capabilityReviewers(db, f.owner.userId)).toEqual([
    f.leader.userId,
  ]);
  const s = await create();
  await db
    .update(groups)
    .set({ leaderId: f.outsider.userId })
    .where(eq(groups.id, f.group.id));
  await inaccessible(f.api(f.leader).suggestion.get(s));
  expect((await f.api(f.outsider).suggestion.get(s)).canDecide).toBe(true);
  await db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.outsider.userId));
  expect(await capabilityReviewers(db, f.owner.userId)).toContain(
    f.manager.userId,
  );
  expect((await f.api(f.manager).suggestion.get(s)).canDecide).toBe(true);
  await db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.owner.userId));
  await f.api(f.manager).suggestion.decide({
    ...s,
    expectedVersion: 1,
    action: 'accept_adjusted',
    reason: '',
    adjusted: { status: 'practicing', confidentialityChecked: true },
  });
  expect(
    await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.action, 'capability.accept'),
          eq(auditEvents.actorId, f.manager.userId),
        ),
      ),
  ).toEqual([expect.objectContaining({ actingAs: 'team_manager' })]);
});

test('a leader in their own group can read their capabilities with either UUID casing', async () => {
  const capability = await accept();
  await db
    .update(groups)
    .set({ leaderId: f.owner.userId })
    .where(eq(groups.id, f.group.id));
  for (const userId of [f.owner.userId, f.owner.userId.toUpperCase()]) {
    const page = await f.api().capability.forUser({ userId });
    expect(page.items).toMatchObject([
      {
        id: capability.id,
        userId: f.owner.userId,
        canRequestCorrection: true,
        canEdit: false,
      },
    ]);
  }
});

test('visibility: self, own group lead, team manager, admin; others INACCESSIBLE', async () => {
  await accept();
  for (const actor of [f.owner, f.leader, f.manager, f.admin]) {
    expect(
      (await f.api(actor).capability.forUser({ userId: f.owner.userId })).items,
    ).toHaveLength(1);
  }
  for (const actor of [f.member, f.root, f.outsider]) {
    await inaccessible(
      f.api(actor).capability.forUser({ userId: f.owner.userId }),
    );
    await inaccessible(
      f.api(actor).capability.forGroup({ groupId: f.group.id }),
    );
  }
  for (const actor of [f.leader, f.manager, f.admin]) {
    expect(
      (await f.api(actor).capability.forGroup({ groupId: f.group.id })).items,
    ).toHaveLength(1);
  }
  await inaccessible(
    f.api(f.admin).capability.forUser({ userId: randomUUID() }),
  );
  await inaccessible(
    f.api(f.admin).capability.forGroup({ groupId: randomUUID() }),
  );
});

test('search is limited to group leads, scope owners, team managers, business and admin', async () => {
  await accept();
  const business = await makeUser(db, {
    roles: ['business'],
    mustChangePassword: false,
  });
  for (const actor of [f.leader, f.root, f.manager, business, f.admin]) {
    expect(
      await f.api(actor).capability.search({ q: '嵌入式驱动' }),
    ).toContainEqual(expect.objectContaining({ userId: f.owner.userId }));
  }
  await inaccessible(f.api().capability.search({ q: '嵌入式驱动' }));
  await inaccessible(f.api(f.member).capability.search({ q: '嵌入式驱动' }));
});

test('search hits carry the confirmed description and evidence counts but no source text', async () => {
  const item = await makeWorkItem(db, {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
    title: '虚构来源工作项保密标题',
  });
  await create({ evidenceIds: [evidenceId, item.id] }).then((s) =>
    f.api(f.admin).suggestion.decide({
      ...s,
      expectedVersion: 1,
      action: 'accept_adjusted',
      reason: '',
      adjusted: { status: 'independent', confidentialityChecked: true },
    }),
  );
  const [hit] = (
    await f.api(f.root).capability.search({ q: '嵌入式驱动' })
  ).filter((h) => h.userId === f.owner.userId);
  expect(Object.keys(hit ?? {}).sort()).toEqual([
    'capability',
    'departed',
    'description',
    'evidenceCount',
    'evidenceKinds',
    'name',
    'userId',
  ]);
  expect(hit).toMatchObject({
    capability: '嵌入式驱动',
    evidenceCount: 2,
    evidenceKinds: ['work_item', 'work_record'],
  });
  expect(hit?.description).toContain('完成虚构驱动联调');
  expect(JSON.stringify(hit)).not.toContain(sourceRecordText);
  expect(JSON.stringify(hit)).not.toContain(item.title);
  expect(JSON.stringify(hit)).not.toContain(evidenceId);
  expect(await f.api(f.root).capability.search({ q: '基础时序' })).toEqual([]);
  expect(
    (await f.api(f.root).capability.search({ q: '驱动调试' })).filter(
      (h) => h.userId === f.owner.userId,
    ),
  ).toHaveLength(1);
  expect(
    (await f.api(f.root).capability.search({ q: '驱动联调' })).filter(
      (h) => h.userId === f.owner.userId,
    ),
  ).toHaveLength(1);
});

test('evidence the viewer cannot read shows the restricted text', async () => {
  const item = await makeWorkItem(db, {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
    title: '虚构私密工作项',
  });
  const s = await create({ evidenceIds: [evidenceId, item.id] });
  await inaccessible(f.api(f.leader).suggestion.get(s)); // 组长没有来源工作项权限。
  const shown = await f.api(f.admin).suggestion.get(s);
  expect(shown.evidence.find((e) => e.id === item.id)?.href).toBe(
    `#/workitems/${item.id}`,
  );
  await f.api(f.admin).suggestion.decide({
    ...s,
    expectedVersion: 1,
    action: 'accept_adjusted',
    reason: '',
    adjusted: { status: 'independent', confidentialityChecked: true },
  });
  // 更换组长后正式记录仍可见；旧来源按实时权限隐藏。
  await db
    .update(groups)
    .set({ leaderId: f.outsider.userId })
    .where(eq(groups.id, f.group.id));
  const [row] = (
    await f.api(f.outsider).capability.forUser({ userId: f.owner.userId })
  ).items;
  expect(row?.evidence).toEqual([
    { restricted: true, text: '依据来自一条你无权查看的记录' },
    { kind: 'work_record', id: evidenceId, title: '2026-11-01 工作记录' },
  ]);
  expect(JSON.stringify(row)).not.toContain(item.id);
  expect(JSON.stringify(row)).not.toContain(item.title);
  const self = (await f.api().capability.mine({})).items[0];
  expect(self?.evidence).toContainEqual({
    kind: 'work_item',
    id: item.id,
    title: item.title,
  });
});

test('a member requests a correction; the reviewer handles it and the history stays', async () => {
  const row = await accept();
  const correction = await f.api().capability.requestCorrection({
    capabilityId: row.id,
    text: '虚构经验应说明协作范围',
  });
  await inaccessible(
    f
      .api(f.outsider)
      .capability.requestCorrection({ capabilityId: row.id, text: '冒充本人' }),
  );
  await inaccessible(
    f
      .api()
      .capability.handleCorrection({ id: correction.id, result: '自行通过' }),
  );
  await db
    .update(groups)
    .set({ leaderId: f.outsider.userId })
    .where(eq(groups.id, f.group.id));
  await inaccessible(
    f
      .api(f.leader)
      .capability.handleCorrection({ id: correction.id, result: '旧组长' }),
  );
  await f.api(f.outsider).capability.update({
    id: row.id,
    expectedVersion: row.version,
    status: 'collaborative',
    experienceText: '更正后的虚构经验',
    confidentialityChecked: true,
  });
  await f
    .api(f.outsider)
    .capability.handleCorrection({ id: correction.id, result: '已核对并修订' });
  const history = await db
    .select()
    .from(capabilityCorrections)
    .where(eq(capabilityCorrections.id, correction.id));
  expect(history).toEqual([
    expect.objectContaining({
      status: 'handled',
      text: '虚构经验应说明协作范围',
      result: '已核对并修订',
      handledBy: f.outsider.userId,
    }),
  ]);
  expect(
    (await f.api().capability.mine({})).items[0]?.corrections,
  ).toHaveLength(1);
  await expect(
    f
      .api(f.outsider)
      .capability.handleCorrection({ id: correction.id, result: '覆盖历史' }),
  ).rejects.toMatchObject({ cause: { code: 'INVALID_STATE' } });
  expect(
    await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, correction.id)),
  ).toHaveLength(2);
});

test('capabilities unverified for review_cycle_days become needs_recheck and notify the reviewer', async () => {
  const row = await accept();
  await db
    .update(appSettings)
    .set({ value: '30' })
    .where(eq(appSettings.key, 'review_cycle_days'));
  const job = jobDefinitions.find((j) => j.name === 'capability_recheck');
  expect(job).toBeDefined();
  if (!job) return;
  for (const at of [
    '2026-05-30T10:00',
    '2026-05-31T00:00',
    '2026-05-31T23:30',
  ]) {
    const outside = new Date(`${at}:00+08:00`);
    expect(await job.dueRunKey(db, outside)).toBeNull();
    await job.run(db, outside);
  }
  expect((await f.api().capability.mine({})).items[0]?.status).toBe(
    'independent',
  );
  const morning = new Date('2026-05-31T09:00:00+08:00');
  expect(await job.dueRunKey(db, morning)).toBe('2026-05-31');
  await job.run(db, morning);
  await job.run(db, new Date('2026-06-01T09:00:00+08:00'));
  expect((await f.api().capability.mine({})).items[0]).toMatchObject({
    status: 'needs_recheck',
    version: 2,
  });
  expect(
    await db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.kind, 'capability_recheck'),
          eq(notifications.objectId, row.id),
        ),
      ),
  ).toEqual([expect.objectContaining({ recipientId: f.leader.userId })]);
});

test('singlePointCapabilities lists independent capabilities held by exactly one active member', async () => {
  const row = await accept();
  expect(await singlePointCapabilities(db)).toContainEqual({
    capability: row.name,
    domainId,
    userId: f.owner.userId,
  });
  const other = await makeUser(db, { mustChangePassword: false });
  const s = await create({}, other.userId);
  await f.api(f.manager).suggestion.decide({
    ...s,
    expectedVersion: 1,
    action: 'accept_adjusted',
    reason: '',
    adjusted: { status: 'independent', confidentialityChecked: true },
  });
  expect(
    (await singlePointCapabilities(db)).filter((r) => r.domainId === domainId),
  ).toEqual([]);
  await db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, other.userId));
  expect(await singlePointCapabilities(db)).toContainEqual({
    capability: row.name,
    domainId,
    userId: f.owner.userId,
  });
  const confirmed = await confirmedCapabilitiesOf(db, [
    f.owner.userId,
    other.userId,
  ]);
  expect(confirmed.get(f.owner.userId)).toEqual([
    { id: row.id, name: row.name, status: 'independent' },
  ]);
  expect(confirmed.has(other.userId)).toBe(false);
  expect(await confirmedCapabilitiesOf(db, [])).toEqual(new Map());
});

test('a departed member keeps records, marked departed', async () => {
  const row = await accept();
  await db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.owner.userId));
  expect(
    (await f.api(f.leader).capability.forUser({ userId: f.owner.userId }))
      .items[0],
  ).toMatchObject({ id: row.id, departed: true });
  expect(
    await f.api(f.root).capability.search({ q: '嵌入式驱动' }),
  ).toContainEqual(
    expect.objectContaining({ userId: f.owner.userId, departed: true }),
  );
});

test('the agent role cannot write capabilities', async () => {
  const row = await accept();
  const agent = testAgentDb();
  for (const table of [
    'capabilities',
    'capability_evidence',
    'capability_corrections',
  ]) {
    expect(
      (await agent.execute(sql.raw(`select * from ${table} limit 1`))).rows
        .length,
    ).toBeGreaterThanOrEqual(0);
    for (const statement of [
      `insert into ${table} default values`,
      `update ${table} set id = id`,
      `delete from ${table}`,
    ])
      await expect(agent.execute(sql.raw(statement))).rejects.toThrow(
        /permission denied/,
      );
  }
  expect((await f.api().capability.mine({})).items[0]?.id).toBe(row.id);
});

test('manual updates enforce privacy confirmation, reviewer authority, versions and idempotency', async () => {
  const row = await accept();
  const update = {
    id: row.id,
    expectedVersion: 1,
    status: 'collaborative' as const,
    confidentialityChecked: true,
  };
  await inaccessible(f.api().capability.update(update));
  await expect(
    f
      .api(f.admin)
      .capability.update({ ...update, confidentialityChecked: false }),
  ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  const key = randomUUID();
  const [a, b] = await Promise.all([
    f.api(f.leader, key).capability.update(update),
    f.api(f.leader, key).capability.update(update),
  ]);
  expect(a).toEqual(b);
  await expect(f.api(f.leader).capability.update(update)).rejects.toMatchObject(
    { cause: { code: 'STALE_VERSION' } },
  );
  await db
    .update(groups)
    .set({ leaderId: f.outsider.userId })
    .where(eq(groups.id, f.group.id));
  await inaccessible(f.api(f.leader, key).capability.update(update));
  expect((await f.api().capability.mine({})).items[0]?.version).toBe(2);
});

test('acceptance cannot attach unregistered evidence or create a half-written formal record', async () => {
  const s = await create();
  await expect(
    f.api(f.admin).suggestion.decide({
      ...s,
      expectedVersion: 1,
      action: 'accept_adjusted',
      reason: '',
      adjusted: {
        status: 'independent',
        confidentialityChecked: true,
        evidenceIds: [randomUUID()],
      },
    }),
  ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  expect((await f.api().capability.mine({})).items).toEqual([]);
  expect(
    (
      await db
        .select()
        .from(agentSuggestions)
        .where(eq(agentSuggestions.id, s.id))
    )[0]?.status,
  ).toBe('pending');
  // 来源的工作项访问权限被撤销时，不能继续查看或采纳候选。
  const item = await makeWorkItem(db, {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
  });
  const candidateWithItem = await create({ evidenceIds: [item.id] });
  expect((await f.api().suggestion.get(candidateWithItem)).canMemberNote).toBe(
    true,
  );
  await db
    .update(workItems)
    .set({ scopeId: f.unrelated.id })
    .where(eq(workItems.id, item.id));
  await inaccessible(f.api(f.root).suggestion.get(candidateWithItem));
});

test('renaming a candidate to an existing capability returns VALIDATION without changing the formal record', async () => {
  const row = await accept({ status: 'collaborative' });
  const s = await create({ name: '虚构待改名能力' });
  await expect(
    f.api(f.leader).suggestion.decide({
      ...s,
      expectedVersion: 1,
      action: 'accept_adjusted',
      reason: '',
      adjusted: {
        name: row.name,
        status: 'independent',
        confidentialityChecked: true,
      },
    }),
  ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  expect((await f.api().capability.mine({})).items).toEqual([
    expect.objectContaining({
      id: row.id,
      version: 1,
      status: 'collaborative',
    }),
  ]);
  expect(
    (
      await db
        .select()
        .from(agentSuggestions)
        .where(eq(agentSuggestions.id, s.id))
    )[0]?.status,
  ).toBe('pending');
});
