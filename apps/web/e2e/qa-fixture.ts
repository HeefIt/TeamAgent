import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../../api/src/core/db.js';
import type { buildServer } from '../../api/src/core/http.js';
import { appSettings } from '../../api/src/core/schema.js';
import { assets } from '../../api/src/modules/assets/schema.js';
import { sessions } from '../../api/src/modules/auth/schema.js';
import { tokenHash } from '../../api/src/modules/auth/service.js';
import { capabilities } from '../../api/src/modules/capabilities/schema.js';
import { users } from '../../api/src/modules/org/schema.js';
import { processQaLane } from '../../api/src/modules/qa/lane.js';
import {
  qaConversations,
  qaQuestions,
} from '../../api/src/modules/qa/schema.js';
import { workRecords } from '../../api/src/modules/records/schema.js';
import { scopeMembers, scopes } from '../../api/src/modules/scopes/schema.js';
import { workItems } from '../../api/src/modules/workitems/schema.js';
import { FakeLlm } from '../../api/tests/helpers/fakeLlm.js';
import { recordSessions } from './seed.js';

export const qaItemTitle = '虚构梧桐制样工作项';
export const qaAnswerText = '虚构结论  保留两个空格\n**原样** <em>纯文本</em>';
export const qaExcludedName = '虚构不外发项目';
export const qaHiddenExcludedName = '虚构已退出的不外发项目';

export async function seedQa(db: Db, adminId: string) {
  const userId = randomUUID();
  const projectId = randomUUID();
  const itemId = randomUUID();
  const excludedId = randomUUID();
  const hiddenExcludedId = randomUUID();
  const token = `fictional-qa-${userId}`;
  await db.transaction(async (tx) => {
    await tx.insert(users).values({
      id: userId,
      loginName: token,
      displayName: '虚构问答成员',
      mustChangePassword: false,
    });
    await tx.insert(sessions).values({
      userId,
      tokenHash: tokenHash(token),
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await tx.insert(scopes).values([
      {
        id: projectId,
        kind: 'project',
        name: '虚构梧桐项目',
        rootOwnerId: adminId,
      },
      {
        id: excludedId,
        kind: 'project',
        name: qaExcludedName,
        rootOwnerId: userId,
        externalAiAllowed: false,
      },
      {
        id: hiddenExcludedId,
        kind: 'project',
        name: qaHiddenExcludedName,
        rootOwnerId: adminId,
        externalAiAllowed: false,
      },
    ]);
    await tx.insert(scopeMembers).values([
      { userId, scopeId: projectId },
      { userId, scopeId: hiddenExcludedId },
    ]);
    await tx.insert(workItems).values({
      id: itemId,
      type: 'task',
      title: qaItemTitle,
      scopeId: projectId,
      ownerId: adminId,
    });
  });
  return { userId, projectId, itemId, hiddenExcludedId, token };
}

export type QaSeed = Awaited<ReturnType<typeof seedQa>>;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const flags = [
  'AI_QA_WEEKLY_MEETING_SKILL_ENABLED',
  'AI_QA_PROJECT_PROGRESS_SKILL_ENABLED',
  'AI_QA_RISK_CLUES_SKILL_ENABLED',
  'AI_QA_CAPABILITY_LOOKUP_SKILL_ENABLED',
  'AI_QA_ASSET_LOOKUP_SKILL_ENABLED',
];
// 仅在本地 E2E 进程内启用，API 与 FakeLlm 队列共享同一组开关。
function setSkills(count: 0 | 1 | 5) {
  process.env.AI_QA_PI_ENABLED = String(count > 0);
  for (const [i, key] of flags.entries()) process.env[key] = String(i < count);
}
export function registerQaFixture(
  api: ReturnType<typeof buildServer>,
  db: Db,
  agent: Db,
  adminId: string,
) {
  setSkills(0);
  type Step =
    | { action: 'history'; userId: string }
    | { action: 'skills'; count: 0 | 1 | 5 }
    | { action: 'sources'; userId: string; projectId: string }
    | { action: 'seed' | 'pause' | 'enable' | 'restore' }
    | { action: 'remove'; userId: string; scopeId: string }
    | { action: 'hint'; userId: string }
    | {
        action: 'run';
        mode?:
          | 'progress'
          | 'quota'
          | 'failed'
          | 'records'
          | 'asset'
          | 'capability'
          | 'unknown';
      }
    | { action: 'finish' };
  let pending: { resume: () => void; run: Promise<number> } | undefined;
  let previousSettings: { key: string; value: string }[] = [];
  const set = (key: string, value: string) =>
    db.update(appSettings).set({ value }).where(eq(appSettings.key, key));

  api.post<{ Body: Step }>('/__e2e/qa', async (request, reply) => {
    if (
      request.headers['x-teamhub-csrf'] !== '1' ||
      !request.headers.cookie
        ?.split(/;\s*/)
        .includes(`teamhub_session=${recordSessions.admin}`)
    )
      return reply.code(403).send({ ok: false });
    const step = request.body;
    switch (step.action) {
      case 'seed': {
        const member = await seedQa(db, adminId);
        previousSettings = await db
          .select({ key: appSettings.key, value: appSettings.value })
          .from(appSettings)
          .where(
            inArray(appSettings.key, [
              'ai_enabled',
              'ai_feature_qa',
              'qa_daily_token_quota',
            ]),
          );
        await set('ai_enabled', 'true');
        await set('ai_feature_qa', 'true');
        return member;
      }
      case 'pause':
      case 'enable':
        await set('ai_feature_qa', step.action === 'enable' ? 'true' : 'false');
        return { ok: true };
      case 'history':
        await db.insert(qaConversations).values(
          Array.from({ length: 51 }, (_, i) => ({
            userId: step.userId,
            title: `虚构历史第${i + 1}题`,
            lastAskedAt: new Date(Date.now() - i * 60000),
          })),
        );
        return { ok: true };
      case 'skills':
        setSkills(step.count);
        return { ok: true };
      case 'sources': {
        const { userId, projectId } = step;
        const [record] = await db
          .insert(workRecords)
          .values({
            ownerId: userId,
            scopeId: projectId,
            createdBy: userId,
            updatedBy: userId,
            workDate: '2026-12-07',
            doneText: '虚构样机完成联调，夹具待补充',
          })
          .returning({ id: workRecords.id });
        const [capability] = await db
          .insert(capabilities)
          .values({
            userId,
            name: '虚构梧桐调试',
            scopeText: '样机',
            experienceText: '虚构调试',
            independentScope: '样机调试',
            limitsText: '仅样机',
            status: 'independent',
            confirmedBy: adminId,
            confirmedAt: new Date(),
            lastVerifiedAt: new Date(),
          })
          .returning({ id: capabilities.id });
        const [asset] = await db
          .insert(assets)
          .values({
            name: '虚构梧桐检查单',
            category: '方案',
            purpose: '样机调试',
            scenarios: '样机',
            ownerId: userId,
            sourceScopeId: projectId,
            restrictionsText: '仅限虚构场景',
          })
          .returning({ id: assets.id });
        return {
          record: record?.id,
          asset: asset?.id,
          capability: capability?.id,
        };
      }
      case 'restore':
        setSkills(0);
        for (const { key, value } of previousSettings) await set(key, value);
        previousSettings = [];
        return { ok: true };
      case 'remove':
        await db
          .delete(scopeMembers)
          .where(
            and(
              eq(scopeMembers.scopeId, step.scopeId),
              eq(scopeMembers.userId, step.userId),
            ),
          );
        return { ok: true };
      case 'hint': {
        const [question] = await db
          .select({ hintScopeId: qaQuestions.hintScopeId })
          .from(qaQuestions)
          .where(eq(qaQuestions.userId, step.userId));
        return question;
      }
      case 'finish': {
        const current = pending;
        if (!current) throw new Error('缺少等待中的合成问答');
        pending = undefined;
        current.resume();
        return { processed: await current.run };
      }
      case 'run': {
        const waiting = deferred();
        const release = deferred();
        const call = (name: string, args: object) => ({
          id: randomUUID(),
          name,
          arguments: JSON.stringify(args),
        });
        const llm = new FakeLlm(
          () => new Error('合成问答只使用 chat'),
          (messages) => {
            if (step.mode === 'unknown')
              return {
                content: JSON.stringify({
                  kind: 'cannot_determine',
                  segments: [],
                  unknowns: ['缺少验收记录'],
                }),
              };
            if (
              step.mode === 'records' ||
              step.mode === 'capability' ||
              step.mode === 'asset'
            ) {
              const row = messages
                .filter((message) => message.role === 'tool')
                .at(-1);
              if (!row) {
                const tool =
                  step.mode === 'records'
                    ? call('records', {
                        action: 'list',
                        dateFrom: '2026-12-07',
                        dateTo: '2026-12-07',
                      })
                    : call('knowledge', {
                        action: step.mode === 'asset' ? 'list' : 'search',
                        q:
                          step.mode === 'asset'
                            ? '虚构梧桐检查单'
                            : '虚构梧桐调试',
                      });
                return { toolCalls: [tool] };
              }
              const source = JSON.parse(row.content).rows?.[0];
              if (!source?.id) throw new Error('缺少虚构技能引用');
              const text =
                step.mode === 'records'
                  ? '虚构样机完成联调，夹具待补充'
                  : step.mode === 'asset'
                    ? '虚构梧桐检查单'
                    : '虚构梧桐调试';
              return {
                content: JSON.stringify({
                  kind: 'answer',
                  segments: [{ text, citations: [source.id] }],
                  unknowns: [],
                }),
              };
            }
            if (step.mode === 'failed') return { content: '合成无效结果' };
            if (messages.at(-1)?.role === 'user')
              return { toolCalls: [call('search', { keyword: qaItemTitle })] };
            const results = messages.filter(
              (message) => message.role === 'tool',
            );
            const [searchResult] = results;
            const alias = JSON.parse(searchResult?.content ?? '{}').rows?.[0]
              ?.id;
            if (!alias) throw new Error('缺少合成工作项引用');
            if (results.length === 1)
              return {
                toolCalls: [
                  call('work_item', { action: 'get', id: alias }),
                  call('scope', { action: 'list' }),
                ],
              };
            return {
              content: JSON.stringify({
                kind: 'answer',
                segments: [{ text: qaAnswerText, citations: [alias] }],
                unknowns: [],
              }),
            };
          },
        );
        if (step.mode === 'progress') {
          const chat = llm.chat.bind(llm);
          llm.chat = async (messages, options) => {
            const response = await chat(messages, options);
            if (response.content !== null) {
              waiting.resolve();
              await release.promise;
            }
            return response;
          };
        }
        const run = async () => {
          const previousExternal = process.env.AI_EXTERNAL_ENABLED;
          const quota = step.mode === 'quota';
          if (quota) await set('qa_daily_token_quota', '0');
          process.env.AI_EXTERNAL_ENABLED = 'true';
          try {
            return await processQaLane(
              db,
              agent,
              llm,
              new Date(Date.now() + 1000),
            );
          } finally {
            process.env.AI_EXTERNAL_ENABLED = previousExternal;
            const priorQuota = previousSettings.find(
              ({ key }) => key === 'qa_daily_token_quota',
            );
            if (quota && priorQuota)
              await set(priorQuota.key, priorQuota.value);
          }
        };
        if (step.mode !== 'progress') return { processed: await run() };
        const processing = run();
        await Promise.race([
          waiting.promise,
          processing.then(() => {
            throw new Error('合成问答没有进入等待阶段');
          }),
        ]);
        pending = { resume: release.resolve, run: processing };
        return { ok: true };
      }
    }
  });
}
