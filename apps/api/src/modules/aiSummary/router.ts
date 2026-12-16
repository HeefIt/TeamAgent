import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { aiEnabled } from '../../core/agent/flags.js';
import { enqueueAgentJob } from '../../core/agent/queue.js';
import { hasAgentRunFinishAudit } from '../../core/agent/run.js';
import { agentRuns } from '../../core/agent/schema.js';
import type { Actor } from '../../core/authz.js';
import { addDays, weekStart } from '../../core/calendar.js';
import { runCommand } from '../../core/command.js';
import type { Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { authedProcedure, router } from '../../core/trpc.js';
import { summaryMembers } from '../summary/service.js';
import {
  type AiSummaryView,
  agentSummaries,
  audienceId,
  audienceSchema,
  type RelatedSources,
  type SummaryItem,
} from './schema.js';
import {
  audienceActor,
  contentItems,
  filterContent,
  readableSummarySources,
  readStructured,
} from './shared.js';
import {
  hiddenScopeTitle,
  readableSignalSources,
  summaryScopes,
} from './signals.js';
import { isStale } from './stale.js';
import { readableWeeklyPlans } from './weekly.js';

const inputSchema = z
  .object({
    kind: z.enum(['daily', 'weekly']),
    audience: audienceSchema,
    date: z.iso.date(),
  })
  .strict();
type Input = z.infer<typeof inputSchema>;
function normalize<T extends Input>(input: T): T {
  return {
    ...input,
    date: input.kind === 'weekly' ? weekStart(input.date) : input.date,
  };
}
function matching(input: Input) {
  return and(
    eq(agentSummaries.kind, input.kind),
    eq(agentSummaries.audienceType, input.audience.type),
    eq(agentSummaries.audienceId, audienceId(input.audience)),
    eq(agentSummaries.periodStart, input.date),
  );
}
async function get(
  q: Queryable,
  actor: Actor,
  input: Input & { version?: number },
): Promise<AiSummaryView> {
  await readStructured(q, actor, input.audience, input.date);
  const [saved] = await q
    .select()
    .from(agentSummaries)
    .where(
      and(
        matching(input),
        input.version ? eq(agentSummaries.version, input.version) : undefined,
      ),
    )
    .orderBy(desc(agentSummaries.version))
    .limit(1);
  if (!saved && input.version)
    throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  const enabled = await aiEnabled(q, `${input.kind}_summary`);
  const [latestRun] = await q
    .select()
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.taskName, `ai_${input.kind}_summary`),
        sql`${agentRuns.params}->>'date' = ${input.date}`,
        sql`${agentRuns.params}->'audience' = ${JSON.stringify(input.audience)}::jsonb`,
        hasAgentRunFinishAudit(q),
      ),
    )
    .orderBy(desc(agentRuns.startedAt), desc(agentRuns.id))
    .limit(1);
  const failed =
    latestRun?.status === 'failed' &&
    latestRun.finishedAt !== null &&
    (!saved || latestRun.startedAt > saved.createdAt) &&
    !input.version;
  const result: AiSummaryView = {
    kind: input.kind,
    audience: input.audience,
    periodStart: input.date,
    periodEnd: input.kind === 'weekly' ? addDays(input.date, 6) : input.date,
    version: saved?.version ?? 0,
    content: {
      done: [],
      blocked: [],
      stillOpen: [],
      decisionsNeeded: [],
      ...(input.kind === 'weekly' ? { nextWeek: [], planNotes: [] } : {}),
    },
    ...(input.kind === 'weekly' ? { planChecks: [] } : {}),
    missing: [],
    lateRecordIds: [],
    excludedScopeCount: saved?.excludedScopeCount ?? 0,
    stale: false,
    generatedAt: saved?.createdAt.toISOString() ?? '',
    state: !enabled ? 'paused' : failed ? 'failed' : saved ? 'ready' : 'none',
    citations: [],
  };
  if (!saved) return result;
  // 新版、旧版都重新检查当前受众和查看人的交集；一条结论中有
  // 任一来源不可见就整条隐藏，不能只删链接却留下泄露正文。
  const current = await readableSummarySources(
    q,
    input.audience,
    actor,
    saved.sourceIds,
  );
  const allowed = current.sourceIds;
  const plans =
    input.kind === 'weekly'
      ? await readableWeeklyPlans(q, input.audience, actor, saved.sourceIds)
      : [];
  for (const plan of plans) allowed.add(plan.id);
  const sources = new Set(saved.sourceIds);
  const {
    sourceScopeNames = {},
    signalFingerprint: _fingerprint,
    ...content
  } = saved.content;
  const readableCitations = (item: SummaryItem) =>
    item.citations.length > 0 &&
    item.citations.every((id) => allowed.has(id) && sources.has(id));
  result.content = filterContent(content, readableCitations);
  if (content.highlights || content.progress) {
    const highlights = content.highlights ?? [];
    const progress = content.progress ?? [];
    const audienceReader = await audienceActor(q, input.audience);
    const entries = [...highlights, ...progress];
    const canReadSignals = await readableSignalSources(
      q,
      entries.flatMap((item) => item.relatedSources ?? []),
      audienceReader,
      actor,
    );
    const canReadEntry = (
      item: SummaryItem,
      sources: RelatedSources | undefined,
    ) =>
      sources !== undefined &&
      (sources.recordIds ?? []).every((id) => allowed.has(id)) &&
      readableCitations(item) &&
      canReadSignals(sources);
    const restrictedText = '依据来自一条你无权查看的记录';
    result.content.highlights = highlights.map(({ relatedSources, ...item }) =>
      canReadEntry(item, relatedSources)
        ? item
        : { text: restrictedText, why: '', citations: [] },
    );
    const scopeIds = [
      ...new Set([
        ...Object.keys(sourceScopeNames),
        ...progress.flatMap((g) => (g.scopeId ? [g.scopeId] : [])),
      ]),
    ];
    const scopeRows = await summaryScopes(q, scopeIds, audienceReader, actor);
    const visible = new Map(
      scopeRows.filter((s) => s.visible).map((s) => [s.id, s.name]),
    );
    const hiddenNames = new Set(
      [
        ...Object.entries(sourceScopeNames)
          .filter(([id]) => !visible.has(id))
          .map(([, name]) => name),
        ...scopeRows.filter((s) => !s.visible).map((s) => s.name),
        ...progress
          .filter(
            (g) =>
              !g.themeWithoutScopeName && g.scopeId && !visible.has(g.scopeId),
          )
          .map((g) => g.title),
      ].filter((name) => name && name !== hiddenScopeTitle),
    );
    const redact = (text: string) => {
      for (const name of hiddenNames)
        text = text.replaceAll(name, hiddenScopeTitle);
      return text;
    };
    result.content.progress = progress.map(
      ({ relatedSources, themeWithoutScopeName, ...g }) => {
        const name = g.scopeId ? visible.get(g.scopeId) : undefined;
        if (!canReadEntry(g, relatedSources)) {
          // 名称从未进入模型时，可单独展示来自可读记录的主题。
          // 正文仍受完整快照保护，任何其他来源失权也隐藏主题。
          const canReadTheme =
            themeWithoutScopeName &&
            !name &&
            relatedSources &&
            canReadEntry(g, {
              ...relatedSources,
              scopeIds: relatedSources.scopeIds.filter(
                (id) => id !== g.scopeId,
              ),
            });
          return {
            text: restrictedText,
            title: canReadTheme ? redact(g.title) : '',
            scopeId: null,
            citations: [],
          };
        }
        if (g.scopeId && !name)
          return {
            ...g,
            scopeId: null,
            title: themeWithoutScopeName ? redact(g.title) : hiddenScopeTitle,
          };
        const title =
          name && themeWithoutScopeName
            ? `${name} · ${g.title}`
            : name && g.title === hiddenScopeTitle
              ? name
              : g.title;
        return { ...g, title: redact(title) };
      },
    );
    for (const item of contentItems(result.content))
      if (item.citations.length) item.text = redact(item.text);
    for (const h of result.content.highlights ?? []) h.why = redact(h.why);
    if ('planNotes' in result.content)
      for (const note of result.content.planNotes)
        note.note = redact(note.note);
  }
  const used = new Set(
    contentItems(result.content).flatMap((i) => i.citations),
  );
  result.citations = [...used].map((id) => {
    const record = current.records.find((r) => r.id === id);
    const plan = plans.find((p) => p.id === id);
    return {
      id,
      href: record
        ? `#/records/feedback/${record.ownerId}/${record.workDate}/${record.id}`
        : plan
          ? `#/weekly?date=${plan.weekStart}`
          : `#/risks/${id}`,
    };
  });
  const audience = input.audience;
  const members = await summaryMembers(
    q,
    audience.type === 'team'
      ? { kind: 'team' }
      : { kind: audience.type, id: audience.id },
  );
  const memberIds = new Set(members.map((u) => u.userId));
  // 保留生成时的缺失事实和姓名，只按当前受众成员范围过滤，不能按实时缺失过滤。
  result.missing = saved.missing.filter((u) => memberIds.has(u.userId));
  result.lateRecordIds = saved.lateRecordIds.filter((id) => allowed.has(id));
  if (input.kind === 'weekly') {
    const allowedPlans = new Set(plans.map((p) => p.id));
    result.planChecks = saved.planChecks.filter((p) =>
      allowedPlans.has(p.planItemId),
    );
    if ('planNotes' in result.content)
      result.content.planNotes = result.content.planNotes.filter((n) =>
        allowedPlans.has(n.planItemId),
      );
  }
  result.stale = await isStale(q, saved.id);
  return result;
}

export const aiSummaryRouter = router({
  get: authedProcedure
    .input(
      inputSchema
        .extend({ version: z.number().int().positive().optional() })
        .strict(),
    )
    .query(({ ctx, input }) => get(ctx.db, ctx.actor, normalize(input))),
  versions: authedProcedure
    .input(
      inputSchema
        .extend({
          beforeVersion: z.number().int().positive().optional(),
          limit: z.number().int().min(1).max(100).default(50),
        })
        .strict(),
    )
    .query(async ({ ctx, input }) => {
      input = normalize(input);
      await readStructured(ctx.db, ctx.actor, input.audience, input.date);
      return ctx.db
        .select({
          version: agentSummaries.version,
          generatedAt: agentSummaries.createdAt,
        })
        .from(agentSummaries)
        .where(
          and(
            matching(input),
            input.beforeVersion
              ? sql`${agentSummaries.version} < ${input.beforeVersion}`
              : undefined,
          ),
        )
        .orderBy(desc(agentSummaries.version))
        .limit(input.limit);
    }),
  regenerate: authedProcedure
    .input(inputSchema)
    .mutation(async ({ ctx, input }) => {
      input = normalize(input);
      // 回执重放之前也必须重验授权。
      await readStructured(ctx.db, ctx.actor, input.audience, input.date);
      if (!(await aiEnabled(ctx.db, `${input.kind}_summary`)))
        throw new AppError('INVALID_STATE', 'AI 已暂停');
      return runCommand(
        ctx.db,
        {
          name: 'aiSummary.regenerate',
          actor: ctx.actor,
          input,
          key: ctx.idempotencyKey,
        },
        async (c) => {
          await readStructured(c.tx, ctx.actor, input.audience, input.date);
          if (!(await aiEnabled(c.tx, `${input.kind}_summary`)))
            throw new AppError('INVALID_STATE', 'AI 已暂停');
          return enqueueAgentJob(c, {
            feature: `${input.kind}_summary`,
            kind: `ai_${input.kind}_summary`,
            params: input,
          });
        },
      );
    }),
});
