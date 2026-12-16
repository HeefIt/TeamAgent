import { and, eq, isNull, lt, lte, ne, sql } from 'drizzle-orm';
import { aiEnabled } from '../../core/agent/flags.js';
import { enqueueAgentJob } from '../../core/agent/queue.js';
import { agentJobs } from '../../core/agent/schema.js';
import {
  addDays,
  isWorkday,
  lastWorkdayOfWeek,
  previousWorkday,
  todayInShanghai,
  weekStart,
} from '../../core/calendar.js';
import { runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { commandReceipts } from '../../core/schema.js';
import { ABOUT_DATA } from '../aboutData/content.js';
import { aboutDataNoticeJob } from '../aboutData/notice.js';
import type { Audience } from '../aiSummary/schema.js';
import { dispatchAlerts } from '../alerts/dispatch.js';
import { runAlertRules } from '../alerts/ruleJob.js';
import { sessions, userRoles } from '../auth/schema.js';
import { recheckCapabilities } from '../capabilities/service.js';
import { enqueueMining } from '../inventory/service.js';
// worker 由本模块加载具体任务注册，不依赖 HTTP router 的加载副作用。
import '../aiSummary/daily.js';
import '../aiSummary/weekly.js';
import '../assets/service.js';
import '../intake/draft.js';
import '../quadrant/nextDay.js';
import '../recordAssist/def.js';
import { groups, users } from '../org/schema.js';
import { directLeads } from '../org/service.js';
import { purgeExpiredQa, purgeExpiredRiskAnalyses } from '../qa/retention.js';
import '../riskAssist/analysis.js';
import { enqueueNextDay, selectableMembers } from '../quadrant/service.js';
import { runAutoLink } from '../recordAssist/autoLink.js';
import { workRecords } from '../records/schema.js';
import { recordScopeId } from '../records/visibility.js';
import { aiRiskScan } from '../riskAssist/job.js';
import { resumeDueDeferrals } from '../risks/service.js';
import { scopes } from '../scopes/schema.js';
import {
  sendReminders,
  settingTime,
  shanghaiTime,
  systemActor,
  withinWorkHours,
  workdayKey,
} from './reminders.js';

export type JobDef = {
  name: string;
  dueRunKey(q: Queryable, now: Date): Promise<string | null>;
  run(db: Db, now: Date): Promise<void> | Promise<string | null>;
};

export async function assertSummaryWorkday(q: Queryable, now: Date) {
  if (!(await isWorkday(q, todayInShanghai(now)))) {
    throw new AppError('VALIDATION', '休息日不发送汇总通知，请在工作日重跑');
  }
}

export async function summaryReady(db: Db, now: Date, summaryDate?: string) {
  await runCommand(
    db,
    {
      name: 'job.summary_ready',
      actor: systemActor,
      actorType: 'system',
      input: { now: now.toISOString(), summaryDate },
    },
    async (c) => {
      // now 永远是实际执行时间；重跑可以另传原汇总所属日期。
      await assertSummaryWorkday(c.tx, now);
      const date =
        summaryDate ?? (await previousWorkday(c.tx, todayInShanghai(now)));
      const recipients = new Set<string>();
      const roots = await c.tx
        .select({ id: users.id })
        .from(scopes)
        .innerJoin(users, eq(users.id, scopes.rootOwnerId))
        .where(
          and(
            eq(users.status, 'active'),
            ne(scopes.status, 'closed'),
            ne(scopes.status, 'cancelled'),
          ),
        );
      const leaders = await c.tx
        .select({ id: users.id })
        .from(groups)
        .innerJoin(users, eq(users.id, groups.leaderId))
        .where(eq(users.status, 'active'));
      const managers = await c.tx
        .select({ id: users.id })
        .from(userRoles)
        .innerJoin(users, eq(users.id, userRoles.userId))
        .where(
          and(eq(users.status, 'active'), eq(userRoles.role, 'team_manager')),
        );
      for (const row of [...roots, ...leaders, ...managers])
        recipients.add(row.id);
      // 沿用组织中的直属负责人规则（无组长时回落到团队负责人）。
      const members = await c.tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.status, 'active'));
      for (const member of members) {
        for (const id of await directLeads(c.tx, member.id)) recipients.add(id);
      }
      for (const recipientId of [...recipients].sort()) {
        await c.notify([
          {
            recipientId,
            kind: 'summary_ready',
            title: `${date} 每日汇总已就绪`,
            objectType: 'daily_summary',
            objectId: recipientId,
            dedupeKey: `summary_ready:${date}`,
          },
        ]);
        await c.audit({
          action: 'job.summary_ready',
          objectType: 'daily_summary',
          objectId: recipientId,
          actingAs: 'self',
          before: null,
          after: { date, recipientId },
        });
      }
    },
  );
}

export async function aiDailySummary(db: Db, now: Date, summaryDate?: string) {
  await assertSummaryWorkday(db, now);
  const date = summaryDate ?? (await previousWorkday(db, todayInShanghai(now)));
  await enqueueSummaries(db, 'daily', date, date);
}

export async function aiNextDay(db: Db, now: Date, originalDate?: string) {
  const forDate = originalDate ?? (await workdayKey(db, now, 'next_day_time'));
  if (!forDate) return;
  await runCommand(
    db,
    {
      name: 'job.ai_next_day',
      actor: systemActor,
      actorType: 'system',
      input: { forDate },
    },
    async (c) => {
      if (!(await aiEnabled(c.tx, 'next_day'))) return;
      for (const member of await selectableMembers(c.tx, forDate))
        await enqueueNextDay(c, member.id, forDate, true);
    },
  );
}

async function weeklyKey(q: Queryable, now: Date) {
  const today = todayInShanghai(now);
  const start = weekStart(today);
  return today === (await lastWorkdayOfWeek(q, start)) &&
    shanghaiTime(now) >= (await settingTime(q, 'weekly_summary_time'))
    ? start
    : null;
}

async function miningKey(q: Queryable, now: Date) {
  const today = todayInShanghai(now);
  const start = weekStart(today);
  for (let offset = 0; offset < 7; offset++) {
    const day = addDays(start, offset);
    if (await isWorkday(q, day))
      return day === today &&
        shanghaiTime(now) >= (await settingTime(q, 'mining_time'))
        ? start
        : null;
  }
  return null;
}

export async function aiMining(db: Db, now: Date, originalWeek?: string) {
  const week = originalWeek
    ? weekStart(originalWeek)
    : await miningKey(db, now);
  if (!week) return;
  await runCommand(
    db,
    {
      name: 'job.ai_mining',
      actor: systemActor,
      actorType: 'system',
      input: { week },
    },
    async (c) => {
      if (!(await aiEnabled(c.tx, 'capability_mining'))) return;
      await c.tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`ai-mining-enqueue:${week}`}))`,
      );
      await enqueueMining(c, week);
    },
  );
}

export async function aiWeeklySummary(db: Db, now: Date, summaryWeek?: string) {
  const date = summaryWeek ? weekStart(summaryWeek) : await weeklyKey(db, now);
  if (!date || !(await lastWorkdayOfWeek(db, date))) return;
  await enqueueSummaries(db, 'weekly', date, addDays(date, 6));
}

async function enqueueSummaries(
  db: Db,
  kind: 'daily' | 'weekly',
  date: string,
  end: string,
) {
  await runCommand(
    db,
    {
      name: `job.ai_${kind}_summary`,
      actor: systemActor,
      actorType: 'system',
      input: { date },
    },
    async (c) => {
      if (!(await aiEnabled(c.tx, `${kind}_summary`))) return;
      await c.tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`ai-${kind}-enqueue:${date}`}))`,
      );
      const activeScopes = await c.tx
        .select({ id: scopes.id })
        .from(scopes)
        .where(sql`exists (
      select 1 from ${workRecords} where ${workRecords.workDate} between ${date} and ${end}
      and (${recordScopeId} = ${scopes.id} or exists (
        select 1 from project_item_refs ref
        join project_release_links rel on rel.project_id = ref.project_id
        where ref.project_id = ${scopes.id} and ref.work_item_id = ${workRecords.workItemId}
        and rel.release_id = ${recordScopeId}
      ))
    )`);
      const allGroups = await c.tx.select({ id: groups.id }).from(groups);
      const audiences: Audience[] = [
        ...activeScopes.map((s) => ({ type: 'scope' as const, id: s.id })),
        ...allGroups.map((g) => ({ type: 'group' as const, id: g.id })),
        { type: 'team' },
      ];
      for (const audience of audiences) {
        const params = { kind, audience, date };
        const [existing] = await c.tx
          .select({ id: agentJobs.id })
          .from(agentJobs)
          .where(
            and(
              eq(agentJobs.kind, `ai_${kind}_summary`),
              isNull(agentJobs.initiatorId),
              sql`${agentJobs.params} = ${JSON.stringify(params)}::jsonb`,
            ),
          )
          .limit(1);
        if (!existing)
          await enqueueAgentJob(c, {
            feature: `${kind}_summary`,
            kind: `ai_${kind}_summary`,
            params,
            initiatorId: null,
          });
      }
    },
  );
}

async function cleanup(db: Db, now: Date) {
  await runCommand(
    db,
    {
      name: 'job.cleanup',
      actor: systemActor,
      actorType: 'system',
      input: { now: now.toISOString() },
    },
    async (c) => {
      const expired = await c.tx
        .delete(sessions)
        .where(lte(sessions.expiresAt, now))
        .returning({
          id: sessions.id,
          userId: sessions.userId,
          expiresAt: sessions.expiresAt,
        });
      for (const row of expired) {
        // 审计不复制会话令牌摘要。
        await c.audit({
          action: 'job.cleanup.session',
          objectType: 'session',
          objectId: row.id,
          actingAs: 'self',
          before: row,
          after: null,
        });
      }
      const old = await c.tx
        .delete(commandReceipts)
        .where(
          lt(
            commandReceipts.createdAt,
            new Date(now.getTime() - 30 * 86400_000),
          ),
        )
        .returning({
          id: commandReceipts.id,
          scope: commandReceipts.scope,
          createdAt: commandReceipts.createdAt,
        });
      for (const row of old) {
        await c.audit({
          action: 'job.cleanup.receipt',
          objectType: 'command_receipt',
          objectId: row.id,
          actingAs: 'self',
          before: row,
          after: null,
        });
      }
    },
  );
}

export const jobDefinitions: JobDef[] = [
  {
    name: 'qa_retention',
    dueRunKey: async (_q, now) =>
      shanghaiTime(now) >= '03:00' ? todayInShanghai(now) : null,
    run: async (db, now) => {
      await purgeExpiredQa(db, now);
      await purgeExpiredRiskAnalyses(db, now);
    },
  },
  {
    name: 'ai_mining',
    dueRunKey: miningKey,
    run: aiMining,
  },
  {
    name: 'capability_recheck',
    dueRunKey: async (q, now) =>
      (await withinWorkHours(q, now)) ? todayInShanghai(now) : null,
    run: async (db, now) => {
      if (await withinWorkHours(db, now)) await recheckCapabilities(db, now);
    },
  },
  {
    name: 'record_auto_link',
    dueRunKey: (q, now) => workdayKey(q, now, 'record_auto_link_time'),
    run: runAutoLink,
  },
  {
    name: 'summary_ready',
    dueRunKey: (q, now) => workdayKey(q, now, 'summary_time'),
    run: summaryReady,
  },
  {
    name: 'ai_daily_summary',
    dueRunKey: (q, now) => workdayKey(q, now, 'summary_time'),
    run: aiDailySummary,
  },
  {
    name: 'alert_rules',
    dueRunKey: (q, now) => workdayKey(q, now, 'risk_scan_time'),
    run: runAlertRules,
  },
  {
    name: 'ai_risk_scan',
    dueRunKey: (q, now) => workdayKey(q, now, 'risk_scan_time'),
    run: aiRiskScan,
  },
  {
    name: 'ai_weekly_summary',
    dueRunKey: weeklyKey,
    run: aiWeeklySummary,
  },
  {
    name: 'ai_next_day',
    dueRunKey: (q, now) => workdayKey(q, now, 'next_day_time'),
    run: aiNextDay,
  },
  // 必须先恢复并重置计时，再查询同一轮的催办候选。
  {
    name: 'defer_expiry',
    dueRunKey: (q, now) => workdayKey(q, now, 'work_hours_start'),
    run: async (db, now) => {
      if (await workdayKey(db, now, 'work_hours_start'))
        await resumeDueDeferrals(db, now);
    },
  },
  {
    name: 'alert_dispatch',
    dueRunKey: hourlyWorkKey,
    run: dispatchAlerts,
  },
  {
    name: 'reminders',
    dueRunKey: hourlyWorkKey,
    run: sendReminders,
  },
  {
    name: 'cleanup',
    dueRunKey: async (_q, now) => todayInShanghai(now),
    run: cleanup,
  },
  aboutDataNoticeJob(ABOUT_DATA.version),
];

async function hourlyWorkKey(q: Queryable, now: Date) {
  return (await withinWorkHours(q, now))
    ? `${todayInShanghai(now)}T${shanghaiTime(now).slice(0, 2)}`
    : null;
}
