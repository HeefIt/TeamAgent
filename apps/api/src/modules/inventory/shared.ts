import { and, asc, eq, gte, inArray, type SQL, sql } from 'drizzle-orm';
import { externalExcludedScopeIds } from '../../core/agent/flags.js';
import {
  type AgentInput,
  SourceAccessChangedError,
} from '../../core/agent/run.js';
import { todayInShanghai } from '../../core/calendar.js';
import type { Queryable } from '../../core/db.js';
import {
  associatedScopes,
  currentActor,
  workItemProjectRefs,
} from '../aiSummary/shared.js';
import { assetReviewers } from '../assets/rules.js';
import { capabilityReviewers } from '../capabilities/service.js';
import { workRecords } from '../records/schema.js';
import { recordScopeId, visibleRecordsWhere } from '../records/visibility.js';
import { suggestionHandlers } from '../suggestions/registry.js';
import {
  agentSuggestions,
  type SuggestionKind,
} from '../suggestions/schema.js';
import { workItems } from '../workitems/schema.js';

export type MiningInput = {
  records: {
    id: string;
    date: string;
    done: string;
    progress: string;
    output: string;
    problem: string;
    help: string;
    next: string;
  }[];
  items: {
    id: string;
    date: string;
    title: string;
    description: string;
    status: string;
  }[];
};

// 与 Task 3 的决定人检查用同一注册器；无审核人时不生成无人能处理的候选。
export async function reviewerEvidence(
  q: Queryable,
  kind: SuggestionKind,
  reviewers: string[],
  ids: string[],
): Promise<string[]> {
  const access = suggestionHandlers(kind).canReadEvidence;
  if (!access || !reviewers.length) return [];
  let kept = [...new Set(ids)];
  for (const userId of [...new Set(reviewers)]) {
    const actor = await currentActor(q, userId);
    if (kept.length > 1 && (await access(q, actor, kept))) continue;
    const readable: string[] = [];
    for (const id of kept) if (await access(q, actor, [id])) readable.push(id);
    kept = readable;
  }
  return kept;
}

export async function loadMiningInput(
  q: Queryable,
  target: { userId: string } | { scopeId: string },
  since: string | null,
  originalSourceIds?: string[],
): Promise<AgentInput<MiningInput>> {
  const owner = 'userId' in target;
  const reviewers = owner
    ? await capabilityReviewers(q, target.userId)
    : await assetReviewers(q, target.scopeId);
  if (!reviewers.length) {
    if (originalSourceIds) throw new SourceAccessChangedError();
    return {
      data: { records: [], items: [] },
      sourceIds: [],
      excludedScopeCount: 0,
      skipReason: 'no_reviewer',
    };
  }
  const readers = owner ? [...reviewers, target.userId] : reviewers;
  const records = await q
    .select({
      id: workRecords.id,
      date: workRecords.workDate,
      riskId: workRecords.riskItemId,
      done: workRecords.doneText,
      progress: workRecords.progressText,
      output: workRecords.outputText,
      problem: workRecords.problemText,
      help: workRecords.helpText,
      next: workRecords.nextText,
    })
    .from(workRecords)
    .where(
      and(
        owner
          ? eq(workRecords.ownerId, target.userId)
          : eq(recordScopeId, target.scopeId),
        owner
          ? await visibleRecordsWhere(q, { userId: target.userId, roles: [] })
          : undefined,
        since ? gte(workRecords.updatedAt, new Date(since)) : undefined,
        originalSourceIds
          ? inArray(workRecords.id, originalSourceIds)
          : undefined,
      ),
    )
    .orderBy(asc(workRecords.id));
  const items = await q
    .select({
      id: workItems.id,
      scopeId: workItems.scopeId,
      title: workItems.title,
      description: workItems.description,
      status: workItems.status,
      doneAt: workItems.doneAt,
      updatedAt: workItems.updatedAt,
    })
    .from(workItems)
    .where(
      and(
        owner
          ? eq(workItems.ownerId, target.userId)
          : eq(workItems.scopeId, target.scopeId),
        since ? gte(workItems.updatedAt, new Date(since)) : undefined,
        originalSourceIds
          ? inArray(workItems.id, originalSourceIds)
          : undefined,
      ),
    )
    .orderBy(asc(workItems.id));
  const excluded = await externalExcludedScopeIds(q);
  const associations = await associatedScopes(
    q,
    records.map((r) => r.id),
    records.flatMap((r) => (r.riskId ? [r.riskId] : [])),
  );
  const refs = await workItemProjectRefs(
    q,
    items.map((i) => i.id),
  );
  const excludedHere = new Set<string>();
  function allowed(scopeIds: Iterable<string>) {
    const blocked = [...scopeIds].filter((id) => excluded.has(id));
    for (const id of blocked) excludedHere.add(id);
    return blocked.length === 0;
  }
  // 即使项目暂时没有记录，也不能把关闭外发的项目送进模型。
  const targetAllowed = owner || allowed([target.scopeId]);
  const keptRecords = records.filter(
    (r) => allowed(associations.records.get(r.id) ?? []) && targetAllowed,
  );
  const keptItems = items.filter(
    (i) =>
      allowed([
        i.scopeId,
        ...refs.filter((r) => r.item_id === i.id).map((r) => r.scope_id),
      ]) && targetAllowed,
  );
  const sourceIds = await reviewerEvidence(
    q,
    owner ? 'capability_candidate' : 'asset_candidate',
    readers,
    [...keptRecords, ...keptItems].map((r) => r.id),
  );
  const readable = new Set(sourceIds);
  // 模型正文可能取自未引用的资料，保存前必须覆盖整份原始输入。
  if (originalSourceIds?.some((id) => !readable.has(id)))
    throw new SourceAccessChangedError();
  return {
    data: {
      records: keptRecords
        .filter((r) => readable.has(r.id))
        .map(({ riskId: _riskId, ...r }) => r),
      items: keptItems
        .filter((i) => readable.has(i.id))
        .map(({ scopeId: _scopeId, doneAt, updatedAt, ...i }) => ({
          ...i,
          date: todayInShanghai(doneAt ?? updatedAt),
        })),
    },
    sourceIds: sourceIds.sort(),
    excludedScopeCount: excludedHere.size,
  };
}

// 混排两类来源，再按日期和 ID 切分；同一天超过上限时也能继续分批。
const MINING_BATCH_SIZE = 150;
export function miningSourceBatches(
  input: AgentInput<MiningInput>,
): string[][] {
  if (input.sourceIds.length <= MINING_BATCH_SIZE) return [input.sourceIds];
  const sources = [...input.data.records, ...input.data.items].sort(
    (a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id),
  );
  const batches: string[][] = [];
  for (let i = 0; i < sources.length; i += MINING_BATCH_SIZE) {
    batches.push(sources.slice(i, i + MINING_BATCH_SIZE).map((row) => row.id));
  }
  return batches;
}

export type MiningCandidate = {
  name: string;
  evidenceIds: string[];
  sourceWorkItemId?: string | null;
  lastEvidenceDate?: string;
};

export function mergeMiningCandidates<T extends MiningCandidate>(
  candidates: T[],
) {
  const groups = new Map<string, { first: T; evidence: Set<string> }>();
  for (const candidate of candidates) {
    if (!candidate.evidenceIds.length) continue;
    const key = normalizedName(candidate.name);
    let group = groups.get(key);
    if (!group) {
      group = { first: { ...candidate }, evidence: new Set() };
      groups.set(key, group);
    }
    for (const id of candidate.evidenceIds) group.evidence.add(id);
    if (
      candidate.lastEvidenceDate &&
      candidate.lastEvidenceDate > (group.first.lastEvidenceDate ?? '')
    )
      group.first.lastEvidenceDate = candidate.lastEvidenceDate;
    // 资产只存一个直接来源工作项，其余批次的直接来源仍是有效依据。
    if (candidate.sourceWorkItemId) {
      group.first.sourceWorkItemId ??= candidate.sourceWorkItemId;
      if (group.first.sourceWorkItemId !== candidate.sourceWorkItemId)
        group.evidence.add(candidate.sourceWorkItemId);
    }
  }
  return [...groups.values()].map(({ first, evidence }) => ({
    ...first,
    evidenceIds: [...evidence],
  }));
}

export const normalizedName = (name: string) =>
  name.replace(/\s/g, '').toLowerCase();
export const sameName = (column: SQL, name: string) =>
  sql`lower(regexp_replace(${column}, '\\s', '', 'g')) = ${normalizedName(name)}`;

export async function pendingCandidateExists(
  q: Queryable,
  kind: SuggestionKind,
  subjectType: string,
  subjectId: string,
  name: string,
) {
  const [existing] = await q
    .select({ id: agentSuggestions.id })
    .from(agentSuggestions)
    .where(
      and(
        eq(agentSuggestions.kind, kind),
        eq(agentSuggestions.subjectType, subjectType),
        eq(agentSuggestions.subjectId, subjectId),
        inArray(agentSuggestions.status, ['pending', 'deferred']),
        sameName(sql`${agentSuggestions.content}->>'name'`, name),
      ),
    )
    .limit(1);
  return Boolean(existing);
}
