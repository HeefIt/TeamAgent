import { and, desc, eq, getTableColumns, sql } from 'drizzle-orm';
import { type Actor, authorize } from '../../core/authz.js';
import {
  isWorkday,
  previousWorkday,
  todayInShanghai,
} from '../../core/calendar.js';
import { runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { jobRuns } from '../../core/schema.js';
import { ABOUT_DATA } from '../aboutData/content.js';
import { rerunAboutDataNotice } from '../aboutData/notice.js';
import { alertRulesDate, runAlertRules } from '../alerts/ruleJob.js';
import { adminOnly } from '../org/rules.js';
import { runAutoLink } from '../recordAssist/autoLink.js';
import { aiRiskScan, riskScanDate } from '../riskAssist/job.js';
import {
  aiDailySummary,
  aiMining,
  aiNextDay,
  aiWeeklySummary,
  assertSummaryWorkday,
  type JobDef,
  jobDefinitions,
  summaryReady,
} from './definitions.js';
import { systemActor } from './reminders.js';

export type { JobDef } from './definitions.js';

type JobRun = typeof jobRuns.$inferSelect;

async function claim(db: Db, job: string, runKey: string, now: Date) {
  return runCommand(
    db,
    {
      name: 'job.claim',
      actor: systemActor,
      actorType: 'system',
      input: { job, runKey },
    },
    async (c) => {
      const [row] = await c.tx
        .insert(jobRuns)
        .values({
          job,
          runKey,
          status: 'running',
          startedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({ target: [jobRuns.job, jobRuns.runKey] })
        .returning();
      if (row)
        await c.audit({
          action: 'job.claim',
          objectType: 'job_run',
          objectId: row.id,
          actingAs: 'self',
          before: null,
          after: row,
        });
      return row;
    },
  );
}

async function finish(
  db: Db,
  row: JobRun,
  now: Date,
  outcome: { status: 'failed' | 'succeeded'; error: string | null },
) {
  await runCommand(
    db,
    {
      name: 'job.finish',
      actor: systemActor,
      actorType: 'system',
      input: { id: row.id, version: row.version, ...outcome },
    },
    async (c) => {
      const [after] = await c.tx
        .update(jobRuns)
        .set({
          ...outcome,
          finishedAt: now,
          updatedAt: now,
          version: row.version + 1,
        })
        .where(
          and(
            eq(jobRuns.id, row.id),
            eq(jobRuns.status, 'running'),
            eq(jobRuns.version, row.version),
          ),
        )
        .returning();
      if (after)
        await c.audit({
          action: 'job.finish',
          objectType: 'job_run',
          objectId: row.id,
          actingAs: 'self',
          before: row,
          after,
        });
    },
  );
}

async function execute(
  db: Db,
  job: JobDef,
  row: JobRun,
  now: Date,
  retry = false,
) {
  let warning: string | null = null;
  try {
    if (
      retry &&
      (job.name === 'summary_ready' || job.name === 'ai_daily_summary')
    ) {
      const summaryDate = await previousWorkday(
        db,
        todayInShanghai(row.createdAt),
      );
      await (job.name === 'summary_ready' ? summaryReady : aiDailySummary)(
        db,
        now,
        summaryDate,
      );
    } else if (retry && job.name === 'ai_weekly_summary') {
      await aiWeeklySummary(
        db,
        now,
        row.runKey.startsWith('schedule:')
          ? todayInShanghai(row.createdAt)
          : row.runKey,
      );
    } else if (retry && job.name === 'ai_mining') {
      await aiMining(
        db,
        now,
        row.runKey.startsWith('schedule:')
          ? todayInShanghai(row.createdAt)
          : row.runKey,
      );
    } else if (retry && job.name === 'ai_next_day') {
      await aiNextDay(db, now, row.runKey.replace(/^schedule:/, ''));
    } else if (retry && job.name === 'alert_rules') {
      await runAlertRules(db, now, row.runKey.replace(/^schedule:/, ''));
    } else if (retry && job.name === 'ai_risk_scan') {
      await aiRiskScan(db, now, row.runKey.replace(/^schedule:/, ''));
    } else if (retry && job.name === 'about_data_notice') {
      warning = await rerunAboutDataNotice(
        db,
        now,
        row.runKey,
        ABOUT_DATA.version,
      );
    } else {
      const result =
        retry && job.name === 'record_auto_link'
          ? await runAutoLink(db, now, row.runKey.replace(/^schedule:/, ''))
          : await job.run(db, now);
      warning = result ?? null;
    }
  } catch {
    // 驱动错误可能包含 SQL、参数及连接信息，不能原样写到管理页或日志。
    return finish(db, row, now, {
      status: 'failed',
      error: '任务执行失败，请检查任务配置后重跑',
    });
  }
  await finish(db, row, now, {
    status: 'succeeded',
    error: warning,
  });
}

export async function runDueJobs(db: Db, now: Date): Promise<void> {
  let persistenceFailure = false;
  for (const job of jobDefinitions) {
    try {
      let runKey: string | null;
      try {
        runKey = await job.dueRunKey(db, now);
      } catch {
        // 连到期判定本身也纳入失败记录；当天只记一次，不每分钟刷屏。
        const row = await claim(
          db,
          job.name,
          `schedule:${todayInShanghai(now)}`,
          now,
        );
        if (row)
          await finish(db, row, now, {
            status: 'failed',
            error: '任务到期判定失败，请检查工作日历和时间配置',
          });
        continue;
      }
      if (runKey === null) continue;
      const row = await claim(db, job.name, runKey, now);
      if (row) await execute(db, job, row, now);
    } catch {
      // 数据库写入失败时仍尝试其他任务；最后向 worker 报告无法记录的故障。
      persistenceFailure = true;
    }
  }
  if (persistenceFailure)
    throw new AppError(
      'INVALID_STATE',
      '部分任务运行状态未能保存，请检查数据库',
    );
}

export async function list(
  q: Queryable,
  actor: Actor,
  input: {
    limit?: number;
    cursor?: { startedAt: string; id: string };
    status?: 'running' | 'queued' | 'succeeded' | 'failed';
  } = {},
) {
  await authorize(q, actor, adminOnly);
  const limit = Math.min(100, Math.max(1, input.limit ?? 50));
  const rows = await q
    .select({
      ...getTableColumns(jobRuns),
      // 游标保留数据库微秒精度，不能先转换成毫秒 Date。
      startedAt: sql<string>`to_char(${jobRuns.startedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(jobRuns)
    .where(
      and(
        input.cursor
          ? sql`(${jobRuns.startedAt}, ${jobRuns.id}) < (${input.cursor.startedAt}::timestamptz, ${input.cursor.id}::uuid)`
          : undefined,
        input.status ? eq(jobRuns.status, input.status) : undefined,
      ),
    )
    .orderBy(desc(jobRuns.startedAt), desc(jobRuns.id))
    .limit(limit + 1);
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      rows.length > limit && last
        ? { startedAt: last.startedAt, id: last.id }
        : null,
  };
}

export async function rerun(
  db: Db,
  actor: Actor,
  input: { id: string; expectedVersion: number },
  key?: string,
  now = new Date(),
) {
  // 回执命中会跳过命令回调；权限撤销后不能凭旧幂等键继续进入系统执行段。
  await authorize(db, actor, adminOnly);
  const [existing] = await db
    .select({ job: jobRuns.job, runKey: jobRuns.runKey })
    .from(jobRuns)
    .where(eq(jobRuns.id, input.id));
  if (!existing) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  // 在读取幂等回执之前检查实际执行日；休息日连排队状态也不能改。
  if (existing.job === 'summary_ready' || existing.job === 'ai_daily_summary')
    await assertSummaryWorkday(db, now);
  if (existing.job === 'ai_risk_scan')
    await riskScanDate(db, now, existing.runKey.replace(/^schedule:/, ''));
  if (existing.job === 'alert_rules')
    await alertRulesDate(db, now, existing.runKey.replace(/^schedule:/, ''));
  if (existing.job === 'ai_next_day') {
    const date = existing.runKey.replace(/^schedule:/, '');
    if (date < todayInShanghai(now))
      throw new AppError('VALIDATION', '原日期的四象限建议已过期，无法重跑');
    if (!(await isWorkday(db, date)))
      throw new AppError('VALIDATION', '原日期是休息日，无法生成四象限建议');
  }
  const queued = await runCommand(
    db,
    { name: 'job.rerun', actor, key, input },
    async (c) => {
      const actingAs = await authorize(c.tx, actor, adminOnly);
      const [before] = await c.tx
        .select()
        .from(jobRuns)
        .where(eq(jobRuns.id, input.id))
        .for('update');
      if (!before) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
      if (before.version !== input.expectedVersion)
        throw new AppError('STALE_VERSION', '内容已被其他人修改，请刷新后重试');
      if (before.status !== 'failed')
        throw new AppError('INVALID_STATE', '只能重跑失败的任务');
      if (!jobDefinitions.some((job) => job.name === before.job))
        throw new AppError('INVALID_STATE', '任务定义不存在');
      if (before.job === 'summary_ready' || before.job === 'ai_daily_summary')
        await assertSummaryWorkday(c.tx, now);
      const [after] = await c.tx
        .update(jobRuns)
        .set({
          status: 'queued',
          version: before.version + 1,
          updatedAt: now,
        })
        .where(eq(jobRuns.id, before.id))
        .returning();
      if (!after) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
      await c.audit({
        action: 'job.rerun',
        objectType: 'job_run',
        objectId: before.id,
        actingAs,
        before,
        after,
      });
      // 回执只保存排队版本。重放回执也必须再次竞争 queued -> running，不会重放副作用。
      return { id: after.id, version: after.version };
    },
  );
  const row = await runCommand(
    db,
    {
      name: 'job.claimRerun',
      actor: systemActor,
      actorType: 'system',
      input: queued,
    },
    async (c) => {
      const [before] = await c.tx
        .select()
        .from(jobRuns)
        .where(
          and(
            eq(jobRuns.id, queued.id),
            eq(jobRuns.version, queued.version),
            eq(jobRuns.status, 'queued'),
          ),
        )
        .for('update');
      if (!before) return undefined;
      if (before.job === 'summary_ready' || before.job === 'ai_daily_summary')
        await assertSummaryWorkday(c.tx, now);
      const [after] = await c.tx
        .update(jobRuns)
        .set({
          status: 'running',
          error: null,
          startedAt: now,
          finishedAt: null,
          version: before.version + 1,
          updatedAt: now,
        })
        .where(eq(jobRuns.id, before.id))
        .returning();
      if (after)
        await c.audit({
          action: 'job.claimRerun',
          objectType: 'job_run',
          objectId: before.id,
          actingAs: 'self',
          before,
          after,
        });
      return after;
    },
  );
  if (row) {
    const job = jobDefinitions.find((candidate) => candidate.name === row.job);
    if (job) await execute(db, job, row, now, true);
  }
  return { id: queued.id };
}
