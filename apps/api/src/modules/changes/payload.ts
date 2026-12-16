import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { normalizedUuid } from '../../core/uuid.js';
import {
  BaselineDraft,
  type ConditionDraft,
  draftFromContent,
} from '../baselines/content.js';
import { diffDrafts, scopeFields } from '../baselines/diff.js';
import { currentBaseline, nearestMilestone } from '../baselines/service.js';
import type { ConditionTarget } from '../conditions/rules.js';
import {
  assertConditionsEditable,
  currentConditions,
} from '../conditions/service.js';
import { deliveryOutstandingItems } from '../delivery/schema.js';
import { isFinishedScope } from '../scopes/rules.js';
import { scopes } from '../scopes/schema.js';
import { normalizeTitle, workItemTitle } from '../workitems/fields.js';
import { workItems } from '../workitems/schema.js';

export const ChangePayload = z.object({
  targets: z
    .array(
      z.object({ scopeId: normalizedUuid, draft: BaselineDraft.nullable() }),
    )
    .min(1),
  moves: z.array(
    z.object({
      workItemId: normalizedUuid,
      toScopeId: normalizedUuid,
      toParentId: normalizedUuid.nullable(),
    }),
  ),
  outstandingRemovals: z.array(normalizedUuid),
});
export type ChangePayload = z.infer<typeof ChangePayload>;
export function draftItems(draft: BaselineDraft | null) {
  return [
    ...(draft?.milestones ?? []),
    ...(draft?.deliverables ?? []),
    ...(draft?.milestones.flatMap((m) => m.deliverables) ?? []),
  ];
}
export async function preparePayload(q: Queryable, payload: ChangePayload) {
  const tree = await projectedTree(q, payload);
  const targets = await Promise.all(
    payload.targets.map(async ({ scopeId, draft: submitted }) => {
      const base = await currentBaseline(q, scopeId);
      const before = base ? await draftFromContent(q, base.content) : null;
      // 修订载荷保留原输入用于核对哈希，目标快照按基线落地的标题规则保留原值。
      const draft = structuredClone(submitted);
      const previous = new Map(
        draftItems(before).map((row) => [row.workItemId, row.title]),
      );
      for (const row of draftItems(draft)) {
        const original =
          previous.get(row.workItemId) ?? tree.nodes.get(row.workItemId)?.title;
        const normalized = normalizeTitle(row.title);
        row.title =
          original !== undefined && normalizeTitle(original) === normalized
            ? original
            : normalized;
      }
      return {
        scopeId,
        baseVersionId: base?.id ?? null,
        before,
        draft,
        diff: diffDrafts(before, draft),
      };
    }),
  );
  return { tree, targets };
}
export type PreparedPayload = Awaited<ReturnType<typeof preparePayload>>;

// 按载荷顺序在目标范围内模拟移动。保留实际经过跨范围移动的整棵子树，供引用失效提示使用。
async function projectedTree(q: Queryable, payload: ChangePayload) {
  const ids = payload.targets.map((t) => t.scopeId);
  const rows = await q
    .select({
      id: workItems.id,
      parentId: workItems.parentId,
      scopeId: workItems.scopeId,
      title: workItems.title,
      type: workItems.type,
      status: workItems.status,
      closureState: workItems.closureState,
      plannedStart: workItems.plannedStart,
      isExternalCommitment: workItems.isExternalCommitment,
    })
    .from(workItems)
    .where(inArray(workItems.scopeId, ids));
  const nodes = new Map(rows.map((row) => [row.id, row]));
  const moved = new Set<string>(),
    crossed = new Set<string>(),
    receivers = new Set<string>(),
    sources = new Set<string>(),
    roots = new Set<string>();
  const problems: AppError[] = [];
  const children = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.parentId) {
      const group = children.get(row.parentId) ?? new Set<string>();
      group.add(row.id);
      children.set(row.parentId, group);
    }
  }
  for (const move of payload.moves) {
    const node = nodes.get(move.workItemId);
    const parent = move.toParentId ? nodes.get(move.toParentId) : null;
    if (
      !node ||
      !ids.includes(move.toScopeId) ||
      (move.toParentId && parent?.scopeId !== move.toScopeId)
    ) {
      problems.push(
        new AppError(
          'VALIDATION',
          '移动来源和目的范围必须都是目标，父项须属于目的范围',
        ),
      );
      continue;
    }
    if (roots.has(node.id) || node.status === 'cancelled') {
      problems.push(new AppError('VALIDATION', '移动项不能重复或已取消'));
      continue;
    }
    roots.add(node.id);
    const subtree = new Set<string>([node.id]);
    for (const id of subtree)
      for (const child of children.get(id) ?? []) subtree.add(child);
    if (parent && subtree.has(parent.id)) {
      problems.push(new AppError('VALIDATION', '移动后父子关系不能成环'));
      continue;
    }
    if (node.scopeId === move.toScopeId && node.parentId === move.toParentId) {
      problems.push(new AppError('VALIDATION', '移动没有改动'));
      continue;
    }
    if ([...subtree].some((id) => nodes.get(id)?.closureState === 'pending'))
      problems.push(
        new AppError('INVALID_STATE', '关闭申请中的里程碑不能移动'),
      );
    sources.add(node.scopeId);
    const cross = node.scopeId !== move.toScopeId;
    if (cross) receivers.add(move.toScopeId);
    if (node.parentId) children.get(node.parentId)?.delete(node.id);
    node.parentId = move.toParentId;
    if (parent) {
      const group = children.get(parent.id) ?? new Set<string>();
      group.add(node.id);
      children.set(parent.id, group);
    }
    for (const id of subtree) {
      moved.add(id);
      if (cross) crossed.add(id);
      const child = nodes.get(id);
      if (child) child.scopeId = move.toScopeId;
    }
  }
  return { nodes, moved, crossed, receivers, sources, problems };
}
export async function checkPayload(
  q: Queryable,
  payload: ChangePayload,
  mode: 'throw' | 'collect',
): Promise<string[]> {
  return validatePrepared(q, payload, await preparePayload(q, payload), mode);
}
export async function validatePrepared(
  q: Queryable,
  payload: ChangePayload,
  { tree, targets: comparisons }: PreparedPayload,
  mode: 'throw' | 'collect',
) {
  const issues: AppError[] = [];
  const issue = (
    message: string,
    code: 'INVALID_STATE' | 'VALIDATION' = 'VALIDATION',
  ) => issues.push(new AppError(code, message));
  const ids = payload.targets.map((t) => t.scopeId);
  if (!ids.length || new Set(ids).size !== ids.length)
    issue('请选择目标范围且不能重复');
  const ranges = await q
    .select({ id: scopes.id, kind: scopes.kind, status: scopes.status })
    .from(scopes)
    .where(inArray(scopes.id, ids));
  issues.push(...tree.problems);
  const seen = new Set<string>();
  let changed = tree.moved.size > 0 || payload.outstandingRemovals.length > 0;
  async function conditions(target: ConditionTarget, rows: ConditionDraft[]) {
    const current = await currentConditions(q, target, true);
    const byId = new Map(current.map((r) => [r.id, r.text]));
    const assigned = new Set<string>();
    let different = current.length !== rows.length;
    for (const row of rows) {
      if (row.conditionId) {
        if (!byId.has(row.conditionId) || assigned.has(row.conditionId))
          issue('草稿中的条件须属于当前对象、有效且不能重复');
        assigned.add(row.conditionId);
      }
      if (!row.conditionId || byId.get(row.conditionId) !== row.text)
        different = true;
    }
    if (different) {
      try {
        await assertConditionsEditable(q, target);
      } catch (e) {
        if (e instanceof AppError) issues.push(e);
        else throw e;
      }
    }
  }
  for (const { scopeId, before, draft, diff } of comparisons) {
    const scope = ranges.find((r) => r.id === scopeId);
    if (!scope) {
      issue('目标范围不存在');
      continue;
    }
    if (isFinishedScope(scope.status))
      issue('已结项或已取消的范围不能作为目标', 'INVALID_STATE');
    if (!before) {
      if (draft || !tree.receivers.has(scopeId) || tree.sources.has(scopeId))
        issue('无基线的目标只能接收移动的工作项，不能填写草稿');
      continue;
    }
    if (!draft) {
      issue('已有基线的目标必须填写草稿');
      continue;
    }
    changed ||= !!(
      diff.scopeFields.length ||
      diff.added.length ||
      diff.removed.length ||
      diff.changed.length ||
      diff.releaseConditions ||
      diff.resources ||
      diff.externalCommitments
    );
    for (const k of scopeFields)
      if (before[k] !== draft[k] && draft[k].length > 20000)
        issue('范围文字最多为 20000 字');
    if (
      draft.resources.some(
        (r) =>
          r.workItemId && tree.nodes.get(r.workItemId)?.scopeId !== scopeId,
      )
    )
      issue('资源关联的工作项须属于移动后的目标范围');
    const commitments =
      draft.externalCommitments?.flatMap((c) => (c.id ? [c.id] : [])) ?? [];
    if (new Set(commitments).size !== commitments.length)
      issue('对外承诺不能重复');
    const previous = new Map(draftItems(before).map((i) => [i.workItemId, i]));
    const groups = new Map(
      draft.milestones.flatMap((m) =>
        m.deliverables.map((d) => [d.workItemId, m.workItemId] as const),
      ),
    );
    for (const row of draftItems(draft)) {
      const node = tree.nodes.get(row.workItemId);
      const milestone = 'targetDate' in row;
      if (seen.has(row.workItemId)) issue('基线工作项不能重复');
      seen.add(row.workItemId);
      if (
        !node ||
        node.scopeId !== scopeId ||
        node.type !== (milestone ? 'milestone' : 'deliverable') ||
        node.status === 'cancelled'
      ) {
        issue('基线工作项须属于移动后的目标范围、类型一致且未取消');
        continue;
      }
      if (
        normalizeTitle(previous.get(node.id)?.title ?? node.title) !==
          normalizeTitle(row.title) &&
        !workItemTitle.safeParse(row.title).success
      )
        issue('工作项标题不能为空且最多为 200 字');
      if (milestone) {
        if (node.plannedStart && row.targetDate < node.plannedStart)
          issue('计划截止日期不能早于开始日期');
      } else if (
        (nearestMilestone(node, tree.nodes)?.id ?? null) !==
        (groups.get(node.id) ?? null)
      )
        issue('交付物须归到最近的里程碑，所属里程碑必须纳入基线');
      await conditions(
        { workItemId: node.id },
        milestone ? row.requiredConditions : row.conditions,
      );
    }
    if (scope.kind === 'release')
      await conditions({ releaseId: scopeId }, draft.releaseConditions);
    else if (draft.releaseConditions.length) issue('项目不能填写发布条件');
  }
  if (payload.outstandingRemovals.length) {
    const open = await q
      .select({ id: deliveryOutstandingItems.id })
      .from(deliveryOutstandingItems)
      .where(
        and(
          inArray(deliveryOutstandingItems.id, payload.outstandingRemovals),
          inArray(
            deliveryOutstandingItems.projectId,
            ranges
              .filter(
                (scope) =>
                  scope.kind === 'project' &&
                  comparisons.some((c) => c.scopeId === scope.id && c.before),
              )
              .map((scope) => scope.id),
          ),
          eq(deliveryOutstandingItems.state, 'open'),
        ),
      );
    if (open.length !== payload.outstandingRemovals.length)
      issue('调出的未完成内容必须是目标项目中尚未履行的条目，且不能重复');
  }
  if (!changed) issue('没有改动');
  if (mode === 'throw' && issues[0]) throw issues[0];
  return [...new Set(issues.map((i) => i.message))];
}
