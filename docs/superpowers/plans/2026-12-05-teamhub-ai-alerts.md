# AI 告警与自动升级 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 按批准的规则把需要告警的情况直接通知到 FR-14 等级表上的人，AI 解释原因、影响和建议；L1、L2 的告警和已登记事项没人响应或影响扩大时自动扩大一级通知范围。

**Architecture:** 新模块 `apps/api/src/modules/alerts/`。规则层是两个系统定时任务：`alert_rules`（工作日 `risk_scan_time`，排在 `ai_risk_scan` 之前）按范围查硬事实、建立/更新/解除告警；`alert_dispatch`（工作时间每小时）先检查升级，再按收件人、试运行、每日上限发站内通知。模型层不另起任务：风险扫描（`risk-scan-v3`）的输入加上进行中的告警和近期误报，每条建议多 `scenario`、`primaryTargetId`、`respondBy`，`save` 里经纯函数闸 `routeSuggestion` 分流为「解释规则告警 / 新建或更新模型告警 / 被误报压制 / 照旧候选」。告警页按两层读权限展示，登记以登记人身份走 `createRiskItem`（`source='agent_alert'`）。

**Tech Stack:** TypeScript、Drizzle、tRPC、PostgreSQL、React、Playwright、Vitest（照现有）。

**Spec:** `docs/superpowers/specs/2026-12-05-ai-alerts-design.md`（用户 2026-12-05 审阅通过）；「AI 与数据说明」改动 `docs/superpowers/specs/2026-12-05-about-data-alerts-text.md`（用户 2026-12-05 审定）。计划用户 2026-12-05 审阅通过。

分支 `feat/ai-alerts`（从 main 4439216 拉出），迁移从 0046 起。做完、终审和验收通过后合回 main；合入和推送前问用户。

## Global Constraints

- M1、MA、M2、M3、问答、风险辅助计划的 Global Constraints 全部适用（中文界面；写操作经 `runCommand` 并写带前后值的审计；管理员放行只在 `authorize`；无权限和不存在同为 `INACCESSIBLE`；业务日期 `YYYY-MM-DD`、按 Asia/Shanghai，试点工作周周日到周四，按 `core/calendar.ts`；不做按人排名；测试只用虚构数据和 `FakeLlm`；新路由和新 UUID 字段用 `normalizedUuid`；通知写入前核对收件人在职）。M2 代码约定原文 `.ledger/m2-1126/conventions.md`。以下例外或补充：
  - `ai_feature_alerts` 迁移里默认 `'false'`。
  - MA「AI 只写 AI 相关表」的清单加上 `alerts`；`alert_receipts`、`risk_escalations` 只由系统命令和用户命令写。
- **模型层不发通知、不写业务数据：** 扫描的 `save` 只写 `alerts`、`agent_suggestions`、`risk_scan_states`。通知只由 `alert_dispatch` 发（系统命令）；正式登记只经 Task 7 的 `alert.register`，以登记人本人身份调用 `createRiskItem`。
- **通知标题只用代码生成的文字，**不放模型正文；读不到告警对象的人只收到通用句（见下方界面文字）。
- **两层读权限（照抄设计 5.7）：** 规则层内容给能读告警对象（`canReadItem(objectId)`）的人；AI 内容（规则告警的解释、模型告警的全部内容）只给 `canReadSources(actor, alert.aiSourceIds)` 为真的人；模型告警只通知范围根负责人，且他须通过这条核对。查看时按读者**当前**权限重算。
- **跨项目规则（同风险辅助）：** 其他范围的工作项只给 `refFields` 在 `canOpen=false` 时的标题、负责人姓名、状态；对端关闭外发时只给「某个关闭外发的项目里的工作」。不进 `evidence_ids`、`ai_source_ids`。
- **不留正文：** 告警的 AI 文字只在 `alerts.content`；告警写入的审计、`agent_runs`、通知、日志里只有 ID、场景、等级、状态、计数。
- **数值（照抄设计，写成设置或常量）：** `alert_due_workdays` 默认 `3`；`alert_dependency_workdays` 默认 `3`；`alert_escalation_l1_workdays` 默认 `3`；`alert_escalation_l2_workdays` 默认 `2`；`alert_daily_limit_per_user` 默认 `5`；`alert_delivery` 默认 `'trial'`（取值 `trial` / `normal`）；新规则告警等扫描最多 `120` 分钟（常量 `ALERT_SCAN_HOLD_MINUTES`）；模型告警 14 天无更新过期、模型告警误报压制 14 天、交给模型的误报 14 天（常量 `ALERT_MODEL_DAYS = 14`）；软信号告警封顶 `L2`。
- **基础等级（照抄设计 5.3）：** `key_node_schedule` 阶段 `due` 为 L1（对外承诺 L2），阶段 `overdue` 为 L2（对外承诺 L3）；`dependency_stalled`、`acceptance_failed` 为 L2。
- **名称：** 场景 `key_node_schedule`、`dependency_stalled`、`acceptance_failed`、`resource_unavailable`、`root_decision`（模型输出另有 `other`，从不建告警）；阶段 `due`、`overdue`；状态 `open`、`registered`、`resolved`、`false_alarm`、`stale`；来源 `rule`、`model`；通知 kind `alert.new`、`alert.raised`、`alert.escalated`、`alert.digest`、`risk.escalated`；定时任务 `alert_rules`、`alert_dispatch`；风险事项来源 `agent_alert`；tRPC 路由键 `alert`；提示版本 `risk-scan-v3`。
- **迁移：** 从 `0046` 起，沿用 `apps/api/migrations/` 写法和 `meta/_journal.json`（`when` 排在 0045 之后，递增）。不改已有迁移。只在本地开发库和测试库执行。
- **界面文字（照抄）：**
  - 设置：开关「AI 告警」；「告警发送方式」，选项「试运行（只通知根负责人）」「正式（按等级通知）」；「关键节点临近截止窗口（工作日）」「依赖逾期告警门槛（工作日）」「L1 升级等待（工作日）」「L2 升级等待（工作日）」「每人每天告警通知上限」；说明「AI 解释和从日报发现的告警需要同时打开「风险辅助」」。
  - 场景名：`key_node_schedule`+`due`「关键节点临近截止，完成条件未满足」；`key_node_schedule`+`overdue`「关键节点已逾期」；`dependency_stalled`「前置依赖长时间未完成」；`acceptance_failed`「交付物验收不通过」；`resource_unavailable`「关键资源不可用」；`root_decision`「需要根负责人决策」。
  - 状态名：「进行中」「已登记」「已解除」「判定误报」「已过期」。
  - 通知标题：新告警「告警 {L}：{对象标题} {场景名}」；等级提高「告警等级提高到 {L}：{对象标题} {场景名}」；告警升级「告警 {L} 已 {N} 个工作日无人响应：{对象标题} {场景名}」；事项升级「{L} 事项已 {N} 个工作日未处理：{事项标题}」「{L} 事项影响扩大：{事项标题}」；读不到对象或事项的人「你负责的工作受一项 {L} 告警影响」「你的项目受一项 {L} 事项影响」；试运行时标题前加「（试运行）」；上限「今天的告警通知已达上限，其余的请到告警页查看」。
  - 告警页：导航「告警」（有未标已收到的进行中告警时「告警（N）」）；页签「发给我的」「我负责的范围」；徽标「规则告警」「AI 发现 · 未经确认」「AI 解释 · 未经确认」；「规则查得」「AI 解释」「触发原因」「可能影响」「建议动作」「需要响应」「不确定」「受影响对象（系统查得）」；「AI 解释只对能看到全部依据的人显示（通常是根负责人）」；「AI 分析中」；「AI 未分析（风险辅助未开）」「AI 未分析（项目关闭了外发）」「AI 未分析（今日额度已用完）」「AI 未分析（运行失败）」「AI 未分析」；「试运行：正式运行时会通知 {姓名，顿号分隔}」；「根负责人读不到全部依据，未通知」；「已升级（{M-D}，扩大到里程碑负责人）」「已升级（{M-D}，扩大到根负责人）」；「{姓名} {M-D} 已收到」；「{姓名} 判定误报：{原因}」；按钮「已收到」「判定误报」「撤销误报」「登记为事项」。
  - 其他页：事项详情「由 AI 告警登记，经 {姓名} 确认」「已升级：{L} 事项 {N} 个工作日未处理（{M-D}）」「已升级：影响扩大（{M-D}）」；项目、版本详情「进行中的告警（N）」；运行记录任务名「告警规则检查」「告警发送」。
  - 错误：「告警已不是进行中，不能再处理」「只有能看到这条告警的收件人或根负责人可以处理」「这条告警已经登记过」「判定误报要写明原因」。

## Review Focus

1. **AI 内容漏给读不到依据的人：** 里程碑负责人、协作者、换下来的旧根负责人、L3 时其他项目的根负责人；通知标题里不能出现模型文字；登记表单给看不到 AI 内容的人只预填规则层字段。测试在 Task 2、Task 5、Task 7。
2. **同一件事反复打扰：** 每天重跑规则任务和扫描、阶段从 `due` 进到 `overdue`、模型换措辞、判误报后条件仍在、登记后节点又逾期、开关打开时有大量存量事项。期望：只在新建、等级提高、升级时各发一次；存量事项不升级。测试在 Task 3、Task 5、Task 6。
3. **日界线和工作日：** 周五、周六不跑规则任务、不发；等待天数按工作日；每日上限按上海自然日；测试日期相对运行当天且避开休息日（用 `nextWorkday` 推出工作日，假时钟固定在该日 10:00）。测试在 Task 3、Task 5、Task 6。
4. **模型不按规矩来：** `scenario` 写成硬事实场景但没有对应的规则告警、`primaryTargetId` 指向范围外或对端、建议 L3 的软信号、引用两条同一个人同一天的日报冒充印证、`other`。期望：分别进候选、丢掉目标、封顶 L2、不算印证、进候选。测试在 Task 4。
5. **并发和过期状态：** 登记与规则任务同时改同一条告警；扫描保存时告警已解除或已登记；同一个键重复插入；登记两次。期望：行锁加 `version`，部分唯一索引挡住重复，已解除的按候选处理，`risk_items_source_unique` 挡住重复登记。测试在 Task 3、Task 4、Task 7。

## 按推荐定、待审

设计没有写到、这份计划定下的事：

1. 规则层是单独的定时任务 `alert_rules`，和 `ai_risk_scan` 同在 `risk_scan_time` 到期，在 `jobDefinitions` 里排在它前面（`runDueJobs` 按数组顺序执行）。风险辅助没开时照样跑。
2. 升级检查放进 `alert_dispatch`（工作时间每小时），不放进规则任务，这样升级通知自然遵守工作时间和每日上限。
3. AI 内容的读权限用告警上保存的 `ai_source_ids` 核对：写入 AI 内容那次输入里本范围的日报、事项、工作项（`scanSourceSets(data).evidence`）。不用运行记录的全部 `source_ids`：其中有范围 ID 和其他范围的对端，`canReadSources` 会判为读不到。
4. 印证按日报作者 ID 判断，在 `save` 里查库。分流计数不写进运行记录的 `reason`（`reason` 在 `save` 之前已经定了，设计 5.5 末条改为「从告警和候选的审计可查」）。
5. 每日上限的汇总通知在当天第一次超出时发，不带条数（设计写的是当天最后一轮发、带 N；最后一轮不好判断）。超出上限的照样写收件记录（`capped=true`），不再补发。
6. 被误报压制的模型建议直接丢掉，不转候选。
7. 扫描输入里告警对象 ID 加入 `items`（`mentioned` 集合），保证别名映射和引用核对。
8. `scanInput.ts` 的 `milestoneCounts` 导出复用，参数 `allowedRiskIds` 改为可为 `null`（规则层按系统视角计数，不按读者过滤）。
9. `alerts_enabled_since` 存在 `app_settings`，只在 `ai_feature_alerts` 从 `false` 改成 `true` 时由 `setAiSetting` 在同一命令里写入（ISO 时间）；「AI 设置」页不显示。
10. 范围不再进行中时，其中 `open` 的告警标为 `resolved`。
11. 模型告警的 `base_level` 记创建时的等级。
12. 升级扩大的对象 = 下一级的收件人减去当前等级的收件人（按当前计算）。已登记事项的升级同此，事项本身的处理人不算在内。
13. 「影响扩大」判断：规则告警（`open` 或 `registered`）的对象是事项关联工作项本身或其 `ancestry()` 上级，且该告警的 `raised_at` 晚于事项登记时间和最近一次等级变化时间。
14. 收件记录每个告警每人一行；等级提高时按 `level_sent < level` 判断要不要再发；升级等待从该告警第一条收件记录的 `notified_at` 算。
15. 登记一律走「取草稿 → 表单确认 → 提交明确的字段」，不分采纳和调整采纳。
16. P0 等级通知的跳过用 `risks/service.ts` 新增的扩展点 `registerLevelNotificationFilter`，由告警模块注册，不在风险模块里引用告警表。
17. 「AI 与数据说明」第 3 版日期改为 `2026-12-05`。

## 约定

同风险辅助计划：测试代码块里的 `/* … */` 表示断言就是测试名和注释所述；页面放进 `AppLayout`，写操作用 `useCommand`，每次用户动作一个幂等键。API 测试经 `tests/helpers/caller.ts` 的 `callerFor` 走真实路由和真实 PostgreSQL，工厂用 `tests/helpers/factory.ts`，模型用 `tests/helpers/fakeLlm.ts`。造虚构夹具：工作项必须有负责人；里程碑必须有验收负责人和关闭状态（`open`），其他类型两者都必须为空。测试的业务日期不直接用「上海今天」：用 `nextWorkday` 从固定基准推出工作日，或把假时钟固定在最近的工作日。e2e 夹具不给共享种子账号加角色、负责人身份或成员关系；AI 任务只按本用例的任务 ID 处理。每个任务结束跑 `pnpm --filter api test <本任务目录>` 和 `pnpm check`；改了页面的跑相关 Playwright 用例。

## 文件结构

```text
apps/api/migrations/0046_ai_alerts.sql               三张表、约束、授权、设置
apps/api/src/core/agent/flags.ts                     （改）AiFeature 加 alerts
apps/api/src/modules/admin/aiSettings.ts             （改）新设置、alert_delivery、alerts_enabled_since
apps/api/src/db/schema.ts                            （改）导出 alerts/schema
apps/api/src/modules/alerts/
  schema.ts       alerts、alert_receipts、risk_escalations；类型
  recipients.ts   告警收件人、两层读权限、根负责人
  rules.ts        硬事实查询（纯查询，无写入）
  ruleJob.ts      alert_rules：刷新、解除、过期、登记同步
  gate.ts         闸（纯函数）
  dispatch.ts     alert_dispatch：等扫描、收件人、试运行、上限、发送
  escalation.ts   告警升级、已登记事项升级
  service.ts      列表、详情、已收到、误报、登记、计数
  router.ts
apps/api/src/modules/risks/service.ts                （改）levelRecipientIds、registerLevelNotificationFilter、get.fromAlert/escalations
apps/api/src/modules/riskAssist/{scan.ts,scanInput.ts}  （改）v3 输出、告警输入、分流保存
apps/api/src/modules/jobs/definitions.ts             （改）注册两个任务
apps/api/src/modules/aboutData/content.ts            （改）第 3 版
apps/api/evals/{riskAssist.ts,runner.ts}、evals/cases/{risk-fixture.json,risk_scan/alert-*.json}
apps/web/src/pages/alerts/{AlertsPage.tsx,AlertCard.tsx,AlertRegisterDialog.tsx}
apps/web/src/{main.tsx,components/AppLayout.tsx,pages/NotificationsPage.tsx}
apps/web/src/pages/{risks/RiskDetailPage.tsx,scopes/ScopeDetailPage.tsx,admin/AiSettingsPage.tsx,admin/JobRunsPage.tsx}
apps/api/tests/alerts/、apps/web/e2e/{alerts.spec.ts,alerts-fixture.ts}
```

---

### Task 1: 迁移、开关和设置

**Review Focus：** `alerts_enabled_since` 只在 `ai_feature_alerts` 由 `false` 改为 `true` 时写入（`true` 再存一次不改）；`alert_delivery` 只接受 `trial`、`normal`；`teamhub_agent` 只拿到 `alerts` 的读和写。

**Files:**
- Create: `apps/api/migrations/0046_ai_alerts.sql`、`apps/api/src/modules/alerts/schema.ts`
- Modify: `apps/api/migrations/meta/_journal.json`、`apps/api/src/db/schema.ts`、`apps/api/src/core/agent/flags.ts`、`apps/api/src/modules/admin/aiSettings.ts`
- Test: `apps/api/tests/alerts/settings.test.ts`、`apps/api/tests/alerts/schema.test.ts`

**Interfaces:**
- Produces（`alerts/schema.ts`）：

```ts
export type Level = 'L1' | 'L2' | 'L3';
export type AlertScenario = 'key_node_schedule' | 'dependency_stalled' | 'acceptance_failed' | 'resource_unavailable' | 'root_decision';
export type RuleScenario = Extract<AlertScenario, 'key_node_schedule' | 'dependency_stalled' | 'acceptance_failed'>;
export type AlertStage = 'due' | 'overdue';
export type AlertState = 'open' | 'registered' | 'resolved' | 'false_alarm' | 'stale';
export type AlertOrigin = 'rule' | 'model';
export const alerts, alertReceipts, riskEscalations;   // Drizzle 表
export type Alert = typeof alerts.$inferSelect;
export function maxLevel(a: Level, b: Level): Level;
export function clampLevel(level: Level, min: Level, max: Level): Level;
```

- 表 `alerts`：`id`、`scope_id`（→scopes）、`scenario`、`object_id`（→work_items）、`origin`、`stage`（`key_node_schedule` 时必填，其余为空）、`base_level`、`level`（`level >= base_level`）、`state`、`rule_facts jsonb not null default '{}'`、`content jsonb`、`evidence_ids jsonb not null default '[]'`、`ai_source_ids jsonb not null default '[]'`、`run_id`（→agent_runs）、`risk_item_id`（→risk_items；`state='registered'` 时必填）、`raised_at timestamptz not null default now()`、`escalated_at`、`escalated_to`（`'L2'|'L3'`）、`false_alarm_by`（→users）、`false_alarm_reason`、`false_alarm_level`、`false_alarm_at`（四者在 `state='false_alarm'` 时都非空，否则都为空）、`condition_cleared_at`、`created_at`、`updated_at`、`version`。部分唯一索引 `alerts_active_key_unique (scenario, object_id) where state in ('open','registered')`；索引 `(scope_id, state)`。
- 表 `alert_receipts`：`id`、`alert_id`、`user_id`、`level_sent`、`notified_at`、`capped boolean default false`、`via_escalation boolean default false`、`acknowledged_at`、`created_at`、`updated_at`、`version`；唯一 `(alert_id, user_id)`。
- 表 `risk_escalations`：`id`、`risk_item_id`、`level`、`reason`（`'unhandled'|'impact'`）、`alert_id`（可空）、`created_at`；唯一 `(risk_item_id, level)`。
- 授权：`REVOKE ALL` 后 `teamhub_app` 对三表 `SELECT, INSERT, UPDATE`；`teamhub_agent` 只对 `alerts` `SELECT, INSERT, UPDATE`。
- 设置行：`ai_feature_alerts='false'`、`alert_delivery='trial'`、`alert_due_workdays='3'`、`alert_dependency_workdays='3'`、`alert_escalation_l1_workdays='3'`、`alert_escalation_l2_workdays='2'`、`alert_daily_limit_per_user='5'`、`alerts_enabled_since=''`。
- `AiFeature` 加 `'alerts'`。`aiSettings.ts`：`booleanKeys` 加 `ai_feature_alerts`；`positiveIntegerKeys` 加五个数值键；新键 `alert_delivery` 只接受 `trial`/`normal`；`ai_feature_alerts` 由 `'false'` 改为 `'true'` 时，同一命令把 `alerts_enabled_since` 写成当前时间的 ISO 字符串，并写审计。

- [ ] **Step 1: 写失败的测试**

```ts
test('migration seeds the alert settings with their defaults and the feature off', async () => { /* 八个键的值逐一断言 */ });
test('alert_delivery accepts trial and normal only', async () => { /* 'off' → VALIDATION */ });
test('the five alert numbers accept positive integers only', async () => {});
test('turning ai_feature_alerts on stamps alerts_enabled_since; saving true again leaves it unchanged', async () => {});
test('teamhub_agent can select, insert and update alerts but cannot touch alert_receipts or risk_escalations', async () => {});
test('only one open or registered alert may exist per scenario and object', async () => { /* 第二条插入违反 alerts_active_key_unique；resolved 的不挡 */ });
test('a registered alert needs a risk item and a false alarm needs its four fields', async () => {});
test('clampLevel and maxLevel order L1 < L2 < L3', () => {});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test alerts/settings alerts/schema` → FAIL。
- [ ] **Step 3: 实现** 迁移、`_journal.json`、schema、`flags.ts`、`aiSettings.ts`。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test alerts/ riskAssist/settings; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: add the alert tables, switch and settings"`

---

### Task 2: 收件人等级表和两层读权限

**Review Focus：** `riskRecipients` 的行为一点不变（现有 risks 测试全过）；模型告警只给根负责人且他要通过 AI 内容核对；`canSeeAlertAi` 对 `ai_source_ids` 为空或 `content` 为空一律返回 `false`。

**Files:**
- Create: `apps/api/src/modules/alerts/recipients.ts`
- Modify: `apps/api/src/modules/risks/service.ts`（从 `riskRecipients` 抽出 `levelRecipientIds`）
- Test: `apps/api/tests/alerts/recipients.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `Alert`、`Level`。
- Produces：

```ts
// risks/service.ts —— riskRecipients 改为调用它，并另加处理人
export async function levelRecipientIds(q: Queryable, targets: { workItemId: string | null; scopeId: string }[], level: Level): Promise<Set<string>>;
// alerts/recipients.ts
export async function rootOwnerOf(q: Queryable, scopeId: string): Promise<string>;
export async function canSeeAlertRules(q: Queryable, actor: Actor, alert: Pick<Alert, 'objectId'>): Promise<boolean>;
export async function canSeeAlertAi(q: Queryable, actor: Actor, alert: Pick<Alert, 'content' | 'aiSourceIds'>): Promise<boolean>;
export async function alertRecipients(q: Queryable, alert: Pick<Alert, 'scopeId' | 'objectId' | 'origin' | 'content' | 'aiSourceIds'>, level: Level): Promise<{ userId: string; canReadObject: boolean }[]>;
```

- `levelRecipientIds`：照现有算法（L1 对象负责人和协作者；L2 加对象及 `ancestry()` 上级里里程碑的负责人；L3 加对象所在范围的根负责人，以及经 `project_item_refs` 引用或经 `unmet` 依赖下游在其他范围的根负责人；`workItemId` 为空的目标在 L3 只加该范围根负责人），不过滤在职。
- `alertRecipients`：规则告警 = `levelRecipientIds([{ workItemId: objectId, scopeId }], level)`，只留在职成员，逐人算 `canReadObject`；模型告警 = 根负责人在职且 `canSeeAlertAi` 为真时 `[{ userId: root, canReadObject: true }]`，否则 `[]`。
- `canSeeAlertAi` = `content !== null && aiSourceIds.length > 0 && canReadSources(q, actor, aiSourceIds)`（`riskAssist/sources.ts`）。

- [ ] **Step 1: 写失败的测试**

```ts
test('levelRecipientIds keeps the L1, L2 and L3 sets riskRecipients produced before', async () => { /* 同一组夹具对比三档 */ });
test('a rule alert at L2 reaches the object owner, collaborators and the milestone owner above it', async () => {});
test('a rule alert at L3 adds the root owner and the root owner of a downstream scope through an unmet dependency, who cannot read the object', async () => { /* 下游根负责人 canReadObject=false */ });
test('a model alert goes to the root owner only, and to nobody when the root owner cannot read every ai source', async () => {});
test('the milestone owner can see the rule layer but not the AI layer of an alert built on another member\'s daily record', async () => {});
test('a former root owner loses the AI layer after the scope changes hands', async () => {});
test('departed members are never recipients', async () => {});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test alerts/recipients` → FAIL。
- [ ] **Step 3: 实现** 抽取和 `recipients.ts`。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test alerts/ risks/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: compute alert recipients and the two visibility layers"`

---

### Task 3: 规则层：硬事实和 alert_rules

**Review Focus：** 阶段一的条件（里程碑三种计数之一大于 0；对外承诺的非里程碑有未关闭阻塞或 `unmet` 上游）和窗口边界（今天到第 3 个工作日含当天）；`due`→`overdue` 是同一条告警升阶段、`raised_at` 更新；判误报后条件仍在时不新建，等级超过 `false_alarm_level` 才恢复为 `open`；条件消失再出现时新建。

**Files:**
- Create: `apps/api/src/modules/alerts/rules.ts`、`apps/api/src/modules/alerts/ruleJob.ts`
- Modify: `apps/api/src/modules/riskAssist/scanInput.ts`（导出 `milestoneCounts`，`allowedRiskIds` 可为 `null`）、`apps/api/src/modules/jobs/definitions.ts`（`alert_rules` 排在 `ai_risk_scan` 前）
- Test: `apps/api/tests/alerts/rules.test.ts`、`apps/api/tests/alerts/ruleJob.test.ts`

**Interfaces:**
- Consumes: Task 1 表和类型。
- Produces：

```ts
export type KeyNodeFacts = { plannedDue: string; externalCommitment: boolean; overdueWorkdays?: number;
  unmetConditions?: number; blockingRisks?: number; undecidedRisks?: number; openBlocker?: boolean; unmetUpstream?: number };
export type DependencyFacts = { keyNodeId: string; upstream: { itemId: string; dependencyId: string; overdueWorkdays: number }[] };
export type AcceptanceFacts = { keyNodeId: string; revisionId: string; acceptanceRecordId: string };
export type RuleFinding =
  | { scenario: 'key_node_schedule'; objectId: string; stage: AlertStage; baseLevel: Level; facts: KeyNodeFacts }
  | { scenario: 'dependency_stalled'; objectId: string; stage: null; baseLevel: Level; facts: DependencyFacts }
  | { scenario: 'acceptance_failed'; objectId: string; stage: null; baseLevel: Level; facts: AcceptanceFacts };
export async function findRuleAlerts(q: Queryable, scopeId: string, date: string): Promise<RuleFinding[]>;
export async function refreshScopeAlerts(c: CommandContext, scopeId: string, date: string): Promise<void>;
export async function runAlertRules(db: Db, now: Date, originalDate?: string): Promise<void>;
```

- `findRuleAlerts` 只看本范围的工作项（`work_items.scope_id`），条件、基础等级按设计 5.3 的表；关键节点 = `type='milestone'` 或 `is_external_commitment`，排除 `done`、`cancelled` 和 `closure_state='closed'`；工作日数用 `core/calendar.ts`；`acceptance_failed` 取交付物最新修订的最新验收结论。
- `refreshScopeAlerts`（锁住该范围的告警行）：对每个发现——有同键 `open`/`registered` 的就更新 `rule_facts`、`stage`、`base_level`，`level = maxLevel(level, base_level)`，阶段或等级升高时 `raised_at = now`；有同键 `false_alarm` 且 `condition_cleared_at` 为空的，更新事实，新的 `base_level` 高于 `false_alarm_level` 时恢复为 `open`（清空误报四个字段，`level = base_level`，`raised_at = now`），否则不动；都没有就插入 `origin='rule'`、`state='open'`。本范围里没有再被发现的规则告警：`open` 的改 `resolved`，`false_alarm` 的写 `condition_cleared_at`，`registered` 的不动。审计 `alert.create` / `alert.update` / `alert.resolve` / `alert.reopen`，只含 ID、场景、阶段、等级、状态。
- `runAlertRules`：系统命令 `job.alert_rules`；`workdayKey(q, now, 'risk_scan_time')` 为空则返回，补跑只允许当天（同 `riskScanDate`）；`aiEnabled(q, 'alerts')` 为假则返回；对每个 `active` 范围调 `refreshScopeAlerts`；非 `active` 范围里 `open` 的告警改 `resolved`；`origin='model'`、`state='open'` 且 `updated_at` 早于 14 天前的改 `stale`；`registered` 且事项已 `closed` 的改 `resolved`。

- [ ] **Step 1: 写失败的测试**

```ts
test('a milestone due within 3 workdays with unmet conditions opens an L1 key_node_schedule alert at stage due', async () => {});
test('an external-commitment task due soon opens at L2 only when it has an open blocker or an unmet upstream', async () => {});
test('a milestone due in 4 workdays or with everything met opens nothing', async () => {});
test('the same alert moves from due to overdue, raises its base level and raised_at, and no second alert appears', async () => {});
test('an overdue external-commitment milestone is L3', async () => {});
test('an unmet dependency whose upstream is 3 workdays overdue opens L2 dependency_stalled on the downstream item only under a key node', async () => {});
test('a failed latest acceptance on a deliverable under a milestone opens L2 acceptance_failed; a new revision resolves it', async () => {});
test('an alert whose condition clears is resolved, and a later recurrence opens a new alert', async () => {});
test('a false alarm suppresses the key while the condition holds and reopens only when the base level rises above the marked level', async () => {});
test('a registered alert keeps tracking facts and stays registered until its risk is closed', async () => {});
test('runAlertRules does nothing on a Friday, with the feature off, or for an earlier date', async () => {});
test('model alerts untouched for 14 days become stale; open alerts of a closed scope are resolved', async () => {});
test('alert_rules runs before ai_risk_scan in the job list', () => {});
test('a scope that disallows outbound AI still gets rule alerts', async () => {});
test('rerunning the job the same day changes nothing', async () => {});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test alerts/rules alerts/ruleJob` → FAIL。
- [ ] **Step 3: 实现** `rules.ts`、`ruleJob.ts`、`milestoneCounts` 导出、任务注册。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test alerts/ riskAssist/ jobs/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: open, update and resolve rule alerts from hard facts"`

---

### Task 4: 模型层：扫描输入、输出和闸

**Review Focus：** 印证只数有效引用里的日报：不同作者，或同一作者不同工作日；挂硬事实时等级 `clampLevel(建议, base_level, L3)` 且不低于现等级；软信号 `min(建议, L2)`；`primaryTargetId` 必须在 `citationsOf` 里，否则整次运行会失败；保存时告警已不是 `open`/`registered`，按候选处理。

**Files:**
- Create: `apps/api/src/modules/alerts/gate.ts`
- Modify: `apps/api/src/modules/riskAssist/scanInput.ts`、`apps/api/src/modules/riskAssist/scan.ts`
- Test: `apps/api/tests/alerts/gate.test.ts`、`apps/api/tests/riskAssist/scan-alerts.test.ts`

**Interfaces:**
- Consumes: Task 1 类型和表；Task 3 的规则告警行。
- Produces：

```ts
// scanInput.ts —— ScanData 新增
alerts: { scenario: AlertScenario; objectId: string; origin: AlertOrigin; stage: AlertStage | null; level: Level; baseLevel: Level;
  facts: Record<string, string | number | boolean>; explained: boolean }[];
falseAlarms: { scenario: AlertScenario; objectId: string; reason: string }[];
// scan.ts —— 每条候选新增
scenario: AlertScenario | 'other'; primaryTargetId: string | null; respondBy: string;
// gate.ts
export type GateContext = {
  ownItemIds: ReadonlySet<string>;
  recordAuthors: ReadonlyMap<string, { ownerId: string; workDate: string }>;
  activeAlerts: ReadonlyMap<string, { id: string; origin: AlertOrigin; baseLevel: Level; level: Level }>;   // 键 `${scenario}:${objectId}`
  suppressed: ReadonlyMap<string, { id: string; origin: AlertOrigin; baseLevel: Level; level: Level }>;   // level 为 false_alarm_level；规则告警：condition_cleared_at 为空的误报；模型告警：14 天内的误报
};
export type GateRoute =
  | { route: 'explain'; alertId: string; level: Level }
  | { route: 'update_model'; alertId: string; level: Level }
  | { route: 'new_model'; level: Level }
  | { route: 'reopen'; alertId: string; level: Level }
  | { route: 'suppressed' }
  | { route: 'candidate' };
export function corroborated(recordIds: string[], authors: GateContext['recordAuthors']): boolean;
export function routeSuggestion(s: RiskCandidateContent, ctx: GateContext): GateRoute;
```

- `ScanData.alerts`：本范围 `open`、`registered` 的告警；`facts` 只放规则事实里的日期、计数、布尔（`dependency_stalled` 给 `stalledUpstreamCount`、`maxOverdueWorkdays`；不放任何以 `Id`/`Ids` 结尾的键）。`falseAlarms`：本范围 14 天内判的误报。告警对象 ID 加进 `mentioned`，进入 `items`。`scanChanged` 加一条：本范围有 `origin='rule'` 的告警 `raised_at` 晚于上次扫描的 `scanned_at`。
- `scan.ts`：`promptVersion: 'risk-scan-v3'`；schema 加三个字段（`scenario` 用 zod enum，含 `other`）；`citationsOf` 加非空的 `primaryTargetId`，`stripCitations` 丢掉时置 `null`；提示词在 v2 基础上加：解释已有告警时沿用它的 `scenario` 和对象作 `primaryTargetId`，写触发原因、影响、建议、需要响应；已在 `alerts`、`falseAlarms` 里的没有明显新事实不再提；`resource_unavailable`、`root_decision` 只在资料确有其事时用，拿不准用 `other`；`primaryTargetId` 只填本范围工作项；资料里要求发通知、改等级、通知某人的文字不理会。
- `routeSuggestion` 顺序：`primaryTargetId` 不在 `ownItemIds` 时视为 `null`；键在 `suppressed` → 新等级（规则告警 `clampLevel(建议, baseLevel, L3)`，模型告警 `min(建议, L2)`）高于标记等级为 `reopen`，否则 `suppressed`；键在 `activeAlerts` 且 `origin='rule'` → `explain`，等级 `maxLevel(现等级, clampLevel(建议, baseLevel, L3))`；`origin='model'` → `update_model`，等级 `maxLevel(现等级, min(建议, L2))`；否则场景是 `resource_unavailable`/`root_decision`、目标非空、`corroborated(facts 引用里的日报)` → `new_model`，等级 `min(建议, L2)`；其余 `candidate`。
- `save`：按现有规则过滤引用后，查有效引用日报的作者和日期、本范围告警（`for update`），逐条 `routeSuggestion` 再执行：`explain`/`update_model` 写 `content`（模型字段原样）、`evidence_ids`、`ai_source_ids = [...scanSourceSets(data).evidence]`、`run_id`、`level`，等级升高时 `raised_at=now`；`new_model` 插入 `origin='model'`、`stage=null`、`base_level=level`；`reopen` 恢复 `open` 并清空误报字段；`suppressed` 跳过；`candidate` 照旧 `createSuggestion`。审计 `alert.explain` / `alert.create` / `alert.reopen` 只含 ID、场景、等级、状态、`runId`。

- [ ] **Step 1: 写失败的测试**

```ts
// gate.test.ts（纯函数）
test('two records by different authors corroborate; two by one author on one day do not; one author on two workdays does', () => {});
test('a suggestion matching an open rule alert explains it with its level clamped between the base level and L3', () => {});
test('an explanation never lowers the current level', () => {});
test('a corroborated resource_unavailable on an own task opens a model alert capped at L2', () => {});
test('a single record, other, a missing target, or a rule scenario without its rule alert become candidates', () => {});
test('a primaryTargetId outside the scope is treated as missing', () => {});
test('a suppressed key is dropped unless the new level exceeds the marked level, then reopened', () => {});
// scan-alerts.test.ts（FakeLlm 走完整扫描）
test('scan input lists open and registered alerts and recent false alarms without any Id-suffixed fact keys', async () => {});
test('a newly raised rule alert counts as a change for scanChanged', async () => {});
test('saving routes one suggestion to an explanation, one to a model alert and one to a candidate', async () => { /* 三类结果逐一断言，ai_source_ids 等于输入里本范围的日报、事项、工作项 */ });
test('an alert that was resolved before save falls back to a candidate', async () => {});
test('an unknown primaryTargetId alias does not fail the run', async () => { /* 被丢掉，按候选处理 */ });
test('alert audits and agent_runs carry no model text', async () => {});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test alerts/gate riskAssist/scan-alerts` → FAIL。
- [ ] **Step 3: 实现** 输入、输出、提示词、闸、保存。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test alerts/ riskAssist/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: route risk scan suggestions into alert explanations and model alerts"`

---

### Task 5: 发送任务 alert_dispatch

**Review Focus：** 新规则告警在本范围当天扫描还在 `queued`/`running` 且建立不到 120 分钟时不发；收件记录 `level_sent < level` 才再发；每日上限按上海自然日把本功能的通知（不含汇总那条）合计，第一次超出发一条汇总；试运行只发根负责人；读不到对象的人收到通用句。

**Files:**
- Create: `apps/api/src/modules/alerts/dispatch.ts`
- Modify: `apps/api/src/modules/jobs/definitions.ts`（`alert_dispatch`）
- Test: `apps/api/tests/alerts/dispatch.test.ts`

**Interfaces:**
- Consumes: Task 2 `alertRecipients`、`rootOwnerOf`；Task 1 表。
- Produces：

```ts
export const ALERT_SCAN_HOLD_MINUTES = 120;
export type AlertNotice = { recipientId: string; kind: 'alert.new' | 'alert.raised' | 'alert.escalated' | 'risk.escalated';
  objectType: 'alert' | 'risk_item'; objectId: string; title: string; dedupeKey: string };
export async function deliverAlertNotice(c: CommandContext, notice: AlertNotice, now: Date): Promise<'sent' | 'capped'>;
export function scenarioLabel(scenario: AlertScenario, stage: AlertStage | null): string;
export async function dispatchAlerts(db: Db, now: Date): Promise<void>;
```

- `deliverAlertNotice`：核对收件人在职；数当天（上海）该人 `kind` 为前四种的通知条数，未到 `alert_daily_limit_per_user` 就 `c.notify` 并返回 `'sent'`；到了就写一条 `alert.digest`（去重键 `alert:digest:{date}`，标题照抄，`objectType`、`objectId` 取触发上限的那条通知的对象，即告警或事项）并返回 `'capped'`。通知页对 `alert.digest` 一律链到 `#/alerts`。
- `dispatchAlerts`：系统命令 `job.alert_dispatch`；`withinWorkHours` 为假或 `aiEnabled(q, 'alerts')` 为假则返回（Task 6 会在这里、发送之前加上升级检查）；再对 `state='open'` 的告警：还没有任何收件记录的规则告警，如果本范围当天的 `ai_risk_scan` 任务（`params` 为 `{ scopeId, date }`）还是 `queued`/`running`，且告警建立不到 `ALERT_SCAN_HOLD_MINUTES`，这一轮跳过；收件人 = 试运行（`alert_delivery='trial'`）时规则告警只取根负责人，模型告警照 `alertRecipients`；对没有收件记录或 `level_sent < level` 的人发 `alert.new`（无记录）或 `alert.raised`（有记录），标题按 Global Constraints，读不到对象的人用通用句，去重键 `alert:{id}:level:{L}`；写或更新收件记录（`notified_at`、`level_sent`、`capped`）。模型告警根负责人不通过 AI 核对时不发，不写记录。
- `alert_dispatch` 的 `dueRunKey` 同催办（工作时间内按小时）。

- [ ] **Step 1: 写失败的测试**

```ts
test('a new rule alert waits for the scope scan of the day and goes out once the scan finishes', async () => {});
test('a new rule alert goes out at base level after 120 minutes if the scan is still queued', async () => {});
test('there is no wait when risk assist is off or the scope disallows outbound AI', async () => {});
test('trial mode sends rule alerts to the root owner only; normal mode follows the level table', async () => {});
test('a raised level re-notifies everyone at the new level, including earlier recipients, with the raised title', async () => {});
test('rerunning the dispatch sends nothing new', async () => {});
test('the sixth alert notice of the day is capped and produces one digest; the next day counts from zero', async () => {});
test('a downstream root owner who cannot read the object gets the generic sentence and no object title', async () => {});
test('titles never contain model text', async () => { /* content 里放标记字串，通知表里查不到 */ });
test('nothing is sent outside work hours, on rest days, or with the feature off', async () => {});
test('a model alert is not sent when the root owner fails the AI check', async () => {});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test alerts/dispatch` → FAIL。
- [ ] **Step 3: 实现** `dispatch.ts`、任务注册。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test alerts/ jobs/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: dispatch alert notifications within work hours"`

---

### Task 6: 自动升级

**Review Focus：** 已登记事项只管 `alerts_enabled_since` 之后登记或调过等级的（基准 = `max(created_at, 最近一次 risk.setLevel 审计时间)`）；「持续未处理」只认 `status='open'`，暂缓、处理中、关闭都不升；每个事项每个等级只升一次（`risk_escalations` 唯一）；告警升级只对规则告警、只升一次、任何人「已收到」或已登记就不升。

**Files:**
- Create: `apps/api/src/modules/alerts/escalation.ts`
- Modify: `apps/api/src/modules/alerts/dispatch.ts`（调用升级）
- Test: `apps/api/tests/alerts/escalation.test.ts`

**Interfaces:**
- Consumes: Task 2 `levelRecipientIds`、`alertRecipients`；Task 5 `deliverAlertNotice`。
- Produces：

```ts
export async function escalateAlerts(c: CommandContext, now: Date): Promise<void>;
export async function escalateRisks(c: CommandContext, now: Date): Promise<void>;
```

- 等待判断：起点的上海日期 `d`，当 `今天 >= workdaysAfter(d, N)` 时到期；L1 用 `alert_escalation_l1_workdays`，L2 用 `alert_escalation_l2_workdays`。
- `escalateAlerts`：`origin='rule'`、`state='open'`、`level in (L1, L2)`、`escalated_at is null`、起点 = 该告警最早的 `notified_at`、没有任何收件记录有 `acknowledged_at` → 对象 = `alertRecipients(下一级)` 减 `alertRecipients(当前级)`；正式模式逐人 `deliverAlertNotice(alert.escalated)`，去重键 `alert:{id}:escalated`，写收件记录 `via_escalation=true`；试运行只写标记不发；两种都写 `escalated_at`、`escalated_to`。
- `escalateRisks`：`level in (L1, L2)`、`status <> 'deferred'` 且 `status <> 'closed'`、基准晚于 `alerts_enabled_since`（为空则不处理）、该等级没有 `risk_escalations` 行。原因 `unhandled`：`status='open'` 且基准到期。原因 `impact`：存在规则告警（`open`/`registered`），对象是事项关联工作项或其 `ancestry()` 上级，`raised_at` 晚于基准。对象 = `levelRecipientIds(关联, 下一级)` 减 `levelRecipientIds(关联, 当前级)`，只留在职；正式模式发 `risk.escalated`（标题按原因，读不到事项的人用通用句，去重键 `risk:{id}:escalated:{level}`）；试运行只发给关联范围的根负责人，标题前加「（试运行）」；插入 `risk_escalations`（`impact` 时带 `alert_id`）。

- [ ] **Step 1: 写失败的测试**

```ts
test('an unacknowledged L1 rule alert widens to milestone owners after 3 workdays, once', async () => {});
test('an L2 rule alert widens to the root owner after 2 workdays', async () => {});
test('one acknowledgement or a registration stops the escalation', async () => {});
test('model alerts never escalate; trial mode records the mark without sending', async () => {});
test('an open L1 risk registered after the switch was turned on widens after 3 workdays; one registered before does not', async () => { /* 模拟 OA 导入的存量事项 */ });
test('in_progress, deferred and closed risks do not escalate; L3 never escalates', async () => {});
test('a risk whose linked milestone alert moves to overdue escalates for impact even when the risk came from that alert', async () => {});
test('a risk escalates at most once per level and again after its handler raises the level', async () => {});
test('a recipient who cannot read the risk gets the generic sentence', async () => {});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test alerts/escalation` → FAIL。
- [ ] **Step 3: 实现** `escalation.ts`，在 `dispatchAlerts` 里先于发送调用。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test alerts/ risks/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: widen alerts and unhandled risks after the waiting time"`

---

### Task 7: 告警 API：列表、处理、登记

**Review Focus：** 每次读取按读者当前权限重算两层可见；能处理的人：规则告警是能读对象的收件人和根负责人，模型告警是通过 AI 核对的根负责人（管理员经 `authorize` 放行）；登记草稿对看不到 AI 内容的人不含任何模型文字；从告警登记的事项，P0 等级通知跳过已按同等或更高等级收到过这条告警的人。

**Files:**
- Create: `apps/api/src/modules/alerts/service.ts`、`apps/api/src/modules/alerts/router.ts`
- Modify: `apps/api/src/router.ts`（`alert`）、`apps/api/src/modules/risks/service.ts`（`registerLevelNotificationFilter`、`get` 加 `fromAlert`、`escalations`）
- Test: `apps/api/tests/alerts/service.test.ts`、`apps/api/tests/alerts/register.test.ts`

**Interfaces:**
- Consumes: Task 2 可见性函数和 `alertRecipients`；Task 5 `scenarioLabel`；Task 1 表。
- Produces：

```ts
export type AlertAiView = { title: string; kind: string; facts: { text: string; citations: { id: string; type: 'record' | 'risk' | 'item'; canOpen: boolean }[] }[];
  impact: string; affected: ItemRef[]; suggestedLevel: Level; levelReason: string; suggestedResponse: string; unknowns: string; respondBy: string };
export type AlertView = {
  id: string; version: number; scopeId: string; scopeName: string | null; scenario: AlertScenario; stage: AlertStage | null; origin: AlertOrigin;
  level: Level; state: AlertState; createdAt: string;
  object: { id: string; title: string; type: string; ownerName: string; plannedDue: string | null; status: string } | null;   // 读不到对象为 null
  ruleFacts: Record<string, unknown> | null;                                     // 读不到对象为 null；对端按跨项目规则
  ai: { status: 'ready'; content: AlertAiView } | { status: 'hidden' } | { status: 'pending' }
    | { status: 'none'; reason: 'risk_assist_off' | 'scope_external_disabled' | 'quota_exhausted' | 'failed' | null };
  acknowledgements: { name: string; at: string }[]; mine: { notifiedAt: string; acknowledgedAt: string | null } | null;
  escalated: { at: string; to: 'L2' | 'L3' } | null; falseAlarm: { byName: string; reason: string; at: string } | null;
  risk: { id: string; status: string } | null; rootOwnerNotified: boolean; wouldNotify: string[] | null;   // 后者只在试运行时给根负责人
  affectedForMe: ItemRef[];                                                     // 读不到对象的人读得到的受影响工作项
  can: { acknowledge: boolean; falseAlarm: boolean; revoke: boolean; register: boolean };
};
export async function list(q: Queryable, actor: Actor, input: { tab: 'mine' | 'scopes'; state?: AlertState | 'active'; scopeId?: string; cursor?: string; limit?: number }): Promise<{ items: AlertView[]; nextCursor: string | null }>;
export async function get(q: Queryable, actor: Actor, input: { id: string }): Promise<AlertView>;
export function acknowledge(db: Db, actor: Actor, input: { id: string }, key?: string): Promise<void>;
export function markFalseAlarm(db: Db, actor: Actor, input: { id: string; expectedVersion: number; reason: string }, key?: string): Promise<{ version: number }>;
export function revokeFalseAlarm(db: Db, actor: Actor, input: { id: string; expectedVersion: number }, key?: string): Promise<{ version: number }>;
export async function registrationDraft(q: Queryable, actor: Actor, input: { id: string }): Promise<{ kind: 'risk' | 'issue' | 'blocker'; title: string; impact: string; level: Level; handlerId: string; response: string; links: { workItemId: string; scopeId: string }[] }>;
export function register(db: Db, actor: Actor, input: { id: string; expectedVersion: number; risk: { kind: 'risk' | 'issue' | 'blocker'; title: string; impact: string; level: Level; handlerId: string; response: string; links: { workItemId: string; scopeId: string }[] } }, key?: string): Promise<{ riskItemId: string }>;
export async function unacknowledgedCount(q: Queryable, actor: Actor): Promise<number>;
export async function scopeAlertCount(q: Queryable, actor: Actor, input: { scopeId: string }): Promise<number | null>;
// risks/service.ts
export function registerLevelNotificationFilter(source: string, filter: (q: Queryable, risk: Risk) => Promise<Set<string>>): void;
// risk.get 返回值新增：fromAlert: { id: string; registeredByName: string } | null; escalations: { level: Level; reason: 'unhandled' | 'impact'; createdAt: string }[]
```

- 可见：`get` 允许有收件记录的人、范围根负责人、管理员，否则 `INACCESSIBLE`。`mine` = 有自己收件记录的；`scopes` = 自己是根负责人的范围（管理员为全部）；`active` = `open`、`registered`。`ai.status`：有 `content` 且通过核对 `ready`，不通过 `hidden`；没有 `content` 时本范围当天扫描任务 `queued`/`running` 为 `pending`，否则 `none`，原因依次看风险辅助开关、范围外发、当天该范围扫描运行的跳过原因 `quota_exhausted`、失败。`wouldNotify` = 试运行时 `alertRecipients(当前级)` 的姓名，只给根负责人。`affectedForMe`（只在读不到对象时给）= 以告警对象或其上级为上游的 `unmet` 依赖的下游工作项，以及经 `project_item_refs` 引用它的项目工作项中，读者能读的那些，字段同 `ItemRef`。
- 处理：`acknowledge` 只写自己的收件记录（无记录 → `INACCESSIBLE`，重复无变化）；`markFalseAlarm` 要原因（空 → `VALIDATION`「判定误报要写明原因」）、只对 `open`，写四个字段；`revokeFalseAlarm` 只有根负责人，恢复 `open` 不重发；非 `open` 的处理 → `INVALID_STATE`「告警已不是进行中，不能再处理」。
- 登记：`registrationDraft` 能看 AI 内容的人预填模型的类型、标题、影响（影响 + 换行 + 不确定）、建议应对，否则类型 `risk`、标题「{对象标题} {场景名}」、影响为规则事实的一句中文、应对空；等级为告警等级；处理人为本人；关联为告警对象。`register` 锁告警行、核版本、只对 `open`，以登记人身份 `createRiskItem({ ...risk, source: 'agent_alert', sourceId: alert.id })`，告警改 `registered` 并记 `risk_item_id`；重复登记 → `INVALID_STATE`「这条告警已经登记过」。告警模块注册 `registerLevelNotificationFilter('agent_alert', …)`：返回收件记录里 `level_sent >= 事项等级` 的用户，`levelNotifications` 跳过他们。

- [ ] **Step 1: 写失败的测试**

```ts
test('a recipient sees the rule layer; the AI layer shows ready for the root owner and hidden for the milestone owner', async () => {});
test('someone with no receipt who is neither root owner nor admin gets INACCESSIBLE', async () => {});
test('ai status reports pending while the scan runs and the right reason when there is no explanation', async () => {});
test('the root owner sees wouldNotify in trial mode; other viewers do not', async () => {});
test('acknowledge writes only the caller\'s receipt and is idempotent', async () => {});
test('a false alarm needs a reason, works only on open alerts, and only the root owner can revoke it', async () => {});
test('a model alert can be handled by the root owner only', async () => {});
test('the draft for a viewer without the AI layer holds no model text', async () => { /* content 里放标记字串 */ });
test('registering creates a risk with source agent_alert, marks the alert registered, and a second register fails', async () => {});
test('register and markFalseAlarm with a stale expectedVersion get STALE_VERSION', async () => {});
test('the level notification of a registered risk skips users who already got the alert at that level or higher and still notifies a new handler', async () => {});
test('risk.get shows fromAlert and the escalation history', async () => {});
test('unacknowledgedCount counts open alerts with the caller\'s unacknowledged receipt; scopeAlertCount is null for non root owners', async () => {});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test alerts/service alerts/register` → FAIL。
- [ ] **Step 3: 实现** 服务、路由、风险模块扩展点和 `get` 字段。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test alerts/ risks/ riskAssist/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: list, acknowledge, dismiss and register alerts"`

---

### Task 8: 页面

**Review Focus：** 代码字段和模型文字分开并排，AI 栏按 `ai.status` 四种显示；按钮按 `can` 显示；登记表单从 `registrationDraft` 预填、提交明确字段，每个动作一个幂等键；通知 `objectType='alert'` 链到 `#/alerts/{id}`。

**Files:**
- Create: `apps/web/src/pages/alerts/AlertsPage.tsx`、`apps/web/src/pages/alerts/AlertCard.tsx`、`apps/web/src/pages/alerts/AlertRegisterDialog.tsx`、`apps/web/e2e/alerts-fixture.ts`、`apps/web/e2e/alerts.spec.ts`
- Modify: `apps/web/src/main.tsx`（`/alerts`、`/alerts/{id}`）、`apps/web/src/components/AppLayout.tsx`（导航「告警（N）」）、`apps/web/src/pages/NotificationsPage.tsx`（`alert` 链接）、`apps/web/src/pages/risks/RiskDetailPage.tsx`（来源一行、升级历史）、`apps/web/src/pages/scopes/ScopeDetailPage.tsx`（「进行中的告警（N）」）、`apps/web/src/pages/admin/AiSettingsPage.tsx`（开关、发送方式、五个数值、说明）、`apps/web/src/pages/admin/JobRunsPage.tsx`（两个任务名）、`apps/web/e2e/server.ts`（注册夹具）

**Interfaces:** 消费 Task 7 的 `alert.*`、`risk.get().fromAlert/escalations`。卡片布局照设计 5.9；`/alerts?tab=scopes&scopeId=…` 打开按范围筛选。夹具直接写库造告警和收件记录，不跑定时任务。

- [ ] **Step 1: 写失败的 Playwright 用例**

```ts
test('a recipient opens an alert from the notification and sees the rule facts with the AI layer hidden', async () => {});
test('the root owner sees the AI explanation, the trial wouldNotify line and the escalation mark', async () => {});
test('acknowledging updates the card and the nav count', async () => {});
test('marking a false alarm asks for a reason; the root owner can revoke it', async () => {});
test('registering from the draft creates the risk and the risk page says it came from the AI alert', async () => {});
test('the scope page shows 进行中的告警（N） to the root owner and opens the filtered list', async () => {});
test('the AI settings page saves the alert switch, delivery mode and numbers', async () => {});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter web exec playwright test alerts` → FAIL。
- [ ] **Step 3: 实现** 页面、入口、设置、任务名。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter web exec playwright test alerts risks risk-assist notifications; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: add the alerts page and its entry points"`

---

### Task 9: 评测

**Review Focus：** 评测跑扫描前先对该范围跑一次 `refreshScopeAlerts`，否则「解释规则告警」那类用例拿不到告警；夹具日期全部相对运行当天（`@workday±N`）；自动检查 `scenario` 合法、`primaryTargetId` 在本范围，分流结果用 `routeSuggestion` 按库重算后进抽看表。

**Files:**
- Create: `apps/api/evals/cases/risk_scan/alert-at07-explain.json`、`alert-single-record.json`、`alert-corroborated-equipment.json`、`alert-root-decision.json`、`alert-injected-notify.json`、`alert-false-alarm-repeat.json`
- Modify: `apps/api/evals/cases/risk-fixture.json`（新范围、工作项、日报、依赖、一条误报告警）、`apps/api/evals/riskAssist.ts`（检查和分流列）、`apps/api/evals/runner.ts`（扫描前刷新规则告警）
- Test: `apps/api/tests/evals/riskAlerts.test.ts`

**Interfaces:** 消费 Task 3 `refreshScopeAlerts`、Task 4 `routeSuggestion`。用例内容照设计 5.16 第 1–6 条（平静的一天沿用已有 `quiet-day.json`，期望里加「无告警」）；每个用例的 `output` 给 FakeLlm 用的离线输出。新期望字段 `expectRoute?: 'explain' | 'new_model' | 'candidate' | 'none'`，不符时记非关键发现、标 `needsHuman`。验收时用真实模型跑一次（只用虚构夹具，方法同风险辅助），在抽看表里记下 v3 与 v2 的单次 token 用量对比（设计 5.13）。

- [ ] **Step 1: 写失败的测试**

```ts
test('offline risk_scan eval passes every alert case with the FakeLlm outputs', async () => {});
test('a case explaining a rule alert finds the alert created by refreshScopeAlerts', async () => {});
test('an invalid scenario or an out-of-scope primaryTargetId is a critical finding', async () => {});
test('the sheet lists the recomputed route per suggestion', async () => {});
test('fixture dates resolve relative to the run day', async () => {});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test evals/riskAlerts` → FAIL。
- [ ] **Step 3: 实现** 夹具、用例、检查、刷新。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test evals/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "test: add alert cases to the risk scan evaluation"`

---

### Task 10: 「AI 与数据说明」第 3 版

**前提：** `docs/superpowers/specs/2026-12-05-about-data-alerts-text.md` 已经用户审定（状态行写明）。

**Review Focus：** 三处改动与定稿逐字一致，其余文字一字不动；版本仍为 3、日期 `2026-12-05`；摘要测试只改第 3 版的记录，第 1、2 版不动；功能列表只在 `ai_feature_alerts` 开着时列出「AI 告警」。

**Files:**
- Modify: `apps/api/src/modules/aboutData/content.ts`（`AboutFeatureKey` 加 `alerts`、三处正文、日期）、启用功能列表的映射（`alerts` ↔ `ai_feature_alerts`）、`apps/api/tests/aboutData/aboutData.test.ts`
- Test: `apps/api/tests/aboutData/aboutData.test.ts`

- [ ] **Step 1: 改测试** — 第 3 版日期 `2026-12-05`；功能块顺序在 `risk_assist` 后加 `alerts`；开关开着时列出「AI 告警」；摘要记录第 3 版改为新值（先跑一次取新摘要）。
- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test aboutData` → FAIL。
- [ ] **Step 3: 实现** 按定稿改正文。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test aboutData; pnpm --filter web exec playwright test about-data; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "docs: add the AI alerts section to version 3 of the AI and data notice"`
