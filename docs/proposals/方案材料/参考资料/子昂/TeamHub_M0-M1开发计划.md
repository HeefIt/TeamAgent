# TeamHub M0–M1（可以替换 OA）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 做出一个可以取代 OA 的 TeamHub：账号和权限、项目版本和工作项树、工作记录、问题风险、周计划、反馈、备忘、日程、工作中心、结构化每日汇总、负责人更换和离职，以及 OA 历史数据导入。

**Architecture:** TypeScript 全栈的模块化单体。Fastify + tRPC 提供接口，所有写操作走同一个命令管道（权限、幂等、业务、审计、通知在同一事务）；一个 worker 进程跑定时任务；PostgreSQL 保存全部事实；React 单页应用是唯一前端。

**Tech Stack:** Node.js 24、pnpm 工作区、TypeScript 严格模式、Fastify 5、tRPC 11、Drizzle ORM（npm 稳定版）+ node-postgres、PostgreSQL 17、Zod、React、Vite、TanStack Query、TanStack Table、React Router、Tailwind CSS、shadcn/ui、Vitest、Playwright、Biome、Caddy、Docker Compose。

**Spec:** `docs/superpowers/specs/2026-11-01-teamhub-p0-design.md`（设计）；`docs/requirements/TeamHub_产品需求规格说明书_V0.7.md`（规格）。业务规则以规格为准。

**不在本计划内：** 设计第 15 节的 M2（验收、依赖、里程碑关闭、发布、交付）和 M3（基线、变更）。它们依赖本计划产出的接口，到时各写一份计划。

## Global Constraints

- 界面文字只用中文；不做国际化。
- 所有写操作走 `runCommand` 并写审计（带前后值）；事务内不调用外部网络，不写文件。
- 管理员放行只写在 `authorize` 一处；业务规则写在服务函数里，对管理员同样生效。操作记录写 `actor_id` 和 `acting_as`。
- 无权限和不存在都返回 `FORBIDDEN` + 业务错误码 `INACCESSIBLE`。
- 绝不提供返回全部数据或整体覆盖的接口；绝不做项目级锁或项目级版本号。
- 业务日期是 `YYYY-MM-DD` 字符串，按 Asia/Shanghai 理解；时间戳用 `timestamptz`。工作日从工作日历取，不写死周一到周五；一周从周日开始；试点工作日是周日至周四。
- 不出现按工时、字数、条数、表情数对个人的排名或对比。
- 不做 P1 入口，不显示占位内容；后续阶段才有的内容（验收、基线）直接不出现，不显示零值。
- 前端不放密钥、账号或种子数据；不使用 `dangerouslySetInnerHTML`。
- 普通日志不记录请求正文、工作记录内容和密码。
- OA 导出文件和真实数据不进 Git；测试只用合成数据。
- 依赖装稳定版并写入 lockfile；Drizzle 只用核心查询构建器，不用关系查询 API，不用 1.0 候选版。
- 测试连接数据库用连接池（`max: 5`），不要每次新建连接。

## Review Focus

1. **补填和休息日的记录：** 成员几天后补填，或在周五、周六填写。记录要落在所填日期，汇总标为“补交”，不算缺失，也不影响别人。（OA 数据中 32% 的日报不是当天填写。）测试在 Task 11、Task 18。
2. **服务器时区：** 云服务器和容器通常是 UTC。上海时间 00:30 打开页面，“今天”必须是上海日期。测试在 Task 5。
3. **重复提交和同时编辑：** 连点两下只产生一条；手机和电脑同时改同一条，后保存的看到中文提示，不被静默覆盖。测试在 Task 3、Task 11、Task 12。
4. **已离职的人：** 会话立即失效，不能再被选为负责人或参与人；历史记录仍显示其姓名。测试在 Task 20、Task 21。
5. **文字里的 HTML 和脚本：** 系统在公网上，备忘、留言、记录里的 `<img onerror=...>` 必须原样显示为文字，不被执行。测试在 Task 15。
6. **暂缓中的事项仍算未关闭：** “未关闭”一律写 `status <> 'closed'`，不要写 `status in ('open','in_progress')`，否则暂缓的阻塞会从 `hasOpenBlocker`、汇总的待决事项、离职移交和 M2 的里程碑关闭清单里漏掉。退出暂缓时重置催办计时，否则恢复通知和催办会在同一小时各发一条。测试在 Task 10、Task 17、Task 18、Task 20。

## 按推荐定、待审

设计没有明确、这份计划定下的事：

1. 本计划只到 M1，M2、M3 另写。
2. `users.requires_daily_record` 默认 `true`，用来排除不写日报的人（如总裁），否则记录缺失会大量误报。
3. 会话有效期 30 天；同一 IP 登录请求每 10 分钟最多 30 次。
4. 催办间隔默认 24 小时，每小时检查，只在工作日 09:00–18:00 发送；这些值放在 `app_settings`，可以改。
5. M1 里项目和版本由 `scope.activate` 转为 `active`；M3 改为由确认基线触发。
6. “今日计划”不单独存储：前一工作日的 `next_text` 作为今天记录的预填内容，编辑后就是今天的记录。
7. `attachments` 表提前到本计划（Task 21），用于保存 OA 原始导出文件。
8. L3 风险通知其他项目的根负责人时，如果对方无权查看该工作项，标题只写“你的项目受一项严重风险影响”，不写具体内容。
9. 成员资料页（FR-01 验收标准）可见范围：本人、直属负责人、团队管理者、管理员。
10. 代码规范工具用 Biome；开发数据库端口 54329。
11. 暂缓与复查（规格 FR-13 第 7 条、D-52；设计第 7.9 节）加入 Task 10、17、18、19、20（2026-11-05 补充）。

---

## 约定

测试代码块里的 `/* … */` 表示断言就是测试名和注释所述，由实现者写出。每个任务的页面都放进 `AppLayout`，写操作都用 `useCommand`。

## 文件结构

```text
apps/api/src/
  core/        db.ts errors.ts authz.ts command.ts audit.ts notify.ts calendar.ts settings.ts trpc.ts http.ts
  db/          schema.ts（汇总各模块 schema）
  modules/     auth org scopes workitems risks records plans feedback memos calendar
               notifications jobs summary center importer
               （每个模块：schema.ts service.ts router.ts rules.ts，按需取用）
  router.ts main.ts worker.ts
  cli/         import-oa.ts create-admin.ts
apps/api/migrations/   Drizzle 生成的迁移和手写 SQL
apps/api/tests/        按模块对应；helpers/（db.ts factory.ts caller.ts）；fixtures/oa-sample.json
apps/web/src/          main.tsx trpc.ts lib/ components/ pages/
apps/web/e2e/          Playwright
packages/shared/src/   index.ts（枚举、错误码、共用 Zod）
deploy/                compose.dev.yml compose.yml Caddyfile Dockerfile.api Dockerfile.web backup.sh restore.sh
```

## M0 骨架

### Task 1: 工作区、工具链和开发数据库

**Files:**
- Create: `package.json`、`pnpm-workspace.yaml`、`tsconfig.base.json`、`biome.json`、`.env.example`、`deploy/compose.dev.yml`
- Create: `apps/api/{package.json,tsconfig.json,vitest.config.ts,src/core/db.ts}`、`apps/web/package.json`（占位，Task 6 充实）、`packages/shared/{package.json,tsconfig.json,src/index.ts}`
- Test: `apps/api/tests/smoke.test.ts`

**Interfaces:**
- Produces: `createDb(url: string): Db`；`type Db`、`type Tx`、`type Queryable = Db | Tx`；根脚本 `pnpm check`（`tsc -b` + `biome check .`）、`pnpm test`；开发数据库 `postgres://teamhub_owner:dev@localhost:54329/teamhub`。

- [ ] **Step 1: 创建分支并提交现有文档**

```bash
git switch -c feat/m0-m1
git add .gitignore docs
git commit -m "docs: add TeamHub requirements, P0 design and M0-M1 plan"
```

- [ ] **Step 2: 写失败的冒烟测试 `apps/api/tests/smoke.test.ts`**

```ts
test('connects to postgres 17', async () => {
  const db = createDb(process.env.DATABASE_URL!);
  const r = await db.execute(sql`select current_setting('server_version_num')::int as v`);
  expect(r.rows[0].v).toBeGreaterThanOrEqual(170000);
});
```

- [ ] **Step 3: 启动数据库，确认测试失败**

Run: `docker compose -f deploy/compose.dev.yml up -d db; pnpm install; pnpm --filter api test smoke`
Expected: FAIL，`createDb` 未定义。

- [ ] **Step 4: 实现工作区配置和 `createDb`**

`tsconfig.base.json` 打开 `strict`、`noUncheckedIndexedAccess`。`createDb` 用 node-postgres 连接池，`max: 5`。

- [ ] **Step 5: 确认通过**

Run: `pnpm check; pnpm test`
Expected: 全部通过。

- [ ] **Step 6: 提交**

`git add -A && git commit -m "chore: set up workspace, tooling and dev database"`

### Task 2: 基础表、数据库账号和只追加保护

**Files:**
- Create: `apps/api/src/db/schema.ts`、`apps/api/src/modules/org/schema.ts`、`apps/api/src/modules/auth/schema.ts`、`apps/api/src/core/schema.ts`、`apps/api/drizzle.config.ts`、`apps/api/migrations/*`
- Create: `apps/api/tests/helpers/db.ts`、`apps/api/tests/global-setup.ts`
- Test: `apps/api/tests/core/append-only.test.ts`

**Interfaces:**
- Consumes: `createDb`（Task 1）。
- Produces: 表 `users`（含设计 6.1 的字段，另加 `requires_daily_record`、`totp_secret`、`failed_logins`、`locked_until`、`source`、`source_id`；`password_hash` 可空）、`user_roles`、`sessions`、`groups`、`domains`、`user_domains`、`user_unavailability`、`audit_events`、`notifications`、`command_receipts`、`job_runs`、`reminder_states`、`work_calendar`、`calendar_exceptions`、`app_settings`。
- Produces: SQL 函数 `protect_append_only(table_name text)`，给表加拒绝 UPDATE、DELETE 的触发器（错误信息含 `append-only`），并撤销 `teamhub_app` 的这两项权限。M2、M3 新增只追加表时调用它。
- Produces: 测试工具 `testDb(): Db`（每个测试文件从模板库克隆一个新库，以 `teamhub_app` 连接）、`ownerDb(): Db`。

- [ ] **Step 1: 写失败的测试**

```ts
test('teamhub_app cannot update or delete audit_events', async () => {
  const db = testDb();
  await insertAuditRow(db);
  await expect(db.execute(sql`update audit_events set action='x'`)).rejects.toThrow(/permission denied/);
  await expect(db.execute(sql`delete from audit_events`)).rejects.toThrow(/permission denied/);
});
test('even the owner is stopped by the trigger', async () => {
  await expect(ownerDb().execute(sql`delete from audit_events`)).rejects.toThrow(/append-only/);
});
test('work calendar defaults to Sunday through Thursday', async () => {
  const rows = await testDb().select().from(workCalendar);
  expect(rows.map(r => r.weekday).sort()).toEqual([0, 1, 2, 3, 4]);
});
```

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter api test append-only`
Expected: FAIL，表不存在。

- [ ] **Step 3: 写 schema 和迁移**

用 Drizzle 定义表并生成迁移。手写一个 SQL 迁移（`drizzle-kit generate --custom`）：建 `teamhub_app` 账号，授予默认的增删改查权限，创建 `protect_append_only` 并用于 `audit_events`，写入工作日默认值（周日至周四，`weekday` 中周日为 0）和 `app_settings` 默认值：`summary_time=08:30`、`reminder_interval_hours=24`、`work_hours_start=09:00`、`work_hours_end=18:00`。`command_receipts` 不设只追加。`notifications` 的 `(recipient_id, dedupe_key)` 建唯一索引；`job_runs` 的 `(job, run_key)` 建唯一索引。`global-setup.ts` 建模板库并执行迁移。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter api test`
Expected: 全部通过。

- [ ] **Step 5: 提交**

`git add -A && git commit -m "feat: add base schema, db roles and append-only protection"`

### Task 3: 命令管道、权限和错误

**Files:**
- Create: `packages/shared/src/index.ts`（错误码、角色枚举）、`apps/api/src/core/{errors.ts,authz.ts,audit.ts,notify.ts,command.ts}`
- Test: `apps/api/tests/core/command.test.ts`、`apps/api/tests/core/authz.test.ts`、`apps/api/tests/helpers/factory.ts`

**Interfaces:**
- Consumes: 上一任务的表和 `testDb`。
- Produces（后续任务都依赖）：

```ts
type Actor = { userId: string; roles: Role[] };
type ActingAs = 'admin' | 'self' | 'root_owner' | 'owner' | 'ancestor_owner' | 'group_leader' | 'team_manager' | 'business' | 'member';
type Rule = (q: Queryable, actor: Actor) => Promise<ActingAs | null>;
function authorize(q: Queryable, actor: Actor, rule: Rule): Promise<ActingAs>; // 管理员直接返回 'admin'；null 抛 INACCESSIBLE
class AppError extends Error { constructor(code: ErrorCode, message: string) }
type AuditInput = { action: string; objectType: string; objectId: string; actingAs: ActingAs; before?: unknown; after?: unknown; reason?: string };
type NotificationInput = { recipientId: string; kind: string; title: string; objectType: string; objectId: string; dedupeKey: string };
type CommandContext = { tx: Tx; actor: Actor; audit(e: AuditInput): Promise<void>; notify(n: NotificationInput[]): Promise<void> };
function runCommand<T>(db: Db, o: { name: string; actor: Actor; key?: string; input: unknown }, fn: (c: CommandContext) => Promise<T>): Promise<T>;
```

- Produces: 错误码 `INACCESSIBLE`、`UNAUTHENTICATED`、`MUST_CHANGE_PASSWORD`、`TOTP_REQUIRED`、`STALE_VERSION`、`IDEMPOTENCY_CONFLICT`、`VALIDATION`、`INVALID_OWNER`、`INVALID_STATE`；测试工具 `expectAppError(p: Promise<unknown>, code: ErrorCode)`、`makeUser(db, opts?): Promise<Actor>`。

- [ ] **Step 1: 写失败的测试**

```ts
test('failure rolls back business write, audit and notification', async () => {
  await expect(runCommand(db, { name: 't', actor, input: {} }, async c => {
    await c.audit(auditInput); await c.notify([note]); throw new AppError('INVALID_STATE', 'x');
  })).rejects.toThrow();
  expect(await count(db, auditEvents)).toBe(0);
  expect(await count(db, notifications)).toBe(0);
});
test('same key and same input returns the first result without running again', async () => {
  let runs = 0;
  const run = () => runCommand(db, { name: 't', actor, key: 'k1', input: { a: 1 } }, async () => ({ n: ++runs }));
  const [a, b] = await Promise.all([run(), run()]);
  expect(a).toEqual(b);
  expect(runs).toBe(1);
});
test('same key with different input is rejected', async () => {
  await runCommand(db, { name: 't', actor, key: 'k2', input: { a: 1 } }, async () => ({}));
  await expectAppError(runCommand(db, { name: 't', actor, key: 'k2', input: { a: 2 } }, async () => ({})), 'IDEMPOTENCY_CONFLICT');
});
test('duplicate dedupeKey for one recipient produces one notification', async () => { /* 两次 notify 同键，count === 1 */ });
test('authorize lets admin through and reports acting_as admin', async () => {
  expect(await authorize(db, admin, async () => null)).toBe('admin');
});
test('authorize rejects when the rule returns null', async () => {
  await expectAppError(authorize(db, member, async () => null), 'INACCESSIBLE');
});
```

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter api test core/`
Expected: FAIL，函数未定义。

- [ ] **Step 3: 实现**

`runCommand` 用一个数据库事务：有 `key` 时先取 `pg_advisory_xact_lock(hashtext(scope || key))` 再查 `command_receipts`，`scope = name + ':' + actor.userId`，请求哈希是输入的规范化 JSON 的 SHA-256。结果 JSON 存入回执，重放时直接返回。`notify` 用 `on conflict do nothing`。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter api test core/`
Expected: 全部通过。

- [ ] **Step 5: 提交**

`git add -A && git commit -m "feat: add command pipeline, authz and app errors"`

### Task 4: 登录、会话和 API 外壳

**Files:**
- Create: `apps/api/src/core/{trpc.ts,http.ts}`、`apps/api/src/modules/auth/{service.ts,router.ts}`、`apps/api/src/router.ts`、`apps/api/src/main.ts`、`apps/api/src/cli/create-admin.ts`
- Test: `apps/api/tests/auth/auth.test.ts`、`apps/api/tests/helpers/caller.ts`

**Interfaces:**
- Consumes: `runCommand`、`authorize`、`Actor`。
- Produces: `buildServer(db): FastifyInstance`；`publicProcedure`、`authedProcedure`（附带 `ctx.actor`、`ctx.db`、`ctx.idempotencyKey`）；`appRouter`、`type AppRouter`；`callerFor(db, actor, key?)`。`AppError` 映射到 tRPC 错误，`error.data.appCode` 带业务码。
- Produces: 过程 `auth.login`、`auth.logout`、`auth.me`、`auth.changePassword`、`auth.totpBegin`、`auth.totpEnable`。

- [ ] **Step 1: 写失败的测试（走真实 HTTP：`server.inject`）**

```ts
test('session cookie is HttpOnly and SameSite=Lax', async () => {
  const res = await login('zhangsan', 'correct-horse-1');
  expect(res.headers['set-cookie']).toMatch(/HttpOnly/);
  expect(res.headers['set-cookie']).toMatch(/SameSite=Lax/);
});
test('mutations without the custom header are rejected', async () => { /* 无 x-teamhub-csrf，状态 403 */ });
test('unknown user and wrong password give the same error', async () => { /* 两次响应的错误码和文字相同 */ });
test('five failures lock the account for 15 minutes', async () => { /* 第 6 次即使密码正确也失败；时钟前进 15 分钟后成功 */ });
test('login attempts are rate limited per IP', async () => { /* 第 31 次返回 429 */ });
test('a user with must_change_password can only change password', async () => { /* 其他过程返回 FORBIDDEN，appCode MUST_CHANGE_PASSWORD */ });
test('passwords shorter than 10 characters are rejected', async () => { /* appCode VALIDATION */ });
test('an admin without TOTP enabled must set it up before anything else', async () => { /* 其他过程 appCode TOTP_REQUIRED */ });
test('an admin with TOTP must supply a valid code to log in', async () => { /* 缺码或错码失败，正确码成功 */ });
test('the token is stored only as a hash', async () => { /* sessions.token_hash 不等于 cookie 中的值 */ });
```

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter api test auth/`
Expected: FAIL。

- [ ] **Step 3: 实现**

密码用 `@node-rs/argon2`（argon2id），TOTP 用 `otplib`，IP 限速用 `@fastify/rate-limit`（每 10 分钟 30 次）。会话有效期 30 天，令牌随机生成，只存 SHA-256。`Secure` 由环境变量 `COOKIE_SECURE` 控制。写操作要求请求头 `x-teamhub-csrf: 1`。`Idempotency-Key` 请求头进入 `ctx.idempotencyKey`。日志关闭请求体记录。`create-admin.ts` 用命令行创建第一个管理员，并输出一次性密码。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter api test auth/`
Expected: 全部通过。

- [ ] **Step 5: 提交**

`git add -A && git commit -m "feat: add login, sessions, TOTP and API shell"`

### Task 5: 组织管理和工作日历

**Files:**
- Create: `apps/api/src/core/{calendar.ts,settings.ts}`、`apps/api/src/modules/org/{service.ts,rules.ts,router.ts}`
- Test: `apps/api/tests/core/calendar.test.ts`、`apps/api/tests/org/org.test.ts`

**Interfaces:**
- Consumes: 上述核心接口。
- Produces:

```ts
function todayInShanghai(now?: Date): string;
function weekStart(date: string): string;                    // 该日所在周的周日
function isWorkday(q: Queryable, date: string): Promise<boolean>;
function nextWorkday(q: Queryable, date: string): Promise<string>;
function previousWorkday(q: Queryable, date: string): Promise<string>;
function summaryTimeFor(q: Queryable, date: string): Promise<Date>; // nextWorkday(date) 的 summary_time（上海时间）
function getSetting(q: Queryable, key: string): Promise<string>;
function directLeads(q: Queryable, userId: string): Promise<string[]>; // 组长；无组长或无小组时为团队管理者
function assertActiveUser(q: Queryable, userId: string): Promise<void>; // 已离职或不存在抛 INVALID_OWNER
```

- Produces: 过程 `org.createUser`、`org.issueOneTimePassword`、`org.updateRoles`、`org.listUsers`、`org.upsertGroup`、`org.upsertDomain`、`org.updateMyProfile`（领域、主领域）、`org.addUnavailability`、`org.removeUnavailability`、`org.getCalendar`、`org.setCalendar`、`org.setSetting`。

- [ ] **Step 1: 写失败的测试**

```ts
test('today is the Shanghai date even when the server clock is UTC', () => {
  expect(todayInShanghai(new Date('2026-11-01T16:30:00Z'))).toBe('2026-11-02');
});
test('week starts on Sunday', () => {
  expect(weekStart('2026-11-04')).toBe('2026-11-01');
  expect(weekStart('2026-11-01')).toBe('2026-11-01');
});
test('Friday and Saturday are not workdays by default', async () => {
  expect(await isWorkday(db, '2026-11-06')).toBe(false); // 周五
  expect(await isWorkday(db, '2026-11-08')).toBe(true);  // 周日
});
test('the workday after Thursday is Sunday', async () => {
  expect(await nextWorkday(db, '2026-11-05')).toBe('2026-11-08');
});
test('a calendar exception overrides the weekday rule', async () => { /* 周五设为调休上班后 isWorkday 为 true */ });
test('summary for Thursday is due Sunday 08:30 Shanghai', async () => {
  expect((await summaryTimeFor(db, '2026-11-05')).toISOString()).toBe('2026-11-08T00:30:00.000Z');
});
test('direct leads fall back to team managers when a group has no leader', async () => { /* … */ });
test('members manage their own domains and unavailability but not others', async () => { /* 改别人的返回 INACCESSIBLE */ });
test('only admin can create accounts', async () => { /* team_manager 调用 org.createUser 返回 INACCESSIBLE */ });
test('a one-time password forces a change at first login', async () => { /* must_change_password 为 true */ });
```

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter api test calendar org/`
Expected: FAIL。

- [ ] **Step 3: 实现**

规则见设计第 5.2 节；一人一个小组，一位组长可以带多个小组。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter api test calendar org/`
Expected: 全部通过。

- [ ] **Step 5: 提交**

`git add -A && git commit -m "feat: add organization management and work calendar"`

### Task 6: 前端外壳

**Files:**
- Create: `apps/web/{package.json,vite.config.ts,index.html,playwright.config.ts}`、`apps/web/src/{main.tsx,trpc.ts}`、`apps/web/src/lib/useCommand.ts`、`apps/web/src/components/{AppLayout.tsx,ui/*}`、`apps/web/src/pages/{LoginPage,ChangePasswordPage,TotpPage,admin/*}.tsx`
- Test: `apps/web/e2e/auth.spec.ts`

**Interfaces:**
- Consumes: `AppRouter` 类型（只导入类型）、`auth.*`、`org.*`。
- Produces: `useCommand(mutationOptions)`：为一次用户动作生成 `crypto.randomUUID()` 作为 `Idempotency-Key`，请求中禁用按钮；遇 `STALE_VERSION` 显示“内容已被其他人修改，请刷新后重试”，遇 `INACCESSIBLE` 显示“无权访问或内容不存在”。`AppLayout`：导航为工作中心、工作记录、周计划、项目与版本、风险与问题、备忘、日程、每日汇总、通知；管理员多一个“管理”。后续任务的页面都放进这个布局。

- [ ] **Step 1: 写失败的 E2E 测试**

```ts
test('first login forces a password change, then shows the layout', async ({ page }) => {
  await login(page, seed.member.login, seed.member.oneTimePassword);
  await expect(page.getByRole('heading', { name: '修改密码' })).toBeVisible();
  await changePassword(page, 'correct-horse-1');
  await expect(page.getByRole('navigation')).toContainText('工作记录');
});
test('non-admin does not see 管理', async ({ page }) => { /* … */ });
test('admin can create an account and receives a one-time password once', async ({ page }) => { /* … */ });
test('layout fits a 390x844 phone with no horizontal scroll', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  /* scrollWidth <= clientWidth */
});
```

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter web exec playwright test auth`
Expected: FAIL。

- [ ] **Step 3: 实现**

Vite 把 `/api` 代理到本地 API。tRPC 客户端用 `httpLink`（不批量，每个请求带自己的幂等键）和 `@trpc/tanstack-react-query`，并发送 `x-teamhub-csrf: 1`。管理页：账号、小组、工作日历。Playwright 的 `webServer` 启动 API（连专用测试库）和 Vite，并写入种子数据。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter web exec playwright test auth; pnpm check`
Expected: 全部通过。

- [ ] **Step 5: 提交**

`git add -A && git commit -m "feat: add web shell, login flow and admin pages"`

## M1 替换 OA

### Task 7: 项目和版本

**Files:**
- Create: `apps/api/src/modules/scopes/{schema.ts,rules.ts,service.ts,router.ts}`
- Test: `apps/api/tests/scopes/scopes.test.ts`

**Interfaces:**
- Consumes: `runCommand`、`authorize`、`assertActiveUser`。
- Produces: 表 `products`、`scopes`、`scope_members`、`project_release_links`、`project_item_refs`（字段见设计 6.2）。规则 `canReadScope(scopeId): Rule`、`canManageScope(scopeId): Rule`。工厂 `makeProject(db, opts)`、`makeRelease(db, opts)`。过程 `scope.create`、`scope.update`、`scope.get`、`scope.list`、`scope.activate`、`scope.addMember`、`scope.removeMember`、`scope.linkRelease`、`scope.unlinkRelease`、`product.create`、`product.list`。

- [ ] **Step 1: 写失败的测试**

```ts
test('only team managers and admin create projects', async () => {
  await expectAppError(callerFor(db, member).scope.create(input), 'INACCESSIBLE');
  expect((await callerFor(db, manager).scope.create(input)).status).toBe('draft');
});
test('a non-member gets the same error for a real and a missing project', async () => {
  await expectAppError(callerFor(db, stranger).scope.get({ id: project.id }), 'INACCESSIBLE');
  await expectAppError(callerFor(db, stranger).scope.get({ id: randomUUID() }), 'INACCESSIBLE');
});
test('list returns only readable scopes', async () => { /* 成员只看到自己参与的 */ });
test('a departed user cannot be root owner', async () => { /* INVALID_OWNER */ });
test('customer_text is hidden from readers without business access', async () => {
  const seen = await callerFor(db, memberOfProject).scope.get({ id: project.id });
  expect(seen.customerText).toBeUndefined();
  expect((await callerFor(db, rootOwner).scope.get({ id: project.id })).customerText).toBe('客户甲');
});
test('stale expectedVersion is rejected', async () => { /* STALE_VERSION */ });
test('every change writes an audit event with before and after', async () => { /* … */ });
```

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter api test scopes/`
Expected: FAIL。

- [ ] **Step 3: 实现**

读取权限和商务资料范围见设计第 5.2 节。`canReadScope` 现阶段包括：成员表、根负责人、其中工作项的负责人和协作者（Task 8 补上）、其中里程碑的验收负责人（Task 8 补上）、团队管理者，以及外部项目的商务/市场。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter api test scopes/`
Expected: 全部通过。

- [ ] **Step 5: 提交**

`git add -A && git commit -m "feat: add projects, releases and their access rules"`

### Task 8: 工作项树

**Files:**
- Create: `apps/api/src/modules/workitems/{schema.ts,rules.ts,service.ts,router.ts}`
- Modify: `apps/api/src/modules/scopes/rules.ts`（读取规则补工作项负责人、协作者、验收负责人）
- Test: `apps/api/tests/workitems/workitems.test.ts`

**Interfaces:**
- Consumes: `canReadScope`、`canManageScope`、`assertActiveUser`。
- Produces: 表 `work_items`（设计 6.3 全部字段，含 `source`、`source_id`）、`work_item_collaborators`、`resource_needs`。规则 `canReadItem(id): Rule`、`canEditItem(id): Rule`。工厂 `makeWorkItem(db, opts)`。过程 `workItem.create`、`workItem.update`、`workItem.setStatus`、`workItem.cancel`、`workItem.confirmRecheck`、`workItem.move`、`workItem.tree`（返回带进度的节点）、`workItem.get`、`workItem.history`、`workItem.mine`、`scope.addItemRef`、`scope.removeItemRef`、`scope.items`（所属和引用的工作项）。
- Produces: `progressOf(q, itemId): Promise<number | null>`。

- [ ] **Step 1: 写失败的测试**

```ts
test('owner is required and must be active', async () => { /* 空或已离职都拒绝 */ });
test('a milestone requires an acceptance owner; other types must not have one', async () => { /* VALIDATION */ });
test('a child must be in the same scope as its parent', async () => { /* VALIDATION */ });
test('re-parenting cannot create a cycle', async () => { /* A>B，把 A 挂到 B 下被拒绝 */ });
test('progress counts done leaves and ignores cancelled ones', async () => {
  // 父节点下：done、todo、cancelled
  expect(await progressOf(db, parent.id)).toBe(50);
});
test('marking all children done does not close a milestone', async () => {
  expect((await get(milestone.id)).closureState).toBe('open');
});
test('only owner, ancestor owner or root owner can change status', async () => { /* 其他人 INACCESSIBLE；acting_as 正确 */ });
test('changing scope of a done item sets needs_recheck; confirming clears it', async () => { /* … */ });
test('cancel requires a reason and can record a replacement', async () => { /* … */ });
test('moving moves the whole subtree and drops references from the old release', async () => { /* … */ });
test('a referenced item shows the same owner, progress and status in both views and is not copied', async () => {
  const fromRelease = (await callerFor(db, relOwner).scope.items({ id: rel.id })).find(i => i.id === w.id)!;
  const fromProject = (await callerFor(db, projOwner).scope.items({ id: proj.id })).find(i => i.id === w.id)!;
  expect(fromProject).toMatchObject({ ownerId: fromRelease.ownerId, status: fromRelease.status, referenced: true });
  expect(await count(db, workItems, eq(workItems.title, w.title))).toBe(1);
});
test('a reference requires the release to be linked to the project', async () => { /* VALIDATION */ });
test('history lists every change with before and after', async () => { /* … */ });
test('resource needs may be empty or listed on any item', async () => { /* … */ });
```

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter api test workitems/`
Expected: FAIL。

- [ ] **Step 3: 实现**

改父子关系和移动时 `select ... for update` 锁定所属 `scopes` 行，用递归查询防环。`progressOf` 和 `tree` 用递归 CTE 实时计算，不存储。`scope.items` 对引用的工作项只返回该工作项本身，不展开其他内容。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter api test workitems/ scopes/`
Expected: 全部通过。

- [ ] **Step 5: 提交**

`git add -A && git commit -m "feat: add work item tree with progress and references"`

### Task 9: 项目与版本页面

**Files:**
- Create: `apps/web/src/pages/scopes/{ScopeListPage,ScopeDetailPage,WorkItemDialog,WorkItemHistory,MilestoneLine}.tsx`
- Test: `apps/web/e2e/scopes.spec.ts`

**Interfaces:**
- Consumes: `scope.*`、`workItem.*`、`useCommand`。
- Produces: 路由 `/scopes`、`/scopes/:id`。

- [ ] **Step 1: 写失败的 E2E 测试**

```ts
test('manager creates a project linked to a release and builds a tree', async ({ page }) => {
  // 建版本和项目，关联；建里程碑（必须选验收负责人）、工作包、任务
  await expect(page.getByRole('treegrid')).toContainText('固件集成');
});
test('a project view shows referenced release items marked as 引用', async ({ page }) => { /* … */ });
test('milestone line shows status as text, not color only', async ({ page }) => { /* … */ });
test('item history shows who changed what', async ({ page }) => { /* … */ });
```

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter web exec playwright test scopes`
Expected: FAIL。

- [ ] **Step 3: 实现**

树用 TanStack Table 的展开行。复杂页面只保证桌面可用。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter web exec playwright test scopes; pnpm check`
Expected: 全部通过。

- [ ] **Step 5: 提交**

`git add -A && git commit -m "feat: add project and release pages"`

### Task 10: 风险、问题和阻塞

**Files:**
- Create: `apps/api/src/modules/risks/{schema.ts,rules.ts,service.ts,router.ts}`、`apps/web/src/pages/risks/{RiskListPage,RiskDetailPage,RiskDialog}.tsx`、`apps/api/src/modules/feedback/schema.ts`（`comments` 表，先只有 `risk_item_id`；Task 11、14、15 各加自己的可空外键，并更新“恰好一个外键有值”的 CHECK）
- Test: `apps/api/tests/risks/risks.test.ts`、`apps/web/e2e/risks.spec.ts`

**Interfaces:**
- Consumes: `canReadItem`、`assertActiveUser`。
- Produces: 表 `risk_items`（设计 6.8）、`risk_item_links`、`comments`。

```ts
function createRiskItem(c: CommandContext, input: NewRiskItem): Promise<{ id: string }>;
function riskRecipients(q: Queryable, riskItemId: string, level: 'L1' | 'L2' | 'L3'): Promise<{ userId: string; canRead: boolean }[]>;
function hasOpenBlocker(q: Queryable, workItemId: string): Promise<boolean>;
function resumeDueDeferrals(db: Db, now: Date): Promise<number>; // Task 17 的“暂缓到期”任务调用；返回恢复条数
```

- Produces: 过程 `risk.create`、`risk.update`、`risk.assign`、`risk.setLevel`、`risk.close`、`risk.reopen`、`risk.defer`、`risk.undefer`、`risk.judgeBlocking`、`risk.addComment`、`risk.get`、`risk.list`。

- [ ] **Step 1: 写失败的测试**

```ts
test('AT-15: register, link, assign, track, close and query history without any AGENT', async () => { /* 走完整流程，history 含每一步 */ });
test('the assignee is notified', async () => { /* … */ });
test('L1 notifies related members and the task owner', async () => { /* 接收人集合精确相等 */ });
test('L2 adds the milestone owner', async () => { /* … */ });
test('L3 adds the root owner, and root owners of projects referencing the item', async () => { /* … */ });
test('raising the level notifies again; an unchanged level does not', async () => { /* 通知条数 */ });
test('a recipient who cannot read the item gets a generic title', async () => {
  const [n] = await notificationsFor(otherProjectOwner);
  expect(n.title).toBe('你的项目受一项严重风险影响');
  expect(n.title).not.toContain(risk.title);
});
test('closing requires a result; reopening keeps history', async () => { /* … */ });
test('an open blocker makes hasOpenBlocker true; closing makes it false', async () => { /* … */ });
test('judging blocking is limited to the milestone acceptance owner', async () => { /* 他人 INACCESSIBLE，管理员可以；记录 judged_by */ });
test('only the handler can defer an open item, with a review date after today', async () => { /* 他人 INACCESSIBLE，管理员可以；缺日期或日期不晚于今天 VALIDATION；已关闭的不能暂缓 */ });
test('a deferred blocker still makes hasOpenBlocker true', async () => { /* … */ });
test('undefer, a level raise and expiry all restore the previous status and reset the reminder clock', async () => { /* 三种都回到 deferred_from，两个字段清空，reminder_states.last_sent_at 为当前时间；等级提高只发等级通知 */ });
test('resumeDueDeferrals restores items due today or earlier and notifies the handler once', async () => { /* 复查日期为明天的不动；连跑两次只一条通知；审计 actor_type=system */ });
test('deferring an L3 item notifies root owners of linked scopes; L1 and L2 do not', async () => { /* … */ });
test('a deferred item can be closed directly; reassigning keeps the deferral', async () => { /* … */ });
```

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter api test risks/`
Expected: FAIL。

- [ ] **Step 3: 实现**

通知对象按规格 FR-14 的等级表。M1 没有依赖，“通过依赖或引用影响其他项目”先只算引用。`dedupeKey` 含事项 ID 和等级，等级提高自然再次提醒。依赖路径由 M2 加入 `riskRecipients`。暂缓规则见设计第 7.9 节，“未关闭”一律用 `status <> 'closed'`。页面只是列表、详情和登记对话框，详情页有暂缓和取消暂缓，列表可以按暂缓筛选；E2E 测试覆盖 AT-15 主流程。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter api test risks/; pnpm --filter web exec playwright test risks; pnpm check`
Expected: 全部通过。

- [ ] **Step 5: 提交**

`git add -A && git commit -m "feat: add risks, issues and blockers"`

### Task 11: 工作记录和可见范围

**Files:**
- Create: `apps/api/src/modules/records/{schema.ts,visibility.ts,service.ts,router.ts}`
- Modify: `apps/api/src/modules/feedback/schema.ts`（`comments` 加 `work_record_id`）
- Test: `apps/api/tests/records/records.test.ts`、`apps/api/tests/records/visibility.test.ts`

**Interfaces:**
- Consumes: `createRiskItem`、`directLeads`、`isWorkday`、`canReadItem`。
- Produces: 表 `work_records`（设计 6.7）。

```ts
function visibleRecordsWhere(q: Queryable, actor: Actor): Promise<SQL>; // 所有读取都走它
function canSeeWholeDay(ownerId: string): Rule;                         // 本人、直属负责人、团队管理者
function missingRecords(q: Queryable, date: string, userIds?: string[]): Promise<string[]>;
```

- Produces: 过程 `record.create`、`record.update`、`record.listDay`（某人某天）、`record.list`（过滤和分页）、`record.history`、`record.todaySuggestions`（我的任务和前一工作日的 `next_text`）。

- [ ] **Step 1: 写失败的测试**

```ts
// 可见范围矩阵
test.each([
  ['owner', true], ['group leader', true], ['team manager', true], ['admin', true],
  ['root owner of the linked project', true], ['root owner of an unrelated project', false],
  ['root owner of a project referencing the release item', true], ['another member', false],
])('%s sees the record: %s', async (who, expected) => { /* record.list 是否包含该记录 */ });
test('a root owner sees only the part linked to their project', async () => { /* 同一人同一天两个项目的记录，只见其一 */ });

test('a person can have many records in one day, including the same task twice', async () => { /* 18 条都保存 */ });
test('a record can have no work item', async () => { /* 计划外或研究工作 */ });
test('a problem creates an issue handled by the author at L1', async () => { /* risk_item_id 已设，handler 为本人 */ });
test('editing the problem text later does not overwrite the issue', async () => { /* … */ });
test('a late record keeps its work date and real submit time', async () => {
  const r = await create({ workDate: '2026-11-01' }); // 当前时钟 2026-11-04
  expect(r.workDate).toBe('2026-11-01');
  expect(r.submittedAt.toISOString()).toBe(now.toISOString());
});
test('a record may be written on a rest day', async () => { /* 周五可以写 */ });
test('editing keeps history and rejects a stale version', async () => { /* STALE_VERSION；history 有前后值 */ });
test('only the author can edit unless admin', async () => { /* 组长 INACCESSIBLE；管理员可以，acting_as=admin */ });
test('missing excludes rest days, leave, departed users and requires_daily_record=false', async () => { /* … */ });
```

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter api test records/`
Expected: FAIL。

- [ ] **Step 3: 实现**

`visibleRecordsWhere` 返回 Drizzle 的 `SQL` 条件，规则见设计第 8.1 节。每次保存即提交，没有草稿状态。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter api test records/`
Expected: 全部通过。

- [ ] **Step 5: 提交**

`git add -A && git commit -m "feat: add work records and central visibility rules"`

### Task 12: 写工作记录页面

**Files:**
- Create: `apps/web/src/pages/records/{TodayPage,RecordRow,RecordListPage}.tsx`
- Test: `apps/web/e2e/records.spec.ts`

**Interfaces:**
- Consumes: `record.*`、`useCommand`。
- Produces: 路由 `/records`（默认今天）、`/records/list`。

- [ ] **Step 1: 写失败的 E2E 测试**

```ts
test('today opens with my tasks and yesterday next steps prefilled', async ({ page }) => { /* … */ });
test('a row saves on blur with only 做了什么 filled', async ({ page }) => { /* 刷新后仍在 */ });
test('更多 reveals 进展, 成果 and 所需协助', async ({ page }) => { /* … */ });
test('two tabs editing one record: the later save shows the conflict message', async ({ context }) => {
  // 第二个页面保存后看到“内容已被其他人修改，请刷新后重试”，第一个页面的内容不丢
});
test('double click on 新增 creates one row', async ({ page }) => { /* … */ });
test('works at 390x844 without horizontal scroll', async ({ page }) => { /* … */ });
```

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter web exec playwright test records`
Expected: FAIL。

- [ ] **Step 3: 实现**

这是全系统最常用的页面（设计第 11 节）：“做了什么”必填，工时、问题、下一步选填。不显示任何个人工时对比。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter web exec playwright test records; pnpm check`
Expected: 全部通过。

- [ ] **Step 5: 提交**

`git add -A && git commit -m "feat: add daily work record page"`

### Task 13: 周计划

**Files:**
- Create: `apps/api/src/modules/plans/{schema.ts,service.ts,router.ts}`、`apps/web/src/pages/plans/WeeklyPlanPage.tsx`
- Test: `apps/api/tests/plans/plans.test.ts`、`apps/web/e2e/plans.spec.ts`

**Interfaces:**
- Consumes: `weekStart`、`visibleRecordsWhere` 的同一套规则（抽成 `visibleOwnerWhere(q, actor, ownerColumn, workItemColumn)`，放在 `records/visibility.ts`，两处共用）、`directLeads`。
- Produces: 表 `weekly_plan_items`（设计 6.7）。过程 `plan.create`、`plan.update`、`plan.complete`、`plan.cancel`、`plan.review`、`plan.listWeek`、`plan.listMine`。

- [ ] **Step 1: 写失败的测试**

```ts
test('unfinished items from earlier weeks show in this week', async () => {
  // 上周一条未完成、一条已完成、一条已取消
  const items = await listWeek('2026-11-08');
  expect(items.map(i => i.detail)).toEqual(['上周未完成', '本周新增']);
});
test('the direct lead can comment and confirm; others cannot', async () => { /* … */ });
test('an unconfirmed plan does not block anything', async () => { /* 未确认也能 complete */ });
test('visibility matches work records', async () => { /* 用 Task 11 的矩阵 */ });
```

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter api test plans/`
Expected: FAIL。

- [ ] **Step 3: 实现**

规格 FR-21。确认不是审批。E2E 覆盖 AT-26 第 1 项和手机尺寸。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter api test plans/; pnpm --filter web exec playwright test plans; pnpm check`
Expected: 全部通过。

- [ ] **Step 5: 提交**

`git add -A && git commit -m "feat: add weekly plans"`

### Task 14: 工作记录反馈

**Files:**
- Create: `apps/api/src/modules/feedback/{service.ts,router.ts}`、`apps/web/src/pages/records/DayFeedback.tsx`
- Modify: `apps/api/src/modules/feedback/schema.ts`（`day_threads`、`reactions`；`comments` 加 `day_thread_id`）
- Test: `apps/api/tests/feedback/feedback.test.ts`、`apps/web/e2e/feedback.spec.ts`

**Interfaces:**
- Consumes: `canSeeWholeDay`、`visibleRecordsWhere`。
- Produces: 过程 `feedback.commentDay`、`feedback.commentRecord`、`feedback.deleteComment`、`feedback.toggleReaction`、`feedback.getDay`、`feedback.markSeen`、`feedback.unseenForMe`。

- [ ] **Step 1: 写失败的测试**

```ts
test('the direct lead comments on a day and the owner is notified', async () => { /* … */ });
test('a root owner with partial visibility cannot see or post on the day thread', async () => {
  await expectAppError(callerFor(db, rootOwner).feedback.getDay({ ownerId, date }), 'INACCESSIBLE');
});
test('that root owner can comment on a record linked to their project', async () => { /* … */ });
test('commenting on your own day does not notify you', async () => { /* … */ });
test('reacting twice toggles off', async () => { /* … */ });
test('a deleted comment keeps its place but hides its text', async () => {
  const [c] = (await getDay()).comments;
  expect(c.deleted).toBe(true);
  expect(c.text).toBeNull();
});
test('only the author or admin can delete a comment', async () => { /* … */ });
test('marking seen clears unseen', async () => { /* … */ });
```

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter api test feedback/`
Expected: FAIL。

- [ ] **Step 3: 实现**

规格 FR-22。`day_threads` 在首次留言或回应时创建。不统计留言和表情数量（NFR-09）。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter api test feedback/; pnpm --filter web exec playwright test feedback; pnpm check`
Expected: 全部通过。

- [ ] **Step 5: 提交**

`git add -A && git commit -m "feat: add work record feedback"`

### Task 15: 备忘和提及

**Files:**
- Create: `apps/api/src/modules/memos/{schema.ts,service.ts,router.ts}`、`apps/web/src/pages/memos/MemoPage.tsx`
- Modify: `apps/api/src/modules/feedback/schema.ts`（`comments` 加 `memo_id`）
- Test: `apps/api/tests/memos/memos.test.ts`、`apps/web/e2e/memos.spec.ts`

**Interfaces:**
- Produces: 表 `memos`、`memo_mentions`（含 `source`、`source_id`）。过程 `memo.create`、`memo.update`、`memo.complete`、`memo.setMentionState`、`memo.addComment`、`memo.list`、`memo.mentionsForMe`。

- [ ] **Step 1: 写失败的测试**

```ts
test('mentioning a person notifies once; mentioning all notifies every active user', async () => { /* 已离职的不收 */ });
test('a mentioned person marks done or dismissed and it leaves their list', async () => { /* … */ });
test('a departed user cannot be mentioned', async () => { /* INVALID_OWNER */ });
test('every active member can read a memo', async () => { /* … */ });
// e2e
test('HTML in a memo is shown as text and never runs', async ({ page }) => {
  await createMemo(page, '<img src=x onerror="window.__xss=1">');
  await expect(page.getByText('<img src=x onerror=')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__xss)).toBeUndefined();
});
```

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter api test memos/`
Expected: FAIL。

- [ ] **Step 3: 实现**

规格 FR-23。发布框旁写明“全团队可见，不要放报价、合同和保密资料”。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter api test memos/; pnpm --filter web exec playwright test memos; pnpm check`
Expected: 全部通过。

- [ ] **Step 5: 提交**

`git add -A && git commit -m "feat: add memos and mentions"`

### Task 16: 日程

**Files:**
- Create: `apps/api/src/modules/calendar/{schema.ts,occurrences.ts,service.ts,router.ts}`、`apps/web/src/pages/calendar/CalendarPage.tsx`
- Test: `apps/api/tests/calendar/events.test.ts`、`apps/web/e2e/calendar.spec.ts`

**Interfaces:**
- Produces: 表 `events`、`event_participants`、`event_occurrence_states`（含 `source`、`source_id`）。

```ts
function expandOccurrences(e: { startDate: string; recurrence: 'none' | 'weekly'; recurrenceEnd: string | null }, from: string, to: string): string[];
```

- Produces: 过程 `event.create`、`event.update`、`event.cancel`、`event.listRange`、`event.today`、`event.setOccurrenceState`。

- [ ] **Step 1: 写失败的测试**

```ts
test('weekly events repeat until the end date, inclusive', () => {
  expect(expandOccurrences({ startDate: '2026-11-01', recurrence: 'weekly', recurrenceEnd: '2026-11-15' }, '2026-11-01', '2026-12-31'))
    .toEqual(['2026-11-01', '2026-11-08', '2026-11-15']);
});
test('a one-off event occurs once', () => { /* … */ });
test('participants are notified when added, not when unchanged', async () => { /* … */ });
test('marking one occurrence done leaves other dates untouched', async () => { /* … */ });
test('today lists my events for the Shanghai date', async () => { /* … */ });
test('a departed user cannot be added as a participant', async () => { /* INVALID_OWNER */ });
```

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter api test calendar/`
Expected: FAIL。

- [ ] **Step 3: 实现**

规格 FR-24。重复日程读取时展开，不预生成。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter api test calendar/; pnpm --filter web exec playwright test calendar; pnpm check`
Expected: 全部通过。

- [ ] **Step 5: 提交**

`git add -A && git commit -m "feat: add calendar events"`

### Task 17: 通知中心和定时任务

**Files:**
- Create: `apps/api/src/modules/notifications/{service.ts,router.ts}`、`apps/api/src/modules/jobs/{runner.ts,definitions.ts,reminders.ts,router.ts}`、`apps/api/src/worker.ts`、`apps/web/src/components/NotificationBell.tsx`、`apps/web/src/pages/NotificationsPage.tsx`、`apps/web/src/pages/admin/JobRunsPage.tsx`
- Test: `apps/api/tests/jobs/jobs.test.ts`、`apps/api/tests/notifications/notifications.test.ts`

**Interfaces:**
- Consumes: `getSetting`、`isWorkday`、`todayInShanghai`、`directLeads`、`resumeDueDeferrals`。
- Produces:

```ts
type JobDef = { name: string; dueRunKey(q: Queryable, now: Date): Promise<string | null>; run(db: Db, now: Date): Promise<void> };
function runDueJobs(db: Db, now: Date): Promise<void>;
type ReminderSource = (q: Queryable, now: Date) => Promise<{ kind: string; objectId: string; recipientId: string; title: string; objectType: string }[]>;
function registerReminderSource(s: ReminderSource): void; // M2、M3 在这里加入待批准、待验收等
```

- Produces: 过程 `notification.list`、`notification.unreadCount`、`notification.markRead`、`job.list`、`job.rerun`。任务 `summary_ready`、`reminders`、`defer_expiry`、`cleanup`。

- [ ] **Step 1: 写失败的测试**

```ts
test('a job runs once per run key even if called twice', async () => { /* 同一时间调用两次，job_runs 一行 */ });
test('summary_ready fires on the next workday at 08:30, not on rest days', async () => {
  await runDueJobs(db, shanghai('2026-11-06 08:30')); // 周五
  expect(await jobRuns('summary_ready')).toHaveLength(0);
  await runDueJobs(db, shanghai('2026-11-08 08:30')); // 周日
  expect(await jobRuns('summary_ready')).toHaveLength(1);
});
test('summary_ready notifies root owners, group leads and team managers', async () => { /* … */ });
test('reminders go only to handlers of open items past the interval', async () => { /* … */ });
test('reminders repeat at the interval and stop when the item closes', async () => { /* … */ });
test('reminders are not sent outside work hours', async () => { /* 周五和 20:00 都不发 */ });
test('reminders skip deferred items', async () => { /* … */ });
test('defer_expiry runs once per workday at work start, and not on rest days', async () => {
  // 复查日期为周五 2026-11-06 的事项，周五不恢复，周日 2026-11-08 09:00 恢复
});
test('a failing job is recorded and does not stop the others', async () => { /* status failed，error 有值；其他任务照常 */ });
test('admin can rerun a failed job; others cannot', async () => { /* … */ });
test('cleanup removes expired sessions and receipts older than 30 days', async () => { /* … */ });
test('a user sees only their own notifications', async () => { /* … */ });
```

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter api test jobs/ notifications/`
Expected: FAIL。

- [ ] **Step 3: 实现**

`worker.ts` 每 60 秒调用一次 `runDueJobs`。`(job, run_key)` 唯一索引防止重复。M1 的提醒来源只有未关闭的风险、问题和阻塞，暂缓中的除外。`defer_expiry` 在工作日的 `work_hours_start` 之后到期，`run_key` 为当天日期，调用 `resumeDueDeferrals`（设计第 7.9 节）。前端铃铛每 60 秒查询未读数，不用 WebSocket。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter api test jobs/ notifications/; pnpm check`
Expected: 全部通过。

- [ ] **Step 5: 提交**

`git add -A && git commit -m "feat: add notification center and background jobs"`

### Task 18: 结构化每日汇总

**Files:**
- Create: `apps/api/src/modules/summary/{service.ts,router.ts}`、`apps/web/src/pages/summary/SummaryPage.tsx`
- Test: `apps/api/tests/summary/summary.test.ts`、`apps/web/e2e/summary.spec.ts`

**Interfaces:**
- Consumes: `visibleRecordsWhere`、`missingRecords`、`summaryTimeFor`、`canManageScope`、审计表。
- Produces: 过程 `summary.forScope({scopeId,date})`、`summary.forGroup({groupId,date})`、`summary.forTeam({date})`，都返回：

```ts
type DailySummary = {
  date: string;
  incomplete: boolean;                       // 有人缺记录时为 true
  records: { ownerId: string; ownerName: string; items: SummaryRecord[] }[];
  missing: { userId: string; name: string }[];
  statusChanges: StatusChange[];
  dueAndOverdue: { dueSoon: ItemRef[]; overdue: ItemRef[] };
  risks: { opened: RiskRef[]; closed: RiskRef[] };
  helpNeeds: { fromRecords: SummaryRecord[]; resourceNeeds: ResourceRef[] };
  pending: { risks: (RiskRef & { deferredUntil: string | null })[] };  // 含暂缓中的；M2、M3 增加待验收、待批准
};
type SummaryRecord = RecordFields & { late: boolean };  // submitted_at 晚于 summaryTimeFor(date)
```

- [ ] **Step 1: 写失败的测试**

```ts
test('AT-01: a record across projects appears only in the matching project summary', async () => { /* … */ });
test('group summary is for the lead; team summary is for team managers', async () => { /* 其他人 INACCESSIBLE */ });
test('a root owner cannot see records of other projects through any summary', async () => { /* … */ });
test('a record added after the summary time is included and marked late', async () => {
  // 周四的记录，周日 09:00 才写
  expect((await forTeam('2026-11-05')).records[0]!.items[0]!.late).toBe(true);
});
test('a Thursday record written Friday evening before the summary time is not late', async () => { /* … */ });
test('missing people are listed and the summary is marked incomplete', async () => { /* incomplete=true */ });
test('nobody is listed as missing for a rest day', async () => { /* 周五 missing 为空 */ });
test('deferred risks stay in pending with their review date', async () => { /* deferredUntil 有值 */ });
test('summary output has no per-person totals or rankings', async () => {
  expect(JSON.stringify(await forTeam(date))).not.toMatch(/totalHours|rank|count/);
});
test('status changes come from audit events on that date', async () => { /* … */ });
test('one output is not counted twice for a referenced item', async () => { /* … */ });
```

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter api test summary/`
Expected: FAIL。

- [ ] **Step 3: 实现**

读取时实时计算，不存储（设计第 8.2 节）。`dueSoon` 取未来 3 个工作日内到期。页面按三种视角切换，点开能看到依据的记录，缺记录时显示“信息不完整”。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter api test summary/; pnpm --filter web exec playwright test summary; pnpm check`
Expected: 全部通过。

- [ ] **Step 5: 提交**

`git add -A && git commit -m "feat: add structured daily summary"`

### Task 19: 工作中心和总览

**Files:**
- Create: `apps/api/src/modules/center/{service.ts,router.ts}`、`apps/web/src/pages/center/{MyCenterPage,GroupLeadView,ScopeOwnerView,TeamManagerView,MemberProfilePage}.tsx`
- Test: `apps/api/tests/center/center.test.ts`、`apps/web/e2e/center.spec.ts`

**Interfaces:**
- Consumes: `workItem.mine`、`hasOpenBlocker`、`missingRecords`、`plan`、`event.today`、`memo.mentionsForMe`、`feedback.unseenForMe`、`previousWorkday`。
- Produces: 过程 `center.my()`、`center.groupLead({groupId})`、`center.scopeOwner()`、`center.teamManager()`、`org.memberProfile({userId})`。`center.my` 的 `todos` 是统一格式的数组，M2、M3 往里加类型：

```ts
type Todo = { kind: 'risk' | 'needs_recheck'; objectType: string; objectId: string; title: string; dueDate: string | null };
```

- [ ] **Step 1: 写失败的测试**

```ts
test('my center shows tasks, today plan, blockers, todos, week plan, events, mentions and new feedback', async () => { /* 每一块都有内容 */ });
test('today plan comes from the previous workday, skipping rest days', async () => {
  // 今天周日，取周四的 next_text
  expect((await my('2026-11-08')).todayPlan[0]!.text).toBe('周四写的下一步');
});
test('record reminder appears only when today is a workday and nothing is written', async () => { /* … */ });
test('deferred items are left out of todos until they resume, but deferred blockers still show as blockers', async () => { /* … */ });
test('a group lead sees task cards of their group even without project membership', async () => { /* 只含标题、负责人、状态 */ });
test('another group lead sees nothing of this group', async () => { /* INACCESSIBLE */ });
test('member profile is limited to self, direct lead, team manager and admin', async () => { /* … */ });
test('member profile shows work info and availability but no capability conclusion', async () => { /* … */ });
```

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter api test center/`
Expected: FAIL。

- [ ] **Step 3: 实现**

待办放最上面，手机也要好用。根负责人和团队管理者视图按规格 FR-20 的 P0 内容，M1 还没有的（延期变更、验收）直接不显示。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter api test center/; pnpm --filter web exec playwright test center; pnpm check`
Expected: 全部通过。

- [ ] **Step 5: 提交**

`git add -A && git commit -m "feat: add work center and role overviews"`

### Task 20: 负责人更换和离职

**Files:**
- Modify: `apps/api/src/modules/scopes/{service.ts,router.ts}`、`apps/api/src/modules/workitems/{service.ts,router.ts}`、`apps/api/src/modules/org/{service.ts,router.ts}`、`apps/web/src/pages/admin/*`、`apps/web/src/pages/scopes/ScopeDetailPage.tsx`
- Test: `apps/api/tests/org/departure.test.ts`

**Interfaces:**
- Consumes: `assertActiveUser`、`directLeads`、`runCommand`。
- Produces: 过程 `scope.changeRootOwner({id,newOwnerId,reason})`、`workItem.changeAcceptanceOwner({id,newOwnerId,reason})`、`org.markDeparted({userId,transfers:{workItemsTo,risksTo},reason})`。M3 给代理加“随更换失效”。

- [ ] **Step 1: 写失败的测试**

```ts
test('root owner can be changed by current root owner, team manager or admin only', async () => { /* 其他人 INACCESSIBLE；缺原因 VALIDATION */ });
test('acceptance owner can be changed by root owner or admin only', async () => { /* … */ });
test('the new owner is notified and the change is audited with old and new', async () => { /* … */ });
test('a departed user cannot be the new owner', async () => { /* INVALID_OWNER */ });
test('departure revokes sessions immediately', async () => {
  await markDeparted(user);
  const res = await server.inject(authedRequest(userCookie, 'auth.me'));
  expect(res.statusCode).toBe(401);
});
test('direct lead, team manager and admin can mark departure; others cannot', async () => { /* … */ });
test('unfinished items and open risks move to the chosen people; finished ones do not', async () => { /* 暂缓中的事项也移交，暂缓保留 */ });
test('AT-20: a lead without the right cannot appoint the new acceptance owner; the root owner is notified', async () => { /* … */ });
test('a departing root owner notifies team managers and admins', async () => { /* … */ });
test('records keep their author after departure', async () => { /* record.list 仍显示原作者姓名 */ });
```

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter api test org/departure`
Expected: FAIL。

- [ ] **Step 3: 实现**

规则见规格 2.5 和 FR-01 第 9 条。待办是查询出来的，负责人变更后自然转移，不用迁移数据。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter api test; pnpm check`
Expected: 全部通过。

- [ ] **Step 5: 提交**

`git add -A && git commit -m "feat: add owner changes and member departure"`

### Task 21: OA 数据导入

**Files:**
- Create: `apps/api/src/modules/importer/{oa-schema.ts,mapping.ts,run.ts}`、`apps/api/src/modules/files/{schema.ts,service.ts,routes.ts}`、`apps/api/src/cli/import-oa.ts`、`apps/api/tests/fixtures/oa-sample.json`、`apps/api/tests/fixtures/oa-mapping.yaml`、`apps/web/src/pages/admin/ImportBatchesPage.tsx`
- Test: `apps/api/tests/importer/importer.test.ts`

**Interfaces:**
- Consumes: 所有 M1 表；`weekStart`。
- Produces: 表 `import_batches`、`attachments`（设计 6.6、6.9）。

```ts
function weekIdToWeekStart(weekId: string): string; // ISO 周一之前的周日；拿到真实导出后核对（设计第 10 节）
type ImportReport = { dryRun: boolean; counts: Record<string, number>; perOwner: Record<string, Record<string, number>>; anomalies: { kind: string; ref: string; note: string }[] };
function runImport(db: Db, o: { file: string; mapping: OaMapping; dryRun: boolean; actor: Actor }): Promise<ImportReport>;
```

- Produces: 命令 `pnpm --filter api import:oa --file <path> --mapping <path> [--dry-run]`，以报告作为输出。`attachments` 只能由管理员下载，存放于 `data/attachments`，路径由服务端生成。

- [ ] **Step 1: 写合成样本和失败的测试**

`oa-sample.json` 手工构造，结构按 `state`，不含真实数据，覆盖：已删除用户；三层任务树；缺 `ownerId` 的任务；同人同日同任务两条日报；`Z` 和 `+08:00` 两种时间戳；已解决和未解决的 `notes`；有无 `notes` 的 `comments`；`taskId` 不存在的周计划；`dismissedMentionByIds` 和 `mentionDoneByIds`；每周重复的日程；带 `reactions` 的 `dayThreads`；`aiReminders`；一个未知字段。

```ts
test('every daily report is imported, including same-task duplicates', async () => {
  const r = await runImport(db, { file, mapping, dryRun: false, actor: admin });
  expect(r.counts.dailyReports).toBe(sample.dailyReports.length);
  expect(await count(db, workRecords)).toBe(sample.dailyReports.length);
});
test('author, work date and real submit time are kept and marked as OA', async () => {
  const row = await recordBySourceId('rep-z');
  expect(row).toMatchObject({ source: 'oa', workDate: '2026-05-09' });
  expect(row.submittedAt.toISOString()).toBe('2026-05-09T00:59:02.630Z');
});
test('+08:00 timestamps convert correctly', async () => { /* … */ });
test('notes become issues: resolved ones are closed with solution, others stay open for the handler', async () => { /* … */ });
test('comments go to the issue when notes exist, otherwise to the record', async () => { /* … */ });
test('the task tree keeps its hierarchy and missing owners inherit from the nearest ancestor', async () => { /* … */ });
test('a plan with an unknown taskId imports unlinked and is reported', async () => {
  expect(r.anomalies).toContainEqual(expect.objectContaining({ kind: 'plan_task_missing', ref: 'plan-orphan' }));
});
test('deleted OA users become departed accounts that cannot log in', async () => { /* status=departed，password_hash 为空 */ });
test('no OA password is ever imported and active accounts need a one-time password', async () => { /* … */ });
test('memo mention states and event occurrence states are mapped', async () => { /* … */ });
test('day threads keep comments, reactions and owner_seen_at', async () => { /* … */ });
test('aiReminders are not imported and the raw file is archived as an admin-only attachment', async () => { /* 普通成员下载返回 403 */ });
test('imported records follow the same visibility rules', async () => { /* 用 Task 11 的矩阵抽查 */ });
test('re-running the same file creates no duplicates', async () => { /* 所有表行数不变 */ });
test('re-import does not overwrite rows edited in TeamHub and reports them', async () => { /* … */ });
test('dry run writes nothing and reports per-owner counts', async () => { /* 所有表行数不变；perOwner 正确 */ });
test('unknown fields are reported, not dropped silently', async () => { /* anomalies 含 unknown_field */ });
test('weekIdToWeekStart maps 2026-W44 to the Sunday before its Monday', () => {
  expect(weekIdToWeekStart('2026-W44')).toBe('2026-10-25');
});
```

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter api test importer/`
Expected: FAIL。

- [ ] **Step 3: 实现**

字段映射见设计第 10 节。导入在一个事务内完成，不逐条写审计，只写 `import_batches` 和一条批次审计。默认把第 1 层任务放进内部项目“OA 迁入”，可以由映射文件改到其他项目或版本；根负责人取 `mapping.defaultRootOwner`。OA 的 `id` 进入 `source_id`，靠部分唯一索引保证幂等；`comments` 在这里补 `source`、`source_id`，表情回应靠 `(day_thread_id, emoji, user_id)` 唯一约束保证幂等。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter api test importer/; pnpm check`
Expected: 全部通过。

- [ ] **Step 5: 提交**

确认只提交合成样本：

```bash
git status --short
git add -A && git commit -m "feat: add OA data importer"
```

### Task 22: 部署配置、备份和 M1 验收

**Files:**
- Create: `deploy/{Dockerfile.api,Dockerfile.web,compose.yml,Caddyfile,backup.sh,restore.sh}`、`docs/deploy.md`、`apps/api/src/core/health.ts`
- Test: `apps/web/e2e/m1-acceptance.spec.ts`、`deploy/verify-local.sh`

**Interfaces:**
- Consumes: 全部前序任务。
- Produces: `deploy/compose.yml`（web、api、worker、db，一个迁移命令，用 `teamhub_owner`）；`docs/deploy.md`（上线步骤、备份恢复、OA 切换步骤和切换前要告诉成员的行为变化）。

- [ ] **Step 1: 写失败的验收测试 `m1-acceptance.spec.ts`**

```ts
test('AT-01: records, summary, missing notice, per-project view', async ({ browser }) => { /* 多账号跑通 */ });
test('AT-12: a member cannot reach another project through pages, summary or notifications', async ({ browser }) => { /* … */ });
test('AT-15: manual risk flow with notification', async ({ browser }) => { /* … */ });
test('AT-25: imported OA data is browsable with correct visibility', async ({ browser }) => { /* 用合成样本 */ });
test('AT-26: plans, feedback, memos, events', async ({ browser }) => { /* 第 1–4 项 */ });
```

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter web exec playwright test m1-acceptance`
Expected: 失败处就是 M1 还缺的集成点。

- [ ] **Step 3: 修好集成问题，写部署文件**

`Caddyfile` 用 `{$TEAMHUB_DOMAIN}` 自动 HTTPS，反向代理 `/api`，其余托管前端静态文件。`compose.yml` 只有 web 暴露 80、443，数据库不暴露端口。`COOKIE_SECURE=true`。`backup.sh`：`pg_dump` 加附件打包，加密，保留 30 天。`restore.sh`：还原到指定时间点的备份。API 和 worker 用同一镜像，不同启动命令。

- [ ] **Step 4: 写并运行本地部署验证 `deploy/verify-local.sh`**

用 `TEAMHUB_DOMAIN=localhost` 启动全部容器，执行迁移，创建管理员，写入一条记录，运行备份，删除数据卷后恢复，确认记录还在。

Run: `bash deploy/verify-local.sh`
Expected: 输出 `restore verified`。

- [ ] **Step 5: 全量验证**

Run: `pnpm check; pnpm test; pnpm --filter web exec playwright test`
Expected: 全部通过。

- [ ] **Step 6: 提交**

`git add -A && git commit -m "feat: add deployment, backup and M1 acceptance"`

---

## 计划之外、需要在上线前完成的事

这些不是开发任务，涉及生产环境或外部方，都要先经用户确认：

- 域名备案完成；核对云服务器配置和上面已有的服务；部署。
- 维护方提供 OA 导出文件后：运行 `--dry-run`，核对每人条数；核对 `weekId` 算法（若与 `weekIdToWeekStart` 不符，只改这个函数和它的测试）。
- 切换前告诉成员：普通成员不再能看到同事的日报，账号要用一次性密码重新设置。
