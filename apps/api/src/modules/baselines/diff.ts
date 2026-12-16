import { normalizeTitle } from '../workitems/fields.js';
import type {
  BaselineDraft,
  ConditionDraft,
  DeliverableDraft,
  MilestoneDraft,
} from './content.js';

export const scopeFields = [
  'goal',
  'scopeText',
  'acceptanceRequirements',
] as const;
type ItemField =
  | 'title'
  | 'targetDate'
  | 'isExternalCommitment'
  | 'conditions'
  | 'grouping';
export type DraftDiff = {
  scopeFields: (typeof scopeFields)[number][];
  added: string[];
  removed: string[];
  changed: { workItemId: string; fields: ItemField[] }[];
  resources: boolean;
  releaseConditions: boolean;
  externalCommitments: boolean;
  textOnly: boolean;
};

function multiset<T>(rows: readonly T[], key: (row: T) => unknown) {
  return JSON.stringify(rows.map((row) => JSON.stringify(key(row))).sort());
}
function conditionTexts(rows: ConditionDraft[]) {
  return multiset(rows, (c) => [c.conditionId ?? null, c.text]);
}
function sameConditionOrder(before: ConditionDraft[], after: ConditionDraft[]) {
  return (
    before.length === after.length &&
    after.every(
      (row, i) =>
        row.conditionId !== undefined &&
        row.conditionId === before[i]?.conditionId,
    )
  );
}
function resourceDiff(
  before: BaselineDraft['resources'],
  after: BaselineDraft['resources'],
) {
  if (
    before.length !== after.length ||
    after.some((row, i) => row.workItemId !== before[i]?.workItemId)
  )
    return { changed: true, structural: true };
  if (after.every((row, i) => row.text === before[i]?.text))
    return { changed: false, structural: false };
  // 资源没有行 ID。位置上的工作项不变时，对照两边仍然存在且数量相同的原行，
  // 只有它们的相对次序改变才算调序。一个旧词被用于新文字，本身不能证明调序。
  const key = (row: BaselineDraft['resources'][number]) =>
    JSON.stringify([row.workItemId, row.text]);
  const oldRows = before.map(key);
  const newRows = after.map(key);
  const countDelta = new Map<string, number>();
  for (const row of oldRows)
    countDelta.set(row, (countDelta.get(row) ?? 0) + 1);
  for (const row of newRows)
    countDelta.set(row, (countDelta.get(row) ?? 0) - 1);
  const retained = (row: string) => countDelta.get(row) === 0;
  const originalOrder = oldRows.filter(retained);
  return {
    changed: true,
    structural: newRows
      .filter(retained)
      .some((row, i) => row !== originalOrder[i]),
  };
}
function draftItems(draft: BaselineDraft | null) {
  const items = new Map<
    string,
    {
      row: MilestoneDraft | DeliverableDraft;
      parent: string | null;
      conditions: ConditionDraft[];
    }
  >();
  function addDeliverable(row: DeliverableDraft, parent: string | null) {
    items.set(row.workItemId, { row, parent, conditions: row.conditions });
  }
  for (const row of draft?.milestones ?? []) {
    items.set(row.workItemId, {
      row,
      parent: null,
      conditions: row.requiredConditions,
    });
    for (const d of row.deliverables) addDeliverable(d, row.workItemId);
  }
  for (const d of draft?.deliverables ?? []) addDeliverable(d, null);
  return items;
}
export function diffDrafts(
  base: BaselineDraft | null,
  next: BaselineDraft | null,
): DraftDiff {
  const before = draftItems(base),
    after = draftItems(next);
  const added = [...after.keys()].filter((id) => !before.has(id));
  const removed = [...before.keys()].filter((id) => !after.has(id));
  const changed: DraftDiff['changed'] = [];
  let textOnly =
    !!base &&
    !!next &&
    JSON.stringify([...before.keys()]) === JSON.stringify([...after.keys()]);
  for (const [workItemId, b] of after) {
    const a = before.get(workItemId);
    if (!a) continue;
    const fields: ItemField[] = [];
    if (normalizeTitle(a.row.title) !== normalizeTitle(b.row.title))
      fields.push('title');
    const date = (r: typeof a.row) => ('targetDate' in r ? r.targetDate : null);
    if (date(a.row) !== date(b.row)) {
      fields.push('targetDate');
      textOnly = false;
    }
    if (a.row.isExternalCommitment !== b.row.isExternalCommitment) {
      fields.push('isExternalCommitment');
      textOnly = false;
    }
    if (conditionTexts(a.conditions) !== conditionTexts(b.conditions)) {
      fields.push('conditions');
    }
    if (!sameConditionOrder(a.conditions, b.conditions)) textOnly = false;
    if (a.parent !== b.parent) {
      fields.push('grouping');
      textOnly = false;
    }
    if (fields.length) changed.push({ workItemId, fields });
  }
  const oldRelease = base?.releaseConditions ?? [],
    newRelease = next?.releaseConditions ?? [];
  const oldResources = base?.resources ?? [],
    newResources = next?.resources ?? [];
  const oldExternal = base?.externalCommitments ?? [],
    newExternal = next ? (next.externalCommitments ?? oldExternal) : [];
  const releaseConditions =
    conditionTexts(oldRelease) !== conditionTexts(newRelease);
  const resources = resourceDiff(oldResources, newResources);
  const externalCommitments =
    multiset(oldExternal, (r) => [r.id, r.dueDate, r.customer, r.text]) !==
    multiset(newExternal, (r) => [r.id, r.dueDate, r.customer, r.text]);
  textOnly &&=
    sameConditionOrder(oldRelease, newRelease) &&
    !resources.structural &&
    newExternal.every((r) => r.id !== undefined) &&
    oldExternal.length === newExternal.length &&
    newExternal.every(
      (row, i) =>
        row.id === oldExternal[i]?.id &&
        row.dueDate === oldExternal[i]?.dueDate,
    );
  return {
    scopeFields: scopeFields.filter((f) => base?.[f] !== next?.[f]),
    added,
    removed,
    changed,
    resources: resources.changed,
    releaseConditions,
    externalCommitments,
    textOnly,
  };
}
