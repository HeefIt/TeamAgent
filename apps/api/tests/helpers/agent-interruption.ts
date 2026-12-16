// 仅由中断集成测试启动；使用该测试独占数据库和 FakeLlm。
import { z } from 'zod';
import { agentDb } from '../../src/core/agent/db.js';
import {
  processAgentQueue,
  registerAgentJobKind,
} from '../../src/core/agent/queue.js';
import { createDb } from '../../src/core/db.js';
import { FakeLlm } from './fakeLlm.js';

const db = createDb(process.env.TEST_APP_URL ?? '');
const agent = agentDb(process.env.TEST_AGENT_URL);
async function waitForKill(): Promise<never> {
  process.send?.('ready');
  return new Promise<never>(() => {});
}
const fake = new FakeLlm(() => '{"items":[]}');
if (process.env.TEST_STAGE === 'model') {
  fake.complete = async () => waitForKill();
}
registerAgentJobKind('interruption-fixture', () => ({
  feature: 'daily_summary',
  name: 'interruption-fixture',
  promptVersion: 'v1',
  instructions: 'JSON',
  load: async () => ({ data: null, sourceIds: [], excludedScopeCount: 0 }),
  schema: z.object({ items: z.array(z.string()) }),
  citationsOf: () => [],
  stripCitations: (out) => out,
  async save(c) {
    await c.audit({
      action: 'interruption.save',
      objectType: 'agent_run',
      objectId: c.runId,
      after: { saved: true },
    });
    await c.notify([
      {
        recipientId: process.env.TEST_ACTOR_ID ?? '',
        kind: 'fixture',
        title: '虚构通知',
        objectType: 'agent_run',
        objectId: c.runId,
        dedupeKey: c.runId,
      },
    ]);
    await waitForKill();
  },
}));
await processAgentQueue(db, agent, fake, new Date());
