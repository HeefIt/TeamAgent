# 杭州 11-21 回报小批次 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal：** 处理杭州 2026-11-21 部署影子模式时带回的 8 条开发问题（`.ledger/ops/status.md`「开发」一节），让真实样例评测能在服务器上按文档跑、人工标注能回看来源，并补齐导入和部署文档里的坑。

**Architecture：** 四个任务。评测演练（`dryRun`）不再受 AI 总开关和功能开关限制，只受外发护栏约束，并在输出旁写一份「别名 → 来源」对照表；`deploy/Dockerfile.api` 加一个 `eval` 构建目标，`deploy/compose.yml` 加两个 `tools` 档的一次性服务（`eval`、`cli`），都不占 API 的固定 IP；运行记录把「尚未结束」和「失败」分开；映射文件里写了 `isSynthetic: true` 却没加 `--synthetic` 时直接报错。

**Tech Stack：** 同 MA（TypeScript、Fastify + tRPC、Drizzle、PostgreSQL 17、React、Vitest、Playwright、Docker Compose）。不引入新依赖。

**Spec：** 没有单独的设计文档。问题来源是 `D:\server-ops\cn-hangzhou\docs\release-records\2026-11-21-teamhub-shadow-import-ai-step1.md` 第 136 行起的「带回开发」一节，摘要见 `.ledger/ops/status.md`。业务规则仍以规格 `docs/requirements/TeamHub_产品需求规格说明书_V0.9.md` 和 MA 计划的 Global Constraints 为准。

## Global Constraints

- M1、MA 计划的 Global Constraints 全部适用（中文界面和文档、`runCommand`、`authorize` 一处放行、`INACCESSIBLE`、不按人排名、测试只用虚构数据和 `FakeLlm`）。
- 不碰生产：不部署、不连服务器、不对生产库迁移。`deploy/` 下的改动只在本地用 `docker compose config` 和本地构建验证。
- 评测产出只写进已被 git 忽略的 `data/evals/`；对照表里只放 ID、类型和短标签（标题、姓名、日期），不放日报正文。
- AI 功能开关的默认值**不改**（用户 2026-11-22 定：保持默认开，只补文档）。
- `dryRun` 只能由评测工具发起；队列、HTTP 过程都不能让一次运行变成 `dryRun`。
- 每周导入现在用的是 `D:\server-ops\cn-hangzhou\scripts\teamhub\oa-import.sh`（仓库外），它跑的是 `run --rm ... api`。本计划不改仓库外的文件；`cli` 服务上线后由杭州会话改脚本，计划只在文档里写明新用法。
- 文本文件一律 LF；`deploy/` 下的 shell 脚本依赖这一点。

## Review Focus

1. **演练放开总开关之后，正式运行仍被总开关挡住：** 只有 `dryRun` 跳过 `ai_enabled` 和功能开关；外发护栏（`AI_EXTERNAL_ENABLED`、真实数据锁、项目外发设置）对演练照常生效。测试在 Task 1。
2. **队列任务的参数里带了 `dryRun`：** 队列领取的任务一律按正式运行处理，参数里的字段不能把它变成演练。测试在 Task 1。
3. **一次性容器和运行中的 API 同时存在：** `cli`、`eval` 服务不接 `proxy` 网络、不设 `ipv4_address`，API 不停也能起；生产镜像（默认构建目标）内容不变。测试在 Task 2、Task 4。
4. **执行中的 AI 运行：** `finished_at` 为空的运行在运行记录页显示「尚未结束」，按「失败」筛选时不出现；AI 面板不把它当失败。测试在 Task 3。
5. **现有的映射文件：** 杭州在用的映射写的是 `isSynthetic: false`，必须照常通过；只有 `true` 且没加 `--synthetic` 才报错，而且在写任何数据之前报。测试在 Task 4。

## 按推荐定、待审

1. 评测演练跳过总开关**和**功能开关（杭州的建议是「演练只受外发护栏约束」）。依据：演练不写业务表，`switchover.md` 第 3 项要在第 7 项正式打开总开关之前做。
2. 评测在服务器上用 `eval` 构建目标出的镜像跑（杭州的建议之一），不另建仓库外的临时 Dockerfile。镜像带开发依赖，只用于评测，不推到生产 Compose 的默认服务里。
3. 对照表文件名为 `<样例 id>.sources.json`，与 `<样例 id>.json` 放在同一运行目录；`sheet.md` 每例写一行指向它。
4. 新增 `cli` 服务专给导入这类一次性命令用；`switchover.md` 第 6 项改用它。dry-run 不再需要先停 API 和 worker；正式导入仍按原文在维护窗口内停写后执行。

## 文件结构

```text
apps/api/src/core/agent/run.ts            dryRun 跳过总开关和功能开关（Task 1）
apps/api/evals/runner.ts、sheet.ts         写对照表、sheet 指向它（Task 1）
deploy/Dockerfile.api                     eval 构建目标（Task 2）
deploy/compose.yml                        tools 档的 eval、cli 服务（Task 2、Task 4）
apps/api/tests/deploy/compose.test.ts     Compose 与 Dockerfile 的静态检查（Task 2 建，Task 4 补）
apps/api/src/modules/admin/agentRuns.ts   运行记录筛选（Task 3）
apps/web/src/pages/admin/JobRunsPage.tsx  「尚未结束」显示与筛选（Task 3）
apps/api/src/modules/importer/run.ts      映射标记校验（Task 4）
docs/deploy.md、docs/switchover.md        评测、升级、工作日历、导入的说明（Task 2、Task 4）
```

---

### Task 1: 评测演练不受 AI 开关限制，并保存引用对照

**Review Focus：** 只有 `dryRun` 跳过开关、外发护栏照常；队列参数不能伪造 `dryRun`；对照表不含日报正文。

**Files:**
- Modify: `apps/api/src/core/agent/run.ts`（`executeAgentTask` 里 `checkedRead` 的 `aiEnabled` 判定）、`apps/api/evals/runner.ts`、`apps/api/evals/sheet.ts`
- Test: `apps/api/tests/agent/run.test.ts`、`apps/api/tests/agent/queue.test.ts`、`apps/api/tests/evals/runner.test.ts`

**Interfaces:**
- Produces: 每个样例的运行目录里多一个 `<id>.sources.json`：`{ alias: string; id: string; kind: 'work_record' | 'work_item' | 'risk_item' | 'weekly_plan_item' | 'scope' | 'user' | 'unknown'; label: string }[]`，按 `alias` 排序。`label`：日报为「作者姓名 · 工作日期」，周计划为「作者姓名 · 周起始日」，工作项、问题为标题，项目或版本为名称，人员为姓名，查不到为空串。来源取自 `onDryRunResponse` 收到的 `input.citationAliases`（多批时合并）。

- [ ] **Step 1: 写失败的测试**

```ts
test('a dry run ignores ai_enabled and the feature switch but still stops at the external guards', async () => {
  /* ai_enabled=false、功能开关 false：dryRun 调到模型；
     AI_EXTERNAL_ENABLED=false → skipped/external_disabled；有非虚构批次且未放行 → skipped/real_data_locked */
});
test('a non-dry run still skips with ai_disabled', async () => {});
test('a queued job whose params contain dryRun runs as a normal run', async () => { /* 写审计、受总开关约束 */ });
test('each case writes an alias-to-source table next to its output', async () => {
  /* 每个签发的别名都在表里；日报、工作项的 kind 和 label 正确；文件里不出现日报正文 */
});
test('sheet.md points each case to its source table', async () => {});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test agent/ evals/` → 新测试 FAIL。
- [ ] **Step 3: 实现** `checkedRead` 里只在非 `dryRun` 时检查 `aiEnabled`；runner 在写 `<id>.json` 的同一处写 `<id>.sources.json`（用 runner 已有的数据库连接按 ID 查类型和标签）；sheet 每例加一行「引用对照：`<id>.sources.json`」。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test agent/ evals/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: let eval dry runs bypass AI switches and save alias sources"`

### Task 2: 评测镜像与服务器上的运行说明

**Review Focus：** 默认构建目标（生产镜像）内容不变；`eval` 服务不接 `proxy` 网络；文档里的开关顺序与 Task 1 一致。

**Files:**
- Modify: `deploy/Dockerfile.api`（在 `build` 与最终运行阶段之间加 `eval` 阶段）、`deploy/compose.yml`（`eval` 服务）、`docs/deploy.md`、`docs/switchover.md`（第 2、3、7 项的措辞）
- Create: `apps/api/tests/deploy/compose.test.ts`

**Interfaces:**
- Consumes: Task 1 的演练行为（评测不需要打开总开关）。
- Produces: 构建目标 `eval`（基于 `build` 阶段，含 `apps/api/evals/`、`apps/api/tests/helpers/fakeLlm.ts`、开发依赖，`data/evals` 可写，非 root 运行）；Compose 服务 `eval`：`profiles: ["tools"]`、`restart: "no"`、镜像 `${TEAMHUB_EVAL_IMAGE:-teamhub-eval:local}`、构建目标 `eval`、网络只有 `backend` 和 `ai_egress`、环境变量与 worker 相同（`DATABASE_URL`、`DATABASE_URL_AGENT`、`AI_*`、两个护栏开关），样例目录只读挂载、输出目录可写挂载，挂载点由环境变量给出。
- Produces: `compose.test.ts` 用 `yaml` 解析 `deploy/compose.yml` 和读 `deploy/Dockerfile.api` 做静态检查，Task 4 往里补 `cli` 的断言。

- [ ] **Step 1: 写失败的测试**

```ts
test('the eval service is a tools-profile one-off on backend and ai_egress only', () => {});
test('the default Dockerfile target is still the runtime image without evals or test helpers', () => {
  /* 最后一个阶段不 COPY evals、tests；存在名为 eval 的阶段 */
});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test deploy/` → FAIL。
- [ ] **Step 3: 实现** Dockerfile 的 `eval` 阶段和 Compose 的 `eval` 服务。本机 Docker 可用时，`docker compose -f deploy/compose.yml --profile tools config` 应能解析；再构建一次 `--target eval`，确认镜像里有 `evals/`，默认目标构建出的镜像里没有。Docker 不可用就在最终回复里说明没做。
- [ ] **Step 4: 写文档** `docs/deploy.md` 新增「在服务器上运行评测」一节：构建或导入 `eval` 镜像、准备样例和输出目录（权限 0700）、用 `docker compose ... --profile tools run --rm eval ...` 跑 `--feature`、`--real`、`--check-sheet`、用完删除输出和镜像。写明评测演练不需要打开 AI 总开关和功能开关，只要外发护栏放行、样例涉及的项目允许外发。同一文件补两处：
  - 「升级」相关位置：新版本带来的 AI 功能开关默认是开；总开关已开的部署，升级后先到「管理 → AI 设置」核对新出现的开关，不需要的先关；要分步打开时，先设好各功能开关再开总开关。
  - 「环境与首次启动」：工作日历默认是周日至周四（迁移预置），在「管理 → 工作日历」调整；一周从周日开始，周汇总在每周最后一个工作日 17:00 生成。
  `docs/switchover.md` 第 3 项指向新一节，删掉「启用待测功能」这类与第 7 项冲突的说法。
- [ ] **Step 5: 确认通过** — Run: `pnpm --filter api test deploy/; pnpm check` → PASS。
- [ ] **Step 6: 提交** — `git commit -m "feat: add an eval image target and document running evals on the server"`

### Task 3: 运行记录区分「尚未结束」和「失败」

**Review Focus：** `finished_at` 为空的运行不进「失败」筛选，也不在任何 AI 面板显示成失败。

**Files:**
- Modify: `apps/api/src/modules/admin/agentRuns.ts`、`apps/web/src/pages/admin/JobRunsPage.tsx`
- Test: `apps/api/tests/agent/queue.test.ts`（现有 `agentRuns.list` 的测试在这里）、`apps/web/e2e/ma-acceptance.spec.ts`（现有「AI 运行记录」用例在这里）

**Interfaces:**
- Produces: `agentRuns.list` 的 `status` 筛选：`'failed'` 只返回 `finished_at` 不为空的失败运行；新增取值 `'unfinished'`，返回 `finished_at` 为空的运行。页面筛选多一项「尚未结束」。

- [ ] **Step 1: 写失败的测试**

```ts
test('the failed filter excludes runs that have not finished', async () => {});
test('the unfinished filter returns only runs without finished_at', async () => {});
```
Playwright：`a running AI run shows 尚未结束 and is not listed under 失败`。

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test agent/queue; pnpm --filter web exec playwright test ma-acceptance` → FAIL。
- [ ] **Step 3: 实现** 筛选和页面选项。再查一遍所有读 `agent_runs.status` 判断「失败」的地方（汇总、下一工作日建议、承接评估、盘点、提醒员的面板），没有同时检查 `finished_at` 的补上并补测试；已经检查的不动，在最终回复里列出查过的位置。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test agent/; pnpm --filter web exec playwright test; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "fix: keep unfinished AI runs out of the failed filter"`

### Task 4: 导入用的一次性容器与映射文件的虚构标记

**Review Focus：** 现有 `isSynthetic: false` 的映射照常通过；`true` 且无 `--synthetic` 在写库前报错；`cli` 不占 API 的固定 IP。

**Files:**
- Modify: `apps/api/src/modules/importer/run.ts`（`runImport` 开头的映射处理）、`apps/api/tests/fixtures/oa-mapping.yaml`（去掉 `isSynthetic: true`，需要虚构导入的测试改为传 `synthetic: true`）、`deploy/compose.yml`（`cli` 服务）、`docs/switchover.md`（第 6 项的命令）、`docs/deploy.md`（导入相关的说明）
- Test: `apps/api/tests/importer/importer.test.ts`、`apps/api/tests/deploy/compose.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `compose.test.ts`。
- Produces: Compose 服务 `cli`：`<<: *api` 锚点、`profiles: ["tools"]`、`restart: "no"`、网络只有 `backend`、不设 `ipv4_address`、环境与 `api` 相同（应用账号的 `DATABASE_URL`）。用法：`docker compose ... run --rm --no-deps --pull never --volume "$OA_IMPORT_DIR:/run/oa-import:ro" -e OA_IMPORT_ACTOR --entrypoint sh cli`。
- Produces: `runImport` 在 `o.mapping.isSynthetic === true && o.synthetic !== true` 时抛 `AppError('VALIDATION', '映射文件里的 isSynthetic 不起作用；导入虚构数据请在命令里加 --synthetic')`，在任何写入之前。

- [ ] **Step 1: 写失败的测试**

```ts
test('a mapping with isSynthetic: true but no --synthetic is rejected before any write', async () => { /* 无新批次、无新记录 */ });
test('a mapping with isSynthetic: false or without the field imports as real data', async () => {});
test('the cli service is a tools-profile one-off on backend only without a fixed address', () => {});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test importer/ deploy/` → FAIL。
- [ ] **Step 3: 实现** 校验和 `cli` 服务；改测试用的映射样例和依赖它的测试，保证仍然只用虚构数据。
- [ ] **Step 4: 改文档** `docs/switchover.md` 第 6 项：一次性容器改用 `cli`；dry-run 不需要先停 API 和 worker；正式导入仍在维护窗口内、停写后执行（原有核对步骤不变）。`docs/deploy.md` 里提到 `run --rm ... api` 做一次性命令的地方同样改成 `cli`；写明映射文件里的 `isSynthetic` 只认 `false`，虚构导入用 `--synthetic`。
- [ ] **Step 5: 确认通过** — Run: `pnpm check; pnpm test; pnpm --filter web exec playwright test` → PASS。
- [ ] **Step 6: 提交** — `git commit -m "fix: reject a synthetic mapping flag without --synthetic and add a cli one-off service"`

---

**部署后（不在本计划内，交杭州会话）：** `scripts/teamhub/oa-import.sh` 里的 `run --rm ... api` 改成 `cli`，`oa-mapping.yaml` 里关于 `isSynthetic` 的注释按新行为更新；`eval-real-once.sh` 改用 `eval` 服务。
