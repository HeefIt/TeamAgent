import { and, eq, sql } from 'drizzle-orm';
import { agentJobs, agentRuns } from '../../api/src/core/agent/schema.js';
import type { Db } from '../../api/src/core/db.js';
import type { buildServer } from '../../api/src/core/http.js';
import { sessions } from '../../api/src/modules/auth/schema.js';
import { tokenHash } from '../../api/src/modules/auth/service.js';
import { users } from '../../api/src/modules/org/schema.js';
import { autoLinkRecord } from '../../api/src/modules/recordAssist/autoLink.js';
import {
  type RecordAssistSuggestions,
  recordAssists,
} from '../../api/src/modules/recordAssist/schema.js';
import { workRecords } from '../../api/src/modules/records/schema.js';
import { recordSessions } from './seed.js';

export const recordAssistSession = 'fictional-record-assist-member-session';

export async function seedRecordAssistMember(db: Db) {
  const [member] = await db
    .insert(users)
    .values({
      loginName: 'fictional-record-assist-member',
      displayName: '虚构提醒员成员',
      mustChangePassword: false,
    })
    .returning({ id: users.id });
  if (!member) throw new Error('缺少虚构提醒员成员');
  await db.insert(sessions).values({
    userId: member.id,
    tokenHash: tokenHash(recordAssistSession),
    expiresAt: new Date(Date.now() + 86_400_000),
  });
}

type Seed = {
  recordId: string;
  recordVersion?: number;
  status?: 'queued' | 'running' | 'failed' | 'done';
  suggestions?: RecordAssistSuggestions;
  autoLink?: true;
};

export function registerRecordAssistFixture(
  api: ReturnType<typeof buildServer>,
  app: Db,
  agent: Db,
) {
  api.post<{ Body: Seed }>('/__e2e/record-assist', async (request, reply) => {
    if (
      request.headers['x-teamhub-csrf'] !== '1' ||
      !request.headers.cookie
        ?.split(/;\s*/)
        .includes(`teamhub_session=${recordSessions.admin}`)
    )
      return reply.code(403).send({ ok: false });
    const {
      recordId,
      recordVersion = 1,
      status,
      suggestions,
      autoLink,
    } = request.body;
    const [record] = await app
      .select({ ownerId: workRecords.ownerId })
      .from(workRecords)
      .where(eq(workRecords.id, recordId));
    if (!record) return reply.code(404).send({ ok: false });
    const where = and(
      eq(agentJobs.kind, 'ai_record_assist'),
      sql`${agentJobs.params}->>'recordId' = ${recordId}`,
    );
    const assistId = await agent.transaction(async (tx) => {
      if (status) {
        const updated = await tx
          .update(agentJobs)
          .set({ status })
          .where(
            and(
              where,
              sql`${agentJobs.params}->>'recordVersion' = ${String(recordVersion)}`,
            ),
          )
          .returning({ id: agentJobs.id });
        if (!updated.length)
          await tx.insert(agentJobs).values({
            feature: 'record_assist',
            kind: 'ai_record_assist',
            params: { recordId, recordVersion },
            initiatorId: record.ownerId,
            status,
          });
      }
      if (suggestions) {
        const [run] = await tx
          .insert(agentRuns)
          .values({
            feature: 'record_assist',
            taskName: 'ai_record_assist',
            initiatorId: record.ownerId,
            params: { recordId, recordVersion },
            promptVersion: 'fictional-e2e',
            status: 'succeeded',
          })
          .returning({ id: agentRuns.id });
        if (!run) throw new Error('缺少虚构提醒员运行');
        const [assist] = await tx
          .insert(recordAssists)
          .values({
            recordId,
            recordVersion,
            runId: run.id,
            userId: record.ownerId,
            suggestions,
            linkStatus: suggestions.link ? 'pending' : null,
            newTaskStatus: suggestions.newTask ? 'pending' : null,
            blockerStatus: suggestions.blocker ? 'pending' : null,
            dependencyStatus: suggestions.blocker?.blockingWorkItem
              ? 'pending'
              : null,
          })
          .returning({ id: recordAssists.id });
        return assist?.id;
      }
    });
    if (autoLink) {
      // 用次日的批次时间运行真实系统命令，测试夹具只负责植入待处理建议。
      const tomorrow = new Date(Date.now() + 86_400_000);
      if (
        !assistId ||
        (await autoLinkRecord(app, tomorrow, { recordId, assistId })) !==
          'linked'
      )
        throw new Error('虚构日报默认绑定失败');
    }
    const jobs = await app
      .select({ status: agentJobs.status })
      .from(agentJobs)
      .where(where);
    return { jobs };
  });
}
