import { isDeepStrictEqual } from 'node:util';
import {
  and,
  eq,
  inArray,
  isNull,
  lt,
  ne,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { aiEnabled } from '../../core/agent/flags.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { systemActor, workdayKey } from '../jobs/reminders.js';
import { riskItems } from '../risks/schema.js';
import { scopes } from '../scopes/schema.js';
import { workItems } from '../workitems/schema.js';
import { findRuleAlerts, type RuleFinding } from './rules.js';
import {
  ALERT_MODEL_DAYS,
  type Alert,
  alerts,
  maxLevel,
  suppressingClosedRegistration,
} from './schema.js';

export { ALERT_MODEL_DAYS } from './schema.js';

const summary = {
  id: alerts.id,
  scopeId: alerts.scopeId,
  objectId: alerts.objectId,
  scenario: alerts.scenario,
  stage: alerts.stage,
  baseLevel: alerts.baseLevel,
  level: alerts.level,
  state: alerts.state,
};
type Summary = Pick<Alert, keyof typeof summary>;
type Change = Partial<
  Pick<
    Alert,
    | 'scopeId'
    | 'stage'
    | 'baseLevel'
    | 'level'
    | 'ruleFacts'
    | 'state'
    | 'raisedAt'
    | 'conditionClearedAt'
    | 'falseAlarmAt'
    | 'falseAlarmBy'
    | 'falseAlarmLevel'
    | 'falseAlarmReason'
  >
>;

function auditChange(
  c: CommandContext,
  action: string,
  before: Summary | null,
  after: Summary,
) {
  return c.audit({
    action,
    objectType: 'alert',
    objectId: after.id,
    actingAs: 'self',
    before,
    after,
  });
}

// 调用者持有告警行锁。审计显式取字段，避免误报原因、规则事实或 AI 正文进入快照。
async function update(
  c: CommandContext,
  row: Summary,
  values: Change,
  now: Date,
  action = 'alert.update',
) {
  const { id, scopeId, objectId, scenario, stage, baseLevel, level, state } =
    row;
  const before = {
    id,
    scopeId,
    objectId,
    scenario,
    stage,
    baseLevel,
    level,
    state,
  };
  const [after] = await c.tx
    .update(alerts)
    .set({ ...values, updatedAt: now, version: sql`${alerts.version} + 1` })
    .where(eq(alerts.id, id))
    .returning(summary);
  if (after) await auditChange(c, action, before, after);
}

type TrackingRow = Summary & Pick<Alert, 'ruleFacts' | 'falseAlarmLevel'>;

async function createAlert(
  c: CommandContext,
  scopeId: string,
  finding: RuleFinding,
  now: Date,
) {
  const { scenario, objectId, stage, baseLevel, facts: ruleFacts } = finding;
  const [created] = await c.tx
    .insert(alerts)
    .values({
      scopeId,
      scenario,
      objectId,
      stage,
      baseLevel,
      level: baseLevel,
      ruleFacts,
      origin: 'rule',
      state: 'open',
      raisedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .returning(summary);
  if (created) await auditChange(c, 'alert.create', null, created);
}

async function applyFinding(
  c: CommandContext,
  scopeId: string,
  finding: RuleFinding,
  row: TrackingRow,
  now: Date,
) {
  const { stage, baseLevel, facts: ruleFacts } = finding;
  if (
    row.state === 'false_alarm' &&
    row.falseAlarmLevel &&
    baseLevel > row.falseAlarmLevel
  ) {
    await update(
      c,
      row,
      {
        scopeId,
        state: 'open',
        stage,
        baseLevel,
        level: baseLevel,
        ruleFacts,
        raisedAt: now,
        falseAlarmAt: null,
        falseAlarmLevel: null,
        falseAlarmBy: null,
        falseAlarmReason: null,
      },
      now,
      'alert.reopen',
    );
    return;
  }
  const level = maxLevel(row.level, baseLevel);
  if (
    row.scopeId === scopeId &&
    row.stage === stage &&
    row.baseLevel === baseLevel &&
    row.level === level &&
    isDeepStrictEqual(row.ruleFacts, ruleFacts)
  )
    return;
  const raised =
    row.state !== 'false_alarm' &&
    ((row.stage === 'due' && stage === 'overdue') || level > row.level);
  await update(
    c,
    row,
    {
      scopeId,
      stage,
      baseLevel,
      level,
      ruleFacts,
      ...(raised && { raisedAt: now }),
    },
    now,
  );
}

async function refreshAt(
  c: CommandContext,
  scopeId: string,
  date: string,
  now: Date,
) {
  // 首次发现时尚无行可锁；同范围的两次刷新也必须串行，再锁行与登记、误报命令协调。
  await c.tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`alert-rules:${scopeId}`}))`,
  );
  const rows = await c.tx
    .select({
      ...summary,
      ruleFacts: alerts.ruleFacts,
      falseAlarmLevel: alerts.falseAlarmLevel,
      riskStatus: riskItems.status,
    })
    .from(alerts)
    .innerJoin(workItems, eq(workItems.id, alerts.objectId))
    .leftJoin(riskItems, eq(riskItems.id, alerts.riskItemId))
    .where(
      and(
        eq(workItems.scopeId, scopeId),
        eq(alerts.origin, 'rule'),
        or(
          inArray(alerts.state, ['open', 'registered']),
          and(
            eq(alerts.state, 'false_alarm'),
            isNull(alerts.conditionClearedAt),
          ),
          suppressingClosedRegistration,
        ),
      ),
    )
    .orderBy(alerts.id)
    .for('update', { of: alerts });
  const findings = new Map(
    (await findRuleAlerts(c.tx, scopeId, date)).map((finding) => [
      `${finding.scenario}:${finding.objectId}`,
      finding,
    ]),
  );
  // 已关闭的登记和后来因升级新建的活动告警可同时存在。逐行更新，最后只补建未覆盖的键。
  const covered = new Set<string>();
  for (const row of rows) {
    const key = `${row.scenario}:${row.objectId}`;
    const finding = findings.get(key);
    const closing = row.state === 'registered' && row.riskStatus === 'closed';
    if (closing || row.state === 'resolved') {
      const change: Change = {};
      if (row.scopeId !== scopeId) change.scopeId = scopeId;
      if (closing) change.state = 'resolved';
      if (finding) {
        if (!isDeepStrictEqual(row.ruleFacts, finding.facts))
          change.ruleFacts = finding.facts;
        if (finding.baseLevel <= row.level) covered.add(key);
      } else {
        change.conditionClearedAt = now;
      }
      if (Object.keys(change).length)
        await update(
          c,
          row,
          change,
          now,
          closing ? 'alert.resolve' : 'alert.update',
        );
    } else if (finding) {
      await applyFinding(c, scopeId, finding, row, now);
      covered.add(key);
    } else if (row.state === 'open') {
      await update(
        c,
        row,
        { scopeId, state: 'resolved' },
        now,
        'alert.resolve',
      );
    } else if (row.state === 'false_alarm') {
      await update(c, row, { scopeId, conditionClearedAt: now }, now);
    } else if (row.scopeId !== scopeId) {
      await update(c, row, { scopeId }, now);
    }
  }
  for (const [key, finding] of findings) {
    if (!covered.has(key)) await createAlert(c, scopeId, finding, now);
  }
}

export async function refreshScopeAlerts(
  c: CommandContext,
  scopeId: string,
  date: string,
): Promise<void> {
  // 刷新期间固定范围状态，并与 workItem.move 的范围锁协调。
  const [scope] = await c.tx
    .select({ status: scopes.status })
    .from(scopes)
    .where(eq(scopes.id, scopeId))
    .for('share');
  if (!scope) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  const now = new Date();
  if (scope.status !== 'active') {
    await finishMatching(
      c,
      and(
        eq(workItems.scopeId, scopeId),
        eq(alerts.origin, 'rule'),
        eq(alerts.state, 'open'),
      ),
      'resolved',
      now,
    );
    return;
  }
  await refreshAt(c, scopeId, date, now);
}

export async function alertRulesDate(
  q: Queryable,
  now: Date,
  originalDate?: string,
) {
  const date = await workdayKey(q, now, 'risk_scan_time');
  if (originalDate !== undefined && originalDate !== date)
    throw new AppError(
      'VALIDATION',
      '告警规则检查只补跑当天，较早的日子不再补跑',
    );
  return date;
}

async function finishMatching(
  c: CommandContext,
  where: SQL | undefined,
  state: 'resolved' | 'stale',
  now: Date,
) {
  const rows = await c.tx
    .select({ ...summary, currentScopeId: workItems.scopeId })
    .from(alerts)
    .innerJoin(workItems, eq(workItems.id, alerts.objectId))
    .where(where)
    .orderBy(alerts.id)
    .for('update', { of: alerts });
  for (const row of rows)
    await update(
      c,
      row,
      { state, scopeId: row.currentScopeId },
      now,
      state === 'resolved' ? 'alert.resolve' : 'alert.update',
    );
}

export async function runAlertRules(
  db: Db,
  now: Date,
  originalDate?: string,
): Promise<void> {
  const date = await alertRulesDate(db, now, originalDate);
  if (!date) return;
  await runCommand(
    db,
    {
      name: 'job.alert_rules',
      actor: systemActor,
      actorType: 'system',
      input: { date },
    },
    async (c) => {
      await c.tx.execute(
        sql`select pg_advisory_xact_lock(hashtext('alert-jobs'))`,
      );
      if (!(await aiEnabled(c.tx, 'alerts'))) return;
      const active = await c.tx
        .select({ id: scopes.id })
        .from(scopes)
        .where(eq(scopes.status, 'active'))
        .orderBy(scopes.id)
        .for('share');
      for (const { id } of active) await refreshAt(c, id, date, now);
      const inactive = c.tx
        .select({ id: scopes.id })
        .from(scopes)
        .where(ne(scopes.status, 'active'));
      await finishMatching(
        c,
        and(eq(alerts.state, 'open'), inArray(workItems.scopeId, inactive)),
        'resolved',
        now,
      );
      const cutoff = new Date(now.getTime() - ALERT_MODEL_DAYS * 86_400_000);
      await finishMatching(
        c,
        and(
          eq(alerts.origin, 'model'),
          eq(alerts.state, 'open'),
          lt(alerts.updatedAt, cutoff),
        ),
        'stale',
        now,
      );
      const closed = c.tx
        .select({ id: riskItems.id })
        .from(riskItems)
        .where(eq(riskItems.status, 'closed'));
      await finishMatching(
        c,
        and(eq(alerts.state, 'registered'), inArray(alerts.riskItemId, closed)),
        'resolved',
        now,
      );
      const moved = await c.tx
        .select({
          ...summary,
          currentScopeId: workItems.scopeId,
          updatedAt: alerts.updatedAt,
        })
        .from(alerts)
        .innerJoin(workItems, eq(workItems.id, alerts.objectId))
        .where(
          and(
            eq(alerts.origin, 'model'),
            inArray(alerts.state, ['open', 'registered', 'false_alarm']),
            ne(alerts.scopeId, workItems.scopeId),
          ),
        )
        .orderBy(alerts.id)
        .for('update', { of: alerts });
      // 只同步归属，保留用于判断模型告警 14 天过期的更新时间。
      for (const row of moved)
        await update(c, row, { scopeId: row.currentScopeId }, row.updatedAt);
    },
  );
}
