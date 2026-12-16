import type { RiskCandidateContent } from '../riskAssist/scan.js';
import { type Alert, clampLevel, type Level, maxLevel } from './schema.js';

export type GateAlert<Id = string> = Pick<
  Alert,
  'origin' | 'baseLevel' | 'level'
> & { id: Id };
export type GateContext<Id = string> = {
  ownItemIds: ReadonlySet<string>;
  recordAuthors: ReadonlyMap<string, { ownerId: string; workDate: string }>;
  activeAlerts: ReadonlyMap<string, GateAlert<Id>>;
  suppressed: ReadonlyMap<
    string,
    GateAlert<Id> & { closedRegistration?: boolean }
  >;
  retiredDuringScan?: ReadonlySet<string>;
};
export type GateRoute<Id = string> =
  | { route: 'explain'; alertId: Id; level: Level }
  | { route: 'update_model'; alertId: Id; level: Level }
  | { route: 'new_model'; level: Level }
  | { route: 'reopen'; alertId: Id; level: Level }
  | { route: 'suppressed' }
  | { route: 'candidate' };

export function corroborated(
  recordIds: string[],
  authors: GateContext['recordAuthors'],
): boolean {
  let first: { ownerId: string; workDate: string } | undefined;
  for (const id of recordIds) {
    const record = authors.get(id);
    if (!record) continue;
    if (
      first &&
      (first.ownerId !== record.ownerId || first.workDate !== record.workDate)
    )
      return true;
    first = record;
  }
  return false;
}

export function routeSuggestion<Id>(
  s: RiskCandidateContent,
  ctx: GateContext<Id>,
): GateRoute<Id> {
  if (
    !s.primaryTargetId ||
    !ctx.ownItemIds.has(s.primaryTargetId) ||
    s.scenario === 'other'
  )
    return { route: 'candidate' };
  const key = `${s.scenario}:${s.primaryTargetId}`;
  if (ctx.retiredDuringScan?.has(key)) return { route: 'candidate' };
  const active = ctx.activeAlerts.get(key);
  let suppressed = ctx.suppressed.get(key);
  if (active && suppressed?.closedRegistration) suppressed = undefined;
  const row = suppressed ?? active;
  const level =
    row?.origin === 'rule'
      ? clampLevel(s.suggestedLevel, row.baseLevel, 'L3')
      : clampLevel(s.suggestedLevel, 'L1', 'L2');
  if (suppressed) {
    if (suppressed.closedRegistration || level <= suppressed.level)
      return { route: 'suppressed' };
    return { route: 'reopen', alertId: suppressed.id, level };
  }
  if (active)
    return {
      route: active.origin === 'rule' ? 'explain' : 'update_model',
      alertId: active.id,
      level: maxLevel(active.level, level),
    };
  if (
    (s.scenario === 'resource_unavailable' || s.scenario === 'root_decision') &&
    corroborated(
      s.facts.flatMap((f) => f.citations),
      ctx.recordAuthors,
    )
  )
    return { route: 'new_model', level };
  return { route: 'candidate' };
}
