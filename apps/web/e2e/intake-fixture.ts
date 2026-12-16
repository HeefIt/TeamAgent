import { eq } from 'drizzle-orm';
import type { Db } from '../../api/src/core/db.js';
import type { LlmClient } from '../../api/src/core/llm.js';
import { appSettings } from '../../api/src/core/schema.js';
import { sessions, userRoles } from '../../api/src/modules/auth/schema.js';
import { tokenHash } from '../../api/src/modules/auth/service.js';
import { capabilities } from '../../api/src/modules/capabilities/schema.js';
import { users } from '../../api/src/modules/org/schema.js';
import { appRouter } from '../../api/src/router.js';
import { FakeLlm } from '../../api/tests/helpers/fakeLlm.js';

export const businessSession = 'fictional-intake-business-session';
export async function seedBusinessDraft(
  db: Db,
  reviewerId: string,
  runQueue: (llm: LlmClient, jobIds: string[]) => Promise<number>,
) {
  const [user] = await db
    .insert(users)
    .values({
      loginName: 'fictional-intake-business',
      displayName: '虚构承接商务',
      mustChangePassword: false,
      requiresDailyRecord: false,
    })
    .returning();
  if (!user) throw new Error('缺少合成商务成员');
  await db.insert(userRoles).values({ userId: user.id, role: 'business' });
  // 能力审核用例会更改自己的样例状态；这里为承接草稿保留独立的正式依据。
  const [engineer] = await db
    .insert(users)
    .values({
      loginName: 'fictional-intake-engineer',
      displayName: '虚构承接工程师',
      mustChangePassword: false,
      requiresDailyRecord: false,
    })
    .returning();
  if (!engineer) throw new Error('缺少合成能力成员');
  const capabilityName = '虚构承接样机联调';
  await db.insert(capabilities).values({
    userId: engineer.id,
    name: capabilityName,
    status: 'collaborative',
    scopeText: '原型',
    experienceText: '参与联调',
    independentScope: '测试准备',
    limitsText: '未验证量产',
    confirmedBy: reviewerId,
    confirmedAt: new Date(),
    lastVerifiedAt: new Date(),
  });
  await db.insert(sessions).values({
    userId: user.id,
    tokenHash: tokenHash(businessSession),
    expiresAt: new Date(Date.now() + 86400000),
  });
  const caller = appRouter.createCaller({
    db,
    actor: { userId: user.id, roles: ['business'] },
  });
  const { id } = await caller.intake.create({
    title: '商务自评合成原型',
    requirementsText: '完成原型联调',
    deadline: '2026-11-20',
  });
  const [prior] = await db
    .select()
    .from(appSettings)
    .where(eq(appSettings.key, 'ai_enabled'));
  if (!prior) throw new Error('缺少 AI 设置');
  try {
    await db
      .update(appSettings)
      .set({ value: 'true' })
      .where(eq(appSettings.key, 'ai_enabled'));
    const { jobId } = await caller.intake.requestDraft({ id });
    const llm = new FakeLlm((messages) => {
      const input = JSON.parse(
        messages[1]?.content.split('\n').slice(1).join('\n') ?? '{}',
      ) as {
        people: { id: string; capabilities: { id?: string; name: string }[] }[];
      };
      const member = input.people.find((p) =>
        p.capabilities.some((c) => c.name === capabilityName),
      );
      const cap = member?.capabilities.find((c) => c.name === capabilityName);
      if (!member || !cap) throw new Error('缺少合成能力');
      return JSON.stringify({
        breakdown: [{ title: '原型验证', notes: '虚构原型', referenceIds: [] }],
        candidates: [
          {
            breakdownIndex: 0,
            userId: member.id,
            reason: '参与原型验证',
            evidenceIds: cap.id ? [cap.id] : [],
          },
        ],
        conclusion: 'conditional',
        risks: [],
        gaps: [],
        reusableAssets: [],
        conflicts: [],
        adjustments: [],
      });
    });
    await runQueue(llm, [jobId]);
    if (!(await caller.intake.get({ id })).draft) {
      const job = await caller.agent.jobStatus({ jobId });
      throw new Error(
        `合成承接草稿未生成（${job.status}，${job.reason ?? '无运行原因'}）`,
      );
    }
  } finally {
    await db
      .update(appSettings)
      .set({ value: prior.value })
      .where(eq(appSettings.key, 'ai_enabled'));
  }
}
