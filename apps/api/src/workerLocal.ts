import { fixedTaskPiFlags } from './core/fixedTaskClients.js';

// 本机命令默认用 PI；部署入口仍是 worker.ts。只切驱动，不修改模型外发或业务开关。
for (const flag of [...Object.values(fixedTaskPiFlags), 'AI_QA_PI_ENABLED']) {
  process.env[flag] ??= 'true';
}
process.env.OPENAI_LOG = 'off';
// Worker 在模块求值时读取环境；必须等本机默认值设置完再启动。
await import('./worker.js');
