# 切换前收尾批次 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal：** 项目和版本详情页能看成员名单、能添加和移除成员；成员登录后能看「AI 与数据说明」，第一次登录提示一次，说明出新版本时全体在职成员收到站内通知；规格同步 NFR-04、D-79、AT-33。

**Architecture：** 成员名单是 `scopes` 模块新增的只读查询 `scope.members`，页面主体在新文件 `ScopeMembersPanel.tsx`。说明正文是 API 里的结构化数据（`modules/aboutData/content.ts`），经 `aboutData.get` 连同目前开着的 AI 功能一起返回给页面；新版本通知是 worker 的定时任务 `about_data_notice`，运行键就是版本号，每个版本只跑一次。

**Tech Stack：** 同 M1、AI 一期。不加依赖，不加迁移，`deploy/` 不改。

**Spec：** `docs/superpowers/specs/2026-11-29-pre-switch-batch-design.md`；正文 `docs/superpowers/specs/2026-11-29-about-data-text.md`（用户 2026-11-29 定稿）。

## Global Constraints

- M0–M1、AI 一期计划（`docs/superpowers/plans/2026-11-02-teamhub-m0-m1.md`、`2026-11-05-teamhub-ma-ai.md`）开头的 Global Constraints 全部适用，其中常用的：界面文字只用中文；写操作走 `runCommand` 并写审计；管理员放行只在 `authorize` 一处；无权限和不存在都返回 `FORBIDDEN` + `INACCESSIBLE`；不用 `dangerouslySetInnerHTML`；测试只用虚构数据。
- 这批在 **main** 上：没有 M2、M3 的代码。不要引用 `core/uuid.ts`、代理（`isEffectiveDelegate`）、`assertScopeUnfinished` 等 M2、M3 才有的东西；新路由的 ID 用 `z.uuid()`，和 main 上现有路由一样。
- 不加迁移、不加依赖、不改 `deploy/`。
- `ScopeDetailPage.tsx`、`AppLayout.tsx`、`main.tsx`、`NotificationsPage.tsx`、`jobs/definitions.ts`、`JobRunsPage.tsx` 以后合并 M2、M3、问答时会冲突：对它们只插入几行，主体放在新文件里。
- 通知写入时按收件人在职筛选；页面上已选的人、已填的内容不因读取失败或刷新而清空。
- 说明正文**逐字**取自 `2026-11-29-about-data-text.md` 里「# AI 与数据说明」到「## 有疑问找谁」那一节末尾；HTML 注释（`<!-- -->`）和「起草说明」不进页面。
- 验收命令（仓库根）：`pnpm check && pnpm test && pnpm --filter web exec playwright test`。

## Review Focus

1. **看不到项目的人请求成员名单**：返回和不存在相同的错误，不泄露项目是否存在、有哪些人。测试在 Task 1。
2. **被移除的成员仍是工作项负责人**：仍能看到这个项目，和页面上的说明一致。测试在 Task 1。
3. **「目前开着的 AI 功能」的口径**：总开关关着时一项都不列、显示整体暂停；AI 提醒员关着时，即使「日报默认绑定」开着也不列它。测试在 Task 2。
4. **首次提示挡住现有页面用例**：Playwright 每个用例都是新浏览器，不处理的话提示会出现在所有页面用例里。默认上下文和自建上下文都要预先记上「已提示」，提示本身也不能遮挡页面。全量 Playwright 在 Task 2 跑。
5. **新版本通知**：只发在职成员；同一版本重跑不重复；第 1 版不发。测试在 Task 3。

## 按推荐定、待审

写计划时定下、设计里没有写明的：

1. 正文放在 API 里，经 `aboutData.get` 返回给页面（设计原写 `packages/shared`；web 运行时不依赖它，已同步改设计第 4、5.2、7 节）。
2. 首次提示用**不遮挡页面的非模态对话框**（固定在页面一角，不用 `showModal()`），关闭按钮叫「关闭提示」，避免和页面上已有的「关闭」按钮重名。
3. Playwright 的默认上下文预先记上「已提示」；自建上下文的 4 个用例文件（`assets`、`m1-acceptance`、`ma-acceptance`、`plans`）也带上同样的状态；只有说明页用例从空白浏览器开始。
4. 点「目前开着的 AI 功能」里的名称，滚动到正文里对应的说明，不改地址栏的 hash（页面用 hash 做路由）。
5. 规格同步并入 Task 3；`docs/switchover.md` 第 8 项加一句：通知里附上「AI 与数据说明」页。

---

### Task 1: 项目和版本的成员名单与管理

**Review Focus：** `scope.members` 的读权限和 `canManage` 都要经 `authorize`（管理员放行、无权与不存在同一错误），`canManage` 不能在页面上自己算；添加、移除后刷新的范围（名单和项目列表）。

**Files:**
- Modify: `apps/api/src/modules/scopes/service.ts`（新增 `listMembers`；`addMember` 预查重复）、`apps/api/src/modules/scopes/router.ts`（新增 `members`）
- Create: `apps/web/src/pages/scopes/ScopeMembersPanel.tsx`
- Modify: `apps/web/src/pages/scopes/ScopeDetailPage.tsx`（在「资料外发」那一节之后插入一行 `<ScopeMembersPanel scopeId={id} kind={current.kind} />`）；`UserSelect` 需要排除已有成员时，在 `apps/web/src/pages/scopes/shared.tsx` 给它加一个可选参数
- Test: `apps/api/tests/scopes/scopes.test.ts`、`apps/web/e2e/scopes.spec.ts`

**Interfaces:**
- Produces:
  - `listMembers(q: Queryable, actor: Actor, input: { scopeId: string }): Promise<{ canManage: boolean; items: { id: string; version: number; userId: string; displayName: string; status: 'active' | 'departed' }[] }>`，`items` 按 `displayName`、再按 `id` 排序。
  - tRPC `scope.members`：`authedProcedure.input(z.object({ scopeId: z.uuid() }).strict()).query(...)`。

- [ ] **Step 1: 写失败的 API 测试**（`scopes.test.ts`，沿用文件里已有的 `admin`、`manager`、`member`、`stranger`、`rootOwner` 和 `expectAppError`）

```ts
test('scope.members lists members by name with their status for anyone who can read the scope', async () => {
  // rootOwner 建项目后加 member 和另一人 b；再把 b 的 users.status 改成 'departed'
  // member 调用：items 含两人，b 的 status 为 'departed'，按 displayName 排序；canManage === false
  // rootOwner、admin 调用：canManage === true
  // manager（team_manager）调用：能读，canManage === false
});
test('scope.members gives a non-reader the same error for a real and a missing scope', async () => {
  // stranger 对真实项目和 randomUUID() 都得到 INACCESSIBLE
});
test('adding someone who is already a member says so', async () => {
  // 第二次 addMember 被拒：code VALIDATION，message '他已经是成员'
});
test('a removed member who still owns a work item in the scope can still read it', async () => {
  // makeWorkItem({ scopeId, ownerId: member.userId }) 后移除 member：scope.get 仍成功，scope.members 里没有他
});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test scopes/` → 新用例 FAIL（`scope.members` 不存在；重复添加的提示是「关联已存在」）。

- [ ] **Step 3: 实现** `listMembers` 和路由；`addMember` 在插入前查同一 `scopeId`、`userId` 是否已有成员关系，有就抛 `new AppError('VALIDATION', '他已经是成员')`（并发时唯一约束仍兜底为原来的「关联已存在」）。`canManage`：用 `authorize(q, actor, canManageScope(scopeId))`，只把 `INACCESSIBLE` 转成 `false`，其他错误照常抛出。

- [ ] **Step 4: 确认 API 通过** — Run: `pnpm --filter api test scopes/` → PASS。

- [ ] **Step 5: 写失败的页面用例**（`e2e/scopes.spec.ts`）

```ts
test('a root owner adds and removes a scope member on the detail page', async ({ page }) => {
  // 打开 #/scopes/<id>，「成员」一节显示「还没有成员」
  // 选一个在职的人，点「添加成员」→ 名单出现他，状态区显示「已添加 <姓名>」；候选里不再有他
  // 点「移除<姓名>」→ 出现「确定移除 <姓名>？」；点「取消」名单不变
  // 再点「移除<姓名>」→「确定」→ 名单里没有他，显示「已移除 <姓名>」
});
test('a member sees the member list without add or remove buttons', async ({ page }) => {
  // 以成员身份打开：看得到名单和说明文字，没有「添加成员」和「移除」
});
```

- [ ] **Step 6: 确认失败** — Run: `pnpm --filter web exec playwright test e2e/scopes.spec.ts` → 新用例 FAIL。

- [ ] **Step 7: 实现 `ScopeMembersPanel({ scopeId, kind }: { scopeId: string; kind: 'project' | 'release' })`**，文案定死：
  - 一节 `aria-label="成员"`，标题「成员」。
  - 说明（`kind` 为 `release` 时把「项目」换成「版本」）：「成员可以查看本项目的全部工作项。根负责人，以及工作项的负责人、验收负责人和协作人，不在名单里也能查看；移除成员后，他名下还有本项目的工作项时，仍然能查看。」
  - 没有成员时：「还没有成员」。离职的人名后标「已离职」。
  - `canManage` 时：选人控件标签「选择成员」（只列在职的人、排除已有成员），按钮「添加成员」；每人一个「移除」按钮（`aria-label` 为「移除<姓名>」），点后在同一处显示「确定移除 <姓名>？」和「确定」「取消」。
  - 成功后状态区（`role="status"`）显示「已添加 <姓名>」或「已移除 <姓名>」，并刷新 `scope.members` 和 `scope.list`；失败用 `CommandError` 显示，已选的人保留。
  - 名单读取失败时显示错误，已选的人不清空。

- [ ] **Step 8: 确认通过** — Run: `pnpm check && pnpm --filter api test scopes/ && pnpm --filter web exec playwright test e2e/scopes.spec.ts` → PASS。

- [ ] **Step 9: 提交** — `git commit -m "feat: show and manage scope members on the project and release pages"`

---

### Task 2: 「AI 与数据说明」页和首次提示

**Review Focus：** 正文和定稿逐字一致（标点、粗体的边界、顺序）；`enabledAboutFeatures` 的口径（总开关关 → 空；「日报默认绑定」要求提醒员也开）；首次提示不出现在其他页面用例里，也不遮挡页面。

**Files:**
- Create: `apps/api/src/modules/aboutData/content.ts`、`apps/api/src/modules/aboutData/service.ts`、`apps/api/src/modules/aboutData/router.ts`
- Modify: `apps/api/src/router.ts`（注册 `aboutData: aboutDataRouter`）
- Create: `apps/web/src/pages/about/AboutDataPage.tsx`、`apps/web/src/components/AboutDataIntro.tsx`
- Modify: `apps/web/src/main.tsx`（路由 `/about-data`；在 `AppLayout` 里放 `<AboutDataIntro path={path} />`）、`apps/web/src/components/AppLayout.tsx`（`<IcpFooter />` 前插入「AI 与数据说明」链接）、`apps/web/src/style.css`（提示的位置和页面样式）
- Modify: `apps/web/playwright.config.ts`（默认上下文预置「已提示」）；`apps/web/e2e/assets.spec.ts`、`m1-acceptance.spec.ts`、`ma-acceptance.spec.ts`、`plans.spec.ts` 里的 `browser.newContext()` 带上同样的状态（共用常量放在 `apps/web/e2e/intro.ts`）
- Test: `apps/api/tests/aboutData/aboutData.test.ts`、`apps/web/e2e/about-data.spec.ts`

**Interfaces:**
- Produces（`content.ts`）：

```ts
export type AboutFeatureKey =
  | 'daily_summary' | 'weekly_summary' | 'record_assist' | 'record_auto_link'
  | 'next_day' | 'capability_mining' | 'intake';
export type AboutListItem = { lead?: string; text: string }; // lead 是定稿里列表项开头的粗体词
export type AboutBlock =
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; items: AboutListItem[] }
  | { kind: 'feature'; feature: AboutFeatureKey | null; title: string; text: string };
export type AboutSection = {
  id: string;
  title: string;
  blocks: AboutBlock[];
  listsEnabledFeatures?: true; // 只有「哪些 AI 功能会读你的资料」一节为 true
};
export const ABOUT_DATA: {
  version: number;   // 第 1 版为 1
  date: string;      // '2026-11-29'
  title: string;     // 'AI 与数据说明'
  intro: string;     // 定稿标题下「这一页说明：……不需要你确认。」一段
  sections: AboutSection[];
};
```

  定稿里「**日汇总**：……」这类段落誊成 `feature` 块：粗体部分作 `title`，冒号后面作 `text`；填写辅助的 `title` 是「填写辅助（不是 AI，不外发）」，`feature` 为 `null`。功能键：日汇总 `daily_summary`、周汇总 `weekly_summary`、AI 提醒员 `record_assist`、日报默认绑定 `record_auto_link`、下一工作日建议 `next_day`、能力和资产挖掘 `capability_mining`、承接评估 `intake`。
- Produces（`service.ts`）：`enabledAboutFeatures(q: Queryable): Promise<{ enabled: boolean; features: AboutFeatureKey[] }>`。读 `ai_enabled` 和各 `ai_feature_<键>`；`enabled` 为 `false` 时 `features` 为空；`record_auto_link` 只在 `ai_feature_record_assist` 也为 `'true'` 时列出；顺序同正文。
- Produces（`router.ts`）：`aboutDataRouter = router({ get: authedProcedure.query(...) })`，返回 `{ ...ABOUT_DATA, ai: { enabled: boolean; features: AboutFeatureKey[] } }`。Task 3 用 `ABOUT_DATA.version`。
- 浏览器本地存储键：`teamhub.aboutDataIntroShown`，值 `'1'`。

- [ ] **Step 1: 写失败的 API 测试**（`tests/aboutData/aboutData.test.ts`；每个测试文件有自己的测试库，可以直接改 `app_settings`）

```ts
test('aboutData.get returns the notice text and version to any signed-in member', async () => {
  // 普通成员调用：version 1，date '2026-11-29'，title 'AI 与数据说明'
  // sections 的标题依次为 ['你的记录谁能看到','哪些 AI 功能会读你的资料','资料发到哪里','AI 的结论不是对你的评价','能力信息怎么查看和更正','有疑问找谁']
  // 只有第二节 listsEnabledFeatures 为 true；第二节 feature 块的 feature 依次为
  // ['daily_summary','weekly_summary','record_assist','record_auto_link','next_day','capability_mining','intake',null]
});
test('enabled features follow the AI settings', async () => {
  // ai_enabled='false'：{ enabled: false, features: [] }
  // ai_enabled='true'，日汇总、周汇总、提醒员、默认绑定开，其余关：['daily_summary','weekly_summary','record_assist','record_auto_link']
  // 再关提醒员（默认绑定仍开）：['daily_summary','weekly_summary']
});
test('the notice text cannot change without a new version', async () => {
  // sha256(JSON.stringify({ title, intro, sections })) 等于测试里按版本号记下的值：{ 1: '<实现时算出的摘要>' }
  // 失败信息写明：改了正文就要改 version 和 date，并在这里记下新版本的摘要
});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test aboutData/` → FAIL。

- [ ] **Step 3: 实现** `content.ts`（逐字誊写定稿）、`service.ts`、`router.ts` 和注册。

- [ ] **Step 4: 确认 API 通过** — Run: `pnpm --filter api test aboutData/` → PASS。

- [ ] **Step 5: 写失败的页面用例**（`e2e/about-data.spec.ts`，文件开头 `test.use({ storageState: { cookies: [], origins: [] } })`，从空白浏览器开始）

```ts
test('the footer link opens the notice with its version and the enabled AI features', async ({ page }) => {
  // 先访问一次并把 teamhub.aboutDataIntroShown 设为 '1'，再登录普通成员
  // 点页面底部「AI 与数据说明」→ 地址为 #/about-data；h1「AI 与数据说明」；显示「第 1 版 · 2026-11-29」；六节标题都在
  // 「目前开着的 AI 功能」列出的名称与 aboutData.get 的 ai.features 对应
  // 管理员经 admin.aiSettings.set 关掉「周汇总」后刷新，「周汇总」不再列出；把 ai_enabled 关掉后刷新，显示「AI 目前整体暂停，下面各项都不会生成新内容。」；用例结束恢复原值
  // 点列表里的「日汇总」，地址仍是 #/about-data，正文的日汇总说明滚到可见区域
});
test('the intro appears once per browser', async ({ page }) => {
  // 登录后进首页：出现 aria-label 为「AI 与数据说明」的提示，含开头一段、「查看说明」「关闭提示」
  // 提示出现时首页上的按钮仍能点（提示不是模态的）
  // 点「关闭提示」后刷新、换到别的页面，都不再出现
});
test('opening the notice directly marks the intro as shown', async ({ page }) => {
  // 登录后直接打开 #/about-data：不出现提示；再回首页也不出现
});
test('no intro when browser storage is unavailable', async ({ page }) => {
  // addInitScript 让 localStorage.getItem、setItem 抛错；登录进首页不出现提示，页面正常
});
```

- [ ] **Step 6: 确认失败** — Run: `pnpm --filter web exec playwright test e2e/about-data.spec.ts` → FAIL。

- [ ] **Step 7: 实现页面、提示和页脚链接**，文案定死：
  - 页面：`h1` 为 `ABOUT_DATA.title`；其下「第 {version} 版 · {date}」；正文按节显示，`lead` 用 `<strong>`，全部按纯文本渲染。
  - `listsEnabledFeatures` 那一节的正文开头之后显示小标题「目前开着的 AI 功能」：`ai.enabled` 为假时显示「AI 目前整体暂停，下面各项都不会生成新内容。」；为真但一项都没有时显示「目前没有开着的 AI 功能。」；否则列出功能名称（即 `feature` 块的 `title`），点击用 `scrollIntoView` 滚到对应说明，不改 hash。
  - 读取失败：用 `commandMessage` 显示错误，加「重试」按钮。
  - 页脚：`AppLayout` 里 `<IcpFooter />` 前插入 `<p className="about-data-link"><a href="#/about-data">AI 与数据说明</a></p>`。登录页（`AuthLayout`）不加。
  - `AboutDataIntro({ path }: { path: string })`：读本地存储键；`path === '/about-data'` 时写入键、不显示；没有记过时先写入键再显示（非模态、固定在页面一角，`aria-label="AI 与数据说明"`），内容是 `intro`、链接「查看说明」（`#/about-data`，点后隐藏）、按钮「关闭提示」；读写存储抛错时不显示；`aboutData.get` 没读到时不显示。
- [ ] **Step 8: 给现有页面用例预置「已提示」**：`playwright.config.ts` 的 `use.storageState` 设为只含 `http://127.0.0.1:5174` 源、`teamhub.aboutDataIntroShown = '1'` 的状态；常量放在 `e2e/intro.ts`，四个自建上下文的文件在 `browser.newContext()` 里传同一个 `storageState`。

- [ ] **Step 9: 确认通过** — Run: `pnpm check && pnpm --filter api test aboutData/ && pnpm --filter web exec playwright test` → 全部 PASS（全量 Playwright 用来确认提示没有出现在其他用例里）。

- [ ] **Step 10: 提交** — `git commit -m "feat: add the AI and data notice page with a one-time intro"`

---

### Task 3: 新版本的站内通知和规格同步

**Review Focus：** 收件人在插入通知的同一条语句里按 `users.status = 'active'` 筛选；第 1 版的运行键为 `null`（不发、也不写任务记录）；去重键 `about_data:v<N>` 让重跑不重复。

**Files:**
- Create: `apps/api/src/modules/aboutData/notice.ts`
- Modify: `apps/api/src/modules/jobs/definitions.ts`（`jobDefinitions` 末尾加一项 `aboutDataNoticeJob(ABOUT_DATA.version)`）、`apps/web/src/pages/admin/JobRunsPage.tsx`（任务名 `about_data_notice: 'AI 与数据说明更新通知'`）、`apps/web/src/pages/NotificationsPage.tsx`（`target()` 里在 `if (!id)` 之前加 `type === 'about_data'` → `'#/about-data'`）
- Modify: `docs/requirements/TeamHub_产品需求规格说明书_V0.9.md`、`docs/switchover.md`
- Test: `apps/api/tests/aboutData/notice.test.ts`、`apps/web/e2e/notifications.spec.ts`

**Interfaces:**
- Consumes: Task 2 的 `ABOUT_DATA.version`；`jobs/definitions.ts` 的 `JobDef` 类型（type-only import）；`jobs/reminders.ts` 的 `systemActor`。
- Produces:
  - `aboutDataNoticeJob(version: number): JobDef`：`name: 'about_data_notice'`；`dueRunKey` 在 `version >= 2` 时返回 `` `v${version}` ``，否则 `null`；`run` 调 `sendAboutDataNotice(db, now, version)`。
  - `sendAboutDataNotice(db: Db, now: Date, version: number): Promise<null>`：在 `runCommand`（`name: 'job.about_data_notice'`，`actor: systemActor`，`actorType: 'system'`，`input: { version }`）里，用一条 `insert … select` 给全体 `status = 'active'` 的用户各插一条通知：`kind: 'about_data_updated'`，`title: `AI 与数据说明已更新（第 ${version} 版）``，`objectType: 'about_data'`，`objectId: null`，`dedupeKey: `about_data:v${version}``，冲突时不插入。不逐条写审计（同 `summaryReady`）。

- [ ] **Step 1: 写失败的 API 测试**（`tests/aboutData/notice.test.ts`）

```ts
test('version 1 is never due and the current version is 1', async () => {
  // aboutDataNoticeJob(1).dueRunKey(db, now) 为 null；ABOUT_DATA.version 为 1
  // jobDefinitions 里有 name 为 'about_data_notice' 的一项
});
test('a new version is due once under its version key', async () => {
  // aboutDataNoticeJob(2).dueRunKey(db, now) === 'v2'
});
test('a new version notifies every active user once and skips departed users', async () => {
  // makeUser 一个在职 a、一个 status 'departed' 的 b
  // sendAboutDataNotice(db, now, 2) 跑两次：a 恰有一条 kind 'about_data_updated'、
  // title 'AI 与数据说明已更新（第 2 版）'、dedupeKey 'about_data:v2'、objectType 'about_data'、objectId null；b 没有
  // notification.list 对 a 返回这一条
});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test aboutData/` → 新用例 FAIL。

- [ ] **Step 3: 实现** `notice.ts`、在 `jobDefinitions` 末尾注册、任务页中文名、通知页链接。

- [ ] **Step 4: 写页面用例**（`e2e/notifications.spec.ts`）：

```ts
test('an AI and data notice update links to the notice page', async ({ page }) => {
  // 直接在 e2e 库里给普通成员插一条 about_data_updated 通知（虚构，dedupeKey 'about_data:v2'）
  // 通知页上标题「AI 与数据说明已更新（第 2 版）」是链接，点击后到 #/about-data
});
```

- [ ] **Step 5: 规格同步**（文字照抄设计第 5.3 节）：
  - NFR-04：「成员应了解工作记录的可见范围及其分析的用途。」改为「成员应了解工作记录的可见范围及其分析的用途，由「AI 与数据说明」页集中告知：只告知，不要求确认；内容变化时通知全体在职成员（D-79）。」
  - 第八章 AT-31 之后加「## AT-33 AI 与数据说明」，三条照设计第 5.3 节。
  - 附录 A 在 D-77 之后加 D-79 一行（标题「AI 与数据说明」，内容照设计第 5.3 节，对应「NFR-04、AT-33」）。
  - 修订记录在 2026-11-23 那行之后加：`| V0.9 | 补充修订 | 新增「AI 与数据说明」页，落实 NFR-04「成员应了解」一条。见 D-79 | 2026-11-29 |`。
  - 不加 FR-25、D-78、AT-32。
  - `docs/switchover.md` 第 8 项末尾加一句：「通知里附上页面底部「AI 与数据说明」的链接，说明 AI 读哪些资料、发到哪里、谁能看到结果。」

- [ ] **Step 6: 确认通过** — Run: `pnpm check && pnpm --filter api test aboutData/ jobs/ && pnpm --filter web exec playwright test e2e/notifications.spec.ts` → PASS。

- [ ] **Step 7: 提交** — `git commit -m "feat: notify active members when the AI and data notice changes"`

---

## 杭州窗口

用户 2026-11-29 定：杭州维护窗口（升级加任务重组）等这一批做完再一起上，所以窗口带回的问题不进这一期，另起批次。

## 计划外、由 Claude 做

1. 用户定了停写 OA 的日期、13 个不写日报账号的告知方式后，定稿切换当天的通知稿（`.ledger/pre-switch-1129/switchover-notice-draft.md`）。
2. 全部完成并验收后更新 `.ledger/ops/status.md`「切换前收尾批次」一节。合入 main、部署，按交接和用户的决定办。
