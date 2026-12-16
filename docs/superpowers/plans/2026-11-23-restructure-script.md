# 一次性任务重组脚本 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal：** 按一份执行表（JSON）把 OA 导入的任务树重组成新的产品、版本和项目结构：新建产品、版本、长期项目、工作包、任务、里程碑和完成型依赖；把 OA 任务挪到新位置、改名、改负责人、改状态；不要的挪进「任务删除迁移」并取消。全部经现有服务函数以管理员身份执行，每一步照常写审计。

**Architecture：** 新增 CLI `apps/api/src/cli/restructure.ts`，结构照 `cli/import-oa.ts`：`--plan <file> --actor <登录名或用户 ID> [--dry-run]`。执行表先经 Zod 校验，再把其中的引用（产品、项目或版本、工作项、负责人、OA 任务 ID）全部解析成数据库里的真实对象，任何一处解析失败都在写入前停下。正式执行按固定顺序逐步调用现有服务函数（`createProduct`、`createScope`、`activateScope`、`updateScope`、`createItem`、`updateItem`、`moveItem`、`setStatus`、`cancelItem`、`dependencies.create`），每步一个命令事务；重复运行时已完成的步骤识别为已完成并跳过。

**Tech Stack：** 同 M1（TypeScript、Drizzle、PostgreSQL 17、Zod、Vitest）。不引入新依赖。

**Spec：** 没有单独的设计文档。依据是用户 2026-11-22、11-23 在对话中定下的重组规则（摘要见下方「重组规则」）和仓库外的重组方案（真实数据，不进仓库）。业务规则以规格 `docs/requirements/TeamHub_产品需求规格说明书_V0.9.md` 2.1、2.2、FR-03 的现有实现为准，脚本不新增任何业务规则。

## 重组规则（用户已定，脚本只负责照执行表执行）

- 版本按功能和阶段划分；三条线（云端服务、自研人头、表情模型）分开建，跨线用完成型依赖。
- 能整体挪的 OA 任务整体挪（日报、周计划、问题跟着工作项走）；默认任务式的大口袋留在原地。
- 不真删：不要的任务挪进「OA 历史归档 / 任务删除迁移」并取消。
- 公共任务（文档、测试、交接等）保留为历史并标完成；确实长期在做的作长期任务。
- 「OA 迁入」改名「OA 历史归档」并保留，影子模式期间导入器继续把 OA 新任务放在这里。

## Global Constraints

- M1 计划的 Global Constraints 全部适用：所有写入走现有命令（`runCommand`）并写审计；不直接写表；不绕过 `authorize`（以管理员身份执行，管理员放行照现有规则）。
- 执行表格式、样例和测试只用手工构造的虚构数据；真实执行表放在仓库外，不进 Git，不出现在测试、日志或提交里。
- 负责人按**在职账号的姓名**写在执行表里，脚本解析为用户 ID；同名、不存在或已离职都在 dry-run 阶段报错，不猜。
- OA 任务按导入时记录的来源（`work_items.source = 'oa'`、`source_id = OA 任务 ID`）定位。
- 版本的「已发布、已关闭」属于 M2，当前没有命令；脚本不尝试改版本状态（只做 `draft → active`），执行表里也不允许写这类状态。
- `--dry-run` 不写库，输出全部计划操作和校验结果；正式执行逐步输出进度，中途失败立即停下并报告已完成的步骤，修正后重跑从未完成处继续。
- 不新增依赖；不改现有服务函数的行为（若某个必要操作没有现成命令，停下来在最终回复里说明，不要自己加绕路的写法）。

## Review Focus

1. **挪动有子项的容器：** `moveItem` 会连同子树一起挪。执行表里一个 OA 容器的子项要分别挪到不同地方时，必须先挪子项、再处理容器；脚本按依赖关系排定顺序，测试覆盖「容器挪进归档时子项已先挪走」和「子项没挪走就归档容器 → dry-run 报错」。测试在 Task 1、Task 2。
2. **重复运行：** 中途失败（例如某个负责人已离职）修正执行表后重跑，已建的产品、版本、工作项不重复创建，已挪的任务不再挪，已取消的不再取消；以名称加位置作为新建对象的识别键。测试在 Task 2。
3. **名字解析：** 同名的产品、项目或版本、工作项、账号，都在写入前报错并列出候选，不取第一个。测试在 Task 1。
4. **挪动后的可见范围：** 日报登记的问题、周计划随工作项挪到新项目或版本后，按现有规则对新项目的成员可见、对旧项目里不再有权的人不可见；脚本不另做处理，测试只验证现有行为在重组后成立。测试在 Task 2。
5. **导入器继续可用：** 重组后对同一份 OA 导出再跑 `import-oa --dry-run`，挪过、改过的任务报 `local_modified`，不会被挪回「OA 历史归档」，也不会重复创建。测试在 Task 2。

## 按推荐定、待审

1. 执行表用 JSON，不用 Markdown 或 CSV：结构有嵌套（工作项的父子、依赖），JSON 可直接用 Zod 校验。Claude 从仓库外的方案表生成真实执行表。
2. 新建的项目或版本 `externalAiAllowed` 不写，沿用默认（`true`，D-39）；需要关闭的再单独在页面上改。
3. 新建对象的幂等键：产品按名称；项目或版本按「类型 + 名称」；工作项按「所属项目或版本 + 父项 + 标题」。执行表里同一位置不允许重名。

## 文件结构

```text
apps/api/src/modules/restructure/plan.ts       执行表的 Zod schema、校验与引用解析（Task 1）
apps/api/src/modules/restructure/execute.ts    按顺序执行、幂等识别、进度与报告（Task 2）
apps/api/src/cli/restructure.ts                CLI 入口（Task 1 建 dry-run，Task 2 接正式执行）
apps/api/tests/fixtures/restructure-plan.json  虚构执行表样例（Task 1）
apps/api/tests/restructure/restructure.test.ts 测试（Task 1、Task 2）
docs/deploy.md                                 「一次性任务重组」一节：在服务器上怎么跑（Task 2）
```

---

### Task 1: 执行表格式、校验和 dry-run

**Review Focus：** 引用解析在写入前全部完成；同名、离职、子项未挪走的容器都报错。

**Files:**
- Create: `apps/api/src/modules/restructure/plan.ts`、`apps/api/src/cli/restructure.ts`、`apps/api/tests/fixtures/restructure-plan.json`、`apps/api/tests/restructure/restructure.test.ts`

**Interfaces:**
- Produces: 执行表 schema（字段名照下，类型由实现者用 Zod 写准）：

```ts
type RestructurePlan = {
  products: { key: string; name: string; description?: string }[];
  scopes: {
    key: string;
    kind: 'project' | 'release';
    name: string;
    product?: string;            // release 必填，引用 products[].key
    rootOwner: string;           // 在职账号姓名
    description?: string;
    activate?: boolean;          // true 时 draft → active
  }[];
  renameScopes: { existingName: string; newName: string }[];
  items: {
    key: string;
    scope: string;               // 引用 scopes[].key，或 renameScopes 的 newName
    parent?: string;             // 引用 items[].key
    type: 'work_package' | 'task' | 'milestone' | 'deliverable';
    title: string;
    owner: string;               // 在职账号姓名
    status?: 'todo' | 'in_progress' | 'done' | 'cancelled';
    startDate?: string;          // YYYY-MM-DD
    dueDate?: string;
    description?: string;
    oaTaskId?: string;           // 有则为挪动现有 OA 任务，无则新建
  }[];
  dependencies: { upstream: string; downstream: string }[]; // 引用 items[].key，完成型
};
```

- Produces: `loadPlan(file): RestructurePlan`；`resolvePlan(q, plan): Promise<ResolvedPlan | { errors: string[] }>`（解析所有引用，返回按执行顺序排好的步骤列表，或全部错误）；CLI `node src/cli/restructure.js --plan <file> --actor <name> --dry-run` 输出 JSON 报告 `{ dryRun: true, steps: [...], errors: [...] }`。

- [ ] **Step 1: 写失败的测试**（虚构数据：先用 `oa-sample.json` 跑一次导入，再用样例执行表）

```ts
test('a valid plan dry-runs into ordered steps without writing anything', async () => {});
test('unknown, duplicate or departed owner names are reported before any write', async () => {});
test('duplicate scope or item names at one location are rejected', async () => {});
test('an OA task id that was never imported is reported', async () => {});
test('a container moved to the archive before its children are moved elsewhere is rejected', async () => {});
test('a dependency that would form a cycle is reported in dry-run', async () => {});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test restructure/` → FAIL。
- [ ] **Step 3: 实现** schema、解析、排序、dry-run CLI。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test restructure/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: add a dry-run task restructure plan loader"`

### Task 2: 正式执行、幂等重跑和文档

**Review Focus：** 每步经现有命令写审计；失败即停并报告；重跑不重复；重组后导入器不把任务挪回。

**Files:**
- Create: `apps/api/src/modules/restructure/execute.ts`
- Modify: `apps/api/src/cli/restructure.ts`、`docs/deploy.md`（新增「一次性任务重组」一节）
- Test: `apps/api/tests/restructure/restructure.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `ResolvedPlan` 和步骤顺序。
- Produces: `executePlan(db, actor, resolved): Promise<{ done: number; skipped: number; failedAt?: { step: string; error: string } }>`；CLI 去掉 `--dry-run` 时调用它，报告格式与 dry-run 相同并多出每步结果。

- [ ] **Step 1: 写失败的测试**

```ts
test('executing the sample plan builds the products, versions, projects, items and dependencies', async () => {
  /* 每一步都有对应审计；OA 任务挪到新位置后日报、周计划仍挂在原工作项上 */
});
test('archived items end up cancelled under 任务删除迁移 with their records intact', async () => {});
test('a failure stops the run and a corrected rerun continues without duplicating anything', async () => {});
test('issues from records follow the moved item: new scope members can read them, removed readers cannot', async () => {});
test('re-running import-oa dry-run after the restructure reports local_modified and moves nothing back', async () => {});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test restructure/` → FAIL。
- [ ] **Step 3: 实现** 执行器和 CLI；`docs/deploy.md` 写明：先备份、在维护窗口用 `cli` 服务跑 `--dry-run`、核对报告、再正式执行、执行后在页面抽查；执行表放在宿主机受控目录，只读挂载。
- [ ] **Step 4: 确认通过** — Run: `pnpm check; pnpm test; pnpm --filter web exec playwright test` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: execute task restructure plans idempotently through existing commands"`

---

## 计划外、由 Claude 执行（不交给 Codex）

1. 从仓库外的方案表生成真实执行表，放在 `D:\WorkSpace\TeamHub-data\restructure\`。
2. 本机演练：把一份线上备份恢复到本机的独立库，用真实执行表先 dry-run，再正式执行；用户在本机页面上看效果，有问题改执行表后重来。
3. 线上执行由杭州会话在维护窗口做，执行前再问用户。
