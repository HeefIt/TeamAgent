import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  type SQL,
  sql,
} from 'drizzle-orm';
import { aiEnabled } from '../../core/agent/flags.js';
import { enqueueAgentJob } from '../../core/agent/queue.js';
import { hasAgentRunFinishAudit } from '../../core/agent/run.js';
import { agentJobs, agentRuns } from '../../core/agent/schema.js';
import { type Actor, authorize, type Rule } from '../../core/authz.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { appSettings, auditEvents } from '../../core/schema.js';
import { getSetting } from '../../core/settings.js';
import { assets } from '../assets/schema.js';
import { assetReviewers } from '../assets/service.js';
import { capabilityReviewers } from '../capabilities/service.js';
import { adminOnly } from '../org/rules.js';
import { users } from '../org/schema.js';
import { products, scopes } from '../scopes/schema.js';
import { suggestionHandlers } from '../suggestions/registry.js';
import { agentSuggestions } from '../suggestions/schema.js';
import { reviewerEvidence } from './shared.js';
import './capabilityMining.js';
import './assetMining.js';

export type InventoryProgress = {
  startedAt: string | null;
  deadline: string | null;
  ownerName: string | null;
  jobs: {
    queued: number;
    running: number;
    succeeded: number;
    failed: number;
    skipped: number;
    partial: number;
  };
  noReviewer: {
    kind: 'member' | 'project' | 'release';
    id: string;
    name: string;
  }[];
  reviewers: { userId: string; name: string; pending: number }[];
  members: {
    userId: string;
    name: string;
    candidates: number;
    noted: number;
  }[];
  products: {
    productId: string | null;
    name: string;
    confirmedAssets: number;
  }[];
};
const canReadProgress: Rule = async (_q, actor) =>
  actor.roles.includes('team_manager') ? 'team_manager' : null;

// 调度和人工首次盘点都只逐条排队；worker 再经 runAgentTask 执行。
export async function enqueueMining(c: CommandContext, week?: string) {
  const members = await c.tx
    .select({ id: users.id })
    .from(users)
    .where(eq(users.status, 'active'))
    .orderBy(asc(users.id));
  const allScopes = await c.tx
    .select({ id: scopes.id })
    .from(scopes)
    .orderBy(asc(scopes.id));
  const jobIds: string[] = [];
  for (const target of [
    ...members.map((u) => ({
      kind: 'ai_capability_mining',
      key: 'userId',
      id: u.id,
    })),
    ...allScopes.map((s) => ({
      kind: 'ai_asset_mining',
      key: 'scopeId',
      id: s.id,
    })),
  ]) {
    if (week) {
      const [existing] = await c.tx
        .select({ id: agentJobs.id })
        .from(agentJobs)
        .where(
          and(
            eq(agentJobs.kind, target.kind),
            isNull(agentJobs.initiatorId),
            sql`${agentJobs.params}->>'week' = ${week}`,
            sql`${agentJobs.params}->>${target.key} = ${target.id}`,
          ),
        )
        .limit(1);
      if (existing) continue;
    }
    const [last] = week
      ? await c.tx
          .select({ startedAt: agentRuns.startedAt })
          .from(agentRuns)
          .where(
            and(
              eq(agentRuns.taskName, target.kind),
              eq(agentRuns.status, 'succeeded'),
              isNotNull(agentRuns.finishedAt),
              hasAgentRunFinishAudit(c.tx),
              sql`${agentRuns.params}->>${target.key} = ${target.id}`,
            ),
          )
          .orderBy(desc(agentRuns.startedAt))
          .limit(1)
      : [];
    const { jobId } = await enqueueAgentJob(c, {
      feature: 'capability_mining',
      kind: target.kind,
      params: {
        [target.key]: target.id,
        // 使用成功运行的开始时间，重叠读取避免模型执行期间的补填被漏掉。
        since: last?.startedAt.toISOString() ?? null,
        ...(week ? { week } : {}),
      },
      ...(week ? { initiatorId: null } : {}),
    });
    jobIds.push(jobId);
  }
  return jobIds;
}

export async function start(db: Db, actor: Actor, key?: string) {
  await authorize(db, actor, adminOnly);
  return runCommand(
    db,
    { name: 'inventory.start', actor, key, input: {} },
    async (c) => {
      const actingAs = await authorize(c.tx, actor, adminOnly);
      if (!(await aiEnabled(c.tx, 'capability_mining')))
        throw new AppError('INVALID_STATE', 'AI 已暂停');
      const [before] = await c.tx
        .select()
        .from(appSettings)
        .where(eq(appSettings.key, 'inventory_owner_id'))
        .for('update');
      if (!before) throw new AppError('INVALID_STATE', '缺少盘点配置');
      if (!before.value) {
        const [after] = await c.tx
          .update(appSettings)
          .set({
            value: actor.userId,
            version: before.version + 1,
            updatedAt: new Date(),
          })
          .where(eq(appSettings.id, before.id))
          .returning();
        await c.audit({
          action: 'inventory.owner',
          objectType: 'app_setting',
          objectId: before.id,
          actingAs,
          before,
          after,
        });
      }
      const jobIds = await enqueueMining(c);
      const queued = jobIds.length;
      await c.audit({
        action: 'inventory.start',
        objectType: 'inventory',
        objectId: before.id,
        actingAs,
        before: null,
        after: { queued, jobIds },
      });
      return { queued };
    },
  );
}

export async function progress(
  q: Queryable,
  actor: Actor,
): Promise<
  InventoryProgress & {
    state: 'ready' | 'paused' | 'failed' | 'none' | 'pending';
  }
> {
  await authorize(q, actor, canReadProgress);
  const [batch] = await q
    .select({
      id: auditEvents.id,
      actorId: auditEvents.actorId,
      createdAt: auditEvents.createdAt,
      after: auditEvents.after,
    })
    .from(auditEvents)
    .where(eq(auditEvents.action, 'inventory.start'))
    .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
    .limit(1);
  let batchFilter: SQL | undefined;
  if (
    batch?.after &&
    typeof batch.after === 'object' &&
    'jobIds' in batch.after &&
    Array.isArray(batch.after.jobIds)
  ) {
    batchFilter = inArray(agentJobs.id, batch.after.jobIds);
  } else if (batch?.actorId) {
    // 旧启动审计只存数量。同一入队事务的 now() 精确相等，保留数据库微秒。
    batchFilter = and(
      eq(agentJobs.initiatorId, batch.actorId),
      inArray(agentJobs.kind, ['ai_capability_mining', 'ai_asset_mining']),
      sql`${agentJobs.createdAt} = (select ${auditEvents.createdAt} from ${auditEvents} where ${auditEvents.id} = ${batch.id})`,
    );
  }
  const batchJobs = batchFilter
    ? await q
        .select({
          status: agentJobs.status,
          runId: agentJobs.runId,
          outcome: agentRuns.status,
          finishedAt: agentRuns.finishedAt,
          reason: agentRuns.reason,
          memberId: users.id,
          memberName: users.displayName,
          scopeId: scopes.id,
          scopeName: scopes.name,
          scopeKind: scopes.kind,
        })
        .from(agentJobs)
        .leftJoin(agentRuns, eq(agentRuns.id, agentJobs.runId))
        .leftJoin(
          users,
          and(
            eq(agentJobs.kind, 'ai_capability_mining'),
            sql`${users.id}::text = ${agentJobs.params}->>'userId'`,
          ),
        )
        .leftJoin(
          scopes,
          and(
            eq(agentJobs.kind, 'ai_asset_mining'),
            sql`${scopes.id}::text = ${agentJobs.params}->>'scopeId'`,
          ),
        )
        .where(batchFilter)
    : [];
  const jobs = {
    queued: 0,
    running: 0,
    succeeded: 0,
    failed: 0,
    skipped: 0,
    partial: 0,
  };
  const noReviewer: InventoryProgress['noReviewer'] = [];
  for (const job of batchJobs) {
    if (job.runId && job.finishedAt === null) {
      jobs.running++;
      continue;
    }
    if (
      job.status === 'done' &&
      job.outcome === 'skipped' &&
      job.reason === 'no_reviewer'
    ) {
      if (job.memberId && job.memberName)
        noReviewer.push({
          kind: 'member',
          id: job.memberId,
          name: job.memberName,
        });
      if (job.scopeId && job.scopeName && job.scopeKind)
        noReviewer.push({
          kind: job.scopeKind,
          id: job.scopeId,
          name: job.scopeName,
        });
    }
    if (job.status === 'done') jobs[job.outcome ?? 'failed']++;
    else jobs[job.status]++;
  }
  const members = await q
    .select({ userId: users.id, name: users.displayName })
    .from(users)
    .where(eq(users.status, 'active'));
  const memberProgress = members.map((m) => ({
    ...m,
    candidates: 0,
    noted: 0,
  }));
  const names = new Map(members.map((m) => [m.userId, m.name]));
  const ownerId = await getSetting(q, 'inventory_owner_id');
  const [owner] = ownerId
    ? await q
        .select({ name: users.displayName })
        .from(users)
        .where(eq(users.id, ownerId))
    : [];
  const reviewerProgress = new Map<
    string,
    { userId: string; name: string; pending: number }
  >();
  const addReviewer = (userId: string) => {
    if (names.has(userId) && !reviewerProgress.has(userId))
      reviewerProgress.set(userId, {
        userId,
        name: names.get(userId) ?? '',
        pending: 0,
      });
  };
  for (const m of members)
    for (const id of await capabilityReviewers(q, m.userId)) addReviewer(id);
  for (const s of await q.select({ id: scopes.id }).from(scopes))
    for (const id of await assetReviewers(q, s.id)) addReviewer(id);
  const candidates = await q
    .select()
    .from(agentSuggestions)
    .where(
      and(
        inArray(
          agentSuggestions.runId,
          batchJobs.flatMap((j) => (j.runId ? [j.runId] : [])),
        ),
        inArray(agentSuggestions.kind, [
          'capability_candidate',
          'asset_candidate',
        ]),
      ),
    );
  for (const s of candidates) {
    if (s.kind === 'capability_candidate' && s.subjectType === 'user') {
      const member = memberProgress.find((m) => m.userId === s.subjectId);
      if (member) {
        member.candidates++;
        if (s.memberNoteKind !== null) member.noted++;
      }
    }
    if (s.status !== 'pending' && s.status !== 'deferred') continue;
    const reviewers =
      (await suggestionHandlers(s.kind).resolveDeciders?.(q, s)) ?? [];
    for (const id of reviewers) {
      addReviewer(id);
      if (
        (await reviewerEvidence(q, s.kind, [id], s.evidenceIds)).length !==
        new Set(s.evidenceIds).size
      )
        continue;
      const reviewer = reviewerProgress.get(id);
      if (reviewer) reviewer.pending++;
    }
  }
  const productRows = await q
    .select({ productId: products.id, name: products.name })
    .from(products);
  const counts = await q
    .select({ productId: assets.productId, count: sql<number>`count(*)::int` })
    .from(assets)
    .groupBy(assets.productId);
  const productProgress = [
    ...productRows,
    { productId: null, name: '未归类' },
  ].map((p) => ({
    ...p,
    confirmedAssets:
      counts.find((c) => c.productId === p.productId)?.count ?? 0,
  }));
  const byName = (
    a: { name: string; userId: string },
    b: { name: string; userId: string },
  ) =>
    a.name.localeCompare(b.name, 'zh-CN') || a.userId.localeCompare(b.userId);
  return {
    startedAt: batch?.createdAt.toISOString() ?? null,
    jobs,
    noReviewer: noReviewer.sort(
      (a, b) =>
        a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id),
    ),
    ownerName: owner?.name ?? null,
    deadline: (await getSetting(q, 'inventory_deadline')) || null,
    reviewers: [...reviewerProgress.values()].sort(byName),
    members: memberProgress.sort(byName),
    products: productProgress.sort((a, b) =>
      a.name.localeCompare(b.name, 'zh-CN'),
    ),
    state: !(await aiEnabled(q, 'capability_mining'))
      ? 'paused'
      : jobs.failed
        ? 'failed'
        : jobs.queued || jobs.running
          ? 'pending'
          : jobs.succeeded || jobs.partial
            ? 'ready'
            : 'none',
  };
}
