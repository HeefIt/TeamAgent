import {
  and,
  desc,
  eq,
  getTableColumns,
  inArray,
  isNull,
  ne,
  sql,
} from 'drizzle-orm';
import {
  type ActingAs,
  type Actor,
  authorize,
  type Rule,
} from '../../core/authz.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import type { BaselineContent } from '../baselines/content.js';
import { acceptanceConditionVersions as versions } from '../conditions/schema.js';
import { activeConditions } from '../conditions/service.js';
import {
  onAcceptanceRecorded,
  onRevisionSubmitted,
} from '../dependencies/service.js';
import { users } from '../org/schema.js';
import { assertScopeUnfinished, isFinishedScope } from '../scopes/rules.js';
import { projectReleaseLinks, scopes } from '../scopes/schema.js';
import { readableItems } from '../summary/service.js';
import { canEditItem, canReadItem } from '../workitems/rules.js';
import { workItems } from '../workitems/schema.js';
import {
  acceptanceOwnerOf,
  canAcceptDeliverable,
  deliverableState,
  pendingRecheckQuery,
} from './rules.js';
import {
  acceptanceRecords,
  type ConditionResult,
  acceptanceRecheckItems as rechecks,
  revisionReviews,
  revisions,
} from './schema.js';

export type { DeliverableState } from './rules.js';
export { acceptanceOwnerOf, canAcceptDeliverable, deliverableState };

type Revision = typeof revisions.$inferSelect;
type Acceptance = typeof acceptanceRecords.$inferSelect;
type SubmitInput = Pick<Revision, 'deliverableId' | 'label' | 'kind'> & {
  location?: string;
  gitCommit?: string;
  gitTag?: string;
  note?: string;
};
type RecordInput = Pick<
  Acceptance,
  'revisionId' | 'conclusion' | 'conditionResults'
> & {
  findings?: string;
  correctsRecordId?: string;
};
function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}
function invalid(message: string): never {
  throw new AppError('INVALID_STATE', message);
}
function validate(ok: unknown, message: string): asserts ok {
  if (!ok) throw new AppError('VALIDATION', message);
}

async function itemForRevision(q: Queryable, id: string) {
  const [revision] = await q
    .select({ deliverableId: revisions.deliverableId })
    .from(revisions)
    .where(eq(revisions.id, id));
  return revision?.deliverableId ?? inaccessible();
}

function checkReferenceTarget(
  scopeKind: typeof scopes.$inferSelect.kind,
  item: Pick<typeof workItems.$inferSelect, 'type' | 'status'>,
) {
  if (
    scopeKind !== 'project' ||
    item.type !== 'deliverable' ||
    item.status === 'cancelled'
  )
    invalid('只能在未取消的项目交付物上引用版本修订');
}

function referenceEditor(id: string): Rule {
  return async (q, actor) => {
    await authorize(q, actor, canReadItem(id));
    return (
      (await canEditItem(id)(q, actor)) ??
      invalid('只有项目交付物的编辑者可以引用修订')
    );
  };
}

async function deliverableCommand<T>(
  db: Db,
  actor: Actor,
  name: string,
  input: unknown,
  key: string | undefined,
  id: string,
  rule: Rule,
  write: (
    c: CommandContext,
    item: typeof workItems.$inferSelect,
    actingAs: ActingAs,
    scopeKind: typeof scopes.$inferSelect.kind,
  ) => Promise<T>,
  projectOnly = false,
) {
  return runCommand(
    db,
    {
      name,
      actor,
      input,
      key,
      authorizeReplay: async (tx) => {
        await authorize(tx, actor, rule);
      },
    },
    async (c) => {
      await authorize(c.tx, actor, rule);
      // 与工作项移动同序，先共享范围键锁，再锁工作项并重新检查权限和归属。
      const [scope] = await c.tx
        .select({ id: scopes.id, kind: scopes.kind, status: scopes.status })
        .from(workItems)
        .innerJoin(scopes, eq(scopes.id, workItems.scopeId))
        .where(eq(workItems.id, id))
        .for('key share', { of: scopes });
      const [item] = await c.tx
        .select()
        .from(workItems)
        .where(eq(workItems.id, id))
        .for('update');
      if (!scope || !item) inaccessible();
      const actingAs = await authorize(c.tx, actor, rule);
      validate(item.scopeId === scope.id, '工作项所属范围已变更，请刷新后重试');
      assertScopeUnfinished(scope.status);
      if (projectOnly) checkReferenceTarget(scope.kind, item);
      validate(item.type === 'deliverable', '只能对交付物操作');
      return write(c, item, actingAs, scope.kind);
    },
  );
}

async function notifyOwner(
  c: CommandContext,
  recipientId: string,
  deliverableId: string,
  eventId: string,
  kind: string,
  title: string,
) {
  const [active] = await c.tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, recipientId), eq(users.status, 'active')));
  if (
    !active ||
    !(await canReadItem(deliverableId)(c.tx, {
      userId: recipientId,
      roles: [],
    }))
  )
    return;
  await c.notify([
    {
      recipientId,
      kind,
      title,
      objectType: 'work_item',
      objectId: deliverableId,
      dedupeKey: `${kind}:${eventId}`,
    },
  ]);
}

async function appendRevision(
  c: CommandContext,
  action: string,
  actingAs: ActingAs,
  values: typeof revisions.$inferInsert,
) {
  const [row] = await c.tx
    .insert(revisions)
    .values(values)
    .onConflictDoNothing({ target: [revisions.deliverableId, revisions.label] })
    .returning();
  validate(row, '同一交付物内的修订名称必须唯一');
  await c.audit({
    action,
    objectType: 'revision',
    objectId: row.id,
    actingAs,
    before: {},
    after: row,
  });
  await notifyOwner(
    c,
    await acceptanceOwnerOf(c.tx, row.deliverableId),
    row.deliverableId,
    row.id,
    'revision_submitted',
    '交付物已提交新修订，请验收',
  );
  await onRevisionSubmitted(c, row.deliverableId);
  return { id: row.id };
}

async function notifyReferencingOwners(
  c: CommandContext,
  sourceItemId: string,
  newRevisionId: string,
) {
  // 先找引用过此成果的项目，再核对当前最新修订；旧记录本身不会触发通知。
  const { rows } = await c.tx.execute<{ id: string; owner_id: string }>(sql`
    select distinct w.id, w.owner_id from revisions source
    join revisions ref on ref.source_revision_id=source.id
    join work_items w on w.id=ref.deliverable_id
    join scopes s on s.id=w.scope_id
    where source.deliverable_id=${sourceItemId} and source.id<>${newRevisionId}
      and s.kind='project' and w.type='deliverable'
      and ref.id=(select r.id from revisions r where r.deliverable_id=w.id
        order by r.submitted_at desc, r.id desc limit 1)`);
  for (const { id, owner_id } of rows)
    await notifyOwner(
      c,
      owner_id,
      id,
      `${id}:${newRevisionId}`,
      'source_revision_updated',
      '版本侧有更新的修订',
    );
}

export function submitRevision(
  db: Db,
  actor: Actor,
  input: SubmitInput,
  key?: string,
) {
  const action = 'deliverable.submitRevision';
  return deliverableCommand(
    db,
    actor,
    action,
    input,
    key,
    input.deliverableId,
    canEditItem(input.deliverableId),
    async (c, item, actingAs, scopeKind) => {
      if (item.status === 'cancelled') invalid('已取消的交付物不能提交修订');
      const git = input.kind === 'git';
      if (git)
        validate(
          /^[0-9a-f]{7,40}$/i.test(input.gitCommit ?? ''),
          '提交编号须为 7 至 40 位十六进制字符',
        );
      else
        validate(
          !input.gitCommit && !input.gitTag,
          '只有代码修订可以指定提交编号和标签',
        );
      if (input.kind === 'nas' || input.kind === 'other')
        validate(input.location?.trim(), '请填写成果位置');
      const row = await appendRevision(c, action, actingAs, {
        ...input,
        gitCommit: git ? input.gitCommit?.toLowerCase() : null,
        gitTag: git ? input.gitTag : null,
        verifyState: git ? 'fixed' : 'unverified',
        submittedBy: actor.userId,
      });
      if (scopeKind === 'release')
        await notifyReferencingOwners(c, item.id, row.id);
      return row;
    },
  );
}

export async function referenceRevision(
  db: Db,
  actor: Actor,
  input: {
    deliverableId: string;
    sourceRevisionId: string;
    label: string;
    note?: string;
  },
  key?: string,
) {
  // 修订只追加，归属的工作项 ID 不变；其当前所属范围在事务内加锁读取。
  const [source] = await db
    .select()
    .from(revisions)
    .where(eq(revisions.id, input.sourceRevisionId));
  if (!source) inaccessible();
  const rule: Rule = async (q, reader) => {
    await authorize(q, reader, canReadItem(source.deliverableId));
    return referenceEditor(input.deliverableId)(q, reader);
  };
  const action = 'deliverable.referenceRevision';
  return deliverableCommand(
    db,
    actor,
    action,
    input,
    key,
    input.deliverableId,
    rule,
    async (c, item, actingAs) => {
      const [origin] = await c.tx
        .select({
          scopeId: workItems.scopeId,
          type: workItems.type,
          scopeKind: scopes.kind,
        })
        .from(workItems)
        .innerJoin(scopes, eq(scopes.id, workItems.scopeId))
        .where(eq(workItems.id, source.deliverableId))
        .for('share', { of: workItems });
      await authorize(c.tx, actor, canReadItem(source.deliverableId));
      if (source.sourceRevisionId !== null)
        invalid('只能引用版本交付物的原始修订');
      if (origin?.type !== 'deliverable' || origin.scopeKind !== 'release')
        invalid('来源必须是版本交付物的修订');
      const [link] = await c.tx
        .select({ id: projectReleaseLinks.id })
        .from(projectReleaseLinks)
        .where(
          and(
            eq(projectReleaseLinks.projectId, item.scopeId),
            eq(projectReleaseLinks.releaseId, origin.scopeId),
          ),
        )
        .for('key share');
      if (!link) invalid('来源版本尚未关联到该项目');
      return appendRevision(c, action, actingAs, {
        ...input,
        submittedBy: actor.userId,
        kind: source.kind,
        location: source.location,
        gitCommit: source.gitCommit,
        gitTag: source.gitTag,
        verifyState: source.verifyState,
      });
    },
    true,
  );
}

export function referenceOptions(db: Db, actor: Actor, deliverableId: string) {
  return db.transaction(
    async (tx) => {
      await authorize(tx, actor, referenceEditor(deliverableId));
      const [item] = await tx
        .select({
          scopeId: workItems.scopeId,
          type: workItems.type,
          status: workItems.status,
          kind: scopes.kind,
        })
        .from(workItems)
        .innerJoin(scopes, eq(scopes.id, workItems.scopeId))
        .where(eq(workItems.id, deliverableId));
      if (!item) inaccessible();
      checkReferenceTarget(item.kind, item);
      const rows = await tx
        .select({
          id: workItems.id,
          title: workItems.title,
          revisionId: revisions.id,
          label: revisions.label,
        })
        .from(projectReleaseLinks)
        .innerJoin(
          workItems,
          eq(workItems.scopeId, projectReleaseLinks.releaseId),
        )
        .innerJoin(revisions, eq(revisions.deliverableId, workItems.id))
        .where(
          and(
            eq(projectReleaseLinks.projectId, item.scopeId),
            eq(workItems.type, 'deliverable'),
            isNull(revisions.sourceRevisionId),
            await readableItems(tx, actor),
          ),
        )
        .orderBy(
          workItems.title,
          workItems.id,
          desc(revisions.submittedAt),
          desc(revisions.id),
        );
      const options = new Map<
        string,
        {
          id: string;
          title: string;
          revisions: { id: string; label: string }[];
        }
      >();
      for (const { id, title, revisionId, label } of rows) {
        const option = options.get(id) ?? { id, title, revisions: [] };
        option.revisions.push({ id: revisionId, label });
        options.set(id, option);
      }
      return [...options.values()];
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

export async function startReview(
  db: Db,
  actor: Actor,
  input: { revisionId: string },
  key?: string,
) {
  const id = await itemForRevision(db, input.revisionId);
  const action = 'deliverable.startReview';
  return deliverableCommand(
    db,
    actor,
    action,
    input,
    key,
    id,
    canAcceptDeliverable(id),
    async (c, _item, actingAs) => {
      const before = await deliverableState(c.tx, id);
      if (before.latestRevisionId !== input.revisionId || before.latestRecordId)
        invalid('只能开始验收尚无验收记录的最新修订');
      const [existing] = await c.tx
        .select({ id: revisionReviews.id })
        .from(revisionReviews)
        .where(eq(revisionReviews.revisionId, input.revisionId));
      if (existing) return existing;
      const [row] = await c.tx
        .insert(revisionReviews)
        .values({ ...input, startedBy: actor.userId })
        .returning();
      if (!row) invalid('开始验收失败');
      await c.audit({
        action,
        objectType: 'revision_review',
        objectId: row.id,
        actingAs,
        before,
        after: row,
      });
      return { id: row.id };
    },
  );
}

function validateResults(input: RecordInput, expected: string[]) {
  const submitted = new Set(
    input.conditionResults.map((r) => r.conditionVersionId),
  );
  validate(
    expected.length === input.conditionResults.length &&
      expected.every((id) => submitted.has(id)),
    '请逐条判定全部对应版本的验收条件',
  );
  if (input.conclusion === 'pass')
    validate(
      input.conditionResults.every((r) => r.result === 'met'),
      '验收通过要求全部条件满足',
    );
  else
    validate(
      input.findings?.trim(),
      '验收未通过或要求补充时必须填写发现的问题',
    );
}

export async function createRechecks(
  c: CommandContext,
  actingAs: ActingAs,
  input: {
    changeRequestId: string;
    baselineVersionId: string;
    beforeConditions: ReadonlyMap<string, ReadonlySet<string>>;
    after: BaselineContent;
  },
): Promise<void> {
  const deliverables = [
    ...input.after.deliverables,
    ...input.after.milestones.flatMap((m) => m.deliverables),
  ];
  for (const { workItemId, conditionVersionIds } of deliverables) {
    const old = input.beforeConditions.get(workItemId);
    if (!old) invalid('缺少交付物生效前的验收条件');
    if (
      old.size === conditionVersionIds.length &&
      conditionVersionIds.every((id) => old.has(id))
    )
      continue;
    const { latestRevisionId, latestRecordId } = await deliverableState(
      c.tx,
      workItemId,
    );
    if (!latestRevisionId || !latestRecordId) continue;
    const [row] = await c.tx
      .insert(rechecks)
      .values({
        deliverableId: workItemId,
        revisionId: latestRevisionId,
        changeRequestId: input.changeRequestId,
        baselineVersionId: input.baselineVersionId,
      })
      .returning();
    if (!row) invalid('生成重验决定失败');
    await c.audit({
      action: 'deliverable.createRecheck',
      objectType: 'acceptance_recheck_item',
      objectId: row.id,
      actingAs,
      before: {},
      after: row,
    });
  }
}

async function decideRecheck(
  c: CommandContext,
  before: typeof rechecks.$inferSelect,
  actingAs: ActingAs,
  decision:
    | { state: 'kept'; reason: string }
    | { state: 'rechecked'; acceptanceRecordId: string },
) {
  const now = new Date();
  const [after] = await c.tx
    .update(rechecks)
    .set({
      ...decision,
      decidedBy: c.actor.userId,
      actingAs,
      decidedAt: now,
      updatedAt: now,
      version: before.version + 1,
    })
    .where(eq(rechecks.id, before.id))
    .returning();
  if (!after) invalid('记录重验决定失败');
  await c.audit({
    action:
      decision.state === 'kept'
        ? 'deliverable.keepConclusion'
        : 'deliverable.rechecked',
    objectType: 'acceptance_recheck_item',
    objectId: before.id,
    actingAs,
    before,
    after,
    ...(decision.state === 'kept' && { reason: decision.reason }),
  });
  return { id: after.id };
}

export async function keepConclusion(
  db: Db,
  actor: Actor,
  input: { recheckId: string; reason: string; expectedVersion: number },
  key?: string,
) {
  const [target] = await db
    .select({ id: rechecks.deliverableId })
    .from(rechecks)
    .where(eq(rechecks.id, input.recheckId));
  if (!target) inaccessible();
  return deliverableCommand(
    db,
    actor,
    'deliverable.keepConclusion',
    input,
    key,
    target.id,
    canAcceptDeliverable(target.id),
    async (c, _item, actingAs) => {
      const [row] = await c.tx
        .select()
        .from(rechecks)
        .where(eq(rechecks.id, input.recheckId))
        .for('update');
      if (!row) inaccessible();
      if (row.version !== input.expectedVersion)
        throw new AppError('STALE_VERSION', '内容已被修改，请刷新后重试');
      const { rows } = await c.tx.execute(
        sql`select id from (${pendingRecheckQuery(sql`${target.id}`)}) pending where id=${row.id}`,
      );
      if (!rows.length) invalid('该修订当前无需重验决定');
      return decideRecheck(c, row, actingAs, {
        state: 'kept',
        reason: input.reason,
      });
    },
  );
}

export async function recordAcceptance(
  db: Db,
  actor: Actor,
  input: RecordInput,
  key?: string,
) {
  const id = await itemForRevision(db, input.revisionId);
  const action = 'deliverable.recordAcceptance';
  return deliverableCommand(
    db,
    actor,
    action,
    input,
    key,
    id,
    canAcceptDeliverable(id),
    async (c, item, actingAs) => {
      const [previous] = await c.tx
        .select()
        .from(acceptanceRecords)
        .where(eq(acceptanceRecords.revisionId, input.revisionId))
        .orderBy(desc(acceptanceRecords.createdAt), desc(acceptanceRecords.id))
        .limit(1);
      if (input.correctsRecordId) {
        if (!previous || previous.id !== input.correctsRecordId)
          invalid('只能更正本条修订的最新验收记录');
        validateResults(
          input,
          previous.conditionResults.map((r) => r.conditionVersionId),
        );
      } else {
        if (
          (await deliverableState(c.tx, id)).latestRevisionId !==
          input.revisionId
        )
          invalid('只能在最新修订上记录新结论');
        validateResults(
          input,
          (await activeConditions(c.tx, { workItemId: id })).map(
            (v) => v.versionId,
          ),
        );
      }
      const [row] = await c.tx
        .insert(acceptanceRecords)
        .values({ ...input, actorId: actor.userId, actingAs })
        .returning();
      if (!row) invalid('记录验收结论失败');
      await c.audit({
        action,
        objectType: 'acceptance_record',
        objectId: row.id,
        actingAs,
        before: previous ?? {},
        after: row,
      });
      await notifyOwner(
        c,
        item.ownerId,
        id,
        row.id,
        'acceptance_recorded',
        '交付物已有验收结论，请查看',
      );
      await onAcceptanceRecorded(c, row.revisionId);
      if (!input.correctsRecordId) {
        const pending = await c.tx
          .select()
          .from(rechecks)
          .where(
            inArray(
              rechecks.id,
              sql`(select id from (${pendingRecheckQuery(sql`${id}`)}) pending)`,
            ),
          )
          .orderBy(rechecks.id)
          .for('update');
        for (const r of pending)
          await decideRecheck(c, r, actingAs, {
            state: 'rechecked',
            acceptanceRecordId: row.id,
          });
      }
      return { id: row.id };
    },
  );
}

export function get(db: Db, actor: Actor, deliverableId: string) {
  return db.transaction(
    async (tx) => {
      const readAs = await authorize(tx, actor, canReadItem(deliverableId));
      const ownerId = await acceptanceOwnerOf(tx, deliverableId);
      const [owner] = await tx
        .select({ id: users.id, name: users.displayName })
        .from(users)
        .where(eq(users.id, ownerId));
      if (!owner) inaccessible();
      const [item] = await tx
        .select({
          status: workItems.status,
          scopeKind: scopes.kind,
          scopeStatus: scopes.status,
        })
        .from(workItems)
        .innerJoin(scopes, eq(scopes.id, workItems.scopeId))
        .where(eq(workItems.id, deliverableId));
      if (!item) inaccessible();
      const writable = !isFinishedScope(item.scopeStatus);
      let canSubmit = writable && item.status !== 'cancelled';
      if (canSubmit) {
        try {
          await authorize(tx, actor, canEditItem(deliverableId));
        } catch (e) {
          if (!(e instanceof AppError) || e.code !== 'INACCESSIBLE') throw e;
          canSubmit = false;
        }
      }
      const history = await tx
        .select()
        .from(revisions)
        .where(eq(revisions.deliverableId, deliverableId))
        .orderBy(desc(revisions.submittedAt), desc(revisions.id));
      const sourceIds = history.flatMap((r) =>
        r.sourceRevisionId ? [r.sourceRevisionId] : [],
      );
      const sources = sourceIds.length
        ? await tx
            .select({
              id: revisions.id,
              label: revisions.label,
              deliverableTitle: workItems.title,
              readable: sql<boolean>`${await readableItems(tx, actor)}`,
              newer: sql<boolean>`exists (select 1 from revisions newer
          where newer.deliverable_id=${workItems.id} and
          (newer.submitted_at,newer.id)>(${revisions.submittedAt},${revisions.id}))`,
            })
            .from(revisions)
            .innerJoin(workItems, eq(workItems.id, revisions.deliverableId))
            .where(inArray(revisions.id, sourceIds))
        : [];
      const sourceById = new Map(
        sources.map((s) => [
          s.id,
          {
            revisionId: s.readable ? s.id : null,
            label: s.label,
            deliverableTitle: s.deliverableTitle,
            newerRevisionExists: s.readable ? s.newer : null,
          },
        ]),
      );
      const records = await tx
        .select({
          record: acceptanceRecords,
          actorName: users.displayName,
          verifyState: revisions.verifyState,
        })
        .from(acceptanceRecords)
        .innerJoin(revisions, eq(revisions.id, acceptanceRecords.revisionId))
        .innerJoin(users, eq(users.id, acceptanceRecords.actorId))
        .where(eq(revisions.deliverableId, deliverableId))
        .orderBy(desc(acceptanceRecords.createdAt), desc(acceptanceRecords.id));
      const versionIds = new Set(
        records.flatMap(({ record }) =>
          record.conditionResults.map((r) => r.conditionVersionId),
        ),
      );
      const texts = await tx
        .select({
          id: versions.id,
          text: versions.text,
          versionNo: versions.versionNo,
        })
        .from(versions)
        .where(inArray(versions.id, [...versionIds]));
      const byId = new Map(texts.map((v) => [v.id, v]));
      function withText(r: ConditionResult) {
        const version = byId.get(r.conditionVersionId);
        if (!version) invalid('缺少验收记录对应的条件版本');
        return { ...r, text: version.text, versionNo: version.versionNo };
      }
      const detailed = records.map(({ record, actorName, verifyState }) => ({
        ...record,
        actorName,
        verifyState,
        isCorrection: record.correctsRecordId !== null,
        conditionResults: record.conditionResults.map(withText),
      }));
      const byRevision = new Map<string, typeof detailed>();
      for (const r of detailed) {
        const group = byRevision.get(r.revisionId);
        if (group) group.push(r);
        else byRevision.set(r.revisionId, [r]);
      }
      const {
        rows: [pending],
      } = await tx.execute<{
        id: string;
        change_request_id: string;
        version: number;
      }>(
        sql`select id,change_request_id,version from (${pendingRecheckQuery(sql`${deliverableId}`)}) pending limit 1`,
      );
      const decisions = await tx
        .select({ ...getTableColumns(rechecks), actorName: users.displayName })
        .from(rechecks)
        .innerJoin(users, eq(users.id, rechecks.decidedBy))
        .where(
          and(
            eq(rechecks.deliverableId, deliverableId),
            ne(rechecks.state, 'pending'),
          ),
        )
        .orderBy(desc(rechecks.decidedAt), desc(rechecks.id));
      const byRevisionDecisions = new Map<string, typeof decisions>();
      for (const decision of decisions) {
        const group = byRevisionDecisions.get(decision.revisionId);
        if (group) group.push(decision);
        else byRevisionDecisions.set(decision.revisionId, [decision]);
      }
      return {
        ...(await deliverableState(tx, deliverableId)),
        recheck: pending
          ? {
              id: pending.id,
              changeRequestId: pending.change_request_id,
              version: pending.version,
            }
          : null,
        acceptanceOwner: owner,
        canSubmit,
        canReference: canSubmit && item.scopeKind === 'project',
        canAccept:
          writable && (readAs === 'admin' || actor.userId === owner.id),
        revisions: history.map((r) => {
          const source = r.sourceRevisionId
            ? sourceById.get(r.sourceRevisionId)
            : null;
          const hidden = r.sourceRevisionId && !source?.revisionId;
          return {
            ...r,
            ...(hidden && {
              location: null,
              gitCommit: null,
              gitTag: null,
              fingerprint: null,
              sizeBytes: null,
            }),
            sourceRevisionId: source?.revisionId ?? null,
            source: source ?? null,
            records: byRevision.get(r.id) ?? [],
            rechecks: byRevisionDecisions.get(r.id) ?? [],
          };
        }),
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
