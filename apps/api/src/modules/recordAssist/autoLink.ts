import { and, asc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { isWorkday, todayInShanghai } from '../../core/calendar.js';
import { runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { appSettings } from '../../core/schema.js';
import { currentActor, workItemProjectRefs } from '../aiSummary/shared.js';
import { systemActor } from '../jobs/reminders.js';
import { workRecords } from '../records/schema.js';
import {
  lockRecordTargets,
  resolveRecordTarget,
  saveRecordUpdate,
} from '../records/service.js';
import { recordAssists } from './schema.js';

type Candidate = { recordId: string; assistId: string };
const flags = [
  'ai_enabled',
  'ai_feature_record_assist',
  'ai_feature_record_auto_link',
];

export function inAutoLinkWindow() {
  return sql<boolean>`exists (select 1 from ${appSettings}
    where ${appSettings.key} = 'ai_feature_record_auto_link'
      and ${appSettings.value} = 'true'
      and ${recordAssists.createdAt} >= ${appSettings.updatedAt})`;
}

export async function autoLinkEnabled(q: Queryable, lock = false) {
  const query = q
    .select({ value: appSettings.value })
    .from(appSettings)
    .where(inArray(appSettings.key, flags))
    .orderBy(asc(appSettings.key));
  const rows = await (lock ? query.for('share') : query);
  return rows.length === flags.length && rows.every((r) => r.value === 'true');
}

function eligible(batchDate: string) {
  const a = recordAssists;
  return and(
    isNull(workRecords.workItemId),
    isNull(workRecords.scopeId),
    eq(a.userId, workRecords.ownerId),
    eq(a.linkStatus, 'pending'),
    inAutoLinkWindow(),
    sql`${a.suggestions}->'link'->>'workItem' is not null`,
    lt(a.createdAt, new Date(`${batchDate}T00:00:00+08:00`)),
    sql`not exists (select 1 from record_assists newer
      where newer.record_id = ${a.recordId} and newer.record_version > ${a.recordVersion})`,
  );
}

export function autoLinkCandidates(
  q: Queryable,
  now: Date,
  batchDate = todayInShanghai(now),
): Promise<Candidate[]> {
  return q
    .select({ recordId: workRecords.id, assistId: recordAssists.id })
    .from(workRecords)
    .innerJoin(recordAssists, eq(recordAssists.recordId, workRecords.id))
    .where(eligible(batchDate))
    .orderBy(asc(workRecords.id));
}

export async function autoLinkRecord(
  db: Db,
  now: Date,
  c: Candidate,
  batchDate = todayInShanghai(now),
): Promise<'linked' | 'skipped'> {
  const a = recordAssists;
  try {
    return await runCommand(
      db,
      {
        name: 'record.autoLink',
        actor: systemActor,
        actorType: 'system',
        input: c,
      },
      async (ctx) => {
        const { tx } = ctx;
        const own = and(eq(a.id, c.assistId), eq(a.recordId, c.recordId));
        // 锁前只取建议目标以遵守 scope → 工作项 → 日报的锁序，不据此决定绑定。
        const [hint] = await tx
          .select({ suggestions: a.suggestions })
          .from(a)
          .where(own);
        const workItemId = hint?.suggestions.link?.workItem;
        if (!workItemId) return 'skipped';
        // 精确引用所在项目也能授予读取权；与工作项归属一起按统一锁序取得。
        const refs = await workItemProjectRefs(tx, [workItemId]);
        const projectIds = refs.map((ref) => ref.scope_id);
        const items = await lockRecordTargets(
          tx,
          { workItemId },
          undefined,
          projectIds,
        );
        // 等锁时可能刚新增了引用。此时不能依赖尚未锁住的项目授权或乱序补锁。
        const lockedRefs = await workItemProjectRefs(tx, [workItemId]);
        if (lockedRefs.some((ref) => !projectIds.includes(ref.scope_id)))
          throw new AppError(
            'OPERATION_CONFLICT',
            '工作项的项目引用已变化，请重试',
          );
        const [before] = await tx
          .select()
          .from(workRecords)
          .where(eq(workRecords.id, c.recordId))
          .for('update');
        if (!before || items[0]?.status === 'cancelled') return 'skipped';

        const [locked] = await tx
          .select({ id: a.id })
          .from(a)
          .where(own)
          .for('update');
        if (!locked || !(await autoLinkEnabled(tx, true))) return 'skipped';
        // 等待设置锁时开关可能重新打开；用锁后的快照复核建议和时间下限。
        const [assist] = await tx
          .select({
            runId: a.runId,
            suggestions: a.suggestions,
            version: a.version,
          })
          .from(a)
          .innerJoin(workRecords, eq(workRecords.id, a.recordId))
          .where(and(own, eligible(batchDate)));
        if (!assist || assist.suggestions.link?.workItem !== workItemId)
          return 'skipped';
        const reader = await currentActor(tx, before.ownerId, true);
        const linked = await resolveRecordTarget(
          tx,
          reader,
          { workItemId },
          items,
        );
        const after = await saveRecordUpdate(
          ctx,
          before,
          { workItemId: linked.workItemId },
          linked.resolvedScopeId,
          now,
        );
        await ctx.audit({
          action: 'record.autoLink',
          actingAs: 'self',
          objectType: 'work_record',
          objectId: c.recordId,
          before: { workItemId: before.workItemId, version: before.version },
          after: { workItemId: after.workItemId, version: after.version },
          reason: JSON.stringify({
            recordAssistId: c.assistId,
            runId: assist.runId,
          }),
        });
        await tx
          .update(a)
          .set({
            linkStatus: 'auto',
            respondedAt: now,
            version: assist.version + 1,
          })
          .where(own);
        return 'linked';
      },
    );
  } catch (error) {
    if (error instanceof AppError && error.code === 'INACCESSIBLE')
      return 'skipped';
    throw error;
  }
}

export async function runAutoLink(
  db: Db,
  now: Date,
  batchDate = todayInShanghai(now),
): Promise<string | null> {
  if (!(await isWorkday(db, batchDate)) || !(await autoLinkEnabled(db)))
    return null;
  let failedRows = 0;
  for (const c of await autoLinkCandidates(db, now, batchDate)) {
    try {
      await autoLinkRecord(db, now, c, batchDate);
    } catch {
      failedRows++;
      console.error('日报默认绑定失败', {
        recordId: c.recordId,
        recordAssistId: c.assistId,
      });
    }
  }
  return failedRows ? `${failedRows} 行默认绑定失败` : null;
}
