import { and, count, eq } from 'drizzle-orm';
import { agentJobs, agentRuns } from '../../api/src/core/agent/schema.js';
import type { Db, Queryable } from '../../api/src/core/db.js';
import type { buildServer } from '../../api/src/core/http.js';
import type { LlmClient } from '../../api/src/core/llm.js';
import { sessions } from '../../api/src/modules/auth/schema.js';
import { tokenHash } from '../../api/src/modules/auth/service.js';
import { dependencies } from '../../api/src/modules/dependencies/schema.js';
import { users } from '../../api/src/modules/org/schema.js';
import type { RiskAnalysisContent } from '../../api/src/modules/riskAssist/analysis.js';
import type { AnalysisData } from '../../api/src/modules/riskAssist/analysisInput.js';
import type { RiskCandidateContent } from '../../api/src/modules/riskAssist/scan.js';
import {
  riskItemLinks,
  riskItems,
} from '../../api/src/modules/risks/schema.js';
import {
  products,
  scopeMembers,
  scopes,
} from '../../api/src/modules/scopes/schema.js';
import { agentSuggestions } from '../../api/src/modules/suggestions/schema.js';
import { workItems } from '../../api/src/modules/workitems/schema.js';
import { FakeLlm } from '../../api/tests/helpers/fakeLlm.js';
import { recordSessions } from './seed.js';

export const riskAssistSessions = {
  root: 'fictional-risk-assist-root-session',
  member: 'fictional-risk-assist-member-session',
};

export const riskAssistScopes = {
  project: '7a100000-0000-4000-8000-000000000001',
  release: '7a100000-0000-4000-8000-000000000002',
  empty: '7a100000-0000-4000-8000-000000000003',
  other: '7a100000-0000-4000-8000-000000000004',
};

export const riskAssistItems = {
  local: '7a200000-0000-4000-8000-000000000001',
  downstream: '7a200000-0000-4000-8000-000000000002',
  disconnected: '7a200000-0000-4000-8000-000000000003',
  release: '7a200000-0000-4000-8000-000000000004',
};

export const riskAssistRisks = {
  analysis: '7a300000-0000-4000-8000-000000000001',
  blocked: '7a300000-0000-4000-8000-000000000002',
  private: '7a300000-0000-4000-8000-000000000003',
  skipped: '7a300000-0000-4000-8000-000000000004',
};

export const riskAnalysisConclusion = '虚构样机联调需要重新确认。';

export const riskCandidateTitles = {
  display: '虚构样机联调有延期风险',
  adjusted: '虚构接口检查可能阻塞',
  reject: '虚构待驳回风险',
  defer: '虚构待暂缓风险',
  unchanged: '虚构按推荐登记风险',
  release: '虚构版本候选',
};

async function seedRiskAssist(db: Queryable) {
  const [root, member] = await db
    .insert(users)
    .values([
      {
        loginName: 'fictional-risk-assist-root',
        displayName: '虚构风险项目负责人',
        mustChangePassword: false,
      },
      {
        loginName: 'fictional-risk-assist-member',
        displayName: '虚构风险项目成员',
        mustChangePassword: false,
      },
    ])
    .returning({ id: users.id });
  const [product] = await db
    .insert(products)
    .values({ name: '虚构风险辅助产品' })
    .returning();
  if (!root || !member || !product) throw new Error('缺少虚构风险辅助夹具');
  const expiresAt = new Date(Date.now() + 86_400_000);
  await db.insert(sessions).values([
    {
      userId: root.id,
      tokenHash: tokenHash(riskAssistSessions.root),
      expiresAt,
    },
    {
      userId: member.id,
      tokenHash: tokenHash(riskAssistSessions.member),
      expiresAt,
    },
  ]);

  await db.insert(scopes).values([
    {
      id: riskAssistScopes.project,
      kind: 'project',
      name: '虚构样机项目',
      rootOwnerId: root.id,
      status: 'active',
    },
    {
      id: riskAssistScopes.release,
      kind: 'release',
      name: '虚构样机版本',
      rootOwnerId: root.id,
      productId: product.id,
      status: 'active',
    },
    {
      id: riskAssistScopes.empty,
      kind: 'project',
      name: '虚构无候选项目',
      rootOwnerId: root.id,
      status: 'active',
      externalAiAllowed: false,
    },
    {
      id: riskAssistScopes.other,
      kind: 'project',
      name: '虚构对端保密项目',
      rootOwnerId: member.id,
      status: 'active',
    },
  ]);
  await db.insert(scopeMembers).values(
    [riskAssistScopes.project, riskAssistScopes.release].map((scopeId) => ({
      scopeId,
      userId: member.id,
    })),
  );
  await db.insert(workItems).values([
    {
      id: riskAssistItems.release,
      scopeId: riskAssistScopes.release,
      type: 'task',
      title: '虚构版本联调验证',
      ownerId: root.id,
    },
    {
      id: riskAssistItems.local,
      scopeId: riskAssistScopes.project,
      type: 'milestone',
      title: '虚构样机联调',
      ownerId: root.id,
      acceptanceOwnerId: root.id,
      closureState: 'open',
      status: 'in_progress',
      plannedDue: '2099-12-12',
    },
    {
      id: riskAssistItems.downstream,
      scopeId: riskAssistScopes.other,
      type: 'task',
      title: '虚构整机测试',
      ownerId: member.id,
      status: 'in_progress',
      plannedDue: '2099-12-13',
    },
    {
      id: riskAssistItems.disconnected,
      scopeId: riskAssistScopes.other,
      type: 'task',
      title: '虚构不可见工作标题',
      ownerId: member.id,
      status: 'done',
      plannedDue: '2099-12-14',
    },
  ]);
  await db.insert(dependencies).values({
    upstreamId: riskAssistItems.local,
    downstreamId: riskAssistItems.downstream,
    createdBy: root.id,
  });

  await db.insert(riskItems).values([
    {
      id: riskAssistRisks.analysis,
      title: '虚构联调事项',
      kind: 'risk',
      handlerId: member.id,
    },
    {
      id: riskAssistRisks.blocked,
      title: '虚构禁止外发事项',
      kind: 'risk',
      handlerId: root.id,
    },
    {
      id: riskAssistRisks.private,
      title: '虚构隐私分析事项',
      kind: 'risk',
      handlerId: member.id,
    },
    {
      id: riskAssistRisks.skipped,
      title: '虚构跳过分析事项',
      kind: 'risk',
      handlerId: member.id,
    },
  ]);
  await db.insert(riskItemLinks).values([
    { riskItemId: riskAssistRisks.analysis, workItemId: riskAssistItems.local },
    { riskItemId: riskAssistRisks.analysis, scopeId: riskAssistScopes.empty },
    { riskItemId: riskAssistRisks.blocked, scopeId: riskAssistScopes.empty },
    { riskItemId: riskAssistRisks.private, workItemId: riskAssistItems.local },
    { riskItemId: riskAssistRisks.skipped, workItemId: riskAssistItems.local },
  ]);

  const candidates = Object.entries(riskCandidateTitles).map(([key, title]) => {
    const release = key === 'release';
    const scopeId = release
      ? riskAssistScopes.release
      : riskAssistScopes.project;
    const evidenceIds = [
      release ? riskAssistItems.release : riskAssistItems.local,
    ];
    const content: RiskCandidateContent = {
      scenario: 'other',
      primaryTargetId: null,
      respondBy: '',
      kind: 'blocker',
      title,
      facts: [{ text: '虚构电源板重复烧毁', citations: evidenceIds }],
      impact: '虚构联调可能延期',
      affectedIds:
        key === 'display'
          ? [
              riskAssistItems.local,
              riskAssistItems.downstream,
              riskAssistItems.disconnected,
            ]
          : evidenceIds,
      suggestedLevel: 'L3',
      levelReason: '虚构关键节点受到影响',
      suggestedResponse: '虚构先确认替换安排',
      unknowns: '虚构供应商结论未知',
      targetIds: release ? [scopeId] : [scopeId, riskAssistItems.local],
    };
    return {
      kind: 'risk_candidate' as const,
      subjectType: 'scope' as const,
      subjectId: scopeId,
      content,
      evidenceIds,
    };
  });
  await db.insert(agentSuggestions).values(candidates);
}

export type AnalysisStep =
  | { action: 'run'; jobId: string; mode?: 'hold' | 'failed' }
  | { action: 'finish'; jobId: string }
  | { action: 'runs' };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fakeRiskAnalysis(mode: 'hold' | 'failed' | undefined) {
  const entered = deferred();
  const release = deferred();
  const llm = new FakeLlm((messages) => {
    if (mode === 'failed') return new Error('虚构模型调用失败');
    const input = JSON.parse(
      messages[1]?.content.split('\n').slice(1).join('\n') ?? '{}',
    ) as Pick<AnalysisData, 'items' | 'downstream'>;
    const local = input.items.find((item) => item.title === '虚构样机联调');
    const downstream = input.downstream.find(
      ({ item }) => item.title === '虚构整机测试',
    )?.item;
    if (!local || !downstream) throw new Error('模型输入缺少虚构联调工作项');
    const content: RiskAnalysisContent = {
      conclusion: riskAnalysisConclusion,
      affected: [
        {
          workItemId: local.id,
          why: '虚构联调需要重新排期',
          citations: [local.id],
        },
        {
          workItemId: downstream.id,
          why: '虚构整机工作依赖联调',
          citations: [],
        },
      ],
      deviation: '虚构验证进度可能推迟',
      suggestions: [{ text: '虚构复核联调安排', confirmBy: '验收负责人' }],
      unknowns: '虚构到货日期尚未确认',
      facts: [{ text: '虚构样机尚未完成联调', citations: [local.id] }],
    };
    return JSON.stringify(content);
  });
  const complete = llm.complete.bind(llm);
  llm.complete = async (messages, options) => {
    const result = await complete(messages, options);
    if (mode === 'hold') {
      entered.resolve();
      await release.promise;
    }
    return { ...result, usage: { inputTokens: 100, outputTokens: 0 } };
  };
  return { llm, entered: entered.promise, resume: release.resolve };
}

export function registerRiskAssistFixture(
  api: ReturnType<typeof buildServer>,
  db: Db,
  agent: Db,
  runQueue: (llm: LlmClient, jobIds: string[]) => Promise<number>,
) {
  let seeded: Promise<void> | undefined;
  const held = new Map<string, { resume: () => void; run: Promise<void> }>();

  async function runAnalysis(step: Extract<AnalysisStep, { action: 'run' }>) {
    const [job] = await db
      .select({ params: agentJobs.params })
      .from(agentJobs)
      .where(
        and(
          eq(agentJobs.id, step.jobId),
          eq(agentJobs.kind, 'ai_risk_analysis'),
          eq(agentJobs.status, 'queued'),
        ),
      );
    if (
      !Object.values(riskAssistRisks).some(
        (id) => id === job?.params.riskItemId,
      )
    )
      throw new Error('缺少本次用例的虚构分析任务');
    const { llm, entered, resume } = fakeRiskAnalysis(step.mode);
    const run = runQueue(llm, [step.jobId]).then((processed) => {
      if (processed !== 1) throw new Error('应只执行一条虚构分析任务');
    });
    if (step.mode !== 'hold') return run;
    try {
      await Promise.race([
        entered,
        run.then(() => {
          throw new Error('虚构分析任务没有进入模型调用');
        }),
      ]);
      held.set(step.jobId, { resume, run });
    } catch (error) {
      resume();
      throw error;
    }
  }

  api.post<{ Body: AnalysisStep | undefined }>(
    '/__e2e/risk-assist',
    async (request, reply) => {
      if (
        request.headers['x-teamhub-csrf'] !== '1' ||
        !request.headers.cookie
          ?.split(/;\s*/)
          .includes(`teamhub_session=${recordSessions.admin}`)
      )
        return reply.code(403).send({ ok: false });
      // 只在风险用例开始时载入，避免共享服务前面的盘点吸收这些项目和人员。
      seeded ??= db.transaction(seedRiskAssist).catch((error) => {
        seeded = undefined;
        throw error;
      });
      await seeded;
      const step = request.body;
      if (step?.action === 'runs') {
        await agent.insert(agentRuns).values(
          (
            [
              'no_changes',
              'quota_exhausted',
              'scope_external_disabled',
              'scope_inactive',
              'daily_limit',
            ] as const
          ).map((reason) => {
            const analysis = reason === 'daily_limit';
            return {
              feature: 'risk_assist' as const,
              taskName: analysis ? 'ai_risk_analysis' : 'ai_risk_scan',
              promptVersion: analysis ? 'risk-analysis-v1' : 'risk-scan-v1',
              params: analysis
                ? { riskItemId: riskAssistRisks.analysis }
                : { scopeId: riskAssistScopes.project, date: '2026-12-03' },
              status: 'skipped' as const,
              reason,
              finishedAt: new Date(),
            };
          }),
        );
        return { ok: true };
      }
      if (step?.action === 'run') {
        await runAnalysis(step);
        return { ok: true };
      }
      if (step?.action === 'finish') {
        const pending = held.get(step.jobId);
        if (!pending) throw new Error('缺少正在等待模型响应的虚构分析任务');
        held.delete(step.jobId);
        pending.resume();
        await pending.run;
        return { ok: true };
      }
      const [jobs] = await db
        .select({ total: count() })
        .from(agentJobs)
        .where(eq(agentJobs.feature, 'risk_assist'));
      return { riskJobs: jobs?.total ?? 0 };
    },
  );
}
