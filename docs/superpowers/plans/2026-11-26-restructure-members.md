# 重组执行表加成员 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal：** 任务重组执行表的项目或版本可以列成员，重组脚本经现有 `scope.addMember` 以管理员身份添加并写审计，重跑时跳过已有成员。

**Architecture：** 在 `modules/restructure/plan.ts` 的 schema 和解析里加 `scopes[].members`，新增步骤 `addMember`；`modules/restructure/execute.ts` 执行时调用 `modules/scopes/service.ts` 的 `addMember`。

**Tech Stack：** 同 M1。不引入新依赖，不加迁移。

**Spec：** `docs/superpowers/specs/2026-11-26-restructure-members-design.md`；原计划 `docs/superpowers/plans/2026-11-23-restructure-script.md`（其 Global Constraints 全部适用）。

## Global Constraints

- 原重组计划的 Global Constraints 全部适用：写入走现有命令并写审计；不直接写表；执行表和测试只用虚构数据；预检在写入前解析全部引用。
- `members` 可选，元素是在职账号的**姓名**，解析规则与 `rootOwner`、`owner` 完全相同（同名、不存在、已离职都在预检报错并列出候选）。
- 预检另报错：同一项目或版本重复列同一人；把该项目或版本的根负责人列为成员。
- 只加不删：库里已有、执行表没列的成员不动；已是成员的算作已满足，不生成步骤。
- 不改 `addMember` 和其他现有服务函数的行为；不改现有步骤的顺序和报告字段（只新增 `addMember` 步骤）。

## Review Focus

1. **重跑：** 第一次执行加完成员后再跑同一份执行表，成员步骤全部算作已满足，不重复写审计。测试在 Task 1。
2. **顺序：** 新建的项目或版本先建好、启用，再加成员；同一份表里建项目和加成员一起跑能成功。测试在 Task 1。
3. **姓名解析：** 同名、离职、根负责人、重复都在写入前报错。测试在 Task 1。

---

### Task 1: 执行表成员

**Review Focus：** 解析写法和负责人保持一致；执行前复核成员此刻是否已存在。

**Files:**
- Modify: `apps/api/src/modules/restructure/plan.ts`、`apps/api/src/modules/restructure/execute.ts`、`apps/api/tests/fixtures/restructure-plan.json`（加一两个虚构成员）、`docs/deploy.md`
- Test: `apps/api/tests/restructure/restructure.test.ts`

**Interfaces:**
- Produces: 执行表 `scopes[].members?: string[]`；新步骤 `{ kind: 'addMember'; scope: Ref; userId: string; name: string }`，预览里显示项目或版本名和成员姓名。

- [ ] **Step 1: 写失败的测试**

```ts
test('members listed on a new release are added after it is created and activated, each with an audit', async () => {});
test('a rerun skips members that already exist and writes no new audit', async () => {});
test('unknown, ambiguous, departed, duplicate or root-owner members are reported before any write', async () => {});
test('existing members not listed in the plan are left alone', async () => {});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test restructure/` → FAIL。
- [ ] **Step 3: 实现** schema、解析、`addMember` 步骤和执行；`docs/deploy.md`「一次性任务重组」第 3 步的核对项加「添加成员」。
- [ ] **Step 4: 确认通过** — Run: `pnpm check; pnpm test` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: let restructure plans add scope members through scope.addMember"`

---

## 计划外、由 Claude 执行

1. 把用户认可的成员名单写进 `D:\WorkSpace\TeamHub-data\restructure\gen_plan.py`，重新生成执行表，在本机库演练（dry-run 与执行），核对成员步骤数。
2. 合入 main 后更新杭州交接文档的升级目标和执行表步骤数。
