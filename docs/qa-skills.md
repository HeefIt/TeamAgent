# TeamHub 问答 Skill：客户端对接与开发者维护

当前提供 5 个独立启停的只读 Skill：项目周会提纲、项目进展回顾、风险线索汇总、能力反查和资产查找。下列样例为 tRPC 客户端看到的业务数据，不是新增 REST URL；示例 UUID 和项目均为虚构。

## 客户端只需要三步

1. **列出可选 Skill**：登录后查询 `qa.skills`，无入参。以下是五项都启用时的返回。QA 或 PI 未开启、未启用任何 Skill 时返回 `{"items":[]}`。没有启用的项不列出；「普通问答」是清空选择，不在列表里。此目录只是 API 当前配置，不保证 Worker 可用，也不授予项目读取权。

   ```json
   {"items":[
     {"id":"weekly-meeting","label":"项目周会提纲","description":"按项目和日期整理有日报引用的周会提纲","command":"/skill weekly-meeting"},
     {"id":"project-progress","label":"项目进展回顾","description":"回顾指定期间的日报进展，区分当期变化与当前交付记录","command":"/skill project-progress"},
     {"id":"risk-clues","label":"风险线索汇总","description":"区分日报中的待核实阻碍和已登记事项，不登记风险或触发告警","command":"/skill risk-clues"},
     {"id":"capability-lookup","label":"能力反查","description":"按关键词查找有已确认能力记录的成员和适用范围","command":"/skill capability-lookup"},
     {"id":"asset-lookup","label":"资产查找","description":"查找可复用资产、适用场景和使用限制","command":"/skill asset-lookup"}
   ]}
   ```

2. **提交当前一题**：调用 `qa.ask`，首题可不传 `conversationId`，后续传上一步回执里的会话 ID。下面两种输入择一，不要发送两次。服务端会锁定该题的定义和版本。

   ```json
   {"skillId":"project-progress","text":"回顾沙棠项目 12 月 6 日至 12 日的进展"}
   ```
   ```json
   {"text":"/skill project-progress 回顾沙棠项目 12 月 6 日至 12 日的进展"}
   ```
   成功回执示例：`{"conversationId":"21111111-1111-4111-8111-111111111111","questionId":"32222222-2222-4222-8222-222222222222"}`。两种方式执行语义相同，但请求体不同；原样重试才复用相同幂等键。普通提问省略 `skillId`，不传 `null`；`text` 仍须非空，原始输入（含命令前缀）仍限 2000 个 Unicode 字符。若请求同时带命令和 `skillId`，两者须相同；周会旧别名仅在没有显式选择、且受理时已停用时才作为普通文本。

3. **展示结果**：原样轮询 `qa.status({conversationId})`，不存在活动题后读 `qa.conversation({id:conversationId})`。每题的 `skill` 是受理时的 `{id,version}` 或 `null`，与 `answer.kind` 分开：拿到回执不等于已有成功答案。按服务端返回的可见引用展示，不能根据问题或模型文字自行拼来源链接。发送成功清除本次待选值，下一条默认普通提问。目录变化不改写历史，也不会切换已经开始执行的问题。

**错误示例**（客户端错误属性节选）：`{"text":"/skill weekly-meeting 本周提纲","skillId":"project-progress"}` 返回 `{"message":"命令与所选技能不同，请只指定一个技能","data":{"code":"BAD_REQUEST","appCode":"VALIDATION"}}`，不会创建问题或 job。未知/禁用的显式技能、单发 `/skill`、项目进展命令缺正文也会被拒绝。相同用户有排队/运行中的问题时返回 `OPERATION_CONFLICT`，不替换那道题；同键不同请求体返回 `IDEMPOTENCY_CONFLICT`。已受理后 Worker 无对应版本或已停用时，读取到的是本题的失败答案，而不是一次新的 `qa.ask` 校验错误。

## 如何读懂三个查询类 Skill 的结果

- `risk-clues`：将日报线索和正式登记事项分开引用。不能凭相似措辞认定二者有关联，不能把本次整理当作已登记风险。
- `capability-lookup`：仅允许 `knowledge.search`。普通反查可以返回简要匹配但无档案读取权时，本 Skill 不将这些不可引用的匹配送给模型。没有返回结果不等于团队中没人有该能力。
- `asset-lookup`：仅允许 `knowledge.list` 和 `knowledge.get`。按返回的资产引用查看详情，注意区分使用限制和已验证范围。

三项均要求问题正文。`tools/knowledgeArgs.ts` 提供普通 QA 与受限模式共用的参数定义；`QaSkill.toolLimits` 的描述和参数用于生成模型规格，执行时检查同一受限 schema 和原工具 schema，再按原业务权限查询。普通问答保留原工具范围。技能开关、按题工具范围和数据读取权限是三个不同的判断。

## 开发者如何增删 Skill

- **新增**：在 `apps/api/src/modules/qa/skills/` 加 `QaSkill` 定义：稳定 ID、版本、中文展示信息、独立且默认关闭的开关、只读工具子集和系统提示。不要为新项增加 `/<id>` 别名；标准命令由注册表生成。把定义放入 `registry.ts` 的 `createSkillRegistry` 当前版本列表，不改 Worker 分支、数据库或前端列表。更新 `.env.example`、本机操作说明和测试环境清理项。
- **验收**：先测普通与显式调用、命令与按钮一致、权限/外发边界、可核实引用、无数据/未知版本，再启用。若限制的是某工具中的特定 action 而不只是工具名，须同时约束模型可见规格和实际执行端，不能只写在提示词里。
- **升级**：提示、默认问题或工具范围变化时增加版本号；当前版本用于新问题。仍在排队的旧版本放入 `createSkillRegistry(current, retained)` 的第二个参数，或先排空队列再切换。只下架某版本时不能让旧 Worker 误处理新题。
- **停用／移除**：本机 API 与 Worker 对齐对应开关并重启后，新目录不再显示该项。优先停用而不是删历史；永久移除定义前先排空该 Skill 的在途题。保留问题快照和历史答案，不修改原业务权限。暂不提供管理员在线上下架或上传可执行脚本。

开关及本机复跑命令见[本机只读 Skill](deploy.md#本机只读-skill项目进展回顾)。
