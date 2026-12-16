# TeamHub 部署与恢复

本文是待执行的运维步骤。任务 22 只在本机验证，没有连接远程服务器、推送镜像或执行上线。

## 环境与首次启动

需要 Docker Compose v2、Bash、tar、GnuPG；本地验证还需要 Node、OpenSSL 和 curl。
镜像使用官方稳定分支 `node:24-bookworm-slim`、`postgres:17`、`caddy:2-alpine`。
API 和 worker 使用同一镜像，分别启动 `src/main.js` 和 `src/worker.js`。
构建阶段依赖下载默认使用与本机相同的 `https://registry.npmmirror.com`，
可通过构建参数 `NPM_REGISTRY` 覆盖；依赖版本及完整性仍由 lockfile 固定。
数据库和附件使用 Compose 项目内的命名卷，没有全局固定卷名。

在仓库外创建仅运维账户可读的环境文件，根据 `.env.example` 填写：

- `COMPOSE_PROJECT_NAME`：明确的独立项目名，不使用开发环境的项目名。
- `TEAMHUB_DOMAIN`：已指向主机的域名；本机演练使用 `localhost`。
- `VITE_ICP_RECORD`：在运维环境文件中填写本站备案号。Compose 构建 web 镜像时将其传给 Vite，留空时页面不显示备案页脚。修改后需重新构建 web 镜像。
- `TEAMHUB_OWNER_PASSWORD`、`TEAMHUB_APP_PASSWORD`、`TEAMHUB_AGENT_PASSWORD` 各填不同的随机 URL 安全密码，推荐随机十六进制字符串。
- `BACKUP_DIR`：仓库外的备份目录。
- `BACKUP_PASSPHRASE_FILE`：仓库外、权限为 600 的非空口令文件；也可以仅通过 `BACKUP_PASSPHRASE` 环境变量注入。

以下命令从仓库根执行。加载自己维护的环境文件时使用
`set -a; source /受保护路径/teamhub.env; set +a`，不要把环境文件放入 Git，也不要开启 shell 调试输出。
脚本要求显式项目名，忽略仓库 `.env`，不会自动连接开发库。

单独在仓库根构建 web 镜像时，加载同一个运维环境文件后传入 `--build-arg`：

```bash
docker build -f deploy/Dockerfile.web --build-arg "VITE_ICP_RECORD=${VITE_ICP_RECORD:-}" -t teamhub-web:local .
```

```bash
docker compose -f deploy/compose.yml -p "$COMPOSE_PROJECT_NAME" build api web
docker compose -f deploy/compose.yml -p "$COMPOSE_PROJECT_NAME" up -d --wait db
docker compose -f deploy/compose.yml -p "$COMPOSE_PROJECT_NAME" run --rm migrate
docker compose -f deploy/compose.yml -p "$COMPOSE_PROJECT_NAME" up -d --wait api worker web
```

如果在其他机器构建并通过 `docker load` 在服务器预先导入镜像，跳过构建步骤。
在运维环境文件中将 `TEAMHUB_API_IMAGE`、`TEAMHUB_WEB_IMAGE` 设为导入时的镜像名和 tag。
服务器无法访问 Docker Hub 时，在有网络的机器准备 `postgres:17` 并一并导入。
加载运维环境文件后，确认这三个镜像都已在本地。任一 TeamHub 镜像变量缺失或为空时，命令块会在调用 Compose 前停止并指出变量名。`up` 用 `--no-build --pull never`，一次性迁移容器用 `run --pull never`（`run` 不支持 `--no-build`）。

```bash
(
  set -e
  : "${TEAMHUB_API_IMAGE:?请在运维环境文件中设置 TEAMHUB_API_IMAGE}"
  : "${TEAMHUB_WEB_IMAGE:?请在运维环境文件中设置 TEAMHUB_WEB_IMAGE}"
  docker compose -f deploy/compose.yml -p "$COMPOSE_PROJECT_NAME" up -d --wait --no-build --pull never db
  docker compose -f deploy/compose.yml -p "$COMPOSE_PROJECT_NAME" run --rm --pull never migrate
  docker compose -f deploy/compose.yml -p "$COMPOSE_PROJECT_NAME" up -d --wait --no-build --pull never api worker web
)
```

服务启动后创建首位管理员。

```bash
docker compose -f deploy/compose.yml -p "$COMPOSE_PROJECT_NAME" exec api \
  node src/cli/create-admin.js --login-name 管理员登录名 --display-name 管理员姓名
```

迁移仅通过 `migrate` 命令以 `teamhub_owner` 执行。首次启动或升级时，先在受保护的环境文件中设置 `TEAMHUB_AGENT_PASSWORD`，再运行 `migrate`。迁移创建 `teamhub_agent` 角色，命令随后用环境文件里的密码设置 `teamhub_app` 和 `teamhub_agent`。
API、管理员创建命令和 worker 的常规任务使用 `teamhub_app`。worker 通过 `DATABASE_URL_AGENT` 以 `teamhub_agent` 写入 AI 结果和对应的审计与通知。
Compose 由 `TEAMHUB_AGENT_PASSWORD` 生成 worker 的 `DATABASE_URL_AGENT`。在 Compose 外运行 worker 或评测时，从受保护的环境注入指向同一数据库的 `DATABASE_URL` 和 `DATABASE_URL_AGENT`。
首位管理员的一次性密码只在交互终端显示一次，立即安全交付，首次登录改密码并绑定二步验证。
后续发布应先保存可恢复备份，再执行迁移；不要在未检查迁移兼容性时用旧镜像连接已升级数据库。

新版本带来的 AI 功能开关默认开启。总开关已开的部署，升级后先到「管理 → AI 设置」核对新增功能开关，关闭暂不需要的功能。分步启用时，先设置各功能开关，再打开 AI 总开关。

迁移预置周日至周四为工作日，可在「管理 → 工作日历」调整。一周从周日开始，周汇总默认在每周最后一个工作日的北京时间 17:00 生成。

### 部署验收账号和数据

生产实例只做只读检查和登录验收，例如查看健康状态、抽查现有记录的访问权限、使用已绑定的管理员账号验证登录。按规格，只有管理员必须启用二步验证，普通成员没有开启入口。扫码绑定在独立的恢复演练 Compose 项目中验收：创建一个临时测试管理员，首次登录改密、扫码绑定，退出后用动态验证码重新登录，验完为该账号办理离职。

写工作记录、填写“问题”和创建测试账号等写入类验收都在恢复演练项目的独立数据库中进行。工作记录没有删除功能，填写“问题”会自动创建风险项和通知，账号只能办理离职，审计记录只能追加。

确需在生产上执行写入类验收时，先完成可恢复备份，在本次发布记录中登记备份点、清理步骤及负责人。逐项登记实际产生的对象类型和 ID，包括关联的风险项和通知。验收后由运维按发布记录核对对象，在一个事务内清理本次验收数据；核对不符则回滚。账号按离职流程处理，保留全部审计记录。

### 外部模型配置

`AI_BASE_URL`、`AI_MODEL` 和 `AI_API_KEY` 注入 worker 和一次性 `eval` 容器。`AI_EXTERNAL_ENABLED` 和 `AI_REAL_DATA_ALLOWED` 默认关闭。外部调用始终要求 `AI_EXTERNAL_ENABLED=true`。未标记的库按真实数据处理，即使从未导入 OA，也必须设置 `AI_REAL_DATA_ALLOWED=true` 才能外发。只有明确标记的测试库且无非虚构导入批次时才可免于这项授权。任何库一旦存在非虚构批次，仍需真实数据授权。

生产库不要添加测试库标记。迁移默认不写此标记。仅当本地开发库只含虚构数据且专用于测试时，可在仓库根执行一次：

```bash
docker compose -f deploy/compose.dev.yml exec -T db psql -U teamhub_owner -d teamhub -c "INSERT INTO app_settings (key, value) VALUES ('ai_test_database', 'true') ON CONFLICT (key) DO NOTHING"
```

在“管理 → AI 设置”核对测试库标记、非虚构批次、真实数据授权及最终外部调用状态。修改环境后重新创建 API 与 worker，使两处状态一致。真实数据用途、开关启用顺序与验收见 [OA 切换清单](switchover.md)。

### 本机启动 PI Worker

在仓库根运行 `corepack pnpm@9.15.9 --filter api worker`，会通过 `src/workerLocal.ts` 启动 Worker。这个本机入口为未设置的 10 个驱动开关选择 PI 1.9.0，并关闭 SDK 日志。若从 `.env.example` 生成环境，需省略其中的 PI `false` 项才会用本机默认值；保留某项 `false` 就只将该项切回旧路径，重启 Worker 后对新领取的作业生效。

仍需为本机隔离实例注入正确的两个数据库连接和模型配置；启动命令不会开启 AI 业务开关或授予外发权限。可从工作区根执行 `bash p0-baseline/run.sh --p6-batches`，用一次性本机库与模拟网关验证默认路由、业务写入及回退，不需要供应商密钥。

#### 本机只读 Skill：项目周会提纲

仅限本机隔离实例。升级时先暂停受理并排空旧 QA job，应用 `0047_qa_question_skill.sql` 增量迁移，同步更新 API 与 Worker 后恢复受理；不要让旧 Worker 消费含 Skill 快照的新题。回退二进制前也应先排空新题，保留新增可空列，不回填历史。无需重建数据库。

在 **API 和 Worker 两个进程**的环境中均显式设置 `AI_QA_PI_ENABLED=true` 和 `AI_QA_WEEKLY_MEETING_SKILL_ENABLED=true` 并重启。本机 Worker 启动器的 PI 默认值不会传给 API。不要为此改变模型外发或项目权限，Compose 默认仍不启用此 Skill。

```text
/skill weekly-meeting 整理虚构沙棠项目 2026-12-06 至 2026-12-12 的周会提纲
```

旧别名 `/weekly-meeting` 在启用时等价；仅发送任一周会命令时使用默认问题。按题快照锁定版本，只能调用 `scope`、`records`；下一题没有命令就用普通 QA。`qa.conversation` 返回该题受理时的 `skill: { id, version }`（普通与历史题为 `null`），执行时 run 仍标识 `qa-v2+weekly-meeting-v1`。资料按原权限读取，回答引用本次返回的日报。

停用时在两端关闭周会开关并重启。新语法明确报不可用；旧别名在提交时已停用则保持原 QA 行为。已受理的 Skill 在 Worker 开始执行前被停用或找不到锁定版本，将不调用模型并以失败答案结束，不降级为普通 QA。历史答案保持按原权限可读。

#### 本机只读 Skill：项目进展回顾

项目进展回顾与周会提纲可独立启停。在本机 API、Worker **两端**设置 `AI_QA_PI_ENABLED=true` 和 `AI_QA_PROJECT_PROGRESS_SKILL_ENABLED=true`，重启两端。该 Skill 默认关闭，不会启用 QA 业务总开关或改变外发权限。已有 `0047` 快照迁移的实例无需新的数据库迁移。升级先对齐 API 和 Worker 版本再启用；若 Worker 无对应版本或已停用，它将结束已受理的 Skill 题，不会改跑普通 QA。

```text
/skill project-progress 回顾虚构沙棠项目 2026-12-06 至 2026-12-12 的进展
```

进展回顾没有 `/project-progress` 别名，也没有默认问题。可在原提问接口直接传 `skillId: "project-progress"` 和非空正文，效果与上述命令一致。目录通过登录态 `qa.skills` 提供；停用时关闭对应开关、重启两端，刷新目录即隐藏，另一 Skill 不受影响。

#### 本机只读 Skill：风险线索、能力反查和资产查找

同样要求 API、Worker 都设置 `AI_QA_PI_ENABLED=true`，仅将需要的独立开关在两端设为 `true` 并重启。停用时设回 `false` 并重启。三项均默认关闭，不修改 Compose、模型外发权限或业务流程；已完成 `0047` 后不新增迁移。

| 独立开关 | 输入示例 | 使用范围 |
|---|---|---|
| `AI_QA_RISK_CLUES_SKILL_ENABLED` | `/skill risk-clues 汇总沙棠项目本周需要协助的阻碍` | `scope`、`records`、`risks`；只对照已有资料，不登记或发通知。 |
| `AI_QA_CAPABILITY_LOOKUP_SKILL_ENABLED` | `/skill capability-lookup 谁有已确认的样机调试能力？` | `knowledge.search`；只返回可读、可引用的已确认能力。 |
| `AI_QA_ASSET_LOOKUP_SKILL_ENABLED` | `/skill asset-lookup 查找样机联调检查单及使用限制` | `knowledge.list/get`；不能查人员能力。 |

[问答 Skill 对接与开发指南](qa-skills.md) 包含 tRPC 成功/失败样例、前端读取顺序、开发者新增和下架流程。在含 `devnote/` 和 `TeamHub-main/` 的工作区根运行 `bash devnote/phgrah/p0-baseline/run.sh --e1`，可用一次性本机 PostgreSQL、虚构数据和 FakeLlm 验证五项 Skill。验收脚本默认复用本地 `postgres:17`，可设置 `TEAMHUB_TEST_POSTGRES_IMAGE` 指向已有本机标签；镜像缺失时退出，不拉取。测试不连接常驻数据库，不挂载已有卷。

**下文的试点说明适用于部署 Compose 的原入口 `node src/worker.js`。** 它的开关默认值和评测入口没有因本机切换而改变。

### 每日汇总 PI 试点与回退

`AI_DAILY_SUMMARY_PI_ENABLED` 仅在 worker 启动时读取。未设置或值不是 `true` 时沿用原模型客户端；只有 `ai_daily_summary` 可改走 PI 1.9.0。它不授予外发权限，也不切换周汇总、问答或评测器。前端、数据库和历史版本不需要迁移。

1. 先在隔离环境用虚构记录验收。在获批使用实际供应商前，确认 `/chat/completions` 支持 SSE、最终流式 usage、JSON 输出（或明确报不支持）及现有认证方式。不支持时保持 `false`；不要用真实日报试探网关能力。缺少有效流式用量不会按零计费后继续保存。PI 路径不支持含凭据、查询串或片段的 base URL；不要启用 SDK 详细日志（如 `OPENAI_LOG=debug`），以免记录业务输入。
2. 试点设置为 `true`，加载受保护环境后重新创建 worker（仅 `restart` 不会更新容器环境）。记录配置及切换时间。只运行一套领取该队列的 worker 配置，避免多副本混用新旧开关。通过原每日汇总页面“重新生成”，核对 `jobId/runId`、run 终态、用量、版本、引用和权限。运行记录本身不区分引擎，须结合 worker 配置与发布时间核对。
3. 回退设置为 `false`，同样重新创建 worker；正常停机给在途任务收尾时间，下一次领取走旧客户端。不要以第二个执行器重放同一个作业。PI 失败不会自动改走旧引擎；查明原因后，从原页面发起一次新的生成。历史 PI 版本仍可读取。

### 周汇总与次日建议 PI 试点与回退

`AI_WEEKLY_SUMMARY_PI_ENABLED` 只控制 `ai_weekly_summary`；`AI_NEXT_DAY_PI_ENABLED` 只控制 `ai_next_day`。两者默认关闭，与每日汇总、QA 和外发许可无关。显式设为 `true` 后复用同一无工具 PI 生成适配器，不改变周汇总现有的分组归并或引用规则。切换或单项回退时，按上节步骤让在途作业收尾，重新创建 worker；新配置只影响随后领取的作业。失败不会切引擎重发，历史版本和手工象限无需迁移。

### 能力挖掘、资产挖掘与承接评估草稿 PI 试点与回退

| Worker 开关 | 仅切换的作业 |
|---|---|
| `AI_CAPABILITY_MINING_PI_ENABLED` | `ai_capability_mining` |
| `AI_ASSET_MINING_PI_ENABLED` | `ai_asset_mining` |
| `AI_INTAKE_DRAFT_PI_ENABLED` | `ai_intake_draft` |

三项均默认 `false`，只有显式设为 `true` 才走无工具 PI 生成。能力和资产盘点仍共用原 `capability_mining` 业务开关；这些 Worker 开关不授予外发权限，不改变候选审核、承接草稿或正式决策。单项回退时，按每日汇总的步骤让在途作业收尾，将对应开关设为 `false` 并重新创建 worker。每次领取只选一次客户端，分批及合并均使用同一客户端；失败不换引擎补发。回退只影响下一次领取，无需迁移已有候选或草稿。

### 日报辅助 PI 试点与回退

`AI_RECORD_ASSIST_PI_ENABLED` 默认 `false`。仅显式设为 `true` 才将 `ai_record_assist` 切到无工具 PI 生成，不切换导入日报的关联评测、不改变保存日报的入队条件，也不授予外发权限。既有 `ai_feature_record_assist` 和 `ai_feature_record_auto_link` 业务开关不变。生成只保存待处理建议；次日默认关联仍由 `record_auto_link` 在工作日按原规则复核并执行。

单项回退按每日汇总的步骤让在途作业收尾、将该值设为 `false` 并重新创建 worker。PI 失败不换引擎重发；下一条新作业走旧客户端，已有建议、默认关联和审计不需迁移。

### 风险分析与风险扫描 PI 试点与回退

`AI_RISK_ANALYSIS_PI_ENABLED` 仅切换 `ai_risk_analysis`，`AI_RISK_SCAN_PI_ENABLED` 仅切换 `ai_risk_scan`。两项默认 `false`，仅显式设为 `true` 才走无工具 PI 生成。共用的风险辅助业务开关 `ai_feature_risk_assist`、外发权限、分析保留期、候选审核、规则告警及通知均不变。模型不能登记正式风险、决定发告警或指定收件人。

单项回退时让在途作业收尾，将对应开关设为 `false` 并重新创建 worker。PI 失败不换引擎重发；回退只影响下一次领取，既有分析、风险候选、扫描水位和告警不需迁移。

### PI 问答试点与回退

Worker 开关 `AI_QA_PI_ENABLED` 只有显式设为 `true` 才启用，对日报开关、API 和前端没有影响。Compose 固定关闭 SDK 日志；单独启动 worker 时也须在实际进程设置 `OPENAI_LOG=off`。开关不是数据外发授权。在隔离实例用虚构问题核对 `qa.ask`、`qa.status`、带引用答案、历史隐藏与用量后，再决定是否申请真实网关联调。

切换及回退均需重新创建 worker，使所有领取 QA 作业的实例配置一致。停机时留足退出时间；不得用另一引擎重新执行同一 `questionId`。回退为 `false` 后，下一道题由旧循环处理，既有回答继续按原权限读取，无需迁移或清理会话。若一题中途新增项目外发限制，PI 和旧路径都会保守停止后续模型请求（即使新限制与原问题无关），run 标为 `skipped`、原因 `source_access_changed`；权限稳定后用户可重新提问。

PI 1.9.0 问答传输要求实际进程设置 `OPENAI_LOG=off`，否则不外发；网关必须支持 `/chat/completions` 的 SSE、工具调用和流式用量。每轮授权最多发送一次。为避免探测能力时重发私有输入，问答不发送 `response_format`，而是提示最终答案返回 JSON 对象，由问答业务层校验答案结构；网关错误、缺失用量或格式异常时不重发，也不切回旧客户端。

### 运行中停止模型外发与回退核对

- **先停止新的模型请求：** 在「管理 → AI 设置」关闭 AI 总开关或对应功能；只撤销某个项目的外发许可时，从该项目关闭外发。Worker 在分批、问答续轮和允许的 JSON 模式兼容重试前复核权限；PI 与旧 QA 都不会重发已不可读或已被保留期清除的历史。项目外发关闭不等于撤销成员本地阅读权限。已经发出的 HTTP 请求无法撤回；禁止外发设定不保证远端销毁已收到的内容。
- **再应用环境开关：** 编辑环境文件不会改变已启动进程。要关闭 `AI_EXTERNAL_ENABLED` 或回退某个 PI 驱动，确认旧 Worker 已停止，按新环境重新创建；不要并行运行两套不同切换配置来重领同一作业。正常信号停机时固定队列停止领取，已领取任务可收尾；QA 接受取消。停机窗口应覆盖在途任务，而不能假定所有任务会立即退出。
- **强杀后的 AI 队列不同于 `job_runs`：** 已领取的 AI 作业保留原 `jobId/runId`，在失活超过 10 分钟后由正常 Worker 轮询回收为 `failed/interrupted`（固定任务批次活动会续期）。不会把它重新入队，应核对一次 `agent.job.interrupted` 审计和相关业务表。不要手工回拨生产数据库的时间或用另一引擎重放该行。仍需生成时，查明原因后走原入口发起新作业。
- **验收不看单个状态：** `agent_jobs.done` 可能对应 `agent_runs.skipped` 或 `partial`，不是模型成功；结合 `finished_at`、原因、用量、审计、业务表及 Worker 配置确认。QA 历史继续按当前读权限显示；本地无 PI 会话持久化并不证明模型网关不留存。

### 在服务器上运行评测

在获批的评测宿主机上，从已核对版本的仓库根目录执行。加载本次评测所用 Compose 项目的受保护环境，核对项目名、数据库和模型配置。真实评测是演练，AI 总开关和功能开关可以保持关闭。先按「外部模型配置」核对 `AI_EXTERNAL_ENABLED` 和真实数据锁，再确认样例涉及的项目均已获批并勾选「允许 AI 外部调用」。

使用 `eval` 构建目标。若镜像在另一台机器上从同一版本构建，将镜像归档送到受控宿主机，用 `docker load -i` 导入，把 `TEAMHUB_EVAL_IMAGE` 设为导入的镜像名和 tag，并跳过下方构建命令。

```bash
export COMPOSE_DISABLE_ENV_FILE=1
export TEAMHUB_EVAL_IMAGE="${TEAMHUB_EVAL_IMAGE:-teamhub-eval:local}"
docker build -f deploy/Dockerfile.api --target eval -t "$TEAMHUB_EVAL_IMAGE" .
```

先确认镜像可用，再准备评测目录。把样例目录和输出目录设为独立的宿主机绝对路径，权限为 `0700`，属主与镜像运行用户对应。样例按功能分目录，例如 `daily_summary`，JSON 文件权限设为 `0600`，由同一用户读取。

```bash
export TEAMHUB_EVAL_CASES_DIR="$PWD/data/evals/cases"
export TEAMHUB_EVAL_OUTPUT_DIR="$PWD/data/evals/output"
eval_uid=$(docker run --rm --network none --entrypoint id "$TEAMHUB_EVAL_IMAGE" -u)
eval_gid=$(docker run --rm --network none --entrypoint id "$TEAMHUB_EVAL_IMAGE" -g)
sudo install -d -m 0700 -o "${eval_uid:?}" -g "${eval_gid:?}" \
  "$TEAMHUB_EVAL_CASES_DIR" "$TEAMHUB_EVAL_CASES_DIR/daily_summary" "$TEAMHUB_EVAL_OUTPUT_DIR"
```

将获批的样例放进对应功能子目录。样例在容器内只读挂载到 `/app/data/evals-cases`，结果写入 `/app/data/evals`。先核对目标项目的数据库已就绪，再逐项运行。一次性容器可与 API、worker 同时运行。

```bash
dc=(docker compose -f deploy/compose.yml -p "${COMPOSE_PROJECT_NAME:?}" --profile tools)
"${dc[@]}" ps db api worker
"${dc[@]}" run --rm --no-deps --pull never eval \
  --feature daily_summary --real data/evals-cases/daily_summary
```

运行结束后会打印容器内的 `sheet.md` 路径。到宿主机输出目录下的对应运行目录，逐例复核 `<id>.json` 与同目录的 `<id>.sources.json`，在 `sheet.md` 填写人工标注。对照表只含别名、ID、类型和短标签，不含日报正文。以本次运行的实际目录名替换下方占位值，检查是否达到切换清单的评测要求。

```bash
eval_run='<本次输出目录名>'
"${dc[@]}" run --rm --no-deps --pull never eval \
  --check-sheet "data/evals/$eval_run/sheet.md"
```

验收凭据按批准范围归档。先核对本次运行目录及镜像 tag。

```bash
sudo ls -ld -- "${TEAMHUB_EVAL_OUTPUT_DIR:?}/${eval_run:?}/sheet.md"
docker image inspect --format '{{.RepoTags}}' "${TEAMHUB_EVAL_IMAGE:?}"
```

核对后删除无需继续保留的输出。多项评测共用一个镜像时，全部完成后再删除镜像。

```bash
sudo rm -r -- "${TEAMHUB_EVAL_OUTPUT_DIR:?}/${eval_run:?}"
docker image rm "${TEAMHUB_EVAL_IMAGE:?}"
```

### 网络、HTTPS 与健康检查

默认只有 web 发布 TCP 80、443，数据库、API、worker 不发布任何宿主机端口。
Caddy 自动签发 HTTPS，`/api/*` 去掉 `/api` 前缀后代理至 API，其余请求托管静态前端并支持前端路由。
Cookie 固定 `Secure`，正式环境必须使用 HTTPS。
`localhost` 使用 Caddy 本地 CA，浏览器需信任该 CA；验证脚本仅对本机使用 `curl --insecure`。
直接读取 `GET /api/health` 应得到 `{"status":"ok"}`，数据库不可用时返回 503，
响应不包含连接串或错误详情。

API 只信任 Caddy 的固定 IPv4 地址，默认 `172.30.22.2/32`。
Caddy 覆盖传入的 `X-Forwarded-For` 为实际对端地址，避免客户端伪造左侧地址。
`proxy` 网络默认 `172.30.22.0/28`，数据库所在的 `backend` 网络为内部网络。
worker 另接 `ai_egress` 网络访问获批的模型服务。外部模型调用仍由 AI 护栏控制。
API 固定使用独立地址，默认 `172.30.22.3`，避免自动分配占用 Caddy 地址。
如网段冲突，一并设置 `PROXY_SUBNET`、`CADDY_PROXY_IP` 与 `API_PROXY_IP`；
不要将 `TRUSTED_PROXY_CIDRS` 改为信任所有地址。
默认模式假定客户端直接访问 Caddy。宿主 nginx 的配置见下一节；更改代理链后须重新验证登录限速。
Docker Desktop 的宿主机端口转发可能把浏览器地址折叠为虚拟网关地址；真实公网主机上仍需检查入口访问日志。

本地端口冲突时可设置 `WEB_BIND=127.0.0.1`、`WEB_HTTP_PORT`、`WEB_HTTPS_PORT`。
这些覆盖不改变 Compose 默认的 80、443，不要修改开发库的 54329 端口。

### 部署在宿主 nginx 之后

宿主 nginx 终止 TLS，通过 Linux 文件系统上的 Unix 套接字向 Caddy 转发 HTTP。上游模式的 web 容器不发布端口。Caddy 只监听 `/run/teamhub/caddy.sock`，只信任从这个套接字收到的 `X-Forwarded-For`，从右侧解析客户端地址后覆盖成单一 IP 发给 API。API 继续只信任 `CADDY_PROXY_IP/32`，浏览器继续使用 HTTPS 和 `Secure` Cookie。

**启动前准备目录。** 在宿主查询正在运行的 nginx worker 的有效用户和主组，常见用户为 `www-data`。以下命令要求所有 worker 使用同一组非 root 身份。每个实例（包括恢复或并行项目）使用各自独立、重启后仍存在的宿主目录。父目录由 root 管理，确保 nginx 能遍历父目录。以下示例用 Compose 项目名区分目录。

用 `systemctl show nginx -p ExecStart -p MainPID` 核对宿主服务的启动参数和主进程 PID。用 `sudo nginx -T` 查看宿主加载的配置并查找 `pid` 指令，若服务指定了配置或前缀则沿用相同参数。没有显式配置时，用 `nginx -V 2>&1` 核对编译时的 `--pid-path`。将下方示例的 `nginx_pid_file` 改为核实的路径，确认文件内 PID 对应宿主 nginx 主进程。只在该主进程的直接子进程中筛选 worker。

```bash
set -euo pipefail
nginx_pid_file=/run/nginx.pid
nginx_pid=$(cat -- "$nginx_pid_file")
[[ "$nginx_pid" =~ ^[1-9][0-9]*$ ]] || { echo '请核实宿主 nginx 主进程 PID' >&2; exit 1; }
workers=$(ps -o euid=,egid=,args= --ppid "$nginx_pid" | awk '$3=="nginx:" && $4=="worker" && $5=="process" {print $1, $2}' | sort -u)
[[ "$workers" =~ ^([1-9][0-9]*)[[:blank:]]([1-9][0-9]*)$ ]] || { echo '请核实 nginx worker 的 UID/GID'; exit 1; }
worker_uid=${BASH_REMATCH[1]}
export TEAMHUB_NGINX_GID=${BASH_REMATCH[2]}
getent passwd "$worker_uid" | cut -d: -f1,3
getent group "$TEAMHUB_NGINX_GID" | cut -d: -f1,3,4
export TEAMHUB_WEB_MODE=upstream TEAMHUB_DOMAIN=teamhub.example.test
export TEAMHUB_SOCKET_DIR="/var/lib/teamhub-nginx/${COMPOSE_PROJECT_NAME:?}"
sudo install -d -o root -g "$TEAMHUB_NGINX_GID" -m 0750 -- "$TEAMHUB_SOCKET_DIR"
```

将以上四个 `TEAMHUB_*` 环境变量的实际值写入本站运维环境文件。`TEAMHUB_SOCKET_DIR` 使用宿主绝对路径，`TEAMHUB_NGINX_GID` 使用数字 GID。按首次启动流程迁移并启动服务。Compose 将现有目录绑定到 web 内的 `/run/teamhub`。目录缺失、未挂载或容器看到的属主、属组、模式与 `0:<worker GID>:0750` 不符时，web 启动失败。Caddy 以该主组创建 `root:<worker GID> 0660` 的套接字，无需启动后再改权限。

每个运行中的 web 独占其目录。若启动报 `socket already in use`，核对项目和 `TEAMHUB_SOCKET_DIR`，保留在线套接字。上次异常退出留下的套接字经探测确认连接被拒后会自动清理；探测超时或原因不明时，web 会停止启动。

```bash
dc=(docker compose -f deploy/compose.yml -p "${COMPOSE_PROJECT_NAME:?}")
# 从宿主核实目录、套接字和端口。两行权限应为 750、660，docker port 输出应为空。
sudo stat -c '%u:%g %a %F %n' "$TEAMHUB_SOCKET_DIR" "$TEAMHUB_SOCKET_DIR/caddy.sock"
docker port "$("${dc[@]}" ps -q web)"
```

**宿主 nginx 配置。** 将示例域名、证书和套接字路径替换为本站值，`proxy_pass` 中使用宿主路径。`X-Forwarded-For` 由 nginx 用连接对端地址覆盖。`client_max_body_size 64k` 与当前 API 请求体上限一致，附件由导入命令归档，HTTP 下载响应不受此限制。

```nginx
server {
    listen 80;
    server_name teamhub.example.test;
    return 308 https://teamhub.example.test$request_uri;
}

server {
    listen 443 ssl;
    server_name teamhub.example.test;
    ssl_certificate     /etc/letsencrypt/live/teamhub.example.test/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/teamhub.example.test/privkey.pem;
    client_max_body_size 64k;

    location / {
        proxy_pass http://unix:/var/lib/teamhub-nginx/teamhub-live/caddy.sock:;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_connect_timeout 5s;
        proxy_send_timeout 60s;
        proxy_read_timeout 60s;
    }
}
```

**开放入口前验收。** 在宿主选择一个非 root、也不属于 nginx worker 组的普通账号。先确认上一步所列套接字已经存在，再以该账号直连。要求目录不可遍历，curl 因权限不足退出（状态 7），不能收到 HTTP 响应。使用 `-v` 可查看连接诊断。

```bash
probe_user=nobody
[[ "$(id -u "$probe_user")" != 0 && " $(id -G "$probe_user") " != *" $TEAMHUB_NGINX_GID "* ]]
sudo -u "$probe_user" -- test ! -x "$TEAMHUB_SOCKET_DIR"
rc=0
sudo -u "$probe_user" -- curl --noproxy '*' -sv --unix-socket "$TEAMHUB_SOCKET_DIR/caddy.sock" \
  -H 'X-Forwarded-For: 203.0.113.9' "http://${TEAMHUB_DOMAIN}/api/health" || rc=$?
[[ "$rc" == 7 ]] || { echo "套接字访问未按预期被拒绝，curl=$rc"; exit 1; }
```

从两个获准验收的独立公网出口 A、B 分别执行以下 HTTPS 请求。两边都应返回 `{"status":"ok"}`。在宿主按时间对照 nginx 访问日志中的 `$remote_addr` 和 API 请求日志中的 `req.remoteAddress`，两处都应分别等于 A、B 的真实出口地址。

```bash
# 分别在 A、B 执行
curl --noproxy '*' --fail --show-error https://teamhub.example.test/api/health
# 在宿主执行，nginx 日志路径以本站配置为准
tail -n 50 /var/log/nginx/access.log
"${dc[@]}" logs --since 5m api | grep -F '"url":"/health"'
```

在 A、B 的 Bash 中分别定义下面的请求。选空闲的 10 分钟限速窗口，避开团队共用的办公出口。只在 A 循环 31 次，前 30 次应为 401，第 31 次应为 429 且带有 `Retry-After`。随即在 B 用同一虚构账号请求一次，应仍为 401。全部通过后才开放业务入口，上线后以同样方法复核。

```bash
login_probe() {
  curl --noproxy '*' -sS -D - -o /dev/null \
    -H 'Content-Type: application/json' -H 'X-TeamHub-CSRF: 1' \
    --data '{"loginName":"fictional-missing-user","password":"fictional-invalid"}' \
    https://teamhub.example.test/api/trpc/auth.login | grep -Ei '^(HTTP/|Retry-After:)'
}
# 仅在出口 A 执行
for attempt in {1..31}; do login_probe; done
# 然后仅在出口 B 执行
login_probe
```

**残余风险。** 宿主 root 和 nginx worker 可以直接连接套接字并提供转发头。拥有同一 GID 的其他进程也有这项权限，应将该组专用于受信进程，并确认目录没有向其他账号授权的 ACL。若 Docker 使用用户命名空间映射，以上线前在宿主和容器两侧核实的 UID/GID 及两条路径的实测结果为准。

## 加密备份与 30 天保留

通过 SSH 执行备份或恢复时，避免用 `ssh teamhub.example.test 'bash -s' <<EOF` 将脚本和后续命令放进同一个 heredoc。读取标准输入的命令可能吞掉后续行。先将脚本或命令保存为宿主文件，再以 `</dev/null` 运行。两个脚本均关闭继承的标准输入，调用 Compose 的 `exec`、`run` 时使用 `-T`，恢复命令需要的 SQL 和归档由各自的重定向提供。

```bash
bash deploy/backup.sh </dev/null
```

脚本要求 API、worker 正在运行，先停止它们形成无写入的维护窗口，再以数据库 owner 执行
`pg_dump -Fc`，将数据库转储和整个附件卷打包，以 GnuPG AES256 对称加密。
口令经环境变量或文件读取，通过独立文件描述符传给 GnuPG，不出现在命令参数或 Git 中。
只有完整加密成功后才生成最终的 `teamhub-UTC时间-随机数.tar.gpg`，
删除备份目录中同类、超过 30 天的加密文件；失败不会产生可误用的最终备份文件。
退出时重启本次停止的 API、worker。明文临时文件权限受 `umask 077` 保护并在退出时清理。
备份窗口内网页的写入暂不可用，应提前通知成员并安排维护时间。
进程被 SIGKILL 或机器断电时 shell 无法执行清理；重启后检查受保护临时目录和服务状态。

建议每天在工作时间外运行，监控退出码，备份文件和口令分别保管，并保留异地加密副本。
本任务不配置系统定时任务或外部存储。

## 恢复到指定备份点

这是整库、整附件卷的备份点恢复；没有配置 WAL 归档，不支持任意秒级 PITR。
选择不晚于目标时间的那个 UTC 时间戳备份，完整指定文件。恢复前停止该目标项目的 API、worker。目标数据库必须没有用户表，附件卷必须为空；
脚本会拒绝覆盖已有数据，也不会删除目标卷。
优先在新的独立项目和空卷恢复，原实例及备份保留至人工核对通过。
新项目的代理网段、IP、绑定端口也必须独立，避免与旧项目冲突。

**上游模式先核对套接字目录。** 加载恢复项目自己的运维环境文件，设置独立的 `TEAMHUB_SOCKET_DIR`。在宿主执行以下检查，再设置恢复目录权限、启动恢复项目的 web。`live_project` 替换为当前承接流量的项目名。旧目录取自在线 web 的实际绑定挂载；比较设备号和 inode，可以识别指向同一目录的符号链接或绑定挂载别名。任一检查失败就停止，保留在线实例和当前 nginx 配置。

```bash
set -euo pipefail
live_project=teamhub-live
[[ "${COMPOSE_PROJECT_NAME:?}" != "$live_project" && "${TEAMHUB_WEB_MODE:?}" == upstream ]]
live_web=$(docker ps -q --filter "label=com.docker.compose.project=$live_project" --filter label=com.docker.compose.service=web)
live_dir=$(docker inspect --format '{{range .Mounts}}{{if and (eq .Type "bind") (eq .Destination "/run/teamhub")}}{{.Source}}{{end}}{{end}}' "$live_web")
[[ "$live_dir" == /* && "${TEAMHUB_SOCKET_DIR:?}" == /* ]]
live_dir=$(sudo realpath -e -- "$live_dir")
sudo mkdir -p -- "$TEAMHUB_SOCKET_DIR"
restore_dir=$(sudo realpath -e -- "$TEAMHUB_SOCKET_DIR")
live_id=$(sudo stat -Lc '%d:%i' -- "$live_dir")
restore_id=$(sudo stat -Lc '%d:%i' -- "$restore_dir")
printf '在线目录 %s (%s)；恢复目录 %s (%s)\n' "$live_dir" "$live_id" "$restore_dir" "$restore_id"
[[ "$live_id" != "$restore_id" ]] || { echo '两个项目指向同一目录，请更正恢复环境文件'; exit 1; }
sudo install -d -o root -g "${TEAMHUB_NGINX_GID:?}" -m 0750 -- "$restore_dir"
```

在恢复项目的环境中执行：

```bash
bash deploy/restore.sh "$BACKUP_DIR/teamhub-选定UTC时间-随机数.tar.gpg" </dev/null
docker compose -f deploy/compose.yml -p "$COMPOSE_PROJECT_NAME" up -d --wait api worker web
```

脚本先完整解密并验证 GnuPG 完整性，再检查目标并恢复数据库、附件；
脚本在恢复表权限前准备 `teamhub_app` 和 `teamhub_agent` 两个集群角色，再使用当前环境重设两者的密码并执行后续迁移。
恢复使用的镜像必须与备份版本兼容，保留当次镜像及代码版本。
中途失败不要启动 API/worker；保留错误记录，在另一个空目标中重试，避免对半恢复库重复执行。
核对记录、审计、管理员登录、附件下载、健康检查以及后台任务后，才允许入口切换。

**验收及显式切换。** 验收期间宿主 nginx 的 `proxy_pass` 始终指向在线套接字。按上文“启动前准备目录”的方法重新核实宿主 nginx 的 PID 文件路径，读取当前 worker 的有效 UID 和主 GID，以该身份经宿主路径请求恢复实例的 `/api/health`。探测清除附加组，以验证这组 UID/GID 能遍历每一级父目录并连接套接字。只有收到 HTTP 200 和 `{"status":"ok"}` 才继续核对恢复数据；身份不明确、连接失败或响应不符时，保留旧 `proxy_pass`，停止切换。最后的公网请求核对仍在线的旧入口。

```bash
set -euo pipefail
nginx_pid_file=/run/nginx.pid
nginx_pid=$(cat -- "$nginx_pid_file")
[[ "$nginx_pid" =~ ^[1-9][0-9]*$ ]] || { echo '请核实宿主 nginx 主进程 PID' >&2; exit 1; }
workers=$(ps -o euid=,egid=,args= --ppid "$nginx_pid" | awk '$3=="nginx:" && $4=="worker" && $5=="process" {print $1, $2}' | sort -u)
[[ "$workers" =~ ^([1-9][0-9]*)[[:blank:]]([1-9][0-9]*)$ ]] || { echo '无法确认唯一的非 root worker 身份，停止切换' >&2; exit 1; }
worker_uid=${BASH_REMATCH[1]}
worker_gid=${BASH_REMATCH[2]}
if ! health=$(sudo setpriv --reuid="$worker_uid" --regid="$worker_gid" --clear-groups -- \
  curl -q --noproxy '*' --fail --silent --show-error --max-time 10 \
    --unix-socket "$restore_dir/caddy.sock" --write-out '\n%{http_code}' "http://${TEAMHUB_DOMAIN:?}/api/health") ||
   [[ "$health" != $'{"status":"ok"}\n200' ]]; then
  echo 'worker 身份探测恢复入口失败，保留旧 proxy_pass，停止切换' >&2
  exit 1
fi
curl --noproxy '*' --fail "https://$TEAMHUB_DOMAIN/api/health"
```

核对通过后，在约定的切换窗口暂停业务写入，核对备份点之后的变更已按恢复决定处理。保留两个实例。示例中的 `site_conf` 替换为该站点实际加载的专用配置文件，先保存原件，再仅替换 TeamHub 的 `proxy_pass`。配置检查成功后才 reload。用唯一的只读探测路径核对新连接进入的 API（预期 404），待旧连接排空后再恢复写入。

```bash
site_conf=/etc/nginx/sites-available/teamhub
saved_conf=$(sudo mktemp /var/backups/teamhub-nginx.XXXXXXXX)
sudo cp -- "$site_conf" "$saved_conf"
printf '回切备份：%s\n将 TeamHub 的 proxy_pass 改为 http://unix:%s/caddy.sock:;\n' "$saved_conf" "$restore_dir"
sudoedit "$site_conf"
sudo nginx -t
sudo systemctl reload nginx
curl --noproxy '*' --fail "https://$TEAMHUB_DOMAIN/api/health"
probe="/cutover-$(date +%s%N)"
curl --noproxy '*' -sS -o /dev/null -w '%{http_code}\n' "https://$TEAMHUB_DOMAIN/api$probe"
docker compose -f deploy/compose.yml -p "$COMPOSE_PROJECT_NAME" logs --since 1m api | grep -F "\"url\":\"$probe\""
```

若验收失败且新实例尚未接收业务写入，在同一变更窗口恢复保存的站点配置，检查后 reload，并确认新请求回到旧实例。若新实例已产生业务写入，先暂停写入并核对差异，再决定回切，避免丢失这些记录。

```bash
sudo cp -- "$saved_conf" "$site_conf"
sudo nginx -t
sudo systemctl reload nginx
curl --noproxy '*' --fail "https://$TEAMHUB_DOMAIN/api/health"
probe="/rollback-$(date +%s%N)"
curl --noproxy '*' -sS -o /dev/null -w '%{http_code}\n' "https://$TEAMHUB_DOMAIN/api$probe"
live_api=$(docker ps -q --filter "label=com.docker.compose.project=$live_project" --filter label=com.docker.compose.service=api)
docker logs --since 1m "$live_api" 2>&1 | grep -F "\"url\":\"$probe\""
```

### 本机破坏性恢复演练

```bash
bash deploy/verify-local.sh
```

固定使用 `teamhub-verify` 项目与其自身卷，域名固定 `localhost`；
默认仅绑定本机 18080、18443，代理网段为 `172.30.23.0/28`。
可以用 `VERIFY_HTTP_PORT`、`VERIFY_HTTPS_PORT`、`VERIFY_PROXY_SUBNET`、
`VERIFY_CADDY_PROXY_IP`、`VERIFY_API_PROXY_IP` 覆盖本机冲突的资源。
已有同名验证项目、镜像或构建器时拒绝启动，要求先人工核对，不自动接管遗留资源。
API 与 web 镜像串行构建，使用独立的 `teamhub-verify-builder`，
构建并发为 1，构建器限制为 2 核，
内存与含交换空间总内存均限制为 1.5 GiB；依赖下载并发为 2、子任务并发为 1，
构建阶段 Node 堆上限为 512 MiB。只有本地验证脚本构建 API 镜像时传入 `GOMEMLIMIT=768MiB` 与 `GOMAXPROCS=2`，给同一构建器中的 pnpm 和 BuildKit 留出内存。普通构建使用编译器默认值。
专用构建器读取并继承 Docker 当前的 HTTP/HTTPS/NO_PROXY 配置，
不修改宿主机或 Docker 的代理设置，也不将代理配置写入运行镜像。
构建器的直连名单也合并当前进程的 `NO_PROXY`；
如 Docker Hub 访问失败，可先将本机已缓存的官方 Node 24、Caddy 稳定版镜像
按其已核实摘要导出成 OCI layout，放在仓库外同一目录的 `node/`、`caddy/` 子目录中，
通过 `VERIFY_BASE_IMAGES_DIR` 指定该目录；构建器会从本地读取基础镜像，
API、web 仍重新构建。默认未指定时仍从官方仓库拉取。
这些输入由调用者管理，脚本不会删除。需要直连 npm 镜像时，仅为本次命令扩展 `NO_PROXY`，
不要更改系统代理。
验证镜像使用 `teamhub-verify-api:local`、`teamhub-verify-web:local`，
不覆盖默认的本地开发镜像。

演练构建镜像、执行迁移、启动完整容器、检查 HTTPS/静态文件/健康检查/端口，
并在备份前和恢复后检查 worker 使用 `teamhub_agent` 连接及其写权限。
通过真实登录、改密码、绑定二步验证和写记录的命令链创建虚构数据，并创建虚构附件。
随后加密备份，验证错误口令被拒绝，真正删除验证项目数据卷并确认卷不存在，
从备份重建并核对记录、附件，最后验证非空库拒绝重复恢复。
退出时清理该验证项目的容器、卷、镜像和专用构建器（含其中间缓存）；
不执行全局镜像或构建缓存清理，保留共享的官方基础镜像。
只有全部检查与清理都成功才在最后打印 `restore verified`。
不会操作 `deploy/compose.dev.yml` 的容器、数据库或卷。

上述脚本还使用本次构建的镜像运行 `deploy/tests/verify-upstream.sh`。随机独立项目使用 `172.30.24.0/28`，测试 nginx 与 web 共享 Linux 命名卷中的 Unix 套接字。验证覆盖缺失挂载、目录和套接字权限、非授权容器连接得到 `EACCES`、web 无发布端口、两个客户端的 API 日志与登录额度，以及经 nginx 获取健康状态、首页和 JavaScript。演练还检查未持锁的旧监听器、异常退出后的残留套接字，以及第二个 Compose 项目误用同一目录时启动被拒、原套接字仍服务原 API。脚本退出时清理本次创建的资源。

## worker 强杀后遗留的 running 任务

Task 17 暂无自动回收路径。进程被强杀时，`job_runs` 的 `running` 行不会自行恢复，
相同 `(job, run_key)` 会被唯一约束阻止再次领取；直接重启 worker 不足以解决。
管理员在「管理 → 定时任务 → 定时任务记录」点击「重跑」时，任务在 API 进程内执行，因此 API 被强杀也可能留下 `running` 行。

1. 在「管理 → 定时任务 → 定时任务记录」或通过以下只读 SQL 找出长时间运行的任务，对照容器状态和日志确认原执行进程（worker 或 API）已退出。
   不能只凭持续时间判断失效，不要把仍在执行的任务改为失败。

   ```sql
   SELECT id, job, run_key, status, started_at, version
   FROM job_runs WHERE status = 'running' ORDER BY started_at;
   ```

2. 在该实例的维护窗口先完成备份，再停止 worker。`backup.sh` 要求 API 和 worker 均在运行，
   并会在备份期间自行停止、结束时恢复它们；若原 worker 已退出，确认其退出后先启动 worker 以满足备份前置条件。
   备份成功后停止 worker，再次核实原任务执行进程确已退出，才执行人工修复。
   由管理员按下面的人工修复命令将单条确认失效的记录标为
   `failed` 并写审计。环境变量分别指定管理员 UUID、任务 UUID、查到的版本。
   此操作是人工修复，不是定时或启动时自动恢复。

   ```bash
   docker compose -f deploy/compose.yml -p "$COMPOSE_PROJECT_NAME" exec -T \
     -e RECOVERY_ADMIN_ID -e RECOVERY_JOB_ID -e RECOVERY_JOB_VERSION api node --input-type=module <<'JS'
   import { and, eq } from 'drizzle-orm';
   import { createDb } from './src/core/db.js';
   import { authorize } from './src/core/authz.js';
   import { runCommand } from './src/core/command.js';
   import { jobRuns } from './src/core/schema.js';
   const db = createDb(process.env.DATABASE_URL);
   try {
     const identity = await db.$client.query(
       "select r.role from user_roles r join users u on u.id=r.user_id where u.id=$1 and u.status='active'",
       [process.env.RECOVERY_ADMIN_ID]);
     const actor = { userId: process.env.RECOVERY_ADMIN_ID, roles: identity.rows.map(r => r.role) };
     const input = { id: process.env.RECOVERY_JOB_ID, version: Number(process.env.RECOVERY_JOB_VERSION) };
     await runCommand(db, { name: 'ops.recoverJob', actor, input }, async c => {
       const actingAs = await authorize(c.tx, actor, async () => null);
       const [before] = await c.tx.select().from(jobRuns).where(eq(jobRuns.id, input.id)).for('update');
       if (!before || before.status !== 'running' || before.version !== input.version)
         throw new Error('任务状态已变化，停止修复');
       const [after] = await c.tx.update(jobRuns).set({
         status: 'failed', error: '管理员确认原执行进程（worker 或 API）已退出，等待人工重跑',
         finishedAt: new Date(), updatedAt: new Date(), version: before.version + 1,
       }).where(and(eq(jobRuns.id, before.id), eq(jobRuns.version, before.version))).returning();
       await c.audit({ action: 'ops.recoverJob', objectType: 'job_run',
         objectId: before.id, actingAs, before, after });
     });
   } finally { await db.$client.end(); }
   JS
   ```

3. 检查已执行的副作用和去重记录，在「管理 → 定时任务 → 定时任务记录」对这条失败任务人工重跑，核对通知未重复。
   汇总重跑仍受工作日约束。确认成功后恢复 worker。
   不要删除 `job_runs`、命令回执或审计来绕过去重。

## OA 切换步骤

上线负责人按 [OA 切换清单](switchover.md) 逐项核对，保留评测、盘点、演练、导入和成员通知凭据，并在入口切换前取得业务负责人批准。

OA 导入按切换清单第 6 项使用一次性 `cli` 服务。它与 API 共用镜像、附件卷和应用账号的 `DATABASE_URL`，只接入数据库所在的 `backend` 网络。加载同一 Compose 项目的受保护环境后，设置 `OA_IMPORT_DIR` 为宿主机受控绝对目录，导出 `OA_IMPORT_ACTOR` 为获准的系统管理员标识，然后启动容器。

```bash
docker compose -f deploy/compose.yml -p "$COMPOSE_PROJECT_NAME" run --rm --no-deps \
  --pull never --volume "$OA_IMPORT_DIR:/run/oa-import:ro" \
  -e OA_IMPORT_ACTOR --entrypoint sh cli
```

用 `cli` 执行 dry-run 时，API 和 worker 可以继续运行。正式导入前，在批准的维护窗口内完成备份并停写，按切换清单核对目标库、文件和报告。

映射文件可省略 `isSynthetic` 或保留 `isSynthetic: false`。虚构数据须在导入命令中显式添加 `--synthetic`。旧映射若写有 `isSynthetic: true`，缺少 `--synthetic` 时导入会在写入前报错。

## 一次性任务重组

1. 在批准的维护窗口先暂停 API、worker 和定时 OA 导入，确认没有在途写入，再完成[加密备份](#加密备份与-30-天保留)并记录可恢复的备份点。这份停写后的备份就是重组的回退点；先备份再停写，会丢失两者之间提交的业务变更。
2. 加载目标实例的 Compose 环境。将执行表 `plan.json` 放在宿主机仓库外的受控目录，把该目录的绝对路径设为 `RESTRUCTURE_PLAN_DIR`，把获准的在职管理员登录名或用户 ID 设为 `RESTRUCTURE_ACTOR`。用 `cli` 服务只读挂载该目录并预检。

   预检前确认 `cli` 对应的镜像已在宿主机上且包含 `src/cli/restructure.js`，`--pull never` 只使用本机镜像。挂载为只读，使用宿主侧重定向把报告与执行表一起保存在受控目录。

   ```bash
   docker compose -f deploy/compose.yml -p "$COMPOSE_PROJECT_NAME" run --rm --no-deps -T \
     --pull never --volume "$RESTRUCTURE_PLAN_DIR:/run/restructure:ro" cli \
     node src/cli/restructure.js --plan /run/restructure/plan.json --actor "$RESTRUCTURE_ACTOR" --dry-run \
     > "$RESTRUCTURE_PLAN_DIR/report-dry-run.json"
   ```

3. 确认退出码为 0、报告的 `errors` 为空。逐项核对产品、项目和版本、负责人、添加成员、移动前后位置、随迁子项、归档取消和依赖，确认归档容器的子项已安排先移走，并查看各步骤的复核标记、项目引用删除条数和验收负责人通知。
4. 保持停写，使用同一份执行表正式执行。长时间执行放在 `tmux` 或 `screen` 会话内，防止 SSH 断开中断任务。

   ```bash
   docker compose -f deploy/compose.yml -p "$COMPOSE_PROJECT_NAME" run --rm --no-deps -T \
     --pull never --volume "$RESTRUCTURE_PLAN_DIR:/run/restructure:ro" cli \
     node src/cli/restructure.js --plan /run/restructure/plan.json --actor "$RESTRUCTURE_ACTOR" \
     > "$RESTRUCTURE_PLAN_DIR/report-execute-$(date -u +%Y%m%dT%H%M%SZ).json"
   ```

   正式执行会先重新预检，再逐步复核并执行。进度写到标准错误，最终 JSON 写到标准输出。`done` 统计本次执行中 `result` 为 `done` 的步骤数。预检时已满足、无需单独执行的条目计入 `skipped`。执行时发现已满足的步骤（例如成员此刻已存在）标为 `skipped`，也计入 `skipped`，不计入 `done`。执行表只加成员、不删成员。把已添加的成员从执行表里删掉再重跑不会撤销成员资格；页面目前没有移除成员的入口，加错的成员只能按备份恢复来撤销，所以正式执行前要在预检报告里逐条核对添加成员的步骤。执行步骤失败时退出码为 1，`failedAt` 包含从 1 开始的步骤编号、操作类型，以及可用的 SQLSTATE 和约束名。此前提交的步骤会保留。修正并重新预检后，使用同一流程继续执行；如果维护窗口内无法修复，保持停写，按[恢复到指定备份点](#恢复到指定备份点)恢复执行前的备份，验收通过后再开放访问。
5. 核对正式报告后恢复网页服务供验收，在页面抽查版本和项目、移动后的工作项和依赖、关联的日报、周计划和问题，以及「OA 历史归档 / 任务删除迁移」中工作项的取消状态。核对「需确认完成状态」的复核标记，需要时在页面上统一确认。页面上看不到成员名单，成员按正式报告里 `addMember` 步骤的项目或版本（`scope.label` 为名称，新建的没有 `scope.id`）和成员（`member.id`），只读查询 `scope_members` 关联 `scopes` 核对。

   恢复定时导入前，按 [OA 切换清单](switchover.md) 使用最新导出跑一次 `import-oa --dry-run`，在 `anomalies` 中确认挪过且仍在最新导出中的任务报 `local_modified`。同时只读核对最近一次导入批次的 `default_scope_id` 仍指向「OA 历史归档」，且没有新建的「OA 迁入」项目。全部核对通过后恢复日常访问、worker 和定时导入。

## 一次性历史日报改关联

1. 最终 OA 导入核对完成后，先做[加密备份](#加密备份与-30-天保留)，记录可恢复的备份点。改关联期间成员可以继续填写或修改日报，无需停写。
2. 加载目标实例的 Compose 环境，确认宿主机已有包含 `src/cli/relink-records.js` 的 `cli` 镜像。把已确认的执行表 `plan.json` 放在宿主机仓库外的受控目录，将其绝对路径设为 `RELINK_PLAN_DIR`，将获准的在职管理员登录名或用户 ID 设为 `RELINK_ACTOR`。只读挂载目录，从宿主机保存预检报告。

   ```bash
   docker compose -f deploy/compose.yml -p "$COMPOSE_PROJECT_NAME" run --rm --no-deps -T \
     --pull never --volume "$RELINK_PLAN_DIR:/run/relink:ro" cli \
     node src/cli/relink-records.js --plan /run/relink/plan.json --actor "$RELINK_ACTOR" --dry-run \
     > "$RELINK_PLAN_DIR/report-dry-run.json"
   ```

3. 确认退出码为 0、`errors` 为空。与本机演练的预检报告按 `oaReportId` 逐行比对 `result`，并核对 `counts` 中各结果的条数。指向重组新建工作项的 `targetId` 在两边不同属正常，指向 OA 任务的 `targetId` 应一致。`link` 会改挂，`already` 已在目标上，`drifted` 表示版本或现关联已改变，`would_create_issue` 表示保存会新登记问题。后三类都会跳过。出现解析错误时整份表都不会执行，按报告列出的日报与候选 ID 核对、修正执行表，再做预检。
4. 取得用户对正式执行的确认后，在 `tmux` 或 `screen` 会话中加载同一环境，使用同一份执行表执行并保存报告。逐行复核与写入之间仍有短暂空档，执行期间请勿在页面上取消目标任务、调整操作者的角色或为其办理离职。

   ```bash
   docker compose -f deploy/compose.yml -p "$COMPOSE_PROJECT_NAME" run --rm --no-deps -T \
     --pull never --volume "$RELINK_PLAN_DIR:/run/relink:ro" cli \
     node src/cli/relink-records.js --plan /run/relink/plan.json --actor "$RELINK_ACTOR" \
     > "$RELINK_PLAN_DIR/report-execute-$(date -u +%Y%m%dT%H%M%SZ).json"
   ```

5. 核对退出码和正式报告。命令会重新预检，逐条执行。成员同时修改的日报可能在预检时报 `drifted`，也可能在执行时记为 `failed`，错误码为 `STALE_VERSION`。目标已取消或已不存在时仅该行失败，其余行继续执行。若操作者失去在职管理员身份，命令停止改挂，只将尚未执行的 `link` 行记为 `failed`，错误码为 `INACCESSIBLE`。预检时为 `already`、`drifted`、`would_create_issue` 的行保留原结果，此前已提交的改挂保留。出现任何 `failed` 时退出码为 1。重新核对有变化的行及成员的修改，再决定是否更新执行表。用原表重跑时，已改挂的行报 `already`。最后在页面抽查几条日报的目标工作项、作者和正文；这些改动的审计操作者就是 `RELINK_ACTOR` 指定的管理员，报告里不另记。

纠正或撤回已改挂的日报时，只把需要处理的行写入一份新的执行表。`expectedVersion` 填核对时的日报版本，`expected` 填当时的现关联，`target` 填要挂到的工作项。两者都可以用 `{ "oaTaskId": "…" }` 指定 OA 任务，或用 `scope` 和从顶层到该工作项的标题数组 `path` 指定位置。撤回到原 OA 任务时，`expected` 写当前工作项的位置，`target` 写原 OA 任务的 `oaTaskId`。用同一命令对新表做 dry-run，核对报告并取得用户确认后再正式执行。
