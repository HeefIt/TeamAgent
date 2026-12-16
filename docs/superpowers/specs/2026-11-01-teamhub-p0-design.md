# TeamHub P0 技术设计

- **状态：** 待审阅
- **日期：** 2026-11-01；2026-11-05、2026-11-15 修订
- **需求依据：** `docs/requirements/TeamHub_产品需求规格说明书_V0.9.md`（下称“规格”）。业务规则以规格为准，本文只说明怎么实现；两者冲突时先改规格。
- **范围：** 规格第九章的 P0，含 MA：AI 一期；内部交付顺序见第 15 节，AI 层见第 15.1 节。后续 AI 不在本次实现范围内。

## 1. 为什么做，做成什么样算成功

试点范围是 OA 的全部成员（规格 D-75）：2026-11-15 的全量导出中有 24 个未删除的账号，近半年 17 人写过日报，跨算法、服务端、嵌入式、硬件和结构。现在任务、日报、周计划和问题都在 OA 里，依赖靠人工跟踪，基线、验收和里程碑关闭没有系统记录。TeamHub 要取代 OA，并让“计划是什么、谁批准的、成果过没过、里程碑为什么能关”都查得到。

成功的标准：

1. OA 可以整体下线：现有用法都有去处，历史数据一条不少（AT-25、AT-26）。
2. 首期四件 AI 和周汇总达到第 10 节切换门槛；关闭 AI 后人工流程照常可用，按交付阶段最终走通 AT-19。
3. 成员愿意用：写日报不比 OA 麻烦，权限之外的内容看不到。

## 2. 目标、非目标和反目标

**目标：** 实现规格第九章列出的全部 P0：成员与权限；项目、版本及其关联；工作项树和依赖（完成型在 MA，验收型和条件型在 M2）；工作记录、周计划、反馈、备忘、日程；OA 历史数据导入；结构化每日汇总；交付物、成果修订和验收；里程碑关闭；基线与多基线变更；人工风险、问题、阻塞；站内通知；审计；工作中心和总览。首期加入 AI 日汇总和周汇总、能力库和资产库及首次盘点、四象限和下一步推荐、会前承接评估、建议处理与反馈，连同安全边界和质量评测一起交付。

**非目标：**

- 后续 AI：帮成员写日报（含规格 FR-05 的填写辅助，D-73）、AI 风险和偏差识别、告警自动升级、里程碑智能规划、完成审查和复盘、项目经验库、外部推送。
- AI 读取压缩资料、调用工具查原文。暂不做，再评估的条件见第 15.1 节末尾。
- 设备物料资源冲突（FR-18 第 4 条）；承接评估多情景对比（P2）。OA 已有的 AI 提醒只留档，不导入正式记录。
- 读取 NAS 文件。开通前 NAS 修订都标为“未核验”，开通后再实现（第 7.5 节）。
- 微信或钉钉推送、甘特图、自动排程。依赖网络图与验收型、条件型依赖仍在 M2，不在 MA。
- 手机 App 或小程序；多租户；国际化。
- 通用审批引擎、可配置的策略或工作流。批准人规则是固定的，直接写在代码里。

**反目标（做到了也算失败）：**

- **重复 OA 的问题：** 一个接口读写全部数据、前端写死账号和 API Key、默认密码、整体覆盖、没有审计。
- **变成监控工具：** 不出现按工时、字数、条数、表情数对个人的排名或对比（NFR-09）。
- **变成审批负担：** 任务级调整不需要批准（规格第十一章第 8 条）。
- **AI 越界：** 领导定模型前外发真实数据；关键误判不为零就切换；AI 自行改正式记录或把候选当成已确认；为 AI 增加成员必填项，均不可接受。
- **照搬 DeliveryGate 的重量：** 不要项目级锁、审计哈希链、大量数据库触发器、证据封存流程。只借设计思路（第 16 节）。

## 3. 已经定下的事

这些是用户的决定，实现时不要改：

| 事项 | 决定 |
|---|---|
| 技术栈 | 用户不限定：优先选 Claude 最擅长、最便于 Claude 开发的，其次看性能和项目适配。具体选型是我的判断（第 4 节） |
| 部署 | 成员要能在公司外写日报，公司没有 VPN。部署到公司现有的国内云服务器，使用公司的 .com 域名（备案办理中）。Docker 部署，每天备份 |
| 登录 | TeamHub 自带账号密码，不接 OA |
| 终端 | 桌面浏览器优先，页面适配手机浏览器 |
| 仓库 | `D:\WorkSpace\TeamHub` |
| 管理员 | 超级管理员：已有功能全部可用，批准记录写管理员；不专门开发新操作。试点由项目开发者担任 |
| OA | 整体下线；周计划、反馈、备忘、日程进 P0；维护方提供 JSON 导出 |
| 工作日 | 周日上班，周五休息 |
| NAS | TeamHub 暂时不能访问，开通时间待定 |

## 4. 总体结构

一个模块化单体，四个容器：

```text
浏览器 ──> web（Caddy：托管前端静态文件，反向代理 /api，TLS）
                │
                ├─> api（Node）─────┐
                │                   ├─> db（PostgreSQL）
                worker（定时任务）──┘
附件存放在 Docker 卷 data/attachments
```

- **api 和 worker 用同一个镜像**，不引入 Redis、Celery 或消息队列。worker 是一个循环，按配置时间运行任务，每次运行写入 `job_runs`，失败能被发现、能重跑（NFR-06、NFR-07）。
- **规模：** 单机 PostgreSQL 足够支撑试点和数百人。不做分库、缓存和读写分离。

代码结构（pnpm 工作区）：

```text
apps/
  api/
    src/
      core/      配置、数据库、登录会话、权限、命令管道、审计、通知、工作日历
      modules/   org scopes workitems dependencies conditions baselines
                 deliverables milestones delivery records plans feedback
                 risks memos calendar summary center importer
      router.ts  tRPC 路由汇总，前端的接口类型直接来自这里
      main.ts    API 入口
      worker.ts  定时任务入口
    migrations/  Drizzle 迁移，以及手写 SQL（只追加触发器、数据库账号权限）
    tests/
  web/
    src/         pages features components
packages/
  shared/        前后端共用的枚举和 Zod 校验
deploy/          compose.yml Caddyfile backup.sh restore.sh
docs/
```

模块之间通过服务函数调用，不互相直接写对方的表。

**技术选型：** 用户不限定技术栈，要求优先选 Claude 最擅长、最便于 Claude 开发的，其次看性能和项目适配。这是我的判断：

| 层 | 选择 | 理由 |
|---|---|---|
| 语言 | TypeScript（严格模式），前后端同一种语言 | 前后端共用类型，改一处，编译器立刻指出所有受影响的地方，开发时错误最早暴露 |
| 运行环境 | Node.js 24 LTS | 本机已有；业务主要是数据库读写，这类负载性能够用 |
| 后端 | Fastify 5 + tRPC 11 | 接口定义一次，前端直接获得类型，不用生成代码；过程式接口正好对应第 5.1 节的命令 |
| 数据库 | PostgreSQL | 递归查询、行锁、advisory lock、JSONB、触发器和账号权限都要用，这是项目需要，不随语言变化 |
| 数据访问 | Drizzle ORM（npm 的稳定版）+ node-postgres | 表结构就是 TypeScript 代码，写法贴近 SQL。只用核心查询构建器，不用关系查询 API，避开 1.0 候选版的变动；不用候选版 |
| 校验 | Zod | 接口入参、基线内容、OA 导出文件都用它 |
| 前端 | React + Vite + TanStack Query + React Router | 登录后才用的内部系统，不需要服务端渲染，单页应用最简单 |
| 界面 | Tailwind CSS + shadcn/ui + TanStack Table | 组件源码在仓库里，可以直接读和改；响应式写法方便适配手机 |
| 测试 | Vitest、Playwright | 见第 14 节 |

没有选 Next.js：这个系统不需要服务端渲染和 SEO，它的服务端组件和缓存规则只会增加出错机会。没有选 Go 或 Rust：它们更快，但这个项目的耗时主要在数据库，从二十几人到数百人都用不上这点差距，代码量和前后端分裂的代价却是实在的。

依赖版本在搭建时核对并锁定。

## 5. 核心机制

### 5.1 统一写入管道

所有写操作都经过 `runCommand`，在一个数据库事务里依次完成：

1. **身份：** 从会话读取当前用户，确认未离职。离职标记后会话立即失效（规格 FR-01 第 9 条）。
2. **权限：** 调用第 5.2 节的 `authorize`。
3. **幂等：** 查 `command_receipts`。同一键且请求相同，直接返回原结果；请求不同，返回 409。
4. **业务：** 校验前置条件，写业务表，比较 `version` 防止覆盖。
5. **审计：** 写 `audit_events`。
6. **通知：** 写 `notifications`。

任何一步失败，全部回滚。事务内不调用外部网络，不写文件。

前端为每次用户动作生成一个幂等键（`Idempotency-Key`），重复点击和网络重试不会产生第二个结果。回执保留 30 天。

### 5.2 权限和业务规则分开

这是落实规格 3.2 第 8–10 条的关键：

- **权限（谁能做）** 只写在 `core/authz.ts` 的 `authorize(actor, action, target)`。第一行就是管理员放行，并把 `acting_as` 记为 `admin`。
- **业务规则（现在能不能做）** 写在各模块的服务函数里，对所有人都生效，包括管理员。例如缺对外确认记录时不生效、未判定的事项不能关闭里程碑、循环依赖不能建立。

这样管理员“能批准任何事项，但前置条件仍要满足”不需要到处写例外。每条审计和决定记录都存实际操作人 `actor_id`，以及他以什么身份操作的 `acting_as`（如 `root_owner`、`delegate`、`admin`）。

权限默认表（管理员不列，全部允许）：

| 动作 | 允许的人 |
|---|---|
| 新建项目或版本 | 团队管理者 |
| 查看项目或版本的一般内容 | 成员表中的人、根负责人、其中工作项的负责人和协作者、其中里程碑的验收负责人、有效代理、团队管理者；商务/市场可以查看所有外部项目 |
| 查看风险、问题、阻塞 | 能查看所属项目或版本一般内容的人，以及处理负责人。从工作记录登记的，能看到那条记录的人（第 8.1 节）也可以看。没有关联项目或版本的：从工作记录登记的，只给能看到那条记录的人和处理负责人；直接登记的，只给登记人、其直属负责人、团队管理者、管理员和处理负责人，不因登记人的其他记录而开放给某个项目的根负责人。看到的只有问题自身的字段（第 7.8 节），工作记录本身的可见范围不扩大（规格 NFR-04、D-74） |
| 查看商务资料 | 根负责人、有效代理、商务/市场、团队管理者 |
| 改项目或版本的非基线内容 | 根负责人 |
| 新建或调整工作项 | 根负责人；该节点或其祖先节点的负责人 |
| 更新工作项状态 | 该节点负责人；祖先节点负责人；根负责人 |
| 提交变更申请 | 项目或版本的成员、根负责人 |
| 批准变更 | 被调整基线的根负责人或有效代理 |
| 下游确认 | 受影响方的根负责人或有效代理 |
| 登记对外确认记录 | 商务/市场 |
| 验收交付物 | 第 7.4 节确定的验收负责人 |
| 确认里程碑关闭 | 验收负责人、根负责人 |
| 发布版本 | 版本负责人 |
| 确认项目部分交付或交付完成 | 项目负责人 |
| 更换负责人 | 规格 2.5 |
| 查看工作记录、周计划 | 第 8.1 节 |
| 维护自己的专业领域和不可用时间 | 本人 |
| 办理成员离职 | 该成员的直属负责人、团队管理者 |
| 账号、角色、小组、工作日历 | 管理员 |

用户角色放在 `user_roles`：`admin`、`team_manager`、`business`。其余身份都从数据推导，不单独授予：直属负责人来自小组，根负责人来自项目或版本，验收负责人来自里程碑，代理来自代理表。

**商务资料**（规格 NFR-04）在 P0 指：`customer_text`、基线内容里的 `external_commitments`、`external_confirmations` 及其附件。没有权限的人查看项目、基线和变更申请时，这些内容由接口去掉，不靠前端隐藏。下游确认人看不到对方的商务资料。

**无权限和不存在返回同一个错误**（403 `INACCESSIBLE`），避免探测出保密项目（AT-12）。

### 5.3 并发控制

- **普通对象：** 每行有 `version` 字段，写入时带上预期版本，不一致返回 409。日报、任务状态这类高频写入互不影响。**绝不做项目级锁或项目级版本号。**
- **工作项树：** 改父子关系时锁定所属项目或版本这一行，并用递归查询防止成环。
- **依赖图：** 建立依赖时取一个全局 advisory lock，再查是否成环。
- **基线生效：** 按 ID 排序锁定所有涉及的项目或版本，避免死锁，再重查基线版本（第 7.2 节）。

### 5.4 只追加的历史

下列表只能插入，不能改、不能删：`audit_events`、`baseline_versions`、`change_request_revisions`、`change_decisions`、`external_confirmations`、`acceptance_condition_versions`、`revisions`、`acceptance_records`、`milestone_close_decisions`、`release_publications`、`project_deliveries`。

由两层保证：一个通用触发器函数拒绝 UPDATE 和 DELETE；应用数据库账号 `teamhub_app` 对这些表只有 SELECT、INSERT 权限，迁移用另一个账号 `teamhub_owner`。其他业务规则不写进触发器。不做哈希链。

### 5.5 审计

一张表 `audit_events`：`actor_id`、`actor_type`（`user`、`system`、`agent`）、`acting_as`、`action`、`object_type`、`object_id`、`before`、`after`、`reason`、`created_at`。不按对象类型建专门的列。各对象的历史页（规格 FR-04 第 12 条）按 `object_type + object_id` 查询，每次字段变更都带前后值。

### 5.6 时间

时间戳用 `timestamptz`，业务日期用 `date`，都按 Asia/Shanghai 理解。工作日历在 `core`：`work_calendar`（周几上班，默认周日至周四）和 `calendar_exceptions`（节假日和调休）。“下一工作日”“记录缺失”“催办”都用它判断，不要写死周一到周五。一周从周日开始。

## 6. 数据模型

这里列出主要表和关键字段，具体字段留给实现时细化。所有主键用 UUID；可变表都有 `version`、`created_at`、`updated_at`。

### 6.1 组织

| 表 | 字段 |
|---|---|
| `users` | `login_name` 唯一（默认用姓名，延续 OA 习惯）、`display_name`、`password_hash`、`must_change_password`、`status`（active/departed）、`departed_at`、`group_id`、`color` |
| `user_roles` | `user_id`、`role` |
| `sessions` | `token_hash`、`user_id`、`expires_at`、`revoked_at` |
| `groups` | `name`、`leader_id`（可空，空时由团队管理者担任直属负责人） |
| `domains`、`user_domains` | 专业领域，可扩展；`is_primary` |
| `user_unavailability` | `user_id`、起止日期、`kind`（休假/不可用）、`note` |

每个成员只属于一个小组；一位组长可以带多个小组。

### 6.2 项目和版本

项目和版本有大量共同之处（根负责人、基线、工作项），用一张 `scopes` 表统一，工作项和基线只需一个外键：

| 表 | 字段 |
|---|---|
| `scopes` | `kind`（project/release）、`name`、`goal`、`scope_text`、`root_owner_id`、`status`、`priority`、`planned_start`、`planned_end`、`is_external`、`customer_text`、`acceptance_requirements`、`current_baseline_version_id`、`product_id`（版本用）、`external_ai_allowed`（默认 true，见第 15.1 节） |
| `products` | `name`、`description` |
| `scope_members` | `scope_id`、`user_id` |
| `project_release_links` | `project_id`、`release_id` |
| `project_item_refs` | `project_id`、`work_item_id`：只引用不复制，工作项必须属于已关联的版本 |

项目状态：`draft`、`active`、`delivered`、`closed`、`cancelled`。版本状态：`draft`、`active`、`published`、`closed`、`cancelled`。

### 6.3 工作项和依赖

| 表 | 字段 |
|---|---|
| `work_items` | `scope_id`、`parent_id`、`type`（work_package/task/milestone/deliverable）、`title`、`description`、`owner_id`（非空）、`domain_id`、`status`（todo/in_progress/done/cancelled）、`priority`、`planned_start`、`planned_due`、`estimate_hours`（可空，FR-18）、`acceptance_owner_id`（里程碑必填，其他类型为空）、`is_external_commitment`（该里程碑或交付物是否对外承诺）、`closure_state`（里程碑用：open/pending/closed）、`needs_recheck`、`cancel_reason`、`replaced_by_id`、`done_at` |
| `work_item_collaborators` | `work_item_id`、`user_id` |
| `resource_needs` | `work_item_id`、`kind`、`description`（可为空的需求） |
| `dependencies` | `upstream_id`、`downstream_id`、`kind`（completion/acceptance/condition）、`condition_text`、`confirmer_id`、`state`（unmet/met/cancelled）、`met_revision_id`、`met_basis`、`review_pending`、`cancel_reason` |

- **提供顺序：** MA 先只启用 `completion`；`acceptance`、`condition` 及依赖网络图在 M2 启用，不改动下面的最终判定规则。
- **进度和“受阻”都不存储：** 父节点进度按子树实时计算（叶子完成比例，已取消的不计）；受阻由是否存在未关闭的阻塞事项判断；依赖的“阻塞”标记在读取时计算（未满足，且上游受阻或逾期）。
- **依赖状态按规格 2.4 由事件驱动，在同一事务内更新：** 工作项完成时，把完成型依赖置为已满足；验收通过且是最新修订时，把验收型依赖置为已满足并记录修订。已满足的依赖，遇到新修订、上游重新打开或内容核对失败，不改状态，只置 `review_pending` 并通知下游负责人。复核结论写入审计。
- **跨项目看依赖：** 下游负责人可以看到上游工作项的标题、负责人和状态，看不到其他内容，反之亦然。
- **已完成节点被改范围**时置 `needs_recheck`，进入负责人待办（规格 FR-04）。

### 6.4 验收条件

验收条件是一行一条的版本化记录，“当时的验收条件”靠引用版本自然得到，不复制文字：

| 表 | 字段 |
|---|---|
| `acceptance_conditions` | `scope_id`、`work_item_id`（可空）、`kind`（milestone_required/deliverable/release）、`order`、`active`、`current_version_id` |
| `acceptance_condition_versions` | `condition_id`、`version_no`、`text`（只追加） |

交付物可以只写一条条件，不增加负担。

### 6.5 基线和变更

基线内容存成一份完整的 JSON 快照，不用 DeliveryGate 的“每个对象都版本化再加成员表”。这样比较和重建都简单，也够用：

| 表 | 字段 |
|---|---|
| `baseline_versions` | `scope_id`、`version_no`、`parent_version_id`、`content`、`content_hash`、`kind`（initial/change/text_correction）、`change_request_id`、`reason`、`created_by`、`effective_at` |
| `change_requests` | `applicant_id`、`title`、`state`（pending/effective/rejected/withdrawn/ended_baseline_changed）、`current_revision_id`、`ended_at` |
| `change_request_revisions` | `change_request_id`、`revision_no`、`reason`、`impact`、`payload`、`payload_hash`、`touches_external_commitment`、`created_by` |
| `change_targets` | `revision_id`、`scope_id`、`base_version_id`、`new_content` |
| `change_downstream` | `revision_id`、`scope_id`、`affected_items`：系统列出的、通过依赖受影响的其他项目或版本 |
| `change_decisions` | `revision_id`、`scope_id`、`kind`（approve/reject/no_impact/require_inclusion）、`actor_id`、`acting_as`、`is_self_approval`、`comment` |
| `external_confirmations` | `revision_id`、`form`（email/screenshot/oral）、`confirmer`、`confirmed_at`、`content`、`attachment_id`、`recorded_by` |
| `delegations` | `scope_id`、`delegator_id`、`delegate_id`、`valid_from`、`valid_to`、`ended_at` |

基线内容的结构（用 Zod 校验，带 `schema` 版本号）：

```json
{
  "schema": 1,
  "goal": "...",
  "scope_text": "...",
  "milestones": [{
    "work_item_id": "...",
    "title": "...",
    "target_date": "2026-12-01",
    "is_external_commitment": true,
    "required_condition_version_ids": ["..."],
    "deliverables": [{"work_item_id": "...", "title": "...", "is_external_commitment": false, "condition_version_ids": ["..."]}]
  }],
  "resources": [{"text": "...", "work_item_id": null}],
  "release_condition_version_ids": ["..."],
  "external_commitments": [{"id": "...", "text": "...", "due_date": "...", "customer": "..."}]
}
```

### 6.6 交付和验收

| 表 | 字段 |
|---|---|
| `revisions` | `deliverable_id`、`label`（同一交付物内唯一）、`kind`（git/nas/physical/other）、`location`、`git_commit`、`git_tag`、`fingerprint`、`size_bytes`、`verify_state`（fixed/unverified）、`source_revision_id`（项目引用版本修订时用）、`note`、`submitted_by`、`submitted_at` |
| `revision_reviews` | `revision_id`、`started_by`、`started_at`：表示“验收中” |
| `acceptance_records` | `revision_id`、`conclusion`（pass/fail/need_more）、`condition_results`（每条条件版本的结果）、`findings`、`actor_id`、`acting_as`、`corrects_record_id`、`created_at` |
| `milestone_close_requests` | `milestone_id`、`requester_id`、`state`（pending/returned/closed/withdrawn）、`snapshot`、`snapshot_hash` |
| `milestone_close_decisions` | `request_id`、`snapshot_hash`、`role`（acceptance_owner/root_owner）、`decision`（confirm/return/reject）、`is_exception`、`reason`、`actor_id`、`acting_as` |
| `milestone_closures` | `milestone_id`、`request_id`、`basis`（所依据的修订和验收记录）、`closed_at`、`reopened_at`、`reopen_reason` |
| `release_publications` | `release_id`、`condition_results`、`note`、`actor_id`、`acting_as` |
| `project_deliveries` | `project_id`、`kind`（partial/complete）、`delivered_items`（交付物和修订）、`customer_conclusion`、`actor_id`、`acting_as` |
| `delivery_outstanding_items` | `project_id`、`text`、`owner_id`、`plan`、`state`（open/fulfilled/removed）、`created_by_delivery_id`、`fulfilled_by_delivery_id`、`removed_change_request_id` |
| `attachments` | `storage_key`（服务端生成）、`filename`、`mime`、`size`、`sha256`、`uploaded_by` |

一条修订的当前结论是它最新的、未被更正的验收记录；交付物的当前状态看最新提交的修订。

### 6.7 工作记录和协作

| 表 | 字段 |
|---|---|
| `work_records` | `owner_id`、`work_date`、`work_item_id`（可空）、`scope_id`（可空）、`done_text`、`progress_text`、`output_text`、`problem_text`、`help_text`、`next_text`、`unplanned`、`hours`（可空）、`risk_item_id`、`submitted_at`、`created_by`、`updated_by`、`source`、`source_id` |
| `weekly_plan_items` | `owner_id`、`week_start`、`work_item_id`（可空）、`detail`、`completed`、`completed_at`、`cancelled_at`、`confirmed`、`review_comment`、`reviewed_by`、`reviewed_at`、`source`、`source_id` |
| `day_threads` | `owner_id`、`work_date` 唯一、`owner_seen_at`、`source_id` |
| `comments` | `author_id`、`text`、`deleted_at`，外加四个可空外键恰好一个有值：`day_thread_id`、`work_record_id`、`memo_id`、`risk_item_id` |
| `reactions` | `day_thread_id`、`emoji`、`user_id` 唯一 |
| `memos` | `kind`（weekly/long_term）、`week_start`、`text`、`color`、`priority`、`mention_all`、`completed`、`completed_by`、`completed_at`、`created_by` |
| `memo_mentions` | `memo_id`、`user_id`、`state`（pending/done/dismissed） |
| `events` | `title`、`start_date`、`start_time`、`end_time`、`location`、`meeting_link`、`notes`、`recurrence`（none/weekly）、`recurrence_end`、`created_by` |
| `event_participants` | `event_id`、`user_id` |
| `event_occurrence_states` | `event_id`、`user_id`、`occurrence_date`、`state`（done/dismissed） |

一天可以有多条记录，同一任务也可以有多条，所以不能按人、日期、任务建唯一约束。

### 6.8 风险、问题、阻塞

| 表 | 字段 |
|---|---|
| `risk_items` | `kind`（risk/issue/blocker）、`title`、`impact`、`level`（L1–L3）、`handler_id`、`status`（open/in_progress/deferred/closed）、`deferred_until`、`deferred_from`（暂缓前的状态）、`response`、`occurred`、`close_result`、`blocks_closure`（空表示未判定）、`judged_by`、`judged_at`、`due_date`、`due_reason`、`source`、`source_id` |
| `risk_item_links` | `risk_item_id`、`scope_id`、`work_item_id` |

只有关联到里程碑或其下工作项的事项才需要判定 `blocks_closure`。

### 6.9 通知和任务记录

| 表 | 字段 |
|---|---|
| `notifications` | `recipient_id`、`kind`、`title`、`object_type`、`object_id`、`dedupe_key`、`read_at` |
| `reminder_states` | `kind`、`object_id`、`recipient_id`、`last_sent_at` |
| `job_runs` | `job`、`run_key`、`status`、`started_at`、`finished_at`、`error` |
| `command_receipts` | `scope`、`key`、`request_hash`、`status_code`、`response`、`created_at` |
| `import_batches` | `source_file_sha256`、`counts`、`anomalies`、`is_synthetic`（虚构样例标记，默认 false）、`created_by`、`created_at` |

导入数据所在的表，以 `(source, source_id)` 建部分唯一索引。

### 6.10 AI 一期

具体字段在 AI 一期实施计划里定。AI 输出与人工正式确认分开，写权限见第 15.1 节。

| 表 | 用途 |
|---|---|
| `agent_runs` | 运行记录，输入只记 ID，不存正文；具体内容见第 15.1 节 |
| `agent_summaries` | AI 日汇总和周汇总：范围、周期、内容、引用、生成时的数据版本、“生成后有更新”标记；重新生成保留旧版 |
| `agent_suggestions` | 建议和候选的统一记录：类型、对象、内容、依据、状态（待处理 / 已采纳 / 调整后采纳 / 已拒绝 / 暂缓 / 失效）、处理人、原因（FR-19） |
| `capabilities`、`capability_evidence` | 正式能力库及证据，状态按 FR-07；候选审核通过后由人工命令更新 |
| `assets`、`asset_reviews` | 正式资产库与审核，按 `products` 归类，状态按 FR-08；审核人按规格 |
| `intake_assessments` | 需求输入、会前草稿、评估结论、领导的决定；AI 不得写人工决定 |
| `quadrant_placements` | AI 建议的位置和成员调整后的位置分开保存；AI 不覆盖成员位置 |

预计投入和完成型依赖复用第 6.3 节，不另建一套。

## 7. 关键流程

### 7.1 确认初始基线

项目或版本处于 `draft` 时，目标、里程碑、条件都可以直接改。根负责人确认基线时，同时标出哪些里程碑和交付物属于对外承诺，并填写 `external_commitments`（如客户交期、合同交付内容）。确认后：生成第 1 版 `baseline_versions`，`current_baseline_version_id` 指向它，状态转为 `active`。

之后，受基线控制的字段直接修改会返回 409 `BASELINE_CONTROLLED`，前端引导发起变更申请。受控字段是：项目或版本的目标和范围、基线内里程碑的日期和标题、交付物标题、基线内的验收条件和发布条件。不在基线内的任务级内容随便改。

**不改变含义的文字修正**（规格 FR-03 第 1 条）：根负责人直接操作，生成 `kind=text_correction` 的新版本，必须写原因，历史可查。该基线有待决申请时不允许这样做，以免触发第 7 条，要改就修改申请内容。

### 7.2 基线变更

```text
提交 ──> 待决 ──(全部批准、确认、对外记录齐备)──> 生效
          │ │
          │ └─ 修改内容：新修订，之前的决定全部作废，仍待决
          ├─ 任一批准人拒绝：结束
          ├─ 申请人撤回：结束
          └─ 同一基线的其他申请先生效：结束（基线已变化）
```

**提交：** 申请人为每个要调整的基线填写新内容。系统从被改动的里程碑和交付物出发，沿依赖和引用找出受影响的工作项及其所属项目或版本，列给申请人确认。通过依赖受影响、又没有纳入调整的，写入 `change_downstream`，其根负责人必须确认。只通过引用关联的只提示，不需要确认。

提交生成不可变的修订，`payload_hash` 覆盖所有基线的新内容、原因和影响。每个目标记录 `base_version_id`。

**决定：** 决定绑定修订。修改申请生成新修订后，旧修订上的决定自然不再计入，不需要逐条作废（修改即重批）。下游选“要求纳入”时，申请保持待决，等申请人修改。申请人本身是批准人时可以批准自己的申请，`is_self_approval=true`，页面标明“申请人自批”。

**生效：** 每次决定和对外确认登记后，都在同一事务里检查是否满足生效条件。全部满足时：

1. 按 ID 排序锁定所有涉及的 `scopes`。
2. 确认每个目标的 `base_version_id` 仍是当前版本。
3. 确认每个目标已批准，每个下游已确认，涉及对外承诺的已有 `external_confirmations`。满足任一情况就算涉及对外承诺：新内容改动了 `external_commitments`；改动了标记为对外承诺的里程碑或交付物；申请人提交时勾选了“涉及对外承诺”；批准人决定时勾选了它。批准人的勾选不改变申请内容，不触发重批。
4. 把新内容写入新的 `baseline_versions`，更新当前指针，同步到工作项和条件（改里程碑日期和标题，为改动的条件写新版本）。
5. 把其他调整了这些基线的待决申请置为 `ended_baseline_changed`，通知申请人。
6. 写审计和通知。

全部在一个事务里，要么一起生效，要么都不变。

变更只能引用已存在的工作项。要新增里程碑，先建工作项（尚未纳入基线，可以直接建），再用变更把它纳入基线。从基线移除工作项不会自动取消它。

**跨项目或版本移动工作项（规格 FR-04 第 6 条）：** 子树中没有基线内工作项的，负责人可以直接移动。有基线内工作项的，直接移动返回 `BASELINE_CONTROLLED`，要通过变更申请：`payload` 带 `moves`（工作项、目标项目或版本、目标父节点），来源和目标两个基线都是 `change_targets`，都要批准。生效时第 4 步同时完成移动：整棵子树一起改 `scope_id`。依赖不受影响；移出版本后，项目对它的引用失效，提交时列入影响范围，生效时删除。

**催办：** worker 按配置的间隔，只提醒尚未响应的批准人和确认人；结束的申请不再提醒。

**比较视图（规格 FR-03 第 5 条、AT-10）：** 第 1 版、当前版本和实际情况三列对比。实际情况取工作项当前状态和里程碑实际关闭日期。

### 7.3 负责人更换和离职

按规格 2.5 和 FR-01 第 9 条：

- 更换根负责人时：结束原负责人指定的代理；未处理的批准、确认和验收自然转给新负责人（待办是查询出来的，不用迁移），通知新负责人；原有决定保留且有效。
- 离职标记时：吊销全部会话；代理资格终止；未完成工作项、风险和待办由办理人指定接收人移交；仍担任根负责人或验收负责人的，通知有权更换的人，不允许办理人直接指定（除非其本身有权）。

### 7.4 提交修订和验收

- **提交修订即提交验收。** 一个命令登记修订；验收负责人开始看时可以点“开始验收”，状态变为验收中。
- **验收负责人：** 交付物在里程碑下时为该里程碑的验收负责人，否则为根负责人。
- **结论：** 每条验收记录绑定修订和条件版本，只追加。更正用新记录，`corrects_record_id` 指向旧记录。最新结论不是通过时，不回退到旧的通过。
- **项目引用版本成果：** 项目交付物新建一条修订，`source_revision_id` 固定指向版本的修订。版本出现新修订时提示项目交付物负责人，不自动替换。

### 7.5 成果内容核对

- **Git：** 记录提交编号；用标签提交的，同时记录当时对应的提交编号，由提交人填写，TeamHub 不访问 Git。`verify_state=fixed`，验收时不再核对。
- **NAS 和实物：** 现阶段都是 `verify_state=unverified`，验收记录上显示该标记，不要求另填内容。
- **NAS 开通后再实现：** 提交时读文件记录指纹和大小，验收时复核，失败时按规格 FR-17 第 6 条处理。TeamHub 在云上读不到公司的 NAS，届时在公司内运行一个只读的小程序计算指纹并上报，或建一条服务器到公司的专用通道。P0 不写这部分代码，只保留字段和状态。

### 7.6 里程碑关闭

**申请：** 里程碑负责人提交，系统生成 `snapshot`：全部交付物、最新修订和验收结论、全部必要验收条件、里程碑及其下工作项关联的所有未关闭风险、问题和阻塞。申请人不能增减。

**依据变化：** 确认绑定 `snapshot_hash`。每次有人确认时，系统重新生成清单：和申请中的不一致，就更新清单，之前的确认作废，通知已确认的人重新确认，本次确认也不算数。这和变更申请的“修改即重批”是一个思路。

**关闭前的检查（基于最新清单）：**

1. 没有未判定是否阻断的事项，否则提示验收负责人先判定。
2. 全部必要验收条件都已判定满足，且没有判定为阻断的未关闭事项；否则只能走例外，两位确认人都勾选例外并写原因。
3. 验收负责人和根负责人都已确认。同一人确认一次即可；管理员可以代替一人或两人，都记录为管理员。

**关闭后：** 写 `milestone_closures`，`basis` 记录依据的修订和验收记录；`closure_state=closed`。任一确认人退回时申请结束，可以重新提交。

**重新打开：** 由验收负责人或根负责人操作，必须写原因并关联问题。原关闭记录保留。

### 7.7 版本发布和项目交付

- **版本发布：** 版本负责人逐条判定发布条件，写 `release_publications`。
- **项目部分交付：** 项目负责人写一条 `kind=partial`：已交付的交付物和修订、客户结论，以及未完成内容。未完成内容写入 `delivery_outstanding_items`，每项有责任人和计划，可以不对应交付物（如培训、安装）。
- **未完成内容的结束方式：** 后续交付记录勾选“已履行”；或关联一个已生效的变更申请，标为已调出基线。
- **项目交付完成：** 同时满足两条，否则拒绝：当前基线内的每个项目交付物，都已被某条交付记录覆盖；没有状态为 `open` 的未完成内容。交付物有比已交付修订更新的修订，或已交付修订的最新结论不是通过时，确认页面显式提示，由项目负责人决定，提示内容写入交付记录。
- **结项：** `active` 不能直接转 `closed`，必须先有 `kind=complete` 的交付记录。取消是另一个状态，不受此限，必须写原因。

### 7.8 工作记录和问题

- 填写记录时，每行保存即提交，没有草稿状态，和 OA 一样。修改保留审计。
- `problem_text` 非空时，同一事务创建 `risk_items`（`kind=issue`，处理人默认为本人，`level=L1`），并通过 `risk_item_id` 关联。记录有工作项或项目的，同时写 `risk_item_links`，链到记录的工作项及其所属项目或版本；没有的不建链接。之后修改记录的问题文字，不覆盖问题本身。
- 问题只带自身的字段：标题、影响、等级、状态、处理人、应对、解决办法、关闭结果、问题上的留言和历史。从日报登记的，标题和影响只取 `problem_text`。问题详情、列表、历史、通知、汇总、工作中心和 AI 输入都只用这些字段，不带来源记录的做了什么、进展、成果、工时和记录上的留言。问题详情回链到来源记录时，只对能看到那条记录的人显示链接。
- 问题页面就是 FR-13 的列表，不再从日报推导。

### 7.9 暂缓和复查

按规格 FR-13 第 7 条：

- **暂缓：** `risk.defer` 限处理负责人（管理员按第 5.2 节放行），只对 `open`、`in_progress` 生效。`deferred_until` 必填且晚于今天，`deferred_from` 记下暂缓前的状态。L3 事项暂缓时，通知 `risk_item_links` 所指项目或版本的根负责人。
- **暂缓不等于解决：** 凡是“未关闭”的判断都写成 `status <> 'closed'`，不要枚举 `open`、`in_progress`。暂缓中的事项照样计入 `hasOpenBlocker`、里程碑关闭清单（第 7.6 节）、离职移交（第 7.3 节）和汇总的待决事项（第 8.2 节，标明复查日期）。
- **退出暂缓的三种方式：** 处理负责人取消（`risk.undefer`）；等级提高；到期。三种都恢复为 `deferred_from`、清空两个字段，并把该事项的催办计时（`reminder_states.last_sent_at`）设为当前时间，免得恢复的同时又收到一条催办。等级提高时照常发等级通知，不另发恢复通知。
- **到期：** worker 任务“暂缓到期”每个工作日上班时（`work_hours_start`）运行一次，恢复 `deferred_until` 不晚于今天的事项，以 `system` 身份写审计，通知处理负责人一次（`dedupe_key` 含事项 ID 和恢复日期）。复查日期落在休息日的，下一工作日恢复。
- **其他：** 暂缓中的事项可以直接关闭；改派不影响暂缓。处理负责人的工作中心待办不列暂缓中的事项，恢复后重新出现；风险与问题列表照常显示，可以按暂缓筛选。

## 8. 读取、可见范围和汇总

### 8.1 可见范围集中实现

工作记录、周计划和反馈的可见范围写在一个查询函数 `visibleRecords(actor)` 里，所有读取（列表、汇总、工作中心）都走它，不允许各写各的：

- 本人；
- 所在小组的组长（小组无组长时为团队管理者）；
- 团队管理者、管理员；
- 项目或版本的根负责人：只限关联到本项目或版本的记录，包括项目所引用的版本工作项上的记录。

对一天的整体留言和表情，只有前三类可见；根负责人只能看到单条记录上的留言。

### 8.2 每日汇总

**结构化汇总不存储，读取时实时计算。** 补交自然计入。AI 日摘要和周汇总存入 `agent_summaries`，来源更新后标“生成后有更新”，重新生成保留旧版（规格 FR-06）。读取旧版和新版时都重新检查来源权限，不能用历史快照绕过当前可见范围。

- 到时间（默认下一工作日 08:30）worker 写一条 `job_runs`，通知根负责人、组长和团队管理者。
- 汇总页面取某个日期，按项目或版本、小组、团队三种视角显示规格 FR-06 列出的六类内容。项目或版本的汇总只给其根负责人、团队管理者和管理员；能查看项目一般内容的普通成员看不到。汇总里的问题只带第 7.8 节的问题字段。
- 在 `submitted_at` 晚于汇总时间的记录旁标明“补交”。
- **记录缺失**只对工作日、未请假的成员判断；页面注明信息不完整，只显示缺失情况，不做统计排名。
- 状态变化、提交和验收变化从审计和业务表按日期取。

### 8.3 工作中心

每个人的首页由查询拼出，不单独存储：我的任务、今日计划（前一工作日的 `next_text`，可编辑）、当前阻塞、待填写记录、待办（待批准、待确认、待验收、待判定、待处理事项、待复核依赖、需确认的已完成节点）、本周计划、当天日程、提及我的备忘、新反馈。MA 加入四象限和下一工作日建议（规格 FR-11），今日计划与四象限并存；四象限的持久化位置见第 6.10 节。组长、里程碑负责人、根负责人、团队管理者的视图按规格 FR-20。

## 9. 通知和定时任务

通知只有站内一种：铃铛和通知列表，前端每 60 秒查询一次，不用 WebSocket。

**发送规则：**

- 通知和业务改动在同一事务写入，回滚就不会发。
- 只放标题和链接，且确认接收人有权看（NFR-04）。
- 用 `dedupe_key` 防重复。风险等级提高时换一个键，允许再次提醒。
- 等级通知对象按规格 FR-14 的表计算，L3 还要找出通过依赖或引用受影响的其他项目或版本的根负责人。

**worker 任务：**

| 任务 | 时间 | 内容 |
|---|---|---|
| 汇总就绪 | 下一工作日 08:30 | 通知相关负责人 |
| 催办 | 工作时间内每小时 | 按配置的间隔提醒未处理事项；暂缓中的不提醒；非工作时间不发 |
| 暂缓到期 | 每个工作日上班时 | 恢复到期的暂缓事项，通知处理负责人（第 7.9 节） |
| 清理 | 每天 | 过期会话、过期回执 |
| AI 日汇总 | 下一工作日 08:30 | 与结构化汇总同时，按授权范围生成摘要 |
| AI 周汇总 | 每周最后一个工作日 17:00 | 按规格 FR-06 生成周会材料 |
| 下一工作日建议 | 下一工作日 08:00 | 四象限建议和下一步顺序 |
| 能力和资产线索 | 每周一次；首次盘点手动触发 | 只生成候选，走正常审核 |
| 待办 AI 任务 | 每几秒检查一次 | 处理用户主动发起的重新生成、承接评估等任务 |

任务用 `run_key` 防止重复运行；失败写入 `job_runs`，管理页面可见，可以手动重跑。AI 任务另写 `agent_runs`，统一执行第 15.1 节的开关、权限和事务边界；所有默认时间由配置和工作日历决定。

## 10. OA 数据导入和切换

**数据来源：** 维护方提供的 JSON，包含 `version`、`users`、`tasks`、`memos`、`weeklyPlans`、`dailyReports`、`aiReminders`、`auditLog`、`events`、`dayThreads`。2026-11-15 的全量导出（维护方确认是全量）：
- 30 个账号，其中 6 个已删除；
- 1668 条日报，来自 17 位作者，日期从 2026-05-04 到 11-12；
- 65 个任务、247 条周计划、192 个讨论、76 条备忘、8 个日程；
- `auditLog` 250 条，`aiReminders` 64 条。

这份导出的这些集合直接放在最外层。2026-11-01 那份是登录接口的返回，外面多一层 `state`，导入工具两种格式都要能读。导出文件放在仓库外的 `D:\WorkSpace\TeamHub-data\oa-exports\`，用 `--file` 指定路径。

**导入工具：** 命令行 `pnpm --filter api import:oa --file export.json --mapping mapping.yaml [--dry-run]`。

字段映射：

| OA | TeamHub |
|---|---|
| `users` | 账号，全部导入（规格 D-75）。`deletedAt` 有值的标为已离职。不导入密码，由管理员发一次性密码，首次登录必须修改。OA 的权限和界面字段 `isAdmin`、`visiblePeerIds`、`role`（岗位文字）、`reportSeen`、`reportSeenAt`、`canRegister`、`color` 都不导入，也不当作未知字段报告；TeamHub 的管理员、角色和可见范围只按规格 NFR-04 由管理员手工配置。OA 没有小组，切换前由管理员在账号和小组管理里按实际组织配置小组和组长 |
| `tasks` | 工作项，保留 `parentId` 层级。按 `mapping.yaml` 把第 1 层节点映射到项目或版本，默认放进内部项目“OA 迁入”。之后可以移动（规格 FR-04 第 6 条）。缺 `ownerId` 的取最近祖先的负责人，再没有就取所属项目的根负责人。状态全部是 `active`，导入为 `in_progress`。`description`→`description`；`order`、`level` 不导入 |
| `dailyReports` | `work_records`：`date`→`work_date`，`ownerId`→`owner_id`，`taskId`→`work_item_id`，`detail`→`done_text`，`hours`→`hours`，`createdAt`→`submitted_at`，`createdById`、`updatedById` 保留，`updatedAt` 用于重新导入的判断。`hours` 可以有小数（11-15 导出有 378 条，多为 0.5），最大一条 63.85；单条超过 24 的照常导入，列入异常 |
| `dailyReports.notes` | 同时写 `problem_text`，并创建 `risk_items`，按第 7.8 节链到映射后的工作项及其项目；`taskId` 找不到的不建链接。`resolved=true` 的置为已关闭，带 `solution`、`resolvedById`、`resolvedAt`；其余保持打开，进入处理人待办 |
| `dailyReports.comments` | 一律挂到记录上，可见范围同那条记录。留言原本是写给个人日报的反馈，挂到问题上会随问题对项目成员开放（第 5.2 节） |
| `weeklyPlans` | `weekly_plan_items`：`detail`、`completed`、`approved`→`confirmed`、`comment`→`review_comment`、`approvedById`→`reviewed_by`、`approvedAt`→`reviewed_at` |
| `dayThreads` | `day_threads`、`comments`、`reactions` |
| `memos` | `memos`：`scope` 为 `weekly` 的→`kind=weekly`，`week_start` 按 `weekId` 换算；`longTerm`→`kind=long_term`，`week_start` 为空（11-15 导出中没有 `weekId` 的 4 条都是 `longTerm`）。`memo_mentions`（`dismissedMentionByIds`→已忽略，`mentionDoneByIds`→已处理）、`comments` |
| `events` | `events`（`meetingLink`→`meeting_link`，`notes`→`notes`）、`event_participants`、`event_occurrence_states`（`doneMentionDatesByUser`→done，`dismissedMentionDatesByUser`→dismissed）。`dismissedByIds`（11-15 导出只有 1 条）不导入，列入报告 |
| `aiReminders`、`auditLog` | 不导入。原始 JSON 存为管理员才能下载的附件留档 |

**注意事项：**

- 时间戳有 `Z` 和 `+08:00` 两种写法，统一转换。
- 以 OA 的 `id` 为幂等键。同一文件重复运行不产生重复。之后重新导入时，TeamHub 里没动过且 OA 更新过的才更新；否则列入报告。“OA 更新过”指该条的 `updatedAt` 晚于上一次导入批次的时间。
- 引用不到的数据不丢：11-15 的导出里有 7 条日报、5 条周计划的 `taskId` 找不到，导入为不关联工作项，列入异常。
- `weekId` 是 ISO 周（周一开始），已用 11-15 导出的 1860 条日报和讨论核对。团队的周从周日开始，所以周计划和备忘的 `week_start` 一律取 ISO 周一的前一天，保持 OA 里大家看到的分组。工作记录用实际日期，不受影响。dry-run 报告列出周日建的周计划条数，供核对（11-15 的导出中有 29 条挂在刚结束的那个 ISO 周下）。
- `users.canRegister` 等 OA 自身的设置字段不导入。
- 导入不逐条写审计，只写 `import_batches` 和一条批次审计。
- `--dry-run` 不写库，输出每人每类的条数和全部异常，用来和维护方提供的条数核对（AT-25）。
- 导出文件含个人数据，不进 Git（已写入 `.gitignore`），也不放进仓库。领导定模型前，真实导出不交给编码代理（规格 NFR-04）；用真实导出跑出的 dry-run 报告只看条数和异常类型。

**切换门槛：** 功能范围为 M1 范围 + MA，对应规格第九章的 OA 切换条件；不是全部 P0。以下全部满足才切换，M1 完成不等于可以切换：

1. 领导决定模型，评估数据出境和费用；国内服务器调用海外模型的可用性和合规单独评估。
2. 四件 AI 和周汇总按第 14.1 节完成真实样例评测，全部通过，关键误判为零。
3. 首次盘点完成：产品和成果经负责人确认，成员确认自己的经验；候选照常审核（规格 5.3）。
4. 域名备案、部署和备份恢复演练完成。
5. OA 最终数据导入，条数核对无误。

**先后顺序：** 代码可以在领导定模型前全部完成，用虚构数据验收。领导定模型后，依次进行真实样例评测 → 首次盘点（服务器上的真实数据）→ 切换。域名备案和部署可以并行。外部调用和真实数据护栏见第 15.1 节。

**切换步骤：** OA 在 MA 期间继续使用。先用虚构样例反复演练，再按上述顺序准备；前四项满足后通知团队停写 OA，由维护方导出最终版，利用现有幂等导入再次导入并核对最终条数。第五项通过后切换并下线 OA，保留原始导出文件；核对未通过不切换。

**切换时的行为变化（要提前告诉成员）：**

- OA 里部分成员能看到指定同事的周报和日报；TeamHub 按规格 NFR-04，普通成员只能看到自己的。
- 日报“问题”栏写的内容会登记为问题，有权查看所属项目或版本的人都能看到（第 5.2 节，规格 D-74）。OA 导入的问题同样按映射到的项目可见。
- 账号要改用新密码。

## 11. 前端

**导航：** 工作中心、工作记录、周计划、项目与版本、风险与问题、备忘、日程、日汇总和周汇总、能力库、资产库、承接评估、建议处理、通知；管理（账号、小组、工作日历、导入批次、任务运行记录、AI 开关）。入口按权限显示（规格 FR-07、FR-08、FR-10）。

**重点页面：**

- **写工作记录（最重要）：** 打开就是今天，列出我的任务和昨天的下一步计划。每行一个任务或一条计划外工作，字段是“做了什么”（必填）和工时、问题、下一步（选填），“更多”展开进展、成果、所需协助。逐行自动保存。手机上也要顺畅。“问题”栏旁注明：填写的内容会登记为问题，项目成员可见（规格 NFR-04）。
- **工作中心：** 待办在最上面，手机上也要好用。
- **项目与版本详情：** 工作项树、里程碑主线（按日期的列表，带状态文字，不只靠颜色）、依赖列表、基线与变更历史。
- **变更申请详情：** 改动对比、受影响范围、每位批准人和确认人的结果。
- **里程碑完成申请：** 系统生成的清单，缺什么一眼看到。

树、基线比较这类复杂页面只保证桌面可用。工作记录、周计划、工作中心、通知、反馈、备忘和日程要适配手机。

仍属 P1 的功能入口不做，不显示占位内容（AT-18）；首期 AI 暂停按规格 NFR-03 显示，不隐藏已有结果。界面只有中文。

## 12. 接口约定

- 按模块组织 tRPC 过程，例如 `changeRequest.decide`、`milestone.requestClose`、`record.list`。只有附件上传下载和健康检查走普通 HTTP。**绝不提供返回全部数据或整体覆盖的接口。**
- 查询只返回当前用户有权看的内容，带分页和过滤。
- 写操作是有业务含义的命令。普通修改带 `expectedVersion`。幂等键放在 `Idempotency-Key` 请求头，由中间件处理。
- 错误带一个业务错误码和一句中文说明：`UNAUTHORIZED`（401）、`FORBIDDEN`（403，错误码 `INACCESSIBLE`）、`CONFLICT`（409，错误码 `STALE_VERSION`、`IDEMPOTENCY_CONFLICT`、`BASELINE_CONTROLLED` 等）、`BAD_REQUEST`（校验失败）。
- 前端只导入路由的类型，不导入服务端代码。不生成也不手写接口类型。

## 13. 部署、备份和安全

**部署方式：** `deploy/compose.yml` 定义 web、api、worker、db；配置走 `.env`，不进 Git。迁移是显式的一步命令，用 `teamhub_owner` 账号。换服务器只需迁移数据和配置，应用代码不受部署位置影响。

**部署位置：** 公司现有的国内云服务器，成员的电脑和手机打开网址就能用，不需要 VPN 或客户端。Caddy 自动申请 HTTPS 证书。

- 域名备案完成前，国内云服务器的 80、443 端口不能对外提供这个域名的访问。开发和测试不依赖它，正式上线要等备案完成。
- 服务器的配置、系统和上面已有的服务，到部署阶段再核对。试点建议至少 2 核 4 GB。
- 任何对这台服务器的写入、部署和重启，都要先经用户确认。

**备份：** 每天 `pg_dump` 加附件打包，加密后存到服务器以外的地方（如同一云厂商的对象存储），保留 30 天。提供 `restore.sh`，上线前实际恢复演练一次（NFR-06）。

**安全（系统在公网上，吸取 OA 的教训）：**

- 服务器只开放 80、443 和 SSH；数据库不对外；SSH 只用密钥登录。
- 密码用 argon2id 哈希。没有默认密码；首次登录必须修改；至少 10 位。
- 同一账号连续失败 5 次，锁定 15 分钟；同一 IP 的登录请求限速。
- 管理员账号必须开启 TOTP 两步验证。管理员能操作一切，且系统在公网上；其他人不强制。这是登录环节的保护，不是管理员的业务功能。
- 登录态用服务端会话，令牌只存哈希。Cookie 设 `HttpOnly`、`Secure`、`SameSite=Lax`。写操作要求自定义请求头，防 CSRF。
- 前端不放任何密钥、账号或种子数据。
- 附件由后端鉴权后下载，存储位置由服务端生成，客户端不能指定路径。
- 普通日志不记录请求正文、工作记录内容和密码。

## 14. 测试

**重点放在业务规则，不追求数量，不搞证据封存。**

- **类型和规范检查：** 每次改动都跑 `tsc --noEmit` 和 lint，这是最快的反馈。
- **后端场景测试：** 用 Vitest 按规格第八章的 AT 写，通过 tRPC 的 caller 调用真实路由和真实 PostgreSQL（Docker），不用 mock；登录会话、CSRF 和附件走真实 HTTP。覆盖 AT-01、09、10、12–17、19–23、25、26。
- **权限矩阵：** 表驱动测试：角色、动作、对象的组合，包括管理员和无权限者。重点测第 8.1 节的可见范围，要覆盖列表、汇总、通知三个出口（AT-12）。
- **只追加：** 直接用 `teamhub_app` 账号执行 UPDATE、DELETE，确认被拒绝。
- **并发：** 只测两处：同一基线上两个申请同时生效、同一幂等键同时请求。
- **导入：** 用构造的小样本覆盖第 10 节的每条注意事项；拿到真实导出后跑 `--dry-run` 核对。
- **前端：** Playwright 跑 AT-19 主流程和写日报的冒烟测试；手机尺寸跑一遍写日报。

测试连接数据库要用连接池。DeliveryGate 在 Windows 上吃过每次新建连接导致端口耗尽（错误 10048）的亏。

### 14.1 AI 质量评测

- `apps/api/evals/` 放每件 AI 的评测用例和运行脚本，按规格 NFR-16 判定。共用五条和各功能关键误判直接引用规格，不另定口径。
- 仓库只放虚构样例；真实样例放服务器已被 Git 忽略的 `data/`。四件 AI 和周汇总各约 20 条真实样例，由用户挑选并标注，管理员办理；格式在实施计划里定。
- 逐例保存结果及差异。未运行、结果缺失视为未通过；其他质量问题记录，不另设切换百分比门槛。
- 开发和测试用可替换的假模型与虚构数据，也可用虚构数据调用真实模型调试。真实样例评测必须先满足第 15.1 节护栏，不能拿虚构样例通过替代切换评测。
- 定向验证 AT-02 至 AT-06、AT-11、AT-24 的首期部分、AT-27 至 AT-30；覆盖草稿隐去、反查权限、审核、本人四象限位置不被覆盖、开关和失败状态。AT-02、AT-03 增加候选来源过滤、确认前保密检查、正式记录可见但来源受限、反查依据摘要不含原文的场景。直接以 `teamhub_agent` 尝试写业务表、修改审计和通知须被拒绝；模型返回的越权引用不得入库。后续功能的用例随对应阶段验收。

## 15. 分阶段交付

P0 的全部内容分阶段交付，顺序为 M1 → MA → 切换 → M2 → M3。切换所需功能为 M1 范围 + MA，并须达到第 10 节全部门槛；M1 完成不切换，切换也不代表全部 P0 完成：

| 阶段 | 内容 | 验收 |
|---|---|---|
| **M0 骨架** | 仓库、Docker、登录、账号和小组、工作日历、命令管道、权限、审计、通知、前端外壳 | 能登录，能建账号，审计可查 |
| **M1 取代 OA 的功能** | 项目和版本、工作项树、工作记录、问题风险、周计划、反馈、备忘、日程、工作中心、结构化汇总、负责人更换和离职、OA 导入；M1 计划 Task 1–22 不变 | 达到 M1 验收（AT-01 的结构化汇总部分、12、15、25、26），不切换 OA |
| **MA：AI 一期** | AI 基础（模型接入、运行记录、安全边界、外发开关、评测工具）；能力库和资产库；首次盘点；AI 日汇总和周汇总；完成型依赖；四象限和下一步推荐；承接评估；建议处理与反馈；切换演练 | 通过首期 AI 场景及评测，达到第 10 节全部门槛后切换 OA |
| **M2 交付可信** | 验收条件、交付物、修订、验收、验收型和条件型依赖、依赖网络图、里程碑关闭、版本发布、项目部分交付和交付完成 | AT-09、14、16、17、22、23 第 1–2 项 |
| **M3 计划可控** | 基线、多基线变更、下游确认、对外确认、代理、催办、比较视图 | AT-10、13、20、21，最后 AT-19 全程 |
| **后续 AI** | 第 2 节非目标中的后续 AI，按试用情况逐项启用；规格 FR-05 的填写辅助在切换之后提供（D-73） | 对应场景及 NFR-16；填写辅助按 AT-31；AT-18 的未启用页面在各阶段检查 |

M2 和 M3 的顺序不变：试点“计划改动不频繁”，验收和剩余依赖先做。AT-19 的完整人工流程跨 M2、M3，最后验收；MA 不假定这些功能已经可用。承接评估只出草稿，采纳只留处理记录，不自动改任务；涉及基线的调整到 M3 走变更申请。

### 15.1 AI 层

本节属于 MA。切换所需功能为 M1 范围 + MA；完整 P0 还包括切换后的 M2、M3，交付与验收划分见第 15 节和规格第八章。

**执行位置与事务边界：** 所有 AI 任务都在 worker 里运行，不在请求或业务事务里调用模型。用户主动发起重新生成或承接评估时，只登记待办任务，worker 在几秒内取走，页面轮询结果。执行分三步：

1. 在只读事务中取得授权范围内的资料。
2. 关闭事务后调用模型，事务内不调用外部网络。
3. 再开事务，用 `teamhub_agent` 账号经命令管道的 agent 版本写入允许的结果；审计 `actor_type=agent`。人工决定仍只能由人工命令写入。

**模型接入：** `core/llm.ts` 提供一层适配，按多数厂商通用的接口格式调用，不绑定厂商。生产地址、模型名、密钥只在服务器 `.env`；开发用密钥由用户提供，只在本机 `.env`。开发和测试只用虚构数据及可替换的假模型，也允许虚构数据调用真实外部模型；不在日志输出密钥或输入正文。

**权限与账号：** 授权范围在代码中用现有可见范围函数（`visibleRecordsWhere` 等，第 8.1 节）计算，取发起人权限和功能授权范围的交集；定时任务按任务授权范围，不依赖数据库授权视图。风险、问题和阻塞进入输入时同样按受众取（第 5.2 节），只带第 7.8 节的问题字段，外发关闭项目的也去掉。能力、资产、反查和草稿分别按规格 FR-07、FR-08、FR-10 限定结果，草稿对无权查看的项目只给占用时段，不给名称和内容。

`teamhub_agent` 是额外保险：业务表只能读；AI 相关表可以写；`audit_events` 和 `notifications` 只能插入。这里的 AI 写权限只服务于运行、摘要、建议、评估草稿和 AI 象限建议，不授权正式能力与资产生效、领导决定或成员调整。命令管道的 agent 版本只开放这些输出命令，不套用管理员放行，也不提供写正式业务数据的模型工具；幂等处理同样不得越过此权限上限。

**项目内容不是指令：** 资料作为数据放进提示，与指令分开。模型只能返回预定结构，经 Zod 校验；不拥有任何写业务数据的工具。写入由代码完成，仅写上述允许的 AI 输出。

**引用核对：** 每条结论带来源记录 ID。写入前确认所有 ID 都属于本次授权输入，不在的丢弃并记录；不能因引用看似有效就视为有验收证据。AI 生成、尚未经人确认的摘要、候选、草稿、建议及其历史版本，在读取时按规格 6.4 第 5 条继承来源中最严格的权限，不将该限制套用到已审核确认的正式能力和资产记录。

**候选与正式记录：** 按规格 5.3，生成候选前按审核人的权限过滤来源；审核人无权查看的来源不进入候选依据。读取 AI 候选时再次检查审核人身份和全部来源的访问权限。审核确认命令要求审核人检查、必要时改写保密描述后，才形成正式记录。正式能力和资产记录的可见范围按规格 FR-07、FR-08 计算，依据链接按来源权限过滤；无权访问时只返回规格 5.3 的提示，不返回来源内容。能力反查的依据摘要只返回已确认的能力描述及依据的条数和类型，不摘取原文；资产的来源项目名按查看者权限过滤。AI 账号仍不得代替人工确认。

**三层开关：**

- 管理设置由管理员操作全局 AI 总开关及按功能开关。关闭后不生成新内容，已生成内容保留并标“AI 已暂停”；领取任务和生成前都检查，暂停期间不得用待办继续生成。
- 调用外部模型必须配置 `AI_EXTERNAL_ENABLED=true`。只要数据库存在非虚构的导入批次，还必须有 `AI_REAL_DATA_ALLOWED=true`；领导定模型前后者保持关闭。导入工具给虚构样例批次标 `is_synthetic=true`，未标记的按真实数据处理。
- 项目外发开关 `scopes.external_ai_allowed` 默认 true（D-39）。关闭的项目及派生内容不进入外部模型输入；输出注明未纳入的项目，对无查看权限的人不暴露其名称。全局配置允许不能覆盖项目限制。

**运行记录：** `agent_runs` 记录功能、发起人或任务、输入范围（只记 ID，不存正文）、模型、提示版本、状态、失败原因和用量。中断和失败不能标成功；授权范围内完成但信息有缺口时按规格 6.4 标注限制。

**工具查询（已用于对话式问答）和资料压缩（暂不做）。** 现在的数据量不需要：11-15 导出的全部文字约 6.7 万字，全团队每周的中位数约 1900 字，各项 AI 一次就能拿到全部授权资料。工具查询已用于对话式问答（见 2026-11-28 对话式问答设计），资料压缩仍按下列条件再评估。

- **再评估的条件，满足任一条即可：**
  - 任一 AI 功能单次运行的输入，超过所选模型上下文长度的一半；
  - 承接评估或首次盘点的评测，因资料不全未通过。
- **到时候的原则：**
  - 压缩层优先用代码生成或经人确认的内容，模型写的摘要只用来定位；
  - 结论引用的必须是本次运行里通过工具实际读到的原始记录；
  - 工具一律只读，范围取发起人权限和功能授权的交集；
  - 压缩结果按规格 6.4 第 5 条继承来源中最严格的权限；关闭外发的项目，也不能交给外部模型压缩；
  - 每次工具调用只记录 ID。
- **现有框架不用重写：** 引用核对用的是 `AgentInput.sourceIds`，把工具返回的记录 ID 并进这个集合即可。
- **选模型时：** 把"支持工具调用"列为条件之一。

## 16. 从 DeliveryGate 借鉴和不借鉴的

| 借鉴（只借思路，不搬代码） | 不借鉴 |
|---|---|
| 统一写入管道：权限、幂等、业务、审计同事务 | 每次写入锁整个项目、校验项目级版本号 |
| 批准绑定内容哈希和基线父版本，发布时重查 | 串行审批、18 步策略引擎 |
| 验收条件带版本、结论只追加 | 每个对象都版本化再加成员表；四类多对多追溯 |
| 权限和业务规则分离；无权限和不存在同一报错 | 大量业务规则写进触发器；审计哈希链、每种对象一列 |
| 只追加账号权限 | 验收证据封存和整套验收工程流程 |
| | 技术栈。DeliveryGate 用 FastAPI 和 SQLAlchemy；TeamHub 不复用其代码，没有理由跟随 |

## 17. 留给实现时决定的

字段的具体类型和索引；页面的视觉细节；具体用哪些界面组件；日志格式；分页方式；催办间隔的默认值（规格第十章要求统一设一个）；Docker 镜像构建方式。

## 18. 待确认

**我的决定（按“普通决策直接采用推荐”，请审阅）：**

1. 项目和版本合并为一张 `scopes` 表。
2. 基线存完整 JSON 快照，不做对象级版本化。
3. 变更只能引用已存在的工作项，生效时只同步日期、标题、条件和移动。
4. 申请可由项目或版本的成员提交；新建项目或版本限团队管理者和管理员。
5. 提交修订即提交验收。
6. 结构化汇总不存储，读取时实时计算；AI 摘要另存（第 8.2 节）。
7. 不用消息队列和 Redis，worker 是单进程循环。
8. 修订中的 Git 提交号由提交人填写，TeamHub 不访问 Git。
9. OA 任务树默认进一个内部项目，靠映射文件调整。
10. 根负责人能看到项目引用的版本工作项上的记录。
11. 一个成员只属于一个小组。
12. 交付顺序调整为 M1 功能、MA：AI 一期、M2 交付、M3 基线（第 15 节）；M1 不切换 OA。
13. 登录名默认用姓名。
14. 文字修正在有待决申请时不允许。
15. 备忘和日程全团队可见。
16. 对外承诺靠确认基线时的标记判断，申请人和批准人也可以勾选（第 7.2 节）。
17. 周计划和备忘的 `week_start` 取 ISO 周一的前一天（第 10 节，2026-11-15）。
18. 没有关联项目或版本的风险、问题、阻塞，可见范围随工作记录（第 5.2 节，2026-11-15）。
19. OA 日报上的留言一律挂到记录上，不挂到问题上（第 10 节，2026-11-15）。
20. 从工作记录登记的问题，能看到那条记录的人也可以看问题；问题只带自身字段（第 5.2、7.8 节，2026-11-15 审查后）。
21. OA 的 `isAdmin`、`visiblePeerIds` 等权限字段不导入；`hours` 允许小数；长期备忘不换算周（第 10 节，2026-11-15 审查后）。
17. 商务资料的范围和可见人（第 5.2 节，规格 NFR-04、D-50）。验收负责人、代理因办理事项可以看到项目一般内容。
18. 代理也可以办理下游确认（规格 FR-03 第 3 条、D-48）。规格原文只写了根负责人，我已同步修改。
19. 里程碑关闭依据变化时，已有确认作废（第 7.6 节，规格 FR-16 第 8 条、D-49）。
20. 部分交付的未完成内容单独跟踪；项目交付完成的判定规则（第 7.7 节）。
21. 跨项目移动基线内工作项走变更申请（第 7.2 节）。
22. 技术栈用 TypeScript 全栈，选型和理由见第 4 节。
23. 管理员账号必须开启 TOTP 两步验证（第 13 节）。
24. 暂缓的实现细节（第 7.9 节，规格 FR-13 第 7 条、D-52，2026-11-05 补充）：到期恢复在每个工作日上班时运行，复查日期落在休息日的下一工作日恢复；暂缓中的事项可以直接关闭，改派不影响暂缓；处理负责人的待办不列暂缓中的事项；不单设暂缓原因字段，需要时写在应对措施（`response`）里。

25. AI 任务全部在 worker 中按三步执行，用户主动任务进待办并轮询；运行记录只存输入 ID，不存正文（第 15.1 节）。
26. AI 适配层不绑定厂商，开发与测试使用虚构数据及假模型；AI 摘要持久化、更新标记和旧版保留（第 8.2、15.1 节）。
27. AI 账号以第 15.1 节为准：授权在代码中计算，不依赖视图；业务表只读，AI 表可写，审计和通知只插入，经 agent 命令管道写入。
28. 管理员总开关和功能开关、两个真实数据外发护栏及项目外发限制分层执行；虚构导入批次明确标记（第 15.1 节）。
29. 定时任务采用第 9 节的默认时间；首次盘点手动触发，复核周期按规格第十章。
30. 评测脚本与虚构样例进仓库，真实样例只放服务器 `data/`，逐例结果缺失即未通过（第 14.1 节）。
31. 领导定模型后依次做真实评测、首次盘点、切换；代码可先用虚构数据验收，备案和部署并行（第 10 节）。

**尚未确定：**

- **模型选择：** 国内或海外由领导决定，同时评估数据出境、费用和可用性；此前保持真实数据外发关闭。
- **服务器配置和域名备案：** 部署阶段核对配置；备案完成后才能正式上线（第 13 节）。
- **OA 导出文件：** 等维护方提供后核对 `weekId` 和全量条数。
