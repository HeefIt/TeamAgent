import { eq } from 'drizzle-orm';
import { runCommand } from '../../api/src/core/command.js';
import type { Db } from '../../api/src/core/db.js';
import { sessions } from '../../api/src/modules/auth/schema.js';
import { tokenHash } from '../../api/src/modules/auth/service.js';
import {
  capabilities,
  capabilityEvidence,
} from '../../api/src/modules/capabilities/schema.js';
import { groups, users } from '../../api/src/modules/org/schema.js';
import { workRecords } from '../../api/src/modules/records/schema.js';
import { createSuggestion } from '../../api/src/modules/suggestions/service.js';

export const suggestionSessions = {
  owner: 'fictional-suggestion-owner-session',
  leader: 'fictional-suggestion-leader-session',
};

export async function seedSuggestions(db: Db) {
  const [leader, member] = await db
    .insert(users)
    .values([
      {
        loginName: 'fictional-suggestion-leader',
        displayName: '虚构建议组长',
        mustChangePassword: false,
      },
      {
        loginName: 'fictional-suggestion-owner',
        displayName: '虚构建议成员',
        mustChangePassword: false,
      },
    ])
    .returning();
  if (!leader || !member) throw new Error('未创建虚构建议成员');
  const [group] = await db
    .insert(groups)
    .values({
      name: '虚构建议小组',
      leaderId: leader.id,
    })
    .returning();
  if (!group) throw new Error('未创建虚构建议小组');
  await db
    .update(users)
    .set({ groupId: group.id })
    .where(eq(users.id, member.id));
  await db.insert(sessions).values([
    {
      userId: member.id,
      tokenHash: tokenHash(suggestionSessions.owner),
      expiresAt: new Date(Date.now() + 86400000),
    },
    {
      userId: leader.id,
      tokenHash: tokenHash(suggestionSessions.leader),
      expiresAt: new Date(Date.now() + 86400000),
    },
  ]);
  const [record] = await db
    .insert(workRecords)
    .values({
      ownerId: member.id,
      createdBy: member.id,
      updatedBy: member.id,
      workDate: '2026-11-17',
      doneText: '虚构建议来源',
    })
    .returning();
  if (!record) throw new Error('未创建虚构建议依据');
  // 使用正式注册器；能力审核的 E2E 不绕过服务端状态与保密校验。
  for (const name of [
    '虚构待采纳',
    '虚构待拒绝',
    '虚构待暂缓',
    '虚构本人留言',
    '虚构新增审核',
    '虚构并发审核能力',
    `虚构长内容${'x'.repeat(200)}`,
  ]) {
    await runCommand(
      db,
      {
        name: 'test.suggestion',
        actor: { userId: member.id, roles: [] },
        input: { name },
      },
      (c) =>
        createSuggestion(c, {
          kind: 'capability_candidate',
          subjectType: 'user',
          subjectId: member.id,
          content: {
            name,
            domain: '',
            scope: '虚构驱动适用范围',
            experience: '虚构协作经验',
            independentScope: '虚构独立承担范围',
            limits: '虚构未验证事项',
            lastEvidenceDate: '2026-11-17',
            evidenceIds: [record.id],
          },
          evidenceIds: [record.id],
          runId: null,
          proposedBy: member.id,
        }),
    );
  }
  const [restrictedRecord] = await db
    .insert(workRecords)
    .values({
      ownerId: leader.id,
      createdBy: leader.id,
      updatedBy: leader.id,
      workDate: '2026-11-16',
      doneText: '虚构来源保密正文不应出现在反查',
    })
    .returning();
  const formalValues = {
    userId: member.id,
    domainId: null,
    scopeText: '虚构接口调试',
    experienceText: '经审核的虚构经验',
    independentScope: '可独立定位虚构接口问题',
    limitsText: '未验证大规模场景',
    status: 'collaborative' as const,
    lastVerifiedAt: new Date('2026-11-17T00:00:00+08:00'),
    confirmedBy: leader.id,
    confirmedAt: new Date(),
  };
  const [formal, concurrentFormal] = await db
    .insert(capabilities)
    .values([
      { ...formalValues, name: '虚构已确认能力' },
      { ...formalValues, name: '虚构并发审核能力' },
    ])
    .returning();
  if (!formal || !concurrentFormal || !restrictedRecord)
    throw new Error('未创建虚构能力记录');
  await db.insert(capabilityEvidence).values([
    { capabilityId: formal.id, sourceKind: 'work_record', sourceId: record.id },
    {
      capabilityId: formal.id,
      sourceKind: 'work_record',
      sourceId: restrictedRecord.id,
    },
    {
      capabilityId: concurrentFormal.id,
      sourceKind: 'work_record',
      sourceId: record.id,
    },
  ]);
}
