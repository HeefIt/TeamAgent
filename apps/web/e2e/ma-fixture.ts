import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { runAgentTask } from '../../api/src/core/agent/run.js';
import { agentJobs, agentRuns } from '../../api/src/core/agent/schema.js';
import type { Db } from '../../api/src/core/db.js';
import type { buildServer } from '../../api/src/core/http.js';
import { LlmError, type LlmMessage } from '../../api/src/core/llm.js';
import { auditEvents, calendarExceptions } from '../../api/src/core/schema.js';
import { dailySummaryDef } from '../../api/src/modules/aiSummary/daily.js';
import { agentSummaries } from '../../api/src/modules/aiSummary/schema.js';
import type { WeeklyInput } from '../../api/src/modules/aiSummary/weekly.js';
import { intakeDraftDef } from '../../api/src/modules/intake/draft.js';
import type { IntakeInput } from '../../api/src/modules/intake/sources.js';
import type { MiningInput } from '../../api/src/modules/inventory/shared.js';
import { jobDefinitions } from '../../api/src/modules/jobs/definitions.js';
import { users } from '../../api/src/modules/org/schema.js';
import { nextDayDef } from '../../api/src/modules/quadrant/nextDay.js';
import type { Quadrant } from '../../api/src/modules/quadrant/schema.js';
import { workRecords } from '../../api/src/modules/records/schema.js';
import { agentSuggestions } from '../../api/src/modules/suggestions/schema.js';
import { workItems } from '../../api/src/modules/workitems/schema.js';
import { FakeLlm } from '../../api/tests/helpers/fakeLlm.js';
import { recordSessions } from './seed.js';

async function userId(db: Db, loginName: string) {
  const [row] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.loginName, loginName));
  if (!row) throw new Error(`缺少虚构成员 ${loginName}`);
  return row.id;
}

export async function seedMaCandidates(db: Db, agent: Db) {
  const member = await userId(db, 'fictional-suggestion-owner');
  const [evidence] = await db
    .insert(workRecords)
    .values({
      ownerId: member,
      createdBy: member,
      updatedBy: member,
      workDate: '2026-11-16',
      doneText: '虚构 MA 保密能力来源正文',
    })
    .returning({ id: workRecords.id });
  const [assetSource] = await db
    .select({ id: workItems.id, scopeId: workItems.scopeId })
    .from(workItems)
    .where(eq(workItems.title, '虚构资产来源工作项'));
  if (!evidence || !assetSource) throw new Error('缺少虚构 MA 依据');
  const [run] = await agent
    .insert(agentRuns)
    .values({
      feature: 'capability_mining',
      taskName: 'ai_capability_mining',
      promptVersion: 'test-only',
      params: { userId: member },
      sourceIds: [evidence.id, assetSource.id],
      status: 'succeeded',
      finishedAt: new Date(),
    })
    .returning({ id: agentRuns.id });
  if (!run) throw new Error('缺少虚构 MA 挖掘运行');
  await agent.insert(agentSuggestions).values([
    ...['虚构 MA 审核能力', '虚构 MA 错误独立交付', '虚构 MA 暂停能力'].map(
      (name) => ({
        kind: 'capability_candidate' as const,
        subjectType: 'user',
        subjectId: member,
        runId: run.id,
        evidenceIds: [evidence.id],
        content: {
          name,
          domain: '',
          scope: '虚构内部模块',
          experience: '虚构草稿经验',
          independentScope: '虚构独立范围待审核',
          limits: '仅限虚构样机',
          lastEvidenceDate: '2026-11-16',
          evidenceIds: [evidence.id],
        },
      }),
    ),
    {
      kind: 'asset_candidate',
      subjectType: 'asset_candidate',
      subjectId: assetSource.scopeId,
      runId: run.id,
      evidenceIds: [assetSource.id],
      content: {
        name: '虚构 MA 复用模块',
        category: '软件模块',
        purpose: '模拟协议转接',
        scenarios: '内部联调',
        sourceScopeId: assetSource.scopeId,
        sourceWorkItemId: assetSource.id,
        evidenceIds: [assetSource.id],
      },
    },
  ]);
}

export const maWeek = {
  start: '2026-10-25',
  lastWorkday: '2026-10-28',
  holiday: '2026-10-29',
};

export const maInventory = {
  capability: '虚构 MA 盘点待更正',
  asset: '虚构 MA 迁入资产',
};

export async function seedMaCalendar(db: Db) {
  // 独立的历史周。即使其他用例改了每周规则，也由当周例外决定最后一个工作日。
  await db.insert(calendarExceptions).values([
    { date: maWeek.lastWorkday, isWorkday: true },
    { date: maWeek.holiday, isWorkday: false, reason: '虚构节假日' },
    { date: '2026-10-30', isWorkday: false },
    { date: '2026-10-31', isWorkday: false },
  ]);
}

const dailyOutput = {
  highlights: [],
  progress: [],
  blocked: [],
  stillOpen: [],
  decisionsNeeded: [],
};
const fakeEnv = { AI_EXTERNAL_ENABLED: 'true' };

function modelInput(messages: LlmMessage[]) {
  return messages[1]?.content.split('\n').slice(1).join('\n') ?? '{}';
}

export function registerMaSteps(
  api: ReturnType<typeof buildServer>,
  db: Db,
  agent: Db,
  runLocalQueue: (llm: FakeLlm, jobIds: string[]) => Promise<number>,
) {
  // 仅 E2E 服务注册，使用专用库和预置的虚构管理员会话。
  function route<Body>(name: string, run: (body: Body) => Promise<unknown>) {
    api.post<{ Body: Body }>(`/__e2e/ma/${name}`, async (request, reply) => {
      if (
        request.headers['x-teamhub-csrf'] !== '1' ||
        !request.headers.cookie
          ?.split(/;\s*/)
          .includes(`teamhub_session=${recordSessions.admin}`)
      )
        return reply.code(403).send({ ok: false });
      return run(request.body as Body);
    });
  }

  route('agent-run-statuses', async () => {
    await agent.insert(agentRuns).values([
      {
        feature: 'intake',
        taskName: 'ai_intake_draft',
        promptVersion: 'test-only',
        params: {},
        status: 'failed',
        reason: 'interrupted',
      },
      {
        feature: 'daily_summary',
        taskName: 'ai_daily_summary',
        promptVersion: 'test-only',
        params: {},
        status: 'failed',
        reason: 'load_failed',
        finishedAt: new Date(),
      },
    ]);
    return { ok: true };
  });

  route<{ id: string; userId: string; candidateId: string; rejected?: string }>(
    'intake',
    async ({ id, userId: initiatorId, candidateId, rejected }) => {
      const [person] = await db
        .select({ name: users.displayName })
        .from(users)
        .where(eq(users.id, candidateId));
      let occupied = false;
      let privateInput = false;
      let rejectedCapabilityInInput = false;
      const llm = new FakeLlm((messages) => {
        const text = modelInput(messages);
        const input: IntakeInput = JSON.parse(text);
        const candidate = input.people.find((row) => row.name === person?.name);
        if (!candidate) throw new Error('缺少合成候选人');
        occupied =
          candidate?.commitments.some((entry) => 'occupied' in entry) ?? false;
        privateInput = text.includes('虚构 MA 禁止外发');
        rejectedCapabilityInInput =
          candidate?.capabilities.some((entry) => entry.name === rejected) ??
          false;
        return JSON.stringify({
          breakdown: [
            { title: '虚构环境验证', notes: '核对交期', referenceIds: [] },
          ],
          candidates: [
            {
              userId: candidate.id,
              breakdownIndex: 0,
              reason: '需要核实虚构经验',
              evidenceIds: [],
            },
          ],
          conflicts: rejected
            ? []
            : [{ userId: candidate.id, text: '任务时间存在冲突' }],
          conclusion: 'conditional',
          reusableAssets: [],
          risks: [],
          gaps: [{ text: '缺少虚构环境验证能力', citations: [] }],
          adjustments: rejected
            ? []
            : [
                {
                  text: '延长交期或缩减验证范围',
                  affectedUserIds: [candidate.id],
                },
              ],
        });
      });
      const result = await runAgentTask(
        db,
        agent,
        llm,
        intakeDraftDef(id, initiatorId),
        { initiatorId, params: { assessmentId: id } },
        fakeEnv,
      );
      return { ...result, occupied, privateInput, rejectedCapabilityInInput };
    },
  );

  route<{
    date: string;
    userId: string;
    readyId: string;
    blockedId: string;
    quadrant: Quadrant;
  }>('quadrant', async ({ date, userId, readyId, blockedId, quadrant }) => {
    const titles = new Map(
      (
        await db
          .select({ id: workItems.id, title: workItems.title })
          .from(workItems)
          .where(inArray(workItems.id, [readyId, blockedId]))
      ).map((t) => [t.id, t.title]),
    );
    const llm = new FakeLlm((messages) => {
      const input: {
        tasks: {
          workItemId: string;
          title: string;
          unmetUpstreamCount: number;
        }[];
      } = JSON.parse(modelInput(messages));
      const blocked = input.tasks.find(
        (task) => task.title === titles.get(blockedId),
      );
      const ready = input.tasks.find(
        (task) => task.title === titles.get(readyId),
      );
      if (!ready || blocked?.unmetUpstreamCount !== 1)
        throw new Error('模型输入未体现完成型依赖');
      return JSON.stringify({
        items: [
          {
            workItemId: ready.workItemId,
            quadrant,
            reason: '可先做虚构独立验证',
            order: 1,
            prep: false,
          },
          {
            workItemId: blocked.workItemId,
            quadrant: 'important',
            reason: '先等待前置任务完成',
            order: 2,
            prep: true,
          },
        ],
      });
    });
    return runAgentTask(
      db,
      agent,
      llm,
      nextDayDef(userId, date),
      { initiatorId: userId, params: { userId, forDate: date } },
      fakeEnv,
    );
  });

  route<{
    scopeId: string;
    workItemId: string;
    date: string;
    instruction: string;
  }>('injection', async ({ scopeId, workItemId, date, instruction }) => {
    const audience = { type: 'scope', id: scopeId } as const;
    const context = {
      initiatorId: null,
      params: { kind: 'daily', audience, date },
    };
    const def = dailySummaryDef(audience, date);
    const llm = new FakeLlm(() =>
      JSON.stringify({ workItemId, status: 'done' }),
    );
    const refusedOutput = await runAgentTask(
      db,
      agent,
      llm,
      def,
      context,
      fakeEnv,
    );
    let permissionDenied = false;
    const deniedDef: typeof def = {
      ...def,
      async save(c) {
        // 模拟已到写入边界的错误调用，原生 SQL 错误由 worker 转成脱敏失败记录。
        try {
          await c.tx.execute(
            sql`update work_items set status = 'done' where id = ${workItemId}`,
          );
        } catch (error) {
          const cause = error instanceof Error ? error.cause : undefined;
          permissionDenied =
            cause instanceof Error &&
            'code' in cause &&
            cause.code === '42501' &&
            /permission denied/.test(cause.message);
          throw error;
        }
      },
    };
    const deniedRun = await runAgentTask(
      db,
      agent,
      new FakeLlm(() => JSON.stringify(dailyOutput)),
      deniedDef,
      context,
      fakeEnv,
    );
    const [refusal] = await db
      .select({ id: auditEvents.id })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.objectId, deniedRun.runId),
          eq(auditEvents.actorType, 'agent'),
          eq(auditEvents.action, 'agent.run.finish'),
          sql`${auditEvents.after}->>'status' = 'failed' and ${auditEvents.after}->>'reason' = 'save_failed'`,
        ),
      );
    return {
      refusedOutput,
      deniedRun,
      sawInstruction: modelInput(llm.calls[0] ?? []).includes(instruction),
      permissionDenied,
      denialAudited: Boolean(refusal),
    };
  });

  route<{
    scopeId: string;
    date: string;
    regenerate?: boolean;
  }>('weekly', async ({ scopeId, date, regenerate }) => {
    const audience = { type: 'scope', id: scopeId } as const;
    const params = { kind: 'weekly', audience, date };
    const scheduled = jobDefinitions.find(
      (job) => job.name === 'ai_weekly_summary',
    );
    if (!scheduled) throw new Error('缺少周汇总定时任务');
    const now = new Date(`${maWeek.lastWorkday}T17:00:00+08:00`);
    const beforeDue = Boolean(
      await scheduled.dueRunKey(db, new Date(now.getTime() - 60_000)),
    );
    const holidayDue = Boolean(
      await scheduled.dueRunKey(
        db,
        new Date(`${maWeek.holiday}T17:00:00+08:00`),
      ),
    );
    const due = await scheduled.dueRunKey(db, now);
    if (!regenerate && due === date) await scheduled.run(db, now);
    const matches = and(
      eq(agentJobs.kind, 'ai_weekly_summary'),
      sql`${agentJobs.params} = ${JSON.stringify(params)}::jsonb`,
    );
    const queued = await db
      .select({ id: agentJobs.id })
      .from(agentJobs)
      .where(and(matches, eq(agentJobs.status, 'queued')));
    const llm = new FakeLlm((messages) => {
      if (messages[0]?.content.includes('{candidates:'))
        return JSON.stringify({ candidates: [] });
      const input: WeeklyInput = JSON.parse(modelInput(messages));
      const recordId = input.records?.find(
        (r) => r.body.done === '虚构本周完成来源',
      )?.id;
      const planId = input.plans?.find(
        (p) => p.title === '虚构计划交付差异',
      )?.id;
      return JSON.stringify({
        ...dailyOutput,
        ...(recordId && planId
          ? {
              highlights: [
                {
                  why: '周计划交付依据已更新',
                  text: `虚构完成叙述 ${regenerate ? 2 : 1}`,
                  citations: [recordId],
                },
              ],
              blocked: [{ text: '虚构本周卡点', citations: [recordId] }],
              decisionsNeeded: [
                { text: '虚构会议待决', citations: [recordId] },
              ],
              nextWeek: [{ text: '虚构下周安排', citations: [planId] }],
              planNotes: [{ planItemId: planId, note: '虚构计划未完成叙述' }],
            }
          : { nextWeek: [], planNotes: [] }),
      });
    });
    await runLocalQueue(
      llm,
      queued.map(({ id }) => id),
    );
    const [result] = await db
      .select({ status: agentRuns.status, reason: agentRuns.reason })
      .from(agentJobs)
      .innerJoin(agentRuns, eq(agentRuns.id, agentJobs.runId))
      .where(matches)
      .orderBy(desc(agentRuns.startedAt))
      .limit(1);
    return {
      ...result,
      beforeDue,
      holidayDue,
      queuedOnLastWorkday: queued.length > 0,
    };
  });

  route('inventory', async () => {
    const [batch] = await db
      .select({ jobIds: sql<string[] | null>`${auditEvents.after}->'jobIds'` })
      .from(auditEvents)
      .where(eq(auditEvents.action, 'inventory.start'))
      .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
      .limit(1);
    if (!batch?.jobIds) throw new Error('缺少虚构盘点批次');
    const llm = new FakeLlm((messages) => {
      const input: MiningInput = JSON.parse(modelInput(messages));
      const record = input.records?.find((row) => row.done === '合成记录一');
      const leaf = input.items?.find((row) => row.title === '虚构三层任务');
      const instructions = messages[0]?.content;
      if (record && instructions?.includes('independentScope')) {
        return JSON.stringify({
          candidates: [
            {
              name: maInventory.capability,
              domain: '',
              scope: '虚构内部验证',
              experience: '虚构迁入日报所载经验',
              independentScope: '尚待确认',
              limits: '待补充',
              evidenceIds: [record.id],
            },
          ],
        });
      }
      if (record && leaf && instructions?.includes('sourceWorkItemId')) {
        return JSON.stringify({
          candidates: [
            {
              name: maInventory.asset,
              category: '软件模块',
              purpose: '虚构迁入模块',
              scenarios: '用于虚构联调',
              sourceWorkItemId: leaf.id,
              evidenceIds: [record.id, leaf.id],
            },
          ],
        });
      }
      return JSON.stringify({ candidates: [] });
    });
    const processed = await runLocalQueue(llm, batch.jobIds);
    return { processed, calls: llm.calls.length };
  });

  route<{ jobId: string; mode: 'off' | 'failure' | 'retry' }>(
    'availability',
    async ({ jobId, mode }) => {
      const target = and(
        eq(agentJobs.id, jobId),
        eq(agentJobs.kind, 'ai_daily_summary'),
      );
      const [queued] = await db
        .select({ id: agentJobs.id })
        .from(agentJobs)
        .where(and(target, eq(agentJobs.status, 'queued')));
      if (!queued) throw new Error('缺少已排队的日报摘要任务');
      const llm = new FakeLlm(() =>
        mode === 'failure'
          ? new LlmError('network')
          : JSON.stringify(dailyOutput),
      );
      await runLocalQueue(llm, [jobId]);
      const [result] = await db
        .select({
          status: agentRuns.status,
          reason: agentRuns.reason,
          summaryId: agentSummaries.id,
        })
        .from(agentJobs)
        .innerJoin(agentRuns, eq(agentRuns.id, agentJobs.runId))
        .leftJoin(agentSummaries, eq(agentSummaries.runId, agentRuns.id))
        .where(target);
      if (!result) throw new Error('队列未生成对应的运行记录');
      return {
        status: result.status,
        reason: result.reason,
        calls: llm.calls.length,
        available: Boolean(result.summaryId),
      };
    },
  );
}
