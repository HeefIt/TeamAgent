import { agentDb } from './core/agent/db.js';
import { processAgentQueue } from './core/agent/queue.js';
import { createDb } from './core/db.js';
import { fixedTaskClients } from './core/fixedTaskClients.js';
import { createLlm, type LlmClient } from './core/llm.js';
import { runDueJobs } from './modules/jobs/runner.js';
import { processQaSlot, QA_LIMITS } from './modules/qa/lane.js';

const db = createDb(
  process.env.DATABASE_URL ??
    'postgres://teamhub_app:dev@localhost:54329/teamhub',
);
const agent = process.env.DATABASE_URL_AGENT ? agentDb() : undefined;
const llm = agent ? createLlm(process.env) : undefined;
const clientForKind = llm ? fixedTaskClients(process.env, llm) : undefined;
// 同一个配置快照选定驱动和传输；不能在一题中切换或因错误改用旧引擎。
const qaEnv = { ...process.env };
const qaLlm: LlmClient | undefined =
  llm && qaEnv.AI_QA_PI_ENABLED === 'true'
    ? {
        ...llm,
        async chat(messages, options) {
          const { createPiQaChat } = await import('./core/piQaChat.js');
          return createPiQaChat(qaEnv)(messages, options);
        },
      }
    : llm;
if (!agent)
  console.warn(
    '未配置 DATABASE_URL_AGENT，AI 队列已停用；常规定时任务继续运行',
  );
let active: Promise<void> | undefined;
let agentActive: Promise<number | undefined> | undefined;
const qaActive = new Set<Promise<number | undefined>>();
const stop = new AbortController();
function tick() {
  if (stop.signal.aborted || active) return;
  active = runDueJobs(db, new Date())
    .catch(() => {
      console.error('定时任务状态保存失败，请检查数据库和任务管理页');
    })
    .finally(() => {
      active = undefined;
    });
}
function agentTick() {
  if (stop.signal.aborted || agentActive || !agent || !llm) return;
  agentActive = processAgentQueue(
    db,
    agent,
    llm,
    new Date(),
    stop.signal,
    clientForKind,
  )
    .catch(() => {
      console.error('AI 任务状态保存失败，请检查数据库和运行记录');
      return undefined;
    })
    .finally(() => {
      agentActive = undefined;
    });
}
function qaTick() {
  if (stop.signal.aborted || !agent || !qaLlm) return;
  const now = new Date();
  while (qaActive.size < QA_LIMITS.concurrency) {
    const slot = processQaSlot(db, agent, qaLlm, now, stop.signal, qaEnv)
      .catch(() => {
        console.error('问答任务状态保存失败，请检查数据库和运行记录');
        return undefined;
      })
      .finally(() => {
        qaActive.delete(slot);
      });
    qaActive.add(slot);
  }
}
const timer = setInterval(tick, 60_000);
const agentTimer = agent ? setInterval(agentTick, 5_000) : undefined;
const qaTimer = agent ? setInterval(qaTick, 5_000) : undefined;
tick();
agentTick();
qaTick();
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    if (stop.signal.aborted) return;
    stop.abort();
    clearInterval(timer);
    if (agentTimer) clearInterval(agentTimer);
    if (qaTimer) clearInterval(qaTimer);
    void (async () => {
      await Promise.all([active, agentActive, ...qaActive]);
      await Promise.all([db.$client.end(), agent?.$client.end()]);
    })().catch(() => {
      process.exitCode = 1;
    });
  });
}
