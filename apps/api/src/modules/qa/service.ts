import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { aiEnabled, externalExcludedScopeIds } from '../../core/agent/flags.js';
import { enqueueAgentJob } from '../../core/agent/queue.js';
import { agentJobs } from '../../core/agent/schema.js';
import { type Actor, authorize } from '../../core/authz.js';
import { runCommand } from '../../core/command.js';
import type { Db, Queryable, Tx } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { normalizedUuid } from '../../core/uuid.js';
import { currentActor } from '../aiSummary/shared.js';
import { userRoles } from '../auth/schema.js';
import { inaccessible, permits } from '../changes/access.js';
import { adminOnly } from '../org/rules.js';
import { users } from '../org/schema.js';
import { canReadScope } from '../scopes/rules.js';
import { scopes } from '../scopes/schema.js';
import {
  checkAnswer,
  readSnapshot,
  snapshotSources,
  visibleAnswer,
} from './answer.js';
import {
  qaAnswers,
  qaConversations,
  qaQuestions,
  qaShares,
  qaSteps,
} from './schema.js';

import { qaSkills, selectQuestionSkill } from './skills/registry.js';

export async function listSkills(q: Queryable) {
  return {
    items: (await aiEnabled(q, 'qa')) ? qaSkills.catalog(process.env) : [],
  };
}

export const askInput = z.strictObject({
  conversationId: normalizedUuid.optional(),
  text: z
    .string()
    .trim()
    .min(1)
    .refine((text) => Array.from(text).length <= 2000, '问题不能超过 2000 字'),
  skillId: z.string().min(1).max(64).optional(),
  hintScopeId: normalizedUuid.optional(),
  channel: z.literal('web').optional(),
});

async function ownedConversation(
  q: Queryable,
  actor: Actor,
  id: string,
  forUpdate = false,
) {
  const query = q
    .select({ id: qaConversations.id, title: qaConversations.title })
    .from(qaConversations)
    .where(
      and(eq(qaConversations.id, id), eq(qaConversations.userId, actor.userId)),
    );
  const [row] = await (forUpdate ? query.for('update') : query);
  if (!row) inaccessible();
  return row;
}

export async function ask(
  db: Db,
  actor: Actor,
  input: z.input<typeof askInput>,
  key?: string,
) {
  const parsed = askInput.safeParse(input);
  if (!parsed.success) throw new AppError('VALIDATION', '提问内容无效');
  const { conversationId, text, channel } = parsed.data;
  return runCommand(
    db,
    { name: 'qa.ask', actor, input: parsed.data, key },
    async (c) => {
      const { tx } = c;
      const [user] = await tx
        .select({ status: users.status })
        .from(users)
        .where(eq(users.id, actor.userId))
        .for('update');
      if (user?.status !== 'active')
        throw new AppError('UNAUTHENTICATED', '请重新登录');
      if (!(await aiEnabled(tx, 'qa')))
        throw new AppError('VALIDATION', '问答已暂停');
      if (conversationId)
        await ownedConversation(tx, actor, conversationId, true);
      const [pending] = await tx
        .select({ id: agentJobs.id })
        .from(agentJobs)
        .where(
          and(
            eq(agentJobs.feature, 'qa'),
            eq(agentJobs.initiatorId, actor.userId),
            inArray(agentJobs.status, ['queued', 'running']),
          ),
        )
        .limit(1);
      if (pending) throw new AppError('OPERATION_CONFLICT', '已有问题正在处理');

      let hintScopeId = parsed.data.hintScopeId ?? null;
      if (hintScopeId) {
        const [scope] = await tx
          .select({ id: scopes.id })
          .from(scopes)
          .where(eq(scopes.id, hintScopeId));
        if (
          !scope ||
          !(await permits(
            tx,
            await currentActor(tx, actor.userId),
            canReadScope(scope.id),
          ))
        )
          hintScopeId = null;
      }
      const selection = selectQuestionSkill(
        text,
        process.env,
        parsed.data.skillId,
      );
      const askedAt = new Date();
      let id = conversationId;
      if (id) {
        await tx
          .update(qaConversations)
          .set({ lastAskedAt: askedAt })
          .where(eq(qaConversations.id, id));
      } else {
        const [row] = await tx
          .insert(qaConversations)
          .values({
            userId: actor.userId,
            title: Array.from(text).slice(0, 40).join(''),
            channel,
            lastAskedAt: askedAt,
          })
          .returning({ id: qaConversations.id });
        if (!row) throw new Error('问答会话创建失败');
        id = row.id;
      }
      const [question] = await tx
        .insert(qaQuestions)
        .values({
          userId: actor.userId,
          conversationId: id,
          text,
          ...selection,
          askedAt,
          hintScopeId,
        })
        .returning({ questionId: qaQuestions.id });
      if (!question) throw new Error('问题创建失败');
      const { questionId } = question;
      const { jobId } = await enqueueAgentJob(c, {
        feature: 'qa',
        kind: 'qa_answer',
        params: { questionId },
      });
      await tx
        .update(qaQuestions)
        .set({ jobId })
        .where(eq(qaQuestions.id, questionId));
      const result = { conversationId: id, questionId };
      await c.audit({
        action: 'qa.ask',
        actingAs: 'self',
        objectType: 'qa_question',
        objectId: questionId,
        before: null,
        after: {
          ...result,
          hintScopeKept: hintScopeId !== null,
          ...(selection && {
            skillId: selection.skillId,
            skillVersion: selection.skillVersion,
          }),
        },
      });
      return result;
    },
  );
}

export async function listConversations(
  q: Queryable,
  actor: Actor,
  input: { cursor?: string },
) {
  const rows = await q
    .select({
      id: qaConversations.id,
      title: qaConversations.title,
      lastAskedAt: qaConversations.lastAskedAt,
    })
    .from(qaConversations)
    .where(
      and(
        eq(qaConversations.userId, actor.userId),
        input.cursor
          ? sql`(${qaConversations.lastAskedAt}, ${qaConversations.id}) < (
          select last_asked_at, id from ${qaConversations} where id = ${input.cursor} and user_id = ${actor.userId})`
          : undefined,
      ),
    )
    .orderBy(desc(qaConversations.lastAskedAt), desc(qaConversations.id))
    .limit(51);
  const items = rows
    .slice(0, 50)
    .map((r) => ({ ...r, lastAskedAt: r.lastAskedAt.toISOString() }));
  return {
    items,
    nextCursor: rows.length > 50 ? (items.at(-1)?.id ?? null) : null,
  };
}

type Question = {
  id: string;
  text: string;
  askedAt: string;
  skill: { id: string; version: string } | null;
  status: 'queued' | 'running' | 'done' | 'failed';
  progress: { tool: string; resultCount: number }[];
  answer: Awaited<ReturnType<typeof visibleAnswer>> | null;
  shared: boolean;
};

async function readProgress(tx: Tx, rows: { runId: string | null }[]) {
  const runIds = rows.flatMap((r) => (r.runId ? [r.runId] : []));
  const progress = new Map<string, Question['progress']>();
  if (runIds.length) {
    const steps = await tx
      .select({
        runId: qaSteps.runId,
        tool: qaSteps.tool,
        resultCount: qaSteps.resultCount,
      })
      .from(qaSteps)
      .where(inArray(qaSteps.runId, runIds))
      .orderBy(qaSteps.runId, qaSteps.stepNo);
    for (const { runId, ...step } of steps) {
      const list = progress.get(runId) ?? [];
      list.push(step);
      progress.set(runId, list);
    }
  }
  return progress;
}

export function questionStatus(
  q: Queryable,
  actor: Actor,
  input: { conversationId: string },
) {
  return readSnapshot(q, async (tx) => {
    await ownedConversation(tx, actor, input.conversationId);
    const rows = await tx
      .select({
        id: qaQuestions.id,
        status: agentJobs.status,
        runId: agentJobs.runId,
      })
      .from(qaQuestions)
      .innerJoin(agentJobs, eq(agentJobs.id, qaQuestions.jobId))
      .where(
        and(
          eq(qaQuestions.conversationId, input.conversationId),
          inArray(agentJobs.status, ['queued', 'running']),
        ),
      )
      .orderBy(qaQuestions.askedAt, qaQuestions.id);
    const progress = await readProgress(tx, rows);
    return rows.map(({ id, status, runId }) => ({
      id,
      status: status === 'running' ? ('running' as const) : ('queued' as const),
      progress: runId ? (progress.get(runId) ?? []) : [],
    }));
  });
}

export function getConversation(
  q: Queryable,
  actor: Actor,
  input: { id: string },
) {
  return readSnapshot(q, async (tx) => {
    const conversation = await ownedConversation(tx, actor, input.id);
    const rows = await tx
      .select({
        id: qaQuestions.id,
        text: qaQuestions.text,
        skillId: qaQuestions.skillId,
        skillVersion: qaQuestions.skillVersion,
        askedAt: qaQuestions.askedAt,
        jobStatus: agentJobs.status,
        runId: agentJobs.runId,
        answer: qaAnswers,
        sharedId: qaShares.questionId,
      })
      .from(qaQuestions)
      .leftJoin(agentJobs, eq(agentJobs.id, qaQuestions.jobId))
      .leftJoin(qaAnswers, eq(qaAnswers.questionId, qaQuestions.id))
      .leftJoin(qaShares, eq(qaShares.questionId, qaQuestions.id))
      .where(eq(qaQuestions.conversationId, conversation.id))
      .orderBy(asc(qaQuestions.askedAt), asc(qaQuestions.id));
    const progress = await readProgress(tx, rows);
    const cachedSource = snapshotSources(tx);
    const questions: Question[] = [];
    for (const row of rows) {
      questions.push({
        id: row.id,
        text: row.text,
        skill:
          row.skillId && row.skillVersion
            ? { id: row.skillId, version: row.skillVersion }
            : null,
        askedAt: row.askedAt.toISOString(),
        status: row.answer
          ? 'done'
          : row.jobStatus === 'failed' || row.jobStatus === 'running'
            ? row.jobStatus
            : 'queued',
        progress: row.runId ? (progress.get(row.runId) ?? []) : [],
        answer: row.answer
          ? await visibleAnswer(tx, actor, row.answer, undefined, cachedSource)
          : null,
        shared: row.sharedId !== null,
      });
    }
    return { ...conversation, questions };
  });
}

export function followUpContext(
  q: Queryable,
  asker: Actor,
  conversationId: string,
  beforeQuestionId: string,
  onUsedAnswer?: (
    basis: Pick<
      typeof qaAnswers.$inferSelect,
      'questionId' | 'sourceIds' | 'notices'
    >,
  ) => void,
): Promise<{ question: string; answer: string }[]> {
  return readSnapshot(q, async (tx) => {
    await ownedConversation(tx, asker, conversationId);
    const rows = await tx
      .select({
        question: sql<string>`coalesce(${qaQuestions.skillQuery}, ${qaQuestions.text})`,
        answer: qaAnswers,
      })
      .from(qaQuestions)
      .innerJoin(qaAnswers, eq(qaAnswers.questionId, qaQuestions.id))
      .where(
        and(
          eq(qaQuestions.conversationId, conversationId),
          sql`(${qaQuestions.askedAt}, ${qaQuestions.id}) < (
          select asked_at, id from ${qaQuestions} where id = ${beforeQuestionId} and conversation_id = ${conversationId})`,
        ),
      )
      .orderBy(desc(qaQuestions.askedAt), desc(qaQuestions.id))
      .limit(10);
    const turns = [];
    const excluded = await externalExcludedScopeIds(tx);
    const cachedSource = snapshotSources(tx);
    for (const row of rows.reverse()) {
      const { visible, allReadable, checkedSourceIds } = await checkAnswer(
        tx,
        asker,
        row.answer,
        excluded,
        cachedSource,
      );
      if (!allReadable) continue;
      const answer = [
        ...visible.segments.flatMap((s) => ('text' in s ? [s.text] : [])),
        ...visible.unknowns,
      ].join('\n');
      onUsedAnswer?.({
        questionId: row.answer.questionId,
        sourceIds: checkedSourceIds,
        notices: row.answer.notices,
      });
      turns.push({ question: row.question, answer });
    }
    return turns;
  });
}

export const shareInput = z.strictObject({
  questionId: normalizedUuid,
  note: z
    .string()
    .trim()
    .refine((note) => Array.from(note).length <= 500, '说明不能超过 500 字')
    .optional(),
});

async function lockAnsweredQuestion(tx: Tx, actor: Actor, questionId: string) {
  const [row] = await tx
    .select({ kind: qaAnswers.kind })
    .from(qaQuestions)
    .leftJoin(qaAnswers, eq(qaAnswers.questionId, qaQuestions.id))
    .where(
      and(eq(qaQuestions.id, questionId), eq(qaQuestions.userId, actor.userId)),
    )
    .for('update', { of: qaQuestions });
  if (!row) inaccessible();
  if (!row.kind) throw new AppError('INVALID_STATE', '问题尚无回答');
  return row.kind;
}

export function share(
  db: Db,
  actor: Actor,
  input: z.input<typeof shareInput>,
  key?: string,
) {
  const parsed = shareInput.safeParse(input);
  if (!parsed.success)
    throw new AppError('VALIDATION', '反馈说明或问题编号无效');
  const { questionId } = parsed.data;
  const note = parsed.data.note || null;
  return runCommand(
    db,
    { name: 'qa.share', actor, input: { questionId, note }, key },
    async (c) => {
      const kind = await lockAnsweredQuestion(c.tx, actor, questionId);
      if (kind === 'failed' || kind === 'quota_exhausted')
        throw new AppError('INVALID_STATE', '该回答无法交给管理员');
      const match = eq(qaShares.questionId, questionId);
      const [prior] = await c.tx
        .select({ note: qaShares.note })
        .from(qaShares)
        .where(match);
      if (prior?.note === note) return { questionId };
      if (prior) {
        await c.tx
          .update(qaShares)
          .set({ note, reviewedAt: null, reviewedBy: null })
          .where(match);
      } else {
        await c.tx.insert(qaShares).values({ questionId, note });
      }
      const admins = await c.tx
        .select({ recipientId: users.id })
        .from(userRoles)
        .innerJoin(users, eq(users.id, userRoles.userId))
        .where(and(eq(users.status, 'active'), eq(userRoles.role, 'admin')))
        .orderBy(users.id)
        .for('share');
      const dedupeKey = `qa_share:${questionId}:${randomUUID()}`;
      await c.notify(
        admins.map(({ recipientId }) => ({
          recipientId,
          kind: 'qa_share',
          objectType: 'qa_share',
          objectId: questionId,
          title: '有一条新的问答反馈',
          dedupeKey,
        })),
      );
      await c.audit({
        action: 'qa.share',
        actingAs: 'self',
        objectType: 'qa_share',
        objectId: questionId,
        before: prior ? { questionId, hasNote: prior.note !== null } : null,
        after: { questionId, hasNote: note !== null },
      });
      return { questionId };
    },
  );
}

export function unshare(
  db: Db,
  actor: Actor,
  input: { questionId: string },
  key?: string,
) {
  const { questionId } = input;
  return runCommand(
    db,
    { name: 'qa.unshare', actor, input, key },
    async (c) => {
      await lockAnsweredQuestion(c.tx, actor, questionId);
      const [prior] = await c.tx
        .delete(qaShares)
        .where(eq(qaShares.questionId, questionId))
        .returning({ hasNote: isNotNull(qaShares.note) });
      if (!prior) inaccessible();
      await c.audit({
        action: 'qa.unshare',
        actingAs: 'self',
        objectType: 'qa_share',
        objectId: questionId,
        before: { questionId, hasNote: prior.hasNote },
        after: null,
      });
      return { questionId };
    },
  );
}

async function authorizeFeedback(q: Queryable, actor: Actor) {
  // 请求中的角色已过两步验证门禁，本次请求不能借用随后授予的管理员身份。
  await authorize(q, actor, adminOnly);
  return authorize(q, await currentActor(q, actor.userId), adminOnly);
}

// 游标保留数据库的微秒精度，即使上一页末条被撤回，也可直接按原排序位置继续。
const sharedTimestamp = sql<string>`to_char(${qaShares.sharedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export function listShared(
  q: Queryable,
  actor: Actor,
  input: { cursor?: { sharedAt: string; questionId: string } },
) {
  return readSnapshot(q, async (tx) => {
    await authorizeFeedback(tx, actor);
    const rows = await tx
      .select({
        questionId: qaShares.questionId,
        askerName: users.displayName,
        askedAt: qaQuestions.askedAt,
        sharedAt: sharedTimestamp,
        reviewed: isNotNull(qaShares.reviewedAt).mapWith(Boolean),
      })
      .from(qaShares)
      .innerJoin(qaQuestions, eq(qaQuestions.id, qaShares.questionId))
      .innerJoin(users, eq(users.id, qaQuestions.userId))
      .where(
        input.cursor
          ? sql`(${qaShares.sharedAt}, ${qaShares.questionId}) < (${input.cursor.sharedAt}::timestamptz, ${input.cursor.questionId}::uuid)`
          : undefined,
      )
      .orderBy(desc(qaShares.sharedAt), desc(qaShares.questionId))
      .limit(51);
    const items = rows.slice(0, 50).map((r) => ({
      ...r,
      askedAt: r.askedAt.toISOString(),
    }));
    const last = items.at(-1);
    return {
      items,
      nextCursor:
        rows.length > 50 && last
          ? { sharedAt: last.sharedAt, questionId: last.questionId }
          : null,
    };
  });
}

export function getShared(
  q: Queryable,
  actor: Actor,
  input: { questionId: string },
) {
  return readSnapshot(q, async (tx) => {
    await authorizeFeedback(tx, actor);
    const [row] = await tx
      .select({
        questionId: qaQuestions.id,
        text: qaQuestions.text,
        answer: qaAnswers,
        note: qaShares.note,
        sharedAt: sharedTimestamp,
        reviewed: isNotNull(qaShares.reviewedAt).mapWith(Boolean),
      })
      .from(qaShares)
      .innerJoin(qaQuestions, eq(qaQuestions.id, qaShares.questionId))
      .innerJoin(qaAnswers, eq(qaAnswers.questionId, qaShares.questionId))
      .where(eq(qaShares.questionId, input.questionId));
    if (!row) inaccessible();
    return {
      ...row,
      answer: await visibleAnswer(tx, actor, row.answer),
    };
  });
}

export function markReviewed(
  db: Db,
  actor: Actor,
  input: { questionId: string },
  key?: string,
) {
  const { questionId } = input;
  return runCommand(
    db,
    {
      name: 'qa.markReviewed',
      actor,
      input,
      key,
      authorizeReplay: async (tx) => {
        await authorizeFeedback(tx, actor);
      },
    },
    async (c) => {
      const actingAs = await authorizeFeedback(c.tx, actor);
      const match = eq(qaShares.questionId, questionId);
      const [row] = await c.tx
        .select({ reviewedBy: qaShares.reviewedBy })
        .from(qaShares)
        .where(match)
        .for('update');
      if (!row) inaccessible();
      if (!row.reviewedBy) {
        await c.tx
          .update(qaShares)
          .set({ reviewedAt: new Date(), reviewedBy: actor.userId })
          .where(match);
        await c.audit({
          action: 'qa.markReviewed',
          actingAs,
          objectType: 'qa_share',
          objectId: questionId,
          before: { questionId, reviewedBy: null },
          after: { questionId, reviewedBy: actor.userId },
        });
      }
      return { questionId };
    },
  );
}
