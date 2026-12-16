# TeamHub

团队工作管理系统，用来取代现有的 OA。TypeScript 全栈，pnpm 工作区。

## 文档

- 规格：`docs/requirements/TeamHub_产品需求规格说明书_V0.9.md`。业务规则以规格为准。
- 设计：`docs/superpowers/specs/2026-11-01-teamhub-p0-design.md`；AI 部分见同目录的 `2026-11-05-ai-first-release-design.md` 和 `2026-11-15-ai-ideas-and-oa-export-design.md`。
- 计划：`docs/superpowers/plans/2026-11-02-teamhub-m0-m1.md`（M0–M1）、`docs/superpowers/plans/2026-11-05-teamhub-ma-ai.md`（AI 一期）。
- 代码约定以计划开头的 Global Constraints 为准，这里不重复。

## 数据

- 真实的 OA 导出和 AI 实验结果放在仓库外的 `D:\WorkSpace\TeamHub-data\`。不要读取、复制或引用这个目录，也不要把其中的内容写进代码、测试、样例或提交。
- 测试和样例只用手工构造的虚构数据，例如 `apps/api/tests/fixtures/oa-sample.json`。AI 相关的测试只用 `FakeLlm`。
- `.ledger/` 是会话台账（提示词、日志、核对结果），已被 git 忽略；不要改动其中与当前任务无关的文件。
- 不要提交 `.env`、密钥或令牌；`.env.example` 里只放占位值。

## 不要做

- push、部署、连接生产服务器、对生产数据库做迁移或删数据。

## 换行

- 文本文件一律用 LF（见 `.gitattributes`），Biome 和 `deploy/` 下的 shell 脚本都依赖这一点。
