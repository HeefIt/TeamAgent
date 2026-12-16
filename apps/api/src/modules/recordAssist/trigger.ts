import { and, eq, inArray, lt, type SQLWrapper, sql } from 'drizzle-orm';
import {
  aiEnabled,
  externalCallAllowed,
  externalExcludedScopeIds,
} from '../../core/agent/flags.js';
import { enqueueAgentJob } from '../../core/agent/queue.js';
import { agentJobs } from '../../core/agent/schema.js';
import type { CommandContext } from '../../core/command.js';
import type { Queryable } from '../../core/db.js';
import { associatedScopes } from '../aiSummary/shared.js';
import { recordAssists, type WorkRecord } from './schema.js';

const bodyFields = [
  'doneText',
  'progressText',
  'outputText',
  'helpText',
  'nextText',
] as const;
const supersedePending = (column: SQLWrapper) =>
  sql`case when ${column} = 'pending' then 'superseded' else ${column} end`;

export async function recordAssistScopesAllowed(
  q: Queryable,
  record: Pick<WorkRecord, 'id' | 'riskItemId'>,
): Promise<boolean> {
  const excluded = await externalExcludedScopeIds(q);
  if (!excluded.size) return true;
  // 日报改挂后，已登记问题仍可能关联原项目或其精确引用。
  const { records } = await associatedScopes(
    q,
    [record.id],
    record.riskItemId ? [record.riskItemId] : [],
  );
  const scopeIds = records.get(record.id);
  return (
    scopeIds !== undefined && [...scopeIds].every((id) => !excluded.has(id))
  );
}

export async function maybeEnqueueRecordAssist(
  c: CommandContext,
  before: WorkRecord | null,
  after: WorkRecord,
): Promise<void> {
  if (before && bodyFields.every((key) => before[key] === after[key])) {
    // 只接续因本次保存而过期的分析，更早版本的残留任务无需补排。
    const [active] = await c.tx
      .select({ id: agentJobs.id })
      .from(agentJobs)
      .where(
        and(
          eq(agentJobs.initiatorId, after.ownerId),
          eq(agentJobs.kind, 'ai_record_assist'),
          inArray(agentJobs.status, ['queued', 'running']),
          sql`${agentJobs.params} @> ${JSON.stringify({ recordId: before.id, recordVersion: before.version })}::jsonb`,
        ),
      )
      .limit(1);
    if (!active) return;
  } else if (before) {
    // 即使新一轮不能排队，旧正文的待处理建议也已失效。保留已回应项供团队汇总。
    const a = recordAssists;
    await c.tx
      .update(a)
      .set({
        linkStatus: supersedePending(a.linkStatus),
        newTaskStatus: supersedePending(a.newTaskStatus),
        blockerStatus: supersedePending(a.blockerStatus),
        dependencyStatus: supersedePending(a.dependencyStatus),
        version: sql`${a.version} + 1`,
      })
      .where(
        and(
          eq(a.recordId, after.id),
          lt(a.recordVersion, after.version),
          sql`'pending' in (${a.linkStatus}, ${a.newTaskStatus}, ${a.blockerStatus}, ${a.dependencyStatus})`,
        ),
      );
  }
  if (
    c.actorType === 'system' ||
    c.actor.userId !== after.ownerId ||
    after.source !== null ||
    !(await aiEnabled(c.tx, 'record_assist')) ||
    !(await externalCallAllowed(c.tx, process.env)).ok ||
    !(await recordAssistScopesAllowed(c.tx, after))
  )
    return;
  await enqueueAgentJob(c, {
    feature: 'record_assist',
    kind: 'ai_record_assist',
    params: { recordId: after.id, recordVersion: after.version },
  });
}
