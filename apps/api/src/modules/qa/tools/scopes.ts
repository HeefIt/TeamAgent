import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { collectReferences } from '../../../core/agent/citations.js';
import type { Queryable } from '../../../core/db.js';
import { revisions } from '../../deliverables/schema.js';
import { readableItems } from '../../summary/service.js';
import { workItems } from '../../workitems/schema.js';
import { itemScopes } from '../sourceScopes.js';
import {
  aliasId,
  arrayPage,
  businessScopes,
  cursorArgs,
  cursorPage,
  fieldScopes,
  pageArgs,
  type QaCaller,
  registerQaTool,
  type ToolAccess,
} from './registry.js';

export async function itemReferenceAccess(
  q: Queryable,
  access: ToolAccess,
  related: Set<string>,
  items: { id: string; replacedById: string | null }[] = [],
) {
  const readable = related.size
    ? await q
        .select({ id: workItems.id, replacedById: workItems.replacedById })
        .from(workItems)
        .where(
          and(
            inArray(workItems.id, [...related]),
            await readableItems(q, access.actor),
          ),
        )
    : [];
  // 本页资料、可见父项及后代使用相同的外发归属（含替换工作项）。
  const sources = [...items, ...readable];
  const scopes = await itemScopes(q, [
    ...new Set(
      sources.flatMap((row) =>
        row.replacedById ? [row.id, row.replacedById] : [row.id],
      ),
    ),
  ]);
  const rowScopes = new Map(
    sources.map((row) => [
      row.id,
      [
        ...(scopes.get(row.id) ?? []),
        ...(row.replacedById ? (scopes.get(row.replacedById) ?? []) : []),
      ],
    ]),
  );
  const readableIds = new Set(readable.map((row) => row.id));
  function canSend(id: string) {
    return readableIds.has(id) && access.allows(rowScopes.get(id) ?? []);
  }
  return { rowScopes, canSend };
}

// 历史快照和跨项目视图中的工作项，按当前读权、替换项和精确项目引用核对。
export async function readableItemScopes(
  q: Queryable,
  access: ToolAccess,
  ids: string[],
) {
  const { rowScopes } = await itemReferenceAccess(q, access, new Set(ids));
  return rowScopes;
}

type RevisionRef = string | { deliverableId: string; label: string };
const revisionKey = (ref: RevisionRef) =>
  typeof ref === 'string' ? ref : `${ref.deliverableId}:${ref.label}`;

// 页面可能已隐去来源编号，直接按本条修订查询。原始修订无需附加范围，
// 引用修订只有在其来源交付物可读时才进入映射。
export async function revisionAccess(
  q: Queryable,
  access: ToolAccess,
  refs: (RevisionRef | null)[],
) {
  const source = alias(revisions, 'source_revision');
  const ids = refs.filter((r): r is string => typeof r === 'string');
  const pairs = refs.flatMap((r) =>
    r && typeof r === 'object' ? [sql`(${r.deliverableId}, ${r.label})`] : [],
  );
  const rows =
    ids.length || pairs.length
      ? await q
          .select({
            id: revisions.id,
            label: revisions.label,
            deliverableId: revisions.deliverableId,
            sourceRevisionId: revisions.sourceRevisionId,
            sourceItem: source.deliverableId,
          })
          .from(revisions)
          .leftJoin(source, eq(source.id, revisions.sourceRevisionId))
          .where(
            or(
              inArray(revisions.id, ids),
              pairs.length
                ? inArray(
                    sql`(${revisions.deliverableId}, ${revisions.label})`,
                    pairs,
                  )
                : undefined,
            ),
          )
      : [];
  const scopes = await readableItemScopes(
    q,
    access,
    rows.flatMap((r) => (r.sourceItem ? [r.sourceItem] : [])),
  );
  const byRevision = new Map<string, string[]>();
  for (const r of rows) {
    const ids = r.sourceRevisionId ? scopes.get(r.sourceItem ?? '') : [];
    if (ids) {
      byRevision.set(r.id, ids);
      byRevision.set(revisionKey(r), ids);
    }
  }
  return {
    sourceScopes: (ref: RevisionRef) => byRevision.get(revisionKey(ref)),
    fields<T extends object>(id: string | null, fields: T) {
      if (id === null) return fields;
      const ids = byRevision.get(id);
      return ids && access.allows(ids) ? { ...fields, [fieldScopes]: ids } : {};
    },
  };
}

async function itemRows<
  T extends {
    id: string;
    type: string;
    parentId: string | null;
    replacedById: string | null;
    progress?: number | null;
  },
>(q: Queryable, items: T[], access: ToolAccess) {
  const roots = items
    .filter((item) => 'progress' in item)
    .map((item) => item.id);
  const descendants = roots.length
    ? (
        await q.execute<{ root: string; id: string }>(sql`
    with recursive descendants(root,id) as (
      select parent_id,id from work_items where ${inArray(workItems.parentId, roots)}
      union
      select d.root,w.id from descendants d join work_items w on w.parent_id=d.id
    ) select root,id from descendants`)
      ).rows
    : [];
  const related = new Set([
    ...items.flatMap((item) => (item.parentId ? [item.parentId] : [])),
    ...descendants.map((row) => row.id),
  ]);
  const { rowScopes, canSend } = await itemReferenceAccess(
    q,
    access,
    related,
    items,
  );
  const hiddenProgress = new Set<string>();
  const progressScopes = new Map<string, Set<string>>();
  for (const { root, id } of descendants)
    if (!canSend(id)) hiddenProgress.add(root);
    else {
      const covered = progressScopes.get(root) ?? new Set<string>();
      for (const scopeId of rowScopes.get(id) ?? []) covered.add(scopeId);
      progressScopes.set(root, covered);
    }
  return items.map((item) => {
    const { type: itemType, parentId, progress, ...row } = item;
    const showParent = !parentId || canSend(parentId);
    const showProgress = 'progress' in item && !hiddenProgress.has(item.id);
    return {
      ...row,
      type: 'work_item',
      itemType,
      ...(showParent ? { parentId } : {}),
      ...(showProgress ? { progress } : {}),
      scopeIds: rowScopes.get(row.id) ?? [],
      [fieldScopes]: [
        ...(parentId && showParent ? (rowScopes.get(parentId) ?? []) : []),
        ...(showProgress ? (progressScopes.get(item.id) ?? []) : []),
      ],
    };
  });
}

// before/after 是审计 JSON；子项有读取权不代表快照中的父项或替代项也能交给模型。
const snapshotItemFields = new Set(['parentId', 'replacedById', 'workItemId']);
function visibleItemSnapshot(
  value: unknown,
  canSend: (id: string) => boolean,
): unknown {
  if (Array.isArray(value))
    return value.map((entry) => visibleItemSnapshot(entry, canSend));
  if (!value || typeof value !== 'object') return value;
  const result: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (
      snapshotItemFields.has(key) &&
      typeof field === 'string' &&
      !canSend(field)
    )
      continue;
    result[key] = visibleItemSnapshot(field, canSend);
  }
  return result;
}

async function dependencyRows(
  caller: QaCaller,
  q: Queryable,
  workItemId: string,
  access: ToolAccess,
) {
  const links = await caller.dependency.listFor({ workItemId });
  const entries = [
    ...links.upstreams.map((row) => ({ ...row, direction: 'upstream' })),
    ...links.downstreams.map((row) => ({ ...row, direction: 'downstream' })),
  ];
  const scopes = await itemScopes(q, [
    workItemId,
    ...entries.map((row) => row.item.id),
  ]);
  const revisions = await revisionAccess(
    q,
    access,
    entries.map((row) => row.metRevision?.id ?? null),
  );
  return entries.map(({ metRevision, ...row }) => ({
    ...row,
    ...revisions.fields(metRevision?.id ?? null, { metRevision }),
    type: 'dependency',
    citation: { type: 'work_item', id: workItemId, scopeIds: [] },
    item: {
      ...row.item,
      ...(row.item.canOpen ? { type: 'work_item', scopeIds: [] } : {}),
    },
    scopeIds: [
      ...(scopes.get(workItemId) ?? []),
      ...(scopes.get(row.item.id) ?? []),
    ],
  }));
}

export function registerScopes() {
  registerQaTool({
    name: 'scope',
    description:
      'list 列出可见项目或版本，可按 search（名称）、kind、status 或 productId 筛选。get 用项目或版本别名 id 查详情；items 用同一 id 列出范围内的工作项及其负责人。翻页保留原参数并加入 nextPage。',
    args: z.discriminatedUnion('action', [
      z.strictObject({
        action: z.literal('list'),
        ...pageArgs,
        search: z.string().max(200).optional(),
        kind: z.enum(['project', 'release']).optional(),
        status: z
          .enum([
            'draft',
            'active',
            'delivered',
            'published',
            'closed',
            'cancelled',
          ])
          .optional(),
        productId: aliasId.optional(),
      }),
      z.strictObject({ action: z.literal('get'), id: aliasId }),
      z.strictObject({
        action: z.literal('items'),
        id: aliasId,
        ...cursorArgs,
      }),
    ]),
    async run(caller, args, q, access) {
      if (args.action === 'items') {
        const page = arrayPage(
          await caller.scope.items({ id: args.id }),
          args.cursor,
        );
        return { ...page, rows: await itemRows(q, page.rows, access) };
      }
      if (args.action === 'get') {
        const row = await caller.scope.get({ id: args.id });
        return cursorPage(
          [
            {
              ...row,
              type: 'scope',
              scopeIds: [row.id],
              [businessScopes]: 'customerText' in row ? [row.id] : [],
            },
          ],
          null,
        );
      }
      const { action, ...input } = args;
      const page = await caller.scope.list(input);
      return cursorPage(
        page.items.map((row) => ({
          ...row,
          type: 'scope',
          scopeIds: [row.id],
          [businessScopes]: 'customerText' in row ? [row.id] : [],
        })),
        page.nextCursor,
      );
    },
  });

  registerQaTool({
    name: 'work_item',
    description:
      'get 用工作项别名 id 查详情及依赖；history 用 id 查变更历史；tree 用 scopeId 查项目或版本的工作项树。itemType 是工作项种类。' +
      'mine 查提问人自己的工作项，可按 status 或 needsRecheck 筛选；其他成员的任务查 people.memberProfile 的 tasks。' +
      'listFor 用 workItemId 查上下游依赖，请引用两端可见的工作项。conditions 用 workItemId 或 releaseId 查相应验收条件。',
    args: z.union([
      z.strictObject({ action: z.literal('get'), id: aliasId, ...cursorArgs }),
      z.strictObject({
        action: z.literal('tree'),
        scopeId: aliasId,
        ...cursorArgs,
      }),
      z.strictObject({
        action: z.literal('mine'),
        ...pageArgs,
        needsRecheck: z.boolean().optional(),
        status: z.enum(['todo', 'in_progress', 'done', 'cancelled']).optional(),
      }),
      z.strictObject({
        action: z.literal('history'),
        id: aliasId,
        ...pageArgs,
      }),
      z.strictObject({
        action: z.literal('listFor'),
        workItemId: aliasId,
        ...cursorArgs,
      }),
      z.strictObject({
        action: z.literal('conditions'),
        workItemId: aliasId,
        ...cursorArgs,
      }),
      z.strictObject({
        action: z.literal('conditions'),
        releaseId: aliasId,
        ...cursorArgs,
      }),
    ]),
    async run(caller, args, q, access) {
      switch (args.action) {
        case 'get': {
          const item = await caller.workItem.get({ id: args.id });
          const [row] = await itemRows(q, [item], access);
          if (!row) throw new Error('缺少工作项投影');
          const page = arrayPage(
            await dependencyRows(caller, q, item.id, access),
            args.cursor,
          );
          return { ...page, rows: [{ ...row, dependencies: page.rows }] };
        }
        case 'tree': {
          const page = arrayPage(
            await caller.workItem.tree({ scopeId: args.scopeId }),
            args.cursor,
          );
          return { ...page, rows: await itemRows(q, page.rows, access) };
        }
        case 'mine': {
          const { action, ...input } = args;
          const page = await caller.workItem.mine(input);
          return cursorPage(
            await itemRows(q, page.items, access),
            page.nextCursor,
          );
        }
        case 'history': {
          const { action, ...input } = args;
          const page = await caller.workItem.history(input);
          const scopeFields = new Set(['scopeId', 'projectId', 'releaseId']);
          const snapshots = page.items.flatMap((row) => [
            row.before,
            row.after,
          ]);
          const { canSend, rowScopes } = await itemReferenceAccess(
            q,
            access,
            new Set(collectReferences(snapshots, snapshotItemFields)),
          );
          const scopeIds = (await itemScopes(q, [args.id])).get(args.id) ?? [];
          return cursorPage(
            page.items.map((row) => {
              const before = visibleItemSnapshot(row.before, canSend);
              const after = visibleItemSnapshot(row.after, canSend);
              const sent = collectReferences(
                [before, after],
                snapshotItemFields,
              );
              return {
                ...row,
                before,
                after,
                type: 'work_item_history',
                citation: { type: 'work_item', id: args.id, scopeIds: [] },
                scopeIds: [
                  ...collectReferences(row, scopeFields),
                  ...scopeIds,
                  ...[...sent].flatMap((id) => rowScopes.get(id) ?? []),
                ],
              };
            }),
            page.nextCursor,
          );
        }
        case 'listFor':
          return arrayPage(
            await dependencyRows(caller, q, args.workItemId, access),
            args.cursor,
          );
        case 'conditions': {
          const { action, cursor, ...target } = args;
          const { items, canEdit, inBaseline } =
            await caller.condition.list(target);
          const scopeIds =
            'releaseId' in target
              ? [target.releaseId]
              : ((await itemScopes(q, [target.workItemId])).get(
                  target.workItemId,
                ) ?? []);
          return arrayPage(
            items.map((row) => ({
              ...row,
              type: 'condition',
              citation:
                'releaseId' in target
                  ? { type: 'scope', id: target.releaseId, scopeIds: [] }
                  : { type: 'work_item', id: target.workItemId, scopeIds: [] },
              canEdit,
              inBaseline,
              scopeIds,
            })),
            cursor,
          );
        }
      }
    },
  });
}
