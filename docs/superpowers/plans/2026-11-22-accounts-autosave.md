# 账号页自动保存、分页文字与直属负责人不含本人 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal：** 用户 2026-11-22 配小组和组长时提的三处：账号页每张卡片一个「保存角色与小组」按钮，不美观也不方便；「候选成员首页 / 更多候选成员」这类分页文字不直观；组长被放进自己带的组时会自己审核自己。

**Architecture：** 后端先补两条保护：改角色时不能取消自己的管理员、不能取消最后一个在职管理员；判直属负责人时不含本人。能力审核人在没有其他人时落到管理员。前端把账号页改成每行一个账号的表格：所属小组、团队管理者、业务人员改了就自动保存，管理员要二次确认后才保存。全站的「X首页 / 更多X」统一成「回到第一页 / 下一页」；账号相关的列表每页取 50 条。

**Tech Stack：** 同 MA（TypeScript、Fastify + tRPC、Drizzle、PostgreSQL 17、React、Vitest、Playwright）。不引入新依赖。

**Spec：** 没有单独的设计文档，需求来自用户 2026-11-22 的对话（Claude 的建议经用户同意）。业务规则仍以规格 `docs/requirements/TeamHub_产品需求规格说明书_V0.9.md` 为准：3.1 角色定义（直属负责人、团队管理者、商务/市场、管理员）、3.2 管理员放行、FR-07「审核人：成员的直属负责人审核；没有组长的，由团队管理者审核；管理员可以代审」。

## Global Constraints

- M1、MA 计划的 Global Constraints 全部适用（中文界面、`runCommand`、`authorize` 一处放行、`INACCESSIBLE`、写过程必传版本号、审计带前后值、测试只用虚构数据）。
- 不改数据库结构，不加迁移。
- 写操作照旧走 `org.updateRoles`（带 `version`），每次自动保存都是一次正常的命令，照常写审计。
- 页面上「业务人员」这个叫法不改（规格叫「商务/市场」，改名不在本次范围）。
- 常量：账号列表和组长候选每页 `50` 条（`org.listUsers` 现有上限 100）。

## Review Focus

1. **误操作管理员：** 取消自己的管理员、取消最后一个在职管理员，都被后端拒绝（中文提示）；页面上勾选或取消「管理员」要先确认，取消确认就不保存、复选框回到原状。测试在 Task 1、Task 2。
2. **连续快速修改同一行：** 先改小组、紧接着勾角色，两次保存按顺序进行，后一次用前一次返回的新版本号，不出现假的版本冲突，也不丢掉其中一次。测试在 Task 2。
3. **别人同时改了这个账号：** 自动保存遇到版本冲突时显示中文提示，这一行显示服务器上的当前值，不用旧值覆盖。测试在 Task 2。
4. **组长在自己带的组里、或团队管理者不属于任何组：** 直属负责人不含本人；能力审核人在没有别人时落到在职管理员（不含本人）；离职标记不能由本人给自己办。测试在 Task 1。
5. **一页里有两个分页列表：** 统一文字后，两个列表的按钮仍能区分（按钮的可访问名称带上列表名），现有 e2e 照此更新。测试在 Task 3。

## 按推荐定、待审

1. **能力审核人的兜底落到管理员。** 不含本人之后，团队管理者（总裁）自己的能力候选没有其他审核人，这时落到在职管理员（不含本人）。依据：规格 FR-07「管理员可以代审」。不这样做的话，首次盘点会因为没有审核人而跳过总裁（现有 `no_reviewer` 逻辑）。这个兜底只用于能力审核人，不用于缺日报提醒等其他按直属负责人发的通知。
2. 管理员角色的确认用页面内的确认提示（不用浏览器原生 `confirm`），文案由实现者按规格措辞。
3. 全站分页文字统一为「回到第一页」「下一页」，同页多个列表时可访问名称写成「<列表名>：下一页」。

## 文件结构

```text
apps/api/src/modules/org/service.ts              updateRoles 的管理员保护；directLeads 不含本人（Task 1）
apps/api/src/modules/capabilities/service.ts     capabilityReviewers 兜底到管理员（Task 1）
apps/web/src/pages/admin/AccountsPage.tsx        表格、自动保存、管理员确认、每页 50（Task 2）
apps/web/src/pages/admin/GroupsPage.tsx          组长候选每页 50、分页文字（Task 2、Task 3）
apps/web/src/components/、pages/**               其余「X首页 / 更多X」分页文字（Task 3）
```

---

### Task 1: 管理员保护与直属负责人不含本人

**Review Focus：** 「最后一个在职管理员」只数在职的；`directLeads` 的所有调用方（能力可见、离职标记、缺日报提醒、成员资料）在改动后仍各自正确。

**Files:**
- Modify: `apps/api/src/modules/org/service.ts`（`updateRoles`、`directLeads`）、`apps/api/src/modules/capabilities/service.ts`（`capabilityReviewers`）
- Test: `apps/api/tests/org/`（现有组织测试文件）、`apps/api/tests/capabilities/`、`apps/api/tests/inventory/`（首次盘点里总裁的审核人）

**Interfaces:**
- Produces: `updateRoles` 在去掉本人的 `admin` 时抛 `AppError('INVALID_STATE', '不能取消自己的管理员角色')`；去掉后在职管理员为 0 时抛 `AppError('INVALID_STATE', '至少要保留一名在职管理员')`。错误码用现有的 `INVALID_STATE`（`packages/shared/src/index.ts`），不新增。
- Produces: `directLeads(q, userId)` 返回值不含 `userId` 本人（组长是本人时，按无组长处理，落到团队管理者；团队管理者列表也去掉本人）。
- Produces: `capabilityReviewers(q, userId)`：`directLeads` 为空时，返回在职管理员（不含本人）；仍为空才是空列表。

- [ ] **Step 1: 写失败的测试**

```ts
test('an admin cannot remove their own admin role', async () => {});
test('the last active admin role cannot be removed', async () => { /* 另一名管理员已离职也算最后一个 */ });
test('a leader placed in the group they lead is not their own direct lead', async () => { /* 落到团队管理者 */ });
test('a team manager outside any group gets admins as capability reviewers, never themself', async () => {});
test('nobody can mark themself departed through being their own direct lead', async () => {});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test org/ capabilities/ inventory/` → 新测试 FAIL。
- [ ] **Step 3: 实现** 两处保护、`directLeads` 去掉本人、`capabilityReviewers` 兜底。逐个检查 `directLeads` 的调用方（`capabilities/rules.ts`、`jobs/definitions.ts` 的缺日报提醒、`org/service.ts` 的成员资料与离职标记），在最终回复里列出各自改动后的行为。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test org/ capabilities/ inventory/ jobs/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "fix: guard admin roles and keep people out of their own direct leads"`

### Task 2: 账号页改成表格并自动保存

**Review Focus：** 同一行的保存串行进行并沿用新版本号；冲突时显示服务器当前值；管理员要确认；失败不静默。

**Files:**
- Modify: `apps/web/src/pages/admin/AccountsPage.tsx`、`apps/web/src/pages/admin/GroupsPage.tsx`（组长候选每页 50）
- Test: 新建 `apps/web/e2e/accounts.spec.ts`；现有用到账号页的 `admin-review.spec.ts`、`auth.spec.ts`、`departure.spec.ts`、`scopes.spec.ts` 按新交互更新

**Interfaces:**
- Consumes: Task 1 的两条中文错误提示（页面照原样显示）。
- Produces: 账号页每行：姓名、登录名、角色（三个复选框）、所属小组（下拉）、状态、一次性密码按钮（保留现有功能和位置逻辑）、本行保存状态（「保存中…」「已保存」或失败原因）。去掉「保存角色与小组」按钮。

- [ ] **Step 1: 写失败的验收测试**

```ts
test('changing the group or a non-admin role saves immediately and shows 已保存', async () => {});
test('toggling admin asks for confirmation; cancelling leaves the role unchanged', async () => {});
test('two quick changes on one row both persist without a version conflict', async () => {});
test('a concurrent edit shows the Chinese conflict message and the server value', async () => {});
test('removing your own admin role is refused with the Chinese message', async () => {});
test('24 active accounts fit on the first page of the accounts list and the leader picker', async () => {});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter web exec playwright test accounts` → FAIL。
- [ ] **Step 3: 实现** 表格、自动保存（同一行一个串行队列）、管理员确认、每页 50。手机宽度下表格可横向滚动或折成两行，不要求另做手机布局。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter web exec playwright test; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: autosave account roles and groups in a compact table"`

### Task 3: 统一分页按钮文字

**Review Focus：** 同页两个分页列表的按钮可区分；只改文字和可访问名称，不改分页行为。

**Files:**
- Modify: `apps/web/src/` 下所有「X首页 / 更多X」分页按钮（已知有 `components/GroupSelect.tsx`、`pages/admin/{AccountsPage,DeparturePage,GroupsPage,ImportBatchesPage,JobRunsPage}.tsx`、`pages/ai/SuggestionsPage.tsx`、`pages/assets/{AssetDetailPage,ProductsAssetsPage,ProposeAssetDialog,shared}.tsx`、`pages/calendar/CalendarPage.tsx`，以 `grep` 结果为准；记录列表现有的「下一页记录」也统一）
- Test: 受影响的 e2e 用例文件

**Interfaces:**
- Produces: 可见文字一律「回到第一页」「下一页」。一个页面只有一个分页列表时，可访问名称就是可见文字；有多个时，可访问名称为「<列表名>：回到第一页」「<列表名>：下一页」（用 `aria-label`）。

- [ ] **Step 1: 改测试** 先把受影响的 e2e 选择器改成新名称，确认它们在旧代码上 FAIL。
- [ ] **Step 2: 实现** 逐处改文字和可访问名称。
- [ ] **Step 3: 确认通过** — Run: `pnpm check; pnpm test; pnpm --filter web exec playwright test` → PASS。
- [ ] **Step 4: 提交** — `git commit -m "fix: use plain paging labels across the app"`
