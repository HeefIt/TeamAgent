import { rm } from 'node:fs/promises';
import { and, eq, sql } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';
import { enqueueAgentJob } from '../../src/core/agent/queue.js';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import type { Actor } from '../../src/core/authz.js';
import { todayInShanghai } from '../../src/core/calendar.js';
import { runCommand } from '../../src/core/command.js';
import { agentSummaries } from '../../src/modules/aiSummary/schema.js';
import { alerts } from '../../src/modules/alerts/schema.js';
import { assets } from '../../src/modules/assets/schema.js';
import { capabilities } from '../../src/modules/capabilities/schema.js';
import {
  intakeAssessments,
  intakeDrafts,
} from '../../src/modules/intake/schema.js';
import { qaAnswers, qaQuestions } from '../../src/modules/qa/schema.js';
import {
  quadrantPlacements,
  quadrantSuggestions,
} from '../../src/modules/quadrant/schema.js';
import { recordAssists } from '../../src/modules/recordAssist/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import {
  riskAnalyses,
  riskScanStates,
} from '../../src/modules/riskAssist/schema.js';
import { riskItems } from '../../src/modules/risks/schema.js';
import { scopeMembers } from '../../src/modules/scopes/schema.js';
import { agentSuggestions } from '../../src/modules/suggestions/schema.js';
import { testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';
import {
  actions,
  freshKey,
  listenModel,
  type ModelBody,
  pollOptions,
  prepare,
  setting,
  startWorker,
  state,
  type WorkerPiRoute,
  workerPiRoutes,
  writeEvidence,
} from '../p5/harness.js';
import { fixture } from '../records/fixture.js';

const date = '2026-11-01';
const summary = {
  highlights: [],
  progress: [],
  blocked: [],
  stillOpen: [],
  decisionsNeeded: [],
};
const weeklyOutput = { ...summary, nextWeek: [], planNotes: [] };
const requestPayload = <T>(request: ModelBody): T => {
  const content = request.messages.find(({ role }) => role === 'user')?.content;
  if (typeof content !== 'string') throw new Error('fixture payload missing');
  return JSON.parse(content.split('\n')[1] ?? '') as T;
};
const acceptAlias = (alias: string | undefined) => {
  if (!alias) throw new Error('missing fixture alias');
  expect(alias).toMatch(/^r\d+$/);
  return alias;
};

test.skipIf(!process.env.TEAMHUB_P5_EVIDENCE_DIR)(
  'the local Worker defaults to PI in every batch and still accepts explicit legacy overrides',
  async ({ onTestFinished }) => {
    const db = testDb();
    const model = await listenModel();
    const workers: Awaited<ReturnType<typeof startWorker>>[] = [];
    // 提交命令模拟独立 API 进程，也必须持有本测试库的外发许可；不向 API 注入模型端点。
    vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
    vi.stubEnv('AI_REAL_DATA_ALLOWED', 'false');
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      for (const worker of workers.reverse()) {
        await worker.kill();
        await rm(worker.home, { recursive: true, force: true });
      }
      await model.close();
    });
    await prepare('daily_summary');
    await setting('ai_feature_qa', 'true');
    const f = await fixture(db);
    const record = await f.create();
    const daily = { kind: 'daily', date, audience: { type: 'team' } } as const;
    const weekly = { ...daily, kind: 'weekly' } as const;
    const submitSummary = (params: typeof daily | typeof weekly) =>
      f.api(f.manager, freshKey()).aiSummary.regenerate(params);
    type Worker = (typeof workers)[number];
    type JobProof = Awaited<ReturnType<typeof terminal>>;
    type Stage = {
      name: string;
      pid: number;
      piFlags: Worker['piFlags'];
      firstRequest: number;
      jobs: JobProof[];
      exit?: Awaited<ReturnType<Worker['stopIdle']>>;
      requests?: number;
    };
    const stages: Stage[] = [];
    const enabled = new Set<WorkerPiRoute>();
    let active: Worker | undefined;
    let stage: Stage | undefined;

    async function end() {
      if (!active || !stage) return;
      expect(
        await db
          .select({ id: agentJobs.id })
          .from(agentJobs)
          .where(sql`${agentJobs.status} in ('queued', 'running')`),
      ).toEqual([]);
      expect(active.logs()).not.toMatch(/任务状态保存失败/);
      const exited = await active.stopIdle();
      expect(exited).toEqual(
        process.platform === 'win32'
          ? { code: null, signal: 'SIGKILL' }
          : { code: 0, signal: null },
      );
      stage.exit = exited;
      stage.requests = model.requests.length - stage.firstRequest;
      expect(model.errors).toEqual([]);
      await writeEvidence(`batch-${stage.name}`, stage);
      active = undefined;
    }
    async function switchTo(
      name: string,
      add: readonly WorkerPiRoute[],
      remove: readonly WorkerPiRoute[] = [],
    ) {
      await end();
      const prior = stage?.pid;
      for (const route of add) enabled.add(route);
      for (const route of remove) enabled.delete(route);
      active = await startWorker(model.url, {
        piRoutes: [...enabled],
        localEntry: true,
      });
      workers.push(active);
      expect(active.pid).toEqual(expect.any(Number));
      expect(active.pid).not.toBe(prior);
      if (!active.pid) throw new Error('worker process failed to start');
      // 证据记录实际注入的变量：已切 PI 的功能不传开关，未切的才显式传 false。
      expect(active.piFlags).toEqual(
        Object.fromEntries(
          workerPiRoutes
            .filter((route) => !enabled.has(route))
            .map((route) => [`AI_${route}_PI_ENABLED`, 'false']),
        ),
      );
      stage = {
        name,
        pid: active.pid,
        piFlags: active.piFlags,
        firstRequest: model.requests.length,
        jobs: [],
      };
      stages.push(stage);
    }
    async function terminal(
      route: WorkerPiRoute,
      jobId: string,
      requestCount: number,
    ) {
      await expect
        .poll(() => state(jobId), pollOptions)
        .toMatchObject({
          job: 'done',
          run: 'succeeded',
          reason: null,
          finishedAt: expect.any(Date),
          inputTokens: 11 * requestCount,
          outputTokens: 3 * requestCount,
        });
      const row = await state(jobId);
      if (!row.runId) throw new Error('finished job has no run');
      const jobAudit = await actions(jobId);
      const runAudit = await actions(row.runId);
      expect(
        jobAudit.filter((action) => action === 'agent.enqueue'),
      ).toHaveLength(1);
      expect(
        jobAudit.filter((action) => action === 'agent.job.claim'),
      ).toHaveLength(1);
      expect(
        runAudit.filter((action) => action === 'agent.run.start'),
      ).toHaveLength(1);
      expect(
        runAudit.filter((action) => action === 'agent.run.finish'),
      ).toHaveLength(1);
      return {
        route,
        engine: enabled.has(route) ? 'pi' : 'legacy',
        jobId,
        ...row,
        runId: row.runId,
        requestCount,
        jobAudit,
        runAudit,
      };
    }
    async function capture(route: WorkerPiRoute, index: number) {
      const wire = await model.next(index);
      expect(wire.body.stream === true).toBe(enabled.has(route));
      if (route === 'QA') expect(wire.body.tools?.length).toBeGreaterThan(0);
      else expect(wire.body.tools).toBeUndefined();
      return wire;
    }
    async function fixed(
      route: Exclude<WorkerPiRoute, 'QA'>,
      submit: () => Promise<{ jobId: string }>,
      payload: object | ((body: ModelBody) => object),
      inspect: (proof: JobProof) => Promise<unknown>,
    ) {
      const before = model.requests.length;
      const { jobId } = await submit();
      await expect
        .poll(
          async () =>
            model.requests.length > before ||
            (await state(jobId)).finishedAt !== null,
          pollOptions,
        )
        .toBe(true);
      if (model.requests.length === before) {
        const outcome = await state(jobId);
        throw new Error(
          `${route} settled without a request: ${outcome.job}/${outcome.run}/${outcome.reason}`,
        );
      }
      const wire = await capture(route, before);
      wire.reply(
        JSON.stringify(
          typeof payload === 'function' ? payload(wire.body) : payload,
        ),
      );
      const proof = await terminal(route, jobId, 1);
      expect(model.requests).toHaveLength(before + 1);
      await inspect(proof);
      stage?.jobs.push(proof);
    }
    function checkSummary(kind: 'daily' | 'weekly', version: number) {
      return async (proof: JobProof) => {
        const params = kind === 'daily' ? daily : weekly;
        const [row] = await db
          .select()
          .from(agentSummaries)
          .where(eq(agentSummaries.runId, proof.runId));
        expect(row).toMatchObject({
          kind,
          version,
          sourceIds: expect.arrayContaining([record.id]),
        });
        expect(await actions(row?.id ?? '')).toEqual(['aiSummary.generate']);
        expect(
          await f.api(f.manager).aiSummary.get({ ...params, version }),
        ).toMatchObject({ state: 'ready', version });
      };
    }
    async function qa(actor: Actor, text: string) {
      const before = model.requests.length;
      const api = f.api(actor).qa;
      const asked = await api.ask({ text });
      const [row] = await db
        .select({ id: qaQuestions.jobId })
        .from(qaQuestions)
        .where(eq(qaQuestions.id, asked.questionId));
      if (!row?.id) throw new Error('missing QA job');
      (await capture('QA', before)).tool('search', { keyword: f.task.title });
      const wire = await capture('QA', before + 1);
      const tool = wire.body.messages.find(
        ({ role }) => role === 'tool',
      )?.content;
      expect(typeof tool).toBe('string');
      const source = (
        JSON.parse(String(tool)) as { rows: { id: string; title: string }[] }
      ).rows.find(({ title }) => title === f.task.title);
      const answer = '虚构 P6 QA 已核对工作项';
      wire.reply(
        JSON.stringify({
          kind: 'answer',
          segments: [{ text: answer, citations: [acceptAlias(source?.id)] }],
          unknowns: [],
        }),
      );
      const proof = await terminal('QA', row.id, 2);
      expect(model.requests).toHaveLength(before + 2);
      expect(
        await db
          .select()
          .from(qaAnswers)
          .where(eq(qaAnswers.questionId, asked.questionId)),
      ).toMatchObject([
        {
          runId: proof.runId,
          kind: 'answer',
          segments: [{ text: answer, citations: [f.task.id] }],
        },
      ]);
      expect(
        (await api.conversation({ id: asked.conversationId })).questions[0]
          ?.answer?.segments[0],
      ).toMatchObject({ text: answer });
      stage?.jobs.push(proof);
    }

    await switchTo('00-legacy', []);
    await fixed(
      'DAILY_SUMMARY',
      () => submitSummary(daily),
      summary,
      checkSummary('daily', 1),
    );
    await qa(f.owner, '虚构 P6 旧路径问答');

    await switchTo('01-daily-qa', ['DAILY_SUMMARY', 'QA']);
    await fixed(
      'DAILY_SUMMARY',
      () => submitSummary(daily),
      summary,
      checkSummary('daily', 2),
    );
    await qa(f.owner, '虚构 P6 首批 PI 问答');
    // 首批之外再发一个旧路径样本，不能只靠进程配置断言开关隔离。
    await setting('ai_feature_weekly_summary', 'true');
    await fixed(
      'WEEKLY_SUMMARY',
      () => submitSummary(weekly),
      weeklyOutput,
      checkSummary('weekly', 1),
    );

    await switchTo('02-weekly-next-day', ['WEEKLY_SUMMARY', 'NEXT_DAY']);
    await fixed(
      'WEEKLY_SUMMARY',
      () => submitSummary(weekly),
      weeklyOutput,
      checkSummary('weekly', 2),
    );
    await setting('ai_feature_next_day', 'true');
    await f.api(f.owner, freshKey()).quadrant.place({
      workItemId: f.task.id,
      quadrant: 'important',
      expectedVersion: 0,
    });
    const placement = await db.select().from(quadrantPlacements);
    await fixed(
      'NEXT_DAY',
      () => f.api(f.owner, freshKey()).quadrant.regenerate({ forDate: date }),
      (wire) => ({
        items: requestPayload<{ tasks: { workItemId: string }[] }>(
          wire,
        ).tasks.map(({ workItemId }) => ({
          workItemId: acceptAlias(workItemId),
          quadrant: 'urgent',
          reason: '虚构次日建议',
          prep: false,
          order: 1,
        })),
      }),
      async (proof) => {
        expect(
          await db
            .select()
            .from(quadrantSuggestions)
            .where(eq(quadrantSuggestions.runId, proof.runId)),
        ).toMatchObject([
          { userId: f.owner.userId, items: [{ workItemId: f.task.id }] },
        ]);
        expect(await db.select().from(quadrantPlacements)).toEqual(placement);
      },
    );

    // 原定时入口会广播到所有对象；本轮只取指定虚构对象的一个真实队列作业。
    // 调度/授权/去重的业务入口另由 P4 基线覆盖，不把这里的单项注入当成跑过定时器。
    const enqueueOne = (job: Parameters<typeof enqueueAgentJob>[1]) =>
      runCommand(
        db,
        { name: 'p6.fixture.enqueueOne', actor: f.admin, input: job },
        (c) => enqueueAgentJob(c, { ...job, initiatorId: null }),
      );
    await switchTo('03-inventory-intake', [
      'CAPABILITY_MINING',
      'ASSET_MINING',
      'INTAKE_DRAFT',
    ]);
    await setting('ai_feature_capability_mining', 'true');
    await setting('ai_feature_intake', 'true');
    await db
      .insert(scopeMembers)
      .values({ scopeId: f.scope.id, userId: f.leader.userId });
    const miningItem = await makeWorkItem(db, {
      scopeId: f.scope.id,
      ownerId: f.owner.userId,
      title: '虚构评审可见能力证据',
    });
    const formalCapabilities = await db.select().from(capabilities);
    await fixed(
      'CAPABILITY_MINING',
      () =>
        enqueueOne({
          feature: 'capability_mining',
          kind: 'ai_capability_mining',
          params: { userId: f.owner.userId, since: null },
        }),
      (wire) => {
        const source = requestPayload<{
          items: { id: string; title: string }[];
        }>(wire).items.find(({ title }) => title === miningItem.title);
        return {
          candidates: [
            {
              name: '虚构接口校验能力',
              domain: '',
              scope: '虚构原型',
              experience: '验证虚构接口',
              independentScope: '',
              limits: '',
              evidenceIds: [acceptAlias(source?.id)],
            },
          ],
        };
      },
      async (proof) => {
        expect(
          await db
            .select()
            .from(agentSuggestions)
            .where(eq(agentSuggestions.runId, proof.runId)),
        ).toMatchObject([
          {
            subjectType: 'user',
            subjectId: f.owner.userId,
            status: 'pending',
            evidenceIds: [miningItem.id],
          },
        ]);
        expect(await db.select().from(capabilities)).toEqual(
          formalCapabilities,
        );
      },
    );
    await makeWorkItem(db, {
      scopeId: f.unrelated.id,
      ownerId: f.unrelatedRoot.userId,
      title: '虚构已验脚本',
      status: 'done',
    });
    const formalAssets = await db.select().from(assets);
    await fixed(
      'ASSET_MINING',
      () =>
        enqueueOne({
          feature: 'capability_mining',
          kind: 'ai_asset_mining',
          params: { scopeId: f.unrelated.id, since: null },
        }),
      (wire) => {
        const [source] = requestPayload<{ items: { id: string }[] }>(
          wire,
        ).items;
        const alias = acceptAlias(source?.id);
        return {
          candidates: [
            {
              name: '虚构脚本资产',
              category: '脚本',
              purpose: '检查虚构接口',
              scenarios: '下一次虚构原型',
              sourceWorkItemId: alias,
              evidenceIds: [alias],
            },
          ],
        };
      },
      async (proof) => {
        expect(
          await db
            .select()
            .from(agentSuggestions)
            .where(eq(agentSuggestions.runId, proof.runId)),
        ).toMatchObject([{ subjectId: f.unrelated.id, status: 'pending' }]);
        expect(await db.select().from(assets)).toEqual(formalAssets);
      },
    );
    const business = await makeUser(db, {
      roles: ['business'],
      mustChangePassword: false,
    });
    const intake = f.api(business).intake;
    const assessment = await intake.create({
      title: '虚构 P6 承接',
      requirementsText: '检查虚构接口',
      deadline: todayInShanghai(new Date()),
    });
    const intakeBefore = await db
      .select()
      .from(intakeAssessments)
      .where(eq(intakeAssessments.id, assessment.id));
    await fixed(
      'INTAKE_DRAFT',
      () => intake.requestDraft({ id: assessment.id }),
      {
        breakdown: [{ title: '虚构 P6 需求拆解', notes: '', referenceIds: [] }],
        candidates: [],
        conflicts: [],
        reusableAssets: [],
        conclusion: 'conditional',
        risks: [],
        gaps: [],
        adjustments: [],
      },
      async (proof) => {
        expect(
          await db
            .select()
            .from(intakeDrafts)
            .where(eq(intakeDrafts.runId, proof.runId)),
        ).toMatchObject([{ assessmentId: assessment.id, version: 1 }]);
        expect(
          await db
            .select()
            .from(intakeAssessments)
            .where(eq(intakeAssessments.id, assessment.id)),
        ).toEqual(intakeBefore);
        expect(await intake.get({ id: assessment.id })).toMatchObject({
          state: 'ready',
        });
      },
    );

    await switchTo('04-record-assist', ['RECORD_ASSIST']);
    await setting('ai_feature_record_assist', 'true');
    let assistRecord = '';
    await fixed(
      'RECORD_ASSIST',
      async () => {
        const { id } = await f.api(f.owner, freshKey()).record.create({
          ...f.fields(),
          workItemId: null,
          doneText: '虚构 P6 新建无关联日报',
        });
        assistRecord = id;
        const [job] = await db
          .select({ jobId: agentJobs.id })
          .from(agentJobs)
          .where(
            and(
              eq(agentJobs.kind, 'ai_record_assist'),
              sql`${agentJobs.params}->>'recordId'=${id}`,
            ),
          );
        if (!job) throw new Error('record assist trigger did not enqueue');
        return job;
      },
      (wire) => {
        const candidate = requestPayload<{
          candidates: { id: string; title: string }[];
        }>(wire).candidates.find(({ title }) => title === f.task.title);
        return {
          link: {
            workItem: acceptAlias(candidate?.id),
            reason: '虚构关联建议',
          },
        };
      },
      async (proof) => {
        expect(
          await db
            .select()
            .from(recordAssists)
            .where(eq(recordAssists.runId, proof.runId)),
        ).toMatchObject([
          {
            recordId: assistRecord,
            linkStatus: 'pending',
            suggestions: { link: { workItem: f.task.id } },
          },
        ]);
        expect(
          await db
            .select({ workItemId: workRecords.workItemId })
            .from(workRecords)
            .where(eq(workRecords.id, assistRecord)),
        ).toEqual([{ workItemId: null }]);
      },
    );

    await switchTo('05-risk-analysis-scan', ['RISK_ANALYSIS', 'RISK_SCAN']);
    await setting('ai_feature_risk_assist', 'true');
    await setting('risk_analysis_daily_limit', '5');
    const [risk] = await db
      .insert(riskItems)
      .values({
        kind: 'risk',
        handlerId: f.owner.userId,
        title: '虚构 P6 单项风险',
      })
      .returning();
    if (!risk) throw new Error('fixture risk missing');
    const formalRisks = await db.select().from(riskItems);
    const formalAlerts = await db.select().from(alerts);
    async function checkRiskAnalysis() {
      if (!risk) throw new Error('fixture risk missing');
      await fixed(
        'RISK_ANALYSIS',
        () =>
          f
            .api(f.owner, freshKey())
            .riskAssist.requestAnalysis({ riskItemId: risk.id }),
        (wire) => ({
          conclusion: '虚构待核风险',
          facts: [
            {
              text: '有一条虚构风险',
              citations: [
                acceptAlias(
                  requestPayload<{ risk: { id: string } }>(wire).risk.id,
                ),
              ],
            },
          ],
          affected: [],
          deviation: '',
          suggestions: [],
          unknowns: '',
        }),
        async (proof) => {
          expect(
            await db
              .select()
              .from(riskAnalyses)
              .where(eq(riskAnalyses.runId, proof.runId)),
          ).toMatchObject([
            {
              riskItemId: risk.id,
              initiatorId: f.owner.userId,
              evidenceIds: [risk.id],
            },
          ]);
          expect(await db.select().from(riskItems)).toEqual(formalRisks);
        },
      );
    }
    async function checkRiskScan() {
      const scope = await makeProject(db, {
        rootOwnerId: f.root.userId,
        status: 'active',
      });
      const work = await makeWorkItem(db, {
        scopeId: scope.id,
        ownerId: f.root.userId,
        title: '虚构到期工作项',
        plannedDue: date,
      });
      await fixed(
        'RISK_SCAN',
        () =>
          enqueueOne({
            feature: 'risk_assist',
            kind: 'ai_risk_scan',
            params: { scopeId: scope.id, date },
          }),
        (wire) => {
          const [source] = requestPayload<{ dueItems: { id: string }[] }>(
            wire,
          ).dueItems;
          const alias = acceptAlias(source?.id);
          return {
            candidates: [
              {
                kind: 'risk',
                title: '虚构交付到期风险',
                facts: [{ text: '虚构工作项到期', citations: [alias] }],
                impact: '可能影响验收',
                affectedIds: [],
                suggestedLevel: 'L3',
                levelReason: '虚构延迟',
                suggestedResponse: '核对验收',
                unknowns: '',
                targetIds: [alias],
              },
            ],
          };
        },
        async (proof) => {
          expect(
            await db
              .select()
              .from(riskScanStates)
              .where(eq(riskScanStates.runId, proof.runId)),
          ).toMatchObject([{ scopeId: scope.id, dueKeys: [`${work.id}:due`] }]);
          expect(
            await db
              .select()
              .from(agentSuggestions)
              .where(eq(agentSuggestions.runId, proof.runId)),
          ).toMatchObject([{ subjectId: scope.id, status: 'pending' }]);
          expect(await db.select().from(riskItems)).toEqual(formalRisks);
          expect(await db.select().from(alerts)).toEqual(formalAlerts);
        },
      );
    }
    await checkRiskAnalysis();
    await checkRiskScan();
    await fixed(
      'DAILY_SUMMARY',
      () => submitSummary(daily),
      summary,
      checkSummary('daily', 3),
    );
    await qa(f.owner, '虚构 P6 全开后 PI 问答');

    await switchTo('06-rollback-risk-only', [], ['RISK_ANALYSIS', 'RISK_SCAN']);
    await checkRiskAnalysis();
    await checkRiskScan();
    await fixed(
      'DAILY_SUMMARY',
      () => submitSummary(daily),
      summary,
      checkSummary('daily', 4),
    );
    await end();
    const allJobs = stages.flatMap(({ jobs }) => jobs);
    expect(
      new Set(
        allJobs
          .filter(({ engine }) => engine === 'pi')
          .map(({ route }) => route),
      ),
    ).toEqual(new Set(workerPiRoutes));
    expect(new Set(allJobs.map(({ runId }) => runId)).size).toBe(
      allJobs.length,
    );
    expect(await db.select({ id: agentJobs.id }).from(agentJobs)).toHaveLength(
      allJobs.length,
    );
    expect(await db.select({ id: agentRuns.id }).from(agentRuns)).toHaveLength(
      allJobs.length,
    );
    expect(model.requests).toHaveLength(
      allJobs.reduce((sum, job) => sum + job.requestCount, 0),
    );
    await writeEvidence('local-batches', {
      platform: process.platform,
      stages,
      requests: model.requests.length,
      jobs: allJobs.length,
      runs: allJobs.length,
    });
  },
  220_000,
);
