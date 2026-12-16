import { and, eq, sql } from 'drizzle-orm';
import type { Rule } from '../../core/authz.js';
import { canReadScope } from '../scopes/rules.js';
import {
  projectItemRefs,
  projectReleaseLinks,
  scopes,
} from '../scopes/schema.js';
import { workItems } from './schema.js';

export function canReadItem(id: string): Rule {
  return async (q, actor) => {
    const [item] = await q.select().from(workItems).where(eq(workItems.id, id));
    if (!item) return null;
    const direct = await canReadScope(item.scopeId)(q, actor);
    if (direct) return direct;
    // 引用只授权该节点；不授权其祖先、子树或整个版本。
    const refs = await q
      .select({ projectId: projectItemRefs.projectId })
      .from(projectItemRefs)
      .innerJoin(
        projectReleaseLinks,
        and(
          eq(projectReleaseLinks.projectId, projectItemRefs.projectId),
          eq(projectReleaseLinks.releaseId, item.scopeId),
        ),
      )
      .where(eq(projectItemRefs.workItemId, id));
    for (const ref of refs) {
      const readable = await canReadScope(ref.projectId)(q, actor);
      if (readable) return readable;
    }
    return null;
  };
}

export function canEditItem(id: string): Rule {
  return async (q, actor) => {
    const [item] = await q.select().from(workItems).where(eq(workItems.id, id));
    if (!item) return null;
    if (item.ownerId === actor.userId) return 'owner';
    const ancestors = await q.execute<{ owner_id: string }>(sql`
      with recursive ancestors as (
        select id, parent_id, owner_id from work_items where id = ${item.parentId}
        union
        select w.id, w.parent_id, w.owner_id from work_items w join ancestors a on w.id = a.parent_id
      ) select owner_id from ancestors where owner_id = ${actor.userId} limit 1`);
    if (ancestors.rows.length) return 'ancestor_owner';
    const [scope] = await q
      .select()
      .from(scopes)
      .where(eq(scopes.id, item.scopeId));
    return scope?.rootOwnerId === actor.userId ? 'root_owner' : null;
  };
}

export function canConfirmRecheck(id: string): Rule {
  return async (q, actor) => {
    const [item] = await q.select().from(workItems).where(eq(workItems.id, id));
    return item?.ownerId === actor.userId ? 'owner' : null;
  };
}
