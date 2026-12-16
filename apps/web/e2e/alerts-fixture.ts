import { randomUUID } from 'node:crypto';
import { nextWorkday } from '../../api/src/core/calendar.js';
import type { Db, Queryable } from '../../api/src/core/db.js';
import type { buildServer } from '../../api/src/core/http.js';
import { notifications } from '../../api/src/core/schema.js';
import {
  alertReceipts,
  alerts,
  riskEscalations,
} from '../../api/src/modules/alerts/schema.js';
import { sessions, userRoles } from '../../api/src/modules/auth/schema.js';
import { tokenHash } from '../../api/src/modules/auth/service.js';
import { dependencies } from '../../api/src/modules/dependencies/schema.js';
import { users } from '../../api/src/modules/org/schema.js';
import { workRecords } from '../../api/src/modules/records/schema.js';
import type { RiskCandidateContent } from '../../api/src/modules/riskAssist/scan.js';
import { riskItems } from '../../api/src/modules/risks/schema.js';
import { scopeMembers, scopes } from '../../api/src/modules/scopes/schema.js';
import { workItems } from '../../api/src/modules/workitems/schema.js';
import { recordSessions } from './seed.js';

export type AlertsFixtureMode =
  | 'model-pending'
  | 'model'
  | 'risk-escalations'
  | 'level-pagination'
  | 'source-link';

async function seedAlerts(db: Queryable, mode?: AlertsFixtureMode) {
  const model = mode === 'model' || mode === 'model-pending';
  const scenario = model ? 'resource_unavailable' : 'key_node_schedule';
  const accounts = {
    root: { id: randomUUID(), displayName: '虚构告警根负责人' },
    recipient: { id: randomUUID(), displayName: '虚构告警收件人' },
    restricted: { id: randomUUID(), displayName: '虚构下游负责人' },
    admin: { id: randomUUID(), displayName: '虚构告警管理员' },
  };
  const tokens = {
    root: randomUUID(),
    recipient: randomUUID(),
    restricted: randomUUID(),
    admin: randomUUID(),
  };
  await db.insert(users).values(
    Object.entries(accounts).map(([role, account]) => ({
      ...account,
      loginName: `alert-${account.id}`,
      mustChangePassword: false,
      totpSecret: role === 'admin' ? 'JBSWY3DPEHPK3PXP' : null,
    })),
  );
  await db
    .insert(userRoles)
    .values({ userId: accounts.admin.id, role: 'admin' });
  const expiresAt = new Date(Date.now() + 86_400_000);
  await db.insert(sessions).values(
    (Object.keys(accounts) as (keyof typeof accounts)[]).map((key) => ({
      userId: accounts[key].id,
      tokenHash: tokenHash(tokens[key]),
      expiresAt,
    })),
  );

  const scopeId = randomUUID();
  const downstreamScopeId = randomUUID();
  const itemId = randomUUID();
  const downstreamId = randomUUID();
  const recordId = randomUUID();
  const earlierAlerts =
    mode === 'level-pagination'
      ? Array.from({ length: 21 }, () => randomUUID()).sort()
      : [];
  // 普通夹具的 ID 至少含一个字母，以便验证同一告警的大小写路由。
  const alertId = earlierAlerts.pop() ?? randomUUID().replace(/^./, 'a');
  const recipientId = accounts.recipient.id;
  const restrictedId = accounts.restricted.id;
  const fixture = {
    alertId,
    itemId,
    recordId,
    scopeId,
    tokens,
    recipientId,
    restrictedId,
  };
  await db.insert(scopes).values([
    {
      id: scopeId,
      kind: 'project',
      name: '虚构告警来源项目',
      rootOwnerId: accounts.root.id,
      status: 'active',
    },
    {
      id: downstreamScopeId,
      kind: 'project',
      name: '虚构下游项目',
      rootOwnerId: accounts.restricted.id,
      status: 'active',
    },
  ]);
  await db.insert(scopeMembers).values([
    { scopeId, userId: accounts.root.id },
    { scopeId, userId: recipientId },
  ]);
  const plannedDue = await nextWorkday(db, '2026-11-29');
  const raisedDate = await nextWorkday(db, plannedDue);
  const escalatedDate = await nextWorkday(db, raisedDate);
  const createdAt = new Date(`${raisedDate}T10:00:00+08:00`);
  const escalatedAt = new Date(`${escalatedDate}T10:00:00+08:00`);
  await db.insert(workItems).values([
    {
      id: itemId,
      scopeId,
      type: 'milestone',
      title: '虚构告警联调里程碑',
      ownerId: accounts.recipient.id,
      acceptanceOwnerId: accounts.recipient.id,
      closureState: 'open',
      status: 'in_progress',
      plannedDue,
    },
    {
      id: downstreamId,
      scopeId: downstreamScopeId,
      type: 'task',
      title: '虚构告警下游测试',
      ownerId: accounts.restricted.id,
    },
  ]);
  await db.insert(dependencies).values({
    upstreamId: itemId,
    downstreamId,
    createdBy: accounts.root.id,
  });
  const author = restrictedId;
  await db.insert(workRecords).values({
    id: recordId,
    workDate: raisedDate,
    workItemId: mode === 'model' ? downstreamId : itemId,
    ownerId: author,
    createdBy: author,
    updatedBy: author,
    doneText: '虚构联调日报',
  });
  const content: RiskCandidateContent = {
    kind: 'risk',
    title: '虚构联调可能延后',
    facts: [{ text: '虚构接口尚未复核。', citations: [recordId] }],
    impact: '虚构整机联调可能延后。',
    affectedIds: [downstreamId],
    suggestedLevel: 'L2',
    levelReason: '虚构联调依赖接口复核。',
    suggestedResponse: '复核虚构联调安排（需根负责人确认）',
    unknowns: '虚构备用接口尚未核实。',
    targetIds: [itemId],
    scenario,
    primaryTargetId: itemId,
    respondBy: '下次虚构联调前。',
  };
  await db.insert(alerts).values({
    id: alertId,
    scopeId,
    objectId: itemId,
    origin: model ? 'model' : 'rule',
    scenario,
    stage: model ? null : 'overdue',
    baseLevel: 'L2',
    level: mode === 'level-pagination' ? 'L3' : 'L2',
    state: 'open',
    ruleFacts: model
      ? {}
      : {
          plannedDue,
          overdueWorkdays: 1,
          unmetConditions: 2,
          blockingRisks: 1,
        },
    content,
    aiSourceIds: [recordId],
    evidenceIds: [recordId],
    createdAt,
    raisedAt: createdAt,
    escalatedAt: model ? null : escalatedAt,
    escalatedTo: model ? null : 'L3',
  });
  if (model) return fixture;

  if (earlierAlerts.length > 0) {
    await db.insert(workItems).values(
      earlierAlerts.map((id, index) => ({
        id,
        scopeId,
        type: 'task' as const,
        ownerId: accounts.root.id,
        title: `虚构告警分页工作项 ${index + 1}`,
      })),
    );
    await db.insert(alerts).values(
      earlierAlerts.map((id) => ({
        id,
        objectId: id,
        scopeId,
        origin: 'rule' as const,
        scenario: 'dependency_stalled' as const,
        state: 'open' as const,
        baseLevel: 'L2' as const,
        level: 'L2' as const,
        createdAt,
      })),
    );
    return fixture;
  }

  await db.insert(alertReceipts).values(
    [
      accounts.root.id,
      recipientId,
      ...(mode === 'source-link' ? [] : [restrictedId]),
    ].map((id) => ({
      alertId,
      userId: id,
      levelSent: 'L2' as const,
      notifiedAt: createdAt,
    })),
  );
  await db.insert(notifications).values([
    {
      recipientId: accounts.recipient.id,
      kind: 'alert.new',
      title: '告警 L2：虚构告警联调里程碑 关键节点已逾期',
      objectType: 'alert',
      objectId: alertId,
      dedupeKey: `alert-new-${alertId}`,
    },
    {
      recipientId: accounts.recipient.id,
      kind: 'alert.digest',
      title: '今天的告警通知已达上限，其余的请到告警页查看',
      objectType: 'alert',
      objectId: alertId,
      dedupeKey: `alert-digest-${alertId}`,
    },
  ]);
  if (mode === 'risk-escalations') {
    const riskItemId = randomUUID();
    await db.insert(riskItems).values({
      id: riskItemId,
      kind: 'risk',
      title: '虚构已升级事项',
      handlerId: accounts.root.id,
      level: 'L2',
    });
    await db.insert(riskEscalations).values([
      { riskItemId, level: 'L1', reason: 'unhandled', createdAt },
      {
        riskItemId,
        level: 'L2',
        reason: 'impact',
        alertId,
        createdAt: escalatedAt,
      },
    ]);
    return { ...fixture, riskItemId };
  }
  return fixture;
}

export type AlertsFixture = Awaited<ReturnType<typeof seedAlerts>>;

export function registerAlertsFixture(
  api: ReturnType<typeof buildServer>,
  db: Db,
) {
  api.post<{ Body: { mode?: AlertsFixtureMode } }>(
    '/__e2e/alerts',
    async (request, reply) => {
      if (
        request.headers['x-teamhub-csrf'] !== '1' ||
        !request.headers.cookie
          ?.split(/;\s*/)
          .includes(`teamhub_session=${recordSessions.admin}`)
      )
        return reply.code(403).send({ ok: false });
      return db.transaction((tx) => seedAlerts(tx, request.body?.mode));
    },
  );
}
