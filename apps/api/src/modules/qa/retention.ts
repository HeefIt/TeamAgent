import { eq, inArray, lt, lte, notExists, or, sql } from 'drizzle-orm';
import { runCommand } from '../../core/command.js';
import type { Db } from '../../core/db.js';
import { systemActor } from '../jobs/reminders.js';
import { riskAnalyses } from '../riskAssist/schema.js';
import { qaConversations, qaQuestions } from './schema.js';

export function purgeExpiredQa(
  db: Db,
  now: Date,
): Promise<{ questions: number; conversations: number }> {
  const cutoff = new Date(now.getTime() - 30 * 86400_000);
  return runCommand(
    db,
    {
      name: 'job.qa_retention',
      actor: systemActor,
      actorType: 'system',
      input: { now },
    },
    async (c) => {
      const { tx } = c;
      const expired = lte(qaQuestions.askedAt, cutoff);
      const sameConversation = eq(
        qaQuestions.conversationId,
        qaConversations.id,
      );
      const empty = notExists(
        tx
          .select({ id: qaQuestions.id })
          .from(qaQuestions)
          .where(sameConversation),
      );
      // 和追问锁定同一会话。等待正在写入的追问提交后，再判断会话是否已空。
      const affected = await tx
        .select({ id: qaConversations.id })
        .from(qaConversations)
        .where(
          or(
            empty,
            inArray(
              qaConversations.id,
              tx
                .select({ id: qaQuestions.conversationId })
                .from(qaQuestions)
                .where(expired),
            ),
          ),
        )
        .orderBy(qaConversations.id)
        .for('update');
      const questions = await tx.delete(qaQuestions).where(expired);
      const conversations = await tx.delete(qaConversations).where(empty);
      if (affected.length) {
        // 旧标题含首问的前 40 字；还有追问时，改用最早保留的问题。
        await tx
          .update(qaConversations)
          .set({
            title: sql`(
        select left(${qaQuestions.text}, 40) from ${qaQuestions} where ${sameConversation}
        order by ${qaQuestions.askedAt}, ${qaQuestions.id} limit 1)`,
          })
          .where(
            sql`${qaConversations.id} = any(${sql.param(affected.map((row) => row.id))}::uuid[])`,
          );
      }
      const counts = {
        questions: questions.rowCount ?? 0,
        conversations: conversations.rowCount ?? 0,
      };
      await c.audit({
        action: 'job.qa_retention',
        objectType: 'qa_retention',
        objectId: systemActor.userId,
        actingAs: 'self',
        before: null,
        after: counts,
      });
      return counts;
    },
  );
}

export function purgeExpiredRiskAnalyses(db: Db, now: Date) {
  const cutoff = new Date(now.getTime() - 30 * 86400_000);
  return runCommand(
    db,
    {
      name: 'job.risk_analysis_retention',
      actor: systemActor,
      actorType: 'system',
      input: { now },
    },
    async (c) => {
      const result = await c.tx
        .delete(riskAnalyses)
        .where(lt(riskAnalyses.createdAt, cutoff));
      const counts = { deleted: result.rowCount ?? 0 };
      await c.audit({
        action: 'job.risk_analysis_retention',
        objectType: 'risk_analysis_retention',
        objectId: systemActor.userId,
        actingAs: 'self',
        before: null,
        after: counts,
      });
      return counts;
    },
  );
}
