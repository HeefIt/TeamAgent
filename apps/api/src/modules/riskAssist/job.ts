import { and, eq, inArray, lt, notExists, or, sql } from 'drizzle-orm';
import { aiEnabled } from '../../core/agent/flags.js';
import { enqueueAgentJob } from '../../core/agent/queue.js';
import { agentJobs } from '../../core/agent/schema.js';
import { addDays } from '../../core/calendar.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { systemActor, workdayKey } from '../jobs/reminders.js';
import { scopes } from '../scopes/schema.js';
import { agentSuggestions } from '../suggestions/schema.js';
import './scan.js';

const CANDIDATE_EXPIRY_DAYS = 14;

export async function expireRiskCandidates(
  c: CommandContext,
  today: string,
): Promise<number> {
  const cutoff = addDays(today, -CANDIDATE_EXPIRY_DAYS);
  const s = agentSuggestions;
  const decision = {
    status: s.status,
    version: s.version,
    deferUntil: s.deferUntil,
  };
  const rows = await c.tx
    .select({ id: s.id, ...decision })
    .from(s)
    .where(
      and(
        eq(s.kind, 'risk_candidate'),
        eq(s.subjectType, 'scope'),
        inArray(s.status, ['pending', 'deferred']),
        or(
          and(
            eq(s.status, 'pending'),
            lt(s.createdAt, new Date(`${cutoff}T00:00:00+08:00`)),
          ),
          and(eq(s.status, 'deferred'), lt(s.deferUntil, cutoff)),
          notExists(
            c.tx
              .select({ id: scopes.id })
              .from(scopes)
              .where(
                and(eq(scopes.id, s.subjectId), eq(scopes.status, 'active')),
              ),
          ),
        ),
      ),
    )
    .orderBy(s.id)
    .for('update');
  for (const { id, ...before } of rows) {
    const after = {
      status: 'stale' as const,
      version: before.version + 1,
      deferUntil: null,
    };
    await c.tx.update(s).set(after).where(eq(s.id, id));
    await c.audit({
      action: 'suggestion.stale',
      objectType: 'agent_suggestion',
      objectId: id,
      actingAs: 'self',
      before,
      after,
    });
  }
  return rows.length;
}

export async function riskScanDate(
  q: Queryable,
  now: Date,
  originalDate?: string,
) {
  const date = await workdayKey(q, now, 'risk_scan_time');
  if (originalDate !== undefined && originalDate !== date)
    throw new AppError('VALIDATION', '风险扫描只补跑当天，较早的日子不再补跑');
  return date;
}

export async function aiRiskScan(
  db: Db,
  now: Date,
  originalDate?: string,
): Promise<void> {
  const date = await riskScanDate(db, now, originalDate);
  if (!date) return;
  await runCommand(
    db,
    {
      name: 'job.ai_risk_scan',
      actor: systemActor,
      actorType: 'system',
      input: { date },
    },
    async (c) => {
      if (!(await aiEnabled(c.tx, 'risk_assist'))) return;
      await expireRiskCandidates(c, date);
      await c.tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`ai-risk-scan-enqueue:${date}`}))`,
      );
      const active = await c.tx
        .select({ id: scopes.id })
        .from(scopes)
        .where(eq(scopes.status, 'active'));
      for (const { id: scopeId } of active) {
        const params = { scopeId, date };
        const [existing] = await c.tx
          .select({ id: agentJobs.id })
          .from(agentJobs)
          .where(
            and(
              eq(agentJobs.kind, 'ai_risk_scan'),
              sql`${agentJobs.params} = ${JSON.stringify(params)}::jsonb`,
            ),
          )
          .limit(1);
        if (!existing)
          await enqueueAgentJob(c, {
            feature: 'risk_assist',
            kind: 'ai_risk_scan',
            params,
            initiatorId: null,
          });
      }
    },
  );
}
