import { and, eq, inArray } from 'drizzle-orm';
import type { Actor } from '../../core/authz.js';
import { nextWorkday, previousWorkday } from '../../core/calendar.js';
import type { Queryable } from '../../core/db.js';
import { normalizedUuid } from '../../core/uuid.js';
import { type ItemRef, refFields } from '../dependencies/service.js';
import { users } from '../org/schema.js';
import { workRecords } from '../records/schema.js';
import { visibleRecordsWhere } from '../records/visibility.js';
import { visibleRisksWhere } from '../risks/rules.js';
import { riskItems } from '../risks/schema.js';
import { scopes } from '../scopes/schema.js';
import { readableItems } from '../summary/service.js';
import { workItems } from '../workitems/schema.js';

export const SCAN_RECORD_WORKDAYS = 3;
export const DUE_WORKDAYS = 5;
export const REJECTED_DAYS = 14;
export const ANALYSIS_RECORD_WORKDAYS = 10;
export const OPAQUE_COUNTERPART = '某个关闭外发的项目里的工作';
export type Counterpart =
  | Omit<ItemRef, 'canOpen'>
  | { id: string; title: typeof OPAQUE_COUNTERPART };

export async function counterparts(q: Queryable, itemIds: string[]) {
  const refs = new Map<string, Counterpart>();
  const excludedScopeIds = new Set<string>();
  if (itemIds.length) {
    const rows = await q
      .select({
        ...refFields,
        scopeId: scopes.id,
        allowed: scopes.externalAiAllowed,
      })
      .from(workItems)
      .innerJoin(users, eq(users.id, workItems.ownerId))
      .innerJoin(scopes, eq(scopes.id, workItems.scopeId))
      .where(inArray(workItems.id, itemIds));
    for (const { id, title, ownerName, status, scopeId, allowed } of rows) {
      if (!allowed) excludedScopeIds.add(scopeId);
      refs.set(
        id,
        allowed
          ? { id, title, ownerName, status }
          : { id, title: OPAQUE_COUNTERPART },
      );
    }
  }
  return { refs, excludedScopeIds };
}

export async function canReadSources(
  q: Queryable,
  actor: Actor,
  ids: string[],
): Promise<boolean> {
  const wanted = new Set<string>();
  for (const id of ids) {
    const result = normalizedUuid.safeParse(id);
    if (!result.success) return false;
    wanted.add(result.data);
  }
  if (!wanted.size) return true;
  const keys = [...wanted];
  const records = await q
    .select({ id: workRecords.id })
    .from(workRecords)
    .where(
      and(inArray(workRecords.id, keys), await visibleRecordsWhere(q, actor)),
    );
  const risks = await q
    .select({ id: riskItems.id })
    .from(riskItems)
    .where(and(inArray(riskItems.id, keys), await visibleRisksWhere(q, actor)));
  const items = await q
    .select({ id: workItems.id })
    .from(workItems)
    .where(and(inArray(workItems.id, keys), await readableItems(q, actor)));
  return (
    new Set([...records, ...risks, ...items].map((row) => row.id)).size ===
    wanted.size
  );
}

export async function workdaysBefore(
  q: Queryable,
  date: string,
  n: number,
): Promise<string> {
  for (let i = 0; i < n; i++) date = await previousWorkday(q, date);
  return date;
}

export async function workdaysAfter(
  q: Queryable,
  date: string,
  n: number,
): Promise<string> {
  for (let i = 0; i < n; i++) date = await nextWorkday(q, date);
  return date;
}
