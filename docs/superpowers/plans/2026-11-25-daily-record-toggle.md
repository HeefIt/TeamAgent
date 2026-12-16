# 账号「要写日报」开关 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal：** 管理员能在「管理 → 账号」逐个账号改「要写日报」（`users.requires_daily_record`），改动经现有命令 `org.updateRoles` 保存并写审计。

**Architecture：** `org.updateRoles` 输入加可选字段 `requiresDailyRecord`，用法与 `groupId` 相同；账号表加一列勾选框，走每行现有的自动保存队列。

**Tech Stack：** 同 M1（TypeScript、Fastify + tRPC、Drizzle、React、Vitest、Playwright）。不引入新依赖，不加迁移。

**Spec：** `docs/superpowers/specs/2026-11-25-daily-record-toggle-design.md`（用户 2026-11-25 同意）；参照 `docs/superpowers/plans/2026-11-22-accounts-autosave.md`（账号表自动保存）。

## Global Constraints

- M1 计划和 accounts-autosave 计划的 Global Constraints 全部适用：写入走 `runCommand` 并写审计；写过程带版本号；`INACCESSIBLE` 语义；测试只用虚构数据。
- 字段名 `requiresDailyRecord`；不给时不改；只有管理员能改（沿用 `adminOnly`）；审计 `org.updateRoles` 的 `before`/`after` 都带上它。
- 页面列名「要写日报」，位置在「所属小组」之后；勾选框的无障碍名称为「要写日报」；离职账号不可编辑（与现有列一致）。
- 不改缺失判定（`missingRecords`）、导入器、`listUsers` 的返回结构（它已含 `requiresDailyRecord`）。

## Review Focus

1. **只改一个字段时不动别的：** 只传 `requiresDailyRecord` 的保存不能清空小组或改角色；只改小组或角色时不能把 `requiresDailyRecord` 改回默认。测试在 Task 1。
2. **同一行连续改：** 快速先改小组、再取消「要写日报」，两次都按版本顺序保存成功，最终两个值都在。测试在 Task 1（Playwright）。
3. **缺失名单随之变化：** 取消后，该账号不再出现在当天的缺失名单里。测试在 Task 1（API）。

## 文件结构

```text
apps/api/src/modules/org/router.ts          updateRoles 输入加字段
apps/api/src/modules/org/service.ts         updateRoles 写入与审计
apps/api/tests/org/org.test.ts              API 测试
apps/web/src/pages/admin/AccountsPage.tsx   账号表新列与自动保存
apps/web/e2e/accounts.spec.ts               页面测试
```

---

### Task 1: 「要写日报」开关

**Review Focus：** 只改一个字段时其余字段原样保留；与角色、小组共用同一自动保存队列，连续修改按版本顺序提交。

**Files:**
- Modify: `apps/api/src/modules/org/router.ts`、`apps/api/src/modules/org/service.ts`、`apps/web/src/pages/admin/AccountsPage.tsx`
- Test: `apps/api/tests/org/org.test.ts`、`apps/web/e2e/accounts.spec.ts`

**Interfaces:**
- Produces: `org.updateRoles` 输入 `{ userId, version, roles, groupId?, requiresDailyRecord?: boolean }`；返回值照旧（含 `requiresDailyRecord`）。

- [ ] **Step 1: 写失败的测试**

```ts
// apps/api/tests/org/org.test.ts
test('an admin can turn off requiresDailyRecord without touching roles or group, and it is audited', async () => {
  /* 只传 requiresDailyRecord:false → 该列为 false、版本加 1、角色和小组不变；审计 org.updateRoles 的 before/after 含 requiresDailyRecord true/false；非管理员 INACCESSIBLE */
});
test('saving roles or group without the field keeps requiresDailyRecord as it was', async () => {});
test('a member with requiresDailyRecord off is no longer listed as missing', async () => {
  /* missingRecords(q, 某工作日) 在关闭前含该成员，关闭后不含 */
});
```

```ts
// apps/web/e2e/accounts.spec.ts
test('unchecking 要写日报 saves immediately and shows 已保存', async () => {});
test('changing the group then unchecking 要写日报 in quick succession saves both in order', async () => {});
test('a departed account shows 要写日报 read-only', async () => {});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test org/; pnpm --filter web exec playwright test accounts` → FAIL。
- [ ] **Step 3: 实现** 后端字段与审计；账号表新列，勾选改动调用这一行现有的 `save({ requiresDailyRecord })`（`AccountEdit` 加上该字段）。
- [ ] **Step 4: 确认通过** — Run: `pnpm check; pnpm test; pnpm --filter web exec playwright test` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: let admins turn the daily record requirement on or off per account"`

---

## 上线与之后（Claude 做，不交给 Codex）

1. 合入 main 后，把杭州交接文档的升级目标改为当时的 main（含历史日报改关联工具和本开关），随 11-29 – 12-01 窗口上线（用户 2026-11-25 同意）。
2. 上线后由用户或管理员在「管理 → 账号」把 13 个账号改为不用写日报（名单见设计文档）。
