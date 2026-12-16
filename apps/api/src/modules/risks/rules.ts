import { and, eq, type SQL, sql } from 'drizzle-orm';
import { type Actor, authorize, type Rule } from '../../core/authz.js';
import type { Queryable } from '../../core/db.js';
import { auditEvents } from '../../core/schema.js';
import { workRecords } from '../records/schema.js';
import { visibleRecordsWhere } from '../records/visibility.js';
import { visibleScopesWhere } from '../scopes/rules.js';
import { canEditItem } from '../workitems/rules.js';
import { resolvedRiskLinks } from './links.js';
import { riskItems } from './schema.js';

export async function visibleRisksWhere(
  q: Queryable,
  actor: Actor,
): Promise<SQL> {
  const actingAs = await authorize(q, actor, async (_q, a) =>
    a.roles.includes('team_manager') ? 'team_manager' : 'member',
  );
  if (actingAs === 'admin' || actingAs === 'team_manager') return sql`true`;
  const scopesWhere = await visibleScopesWhere(q, actor);
  const links = resolvedRiskLinks(q);
  const recordsWhere = await visibleRecordsWhere(q, actor);
  // 与 canReadItem 一致：精确引用仅开放该节点，不开放其子树或版本。
  // 来源记录只扩大问题读者，不扩大项目或记录的可见范围。
  return sql`(
    ${riskItems.handlerId} = ${actor.userId}
    or exists (
      select 1 from ${workRecords} where ${workRecords.riskItemId} = ${riskItems.id}
      and ${recordsWhere}
    )
    or exists (
      select 1 from ${links} where ${links.riskItemId} = ${riskItems.id}
      and (
        exists (select 1 from scopes where scopes.id = ${links.scopeId} and ${scopesWhere})
        or exists (
          select 1 from project_item_refs ref
          join project_release_links rel on rel.project_id = ref.project_id and rel.release_id = ${links.scopeId}
          join scopes on scopes.id = ref.project_id
          where ref.work_item_id = ${links.workItemId} and ${scopesWhere}
        )
      )
    )
    or (
      ${riskItems.source} is null
      and not exists (select 1 from risk_item_links l where l.risk_item_id = ${riskItems.id})
      and public.risk_creation_visible(${riskItems.id}, ${actor.userId})
    )
  )`;
}

export function canReadRisk(id: string): Rule {
  return async (q, actor) => {
    const [row] = await q
      .select({ id: riskItems.id })
      .from(riskItems)
      .where(and(eq(riskItems.id, id), await visibleRisksWhere(q, actor)));
    return row ? 'member' : null;
  };
}

export function canHandleRisk(id: string): Rule {
  return async (q, actor) => {
    const [risk] = await q.select().from(riskItems).where(eq(riskItems.id, id));
    return risk?.handlerId === actor.userId ? 'owner' : null;
  };
}

export function canEditRisk(id: string): Rule {
  return async (q, actor) => {
    if (!(await canReadRisk(id)(q, actor))) return null;
    if (actor.roles.includes('team_manager')) return 'team_manager';
    if (await canHandleRisk(id)(q, actor)) return 'owner';
    const [creation] = await q
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.objectType, 'risk_item'),
          eq(auditEvents.objectId, id),
          eq(auditEvents.action, 'risk.create'),
          eq(auditEvents.actorId, actor.userId),
        ),
      )
      .limit(1);
    if (creation) return 'self';
    const linked = resolvedRiskLinks(q);
    const links = await q
      .select()
      .from(linked)
      .where(eq(linked.riskItemId, id));
    for (const link of links) {
      if (link.workItemId) {
        const role = await canEditItem(link.workItemId)(q, actor);
        if (role) return role;
      }
      const rows = await q.execute(
        sql`select 1 from scopes where id = ${link.scopeId} and root_owner_id = ${actor.userId}`,
      );
      if (rows.rows.length) return 'root_owner';
    }
    return null;
  };
}
