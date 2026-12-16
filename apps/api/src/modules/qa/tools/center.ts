import { and, eq, gt, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Queryable } from '../../../core/db.js';
import { associatedScopes } from '../../aiSummary/shared.js';
import { changeTodoKinds } from '../../center/changeTodos.js';
import { deliveryTodoKinds } from '../../center/deliveryTodos.js';
import type { Todo } from '../../center/service.js';
import { dependencies } from '../../dependencies/schema.js';
import { workItems } from '../../workitems/schema.js';
import { changeScopes } from '../sourceScopes.js';
import { changePage } from './baselines.js';
import { planRows, recordRows } from './records.js';
import {
  aliasId,
  cursorArgs,
  cursorPage,
  type QaCaller,
  registerQaTool,
  reviewSourceId,
  type ToolAccess,
} from './registry.js';
import { itemReferenceAccess, readableItemScopes } from './scopes.js';

const kinds = [
  'risk',
  'needs_recheck',
  ...deliveryTodoKinds,
  ...changeTodoKinds,
] as const;
function pageKey(kind: Todo['kind']) {
  return kind === 'risk'
    ? 'risks'
    : kind === 'needs_recheck'
      ? 'rechecks'
      : kind;
}

// 组长可以看成员的日报和周计划，但可能打不开其中关联的工作项。
async function linkedRows<
  T extends {
    workItemId: string | null;
    scopeId?: string | null;
    riskItemId?: string | null;
    scopeIds: string[];
  },
>(q: Queryable, access: ToolAccess, rows: T[]) {
  const items = await readableItemScopes(
    q,
    access,
    rows.flatMap((r) => (r.workItemId ? [r.workItemId] : [])),
  );
  return rows.flatMap(
    ({ scopeId: _scope, riskItemId: _risk, workItemId, scopeIds, ...row }) => {
      if (!scopeIds.length) return [];
      const origin = workItemId && items.get(workItemId);
      return [
        {
          ...row,
          ...(origin && { workItemId }),
          scopeIds: origin ? [...scopeIds, ...origin] : scopeIds,
        },
      ];
    },
  );
}
async function myTodos(
  caller: QaCaller,
  q: Queryable,
  access: ToolAccess,
  cursor?: string,
  start?: string,
) {
  const startAt = start ? (kinds as readonly string[]).indexOf(start) : 0;
  const first = kinds[Math.max(0, startAt)];
  const view = await caller.center.my({
    cursors: cursor && first ? { [pageKey(first)]: cursor } : undefined,
  });
  // 页面按待办种类分别翻页。先走完当前种类，令牌保存最后发出的种类及其真实游标。
  const todos: Todo[] = [];
  let more = false;
  for (const kind of kinds.slice(Math.max(0, startAt))) {
    const entries = view.todos.filter((t) => t.kind === kind);
    const remaining = 50 - todos.length;
    todos.push(...entries.slice(0, remaining));
    if (entries.length > remaining || view.todoCursors[pageKey(kind)]) {
      more = true;
      break;
    }
  }
  const ids = (type: string) =>
    todos.filter((t) => t.objectType === type).map((t) => t.objectId);
  const depIds = todos.flatMap((t) =>
    (t.kind === 'dependency_review' || t.kind === 'condition_confirmation') &&
    t.id
      ? [t.id]
      : [],
  );
  const links = await q
    .select({ id: dependencies.id, upstreamId: dependencies.upstreamId })
    .from(dependencies)
    .where(inArray(dependencies.id, depIds));
  const upstream = new Map(links.map((l) => [l.id, l.upstreamId]));
  const items = await readableItemScopes(q, access, [
    ...ids('work_item'),
    ...upstream.values(),
  ]);
  const { risks } = await associatedScopes(q, [], ids('risk_item'));
  const changes = await changeScopes(q, ids('change_request'));
  const rows = [];
  for (const todo of todos) {
    const id = todo.objectId;
    const type = todo.objectType === 'risk_item' ? 'risk' : todo.objectType;
    const origin =
      type === 'risk'
        ? risks.get(id)
        : type === 'work_item'
          ? items.get(id)
          : changes.get(id);
    if (!origin) continue;
    const scopeIds = [...origin];
    if (!scopeIds.length) continue;
    if (
      todo.kind === 'dependency_review' ||
      todo.kind === 'condition_confirmation'
    ) {
      const other = todo.id && upstream.get(todo.id);
      const related = other && items.get(other);
      if (!related) continue;
      scopeIds.push(...related);
    }
    rows.push({
      kind: todo.kind,
      id,
      type,
      title: todo.title,
      dueDate: todo.dueDate,
      scopeIds,
    });
  }
  const last = todos.at(-1);
  return {
    rows,
    hasMore: more,
    nextPage:
      more && last
        ? { cursor: last.id ?? last.objectId, afterType: last.kind }
        : undefined,
  };
}
export function registerCenter() {
  registerQaTool({
    name: 'todos',
    description:
      'my 查提问人本人，section 默认 todos（待办），查手上的工作项选 tasks，周计划选 weekPlan。' +
      'groupLead 需要 groupId 小组别名，section 选 tasks、records 或 weekPlan 查组内任务、日报或周计划。' +
      'scopeOwner 查根负责人视图，teamManager 查团队管理者视图，两者用 section 选择 pending（待处理事项）、scopes、milestones 或 changes。查指定成员的任务用 people.memberProfile 的 tasks。',
    args: z.discriminatedUnion('action', [
      z.strictObject({
        action: z.literal('my'),
        section: z.enum(['todos', 'tasks', 'weekPlan']).optional(),
        ...cursorArgs,
      }),
      z.strictObject({
        action: z.literal('groupLead'),
        groupId: aliasId,
        section: z.enum(['tasks', 'records', 'weekPlan']).optional(),
        ...cursorArgs,
      }),
      z.strictObject({
        action: z.enum(['scopeOwner', 'teamManager']),
        section: z
          .enum(['pending', 'scopes', 'milestones', 'changes'])
          .optional(),
        ...cursorArgs,
      }),
    ]),
    async run(caller, args, q, access) {
      if (args.action === 'my' && (!args.section || args.section === 'todos'))
        return myTodos(
          caller,
          q,
          access,
          args.cursor,
          'afterType' in args && typeof args.afterType === 'string'
            ? args.afterType
            : undefined,
        );
      const section =
        args.section ?? (args.action === 'groupLead' ? 'tasks' : 'pending');
      const cursors = args.cursor ? { [section]: args.cursor } : undefined;
      if (args.action === 'groupLead') {
        const view = await caller.center.groupLead({
          groupId: args.groupId,
          cursors,
        });
        if (section === 'records')
          return cursorPage(
            await linkedRows(
              q,
              access,
              await recordRows(q, view.records.items),
            ),
            view.records.nextCursor,
          );
        if (section === 'weekPlan')
          return cursorPage(
            await linkedRows(q, access, await planRows(q, view.weekPlan.items)),
            view.weekPlan.nextCursor,
          );
        // 组长任务卡不含 ID。按过程使用的参与关系和 ID 顺序核对，保留页面本身提供的字段。
        const matches = await q
          .select({
            id: workItems.id,
            title: workItems.title,
            ownerId: workItems.ownerId,
            status: workItems.status,
            replacedById: workItems.replacedById,
          })
          .from(workItems)
          .where(
            and(
              eq(workItems.type, 'task'),
              args.cursor ? gt(workItems.id, args.cursor) : undefined,
              sql`(exists(select 1 from users u where u.id=${workItems.ownerId} and u.group_id=${args.groupId}) or exists(select 1 from work_item_collaborators c join users u on u.id=c.user_id where c.work_item_id=${workItems.id} and u.group_id=${args.groupId}))`,
            ),
          )
          .orderBy(workItems.id)
          .limit(50);
        const { rowScopes, canSend } = await itemReferenceAccess(
          q,
          access,
          new Set(matches.map((i) => i.id)),
          matches,
        );
        return cursorPage(
          view.tasks.items.flatMap((r, i) => {
            const m = matches[i];
            const scopeIds = m && rowScopes.get(m.id);
            return scopeIds &&
              m &&
              m.title === r.title &&
              m.ownerId === r.owner.id &&
              m.status === r.status
              ? [
                  {
                    ...r,
                    ...(canSend(m.id)
                      ? { type: 'work_item', id: m.id }
                      : { [reviewSourceId]: m.id }),
                    scopeIds,
                  },
                ]
              : [];
          }),
          view.tasks.nextCursor,
        );
      }
      if (args.action === 'my') {
        const view = await caller.center.my({ cursors });
        if (section === 'weekPlan')
          return cursorPage(
            await linkedRows(q, access, await planRows(q, view.weekPlan.items)),
            view.weekPlan.nextCursor,
          );
        const scopes = await readableItemScopes(
          q,
          access,
          view.tasks.items.map((r) => r.id),
        );
        return cursorPage(
          view.tasks.items.flatMap((r) => {
            const scopeIds = scopes.get(r.id);
            return scopeIds
              ? [
                  {
                    id: r.id,
                    type: 'work_item',
                    itemType: r.type,
                    title: r.title,
                    status: r.status,
                    plannedDue: r.plannedDue,
                    scopeIds,
                  },
                ]
              : [];
          }),
          view.tasks.nextCursor,
        );
      }
      const view = await caller.center[args.action]({ cursors });
      if (section === 'changes') {
        const scopes = await changeScopes(
          q,
          view.changes.items.map((r) => r.id),
        );
        return changePage(
          view.changes,
          view.changes.items.flatMap((r) => {
            const scopeIds = scopes.get(r.id);
            return scopeIds ? [{ ...r, type: 'change_request', scopeIds }] : [];
          }),
        );
      }
      if (section === 'scopes')
        return cursorPage(
          view.scopes.items.map((r) => ({
            ...r,
            type: 'scope',
            scopeIds: [r.id],
          })),
          view.scopes.nextCursor,
        );
      if (section === 'milestones') {
        const scopes = await readableItemScopes(
          q,
          access,
          view.milestones.items.flatMap((m) => [
            m.id,
            ...m.deliverables.map((d) => d.id),
          ]),
        );
        return cursorPage(
          view.milestones.items.flatMap(
            ({
              progress: _progress,
              viewScopeId,
              scopeId: _scope,
              deliverables,
              ...m
            }) => {
              const ids = scopes.get(m.id);
              return ids
                ? [
                    {
                      ...m,
                      type: 'milestone',
                      scopeIds: [viewScopeId, ...ids],
                      deliverables: deliverables.flatMap((d) => {
                        const scopeIds = scopes.get(d.id);
                        return scopeIds
                          ? [{ ...d, type: 'deliverable', scopeIds }]
                          : [];
                      }),
                    },
                  ]
                : [];
            },
          ),
          view.milestones.nextCursor,
        );
      }
      const { risks } = await associatedScopes(
        q,
        [],
        view.pending.items.map((r) => r.id),
      );
      return cursorPage(
        view.pending.items.flatMap((r) => {
          const ids = risks.get(r.id);
          return ids?.size ? [{ ...r, type: 'risk', scopeIds: [...ids] }] : [];
        }),
        view.pending.nextCursor,
      );
    },
  });
}
