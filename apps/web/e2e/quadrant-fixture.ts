import { eq } from 'drizzle-orm';
import { runAgentTask } from '../../api/src/core/agent/run.js';
import type { Db } from '../../api/src/core/db.js';
import { appSettings } from '../../api/src/core/schema.js';
import { sessions } from '../../api/src/modules/auth/schema.js';
import { tokenHash } from '../../api/src/modules/auth/service.js';
import { users } from '../../api/src/modules/org/schema.js';
import { nextDayDef } from '../../api/src/modules/quadrant/nextDay.js';
import { scopes } from '../../api/src/modules/scopes/schema.js';
import { workItems } from '../../api/src/modules/workitems/schema.js';
import { FakeLlm } from '../../api/tests/helpers/fakeLlm.js';

export const quadrantFixture = {
  session: 'fictional-quadrant-owner-session',
  date: '2026-11-01',
  title: '虚构 AI 象限任务',
};

export async function seedQuadrant(db: Db, agent: Db) {
  const { date, title, session } = quadrantFixture;
  const [user] = await db
    .insert(users)
    .values({
      loginName: 'fictional-quadrant-owner',
      displayName: '虚构四象限成员',
      mustChangePassword: false,
    })
    .returning({ id: users.id });
  if (!user) throw new Error('未创建四象限测试成员');
  await db.insert(sessions).values({
    userId: user.id,
    tokenHash: tokenHash(session),
    expiresAt: new Date(Date.now() + 86400000),
  });
  const [scope] = await db
    .insert(scopes)
    .values({
      name: '虚构 AI 象限项目',
      kind: 'project',
      rootOwnerId: user.id,
    })
    .returning({ id: scopes.id });
  if (!scope) throw new Error('未创建四象限测试项目');
  const [task] = await db
    .insert(workItems)
    .values({
      scopeId: scope.id,
      type: 'task',
      title,
      ownerId: user.id,
    })
    .returning({ id: workItems.id });
  if (!task) throw new Error('未创建四象限测试任务');
  const flag = eq(appSettings.key, 'ai_enabled');
  const [prior] = await db
    .select({ value: appSettings.value })
    .from(appSettings)
    .where(flag);
  if (!prior) throw new Error('缺少 AI 设置');
  const previousExternal = process.env.AI_EXTERNAL_ENABLED;
  try {
    await db.update(appSettings).set({ value: 'true' }).where(flag);
    process.env.AI_EXTERNAL_ENABLED = 'true';
    const llm = new FakeLlm(() =>
      JSON.stringify({
        items: [
          {
            workItemId: 'r1',
            quadrant: 'important',
            reason: '虚构建议理由',
            order: 1,
            prep: false,
          },
        ],
      }),
    );
    const result = await runAgentTask(
      db,
      agent,
      llm,
      nextDayDef(user.id, date),
      {
        initiatorId: user.id,
        params: { userId: user.id, forDate: date },
      },
    );
    if (result.status !== 'succeeded') throw new Error('未生成四象限测试建议');
  } finally {
    if (previousExternal === undefined) delete process.env.AI_EXTERNAL_ENABLED;
    else process.env.AI_EXTERNAL_ENABLED = previousExternal;
    await db.update(appSettings).set({ value: prior.value }).where(flag);
  }
}
