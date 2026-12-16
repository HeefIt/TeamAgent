import { and, gt, ilike, inArray, or } from 'drizzle-orm';
import { z } from 'zod';
import { authorize } from '../../../core/authz.js';
import type { Queryable } from '../../../core/db.js';
import { AppError } from '../../../core/errors.js';
import { associatedScopes } from '../../aiSummary/shared.js';
import { workRecords } from '../../records/schema.js';
import {
  recordScopeId,
  visibleRecordsWhere,
} from '../../records/visibility.js';
import { visibleRisksWhere } from '../../risks/rules.js';
import { riskItems } from '../../risks/schema.js';
import { visibleScopesWhere } from '../../scopes/rules.js';
import { scopes } from '../../scopes/schema.js';
import { readableItems } from '../../summary/service.js';
import { canReadItem } from '../../workitems/rules.js';
import { workItems } from '../../workitems/schema.js';
import { itemScopes } from '../sourceScopes.js';
import { recordRows } from './records.js';
import type { QaCaller, ToolAccess } from './registry.js';

const types = ['scope', 'work_item', 'record', 'risk', 'user'] as const;
type Hit = {
  type: (typeof types)[number];
  id: string;
  title: string;
  date?: string;
  scopeId?: string;
  scopeIds: string[];
};
const args = z.strictObject({
  keyword: z.string().trim().min(1).max(200),
  afterType: z.enum(types).optional(),
  cursor: z.string().min(1).optional(),
});

export const searchTool = {
  name: 'search',
  description:
    'keyword 填名称、标题或日报正文里的关键词，返回匹配的可见项目、版本、工作项、日报、问题和人员的类型及 id 别名。按姓名找到 user 后，把 id 作为 people.memberProfile 的 userId 查档案。翻页保留关键词并加入 nextPage。',
  args,
  async run(
    caller: QaCaller,
    input: z.infer<typeof args>,
    q: Queryable,
    { actor }: ToolAccess,
  ) {
    const pattern = `%${input.keyword}%`;
    // 同时经过页面登录门禁（初始密码、管理员两步验证）；直接搜索也不能绕过。
    const people = await caller.org.listUsers({
      search: input.keyword,
      limit: 50,
      cursor: input.afterType === 'user' ? input.cursor : undefined,
    });
    const hits: Hit[] = [];
    const start = types.indexOf(input.afterType ?? 'scope');
    for (const type of types.slice(start)) {
      const cursor = type === input.afterType ? input.cursor : undefined;
      switch (type) {
        case 'scope': {
          const rows = await q
            .select({ id: scopes.id, title: scopes.name })
            .from(scopes)
            .where(
              and(
                await visibleScopesWhere(q, actor),
                ilike(scopes.name, pattern),
                cursor ? gt(scopes.id, cursor) : undefined,
              ),
            )
            .orderBy(scopes.id)
            .limit(51);
          hits.push(
            ...rows.map((row) => ({ ...row, type, scopeIds: [row.id] })),
          );
          break;
        }
        case 'work_item': {
          const items = await q
            .select({
              id: workItems.id,
              title: workItems.title,
              scopeId: workItems.scopeId,
            })
            .from(workItems)
            .where(
              and(
                ilike(workItems.title, pattern),
                cursor ? gt(workItems.id, cursor) : undefined,
                await readableItems(q, actor),
              ),
            )
            .orderBy(workItems.id)
            .limit(200);
          const allowed = [];
          for (const item of items) {
            try {
              await authorize(q, actor, canReadItem(item.id));
            } catch (error) {
              if (error instanceof AppError && error.code === 'INACCESSIBLE')
                continue;
              throw error;
            }
            allowed.push(item);
            if (hits.length + allowed.length > 50) break;
          }
          const sources = await itemScopes(
            q,
            allowed.map((r) => r.id),
          );
          hits.push(
            ...allowed.map((row) => ({
              ...row,
              type,
              scopeIds: sources.get(row.id) ?? [row.scopeId],
            })),
          );
          break;
        }
        case 'record': {
          const rows = await q
            .select({
              id: workRecords.id,
              date: workRecords.workDate,
              scopeId: recordScopeId,
              riskItemId: workRecords.riskItemId,
            })
            .from(workRecords)
            .where(
              and(
                await visibleRecordsWhere(q, actor),
                cursor ? gt(workRecords.id, cursor) : undefined,
                or(
                  ...[
                    workRecords.doneText,
                    workRecords.progressText,
                    workRecords.outputText,
                    workRecords.problemText,
                    workRecords.helpText,
                    workRecords.nextText,
                  ].map((field) => ilike(field, pattern)),
                ),
              ),
            )
            .orderBy(workRecords.id)
            .limit(51);
          for (const row of await recordRows(q, rows))
            hits.push({
              type,
              id: row.id,
              title: `${row.date} 日报`,
              date: row.date,
              scopeId: row.scopeId ?? undefined,
              scopeIds: row.scopeIds,
            });
          break;
        }
        case 'risk': {
          const rows = await q
            .select({ id: riskItems.id, title: riskItems.title })
            .from(riskItems)
            .where(
              and(
                await visibleRisksWhere(q, actor),
                ilike(riskItems.title, pattern),
                cursor ? gt(riskItems.id, cursor) : undefined,
              ),
            )
            .orderBy(riskItems.id)
            .limit(51);
          const { risks, riskGroupScopes } = await associatedScopes(
            q,
            [],
            rows.map((r) => r.id),
          );
          const owned = Array.from(riskGroupScopes.values()).flatMap((set) => [
            ...set,
          ]);
          const visible = new Set(
            (
              await q
                .select({ id: scopes.id })
                .from(scopes)
                .where(
                  and(
                    inArray(scopes.id, owned),
                    await visibleScopesWhere(q, actor),
                  ),
                )
            ).map((r) => r.id),
          );
          for (const row of rows)
            hits.push({
              ...row,
              type,
              scopeId: [...(riskGroupScopes.get(row.id) ?? [])].find((id) =>
                visible.has(id),
              ),
              scopeIds: [...(risks.get(row.id) ?? [])],
            });
          break;
        }
        case 'user':
          hits.push(
            ...people.items.map((row) => ({
              id: row.id,
              type,
              title: row.displayName,
              scopeIds: [],
            })),
          );
          break;
      }
      if (hits.length > 50 || (type === 'user' && people.nextCursor)) {
        const rows = hits.slice(0, 50);
        const last = rows[rows.length - 1];
        if (!last) throw new Error('缺少翻页位置');
        return {
          rows,
          hasMore: true,
          nextPage: { afterType: last.type, cursor: last.id },
        };
      }
    }
    return { rows: hits, hasMore: false };
  },
};
