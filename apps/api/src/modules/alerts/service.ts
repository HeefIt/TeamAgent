import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  ne,
  or,
  sql,
} from 'drizzle-orm';
import { aiEnabled } from '../../core/agent/flags.js';
import { agentJobs, agentRuns } from '../../core/agent/schema.js';
import {
  type ActingAs,
  type Actor,
  authorize,
  type Rule,
} from '../../core/authz.js';
import { todayInShanghai } from '../../core/calendar.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { getSetting } from '../../core/settings.js';
import { dependencies } from '../dependencies/schema.js';
import { users } from '../org/schema.js';
import {
  affectedItems,
  type RiskCandidateView,
  riskSourceLinks,
} from '../riskAssist/candidates.js';
import type { RiskCandidateContent } from '../riskAssist/scan.js';
import { canReadRisk } from '../risks/rules.js';
import { riskItems } from '../risks/schema.js';
import {
  activeRecipientActors,
  ancestry,
  createRiskItem,
  readable,
  registerLevelNotificationFilter,
} from '../risks/service.js';
import { lockScopes } from '../scopes/locks.js';
import { visibleScopesWhere } from '../scopes/rules.js';
import {
  projectItemRefs,
  projectReleaseLinks,
  scopes,
} from '../scopes/schema.js';
import { readableRecordLinks } from '../suggestions/service.js';
import { readableItems } from '../summary/service.js';
import { workItems } from '../workitems/schema.js';
import {
  findAlert as find,
  type AlertRow as Row,
  alertRowsFor as rowsFor,
} from './access.js';
import { scenarioLabel } from './dispatch.js';
import {
  alertRecipients,
  canSeeAlertAi,
  canSeeAlertRules,
} from './recipients.js';
import type { DependencyFacts } from './rules.js';
import {
  type Alert,
  type AlertOrigin,
  type AlertScenario,
  type AlertStage,
  type AlertState,
  alertReceipts,
  alerts,
  type Level,
  suppressingClosedRegistration,
  suppressingFalseAlarm,
} from './schema.js';

type Affected = RiskCandidateView['affected'];
type Citation = {
  id: string;
  type: 'record' | 'risk' | 'item';
  canOpen: boolean;
};
export type AlertAiView = {
  title: string;
  kind: string;
  facts: { text: string; citations: Citation[] }[];
  impact: string;
  affected: Affected;
  suggestedLevel: Level;
  levelReason: string;
  suggestedResponse: string;
  unknowns: string;
  respondBy: string;
};
export type AlertView = {
  id: string;
  version: number;
  scopeId: string | null;
  scopeName: string | null;
  scenario: AlertScenario | null;
  stage: AlertStage | null;
  origin: AlertOrigin | null;
  level: Level;
  state: AlertState;
  createdAt: string;
  object: {
    id: string;
    title: string;
    type: string;
    ownerName: string;
    plannedDue: string | null;
    status: string;
  } | null;
  ruleFacts: Record<string, unknown> | null;
  ai:
    | { status: 'ready'; content: AlertAiView }
    | { status: 'hidden' }
    | { status: 'pending' }
    | {
        status: 'none';
        reason:
          | 'risk_assist_off'
          | 'scope_external_disabled'
          | 'quota_exhausted'
          | 'failed'
          | null;
      };
  acknowledgements: { name: string; at: string }[];
  mine: { notifiedAt: string; acknowledgedAt: string | null } | null;
  escalated: { at: string; to: 'L2' | 'L3' } | null;
  falseAlarm: { byName: string; reason: string; at: string } | null;
  risk: { id: string; status: string } | null;
  rootOwnerNotice?: 'notified' | 'pending' | 'blocked' | null;
  wouldNotify: string[] | null;
  affectedForMe: Affected;
  can: {
    acknowledge: boolean;
    falseAlarm: boolean;
    revoke: boolean;
    register: boolean;
  };
};
type Registration = {
  kind: 'risk' | 'issue' | 'blocker';
  title: string;
  impact: string;
  level: Level;
  handlerId: string;
  response: string;
  links: { workItemId: string; scopeId: string }[];
};
type Id = { id: string };
type Versioned = Id & { expectedVersion: number };
const cannotHandle = '只有能看到这条告警的收件人或根负责人可以处理';
export const REGISTRATION_TITLE_LIMIT = 200;

async function permissions(q: Queryable, actor: Actor, row: Row) {
  const { alert, scope, mine } = row;
  const rules = await canSeeAlertRules(q, actor, alert);
  const ai = await canSeeAlertAi(q, actor, alert);
  const root = scope.root === actor.userId;
  const rootCanHandle = root && rules && (alert.origin === 'rule' || ai);
  const revokeRule: Rule = async () => (rootCanHandle ? 'root_owner' : null);
  const handleRule: Rule = async () => {
    if (rootCanHandle) return 'root_owner';
    return alert.origin === 'rule' && mine && rules ? 'self' : null;
  };
  return { rules, ai, root, handleRule, revokeRule };
}
type Permissions = Awaited<ReturnType<typeof permissions>>;

async function scanStatus(q: Queryable, row: Row): Promise<AlertView['ai']> {
  const params = JSON.stringify({
    scopeId: row.alert.scopeId,
    date: todayInShanghai(),
  });
  const [job] = await q
    .select({ id: agentJobs.id })
    .from(agentJobs)
    .where(
      and(
        eq(agentJobs.kind, 'ai_risk_scan'),
        inArray(agentJobs.status, ['queued', 'running']),
        sql`${agentJobs.params} @> ${params}::jsonb`,
      ),
    )
    .limit(1);
  if (job) return { status: 'pending' };
  if (!(await aiEnabled(q, 'risk_assist')))
    return { status: 'none', reason: 'risk_assist_off' };
  if (!row.scope.external)
    return { status: 'none', reason: 'scope_external_disabled' };
  const [run] = await q
    .select({ status: agentRuns.status, reason: agentRuns.reason })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.taskName, 'ai_risk_scan'),
        sql`${agentRuns.params} @> ${params}::jsonb`,
      ),
    )
    .orderBy(desc(agentRuns.startedAt), desc(agentRuns.id))
    .limit(1);
  const reason =
    run?.status === 'failed'
      ? 'failed'
      : run?.status === 'skipped' && run.reason === 'quota_exhausted'
        ? 'quota_exhausted'
        : null;
  return { status: 'none', reason };
}

async function aiView(
  q: Queryable,
  actor: Actor,
  row: Row,
  access: Permissions,
): Promise<AlertView['ai']> {
  const { alert } = row;
  if (alert.content === null) return scanStatus(q, row);
  if (!access.ai) return { status: 'hidden' };
  const content = alert.content as RiskCandidateContent;
  const { links, items } = await riskSourceLinks(q, actor, alert.evidenceIds);
  const records = await readableRecordLinks(q, actor, alert.evidenceIds);
  const itemIds = new Set(items.map((i) => i.id));
  const citation = (id: string): Citation => ({
    id,
    type: itemIds.has(id) ? 'item' : links.has(id) ? 'risk' : 'record',
    canOpen: links.has(id) || records.has(id),
  });
  return {
    status: 'ready',
    content: {
      title: content.title,
      kind: content.kind,
      facts: content.facts.map((f) => ({
        text: f.text,
        citations: f.citations.map(citation),
      })),
      impact: content.impact,
      affected: await affectedItems(
        q,
        actor,
        alert.scopeId,
        content.affectedIds,
      ),
      suggestedLevel: content.suggestedLevel,
      levelReason: content.levelReason,
      suggestedResponse: content.suggestedResponse,
      unknowns: content.unknowns,
      respondBy: content.respondBy,
    },
  };
}

async function ruleFactsFor(q: Queryable, actor: Actor, alert: Alert) {
  const facts = alert.ruleFacts;
  if (alert.scenario !== 'dependency_stalled' || !Array.isArray(facts.upstream))
    return facts;
  const upstream = facts.upstream as DependencyFacts['upstream'];
  const refs = await affectedItems(
    q,
    actor,
    alert.scopeId,
    upstream.map((edge) => edge.itemId),
  );
  const byId = new Map(refs.map((item) => [item.id, item]));
  return {
    ...facts,
    upstream: upstream.flatMap<Record<string, unknown>>((edge) => {
      const ref = byId.get(edge.itemId);
      if (!ref) return [];
      // 快照中的对端可能已移到别的范围，不能直接返回边、逾期天数等字段。
      if (ref.crossProject || !ref.canOpen)
        return [
          { title: ref.title, ownerName: ref.ownerName, status: ref.status },
        ];
      return [{ ...edge, ...ref }];
    }),
  };
}

async function affectedForReader(q: Queryable, actor: Actor, alert: Alert) {
  const ancestors = (await ancestry(q, alert.objectId)).map((a) => a.id);
  const downstream = q
    .select({ id: dependencies.downstreamId })
    .from(dependencies)
    .where(
      and(
        inArray(dependencies.upstreamId, ancestors),
        eq(dependencies.state, 'unmet'),
      ),
    );
  // 引用表只记录项目与版本节点，项目侧取该项目中读者能打开的工作项。
  const projects = q
    .select({ id: projectItemRefs.projectId })
    .from(projectItemRefs)
    .innerJoin(workItems, eq(workItems.id, projectItemRefs.workItemId))
    .innerJoin(
      projectReleaseLinks,
      and(
        eq(projectReleaseLinks.projectId, projectItemRefs.projectId),
        eq(projectReleaseLinks.releaseId, workItems.scopeId),
      ),
    )
    .where(inArray(projectItemRefs.workItemId, ancestors));
  const ids = await q
    .select({ id: workItems.id })
    .from(workItems)
    .where(
      and(
        or(
          inArray(workItems.id, downstream),
          inArray(workItems.scopeId, projects),
        ),
        await readableItems(q, actor),
      ),
    )
    .orderBy(asc(workItems.id));
  return (
    await affectedItems(
      q,
      actor,
      alert.scopeId,
      ids.map((i) => i.id),
    )
  ).filter((i) => i.canOpen);
}

const objectFields = {
  id: workItems.id,
  title: workItems.title,
  type: workItems.type,
  ownerName: users.displayName,
  plannedDue: workItems.plannedDue,
  status: workItems.status,
};
async function view(q: Queryable, actor: Actor, row: Row): Promise<AlertView> {
  const { alert, scope, mine } = row;
  const access = await permissions(q, actor, row);
  const open = alert.state === 'open';
  const handle = open && (await readable(q, actor, access.handleRule));
  const common = {
    id: alert.id,
    version: alert.version,
    level: alert.level,
    state: alert.state,
    createdAt: alert.createdAt.toISOString(),
    mine: mine
      ? {
          notifiedAt: mine.notifiedAt.toISOString(),
          acknowledgedAt: mine.acknowledgedAt?.toISOString() ?? null,
        }
      : null,
    can: {
      acknowledge: open && !!mine && !mine.acknowledgedAt,
      falseAlarm: handle,
      register: handle && access.rules,
      revoke:
        alert.state === 'false_alarm' &&
        (await readable(q, actor, access.revokeRule)),
    },
  };
  if (!access.rules || (alert.origin === 'model' && !access.ai)) {
    return {
      ...common,
      scopeId: null,
      scopeName: null,
      scenario: null,
      stage: null,
      origin: null,
      object: null,
      ruleFacts: null,
      ai: { status: 'hidden' },
      acknowledgements: [],
      escalated: null,
      falseAlarm: null,
      risk: null,
      wouldNotify: null,
      affectedForMe: access.rules
        ? []
        : await affectedForReader(q, actor, alert),
    };
  }
  const [object] = await q
    .select(objectFields)
    .from(workItems)
    .innerJoin(users, eq(users.id, workItems.ownerId))
    .where(eq(workItems.id, alert.objectId));
  const receipts = await q
    .select({
      userId: users.id,
      name: users.displayName,
      at: alertReceipts.acknowledgedAt,
    })
    .from(alertReceipts)
    .innerJoin(users, eq(users.id, alertReceipts.userId))
    .where(eq(alertReceipts.alertId, alert.id))
    .orderBy(asc(alertReceipts.acknowledgedAt), asc(users.id));
  const [by] = alert.falseAlarmBy
    ? await q
        .select({ name: users.displayName })
        .from(users)
        .where(eq(users.id, alert.falseAlarmBy))
    : [];
  const [risk] =
    alert.riskItemId &&
    (await readable(q, actor, canReadRisk(alert.riskItemId)))
      ? await q
          .select({ id: riskItems.id, status: riskItems.status })
          .from(riskItems)
          .where(eq(riskItems.id, alert.riskItemId))
      : [];
  let rootOwnerNotice: AlertView['rootOwnerNotice'] = null;
  if (alert.origin === 'model') {
    if (receipts.some((r) => r.userId === scope.root))
      rootOwnerNotice = 'notified';
    else if (access.root)
      rootOwnerNotice = 'pending'; // 完整视图已核对当前读者能读全部依据。
    else {
      const [root] = await activeRecipientActors(q, new Set([scope.root]));
      rootOwnerNotice =
        root && !(await canSeeAlertAi(q, root, alert)) ? 'blocked' : 'pending';
    }
  }
  let wouldNotify: string[] | null = null;
  if (access.root && (await getSetting(q, 'alert_delivery')) === 'trial') {
    const recipients = await alertRecipients(q, alert, alert.level);
    const names = await q
      .select({ name: users.displayName })
      .from(users)
      .where(
        inArray(
          users.id,
          recipients.map((r) => r.userId),
        ),
      )
      .orderBy(asc(users.displayName), asc(users.id));
    wouldNotify = names.map((r) => r.name);
  }
  return {
    ...common,
    scopeId: alert.scopeId,
    scopeName: scope.name,
    scenario: alert.scenario,
    stage: alert.stage,
    origin: alert.origin,
    object: object ?? null,
    ruleFacts:
      alert.origin === 'rule' ? await ruleFactsFor(q, actor, alert) : null,
    ai: await aiView(q, actor, row, access),
    acknowledgements: receipts.flatMap((r) =>
      r.at ? [{ name: r.name, at: r.at.toISOString() }] : [],
    ),
    escalated:
      alert.escalatedAt && alert.escalatedTo
        ? { at: alert.escalatedAt.toISOString(), to: alert.escalatedTo }
        : null,
    falseAlarm:
      by && alert.falseAlarmReason && alert.falseAlarmAt
        ? {
            byName: by.name,
            reason: alert.falseAlarmReason,
            at: alert.falseAlarmAt.toISOString(),
          }
        : null,
    risk: risk ?? null,
    rootOwnerNotice,
    wouldNotify,
    affectedForMe: [],
  };
}

export async function get(
  q: Queryable,
  actor: Actor,
  input: Id,
): Promise<AlertView> {
  return view(q, actor, await find(q, actor, input.id));
}
export async function list(
  q: Queryable,
  actor: Actor,
  input: {
    tab: 'mine' | 'scopes';
    state?: AlertState | 'active';
    level?: Level;
    scopeId?: string;
    cursor?: string;
    limit?: number;
  },
): Promise<{ items: AlertView[]; nextCursor: string | null }> {
  const limit = Math.max(1, Math.min(100, input.limit ?? 50));
  const tab =
    input.tab === 'mine'
      ? eq(alertReceipts.userId, actor.userId)
      : (await authorize(q, actor, async () => 'member')) === 'admin'
        ? undefined
        : eq(scopes.rootOwnerId, actor.userId);
  const rows = await rowsFor(q, actor)
    .where(
      and(
        tab,
        input.scopeId ? eq(alerts.scopeId, input.scopeId) : undefined,
        input.level ? eq(alerts.level, input.level) : undefined,
        input.state === 'active'
          ? inArray(alerts.state, ['open', 'registered'])
          : input.state
            ? eq(alerts.state, input.state)
            : undefined,
        input.cursor ? gt(alerts.id, input.cursor) : undefined,
      ),
    )
    .orderBy(asc(alerts.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  return {
    items: await Promise.all(page.map((r) => view(q, actor, r))),
    nextCursor: rows.length > limit ? (page.at(-1)?.alert.id ?? null) : null,
  };
}

export async function unacknowledgedCount(
  q: Queryable,
  actor: Actor,
): Promise<number> {
  const [row] = await q
    .select({ n: count() })
    .from(alertReceipts)
    .innerJoin(alerts, eq(alerts.id, alertReceipts.alertId))
    .where(
      and(
        eq(alertReceipts.userId, actor.userId),
        isNull(alertReceipts.acknowledgedAt),
        eq(alerts.state, 'open'),
      ),
    );
  return row?.n ?? 0;
}
export async function scopeAlertCount(
  q: Queryable,
  actor: Actor,
  input: { scopeId: string },
): Promise<number | null> {
  const [scope] = await q
    .select({ root: scopes.rootOwnerId })
    .from(scopes)
    .where(eq(scopes.id, input.scopeId));
  if (
    !scope ||
    !(await readable(q, actor, async () =>
      scope.root === actor.userId ? 'root_owner' : null,
    ))
  )
    return null;
  const [row] = await q
    .select({ n: count() })
    .from(alerts)
    .where(and(eq(alerts.scopeId, input.scopeId), eq(alerts.state, 'open')));
  return row?.n ?? 0;
}

const invalidState = () =>
  new AppError('INVALID_STATE', '告警已不是进行中，不能再处理');
function checkOpen(alert: Alert) {
  if (alert.state !== 'open') throw invalidState();
}

export async function acknowledge(
  db: Db,
  actor: Actor,
  input: Id,
  key?: string,
): Promise<void> {
  await runCommand(
    db,
    { name: 'alert.acknowledge', actor, input, key },
    async (c) => {
      const { alert, mine } = await find(c.tx, actor, input.id, true);
      if (!mine) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
      if (mine.acknowledgedAt) return null;
      checkOpen(alert);
      const now = new Date();
      const [changed] = await c.tx
        .update(alertReceipts)
        .set({
          acknowledgedAt: now,
          updatedAt: now,
          version: sql`${alertReceipts.version} + 1`,
        })
        .where(
          and(
            eq(alertReceipts.id, mine.id),
            isNull(alertReceipts.acknowledgedAt),
          ),
        )
        .returning({ id: alertReceipts.id });
      if (!changed) return null;
      await c.audit({
        action: 'alert.acknowledge',
        objectType: 'alert_receipt',
        objectId: mine.id,
        actingAs: 'self',
        before: { alertId: alert.id, acknowledgedAt: null },
        after: { alertId: alert.id, acknowledgedAt: now },
      });
      return null;
    },
  );
}

type Operation = 'markFalseAlarm' | 'revokeFalseAlarm' | 'register';
async function authorizeAction(
  q: Queryable,
  actor: Actor,
  row: Row,
  operation: Operation,
  linkedScopeIds: readonly string[] = [],
) {
  const access = await permissions(q, actor, row);
  const rule =
    operation === 'revokeFalseAlarm' ? access.revokeRule : access.handleRule;
  const actingAs = await authorize(q, actor, async (tx, a) => {
    const actingAs = await rule(tx, a);
    if (operation === 'register' && (!actingAs || !access.rules)) return null;
    if (!actingAs) throw new AppError('INACCESSIBLE', cannotHandle);
    return actingAs;
  });
  if (linkedScopeIds.length) {
    const ids = [...new Set(linkedScopeIds)];
    const [visible] = await q
      .select({ total: count() })
      .from(scopes)
      .where(and(inArray(scopes.id, ids), await visibleScopesWhere(q, actor)));
    if (visible?.total !== ids.length)
      throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  }
  return { actingAs, access };
}
// 登记和撤销都与规则刷新协调：先锁当前归属和涉及的范围，再锁告警。
async function lockAlertInScopes(
  c: CommandContext,
  id: string,
  operation: 'register' | 'revokeFalseAlarm',
  linkedScopeIds: readonly string[],
) {
  const before = await find(c.tx, c.actor, id);
  if (operation === 'register') {
    // 范围锁会检查存在性；先以同一拒绝响应核对登记权及全部关联范围的读权。
    await authorizeAction(c.tx, c.actor, before, operation, linkedScopeIds);
  }
  await lockScopes(c.tx, [
    before.objectScopeId,
    before.alert.scopeId,
    ...linkedScopeIds,
  ]);
  const current = await find(c.tx, c.actor, id, true);
  if (
    current.objectScopeId !== before.objectScopeId ||
    current.alert.scopeId !== before.alert.scopeId ||
    current.alert.objectId !== before.alert.objectId
  )
    throw new AppError(
      'OPERATION_CONFLICT',
      '告警对象的归属已变化，请刷新后重试',
    );
  return current;
}
function change<T>(
  db: Db,
  actor: Actor,
  input: Versioned,
  key: string | undefined,
  operation: Operation,
  apply: (c: CommandContext, alert: Alert, actingAs: ActingAs) => Promise<T>,
  linkedScopeIds: readonly string[] = [],
) {
  return runCommand(
    db,
    {
      name: `alert.${operation}`,
      actor,
      input,
      key,
      authorizeReplay: async (tx) => {
        await authorizeAction(
          tx,
          actor,
          await find(tx, actor, input.id),
          operation,
          linkedScopeIds,
        );
      },
    },
    async (c) => {
      const row =
        operation === 'markFalseAlarm'
          ? await find(c.tx, actor, input.id, true)
          : await lockAlertInScopes(c, input.id, operation, linkedScopeIds);
      const { actingAs } = await authorizeAction(
        c.tx,
        actor,
        row,
        operation,
        linkedScopeIds,
      );
      const { alert } = row;
      if (operation === 'register' && alert.riskItemId)
        throw new AppError('INVALID_STATE', '这条告警已经登记过');
      if (alert.version !== input.expectedVersion)
        throw new AppError('STALE_VERSION', '内容已被修改，请刷新后重试');
      if (operation === 'revokeFalseAlarm') {
        if (alert.state !== 'false_alarm') throw invalidState();
      } else checkOpen(alert);
      return apply(c, alert, actingAs);
    },
  );
}

async function transition(
  c: CommandContext,
  alert: Alert,
  actingAs: ActingAs,
  operation: Operation,
  patch: Partial<typeof alerts.$inferInsert> & { state: AlertState },
) {
  const version = alert.version + 1;
  await c.tx
    .update(alerts)
    .set({ ...patch, version, updatedAt: new Date() })
    .where(eq(alerts.id, alert.id));
  await c.audit({
    action: `alert.${operation}`,
    objectId: alert.id,
    objectType: 'alert',
    actingAs,
    before: {
      state: alert.state,
      version: alert.version,
      riskItemId: alert.riskItemId,
    },
    after: {
      state: patch.state,
      version,
      riskItemId: patch.riskItemId ?? alert.riskItemId,
    },
  });
  return { version };
}

export function markFalseAlarm(
  db: Db,
  actor: Actor,
  input: Versioned & { reason: string },
  key?: string,
) {
  return change(
    db,
    actor,
    input,
    key,
    'markFalseAlarm',
    async (c, alert, actingAs) => {
      const reason = input.reason.trim();
      if (!reason) throw new AppError('VALIDATION', '判定误报要写明原因');
      return transition(c, alert, actingAs, 'markFalseAlarm', {
        state: 'false_alarm',
        falseAlarmBy: actor.userId,
        falseAlarmReason: reason,
        falseAlarmLevel: alert.level,
        falseAlarmAt: new Date(),
      });
    },
  );
}
export function revokeFalseAlarm(
  db: Db,
  actor: Actor,
  input: Versioned,
  key?: string,
) {
  return change(
    db,
    actor,
    input,
    key,
    'revokeFalseAlarm',
    async (c, alert, actingAs) => {
      const [conflict] = await c.tx
        .select({ id: alerts.id })
        .from(alerts)
        .where(
          and(
            ne(alerts.id, alert.id),
            eq(alerts.scenario, alert.scenario),
            eq(alerts.objectId, alert.objectId),
            or(
              inArray(alerts.state, ['open', 'registered']),
              suppressingFalseAlarm(new Date()),
              suppressingClosedRegistration,
            ),
          ),
        )
        .limit(1);
      if (conflict)
        throw new AppError(
          'OPERATION_CONFLICT',
          '同一对象和场景已有活动告警或压制记录，无法撤销这次误报',
        );
      return transition(c, alert, actingAs, 'revokeFalseAlarm', {
        state: 'open',
        falseAlarmBy: null,
        falseAlarmReason: null,
        falseAlarmLevel: null,
        falseAlarmAt: null,
        conditionClearedAt: null,
      });
    },
  ).catch((error: unknown) => {
    const cause = error instanceof Error && error.cause ? error.cause : error;
    if (
      typeof cause === 'object' &&
      cause &&
      'constraint' in cause &&
      cause.constraint === 'alerts_active_key_unique'
    )
      throw new AppError(
        'OPERATION_CONFLICT',
        '同一对象和场景已有活动告警，无法撤销这次误报',
      );
    throw error;
  });
}

function ruleImpact(alert: Alert): string {
  const facts = alert.ruleFacts;
  switch (alert.scenario) {
    case 'key_node_schedule':
      if (typeof facts.overdueWorkdays === 'number')
        return `关键节点已逾期 ${facts.overdueWorkdays} 个工作日。`;
      if (typeof facts.plannedDue === 'string' && alert.stage === 'due')
        return `关键节点计划于 ${facts.plannedDue} 截止，完成条件尚未满足。`;
      return `${scenarioLabel(alert.scenario, alert.stage)}。`;
    case 'dependency_stalled':
      return Array.isArray(facts.upstream)
        ? `有 ${facts.upstream.length} 项前置依赖长时间未完成。`
        : '前置依赖长时间未完成。';
    default:
      return `${scenarioLabel(alert.scenario, alert.stage)}。`;
  }
}
function ruleDraftTitle(title: string, alert: Alert): string {
  const suffix = ` ${scenarioLabel(alert.scenario, alert.stage)}`;
  const limit = REGISTRATION_TITLE_LIMIT - suffix.length;
  // 路由按 UTF-16 长度校验，截断时保留完整字符。
  const end = (title.codePointAt(limit - 1) ?? 0) > 0xffff ? limit - 1 : limit;
  return title.slice(0, end) + suffix;
}
export async function registrationDraft(
  q: Queryable,
  actor: Actor,
  input: Id,
): Promise<Registration> {
  const row = await find(q, actor, input.id);
  const { access } = await authorizeAction(q, actor, row, 'register');
  const { alert } = row;
  checkOpen(alert);
  const [item] = await q
    .select({ title: workItems.title, scopeId: workItems.scopeId })
    .from(workItems)
    .where(eq(workItems.id, alert.objectId));
  if (!item) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  const content = access.ai ? (alert.content as RiskCandidateContent) : null;
  return {
    kind: content?.kind ?? 'risk',
    title: content?.title ?? ruleDraftTitle(item.title, alert),
    impact: content
      ? `${content.impact}\n${content.unknowns}`
      : ruleImpact(alert),
    level: alert.level,
    handlerId: actor.userId,
    response: content?.suggestedResponse ?? '',
    links: [{ workItemId: alert.objectId, scopeId: item.scopeId }],
  };
}
export function register(
  db: Db,
  actor: Actor,
  input: Versioned & { risk: Registration },
  key?: string,
): Promise<{ riskItemId: string }> {
  return change(
    db,
    actor,
    input,
    key,
    'register',
    async (c, alert, actingAs) => {
      const risk = await createRiskItem(c, {
        ...input.risk,
        source: 'agent_alert',
        sourceId: alert.id,
      });
      await transition(c, alert, actingAs, 'register', {
        state: 'registered',
        riskItemId: risk.id,
      });
      return { riskItemId: risk.id };
    },
    input.risk.links.map((link) => link.scopeId),
  );
}
registerLevelNotificationFilter('agent_alert', async (q, risk) => {
  if (!risk.sourceId) return new Set<string>();
  const rows = await q
    .select({ id: alertReceipts.userId })
    .from(alertReceipts)
    .where(
      and(
        eq(alertReceipts.alertId, risk.sourceId),
        eq(alertReceipts.capped, false),
        gte(alertReceipts.levelSent, risk.level),
      ),
    );
  return new Set(rows.map((r) => r.id));
});
