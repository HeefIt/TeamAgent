import { and, asc, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { aiEnabled, externalExcludedScopeIds } from '../../core/agent/flags.js';
import { enqueueAgentJob } from '../../core/agent/queue.js';
import { agentJobs, agentRuns } from '../../core/agent/schema.js';
import { type Actor, authorize, type Rule } from '../../core/authz.js';
import { runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { canReadCapabilities } from '../capabilities/rules.js';
import { capabilities } from '../capabilities/schema.js';
import { confirmedCapabilitiesOf } from '../capabilities/service.js';
import { users } from '../org/schema.js';
import { canReadDraftSources, readableScopeNames } from './access.js';
import { decisions, intakeAssessments, intakeDrafts } from './schema.js';
import {
  allowed,
  canAssess,
  checkedAsset,
  excludedIntakeCapabilities,
  intakeAssetCatalog,
} from './sources.js';
import './draft.js';

export const createSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    requirementsText: z.string().trim().max(20000),
    customerText: z.string().trim().max(20000).default(''),
    deadline: z.iso.date().nullish(),
  })
  .strict();
export const decisionSchema = z
  .object({
    id: z.uuid(),
    decision: z.enum(decisions),
    note: z.string().trim().max(20000),
    expectedVersion: z.number().int().positive(),
  })
  .strict();
const inaccessible = () => new AppError('INACCESSIBLE', '无权访问或对象不存在');
const teamManager: Rule = async (_q, actor) =>
  actor.roles.includes('team_manager') ? 'team_manager' : null;
async function assessment(q: Queryable, id: string, lock = false) {
  const query = q
    .select()
    .from(intakeAssessments)
    .where(eq(intakeAssessments.id, id));
  const [row] = await (lock ? query.for('update') : query);
  if (!row) throw inaccessible();
  return row;
}
export async function create(
  db: Db,
  actor: Actor,
  input: z.infer<typeof createSchema>,
  key?: string,
) {
  await authorize(db, actor, canAssess);
  return runCommand(
    db,
    { name: 'intake.create', actor, input, key },
    async (c) => {
      const actingAs = await authorize(c.tx, actor, canAssess);
      const [after] = await c.tx
        .insert(intakeAssessments)
        .values({ ...input, createdBy: actor.userId })
        .returning();
      if (!after) throw new AppError('INVALID_STATE', '评估创建失败');
      await c.audit({
        action: 'intake.create',
        objectType: 'intake_assessment',
        objectId: after.id,
        before: null,
        after,
        actingAs,
      });
      return { id: after.id };
    },
  );
}
export const listSchema = z
  .object({
    limit: z.number().int().min(1).max(100).default(25),
    cursor: z.uuid().optional(),
  })
  .strict();
export async function list(
  q: Queryable,
  actor: Actor,
  { limit, cursor }: z.infer<typeof listSchema>,
) {
  await authorize(q, actor, canAssess);
  const rows = await q
    .select({
      id: intakeAssessments.id,
      title: intakeAssessments.title,
      deadline: intakeAssessments.deadline,
      decision: intakeAssessments.decision,
    })
    .from(intakeAssessments)
    .where(cursor ? gt(intakeAssessments.id, cursor) : undefined)
    .orderBy(asc(intakeAssessments.id))
    .limit(limit + 1);
  const items = rows.slice(0, limit);
  return {
    items,
    nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null,
  };
}
export async function requestDraft(
  db: Db,
  actor: Actor,
  id: string,
  key?: string,
) {
  await authorize(db, actor, canAssess);
  return runCommand(
    db,
    { name: 'intake.requestDraft', actor, input: { id }, key },
    async (c) => {
      await authorize(c.tx, actor, canAssess);
      await assessment(c.tx, id);
      if (!(await aiEnabled(c.tx, 'intake')))
        throw new AppError('INVALID_STATE', 'AI 已暂停');
      return enqueueAgentJob(c, {
        feature: 'intake',
        kind: 'ai_intake_draft',
        params: { assessmentId: id, initiatorId: actor.userId },
      });
    },
  );
}
export async function recordDecision(
  db: Db,
  actor: Actor,
  input: z.infer<typeof decisionSchema>,
  key?: string,
) {
  await authorize(db, actor, teamManager);
  return runCommand(
    db,
    { name: 'intake.recordDecision', actor, input, key },
    async (c) => {
      const actingAs = await authorize(c.tx, actor, teamManager);
      const before = await assessment(c.tx, input.id, true);
      if (before.version !== input.expectedVersion)
        throw new AppError('STALE_VERSION', '评估已更新，请刷新后重试');
      const [after] = await c.tx
        .update(intakeAssessments)
        .set({
          decision: input.decision,
          decisionNote: input.note,
          decidedAt: new Date(),
          decidedBy: actor.userId,
          version: before.version + 1,
        })
        .where(eq(intakeAssessments.id, input.id))
        .returning();
      if (!after) throw inaccessible();
      await c.audit({
        action: 'intake.recordDecision',
        objectType: 'intake_assessment',
        objectId: after.id,
        before,
        after,
        actingAs,
      });
      return { id: after.id, version: after.version };
    },
  );
}

async function draftView(
  q: Queryable,
  actor: Actor,
  id: string,
  version?: number,
) {
  const [row] = await q
    .select({
      draft: intakeDrafts,
      sourceIds: agentRuns.sourceIds,
      excluded: agentRuns.excludedScopeCount,
    })
    .from(intakeDrafts)
    .innerJoin(agentRuns, eq(agentRuns.id, intakeDrafts.runId))
    .where(
      and(
        eq(intakeDrafts.assessmentId, id),
        version ? eq(intakeDrafts.version, version) : undefined,
      ),
    )
    .orderBy(desc(intakeDrafts.version))
    .limit(1);
  if (!row) {
    if (version) throw inaccessible();
    return null;
  }
  const scopeNames = await readableScopeNames(q, actor);
  const metadata = {
    version: row.draft.version,
    createdAt: row.draft.createdAt,
  };
  if (!(await canReadDraftSources(q, actor, row.sourceIds, scopeNames))) {
    return {
      ...metadata,
      restricted: true as const,
      message: '依据来自你无权查看的记录，可按你的权限重新生成草稿。',
    };
  }
  const content = row.draft.content;
  const userIds = [
    ...new Set(
      [...content.candidates, ...content.conflicts].map((p) => p.userId),
    ),
  ];
  const people = await q
    .select({ id: users.id, name: users.displayName, status: users.status })
    .from(users)
    .where(inArray(users.id, userIds));
  const members = new Map(people.map((p) => [p.id, p]));
  const confirmed = await confirmedCapabilitiesOf(
    q,
    content.candidates.map((c) => c.userId),
  );
  // 名称和当前状态组成正式依据摘要；档案 ID 和入口单独按 FR-07 授权。
  const summaryIds = [...content.risks, ...content.gaps].flatMap(
    (s) => s.citations,
  );
  const citedCapabilities = await q
    .select({ id: capabilities.id, userId: capabilities.userId })
    .from(capabilities)
    .where(inArray(capabilities.id, summaryIds));
  const profiles = new Set<string>();
  for (const userId of new Set([
    ...confirmed.keys(),
    ...citedCapabilities.map((c) => c.userId),
  ])) {
    if (await allowed(q, actor, canReadCapabilities(userId)))
      profiles.add(userId);
  }
  const privateCapabilityIds = new Set(
    citedCapabilities.filter((c) => !profiles.has(c.userId)).map((c) => c.id),
  );
  const summaries = (items: typeof content.risks) =>
    items.map((s) => ({
      ...s,
      citations: s.citations.filter((id) => !privateCapabilityIds.has(id)),
    }));
  const excluded = await externalExcludedScopeIds(q);
  const catalog = await intakeAssetCatalog(q, scopeNames, excluded);
  const excludedCaps = await excludedIntakeCapabilities(q, excluded);
  const assets = new Map(catalog.map((a) => [a.facts.id, a]));
  const corrections = new Set(row.draft.corrections);
  const reusableAssets = content.reusableAssets.flatMap((a) => {
    const asset = assets.get(a.assetId);
    if (!asset) return [];
    const checked = checkedAsset(a, asset.facts);
    if (checked.how !== a.how)
      corrections.add(`${asset.facts.name}的复用方式已按资产库当前状态纠正。`);
    return [
      {
        ...checked,
        name: asset.facts.name,
        status: asset.facts.status,
        restrictions: asset.facts.restrictions,
        sourceScope: asset.sourceScope,
      },
    ];
  });
  const inputIds = new Set(row.sourceIds);
  return {
    ...metadata,
    restricted: false as const,
    excludedScopeCount: row.excluded,
    excludedCapabilities: [...excludedCaps]
      .filter(([id]) => !inputIds.has(id))
      .map(([, cap]) =>
        !cap.unresolved && [...cap.scopes].every((id) => scopeNames.has(id))
          ? cap.name
          : null,
      ),
    corrections: [...corrections],
    excludedAssets: catalog
      .filter((a) => !a.externalAllowed && !inputIds.has(a.facts.id))
      .map((a) => ({ ...a.facts, sourceScope: a.sourceScope })),
    content: {
      ...content,
      candidates: content.candidates
        .flatMap((c) => {
          const person = members.get(c.userId);
          if (person?.status !== 'active') return [];
          const evidence = (confirmed.get(c.userId) ?? []).filter((cap) =>
            c.evidenceIds.includes(cap.id),
          );
          const detail = profiles.has(c.userId);
          return [
            {
              ...c,
              name: person.name,
              evidenceIds: detail ? evidence.map((cap) => cap.id) : [],
              confirmedEvidence: evidence.map((cap) => ({
                name: cap.name,
                status: cap.status,
              })),
            },
          ];
        })
        .sort(
          (a, b) =>
            a.name.localeCompare(b.name, 'zh-CN') ||
            a.userId.localeCompare(b.userId),
        ),
      conflicts: content.conflicts.map((c) => ({
        ...c,
        name: members.get(c.userId)?.name ?? '',
      })),
      reusableAssets,
      risks: summaries(content.risks),
      gaps: summaries(content.gaps),
    },
  };
}
export async function get(db: Db, actor: Actor, id: string, version?: number) {
  return db.transaction(
    async (q) => {
      await authorize(q, actor, canAssess);
      const row = await assessment(q, id);
      const draft = await draftView(q, actor, id, version);
      const [job] = await q
        .select({
          status: agentJobs.status,
          runId: agentJobs.runId,
          outcome: agentRuns.status,
          finishedAt: agentRuns.finishedAt,
        })
        .from(agentJobs)
        .leftJoin(agentRuns, eq(agentRuns.id, agentJobs.runId))
        .where(
          and(
            eq(agentJobs.kind, 'ai_intake_draft'),
            sql`${agentJobs.params}->>'assessmentId'=${id}`,
          ),
        )
        .orderBy(desc(agentJobs.createdAt), desc(agentJobs.id))
        .limit(1);
      const state = !(await aiEnabled(q, 'intake'))
        ? 'paused'
        : job?.status === 'queued' ||
            job?.status === 'running' ||
            (job?.runId && job.finishedAt === null)
          ? 'pending'
          : job?.status === 'failed' || job?.outcome === 'skipped'
            ? 'failed'
            : draft
              ? 'ready'
              : 'none';
      return {
        assessment: row,
        draft,
        state,
        canDecide: await allowed(q, actor, teamManager),
      } as const;
    },
    { accessMode: 'read only', isolationLevel: 'repeatable read' },
  );
}
