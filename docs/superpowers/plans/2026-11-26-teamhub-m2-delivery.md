# TeamHub M2（交付可信）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal：** 在 M1 + MA 的基础上，补齐 P0 的「交付可信」部分：验收条件、交付物的成果修订与验收、项目引用版本修订、验收型和条件型依赖、里程碑关闭、版本发布、项目部分交付和交付完成、结项与取消，以及它们在工作中心、结构化汇总里的出口。

**Architecture：** 按技术设计第 4 节的模块划分新建 `conditions`、`deliverables`、`milestones`、`delivery` 四个模块，全部写操作走现有 `runCommand`（权限、幂等、业务、审计、通知同一事务），历史类表按第 5.4 节只追加。交付物的状态、验收负责人、依赖的「阻塞」标记都在读取时计算，不存储。依赖状态在修订提交、验收记录写入的同一事务里由 `dependencies` 模块的钩子更新。

**Tech Stack：** 同 M1 计划。不引入新依赖。

**Spec：**
- 规格 `docs/requirements/TeamHub_产品需求规格说明书_V0.9.md`：2.3、2.4、FR-02、FR-04、FR-06 第 3 和第 6 类、FR-16 P0 部分、FR-17、FR-20、5.4、AT-09、AT-14、AT-16、AT-17、AT-22、AT-23 第 1–2 项、第九章阶段规则
- 技术设计 `docs/superpowers/specs/2026-11-01-teamhub-p0-design.md`：5.1–5.5、6.3、6.4、6.6、7.4–7.7、8.2、8.3、第 9 节、第 15 节
- 业务规则以规格为准；设计与规格不一致处见下方「按推荐定、待审」第 1 条。

**前提：** M1 计划 Task 1–22、MA 计划 Task 1–14 已完成，以及 2026-11-26 之前合入 main 的修复。名称以现有代码为准；本计划写的名字和代码对不上时，以代码为准并在自报风险里说明。

## Global Constraints

- M1、MA 计划的 Global Constraints 全部适用（中文界面；写操作经 `runCommand` 并写带前后值的审计；管理员放行只在 `authorize`，业务规则对管理员同样生效；无权限和不存在同为 `INACCESSIBLE`；不做项目级锁或项目级版本号；业务日期是 `YYYY-MM-DD`、按 Asia/Shanghai；不做按人排名；测试只用虚构数据和连接池）。
- **只追加：** `acceptance_condition_versions`、`revisions`、`revision_reviews`、`acceptance_records`、`milestone_close_decisions`、`release_publications`、`project_deliveries` 建表后执行 `SELECT public.protect_append_only('public.<表名>')`；测试用 `teamhub_app` 直接 UPDATE、DELETE 要被拒绝。
- **迁移：** 每个任务自己的迁移文件，从 `0027` 起按任务顺序编号，沿用 `apps/api/migrations/` 现有写法和 `meta/_journal.json`。不改已有迁移。只在本地开发库和测试库执行。
- **不动 AI：** 不改任何 AI 提示词、AI 输入的组装和 AI 功能开关；`DailySummary` 新增的字段不进入 AI 汇总的输入（`aiSummary` 按字段取用，新增字段时用测试锁住）。
- **不做 P1：** 不做依赖网络图、AGENT 完成审查与复盘、NAS 读取与内容指纹核对。页面不出现这些入口，不显示占位内容。
- **不做 M3：** 没有基线和变更申请。凡是规格写「按 FR-03 处理」「调出基线」的分支，本阶段不提供入口，也不预留按钮。
- **界面文字（照抄）：** 交付物状态「未提交」「已提交」「验收中」「验收通过」「验收未通过」「要求补充」；修订核验「已固定」「未核验」；里程碑关闭「未申请关闭」「关闭申请中」「已关闭」；依赖类型「完成型」「验收型」「条件型」，依赖状态「未满足」「已满足」「已取消」，复核「待复核」；版本「已发布」；项目「部分交付」「交付完成」「已结项」「已取消」。
- **状态分开显示（AT-14）：** 任务执行状态、交付物验收状态、里程碑关闭状态、版本发布状态、项目交付状态是五个独立的值，任何一个都不由另一个推出或显示成另一个。
- 跨项目只露出标题、负责人和状态（沿用 MA Task 6 的 `ItemRef`/`canOpen`）；没有读权限的人从依赖、引用、通知、待办、汇总里都看不到修订内容和验收记录。

## Review Focus

1. **依据在确认之间变了：** 申请关闭后，又提交了新修订、登记了新问题或改了必要条件。之前的确认作废，本次确认不算数，已确认的人收到重新确认的通知。测试在 Task 5。
2. **已满足之后又来了新修订或更正：** 验收型依赖已满足后，上游交付物提交新修订，或所依据修订的通过结论被更正为不通过。依赖保持已满足并标「待复核」，通知下游负责人；不自动改成未满足。测试在 Task 4。
3. **负责人中途更换或离职：** 验收负责人、根负责人在交付物待验收、里程碑关闭申请中途更换。待办随之转给新的人（查询得出，不迁移），已有决定保留；离职的人不能再做决定。测试在 Task 2、Task 5。
4. **两人同时操作：** 验收负责人和根负责人同时确认关闭，只产生一条关闭记录；同一修订被重复提交验收结论（重复点击），只记一条。测试在 Task 5、Task 2。
5. **看不到项目的人：** 下游负责人看不到上游项目时，依赖列表、待办和通知只露出标题、负责人和状态；结构化汇总里的交付和验收变化遵守现有可见范围。测试在 Task 4、Task 9。

## 按推荐定、待审

设计和规格没有写死、这份计划定下的事：

1. **依赖网络图不做。** 设计第 15 节把它列在 M2，但规格 FR-04 第 10 条和第九章 P1 写明它属于后续阶段；业务规则以规格为准。前置和后续依赖仍按列表显示（已有）。
2. **没有基线时，验收条件直接改：** 每次修改生成新版本，已有验收记录仍指向原版本。里程碑和交付物的条件由该工作项的编辑者维护（`canEditItem`），版本发布条件由版本根负责人维护。版本发布后，发布条件不再能改；里程碑关闭申请中或已关闭时，必要条件不能改（重新打开后可以）。M3 再把基线内的条件改为走变更。
3. **交付物的验收负责人在读取时计算：** 最近的祖先里程碑的验收负责人；没有里程碑祖先时为所属项目或版本的根负责人。负责人更换后待办自然转给新的人。
4. **验收结论规则：** 「验收通过」要求当时全部有效条件都判为满足；「验收未通过」「要求补充」必须写发现的问题。新结论只能记在交付物最新的修订上；更正只能针对某条修订当前的结论，且覆盖与被更正记录相同的条件版本。
5. **里程碑关闭的闸门是必要验收条件和阻断事项**（设计 7.6），不是「全部交付物通过验收」。清单里显式标出未提交、未通过的交付物，由验收负责人据此判定条件或退回。验收负责人确认时逐条填写必要条件的判定结果，存在 `milestone_close_decisions.condition_results`（设计 6.6 没列这个字段，这里补上）。
6. **不影响关闭的遗留问题：** 判定为「不阻断」时，必须已有处理人、截止日期（或写明无法确定的原因）、应对措施，并填写接受依据（写进该事项历史）。里程碑关闭后，判为不阻断的遗留问题只能由该里程碑的验收负责人关闭。
7. **版本发布要求全部发布条件判为满足**，规格没有给版本发布留例外。没有发布条件的版本可以直接发布。
8. **项目交付完成的覆盖口径：** 没有基线时，「项目交付物」指该项目自己的、未取消的交付物工作项，每一个都要被某条交付记录覆盖过。未完成内容本阶段只能由后续交付记录标为「已履行」结束；「调出基线」到 M3 提供。
9. **问题关联到已关闭、已发布、已交付的记录**（FR-17 成果修订规则第 5 条、AT-16 第 3 项）：在 `risk_item_links` 上加三个可空外键，同时照常填 `scope_id` 或 `work_item_id`，可见范围仍按现有规则计算，不另开口子。
10. **项目和版本的结项、取消：** 项目必须先「交付完成」才能结项，版本必须先「已发布」才能结项；取消只允许在草稿或进行中，必须写原因。都由根负责人操作。
11. **分支：** M2 在长期分支 `feat/m2` 上开发，切换（约 12-06）后再合入 main。main 上切换前收尾批次若需要迁移，M2 合入时把自己的迁移顺延重新编号。

### 执行中定下的（2026-11-26/27，按推荐定、待审）

12. **有修订、验收条件、关闭申请或关闭记录的工作项不能改类型；上游有有效验收型依赖的交付物也不能改类型。** 改了类型，验收历史和关闭记录就失去入口，验收型依赖失去依据。代价：要换类型只能取消后重建。
13. **项目只能引用版本交付物的原始修订**，不能引用一条引用修订（防止多层引用把原本隐藏的成果内容带出来）。
14. **关闭申请中冻结必要条件**（第 2 条）优先于原 Task 5 测试里「条件改版」一例；「清单变了、确认作废」改用新修订、新问题、验收结论变化来测。
15. **判定为不阻断时，接受依据存在事项上（`risk_items.closure_basis`）**；应对措施或期限资料被清空，判定自动作废；没有依据的旧「不阻断」判定按未判定处理。
16. **关闭时把接受的遗留问题写进关闭记录**；在重新打开之前，这些问题只能由该里程碑的验收负责人或管理员关闭，与事项后来的关联和判定无关。
17. **关闭确认按角色计算**：换人后，该角色已有的有效确认继续有效；关闭判断和「待确认关闭」待办共用一个函数。
18. **一个事项关联了多个验收负责人不同的里程碑时，只能由管理员判定是否阻断**（沿用现有权限）；这类事项不给普通成员生成「待判定」，关闭面板注明需管理员判定。
19. **催办在写通知的同一条语句里重新核对**收件人、读权限和待办是否仍成立；交接先提交的不发，催办先核对的视同交接前发出。
20. **关闭申请中的里程碑不能跨项目移动**（须先撤回申请）；发布条件在版本已发布、已结项、已取消时都冻结；修订名称上限 200 字。
21. **M2 新建的路由和新增的 UUID 字段规范为小写**；现有接口的已有字段保持原写法，以免破坏历史幂等回执。

**用户 2026-11-27 决定（按推荐）：**

22. 「待判定」待办和催办只在里程碑有进行中的关闭申请时出现；关闭清单里「未判定」的标记和「先判定才能确认」不变。
23. 一个事项关联了多个验收负责人不同的里程碑时，维持由管理员判定（第 18 条）；以后这类情况常见了，再改为按里程碑分别判定。
24. 取消里程碑，或取消项目、版本时，自动撤回其中进行中的关闭申请。
25. 项目或版本结项、取消后，不再接受提交修订、验收、条件修改、申请和确认关闭、重新打开；登记问题和把问题关联到关闭、发布、交付记录照常可以。已发布的版本不算结项。
26. 确认第 12 条（禁止改类型）。
27. 同时修了两处已知问题：结构化日报的「待验收」按当天结束时的取消、结项状态计算；经编辑改父节点同样受「关闭申请中的里程碑不能移动」约束。

---

## 约定

同 M1、MA 计划：测试代码块里的 `/* … */` 表示断言就是测试名和注释所述；页面放进 `AppLayout`，写操作用 `useCommand`，每次用户动作一个幂等键；新页面区块放在现有的工作项详情页（`WorkItemDetailPage`）和项目或版本详情页（`ScopeDetailPage`）里，不新开导航入口。测试经 `tests/helpers/caller.ts` 的 `callerFor` 走真实路由和真实 PostgreSQL，工厂用 `tests/helpers/factory.ts`。

## 文件结构

```text
apps/api/src/modules/
  conditions/     schema.ts service.ts router.ts rules.ts      验收条件及版本
  deliverables/   schema.ts service.ts router.ts rules.ts      成果修订、开始验收、验收记录、项目引用版本修订
  milestones/     schema.ts service.ts router.ts snapshot.ts   关闭申请、确认、关闭、重新打开
  delivery/       schema.ts service.ts router.ts               版本发布、项目交付、未完成内容、结项、取消
  dependencies/   （改）验收型、条件型、复核
  risks/          （改）关联到关闭、发布、交付记录；判定不阻断的要求；遗留问题的关闭权限
  center/ summary/（改）待办、结构化汇总、里程碑负责人视图
apps/web/src/pages/scopes/
  ConditionList.tsx DeliverablePanel.tsx MilestoneClosePanel.tsx ReleasePublishPanel.tsx ProjectDeliveryPanel.tsx
  （改）DependencyPanel.tsx WorkItemDetailPage.tsx ScopeDetailPage.tsx MilestoneLine.tsx
apps/api/tests/{conditions,deliverables,milestones,delivery,m2}/
apps/web/e2e/m2-delivery.spec.ts
```

---

### Task 1: 验收条件

**Review Focus：** 改条件只追加新版本，旧验收记录仍指向原版本；三种条件各自只能挂在对的对象上。

**Files:**
- Create: `apps/api/src/modules/conditions/{schema.ts,service.ts,router.ts,rules.ts}`、`apps/api/migrations/0027_acceptance_conditions.sql`、`apps/web/src/pages/scopes/ConditionList.tsx`
- Modify: `apps/api/src/router.ts`、`apps/web/src/pages/scopes/WorkItemDetailPage.tsx`
- Test: `apps/api/tests/conditions/conditions.test.ts`

**Interfaces:**
- Produces: 表 `acceptance_conditions`（`scope_id`、`work_item_id` 可空、`kind`：`milestone_required`/`deliverable`/`release`、`order`、`active`、`current_version_id`、`deactivate_reason`）、`acceptance_condition_versions`（`condition_id`、`version_no`、`text`、`created_by`，只追加）。
- Produces: 过程 `condition.create({ scopeId, workItemId: string | null, kind, text })`、`condition.revise({ id, text, expectedVersion })`、`condition.deactivate({ id, reason, expectedVersion })`、`condition.list({ workItemId } | { releaseId })`、`condition.history({ id })`。
- Produces（供后续任务）：

```ts
type ActiveCondition = { id: string; versionId: string; versionNo: number; text: string; order: number };
function activeConditions(q: Queryable, target: { workItemId: string } | { releaseId: string }): Promise<ActiveCondition[]>;
function assertConditionsEditable(q: Queryable, target: { workItemId: string } | { releaseId: string }): Promise<void>; // 第 2 条「按推荐定」的冻结规则
```

- [ ] **Step 1: 写失败的测试**

```ts
test('a milestone editor adds a required condition and each revision appends a version', async () => { /* version_no 1→2，current_version_id 指向 2，history 两条 */ });
test('kinds attach only to their target', async () => { /* milestone_required 只能挂里程碑、deliverable 只能挂交付物、release 只能挂版本且 workItemId 为 null；否则 VALIDATION */ });
test('release conditions are maintained by the release root owner only', async () => { /* 工作项负责人 INACCESSIBLE */ });
test('a deactivated condition leaves activeConditions but keeps its versions', async () => { /* 原因必填 */ });
test('condition versions are append-only for teamhub_app', async () => { /* UPDATE、DELETE 被拒 */ });
test('readers of the work item can list conditions; others get INACCESSIBLE', async () => { /* … */ });
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test conditions/` → FAIL。
- [ ] **Step 3: 实现** 表、迁移、服务、路由；`ConditionList`（列表、新增、修改、停用，显示版本号），在工作项详情页对里程碑和交付物显示。冻结规则先只实现「版本已发布」一条（`scopes.status = 'published'`）；「关闭申请中或已关闭」由 Task 5 补进 `assertConditionsEditable`。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test conditions/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: add versioned acceptance conditions"`

---

### Task 2: 成果修订与交付物验收

**Review Focus：** 交付物当前状态只看最新修订，旧修订的通过不继承；验收负责人按读取时的里程碑祖先计算。

**Files:**
- Create: `apps/api/src/modules/deliverables/{schema.ts,service.ts,router.ts,rules.ts}`、`apps/api/migrations/0028_revisions_and_acceptance.sql`、`apps/web/src/pages/scopes/DeliverablePanel.tsx`
- Modify: `apps/api/src/core/authz.ts`（`ActingAs` 加 `'acceptance_owner'`）、`apps/api/src/router.ts`、`apps/web/src/pages/scopes/WorkItemDetailPage.tsx`
- Test: `apps/api/tests/deliverables/deliverables.test.ts`

**Interfaces:**
- Consumes: Task 1 `activeConditions`。
- Produces: 表 `revisions`（设计 6.6 全部字段；`label` 在同一交付物内唯一；`verify_state`：git 为 `fixed`，其余为 `unverified`）、`revision_reviews`、`acceptance_records`（`condition_results` 为 `{ conditionVersionId, result: 'met' | 'unmet', note? }[]`）。
- Produces: 过程 `deliverable.submitRevision({ deliverableId, label, kind: 'git' | 'nas' | 'physical' | 'other', location?, gitCommit?, gitTag?, note? })`、`deliverable.startReview({ revisionId })`、`deliverable.recordAcceptance({ revisionId, conclusion: 'pass' | 'fail' | 'need_more', conditionResults, findings?, correctsRecordId? })`、`deliverable.get({ deliverableId })`。
- Produces（供后续任务）：

```ts
type DeliverableState = 'not_submitted' | 'submitted' | 'in_review' | 'passed' | 'failed' | 'need_more';
function acceptanceOwnerOf(q: Queryable, deliverableId: string): Promise<string>;
function deliverableState(q: Queryable, deliverableId: string): Promise<{ state: DeliverableState; latestRevisionId: string | null; latestRecordId: string | null }>;
function canAcceptDeliverable(deliverableId: string): Rule; // 'acceptance_owner'
```

- [ ] **Step 1: 写失败的测试**

```ts
test('a git revision requires a commit and keeps the commit recorded with its tag', async () => { /* AT-23 第 1 项：gitTag 可选，gitCommit 必填；verify_state=fixed */ });
test('nas, physical and other revisions are marked unverified and still accepted', async () => { /* AT-23 第 2 项：验收记录读出时带「未核验」标记 */ });
test('the acceptance owner is the nearest milestone acceptance owner, else the root owner', async () => { /* 换里程碑验收负责人后 acceptanceOwnerOf 随之变化 */ });
test('only the acceptance owner records a conclusion; a departed owner cannot', async () => { /* 交付物负责人 INACCESSIBLE */ });
test('pass requires every active condition met; fail and need_more require findings', async () => { /* … */ });
test('a new revision shows submitted and does not inherit the previous pass', async () => { /* AT-16 第 1 项：r1 通过后提交 r2，状态 submitted，r1 记录不变 */ });
test('a correction points to the record it corrects and a later non-pass is not rolled back', async () => { /* corrects_record_id；更正后的当前结论为新记录 */ });
test('start review moves the latest revision to in_review', async () => { /* 只能对最新修订；重复开始返回原结果 */ });
test('a repeated acceptance submission with the same key records once', async () => { /* 幂等键 */ });
test('revisions, reviews and acceptance records are append-only for teamhub_app', async () => { /* … */ });
test('submitting notifies the acceptance owner; recording notifies the deliverable owner', async () => { /* 通知只含标题和链接 */ });
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test deliverables/` → FAIL。
- [ ] **Step 3: 实现** 表、迁移、服务、路由。修订提交权限为 `canEditItem(deliverableId)`；交付物须是 `type='deliverable'` 且未取消。`DeliverablePanel`：状态（用 Global Constraints 的文字）、验收负责人、修订列表（核验标记、每条修订的验收记录和对应条件版本）、提交修订表单、开始验收、逐条判定条件的验收表单、更正。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test deliverables/ conditions/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: add revisions and deliverable acceptance"`

---

### Task 3: 项目引用版本修订

**Review Focus：** 引用固定指向所选修订；版本侧出现新修订只提示，不替换。

**Files:**
- Modify: `apps/api/src/modules/deliverables/{service.ts,router.ts}`、`apps/web/src/pages/scopes/DeliverablePanel.tsx`
- Test: `apps/api/tests/deliverables/reference.test.ts`

**Interfaces:**
- Consumes: Task 2 的表和函数；现有 `project_release_links`、`canReadItem`。
- Produces: 过程 `deliverable.referenceRevision({ deliverableId, sourceRevisionId, label })`：在项目交付物下新建一条修订，`source_revision_id` 指向版本交付物的修订，沿用其 `kind`、`location`、`git_commit`、`git_tag`、`verify_state`。`deliverable.get` 的每条修订带 `source`（`{ revisionId, label, deliverableTitle, newerRevisionExists: boolean }`，读者无权看来源时只给标题）。

- [ ] **Step 1: 写失败的测试**

```ts
test('a project deliverable references a revision of a linked release and needs its own acceptance', async () => { /* 新修订状态 submitted，不继承版本侧的通过 */ });
test('referencing a revision of an unlinked release or an unreadable deliverable is rejected', async () => { /* INVALID_STATE / INACCESSIBLE */ });
test('a newer release revision notifies the project deliverable owner and leaves the reference on r1', async () => { /* AT-16 第 2 项；newerRevisionExists=true */ });
test('switching to r2 is a new revision that must be accepted again', async () => { /* … */ });
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test deliverables/` → FAIL。
- [ ] **Step 3: 实现** 引用命令；在 `submitRevision` 同一事务里找出「最新修订引用了同一版本交付物较旧修订」的项目交付物，通知其负责人（`dedupe_key` 含项目交付物 ID 和新修订 ID）。面板上显示来源和「版本侧有更新的修订」提示，提供「改为引用新修订」。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test deliverables/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: let project deliverables reference release revisions"`

---

### Task 4: 验收型、条件型依赖与复核

**Review Focus：** 「最新修订通过」才满足验收型依赖；已满足后的新修订或更正只置待复核；复核重置后按当前情况重新判定。

**Files:**
- Create: `apps/api/migrations/0029_dependency_kinds.sql`
- Modify: `apps/api/src/modules/dependencies/{schema.ts,service.ts,router.ts}`、`apps/api/src/modules/deliverables/service.ts`（提交修订、写入验收记录时调用钩子）、`apps/web/src/pages/scopes/DependencyPanel.tsx`
- Test: `apps/api/tests/dependencies/kinds.test.ts`

**Interfaces:**
- Consumes: Task 2 `deliverableState`。
- Produces: 迁移删除 `dependencies_kind_check`，加：`kind='condition'` 时 `condition_text` 非空且 `confirmer_id` 非空；`met_revision_id` 外键指向 `revisions(id)`。
- Produces: `dependency.create` 接受 `kind?: 'completion' | 'acceptance' | 'condition'`、`conditionText?`、`confirmerId?`（条件型默认下游负责人，须在职）；新过程 `dependency.confirmCondition({ id, basis, expectedVersion })`（确认人）、`dependency.resolveReview({ id, keep: boolean, basis, expectedVersion })`（下游负责人）。`ActingAs` 加 `'confirmer'`。
- Produces（钩子）：

```ts
function onRevisionSubmitted(c: CommandContext, deliverableId: string): Promise<void>;
function onAcceptanceRecorded(c: CommandContext, revisionId: string): Promise<void>;
```

- [ ] **Step 1: 写失败的测试**

```ts
test('AT-17 one upstream task, three downstream kinds', async () => { /* 任务完成→完成型满足、验收型仍未满足；D 最新修订通过→验收型满足并记 met_revision_id；条件型须确认人填依据 */ });
test('an older pass with the latest revision in review keeps the acceptance dependency unmet', async () => { /* AT-17 第 2 项 */ });
test('an acceptance dependency needs a deliverable upstream', async () => { /* 上游不是交付物 → VALIDATION */ });
test('a new revision after met sets review_pending and notifies the downstream owner', async () => { /* AT-17 第 4 项：状态仍 met */ });
test('correcting the basis pass to fail sets review_pending', async () => { /* … */ });
test('keeping the basis clears review_pending; resetting re-evaluates against the latest revision', async () => { /* 结论写进审计 reason */ });
test('only the confirmer confirms a condition and must give a basis', async () => { /* 其他人 INACCESSIBLE；空依据 VALIDATION */ });
test('a cancelled dependency shows cancelled, never met', async () => { /* AT-17 第 5 项 */ });
test('reopening, delaying or cancelling the upstream applies to all three kinds', async () => { /* 重新打开：已满足的置待复核；跨项目的延期、取消通知下游负责人；「完成即满足」仍只对完成型 */ });
test('across scopes the panel still exposes only title, owner and status', async () => { /* 验收型的修订号不对看不到上游的人显示 */ });
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test dependencies/` → FAIL。
- [ ] **Step 3: 实现** 钩子在调用方的同一事务里锁依赖行（沿用现有按 ID 排序加锁的写法）。现有 `updateUpstream` 和 `onUpstreamDelayed` 只查 `kind='completion'`：「完成即满足」保持只对完成型，重新打开、取消、延期三种情形改为覆盖全部类型（规格 2.4 业务规则第 2、4 条）。`DependencyPanel`：新建时选类型，条件型填条件和确认人；列表显示类型、状态、依据修订号、「待复核」，确认人看到「确认满足」，下游负责人看到「保持」「改为未满足」。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test dependencies/ deliverables/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: add acceptance and condition dependencies with review"`

---

### Task 5: 里程碑关闭

**Review Focus：** 确认绑定清单哈希；清单变了之前的确认作废、本次不算；未判定的事项先判定；例外要两人都勾选并写原因。

**Files:**
- Create: `apps/api/src/modules/milestones/{schema.ts,snapshot.ts,service.ts,router.ts}`、`apps/api/migrations/0030_milestone_close.sql`、`apps/web/src/pages/scopes/MilestoneClosePanel.tsx`
- Modify: `apps/api/src/modules/conditions/service.ts`（冻结规则）、`apps/api/src/modules/risks/service.ts`（判定不阻断的要求；遗留问题的关闭权限）、`apps/web/src/pages/scopes/{WorkItemDetailPage.tsx,MilestoneLine.tsx}`、`apps/api/src/router.ts`
- Test: `apps/api/tests/milestones/close.test.ts`

**Interfaces:**
- Consumes: Task 1 `activeConditions`、Task 2 `deliverableState`、现有 `risk.judgeBlocking`、`risk_item_links`。
- Produces: 表 `milestone_close_requests`、`milestone_close_decisions`（只追加，含 `condition_results`）、`milestone_closures`（设计 6.6）；`work_items.closure_state` 随申请、关闭、退回、重新打开变化。
- Produces：

```ts
type CloseSnapshot = {
  deliverables: { id: string; title: string; state: DeliverableState; revisionId: string | null; revisionLabel: string | null; recordId: string | null }[];
  conditions: { conditionId: string; versionId: string; text: string }[];
  risks: { id: string; title: string; kind: string; level: string; status: string; blocksClosure: boolean | null }[];
};
function closeSnapshot(q: Queryable, milestoneId: string): Promise<{ snapshot: CloseSnapshot; hash: string }>; // 子树内未取消的交付物；里程碑和子树工作项关联的 status <> 'closed' 的事项；哈希为键排序后 JSON 的 sha256
```

- Produces: 过程 `milestone.requestClose({ milestoneId })`（里程碑负责人）、`milestone.decideClose({ requestId, snapshotHash, decision: 'confirm' | 'return' | 'reject', conditionResults?, isException?, reason?, asRoles?: ('acceptance_owner' | 'root_owner')[] })`（`asRoles` 只给管理员代办时用）、`milestone.withdrawClose({ requestId })`、`milestone.reopen({ milestoneId, reason, riskItemId })`、`milestone.closeStatus({ milestoneId })`。`decideClose` 返回 `{ snapshotChanged: boolean; closed: boolean }`。

- [ ] **Step 1: 写失败的测试**

```ts
test('AT-09 all tasks done but a key deliverable not passed is listed and cannot be removed', async () => { /* 清单标出 failed；申请人没有增减入口 */ });
test('the acceptance owner returns or rejects; nothing closes automatically', async () => { /* 子任务全部 done 后 closure_state 仍 open */ });
test('an unjudged linked issue must be judged before any confirm', async () => { /* INVALID_STATE，提示先判定 */ });
test('an unmet required condition or an open blocking issue needs both confirmers to mark an exception with a reason', async () => { /* 一人勾例外不够 */ });
test('both confirmations on the same hash close the milestone with the basis revisions and records', async () => { /* milestone_closures.basis；同一人兼两角确认一次即可 */ });
test('a changed checklist voids earlier confirmations, the current one does not count, and confirmers are told', async () => { /* 新修订、新问题、条件改版三种各一例 */ });
test('an admin may confirm for one or both roles and is recorded as admin', async () => { /* acting_as=admin */ });
test('concurrent confirmations produce exactly one closure', async () => { /* 两个并发 decideClose */ });
test('a non-blocking leftover issue needs handler, due date or reason, response and a basis', async () => { /* 判定不阻断时缺字段 VALIDATION */ });
test('after closing, only the acceptance owner closes a non-blocking leftover issue', async () => { /* 处理人关闭被拒；补充材料不自动关闭 */ });
test('reopening needs a reason and a linked issue and keeps the original closure', async () => { /* reopened_at、reopen_reason */ });
test('required conditions cannot change while a close request is pending or after closing', async () => { /* 重新打开后可改 */ });
test('a departed acceptance owner cannot decide; the new owner sees the request', async () => { /* … */ });
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test milestones/` → FAIL。
- [ ] **Step 3: 实现** 每次 `decideClose` 先锁申请行，再重算清单：哈希和申请里的不同，就更新申请的清单和哈希、通知此前在旧哈希上确认过的人，返回 `snapshotChanged: true` 且不写决定；和申请相同但与入参 `snapshotHash` 不同，返回 `STALE_VERSION`。两种角色在当前哈希上都有 `confirm` 时，同一事务写关闭。`MilestoneClosePanel`：清单（缺什么一眼看到，未判定的事项旁有「判定」）、申请、确认表单（逐条判定必要条件、例外和原因）、退回、拒绝、撤回、重新打开、关闭历史；`MilestoneLine` 显示关闭状态文字。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test milestones/ risks/ conditions/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: add milestone close requests, confirmations and reopening"`

---

### Task 6: 版本发布

**Review Focus：** 发布要逐条判定全部发布条件；任务完成或交付物通过都不自动代表可发布。

**Files:**
- Create: `apps/api/src/modules/delivery/{schema.ts,service.ts,router.ts}`、`apps/api/migrations/0031_release_publications.sql`、`apps/web/src/pages/scopes/ReleasePublishPanel.tsx`
- Modify: `apps/api/src/router.ts`、`apps/web/src/pages/scopes/ScopeDetailPage.tsx`
- Test: `apps/api/tests/delivery/publish.test.ts`

**Interfaces:**
- Consumes: Task 1 `activeConditions({ releaseId })`。
- Produces: 表 `release_publications`（只追加）。过程 `delivery.publishRelease({ releaseId, conditionResults, note, expectedVersion })`（版本根负责人；版本须为 `active`；结果覆盖全部有效发布条件且都为 `met`）→ 版本状态 `published`，通知关联项目的根负责人；`delivery.publications({ releaseId })`。

- [ ] **Step 1: 写失败的测试**

```ts
test('the release owner publishes after judging every release condition met', async () => { /* status=published；publication 记录条件版本 */ });
test('an unmet or missing condition result blocks publishing', async () => { /* INVALID_STATE */ });
test('a release with all tasks done and deliverables passed is still not published until confirmed', async () => { /* AT-14：状态分开 */ });
test('publishing notifies root owners of linked projects they can read', async () => { /* … */ });
test('release publications are append-only for teamhub_app', async () => { /* … */ });
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test delivery/` → FAIL。
- [ ] **Step 3: 实现** 服务和路由；`ReleasePublishPanel`（版本详情页：发布条件用 Task 1 的 `ConditionList`、发布表单、发布记录）。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test delivery/ conditions/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: add release publication"`

---

### Task 7: 项目部分交付、交付完成、结项与取消

**Review Focus：** 交付完成的两条硬条件（全部项目交付物被覆盖、没有未完成内容）；有更新修订或已交付修订不是通过时只提示、提示写进记录；结项前必须交付完成。

**Files:**
- Create: `apps/api/migrations/0032_project_delivery.sql`、`apps/web/src/pages/scopes/ProjectDeliveryPanel.tsx`
- Modify: `apps/api/src/modules/delivery/{schema.ts,service.ts,router.ts}`、`apps/api/src/modules/scopes/{schema.ts,service.ts,router.ts}`（`cancel_reason` 列、结项和取消）、`apps/web/src/pages/scopes/{ScopeDetailPage.tsx,ScopeListPage.tsx}`
- Test: `apps/api/tests/delivery/project.test.ts`

**Interfaces:**
- Consumes: Task 2 `deliverableState`。
- Produces: 表 `project_deliveries`（只追加；含 `warnings`）、`delivery_outstanding_items`（设计 6.6）；`scopes.cancel_reason`。
- Produces: 过程 `delivery.previewDelivery({ projectId, kind, items: { deliverableId, revisionId }[], fulfilledOutstandingIds?: string[] })` → `{ uncovered: ItemRef[]; openOutstanding: { id, text }[]; warnings: string[] }`（`ItemRef` 即 `dependencies/service.ts` 现有的类型）；`delivery.recordDelivery({ projectId, kind: 'partial' | 'complete', items, customerConclusion, outstanding?: { text, ownerId, plan }[], fulfilledOutstandingIds?, acknowledgedWarnings: string[], expectedVersion })`（项目根负责人；`acknowledgedWarnings` 必须等于预览给出的提示）；`delivery.listForProject({ projectId })`；`scope.close({ id, expectedVersion })`；`scope.cancel({ id, reason, expectedVersion })`。

- [ ] **Step 1: 写失败的测试**

```ts
test('AT-22 a partial delivery lists D1 with its revision and customer conclusion and D2 as outstanding', async () => { /* 项目显示部分交付；不能按交付完成结项 */ });
test('complete delivery needs every project deliverable covered and no open outstanding item', async () => { /* 缺一不可，INVALID_STATE */ });
test('a later delivery fulfils the outstanding item and completes the project; the partial record stays', async () => { /* AT-22 第 3 项前半；status=delivered */ });
test('a newer revision or a non-pass delivered revision is warned and the warning is kept on the record', async () => { /* acknowledgedWarnings 不一致 → VALIDATION */ });
test('outstanding items need an owner and a plan and need not map to a deliverable', async () => { /* 培训、安装 */ });
test('a project closes only after complete delivery; a release only after publishing', async () => { /* active→closed INVALID_STATE */ });
test('cancelling needs a reason and works from draft or active only', async () => { /* … */ });
test('project deliveries are append-only for teamhub_app', async () => { /* … */ });
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test delivery/ scopes/` → FAIL。
- [ ] **Step 3: 实现** 服务和路由；交付记录里的修订必须属于所列交付物、交付物必须属于该项目。`ProjectDeliveryPanel`：交付记录、未完成内容及状态、部分交付和交付完成表单（先预览，显示提示并要求确认）；项目和版本详情页、列表页的状态按 Global Constraints 的文字显示，并有结项、取消。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test delivery/ scopes/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: add project deliveries, closing and cancelling scopes"`

---

### Task 8: 问题关联到关闭、发布和交付记录

**Review Focus：** 新外键只是「关联到哪条记录」，可见范围仍由 `scope_id`/`work_item_id` 决定；原记录始终保留。

**Files:**
- Create: `apps/api/migrations/0033_risk_origin_links.sql`
- Modify: `apps/api/src/modules/risks/{schema.ts,service.ts,router.ts,links.ts}`、`apps/web/src/pages/scopes/{MilestoneClosePanel.tsx,ReleasePublishPanel.tsx,ProjectDeliveryPanel.tsx}`、`apps/web/src/pages/risks/`（详情页显示关联记录）
- Test: `apps/api/tests/risks/origin-links.test.ts`

**Interfaces:**
- Consumes: Task 5 `milestone_closures`、Task 6 `release_publications`、Task 7 `project_deliveries`。
- Produces: `risk_item_links` 加可空 `milestone_closure_id`、`release_publication_id`、`project_delivery_id`，检查三者至多一个非空；服务端校验：关闭记录要求同时填该里程碑的 `work_item_id`，发布和交付记录要求同时填对应的 `scope_id`。`risk.create` 的 `links[]` 元素可带 `{ milestoneClosureId } | { releasePublicationId } | { projectDeliveryId }`，`scope_id`/`work_item_id` 由服务端按记录补齐。各记录的读取接口带「关联的问题」（经 `visibleRisksWhere` 过滤）。

- [ ] **Step 1: 写失败的测试**

```ts
test('AT-16 the release owner links an issue to the V1.0 publication and the publication stays', async () => { /* 问题详情显示关联的发布记录；publication 不变 */ });
test('issues link to a milestone closure and a project delivery the same way', async () => { /* … */ });
test('an origin id that does not match the given scope or work item is rejected', async () => { /* VALIDATION */ });
test('readers who cannot see the scope cannot see the linked issue through the record', async () => { /* AT-12 口径 */ });
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test risks/` → FAIL。
- [ ] **Step 3: 实现** 迁移、服务、路由；三个面板上每条记录有「登记问题」，问题详情页显示关联的记录。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test risks/ milestones/ delivery/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: link issues to closures, publications and deliveries"`

---

### Task 9: 工作中心待办、结构化汇总与负责人视图

**Review Focus：** 待办是查询出来的，负责人一换就转给新的人；汇总新增的两类内容走现有可见范围，且不进入 AI 输入。

**Files:**
- Modify: `apps/api/src/modules/center/service.ts`（`Todo.kind` 扩展；里程碑负责人视图带交付物验收状态）、`apps/api/src/modules/summary/service.ts`（`DailySummary` 加交付和验收变化、待验收）、`apps/api/src/modules/jobs/reminders.ts`（为新的待办注册催办来源）、`apps/web/src/pages/center/`、`apps/web/src/pages/summary/`
- Test: `apps/api/tests/center/m2-todos.test.ts`、`apps/api/tests/summary/m2-summary.test.ts`

**Interfaces:**
- Consumes: Task 2、4、5 的表和 `acceptanceOwnerOf`。
- Produces: `Todo.kind` 增加 `'acceptance'`（最新修订尚无结论且我是验收负责人）、`'blocking_judgement'`（我验收的里程碑及其子树关联的未关闭、未判定事项）、`'close_confirmation'`（我是验收负责人或根负责人、在当前哈希上还没确认的关闭申请）、`'dependency_review'`（我是下游负责人的待复核依赖）、`'condition_confirmation'`（我是确认人的未满足条件型依赖）。
- Produces: `DailySummary.deliveries: { submitted: { revisionId, deliverableId, title, label, submittedAt }[]; concluded: { recordId, deliverableId, title, label, conclusion, createdAt }[] }`；`DailySummary.pending.acceptances: { deliverableId, title, revisionLabel, submittedAt }[]`。只纳入该视角下读者可见的工作项。

- [ ] **Step 1: 写失败的测试**

```ts
test('each new todo kind appears for the right person and moves when the owner changes', async () => { /* 五种各一例；换验收负责人后旧的人不再看到 */ });
test('a todo disappears once handled', async () => { /* 验收后、判定后、确认后、复核后、确认条件后 */ });
test('pending todos are reminded at the configured interval in working hours only', async () => { /* 规格 D-12「待办催办」；沿用 registerReminderSource 和现有间隔；处理后不再催 */ });
test('the daily summary lists submissions and conclusions of the day and pending acceptances', async () => { /* FR-06 第 3、6 类 */ });
test('summary entries follow the existing visibility: an unrelated project root owner sees none', async () => { /* … */ });
test('the AI summary input is unchanged by the new summary fields', async () => { /* 用 FakeLlm 截取输入，与加字段前的快照一致 */ });
test('the milestone owner view shows deliverable acceptance states', async () => { /* FR-20 */ });
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test center/ summary/` → FAIL。
- [ ] **Step 3: 实现** 查询和页面；待办每类给出跳转到对应详情页的链接。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test center/ summary/ aiSummary/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: surface acceptance work in the work center and daily summary"`

---

### Task 10: M2 验收

**Review Focus：** 每个 AT 用一条端到端的场景测试走真实路由，不复用前面任务的内部函数；页面不出现 P1 和 M3 的入口。

**Files:**
- Create: `apps/api/tests/m2/acceptance.test.ts`、`apps/web/e2e/m2-delivery.spec.ts`
- Modify: `docs/switchover.md`（末尾加「切换后上线 M2」一节：给成员的行为变化说明）
- Test: 上述两个文件

**Interfaces:**
- Consumes: Task 1–9 的全部过程。

- [ ] **Step 1: 写测试**

```ts
test('AT-09 milestone end', async () => { /* 规格 AT-09 全文的每一句各一处断言 */ });
test('AT-14 completion, acceptance, closing, publishing and project delivery are shown separately', async () => { /* 五个状态各自读出 */ });
test('AT-16 revisions and historical acceptance', async () => { /* 第 1–3 项 */ });
test('AT-17 dependency kinds', async () => { /* 第 1–5 项 */ });
test('AT-22 partial project delivery', async () => { /* 第 1–2 项和第 3 项前半；「调出基线」属 M3，不测 */ });
test('AT-23 content check items 1-2', async () => { /* 第 3 项随 NAS 开通 */ });
```

Playwright（桌面尺寸）：根负责人建版本、里程碑和交付物 → 交付物负责人提交修订 → 验收负责人逐条判定并通过 → 里程碑负责人申请关闭 → 验收负责人和根负责人确认 → 页面显示「已关闭」，交付物显示「验收通过」，任务状态另行显示；并检查页面上没有「依赖网络图」「变更申请」「基线」字样的入口。

- [ ] **Step 2: 运行** — Run: `pnpm --filter api test m2/; pnpm --filter web exec playwright test e2e/m2-delivery.spec.ts` → PASS（前面任务已实现，这里失败说明有缺口，回到对应任务修）。
- [ ] **Step 3: 写说明** `docs/switchover.md` 新节：交付物要提交成果修订再验收、任务完成不等于验收通过、里程碑要申请关闭、版本发布和项目交付分别确认、依赖可以选验收型和条件型。
- [ ] **Step 4: 全量** — Run: `pnpm check && pnpm test && pnpm --filter web exec playwright test` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "test: add M2 acceptance scenarios and member notes"`

---

## 计划外、由 Claude 执行

1. 从 main 拉出 `feat/m2` 执行本计划；切换前 main 上的修复合入后同步到 `feat/m2`。
2. 全部任务完成后做整体终审；切换后合入 main 前，再确认迁移编号没有和 main 冲突。
3. 合入 main 后，按「攒着一起上」安排部署；部署前在本机用最新备份恢复的库跑一遍迁移和 M2 场景。
