# 日报默认按 AI 推荐绑定任务 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal：** 成员保存一行没有选任务的日报后，AI 提醒员推荐的关联在成员不修改的情况下，于下一个工作日早上由系统默认生效；成员随时可以改。

**Architecture：** 不改 AI 任务本身，复用 `record_assists.suggestions.link`。新增一个工作日定时任务 `record_auto_link`（默认 08:15，早于 08:30 的日汇总），对符合条件的行逐条执行系统命令 `record.autoLink`：锁行、复核条件、改关联、写审计、把建议标为 `auto`。前端提示条对未选任务的行改成「下个工作日早上自动关联」的写法；AI 设置页加开关、时间和全团队「默认绑定」总数。

**Tech Stack：** 同 MA（TypeScript、Fastify + tRPC、Drizzle、PostgreSQL 17、React、Vitest、Playwright）。不引入新依赖。

**Spec：** `docs/superpowers/specs/2026-11-22-record-auto-link-design.md`（已批准）；规格 `docs/requirements/TeamHub_产品需求规格说明书_V0.9.md` FR-05、NFR-09、D-76；前一期计划 `docs/superpowers/plans/2026-11-21-record-assist.md` 的 Global Constraints。

## Global Constraints

- M1、MA 计划和 record-assist 计划的 Global Constraints 全部适用（`runCommand` 并写审计、写过程带版本号、`INACCESSIBLE`、测试只用虚构数据和 `FakeLlm`、不按人排名或统计）。
- 写日报关联的是系统定时任务（`actor_type=system`、`systemActor`），不是 `teamhub_agent`；AI 运行不新增任何写业务表的能力。
- 只绑定**既没选工作项、也没选项目或版本**的行；不覆盖成员的选择；只用 `link` 建议，不自动新建子任务、不自动登记卡点或依赖。
- 缓冲：建议产生于今天（上海时间）之前才绑定，不看工作日期。
- 三个开关都开才绑定：`ai_enabled`、`ai_feature_record_assist`、`ai_feature_record_auto_link`。
- 新设置：`ai_feature_record_auto_link` 默认 `'true'`；`record_auto_link_time` 默认 `'08:15'`，必须早于 `summary_time`。
- 审计（用户 2026-11-23 确认）：`action='record.autoLink'`，前后值只含 `workItemId`、`version`，附 `recordAssistId`、`runId`；页面不显示、不按人统计；只提供全团队「默认绑定」总数给管理员。
- 迁移只有一条 `0026`：`link_status` 的 CHECK 加入 `'auto'`、插入两条设置。不动其他列和授权。

## Review Focus

1. **成员和系统同时动同一行：** 成员在定时任务锁行前后改了关联或正文，系统要么等成员提交后复核发现不满足就跳过，要么先于成员提交、成员再保存时得到现有的版本冲突提示；绝不覆盖成员的选择。测试在 Task 1。
2. **一条失败不能中断整批：** 某一行的工作项刚被取消、作者刚离职或权限刚变，跳过这一行，其余照常绑定；定时任务整体不失败、不重试已跳过的行。测试在 Task 1。
3. **缓冲按建议产生时间算：** 今天 07:50 产生的建议，今天 08:15 不绑；昨天 23:59 产生的才绑。休息日不跑，下一个工作日一并处理。测试在 Task 1。
4. **只选了项目或版本的行：** 不绑定，页面也不显示「自动关联」写法。测试在 Task 1、Task 2。
5. **别人看到或统计到某人的默认绑定：** 页面无入口；`recordAssist.totals` 只返回全团队三个数；审计照常但没有按人查询的过程。测试在 Task 1。

## 按推荐定、待审

1. `record_assists.link_status` 新增状态值 `auto` 表示默认绑定，便于统计全团队「默认绑定」总数（设计第 9 节第 3 条留给实现者）。
2. `record.autoLink` 和定时任务放在 `apps/api/src/modules/recordAssist/autoLink.ts`，在 `jobs/definitions.ts` 注册。
3. 规格同步（D-77、FR-05、D-76 标修订）放在 Task 3。

## 文件结构

```text
apps/api/migrations/0026_record_auto_link.sql          link_status 允许 auto；两条设置（Task 1）
apps/api/src/modules/recordAssist/autoLink.ts          候选查询、record.autoLink、定时任务入口（Task 1）
apps/api/src/modules/recordAssist/service.ts           get 返回 autoLink 开关状态；totals 加 autoLinked（Task 1）
apps/api/src/modules/jobs/definitions.ts               注册 record_auto_link（Task 1）
apps/api/src/modules/admin/aiSettings.ts               新开关、新时间及「早于 summary_time」校验（Task 1）
apps/web/src/pages/records/RecordAssist.tsx            未选任务行的提示条写法（Task 2）
apps/web/src/pages/admin/AiSettingsPage.tsx            开关、时间、「默认绑定」总数（Task 2）
docs/requirements/TeamHub_产品需求规格说明书_V0.9.md     FR-05、D-76、D-77（Task 3）
```

---

### Task 1: 默认绑定的定时任务与系统命令

**Review Focus：** 锁行后复核全部条件；逐条容错；缓冲按 `record_assists.created_at`；审计内容不多不少。

**Files:**
- Create: `apps/api/migrations/0026_record_auto_link.sql`（并更新 `meta/_journal.json`）、`apps/api/src/modules/recordAssist/autoLink.ts`
- Modify: `apps/api/src/modules/recordAssist/schema.ts`（状态枚举加 `auto`）、`service.ts`、`apps/api/src/modules/jobs/definitions.ts`、`apps/api/src/modules/admin/aiSettings.ts`
- Test: `apps/api/tests/recordAssist/autoLink.test.ts`、`apps/api/tests/core/base-schema.test.ts`（设置清单）

**Interfaces:**
- Produces: `autoLinkCandidates(q: Queryable, now: Date): Promise<{ recordId: string; assistId: string }[]>` —— 满足设计 5.1 条件 1、2、4 的行（条件 3、5 在命令里复核）。
- Produces: `autoLinkRecord(db: Db, now: Date, c: { recordId: string; assistId: string }): Promise<'linked' | 'skipped'>` —— 系统命令 `record.autoLink`，一个事务内：锁记录行 → 复核设计 5.1 全部条件 → `work_item_id` 设为建议的工作项、版本加 1、`updated_at` → 现有的问题可见范围重算逻辑（与 `records/service.ts` 的 `update` 走同一段） → 审计 → `link_status='auto'`、`responded_at`、建议 `version` 加 1。不满足任一条件返回 `'skipped'`，不写任何东西。
- Produces: `runAutoLink(db: Db, now: Date): Promise<void>` —— 三个开关都开时逐条调用 `autoLinkRecord`，单条抛错记日志后继续；作为 `jobDefinitions` 里的 `{ name: 'record_auto_link', dueRunKey: (q, now) => workdayKey(q, now, 'record_auto_link_time'), run: runAutoLink }`。
- Produces: `recordAssist.get` 的返回里加 `autoLink: boolean`（三个开关当前是否都开）；`recordAssist.totals` 返回 `{ accepted: number; dismissed: number; autoLinked: number }`。

- [ ] **Step 1: 写失败的测试**

```ts
test('an unlinked row with a pending link from before today is linked by the 08:15 run', async () => {
  /* 审计 action=record.autoLink、actor_type=system，前后值只有 workItemId 和 version，附 recordAssistId、runId；link_status=auto */
});
test('a suggestion created today is not linked until the next workday', async () => {});
test('rows linked to a work item or to a scope, dismissed or superseded suggestions are skipped', async () => {});
test('a cancelled item, an unreadable item or a departed author skips only that row', async () => {});
test('a member edit committed before the system locks the row wins; the system skips', async () => {});
test('nothing is linked when ai_enabled, record_assist or record_auto_link is off, or on a non-workday', async () => {});
test('auto linking does not enqueue a new record assist run', async () => {});
test('record_auto_link_time must be earlier than summary_time', async () => { /* 管理员保存 08:40 → VALIDATION */ });
test('totals returns team-wide accepted, dismissed and autoLinked only; non-admins get INACCESSIBLE', async () => {});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test recordAssist/ jobs/` → FAIL。
- [ ] **Step 3: 实现** 迁移、`autoLink.ts`、注册定时任务、设置与校验、`get`/`totals` 扩展。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test recordAssist/ jobs/ records/ agent/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: link unlinked records to the AI-suggested task the next workday"`

### Task 2: 提示条与 AI 设置页

**Review Focus：** 只有「两者都为空」且 `autoLink` 为真时才显示自动关联写法；「改选」「不关联」之后不再显示。

**Files:**
- Modify: `apps/web/src/pages/records/RecordAssist.tsx`、`apps/web/src/pages/records/RecordRow.tsx`（如需把「改选」接到现有任务选择）、`apps/web/src/pages/admin/AiSettingsPage.tsx`
- Test: `apps/web/e2e/record-assist.spec.ts`

**Interfaces:**
- Consumes: Task 1 的 `recordAssist.get().autoLink`、`recordAssist.totals().autoLinked`、两条新设置。
- Produces: 未选任务的行：「💡 将关联到「<标题>」（<上级路径>）· 下个工作日早上自动关联」，按钮「现在关联」（现有采纳）、「改选」（聚焦这一行的任务选择）、「不关联」（现有关闭）。已选任务或只选项目/版本的行保持现有写法。

- [ ] **Step 1: 写失败的验收测试**

```ts
test('an unlinked row shows the next-workday auto link wording with 现在关联, 改选 and 不关联', async () => {});
test('a row linked only to a project keeps the plain suggestion wording', async () => {});
test('choosing another task or 不关联 removes the auto link wording', async () => {});
test('when record_auto_link is off the row shows the plain suggestion wording', async () => {});
test('AI settings shows the auto link switch, its time and team-wide 默认绑定 total', async () => {});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter web exec playwright test record-assist` → FAIL。
- [ ] **Step 3: 实现** 提示条与设置页。
- [ ] **Step 4: 确认通过** — Run: `pnpm check; pnpm test; pnpm --filter web exec playwright test` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: show next-workday auto link in the record assist strip"`

### Task 3: 规格同步

**Review Focus：** 措辞与设计第 6 节和用户 2026-11-22、11-23 的决定一致，不扩写新需求。

**Files:**
- Modify: `docs/requirements/TeamHub_产品需求规格说明书_V0.9.md`

- [ ] **Step 1: 改 FR-05「AI 提醒员」一段**：对未选任务（也未选项目或版本）的行，关联建议在成员不修改的情况下，于下一个工作日早上由系统按建议生效；成员随时可以改；新建子任务和登记卡点、依赖仍需成员采纳。
- [ ] **Step 2: 附录 A 新增 D-77**：「已确认：用户 2026-11-22 定，日报没有选任务时，AI 推荐的任务在成员不修改的情况下默认生效；系统定时任务写入并写审计（用户 2026-11-23 确认审计附带建议来源）；不覆盖成员自己的选择；新建子任务和登记卡点、依赖仍需成员采纳。按推荐：每个工作日 08:15 运行，建议须产生于当天之前；AI 总开关或提醒员开关关闭时停止；全团队只统计默认绑定总数」。D-76 的标题加「部分由 D-77 修订」，原文不删。修订记录表加一行 2026-11-23。
- [ ] **Step 3: 提交** — `git commit -m "docs: update the spec for default AI task binding (D-77)"`
