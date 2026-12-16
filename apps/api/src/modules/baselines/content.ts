import { inArray } from 'drizzle-orm';
import { z } from 'zod';
import { requestHash } from '../../core/command.js';
import type { Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { normalizedUuid } from '../../core/uuid.js';
import { acceptanceConditionVersions as versions } from '../conditions/schema.js';

const item = z.object({
  workItemId: normalizedUuid,
  title: z.string().min(1),
  isExternalCommitment: z.boolean(),
});
const milestone = item.extend({ targetDate: z.iso.date() });
const text = z.string().trim().min(1).max(20000);
const fields = z.object({
  goal: z.string(),
  scopeText: z.string(),
  acceptanceRequirements: z.string(),
  resources: z.array(z.object({ text, workItemId: normalizedUuid.nullable() })),
});

export const BaselineDeliverable = item.extend({
  conditionVersionIds: z.array(normalizedUuid),
});
export type BaselineDeliverable = z.infer<typeof BaselineDeliverable>;
export const BaselineMilestone = milestone.extend({
  requiredConditionVersionIds: z.array(normalizedUuid),
  deliverables: z.array(BaselineDeliverable),
});
export type BaselineMilestone = z.infer<typeof BaselineMilestone>;
export const ExternalCommitment = z.object({
  id: normalizedUuid,
  text,
  dueDate: z.iso.date().nullable(),
  customer: z.string().max(20000),
});
export type ExternalCommitment = z.infer<typeof ExternalCommitment>;
export const BaselineContent = fields.extend({
  schema: z.literal(1),
  milestones: z.array(BaselineMilestone),
  deliverables: z.array(BaselineDeliverable),
  releaseConditionVersionIds: z.array(normalizedUuid),
  externalCommitments: z.array(ExternalCommitment),
});
export type BaselineContent = z.infer<typeof BaselineContent>;

export const ConditionDraft = z.object({
  conditionId: normalizedUuid.optional(),
  text,
});
export type ConditionDraft = z.infer<typeof ConditionDraft>;
// 草稿标题须结合旧基线判断是否真的改名，快照仍要求标题非空。
export const DeliverableDraft = item.extend({
  title: z.string(),
  conditions: z.array(ConditionDraft),
});
export type DeliverableDraft = z.infer<typeof DeliverableDraft>;
export const MilestoneDraft = milestone.extend({
  title: z.string(),
  requiredConditions: z.array(ConditionDraft),
  deliverables: z.array(DeliverableDraft),
});
export type MilestoneDraft = z.infer<typeof MilestoneDraft>;
export const BaselineDraft = fields.extend({
  milestones: z.array(MilestoneDraft),
  deliverables: z.array(DeliverableDraft),
  releaseConditions: z.array(ConditionDraft),
  externalCommitments: z
    .array(ExternalCommitment.partial({ id: true }))
    .optional(),
});
export type BaselineDraft = z.infer<typeof BaselineDraft>;
export const ConditionView = ConditionDraft.extend({
  conditionId: normalizedUuid,
  versionId: normalizedUuid,
  versionNo: z.number().int().positive(),
});
export type ConditionView = z.infer<typeof ConditionView>;

export function contentHash(content: BaselineContent): string {
  return requestHash(content);
}

export function baselineItemIds(content: BaselineContent) {
  return {
    milestones: new Set(content.milestones.map((m) => m.workItemId)),
    deliverables: new Set(
      [
        ...content.deliverables,
        ...content.milestones.flatMap((m) => m.deliverables),
      ].map((d) => d.workItemId),
    ),
  };
}

export async function viewFromContent(
  q: Queryable,
  content: BaselineContent,
  includeBusiness: boolean,
) {
  const { goal, scopeText, acceptanceRequirements, resources } = content;
  const ids = [
    ...content.releaseConditionVersionIds,
    ...content.deliverables.flatMap((d) => d.conditionVersionIds),
    ...content.milestones.flatMap((m) => [
      ...m.requiredConditionVersionIds,
      ...m.deliverables.flatMap((d) => d.conditionVersionIds),
    ]),
  ];
  const rows = ids.length
    ? await q
        .select({
          conditionId: versions.conditionId,
          versionId: versions.id,
          versionNo: versions.versionNo,
          text: versions.text,
        })
        .from(versions)
        .where(inArray(versions.id, ids))
    : [];
  const byId = new Map(rows.map((row) => [row.versionId, row]));
  function condition(id: string): ConditionView {
    const row = byId.get(id);
    if (!row) throw new AppError('INVALID_STATE', '找不到基线引用的条件版本');
    return row;
  }
  function deliverable({ conditionVersionIds, ...item }: BaselineDeliverable) {
    return { ...item, conditions: conditionVersionIds.map(condition) };
  }
  return {
    goal,
    scopeText,
    acceptanceRequirements,
    resources,
    milestones: content.milestones.map(
      ({ requiredConditionVersionIds, deliverables, ...m }) => ({
        ...m,
        requiredConditions: requiredConditionVersionIds.map(condition),
        deliverables: deliverables.map(deliverable),
      }),
    ),
    deliverables: content.deliverables.map(deliverable),
    releaseConditions: content.releaseConditionVersionIds.map(condition),
    ...(includeBusiness && {
      externalCommitments: content.externalCommitments,
    }),
  };
}

export async function draftFromContent(
  q: Queryable,
  content: BaselineContent,
): Promise<BaselineDraft> {
  return BaselineDraft.parse(await viewFromContent(q, content, true));
}
