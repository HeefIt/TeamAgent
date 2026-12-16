import { expect } from 'vitest';
import { BaselineDraft } from '../../src/modules/baselines/content.js';
import type { ChangePayload } from '../../src/modules/changes/payload.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import { makeRelease, makeUser, makeWorkItem } from '../helpers/factory.js';

export const fails = (p: Promise<unknown>, code: string) =>
  expect(p).rejects.toMatchObject({ cause: { code } });
export async function fixture({ withExternalCommitments = true } = {}) {
  const db = testDb();
  const user = () => makeUser(db, { mustChangePassword: false });
  const root = await user(),
    member = await user();
  const api = (actor = root, key?: string) => callerFor(db, actor, key);
  const scope = await makeRelease(db, { rootOwnerId: root.userId });
  const scopeId = scope.id;
  const m = await makeWorkItem(db, {
    scopeId,
    ownerId: root.userId,
    acceptanceOwnerId: root.userId,
    type: 'milestone',
    plannedDue: '2027-04-01',
  });
  const d = await makeWorkItem(db, {
    scopeId,
    ownerId: root.userId,
    parentId: m.id,
    type: 'deliverable',
  });
  await api().scope.addMember({ scopeId, userId: member.userId });
  await api().condition.create({
    scopeId,
    kind: 'deliverable',
    workItemId: d.id,
    text: '尺寸合格',
  });
  const base = await api().baseline.confirm({
    scopeId,
    expectedVersion: 1,
    externalItemIds: [],
    externalCommitments: withExternalCommitments
      ? [{ text: '交付样件', customer: '虚构客户甲', dueDate: null }]
      : [],
    resources: [],
  });
  const draft = BaselineDraft.parse(
    (await api(member).baseline.current({ scopeId }))?.content,
  );
  const milestone = draft.milestones[0];
  const deliverable = milestone?.deliverables[0];
  if (!milestone || !deliverable) throw new Error('未读到虚构里程碑和交付物');
  milestone.targetDate = '2027-05-01';
  const target = { scopeId, draft: draft as BaselineDraft | null };
  const payload: ChangePayload = {
    targets: [target],
    moves: [],
    outstandingRemovals: [],
  };
  const input = {
    title: '调整交期',
    reason: '样件试验',
    impact: '延后一个月',
    marksExternal: false,
    payload,
  };
  return {
    milestone,
    deliverable,
    target,
    db,
    user,
    root,
    member,
    api,
    scopeId,
    m,
    d,
    base,
    draft,
    input,
    payload,
  };
}
