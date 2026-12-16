import { canManageScope, canReadScope } from '../scopes/rules.js';
import { canEditItem, canReadItem } from '../workitems/rules.js';

export type ConditionTarget = { workItemId: string } | { releaseId: string };

export function canReadConditions(target: ConditionTarget) {
  return 'workItemId' in target
    ? canReadItem(target.workItemId)
    : canReadScope(target.releaseId);
}

export function canEditConditions(target: ConditionTarget) {
  return 'workItemId' in target
    ? canEditItem(target.workItemId)
    : canManageScope(target.releaseId);
}
