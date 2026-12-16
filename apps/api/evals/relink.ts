import { eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { RunOutcome } from '../src/core/agent/run.js';
import { authorize } from '../src/core/authz.js';
import type { Db, Queryable } from '../src/core/db.js';
import { AppError } from '../src/core/errors.js';
import { currentActor } from '../src/modules/aiSummary/shared.js';
import { users } from '../src/modules/org/schema.js';
import type { RecordRelinkOut } from '../src/modules/recordAssist/relink.js';
import { workRecords } from '../src/modules/records/schema.js';
import type { RelinkPlan } from '../src/modules/relink/plan.js';
import { products, scopes } from '../src/modules/scopes/schema.js';
import { canReadItem } from '../src/modules/workitems/rules.js';
import { workItems } from '../src/modules/workitems/schema.js';
import type { CaseResult } from './runner.js';

const uuid = z.uuid().transform((id) => id.toLowerCase());
const relinkRecordParams = z.looseObject({
  recordId: uuid,
  recordVersion: z.number().int().positive(),
  initiatorId: uuid,
  candidateLimit: z.number().int().positive().optional(),
});
export type RelinkRecordParams = z.infer<typeof relinkRecordParams>;
const reportIdentity = z.object({
  recordId: uuid.nullable().catch(null),
  recordVersion: z.number().nullable().catch(null),
});

export type RelinkTarget = RelinkPlan['links'][number]['target'];
export type RelinkSuggestion = {
  caseId: string;
  caseStatus: CaseResult['status'];
  recordId: string | null;
  oaReportId: string | null;
  recordVersion: number | null;
  authorId: string | null;
  authorActive: boolean | null;
  currentWorkItemId: string | null;
  currentOaTaskId: string | null;
  outcome: RunOutcome['status'] | 'missing';
  outcomeReason: string | null;
  suggestedWorkItemId: string | null;
  suggestedTarget: RelinkTarget | null;
  reason: string | null;
  authorCanRead: boolean | null;
};
export type RelinkSuggestionDraft = Omit<RelinkSuggestion, 'caseStatus'>;

export function prepareRelinkCase(caseId: string, rawParams: unknown) {
  const params = relinkRecordParams.safeParse(rawParams).data;
  const identity = params ?? reportIdentity.safeParse(rawParams).data;
  const suggestion: RelinkSuggestionDraft = {
    caseId,
    recordId: identity?.recordId ?? null,
    oaReportId: null,
    recordVersion: identity?.recordVersion ?? null,
    authorId: null,
    authorActive: null,
    currentWorkItemId: null,
    currentOaTaskId: null,
    outcome: params ? 'failed' : 'missing',
    outcomeReason: params ? 'case_execution_failed' : 'invalid_case_params',
    suggestedWorkItemId: null,
    suggestedTarget: null,
    reason: null,
    authorCanRead: null,
  };
  return { params, suggestion };
}

export async function loadRelinkRecord(
  q: Queryable,
  recordId: string,
  suggestion: RelinkSuggestionDraft,
) {
  const [record] = await q
    .select({
      authorId: workRecords.ownerId,
      source: workRecords.source,
      sourceId: workRecords.sourceId,
      authorStatus: users.status,
      currentWorkItemId: workRecords.workItemId,
      itemSource: workItems.source,
      itemSourceId: workItems.sourceId,
    })
    .from(workRecords)
    .innerJoin(users, eq(users.id, workRecords.ownerId))
    .leftJoin(workItems, eq(workItems.id, workRecords.workItemId))
    .where(eq(workRecords.id, recordId));
  suggestion.authorId = record?.authorId ?? null;
  suggestion.oaReportId = record?.source === 'oa' ? record.sourceId : null;
  suggestion.authorActive = record ? record.authorStatus === 'active' : null;
  suggestion.currentWorkItemId = record?.currentWorkItemId ?? null;
  suggestion.currentOaTaskId =
    record?.itemSource === 'oa' ? record.itemSourceId : null;
}

export async function loadRelinkTargets(q: Queryable, ids: string[]) {
  const targets = new Map<string, RelinkTarget>();
  const items = await q
    .select({
      id: workItems.id,
      source: workItems.source,
      sourceId: workItems.sourceId,
      kind: scopes.kind,
      name: scopes.name,
      product: products.name,
      path: sql<string[]>`array(
        with recursive ancestors(title, parent_id, depth) as (
          select ${workItems.title}, ${workItems.parentId}, 0
          union all
          select p.title, p.parent_id, a.depth + 1
          from ancestors a join work_items p on p.id = a.parent_id
        ) select title from ancestors order by depth desc
      )`,
    })
    .from(workItems)
    .innerJoin(scopes, eq(scopes.id, workItems.scopeId))
    .leftJoin(products, eq(products.id, scopes.productId))
    .where(inArray(workItems.id, ids));
  for (const { id, source, sourceId, kind, name, product, path } of items) {
    if (source === 'oa') {
      if (sourceId !== null) targets.set(id, { oaTaskId: sourceId });
    } else {
      targets.set(id, {
        scope: {
          kind,
          name,
          ...(kind === 'release' && product !== null ? { product } : {}),
        },
        path,
      });
    }
  }
  return targets;
}

function isInaccessible(error: unknown) {
  return error instanceof AppError && error.code === 'INACCESSIBLE';
}

async function canAuthorRead(
  q: Queryable,
  authorId: string,
  workItemId: string,
) {
  const author = await currentActor(q, authorId).catch((error: unknown) => {
    if (isInaccessible(error)) return null;
    throw error;
  });
  if (!author) return null;
  try {
    await authorize(q, author, canReadItem(workItemId));
    return true;
  } catch (error) {
    if (isInaccessible(error)) return false;
    throw error;
  }
}

export async function finishRelinkSuggestion(
  db: Db,
  suggestion: RelinkSuggestionDraft,
  outcome: RunOutcome,
  targets: ReadonlyMap<string, RelinkTarget>,
) {
  const { link } = (outcome.output as RecordRelinkOut | undefined) ?? {};
  const { authorId } = suggestion;
  const target = link ? targets.get(link.workItem) : null;
  if (target === undefined) throw new Error('建议工作项缺少执行表标识');
  if (authorId && link) {
    suggestion.authorCanRead = await db.transaction(
      (q) => canAuthorRead(q, authorId, link.workItem),
      { accessMode: 'read only', isolationLevel: 'repeatable read' },
    );
    suggestion.authorActive = suggestion.authorCanRead !== null;
  }
  suggestion.outcome = outcome.status;
  suggestion.outcomeReason = outcome.reason ?? null;
  suggestion.suggestedWorkItemId = link?.workItem ?? null;
  suggestion.suggestedTarget = target;
  suggestion.reason = link?.reason ?? null;
}
