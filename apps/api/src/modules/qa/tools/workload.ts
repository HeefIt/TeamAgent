import { z } from 'zod';
import { commitmentsUntil } from '../../workload/service.js';
import { itemScopes } from '../sourceScopes.js';
import {
  aliasId,
  arrayPage,
  cursorArgs,
  occupiedWorkItemId,
  registerQaTool,
} from './registry.js';

export function registerWorkload() {
  registerQaTool({
    name: 'workload',
    description:
      '分配工作或查工作负荷时，用 userIds 传 1–100 个人员别名，until 必填，格式 YYYY-MM-DD。返回截至该日各人负责或协作的未完成工作。团队管理者、商务可查任何人，组长只能查自己带的组员。可读条目引用 citation.id；占用条目只含起止日期，不可引用。',
    args: z.strictObject({
      userIds: z.array(aliasId).min(1).max(100),
      until: z.iso.date(),
      ...cursorArgs,
    }),
    async run(caller, { userIds, until, cursor }, q, access) {
      const members = await caller.workload.forUsers({ userIds, until });
      const page = arrayPage(members, cursor);
      // 「占用」没有工作项 ID，先在同一快照内核对整个人的条目。
      const originals = await commitmentsUntil(
        q,
        page.rows.map((r) => r.userId),
        until,
      );
      const ids = [...originals.values()].flat().map((c) => c.workItemId);
      const scopes = await itemScopes(q, [...new Set(ids)]);
      let excludedOccupiedCount = 0;
      const rows = page.rows.map(({ userId, name, commitments }) => {
        const items = originals.get(userId) ?? [];
        const aligned =
          items.length === commitments.length &&
          commitments.every((view, index) => {
            const item = items[index];
            return (
              item &&
              view.start === item.start &&
              view.due === item.due &&
              (!('workItemId' in view) || view.workItemId === item.workItemId)
            );
          });
        if (!aligned) {
          // 顺序不明时只按原始工作项核对关闭的范围，不把任何占用日期关联到它们。
          for (const item of items)
            access.allows(scopes.get(item.workItemId) ?? []);
        }
        return {
          userId,
          name,
          scopeIds: [],
          commitments: commitments.flatMap((view, index) => {
            if ('occupied' in view && !aligned) {
              excludedOccupiedCount++;
              return [];
            }
            const workItemId =
              'workItemId' in view ? view.workItemId : items[index]?.workItemId;
            const scopeIds = workItemId && scopes.get(workItemId);
            if (!scopeIds) return [];
            return [
              {
                ...view,
                scopeIds,
                ...('occupied' in view
                  ? { [occupiedWorkItemId]: workItemId }
                  : {
                      citation: {
                        type: 'work_item',
                        id: view.workItemId,
                        scopeIds: [],
                      },
                    }),
              },
            ];
          }),
        };
      });
      return {
        ...page,
        rows,
        workloadUserIds: members.map((member) => member.userId),
        excludedOccupiedCount,
      };
    },
  });
}
