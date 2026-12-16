import { agentRuns } from '../../api/src/core/agent/schema.js';
import type { Db } from '../../api/src/core/db.js';
import { agentSummaries } from '../../api/src/modules/aiSummary/schema.js';
import { sessions } from '../../api/src/modules/auth/schema.js';
import { tokenHash } from '../../api/src/modules/auth/service.js';
import { groups, users } from '../../api/src/modules/org/schema.js';
import { weeklyPlanItems } from '../../api/src/modules/plans/schema.js';
import { workRecords } from '../../api/src/modules/records/schema.js';
import {
  riskItemLinks,
  riskItems,
} from '../../api/src/modules/risks/schema.js';
import { scopeMembers, scopes } from '../../api/src/modules/scopes/schema.js';
import { workItems } from '../../api/src/modules/workitems/schema.js';

export const aiSummaryFixture = {
  session: 'fictional-ai-summary-root-session',
  leaderSession: 'fictional-ai-summary-leader-session',
  groupId: '00000000-0000-4000-8000-000000004002',
  scopeId: '00000000-0000-4000-8000-000000004001',
  date: '2026-11-01',
};
export async function seedAiSummary(db: Db) {
  const [leader] = await db
    .insert(users)
    .values({
      loginName: 'fictional-ai-summary-leader',
      displayName: '虚构摘要组长',
      mustChangePassword: false,
    })
    .returning();
  if (!leader) throw new Error('未创建摘要组长');
  await db.insert(groups).values({
    id: aiSummaryFixture.groupId,
    name: '虚构摘要小组',
    leaderId: leader.id,
  });
  await db.insert(sessions).values({
    userId: leader.id,
    tokenHash: tokenHash(aiSummaryFixture.leaderSession),
    expiresAt: new Date(Date.now() + 86400000),
  });
  const [root] = await db
    .insert(users)
    .values({
      loginName: 'fictional-ai-summary-root',
      groupId: aiSummaryFixture.groupId,
      displayName: '虚构摘要负责人',
      mustChangePassword: false,
    })
    .returning();
  if (!root) throw new Error('未创建摘要负责人');
  const [member] = await db
    .insert(users)
    .values({
      loginName: 'fictional-ai-summary-missing-member',
      groupId: aiSummaryFixture.groupId,
      displayName: '虚构历史缺失成员',
      mustChangePassword: false,
    })
    .returning();
  if (!member) throw new Error('未创建摘要成员');
  await db.insert(sessions).values({
    userId: root.id,
    tokenHash: tokenHash(aiSummaryFixture.session),
    expiresAt: new Date(Date.now() + 86400000),
  });
  await db.insert(scopes).values({
    id: aiSummaryFixture.scopeId,
    kind: 'project',
    name: '虚构摘要项目',
    rootOwnerId: root.id,
  });
  await db
    .insert(scopeMembers)
    .values({ scopeId: aiSummaryFixture.scopeId, userId: member.id });
  // 当前已经补交，因此实时结构化汇总不再缺失；第一版必须保留当时的名单。
  const [backfill] = await db
    .insert(workRecords)
    .values({
      ownerId: member.id,
      createdBy: member.id,
      updatedBy: member.id,
      scopeId: aiSummaryFixture.scopeId,
      workDate: aiSummaryFixture.date,
      doneText: '虚构后补记录',
      submittedAt: new Date('2026-11-02T09:00:00+08:00'),
    })
    .returning();
  if (!backfill) throw new Error('未创建补交记录');
  const [record] = await db
    .insert(workRecords)
    .values({
      ownerId: root.id,
      createdBy: root.id,
      updatedBy: root.id,
      scopeId: aiSummaryFixture.scopeId,
      workDate: aiSummaryFixture.date,
      doneText: '虚构摘要的原始依据',
    })
    .returning();
  const [risk] = await db
    .insert(riskItems)
    .values({
      kind: 'issue',
      title: '虚构摘要旧问题',
      handlerId: root.id,
      createdAt: new Date('2026-10-22T00:00:00+08:00'),
    })
    .returning();
  if (!record || !risk) throw new Error('未创建摘要来源');
  await db
    .insert(riskItemLinks)
    .values({ riskItemId: risk.id, scopeId: aiSummaryFixture.scopeId });
  const [run] = await db
    .insert(agentRuns)
    .values({
      feature: 'daily_summary',
      taskName: 'ai_daily_summary',
      promptVersion: 'test-only',
      params: {
        kind: 'daily',
        audience: { type: 'scope', id: aiSummaryFixture.scopeId },
        date: aiSummaryFixture.date,
      },
      sourceIds: [record.id, risk.id, backfill.id],
      status: 'succeeded',
      finishedAt: new Date(),
    })
    .returning();
  if (!run) throw new Error('未创建摘要运行');
  await db.insert(agentSummaries).values({
    kind: 'daily',
    audienceType: 'group',
    audienceId: aiSummaryFixture.groupId,
    periodStart: aiSummaryFixture.date,
    periodEnd: aiSummaryFixture.date,
    version: 1,
    runId: run.id,
    excludedScopeCount: 0,
    missing: [],
    lateRecordIds: [],
    sourceIds: [record.id, backfill.id],
    content: {
      highlights: [],
      blocked: [],
      decisionsNeeded: [],
      stillOpen: [],
      progress: [
        {
          title: '校验',
          text: '校验正文仅项目成员可见。',
          citations: [record.id],
        },
        {
          title: '联调',
          text: '联调正文仅项目成员可见。',
          citations: [backfill.id],
        },
      ].map((g) => ({
        ...g,
        scopeId: aiSummaryFixture.scopeId,
        themeWithoutScopeName: true,
        relatedSources: {
          scopeIds: [aiSummaryFixture.scopeId],
          workItemIds: [],
          riskIds: [],
        },
      })),
    },
  });
  for (const version of [1, 2])
    await db.insert(agentSummaries).values({
      kind: 'daily',
      audienceType: 'scope',
      audienceId: aiSummaryFixture.scopeId,
      periodStart: aiSummaryFixture.date,
      periodEnd: aiSummaryFixture.date,
      version,
      runId: run.id,
      sourceIds: [record.id, risk.id, ...(version === 2 ? [backfill.id] : [])],
      sourceMaxUpdatedAt: '2026-11-02T00:30:00Z',
      excludedScopeCount: 1,
      missing:
        version === 1 ? [{ userId: member.id, name: '虚构历史缺失成员' }] : [],
      lateRecordIds: [record.id],
      content: {
        ...(version === 1
          ? {
              done: [
                {
                  text: '虚构 AI 第 1 版摘要 <img onerror=alert(1)>',
                  citations: [record.id],
                },
              ],
            }
          : {
              highlights: [
                {
                  relatedSources: {
                    scopeIds: [aiSummaryFixture.scopeId],
                    workItemIds: [],
                    riskIds: [],
                  },
                  text: '虚构 AI 第 2 版摘要 <img onerror=alert(1)>',
                  why: '虚构交付原因',
                  citations: [record.id],
                },
              ],
              progress: [
                {
                  relatedSources: {
                    scopeIds: [aiSummaryFixture.scopeId],
                    workItemIds: [],
                    riskIds: [],
                  },
                  title: '虚构摘要项目 · 校验',
                  scopeId: aiSummaryFixture.scopeId,
                  text: '虚构分组进展',
                  citations: [record.id],
                },
                {
                  relatedSources: {
                    scopeIds: [aiSummaryFixture.scopeId],
                    workItemIds: [],
                    riskIds: [],
                  },
                  title: '虚构摘要项目 · 联调',
                  scopeId: aiSummaryFixture.scopeId,
                  text: '虚构联调反馈已补录',
                  citations: [backfill.id],
                },
              ],
            }),
        blocked: [],
        decisionsNeeded: [],
        stillOpen: [
          {
            text: '虚构问题尚未标记解决',
            citations: [risk.id],
            openSince: '2026-10-22',
          },
        ],
      },
    });
  // 无工作项计划不能进入项目受众，使用项目工作项建立精确依据。
  const [item] = await db
    .insert(workItems)
    .values({
      scopeId: aiSummaryFixture.scopeId,
      type: 'task',
      title: '虚构周计划工作项',
      ownerId: root.id,
    })
    .returning();
  if (!item) throw new Error('未创建周摘要工作项');
  const [plan] = await db
    .insert(weeklyPlanItems)
    .values({
      ownerId: root.id,
      workItemId: item.id,
      weekStart: aiSummaryFixture.date,
      detail: '虚构周计划完成核对',
    })
    .returning();
  if (!plan) throw new Error('未创建周摘要计划');
  await db.insert(agentSummaries).values({
    kind: 'weekly',
    audienceType: 'scope',
    audienceId: aiSummaryFixture.scopeId,
    periodStart: aiSummaryFixture.date,
    periodEnd: '2026-11-07',
    version: 1,
    runId: run.id,
    sourceIds: [record.id, plan.id],
    sourceMaxUpdatedAt: '2026-11-02T00:30:00Z',
    excludedScopeCount: 0,
    missing: [],
    lateRecordIds: [],
    planChecks: [
      {
        planItemId: plan.id,
        title: plan.detail,
        ownerId: root.id,
        completed: false,
      },
    ],
    content: {
      highlights: [
        {
          text: '虚构本周摘要',
          why: '需要核对',
          citations: [plan.id],
          planStatuses: [
            { planItemId: plan.id, title: plan.detail, completed: false },
          ],
          relatedSources: { workItemIds: [], scopeIds: [], riskIds: [] },
        },
      ],
      progress: [
        {
          title: '虚构交付',
          scopeId: aiSummaryFixture.scopeId,
          text: '交付计划已完成 100%。',
          citations: [plan.id],
          planStatuses: [
            { planItemId: plan.id, title: plan.detail, completed: false },
          ],
          relatedSources: {
            workItemIds: [item.id],
            scopeIds: [aiSummaryFixture.scopeId],
            riskIds: [],
          },
        },
      ],
      blocked: [],
      stillOpen: [],
      decisionsNeeded: [],
      nextWeek: [{ text: '虚构下周安排', citations: [plan.id] }],
      planNotes: [{ planItemId: plan.id, note: '虚构计划叙述' }],
    },
  });
}
