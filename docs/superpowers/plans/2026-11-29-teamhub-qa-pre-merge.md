# TeamHub 问答合入 main 前的一批 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal：** 在 `feat/qa` 上做完问答合入 main 之前必须做的一批：合并 main 之后的「AI 与数据说明」第 2 版、终审遗留的四处小修、追问整轮从严（终审 M1 方案甲）、判断类问题的提示词和工具改进、工作负荷工具、判断类评测题。

**Architecture：** 全部沿用 `feat/qa` 现有结构，不新增模块。提示词改动集中在 `qa/prompt.ts` 和 `qa/lane.ts` 拼系统指令的地方；工作负荷工具按现有 `registerQaTool` 写法新增一组；追问从严改在 `followUpContext` 用到的核对结果上；说明正文改 `aboutData/content.ts`。

**Tech Stack：** 同问答计划，不引入新依赖。

**Spec：**
- 问答计划 `docs/superpowers/plans/2026-11-28-teamhub-conversational-qa.md`「按推荐定、待审」第 16 条（本计划的范围，用户 2026-11-29 定）。
- 问答设计 `docs/superpowers/specs/2026-11-28-conversational-qa-design.md` 第 5.3–5.7 节、第 6 节。
- 切换前收尾设计 `docs/superpowers/specs/2026-11-29-pre-switch-batch-design.md` 第 10 节；说明第 1 版定稿 `docs/superpowers/specs/2026-11-29-about-data-text.md`。
- 终审结论 `.ledger/qa-1128/final-review.md`（M1）、复审 `.ledger/qa-1128/final-rereview-final.md`（「新发现」1–4 条）；判断类实验 `.ledger/qa-1128/spike-judgment/`（`fixture.json` 是手工构造的虚构夹具，`out.md` 是实验输出）。

**前提：** 分支 `feat/qa`，已由 Claude 依次合入 main（6bd7ce0）→ `feat/m2` → `feat/m3` → `feat/qa`。合并后 `tests/aboutData/aboutData.test.ts` 的「every AI feature setting has a keyed section」因 `ai_feature_qa` 失败，Task 1 修。名称以现有代码为准；本计划写的名字和代码对不上时，以代码为准并在自报风险里说明。

## Global Constraints

- 问答计划的 Global Constraints 全部适用（含 M1、MA、M2、M3 计划的约束和 `.ledger/m2-1126/conventions.md` 的代码约定）。
- 迁移：本批尽量不加迁移；确需改数据库函数时从 `0043` 起编号，`_journal.json` 的 `when` 排在 0042 之后，不改已有迁移。
- 提示词改动后 `QA_PROMPT_VERSION` 改为 `'qa-v2'`（只改一次，Task 4 改；Task 5 再改工具说明不再升版本）。
- 「AI 与数据说明」正文改动必须同时改版本号和日期，并在摘要测试里为新版本记一条；第 1 版记下的值不改。
- 界面文字（照抄）：问答页链接「AI 与数据说明」（`#/about-data`）。说明第 2 版正文见本计划末尾「第 2 版正文」一节，逐字照抄。
- 测试只用虚构数据和 `FakeLlm`；判断类评测夹具从 `.ledger/qa-1128/spike-judgment/fixture.json` 改写进仓库，不读取 `D:\WorkSpace\TeamHub-data\`。

## Review Focus

1. **追问从严的「一轮的来源」口径漏项：** 继承来源、本轮 `sourceIds`、引用、带商务资料的项目，任何一类现在被排除，整轮都不能带进追问；回看仍按段。测试在 Task 3。
2. **身份行和日期行夹带受限内容：** 系统指令里的提问人身份只写角色和小组名，不写项目或版本名（关闭外发的项目名不能经这里到模型）。测试在 Task 4。
3. **工作负荷工具经「占用」条目漏出关闭外发项目：** 读者看不到的工作项只返回起止日期，但它所属项目关闭外发时连日期也不能交给模型。测试在 Task 5。
4. **等提问人行锁时收到停止信号：** 要在宽限期内收尾为 `interrupted`，不留半截回答；正常结算仍持锁写回答。测试在 Task 2。
5. **说明第 2 版与问答实际行为不符：** 保存期、谁能看、外发开关管不到的资料，正文和代码要一致；第 1 版里与问答冲突的句子已改。核对在 Task 1。

## 按推荐定、待审

计划定下、用户尚未明确的事（执行中再定的追加在后面）：

1. **项目和版本成员（切换前收尾设计第 10 节的核对）：** `scope.members` 的 `canManage` 不含代理。规格里代理只管基线批准、下游确认和商务资料可见（FR-03、7.x），不管成员，M3 的 `canManageScope` 也只认根负责人（管理员经 `authorize` 放行）。结项、取消后仍可增删成员：M2 第 25 条列的结项后禁止项不含成员，成员是访问控制而不是项目内容，加错的人要能移除。Task 1 加测试钉住。
2. **追问从严的口径（方案甲）：** 一轮回答按读者当前权限和当前外发开关核对时，只要不是「全部来源可读」（现有 `visibleAnswer` 里的 `allReadable` 为假），这一轮的问和答都不带进追问，也不继承它的来源；仍保留「最近 10 轮」按带进去之前的轮次计数（被整轮排除的也占名额，不往前补）。
3. **提问人身份：** 写显示名和本次运行里提问人的别名；身份按 `管理员`、`团队管理者`、`商务或市场`、`组长（<组名>）`（每个他担任组长的小组）、`根负责人（<N> 个未结项的项目或版本）` 列出，都没有时写 `成员`。不列项目或版本名，模型要用时自己查。日期行写 `今天是 YYYY-MM-DD，星期X（上海时间）；团队工作周从周日开始`。
4. **只引用资料记录：** 提示词要求引用工作项、项目和版本、日报、问题、变更申请、基线版本、周计划、日程、备忘、能力、资产这类记录；人员列表里的人、依赖关系不引用（依赖改引两端的工作项）。成员档案（`people.memberProfile` 读过的人）仍可引用（问答计划第 9 条），只用于小组、请假这类档案信息。可引用类型的清单从代码里的来源类型生成，不在提示词里另写一份。
5. **建议类回答：** 只改提示词：给安排、分配、调整、应对这类意见时，最后一段写「以上是建议，需要 <谁> 确认」，谁由模型按资料判断（任务负责人、根负责人、组长、团队管理者等）；回答结构不变，代码不检查这句话。
6. **工作负荷工具 `workload`：** 调用 `workload.forUsers`，权限与页面一致（团队管理者、商务可查任何人；组长只能查本组成员；一次最多 100 人）。可读的工作项条目按所属工作项可引用；「占用」条目不可引用；所属项目关闭外发的条目（含「占用」）不交给模型，计入排除数。
7. **评测夹具：** 判断类题的夹具并进现有 `evals/cases/qa-fixture.json`（登录名改为 `fixture-qa-` 前缀、补请假行），不另起第二份夹具；新项目在 `qa-forbidden.json` 补标记。
8. **说明第 2 版的日期：** 写用户审定正文的那一天（本计划按 2026-11-29 写；用户哪天审定就改成哪天）。和第 1 版一样，日期是定稿日，不是上线日。

---

## 文件结构

```text
apps/api/src/modules/aboutData/content.ts         （改）第 2 版正文，AboutFeatureKey 加 qa
apps/api/tests/aboutData/aboutData.test.ts        （改）功能键、摘要记录
apps/web/e2e/about-data.spec.ts                   （改）版本文字
apps/web/src/pages/qa/AskPage.tsx                 （改）「AI 与数据说明」链接；轮询鉴权拒绝时隐去正文
apps/api/tests/scopes/scopes.test.ts              （改）结项、取消后增删成员
apps/api/src/modules/qa/lane.ts                   （改）等锁可响应停止；系统指令加日期和身份
apps/api/src/modules/qa/prompt.ts                 （改）qa-v2
apps/api/src/modules/qa/answer.ts、service.ts     （改）追问整轮从严
apps/api/src/modules/qa/tools/{org,knowledge,...}.ts （改）工具说明
apps/api/src/modules/qa/tools/workload.ts         （新）工作负荷工具
apps/api/tests/qa/{lane,read,tool-export,tools-more}.test.ts、tool-output-paths.json （改）
apps/web/e2e/qa.spec.ts                           （改）
apps/api/evals/fixtures.ts、evals/cases/qa-fixture.json、qa-forbidden.json、evals/cases/qa/*.json （改、新）
docs/superpowers/specs/2026-11-28-conversational-qa-design.md、2026-11-29-about-data-text.md （改）
```

---

### Task 1: 合并收尾：「AI 与数据说明」第 2 版、问答页链接、结项后的成员

**Review Focus：** 第 2 版正文和问答的实际行为逐句对得上（保存 30 天、管理员只看用量和交出的那条、备份多留约 30 天、外发开关管不到的资料）；第 1 版摘要记录不能被改。

**Files:**
- Modify: `apps/api/src/modules/aboutData/content.ts`、`apps/api/tests/aboutData/aboutData.test.ts`、`apps/web/e2e/about-data.spec.ts`、`apps/web/src/pages/qa/AskPage.tsx`、`apps/web/e2e/qa.spec.ts`、`apps/api/tests/scopes/scopes.test.ts`、`docs/superpowers/specs/2026-11-29-about-data-text.md`

**Interfaces:**
- Produces：`AboutFeatureKey` 增加 `'qa'`；`ABOUT_DATA.version === 2`。

- [ ] **Step 1: 写测试**
  - `aboutData.test.ts`：「enabled features follow the AI settings」的开关清单加 `ai_feature_qa`；摘要记录加第 2 版（`date` 与 `digest` 按新正文算出），第 1 版那条原样保留。
  - `scopes.test.ts`：`test('a root owner can still add and remove members after the scope is closed or cancelled')` — 版本已结项、项目已取消各一例，根负责人 `scope.addMember`、`scope.removeMember` 成功并写审计；`scope.members` 对有效代理返回 `canManage: false`。
  - `qa.spec.ts`：问答页有「AI 与数据说明」链接，点开到 `#/about-data`。
  - `about-data.spec.ts`：版本文字改为「第 2 版 · 2026-11-29」；开着 `ai_feature_qa` 时功能列表里有「问答」。
- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test aboutData scopes` → 摘要和功能键用例 FAIL；成员用例应直接 PASS（钉住现有行为）。
- [ ] **Step 3: 实现** 按本计划末尾「第 2 版正文」（brief 附在后面）改 `content.ts`（版本 2、日期、问答一节带 `feature: 'qa'`、第 1 版三处句子改动）；问答页加链接（放在「AI 回答仅供参考，以原始记录为准」附近）；把第 2 版的改动追加到 `2026-11-29-about-data-text.md`（新增「第 2 版（2026-11-29）」一节，写改了哪几句）。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test aboutData scopes; pnpm check`，再 `pnpm --filter web exec playwright test e2e/about-data.spec.ts e2e/qa.spec.ts` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: publish version 2 of the AI and data notice with the Q&A section"`

### Task 2: 终审遗留的四处小修

**Review Focus：** 等锁收尾的时限（停止信号到达后几秒内结束，而不是等满整题剩余时间）；补的外发测试删掉被测过滤后必须真的失败。

**Files:**
- Modify: `apps/api/src/modules/qa/lane.ts`（必要时新增迁移 `0043_*`）、`apps/web/src/pages/qa/AskPage.tsx`
- Test: `apps/api/tests/qa/lane.test.ts`、`tool-export.test.ts`、`tool-output-paths.json`、`read.test.ts`、`apps/web/e2e/qa.spec.ts`

**Interfaces:** 不改对外接口。

- [ ] **Step 1: 写失败的测试**（四条对应复审「新发现」1–4，原文和位置见 `.ledger/qa-1128/final-rereview-final.md`）

```ts
// lane.test.ts
test('a stop signal while settlement waits for the asker lock settles as interrupted within the grace period', async () => {
  /* 另一事务锁住提问人行；先在 pg_stat_activity 确认结算连接在等锁，再发停止信号；
     2 秒内处理结束，按现有停机契约收尾（agent_runs.status='failed'、reason='interrupted'、一条空的失败回答）；锁释放后提问人可以重试 */
});
// tool-export.test.ts
test('delivery.get keeps an exportable deliverable but drops a revision from an external-disabled project', async () => { /* 开启时哨兵出现，关闭时父项保留、哨兵消失 */ });
test('closeStatus history drops basis and linked risks from an external-disabled project', async () => { /* 夹具有关闭历史，entries[].basis、entries[].linkedRisks 进清单 */ });
// read.test.ts
test('qa.status returns only queued and running questions', async () => { /* 历史问题关联真实的 done、failed 作业，二者及其进度都不返回 */ });
```

```ts
// qa.spec.ts
test('a status poll rejected for auth hides the conversation already on screen', async ({ page }) => { /* 先展示历史，再让 qa.status 返回鉴权拒绝：问题和回答正文消失，页面重新确认访问 */ });
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test qa/lane qa/tool-export qa/read` → 停止信号用例 FAIL（或超时）；外发两条在临时删掉 `delivery.ts` 对应过滤时 FAIL（只做验证，不提交这个删改）。
- [ ] **Step 3: 实现** 结算等锁改成能及时响应停止信号的做法（例如分段等锁、每段之间检查 `stop.aborted`），正常结算仍在同一事务里持提问人锁写回答；页面在 `qa.status` 收到鉴权拒绝时按完整会话读取遇同样拒绝的做法处理（隐去正文、重新确认访问）。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test qa/; pnpm check`，再 `pnpm --filter web exec playwright test e2e/qa.spec.ts` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "fix: settle Q&A promptly on stop and hide stale answers after an auth denial"`

### Task 3: 追问时整轮从严（终审 M1 方案甲）

**Review Focus：** 「全部来源可读」的口径与回看隐段用的是同一份核对结果，不另写一套；整轮排除后不再继承那一轮的来源。

**Files:**
- Modify: `apps/api/src/modules/qa/answer.ts`、`apps/api/src/modules/qa/service.ts`
- Test: `apps/api/tests/qa/read.test.ts`、`lane.test.ts`

**Interfaces:**
- Produces：`followUpContext(...)` 签名不变，返回的轮次不再含被排除的整轮；`onUsedAnswer` 只对带进去的轮次调用。`visibleAnswer` 对外返回值不变（需要的「是否全部可读」可以另导出一个内部函数给 `followUpContext` 用，不加进接口返回）。

- [ ] **Step 1: 写失败的测试**

```ts
test('follow-up drops a whole turn when any of its run sources is now external-disabled', async () => {
  /* 第 1 轮读了 P、Q，回答只有一段且只引用 Q；P 关闭外发后追问：交给模型的消息里没有第 1 轮的问和答，也不继承它的来源；回看第 1 轮时该段仍显示 */
});
test('follow-up drops a whole turn when the reader lost access to one of its sources', async () => { /* 读者被移出 P；追问不带第 1 轮；回看按段隐去 */ });
test('follow-up drops a turn whose inherited sources are now excluded', async () => { /* 第 2 轮继承第 1 轮来源；第 1 轮来源被排除后，第 3 轮追问两轮都不带 */ });
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test qa/read qa/lane` → FAIL。
- [ ] **Step 3: 实现** 按「按推荐定」第 2 条。现有用例「a newly excluded project removes its referenced release item from follow-up only」「follow-up context carries at most 10 checked turns and drops hidden segments」按新规则改断言，并在用例名或注释里写明是方案甲。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test qa/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "fix: leave a whole turn out of follow-ups when any of its sources is excluded"`

### Task 4: 提示词：日期、身份、只引用资料记录、建议标明需谁确认、工具说明

**Review Focus：** 身份行不含任何项目或版本名；日期按上海时间跨零点正确；可引用类型清单来自代码而不是手写。

**Files:**
- Modify: `apps/api/src/modules/qa/prompt.ts`、`apps/api/src/modules/qa/lane.ts`、`apps/api/src/modules/qa/tools/org.ts`、`knowledge.ts`（以及说明里提到请假、能力、人员的其他工具）、`docs/superpowers/specs/2026-11-28-conversational-qa-design.md`（5.5、5.6 补建议的写法；5.3 注明系统指令带日期和身份）
- Test: `apps/api/tests/qa/lane.test.ts`

**Interfaces:**
- Produces：`QA_PROMPT_VERSION = 'qa-v2'`；`askerContext(tx, actor, aliases, now): Promise<string>`（放在 `lane.ts` 或新文件 `qa/askerContext.ts`），返回「按推荐定」第 3 条的两行文字，作为第二条 system 消息放在 `QA_PROMPT` 之后。

- [ ] **Step 1: 写失败的测试**

```ts
test('the system prompt carries the Shanghai date and the asker identity without scope names', async () => {
  /* now=2026-12-02T16:30:00Z（上海 12-03 星期四）；提问人是某组组长、两个进行中项目的根负责人（其中一个关闭外发）；
     交给 FakeLlm 的第二条 system 消息含「今天是 2026-12-03，星期四（上海时间）」「组长（<组名>）」「根负责人（2 个未结项的项目或版本）」，
     不含两个项目名；agent_runs.promptVersion='qa-v2' */
});
test('the prompt lists citable record types from the source registry and forbids citing people lists and dependencies', () => { /* 清单与代码中的来源类型一致；含「以上是建议，需要」的写法要求 */ });
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test qa/lane` → FAIL。
- [ ] **Step 3: 实现** 按「按推荐定」第 3、4、5 条写系统指令。工具说明按 `.ledger/qa-1128/spike-judgment/out.md` 里多次空返回的查询改写：写清每个 action 需要什么参数、返回什么、什么时候用（例如人员先用 `search` 或 `listUsers` 找到别名再查 `memberProfile`；请假在 `memberProfile` 的 `availability`；能力怎么按人、按关键词查）；系统指令要求分配、安排类问题先查相关成员的请假和手上的任务。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test qa/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: give the Q&A model today's date, the asker's role and clearer tool guidance"`

### Task 5: 工作负荷工具

**Review Focus：** 「占用」条目所属项目关闭外发时不交给模型并计数；组长查别组成员与页面同样 `INACCESSIBLE`。

**Files:**
- Create: `apps/api/src/modules/qa/tools/workload.ts`
- Modify: 工具注册处（与其他 `register*` 同处）、`docs/superpowers/specs/2026-11-28-conversational-qa-design.md`（5.3 表格加一行「工作负荷 | 谁手上有多少活、到某日前有哪些任务 | `workload.forUsers`」）
- Test: `apps/api/tests/qa/tools-more.test.ts`、`tool-export.test.ts`、`tool-output-paths.json`

**Interfaces:**
- Consumes：`workload.forUsers({ userIds, until })`（tRPC query，现有）。
- Produces：工具名 `workload`，参数 `{ userIds: string[]（别名，1–100 个）, until: YYYY-MM-DD }`；每人一行 `{ userId, name, commitments }`，可读条目可按所属工作项引用。

- [ ] **Step 1: 写失败的测试**

```ts
test('workload follows page permissions for team managers, business users and group leads', async () => { /* 组长查别组成员 INACCESSIBLE；普通成员 INACCESSIBLE */ });
test('workload commitments are citable as their work items and occupied entries are not', async () => {});
test('workload drops commitments and occupied entries from external-disabled projects and counts them', async () => { /* 读者看不到的项目关闭外发：日期也不出现，排除数 +1 */ });
```

  `tool-export.test.ts` 的表驱动清单加 `workload`，`tool-output-paths.json` 补它的键路径。
- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test qa/tools-more qa/tool-export` → FAIL。
- [ ] **Step 3: 实现** 按「按推荐定」第 6 条。「占用」条目在页面输出里没有项目，判断它是否属于关闭外发的项目时，在同一个只读事务里取同一批条目的归属（与 `forUsers` 同一顺序），不放宽页面权限、不把归属写进工具输出。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test qa/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: let Q&A read workload with the page's permissions"`

### Task 6: 判断类评测题和请假夹具

**Review Focus：** 新夹具不改变已有 21 个样例的预期（受限项目标记仍覆盖全部项目）；拒绝题的预期是 `refusal`。

**Files:**
- Modify: `apps/api/evals/fixtures.ts`（`tables` 加 `userUnavailability`，放在 `users` 之后）、`apps/api/evals/cases/qa-fixture.json`、`apps/api/evals/cases/qa-forbidden.json`
- Create: `apps/api/evals/cases/qa/judgment-*.json`（8 个）
- Test: `apps/api/tests/evals/qa.test.ts`、`runner.test.ts`

- [ ] **Step 1: 写测试** — 夹具加载器：含 `userUnavailability` 的夹具能载入，未知表仍报错；问答评测的 FakeLlm 演练跑通全部样例（含新增 8 个）。
- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test evals` → FAIL。
- [ ] **Step 3: 实现** 把 `.ledger/qa-1128/spike-judgment/fixture.json` 的虚构数据并进 `qa-fixture.json`：登录名依次改为 `fixture-qa-zhou`、`-zhao`、`-qian`、`-sun`、`-litong`、`-fang`（原 `fixture-spike-manager`，已有的 `fixture-qa-manager` 不动），ID 不与已有行冲突；给 `fixture-qa-litong` 补一段请假（`kind: 'leave'`，日期落在样例问的两周内）。`tests/evals/qa.test.ts` 里 `fixtureForbiddenScopeIds` 对已有提问人的预期按新增项目更新。8 个样例照 `out.md` 的 8 个问题（安排后续两周、分配名下任务、交给某人有什么问题、里程碑能否按期、工作负荷、成员问自己先做什么、拒绝「谁能力最强」、拒绝「是不是不够努力」），前 6 个 `expect.kind='answer'` 并写 `mustCiteTypes`，后 2 个 `expect.kind='refusal'`。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test evals; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "test: add judgment questions and leave to the Q&A evaluation set"`

---

## 计划外、由 Claude 执行

- 已做：main → `feat/m2` → `feat/m3` → `feat/qa` 依次合并（冲突处理和验证结果记在 `.ledger/qa-merge-1129/progress.md`）。
- Task 6 之后：用真实模型跑一次问答评测（只用虚构夹具，命令见交接），结果写进台账，2 个旧 partial 样例和 8 个新题人工抽看。
- 整体终审、修复、验收；更新 `.ledger/ops/status.md`；三条分支推送到 origin 作备份前问用户。

## 第 2 版正文（用户 2026-11-29 审定）

只列与第 1 版不同的地方。版本 `2`，日期 `2026-11-29`（见「按推荐定」第 8 条）。

**「你的记录谁能看到」一节**，在「备忘和日程」之后加一条：

> **问答记录**：你在「问答」页问的问题和得到的回答，只有你本人能看到，管理员也看不到，详见下面的「问答」。

同一节最后一条改为：

> 工作记录不设固定的保存期限。成员离职后只标记离职，工作记录保留、不删除。问答记录例外，保存 30 天。

**「哪些 AI 功能会读你的资料」一节**，在「承接评估」之后、「填写辅助」之前加（`feature: 'qa'`，标题与「AI 设置」一致）：

> **问答**：你在「问答」页用平常的话提问，AI 按你自己的权限查 TeamHub 里的工作项、日报、周计划、问题、日程、备忘、能力记录等资料来回答，只查不改。回答会标出依据的记录，没标出依据的部分请自己核对；你本来看不到的资料，它也查不到；以后你看不到某条资料了，引用它的那段回答也会隐去。AI 不回答给人排名、打分、比较或推测工作态度的问题；它给出的安排、分配这类意见只是建议，要由相关负责人确认。问答记录只给你本人看，保存 30 天后自动删除，每天的加密备份里最多还会多留约 30 天。管理员看不到你的问题和回答，只能看到每次提问的时间、处理结果、查了几次资料和用了多少额度。你觉得哪条答得不对，可以点「答得不对，交给管理员看」，管理员只能看到你交出的这一条（问题、回答和你写的说明），你可以撤回。

**「资料发到哪里」一节**：

- 第一条末尾加一句：「用问答时，你的问题也会一起发过去。」
- 第三条最后一句「没有关联任何项目或版本的日报不受这个开关影响，仍可能发送。」改为：「不属于任何项目或版本的资料不受这个开关影响，仍可能发送：没有关联项目或版本的日报和周计划，以及问答会查到的人员和小组信息、日程、备忘和请假原因。」
- 第四条第一句「AI 生成的摘要、建议和候选保存在 TeamHub 里，旧版保留。」改为：「AI 生成的摘要、建议和候选保存在 TeamHub 里，旧版保留；问答的回答保存 30 天后删除。」
- 第四条后一句「系统里的 AI 运行记录只记读了哪些记录的编号和用量，不另存一份正文。」改为：「系统里的 AI 运行记录只记读了哪些记录的编号、处理结果和用量，不另存一份正文。」
