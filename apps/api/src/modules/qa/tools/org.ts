import { z } from 'zod';
import type { Actor } from '../../../core/authz.js';
import { taskCardId } from '../../center/service.js';
import { itemScopes } from '../sourceScopes.js';
import { planRows, recordRows } from './records.js';
import {
  aliasId,
  cursorPage,
  memberTaskScopeRef,
  pageArgs,
  type QaCaller,
  registerQaTool,
} from './registry.js';

async function visibleGroupNames(
  caller: QaCaller,
  actor: Actor,
  rows: { groupId: string | null }[],
) {
  const names = new Map<string, string>();
  const groupIds = new Set(
    rows.flatMap((row) => (row.groupId ? [row.groupId] : [])),
  );
  if (actor.roles.includes('admin') || actor.roles.includes('team_manager')) {
    for (const id of groupIds) {
      const { items } = await caller.org.listGroups({ id });
      for (const group of items) names.set(group.id, group.name);
    }
  } else if (groupIds.size) {
    const { member } = await caller.org.memberProfile({ userId: actor.userId });
    if (member.groupId && member.groupName)
      names.set(member.groupId, member.groupName);
  }
  return names;
}

export function registerPeople() {
  const directory = {
    ...pageArgs,
    search: z.string().max(200).optional(),
    id: aliasId.optional(),
  };
  registerQaTool({
    name: 'people',
    description:
      '找人先用 search(keyword=姓名)，或用 listUsers 的 search 按姓名、groupId 按小组筛选，返回人员 id 别名及可见的小组信息。' +
      'memberProfile 必填 userId，用找到的人员别名；查本人可直接用提问人别名。section 默认 member（基本资料和小组）；availability 只返回今天及以后的请假，查手上任务用 tasks，查参与项目用 projects，查日报用 records。weekPlan 只返回本周计划，查指定周用 records.listWeek，weekStart 填该周周日。' +
      '请假引用返回的 citation.id（成员档案）。查已确认的能力用 knowledge.forUser。',
    args: z.discriminatedUnion('action', [
      z.strictObject({
        action: z.literal('listUsers'),
        ...directory,
        groupId: aliasId.optional(),
        status: z.enum(['active', 'departed']).optional(),
      }),
      z.strictObject({
        action: z.literal('memberProfile'),
        userId: aliasId,
        section: z
          .enum([
            'member',
            'projects',
            'tasks',
            'availability',
            'records',
            'weekPlan',
          ])
          .optional(),
        cursor: aliasId.optional(),
      }),
    ]),
    async run(caller, args, q, { actor }) {
      if (args.action === 'listUsers') {
        const { action, ...input } = args;
        const page = await caller.org.listUsers(input);
        const names = await visibleGroupNames(caller, actor, page.items);
        return cursorPage(
          page.items.map(({ id, displayName, groupId, status, roles }) => ({
            id,
            displayName,
            groupId,
            groupName: groupId ? names.get(groupId) : undefined,
            status,
            roles,
            type: 'user',
            scopeIds: [],
          })),
          page.nextCursor,
        );
      }
      const section = args.section ?? 'member';
      const profile = await caller.org.memberProfile({
        userId: args.userId,
        cursors:
          args.cursor && section !== 'member'
            ? { [section === 'projects' ? 'scopes' : section]: args.cursor }
            : undefined,
      });
      const profileSource = {
        id: profile.member.id,
        type: 'member_profile',
        scopeIds: [],
      };
      switch (section) {
        case 'member': {
          const { groupName, groupId, ...member } = profile.member;
          const name =
            member.id === actor.userId
              ? groupName
              : (await visibleGroupNames(caller, actor, [{ groupId }])).get(
                  groupId ?? '',
                );
          return cursorPage(
            [{ ...member, groupId, groupName: name, ...profileSource }],
            null,
          );
        }
        case 'projects':
          return cursorPage(
            profile.projects.items.map((row) => ({
              ...row,
              type: 'scope',
              citation: profileSource,
              scopeIds: [row.id],
            })),
            profile.projects.nextCursor,
          );
        case 'availability':
          return cursorPage(
            profile.availability.items.map((row) => ({
              ...row,
              type: 'availability',
              citation: profileSource,
              scopeIds: [],
            })),
            profile.availability.nextCursor,
          );
        case 'records':
          return cursorPage(
            (await recordRows(q, profile.records.items)).map((row) => ({
              ...row,
              citation: profileSource,
            })),
            profile.records.nextCursor,
          );
        case 'weekPlan':
          return cursorPage(
            (await planRows(q, profile.weekPlan.items)).map((row) => ({
              ...row,
              citation: profileSource,
            })),
            profile.weekPlan.nextCursor,
          );
        case 'tasks': {
          // 内部任务 ID 只用于核对外发归属，卡片的读取权限来自成员档案。
          const cards = profile.tasks.items;
          const scopes = await itemScopes(
            q,
            cards.map((card) => card[taskCardId]),
          );
          const tasks = cards.map((card) => ({
            ...card,
            [memberTaskScopeRef]: {
              memberId: args.userId,
              taskId: card[taskCardId],
            },
            scopeIds: scopes.get(card[taskCardId]) ?? [],
          }));
          return cursorPage(
            [{ ...profileSource, tasks }],
            profile.tasks.nextCursor,
          );
        }
      }
    },
  });
}
