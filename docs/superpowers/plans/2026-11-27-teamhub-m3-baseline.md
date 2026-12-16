# TeamHub M3（计划可控）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal：** 在 M2 的基础上补齐 P0 的「计划可控」部分：项目和版本的基线、受基线控制的字段、多基线变更申请（影响范围、批准、下游确认、对外确认、生效）、基线批准代理、催办、原计划与实际的对比，以及 M2 留下的「调出基线」和条件变更后的重验决定；最后按规格走通 AT-19 全程。

**Architecture：** 新建 `baselines`、`delegations`、`changes` 三个模块，全部写操作走现有 `runCommand`。基线内容按设计 6.5 存成带 `schema` 版本号的完整 JSON 快照，条件靠引用条件版本 ID 固定。变更申请的每次修订不可变，决定和对外确认绑定修订；每次决定或登记对外确认后在同一事务里检查生效条件，生效时按 ID 顺序锁全部目标、重查基线版本，一次写完新基线、同步工作项和条件、结束同基线的其他待决申请。待办和催办沿用 M2 的「同一套查询、写通知的同一条语句里重新核对」写法。

**Tech Stack：** 同 M1 计划。不引入新依赖。

**Spec：**
- 规格 `docs/requirements/TeamHub_产品需求规格说明书_V0.9.md`：2.1「基线」、2.5、3.2 第 8–10 条、FR-01 第 9 条、FR-03 全部、FR-04 第 6 条、FR-14 P0 第 1、2、5、6 条、FR-17 成果修订规则第 3 条和「项目交付完成」、FR-20、NFR-04 商务资料、第十章「催办间隔」「基线批准代理」、AT-10、AT-13、AT-19、AT-20、AT-21、AT-22 第 3 项后半
- 技术设计 `docs/superpowers/specs/2026-11-01-teamhub-p0-design.md`：5.1–5.5、6.5、7.1–7.3、7.7、第 9 节、第 11 节、第 15 节 M3 行
- 业务规则以规格为准；设计和已做的东西对不上的地方见下方「按推荐定、待审」A 组。

**前提：** M2 已完成（分支 `feat/m2` HEAD e629432，计划 `docs/superpowers/plans/2026-11-26-teamhub-m2-delivery.md`）。名称以现有代码为准；本计划写的名字和代码对不上时，以代码为准并在自报风险里说明。

## Global Constraints

- M1、MA、M2 计划的 Global Constraints 全部适用，M2 的「不做 M3」一条除外（中文界面；写操作经 `runCommand` 并写带前后值的审计；管理员放行只在 `authorize`，业务规则对管理员同样生效；无权限和不存在同为 `INACCESSIBLE`；不做项目级锁或项目级版本号；业务日期是 `YYYY-MM-DD`、按 Asia/Shanghai；不做按人排名；测试只用虚构数据和连接池）。
- **M2 定下的代码约定照用：** 新路由和新增的 UUID 字段用 `apps/api/src/core/uuid.ts` 的 `normalizedUuid`（规范为小写），现有接口已有字段保持 `z.uuid()`，服务端按值比较 ID；按角色显示的操作管理员也能看到和使用，审计记 `acting_as=admin`；同一对象的几种互斥操作每个按钮各用自己的幂等键，失败重试只重发原输入；存进记录的快照返回时按读者**当前**权限裁剪，库里原样保留；详情页各区块一起刷新、前端查询键用小写 ID；通知写入前核对收件人在职且可读；催办在写通知的同一条语句里重新核对；有修订、条件、关闭历史的工作项不能改类型；结项或取消的项目、版本不再接受写入（登记问题除外）。
- **加锁顺序：** 先按 ID 升序锁项目或版本行（`scopes/locks.ts` 的 `lockScopes`），再按 ID 升序锁工作项，最后锁本模块的行（申请、代理、重验等）；拿到业务行锁后不再补锁新的项目或版本。
- **只追加：** `baseline_versions`、`change_request_revisions`、`change_targets`、`change_downstream`、`change_decisions`、`external_confirmations` 建表后执行 `SELECT public.protect_append_only('public.<表名>')`；测试用 `teamhub_app` 直接 UPDATE、DELETE 要被拒绝。
- **迁移：** 有表结构改动的任务各建一个迁移文件，从 `0035` 起按任务顺序编号，沿用 `apps/api/migrations/` 现有写法和 `meta/_journal.json`。不改已有迁移。只在本地开发库和测试库执行。
- **商务资料（NFR-04、D-50）：** 基线和申请里的 `externalCommitments`、对外确认记录，只返回给对该项目或版本 `canReadBusiness` 的人（根负责人、有效代理、商务/市场、团队管理者、管理员），由接口去掉，不靠前端隐藏。审计里不写基线内容和申请内容本身，只写版本号、类型、哈希和对象 ID（内容在只追加表里）。
- **错误码：** 新增 `BASELINE_CONTROLLED`（HTTP 409），中文说明「这是正式基线内容，请通过变更申请修改」。替换 M1 留下的全部「正式基线内容请通过变更申请修改」占位（`INVALID_STATE`）。
- **不动 AI：** 不改任何 AI 提示词、AI 输入的组装和 AI 功能开关。`recordAssist/candidates.ts` 的 `canAddChild` 仍按「有无基线」计算（偏保守，不改）。
- **不做 P1：** 不做依赖网络图、AGENT 规划与完成审查、外部推送、NAS 读取。页面不出现这些入口，不显示占位内容。
- **界面文字（照抄）：** 基线「第 N 版」，类型「初始基线」「正式变更」「文字修正」；变更申请「待决」「已生效」「已拒绝」「已撤回」「基线已变化」；决定「批准」「拒绝」「不受影响」「要求纳入」；「申请人自批」；「涉及对外承诺」；对外确认形式「邮件」「聊天记录截图」「口头确认」；影响范围「须确认」「仅提示」；代理「生效中」「未开始」「已过期」「已结束」；重验「维持原结论」「按新条件重验」；未完成内容「已调出基线」；比较视图列名「原定（第 1 版）」「当前批准」「实际」。
- 树、变更申请表单、比较视图这类复杂页面只保证桌面可用（设计第 11 节）；工作中心的待办要适配手机。

## Review Focus

1. **同一基线上两个申请：** 先后生效时，后一个标「基线已变化」并结束、通知申请人、不再催办，它已有的批准不能带到新申请；两个申请的最后一个批准同时到达时，只有一个生效。测试在 Task 5。
2. **提交后情况变了：** 提交后才建立的依赖让新的项目或版本受影响；要纳入基线的工作项在待决期间被取消或移走。前者要追加下游确认、不生效；后者不生效并通知申请人修改。都不能悄悄生效。测试在 Task 5。
3. **人在待决期间变了：** 根负责人更换、代理过期或结束、代理人离职。待批准转给现任根负责人（查询得出），原负责人已作的批准保留，失效的代理不能再批准、不再收到待办和催办。测试在 Task 3、Task 5、Task 8。
4. **看不到对方的人：** 下游确认人和其他目标的批准人看得到申请的一般内容、看不到对方商务资料；与申请无关、又不能查看某目标的人，从申请、待办、通知、比较视图里都拿不到该目标的名称和内容。测试在 Task 4、Task 7。
5. **修改即重批与重复点击：** 修改申请后，旧修订上的批准、下游确认和对外确认都不计；同一按钮重复点击只记一次，另一人对同一方再决定返回「本方已处理」。测试在 Task 5。

## 按推荐定、待审

### A. 和设计或已做的东西有出入的（请重点看）

1. **基线是可选的，进行中的项目也能补确认。** 设计 7.1 写的是草稿确认基线时转为进行中；但 M1 起就有不经基线的「启用」（`scope.activate`），线上「OA 迁入」和重组建的项目、版本都已是进行中、没有基线。定为：草稿或进行中、且没有基线的项目或版本，根负责人都可以确认初始基线（草稿确认时同时转为进行中）；`scope.activate` 保留；没有基线的项目或版本照 M2 的规则直接改。
2. **M1 的粗占位换成精确的受控范围。** M1 在「有基线」时一律拦截新建、修改要求、取消和移动工作项（当时没有基线，从未生效）。M3 只拦基线内对象的受控字段（第 B6 条），任务级内容照常直接改（设计 7.1、规格第十一章第 8 条）。
3. **M2 的条件规则：** M2 定的「验收条件直接改、按版本追加」只对没有纳入基线的对象继续适用；基线内里程碑的必要条件、基线内交付物的条件、有基线的版本的发布条件，新增、修改、停用都走变更。
4. **交付完成的覆盖口径：** 有基线的项目按「当前基线内的项目交付物」判定（设计 7.7）；没有基线的仍按 M2 第 8 条（项目自己的全部未取消交付物）。
5. **对外确认记录只记文字，不上传附件。** 设计 6.5 有 `attachment_id`，但现在没有通用上传接口（只有导入批次的管理员下载），为此新开一个公网上传入口要另做安全设计。定为：记形式、确认人、确认日期、内容；截图和邮件在内容里写明出处。以后需要再加上传。
6. **重组工具不改。** `restructure/plan.ts` 对有基线的项目或版本仍拒绝新建和移入移出；它是切换前的一次性工具，偏保守不影响使用。

### B. 设计和规格没有写死、这份计划定下的

1. **初始基线的内容：** 确认时该项目或版本内全部未取消的里程碑和交付物，标题、日期、当前有效条件版本照当时取；里程碑必须已有计划日期。交付物归到最近的祖先里程碑（与 `acceptanceOwnerQuery` 同一口径），没有里程碑祖先的放在根级 `deliverables`（设计的 JSON 只有里程碑下的交付物，这里补上）。确认表单填对外承诺标记、`externalCommitments` 和关键资源承诺。
2. **基线内容另含 `acceptanceRequirements`**（M1 已把「主要验收要求」当作基线字段保护）。JSON 键用 camelCase，与 M2 的 JSON 一致。
3. **基线内交付物的归属里程碑必须是基线内的里程碑**；换归属走变更，变更的 `moves` 目标可以是同一项目或版本内的另一个父节点。
4. **基线内的里程碑和交付物不能直接取消**（设计没写）：先经变更移出基线，再取消。移出基线不会自动取消它（设计 7.2）。
5. **生效后，基线内每个工作项的有效条件就是草稿列出的那些：** 草稿里改了文字的追加新版本，新写的新建条件，没列出的停用（原因写申请编号）。
6. **受控字段：** 目标、范围、主要验收要求；基线内里程碑的标题、计划日期、对外承诺标记、类型；基线内交付物的标题、对外承诺标记、类型；第 B5 条的条件；取消基线内工作项；跨项目或版本移动含基线内工作项的子树；同项目内改父节点或改类型使基线内交付物换了所属里程碑。其余（任务级内容、新建工作项、状态、负责人、协作者、说明、计划开始、工时、资源需求、验收负责人）直接改。
7. **文字修正：** 只能改文字（目标、范围、主要验收要求、标题、条件文字、资源文字、对外承诺的文字和客户），不能改日期、标记、纳入哪些工作项、条件的条数；必须写原因；由根负责人操作；不引起完成复核和重验。
8. **影响范围：** 从改动、纳入、移出、移动的里程碑和交付物及其整棵子树出发，沿未取消的依赖向下游传递；落在其他项目或版本、又不是本次目标的「须确认」；只经项目引用关联的「仅提示」；移动导致失效的项目引用也列为「仅提示」。
9. **生效前重新计算下游：** 每次决定和登记对外确认时重算；新出现须确认的项目或版本，追加到本修订并通知其根负责人和代理，不作废已有批准，本次不生效。已列出的不因依赖取消而移除，对方确认「不受影响」即可。
10. **生效前重新校验内容：** 校验不过（如新纳入的工作项被取消或移走）就不生效，申请保持待决，通知申请人修改（每个修订只通知一次）；详情页列出原因。
11. **申请人：** 至少是一个目标的成员（`scope_members`）、根负责人或有效代理，并且能查看每一个目标；管理员照常放行。申请人看不到某目标的商务资料时，草稿里不带 `externalCommitments`，生效时沿用原值。
12. **决定：** 一方在同一修订上只记一次决定；批准后不能再拒绝（需要时由申请人撤回或修改）；「拒绝」「要求纳入」必须写意见；「要求纳入」后申请只能修改或撤回。批准人决定时可以勾选「涉及对外承诺」，不改变申请内容、不触发重批。
13. **谁能看申请：** 当事人（申请人；当前修订各目标和须确认下游的根负责人、有效代理）和能查看任一目标的人。每个目标：能看商务资料的人看全部；能查看该目标的人和当事人看一般内容；其他人连名称也不显示。受影响工作项按 M2 口径只露标题、负责人和状态。
14. **对外确认绑定修订**，修改申请后要重新登记；只有涉及对外承诺的申请能登记；由商务/市场或管理员登记。
15. **代理：** 按项目或版本指定，代理范围是该项目或版本的基线变更批准和下游确认，有效期间可以查看一般内容和商务资料（设计 5.2、NFR-04），不扩大工作记录的可见范围（设计 8.1 不变）。有效 = 未结束、今天在有效期内、委托人仍是现任根负责人、代理人在职。根负责人更换时该项目或版本的代理全部结束；代理人离职时其代理全部结束；根负责人离职但尚未更换时，代理继续有效。代理不能做文字修正、不能确认基线。
16. **冻结沿用 M2：** 已关闭或关闭申请中的里程碑的必要条件、已发布版本的发布条件，提交和修改申请时不能改（同 `assertConditionsEditable`）。生效不改写已关闭里程碑、已发布版本、已确认交付的记录（FR-03 第 12 条）。
17. **重验决定（FR-17 第 3 条）：** 正式变更改了某交付物的条件、且其最新修订已有验收结论时，给验收负责人生成待办；「维持原结论」须写原因；「按新条件重验」就是在最新修订上按当前条件记一条新验收记录。决定之前，原结论照常有效。提交了新修订后待办自然消失。只看交付物条件，里程碑必要条件由关闭清单处理（M2）。
18. **调出基线：** 项目的部分交付留下的未完成内容，可以列进变更申请，生效时标为「已调出基线」并记申请 ID（设计 6.6 的 `removed`、`removed_change_request_id`）。没有基线的项目没有这条路，只能后续交付「已履行」。
19. **有待决申请时，** 不能确认初始基线（补充）、不能文字修正（设计 7.1）。结项或取消的项目、版本不能做目标，也不能新建代理。
20. **通知：** 提交和修改时通知各目标、须确认下游的根负责人和有效代理，涉及对外承诺时通知在职的商务/市场；拒绝、基线已变化、内容需要修改时通知申请人；生效时通知申请人和各方根负责人；撤回不通知（自然停止催办）。
21. **催办：** 待批准、待下游确认、待登记对外确认、待决定重验四类，按现有 `reminder_interval_hours` 和工作时间，只提醒尚未处理的人；申请结束、代理失效后不再提醒。
22. **负责人视图：** 项目和版本负责人视图、团队管理者视图加「延期及变更」：本人负责范围内（团队管理者为全部）待决的申请和最近 30 天生效的申请（FR-20）。
23. **分支：** M3 在 `feat/m3` 上开发（从 `feat/m2` 拉出），M2 合入 main 之后再合入；main 有新提交时先合进 `feat/m2`，再合进 `feat/m3`。切换前收尾批次若加了迁移，M2、M3 的迁移顺延重新编号。重新编号时 `meta/_journal.json` 的 `when` 也要排到 main 最后一条之后（迁移器只执行 `when` 晚于库里最后一条的迁移，否则会静默跳过）；`tests/core/base-schema.test.ts` 已锁住 `idx` 连续、`when` 递增。

### C. 执行中定下的（2026-11-27，按推荐定、待审）

24. **交付物所属的最近里程碑已取消时，确认基线和提交草稿都返回 `VALIDATION`**，不跳过它去找更上层的里程碑（与验收负责人同一口径）。
25. **文字的比较规则：** 草稿里的文字与原值（已在基线里的取基线值，新纳入的取工作项或范围当前值）去掉首尾空格后相等就视为没改、保留原值；不等才按普通入口校验并写入。生效后快照里的标题与工作项标题逐字相同。写回看逐字是否不同，置完成复核只看规范化后是否不同。
26. **文字修正至少要有一处文字实际变化；资源行的顺序和条数属于结构**，在文字修正里不能改（变更申请里算一处改动）。
27. **变更申请的检查顺序：** 先查读者权限（能否查看各目标、是否当事人、商务字段权限），再校验内容，最后加锁；错误信息不因看不到的数据而不同。
28. **加锁：** 提交、修改、决定时，目标范围 `FOR UPDATE`、下游范围 `FOR KEY SHARE`，按 ID 升序一次加完；生效时锁完工作项后取建依赖用的全局事务锁 `dependencies`，在锁内做最后一次影响重算（与 `dependency.create` 同序）。锁后出现没锁到的新下游，命令返回 `OPERATION_CONFLICT`，重试即可。
29. **对外确认的「需要」** = 提交时的触发 ∪ 批准人勾选 ∪ 按当前工作项标记重算（待决期间新加的对外承诺标记也算）。对外确认正文只给对当前修订**全部目标**都能看商务资料的人，其他人只看到是否已登记和条数。
30. **新增过程 `changeRequest.applyIfReady`**：条件后来才满足（如撤掉了实时标记）时，当事人和管理员可以点「条件已满足，确认生效」，不写决定，只重跑生效判断。为此 `runCommand` 加了可选的 `shouldRecordReceipt`（默认行为不变）。
31. **商务登记通知按状态发**：任何一次操作发现需要对外确认、又还没登记，就给在职、能打开申请的商务/市场发一次（按修订去重）。
32. **「基线已变化」只结束与本次实际写了新基线版本的范围冲突的申请**；只共用一个没有基线的接收方不算冲突。
33. **自批只在「批准」且决定人是申请人时标记**；详情页每条决定显示决定人姓名和身份（根负责人、代理、管理员）。
34. **生效时同步到工作项、条件、范围的审计保留前后值**，原因附「变更申请 <ID>」（原有原因保留）；只有基线版本、申请、修订这类对象的审计写摘要。
35. **重验口径：** 比较「生效前该交付物实际有效的条件版本」和生效后的；首次纳入或跨范围移动时改了条件也会生成重验。交付完成的「有更新修订」「已交付修订结论不是通过」提示，对实际交付过的本项目交付物都检查（不论在不在基线里）。
36. **催办在写通知的同一语句里复核收件人此刻的资格**，对外确认还要复核读权和「是否仍需要」。「延期及变更」按当前修订的目标和须确认下游归属，不因范围已结项而消失；列表按创建时间倒序、复合游标分页。
37. **项目和版本的「范围」「主要验收要求」补了页面入口**：新建表单可填；详情页「编辑基本信息」在没有基线时可改，有基线时只提示用文字修正或变更申请（FR-02 第 2、8 条；M1 起后端有、页面没有）。
38. **取消项目或版本时，自动撤回以它为目标的待决变更申请并通知申请人；有待决申请时不能结项；已结项或取消的下游不再需要确认；取消或结项时结束该范围的代理。**（与用户 11-27「取消时自动撤回关闭申请」同一口径。）
39. **AT-20 第 4 项按名称规则检查全部已注册的写过程**（同时含删除或改写类动词和历史记录类对象的即失败），不维护全量名单。

**用户 2026-11-28 决定（按推荐）：**

40. **只涉及版本（或非对外项目）的对外承诺变更，原来没有商务人员能登记对外确认**（整体终审 I-2）：商务只能看对外项目，不是该版本成员时打不开申请、收不到待办和通知。改为：当前修订需要对外确认时，在职的商务/市场算该申请的当事人，能看该申请的一般内容和商务资料、能登记、收待办和通知；项目和版本本身的可见范围不扩大。
41. 与第 40 条一起修：下游范围结项后，详情页不再显示该方已作的确认（数据在，页面漏显）；对外确认通知的用例补两位商务收件人。M3 合入前必须修。

---

## 约定

同 M1、MA、M2 计划：测试代码块里的 `/* … */` 表示断言就是测试名和注释所述；页面放进 `AppLayout`，写操作用 `useCommand`，每次用户动作一个幂等键；项目或版本的区块放在 `ScopeDetailPage`，工作项的放在 `WorkItemDetailPage`，不新开导航入口；变更申请跨多个项目或版本，单独一个详情页（`#/change-requests/:id`，从项目页、待办和通知进入）。测试经 `tests/helpers/caller.ts` 的 `callerFor` 走真实路由和真实 PostgreSQL，工厂用 `tests/helpers/factory.ts`。

## 文件结构

```text
apps/api/src/modules/
  baselines/    content.ts schema.ts service.ts router.ts    内容与草稿的结构、确认、版本查看
                guards.ts diff.ts sync.ts                     受控字段、草稿比较、落地到工作项和条件
                compare.ts                                    原计划与实际对比
  delegations/  schema.ts rules.ts service.ts router.ts       基线批准代理
  changes/      schema.ts payload.ts impact.ts access.ts      申请、修订、校验、影响范围、读取裁剪
                service.ts decide.ts status.ts effect.ts router.ts
  center/changeTodos.ts                                       四类待办（也供催办）
  （改）scopes workitems conditions deliverables delivery org center jobs
apps/web/src/pages/
  scopes/   BaselinePanel.tsx DelegationPanel.tsx BaselineCompare.tsx ScopeHistory.tsx
  changes/  ChangeRequestForm.tsx BaselineDraftEditor.tsx ChangeRequestPage.tsx
apps/api/tests/{baselines,delegations,changes,m3}/
apps/web/e2e/m3-baseline.spec.ts
```

---

### Task 1: 基线内容与确认初始基线

**Review Focus：** 交付物按最近的祖先里程碑归组，没有的进根级；没有商务资料权限的人从任何读取接口都拿不到 `externalCommitments`。

**Files:**
- Create: `apps/api/src/modules/baselines/{content.ts,schema.ts,service.ts,router.ts}`、`apps/api/migrations/0035_baselines.sql`、`apps/web/src/pages/scopes/BaselinePanel.tsx`
- Modify: `apps/api/src/modules/scopes/schema.ts`（`current_baseline_version_id` 外键）、`apps/api/src/router.ts`、`apps/web/src/pages/scopes/ScopeDetailPage.tsx`
- Test: `apps/api/tests/baselines/confirm.test.ts`

**Interfaces:**
- Produces: 表 `baseline_versions`（设计 6.5：`scope_id`、`version_no`（同一范围内唯一）、`parent_version_id`、`content`、`content_hash`、`kind`：`initial`/`change`/`text_correction`、`change_request_id`（外键在 Task 4 加）、`reason`、`created_by`、`effective_at`），只追加；`scopes.current_baseline_version_id` 外键指向它。
- Produces（`content.ts`，Zod 和类型同名导出）：

```ts
type BaselineDeliverable = { workItemId: string; title: string; isExternalCommitment: boolean; conditionVersionIds: string[] };
type BaselineMilestone = { workItemId: string; title: string; targetDate: string; isExternalCommitment: boolean;
  requiredConditionVersionIds: string[]; deliverables: BaselineDeliverable[] };
type ExternalCommitment = { id: string; text: string; dueDate: string | null; customer: string };
type BaselineContent = { schema: 1; goal: string; scopeText: string; acceptanceRequirements: string;
  milestones: BaselineMilestone[]; deliverables: BaselineDeliverable[];          // 根级：没有里程碑祖先的交付物
  resources: { text: string; workItemId: string | null }[];
  releaseConditionVersionIds: string[];                                           // 只用于版本
  externalCommitments: ExternalCommitment[] };
// 草稿：变更申请和文字修正提交的内容，条件写文字而不是版本 ID
type ConditionDraft = { conditionId?: string; text: string };
type DeliverableDraft = { workItemId: string; title: string; isExternalCommitment: boolean; conditions: ConditionDraft[] };
type MilestoneDraft = { workItemId: string; title: string; targetDate: string; isExternalCommitment: boolean;
  requiredConditions: ConditionDraft[]; deliverables: DeliverableDraft[] };
type BaselineDraft = { goal: string; scopeText: string; acceptanceRequirements: string;
  milestones: MilestoneDraft[]; deliverables: DeliverableDraft[]; resources: { text: string; workItemId: string | null }[];
  releaseConditions: ConditionDraft[];
  externalCommitments?: { id?: string; text: string; dueDate: string | null; customer: string }[] }; // 省略 = 不变
// 读取视图：结构同 BaselineDraft，条件项为 ConditionView，externalCommitments 只对 canReadBusiness 的人存在
type ConditionView = { conditionId: string; versionId: string; versionNo: number; text: string };
function contentHash(content: BaselineContent): string;          // 用 core/command.ts 的 requestHash
function baselineItemIds(content: BaselineContent): { milestones: Set<string>; deliverables: Set<string> };
function draftFromContent(q: Queryable, content: BaselineContent): Promise<BaselineDraft>;
```

- Produces（`service.ts`）：

```ts
function currentBaseline(q: Queryable, scopeId: string): Promise<{ id: string; versionNo: number; content: BaselineContent } | null>;
function writeBaselineVersion(c: CommandContext, actingAs: ActingAs, input: { scopeId: string; content: BaselineContent;
  kind: 'initial' | 'change' | 'text_correction'; changeRequestId?: string; reason?: string }): Promise<{ id: string; versionNo: number }>;
  // version_no+1、parent、hash；更新 scopes 指针并 version+1；审计只记版本号、类型、哈希
```

- Produces 过程：`baseline.confirm({ scopeId, expectedVersion, externalItemIds: string[], externalCommitments: { text, dueDate, customer }[], resources: { text, workItemId }[] })`（根负责人）；`baseline.current({ scopeId })`、`baseline.versions({ scopeId })`、`baseline.version({ versionId })`（能查看该范围的人；返回版本信息和读取视图）。

- [ ] **Step 1: 写失败的测试**

```ts
test('the root owner confirms the initial baseline of a draft project and it becomes active', async () => { /* 第 1 版 kind=initial、parent 为空；current_baseline_version_id 指向它；status=active */ });
test('an active scope without a baseline can confirm one; a scope with a baseline cannot confirm again', async () => { /* 后者 INVALID_STATE */ });
test('the baseline holds every non-cancelled milestone and deliverable with current titles, dates and condition versions', async () => { /* 已取消的不纳入；隔着工作包的交付物归到最近的里程碑；没有里程碑祖先的进根级 deliverables；版本的发布条件进 releaseConditionVersionIds，项目没有 */ });
test('a milestone without a planned date blocks confirmation', async () => { /* VALIDATION */ });
test('external flags and commitments are recorded and synced to work items', async () => { /* externalItemIds 只能是本范围的里程碑或交付物，否则 VALIDATION；列出的 is_external_commitment=true，其余基线内工作项为 false */ });
test('only the root owner or an admin confirms', async () => { /* 成员 INACCESSIBLE；管理员 acting_as=admin */ });
test('readers without business access never see external commitments', async () => { /* 普通成员读 current、version 都没有 externalCommitments 键；商务/市场、团队管理者能看到 */ });
test('closed or cancelled scopes cannot confirm a baseline', async () => { /* INVALID_STATE */ });
test('baseline versions are append-only for teamhub_app', async () => { /* UPDATE、DELETE 被拒 */ });
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test baselines/` → FAIL。
- [ ] **Step 3: 实现** 表、迁移、内容结构、服务、路由。确认时锁项目或版本行再读工作项和条件。`BaselinePanel` 放在项目或版本详情页：没有基线时，根负责人和管理员看到「确认基线」表单（列出将纳入的里程碑和交付物，每行一个「对外承诺」勾选；对外承诺行：内容、日期、客户；资源承诺行）；有基线时显示「第 N 版」、类型、生效日期、内容（里程碑及日期、交付物、条件、资源、发布条件，能看商务资料的人另看到对外承诺），以及历次版本列表，点开看某一版。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test baselines/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: confirm initial baselines for projects and releases"`

---

### Task 2: 受控字段与文字修正

**Review Focus：** 只拦基线内对象的受控字段，同一项目里的任务和基线外工作项照常改；同项目内改父节点或改类型，只在基线内交付物换了所属里程碑时拦。

**Files:**
- Create: `apps/api/src/modules/baselines/{guards.ts,diff.ts,sync.ts}`
- Modify: `packages/shared/src/index.ts`（`ERROR_CODES` 加 `BASELINE_CONTROLLED`）、`apps/api/src/core/trpc.ts`（映射为 `CONFLICT`）、`apps/api/src/modules/scopes/service.ts`（`updateScope`）、`apps/api/src/modules/workitems/{service.ts,router.ts}`（`createItem`、`updateItem`、`cancelItem`、`moveItem` 去掉 M1 占位、接入守卫；`get`、`tree`、`scopeItems` 每项带 `inBaseline`）、`apps/api/src/modules/conditions/service.ts`（`create`、`change`）、`apps/api/src/modules/baselines/{service.ts,router.ts}`、`apps/web/src/lib/useCommand.ts`、`apps/web/src/pages/scopes/{WorkItemDialog.tsx,ConditionList.tsx,BaselinePanel.tsx}`
- Test: `apps/api/tests/baselines/guards.test.ts`、`apps/api/tests/baselines/text-correction.test.ts`

**Interfaces:**
- Consumes: Task 1 `currentBaseline`、`baselineItemIds`、`draftFromContent`、`writeBaselineVersion`。
- Produces：

```ts
// guards.ts：违反时抛 BASELINE_CONTROLLED；没有基线的范围一律放行
function assertNotBaselineControlled(q: Queryable, change:
  | { kind: 'scopeFields'; scopeId: string; fields: ('goal' | 'scopeText' | 'acceptanceRequirements')[] }
  | { kind: 'item'; workItemId: string; fields: ('title' | 'plannedDue' | 'isExternalCommitment' | 'type')[]; nextType?: string }
  | { kind: 'cancel'; workItemId: string }
  | { kind: 'move'; workItemId: string; toScopeId: string; toParentId: string | null }
  | { kind: 'condition'; target: { workItemId: string } | { releaseId: string } }): Promise<void>;
// diff.ts
type DraftDiff = { scopeFields: ('goal' | 'scopeText' | 'acceptanceRequirements')[]; added: string[]; removed: string[];
  changed: { workItemId: string; fields: ('title' | 'targetDate' | 'isExternalCommitment' | 'conditions' | 'grouping')[] }[];
  resources: boolean; releaseConditions: boolean; externalCommitments: boolean;
  textOnly: boolean };   // 只有文字变化：范围文字、标题、条件文字（条件 ID 集合不变）、资源文字、对外承诺的文字和客户
function diffDrafts(base: BaselineDraft | null, next: BaselineDraft | null): DraftDiff;
// sync.ts
function resolveDraft(c: CommandContext, actingAs: ActingAs, scopeId: string, draft: BaselineDraft,
  base: BaselineContent | null, reason: string): Promise<BaselineContent>;  // 第 B5 条；externalCommitments 省略时沿用 base，新行分配 UUID
function syncBaseline(c: CommandContext, actingAs: ActingAs, scopeId: string, before: BaselineContent | null,
  after: BaselineContent, options: { reason: string; recheckDone: boolean }): Promise<void>;
  // 同步范围文字、里程碑标题/日期/标记、交付物标题/标记，写 workItem.update、scope.update 审计（reason）；
  // recheckDone 时已完成工作项的标题、标记、条件变了置 needs_recheck；里程碑日期推后调用 onUpstreamDelayed
```

- Produces 过程：`baseline.correctText({ scopeId, expectedBaselineVersionId, draft, reason })`（根负责人）。

- [ ] **Step 1: 写失败的测试**

```ts
// guards.test.ts
test('goal, scope text and acceptance requirements are controlled once a baseline exists', async () => { /* BASELINE_CONTROLLED；名称、优先级、计划结束、客户信息照常改；没有基线时都能改 */ });
test('BASELINE_CONTROLLED is a CONFLICT with the Chinese message', async () => { /* tRPC code CONFLICT、appCode BASELINE_CONTROLLED */ });
test('baseline milestone title, date, external flag and type are controlled; owner, description, status, start and collaborators are not', async () => { /* … */ });
test('tasks and items outside the baseline stay creatable, editable and cancellable in a baselined scope', async () => { /* M1 占位已去掉 */ });
test('baseline milestones and deliverables cannot be cancelled directly', async () => { /* BASELINE_CONTROLLED */ });
test('moving a subtree with a baseline item to another scope is controlled; a subtree without one moves freely', async () => { /* 移入有基线的范围也放行 */ });
test('reparenting inside the scope is controlled only when a baseline deliverable would change its milestone', async () => { /* 换到另一里程碑下 → 拦；同一里程碑下换工作包 → 放行；把装着基线内交付物的工作包改成里程碑 → 拦 */ });
test('conditions of baseline items and release conditions of a baselined release are controlled', async () => { /* create、revise、deactivate 都拦；同一范围里基线外交付物的条件照常改 */ });
test('the rules bind the admin too', async () => { /* 管理员同样 BASELINE_CONTROLLED */ });
test('item reads report inBaseline', async () => { /* get、tree、scopeItems */ });
// text-correction.test.ts
test('the root owner corrects wording with a reason and gets a text_correction version', async () => { /* 原因必填；目标、标题、条件文字；工作项标题同步；条件追加新版本、旧版本保留；已完成工作项不置复核 */ });
test('a correction that changes a date, a flag, the items or the number of conditions is rejected', async () => { /* VALIDATION「文字修正只能改文字」 */ });
test('a stale baseline version id is rejected', async () => { /* STALE_VERSION */ });
test('only the root owner or an admin corrects', async () => { /* 成员 INACCESSIBLE */ });
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test baselines/` → FAIL。
- [ ] **Step 3: 实现** 守卫按第 B6 条；「所属里程碑」按移动或改类型之后的树计算，与 `acceptanceOwnerQuery` 同一口径。`updateItem` 改 `parentId` 时按 `kind: 'move'`、目标为本范围调用；改 `type` 时，工作项本身在基线内直接拦，不在基线内就按改类型后的树检查其子树里基线内交付物的归属。`updateItem` 原来的 `changesRequirements` 只保留给完成复核用，不再拿来拦基线。前端：`commandMessage` 对 `BASELINE_CONTROLLED` 显示服务端说明；`WorkItemDialog` 对 `inBaseline` 的工作项把受控字段设为只读并注明「基线内容，请通过变更申请修改」；`ConditionList` 对受控条件隐藏修改、停用按钮并注明同一句；`BaselinePanel` 加「文字修正」表单（只给文字字段，原因必填）。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test baselines/ workitems/ scopes/ conditions/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: guard baseline-controlled fields and allow text corrections"`

---

### Task 3: 基线批准代理

**Review Focus：** 有效的四个条件缺一不可（未结束、在有效期内、委托人仍是根负责人、代理人在职）；换根负责人和代理人离职都要结束代理并留审计。

**Files:**
- Create: `apps/api/src/modules/delegations/{schema.ts,rules.ts,service.ts,router.ts}`、`apps/api/migrations/0036_delegations.sql`、`apps/web/src/pages/scopes/DelegationPanel.tsx`
- Modify: `apps/api/src/core/authz.ts`（`ActingAs` 加 `'delegate'`）、`apps/api/src/modules/scopes/{rules.ts,service.ts}`（`canReadScope`、`canReadBusiness`、`visibleScopesWhere` 认有效代理；`changeRootOwner` 结束代理）、`apps/api/src/modules/org/service.ts`（`markDeparted` 结束代理）、`apps/api/src/router.ts`、`apps/web/src/pages/scopes/ScopeDetailPage.tsx`
- Test: `apps/api/tests/delegations/delegations.test.ts`

**Interfaces:**
- Produces: 表 `delegations`（设计 6.5：`scope_id`、`delegator_id`、`delegate_id`、`valid_from`、`valid_to`（`date`，`valid_from <= valid_to`）、`ended_at`、`end_reason`、`version`、时间戳）。
- Produces（`rules.ts`）：

```ts
function effectiveDelegationWhere(scopeId: SQL, userId: SQL, today: string): SQL; // 第 B15 条四个条件
function isEffectiveDelegate(q: Queryable, scopeId: string, userId: string): Promise<boolean>;
function approverIds(q: Queryable, scopeId: string): Promise<string[]>;           // 在职的根负责人 + 有效代理
function canApproveFor(scopeId: string): Rule;                                      // 'root_owner' | 'delegate'
```

- Produces（`service.ts`）：`endDelegations(c: CommandContext, actingAs: ActingAs, where: { scopeId: string } | { delegateId: string }, reason: string): Promise<void>`（逐条写 `delegation.end` 审计，通知代理人）。
- Produces 过程：`delegation.create({ scopeId, delegateId, validFrom, validTo })`、`delegation.end({ id, expectedVersion })`（都是根负责人）；`delegation.list({ scopeId })`（能查看该范围的人；每行带 `status: 'active' | 'upcoming' | 'expired' | 'ended'`）。

- [ ] **Step 1: 写失败的测试**

```ts
test('the root owner names a delegate with a validity window and the delegate is notified', async () => { /* delegator_id 为现任根负责人（管理员代办时也是） */ });
test('a delegate counts only inside the window, while the delegator is root owner and the delegate is active', async () => { /* 未开始、已过期、已结束、根负责人已换、代理人离职五种都不算 */ });
test('an effective delegate reads the scope and its business data, and loses both when the delegation lapses', async () => { /* canReadScope='delegate'；scope.get 带 customerText；列表可见 */ });
test('delegation does not widen work record visibility', async () => { /* 代理看不到该项目成员的工作记录 */ });
test('changing the root owner ends the delegations of that scope with an audit', async () => { /* AT-20 第 2 项后半 */ });
test('marking the delegate departed ends their delegations', async () => { /* AT-20 第 6 项「代理资格终止」 */ });
test('bad windows, self delegation, overlapping duplicates and finished scopes are rejected', async () => { /* VALIDATION / INVALID_STATE */ });
test('only the root owner or an admin creates and ends delegations', async () => { /* 不是根负责人的团队管理者 INACCESSIBLE */ });
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test delegations/` → FAIL。
- [ ] **Step 3: 实现** 表、迁移、规则、服务、路由；`changeRootOwner`、`markDeparted` 在各自现有事务里调用 `endDelegations`（`markDeparted` 已按锁序锁好范围行，代理行在其后锁）。`DelegationPanel`：代理人、有效期、状态文字、「代理范围：本项目（版本）的基线变更批准和下游确认」；根负责人和管理员能添加、结束。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test delegations/ scopes/ org/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: add baseline approval delegates"`

---

### Task 4: 变更申请：提交、影响范围、修改与撤回

**Review Focus：** 影响范围从改动对象的整棵子树出发沿依赖传递，目标本身不算下游，只经引用的只提示；每个目标按读者权限分「全部 / 一般内容 / 不显示」。

**Files:**
- Create: `apps/api/src/modules/changes/{schema.ts,payload.ts,impact.ts,access.ts,service.ts,router.ts}`、`apps/api/migrations/0037_change_requests.sql`、`apps/web/src/pages/changes/{ChangeRequestForm.tsx,BaselineDraftEditor.tsx,ChangeRequestPage.tsx}`
- Modify: `apps/api/src/router.ts`、`apps/api/src/modules/baselines/service.ts`（第 B19 条）、`apps/web/src/main.tsx`（路由 `#/scopes/:id/change-requests/new`、`#/change-requests/:id`、`#/change-requests/:id/revise`）、`apps/web/src/pages/NotificationsPage.tsx`（`change_request` 链接）、`apps/web/src/pages/scopes/{ScopeDetailPage.tsx,BaselinePanel.tsx}`
- Test: `apps/api/tests/changes/submit.test.ts`、`apps/api/tests/changes/impact.test.ts`

**Interfaces:**
- Consumes: Task 1 内容类型和 `currentBaseline`、Task 2 `diffDrafts`、Task 3 `approverIds`、`isEffectiveDelegate`；现有 `dependencies`、`project_item_refs`、`assertConditionsEditable`、`ItemRef`。
- Produces: 表 `change_requests`（`applicant_id`、`title`、`state`：`pending`/`effective`/`rejected`/`withdrawn`/`ended_baseline_changed`、`current_revision_id`、`effective_at`、`ended_at`、`version`、时间戳）；`change_request_revisions`（`change_request_id`、`revision_no`、`reason`、`impact`（申请人写的影响说明）、`payload`、`payload_hash`、`touches_external_commitment`、`external_triggers text[]`、`created_by`、`created_at`）；`change_targets`（`revision_id`、`scope_id`、`base_version_id` 可空、`new_content`（`BaselineDraft`）可空）；`change_downstream`（`revision_id`、`scope_id`、`affected_items`：`{ workItemId: string; via: 'dependency' | 'reference' | 'moved_reference' }[]`、`requires_confirmation`、`created_at`）；后三张只追加、`(revision_id, scope_id)` 唯一；`baseline_versions.change_request_id` 外键。
- Produces：

```ts
// payload.ts
type ChangePayload = { targets: { scopeId: string; draft: BaselineDraft | null }[];
  moves: { workItemId: string; toScopeId: string; toParentId: string | null }[];
  outstandingRemovals: string[] };                       // delivery_outstanding_items.id，所属项目须是目标
function checkPayload(q: Queryable, payload: ChangePayload, mode: 'throw' | 'collect'): Promise<string[]>; // 不含权限检查
// impact.ts
type Affected = { scopeId: string; requiresConfirmation: boolean; items: { workItemId: string; via: 'dependency' | 'reference' | 'moved_reference' }[] }[];
function computeAffected(q: Queryable, payload: ChangePayload): Promise<Affected>;
function externalTriggers(q: Queryable, payload: ChangePayload, marksExternal: boolean): Promise<('commitments' | 'external_items' | 'applicant')[]>;
// access.ts
type ScopeRef = { id: string; kind: 'project' | 'release'; name: string | null; canOpen: boolean }; // 不显示时 name=null
function changeRequestAccess(q: Queryable, actor: Actor, requestId: string):
  Promise<{ party: boolean; targets: Map<string, 'business' | 'general' | 'hidden'> }>; // 什么都看不到时抛 INACCESSIBLE
```

- Produces 过程：`changeRequest.preview({ title, reason, impact, payload, marksExternal })` → `{ affected（按读者裁剪的 ScopeRef 和 ItemRef）, externalTriggers, diffs: { scopeId, diff: DraftDiff }[] }`；`changeRequest.submit(同上)` → `{ id, revisionId }`；`changeRequest.revise({ id, expectedRevisionNo, title, reason, impact, payload, marksExternal })` → `{ revisionId }`；`changeRequest.withdraw({ id, expectedVersion })`；`changeRequest.get({ id })` → 状态、申请人、修订列表、当前修订（原因、影响说明、对外承诺判定、每个目标的 `ScopeRef`、原基线视图、草稿、`DraftDiff`，按 `changeRequestAccess` 裁剪）、受影响范围；`changeRequest.listForScope({ scopeId, cursor? })`（能查看该范围的人；列出以它为目标或下游、且读者按 `changeRequestAccess` 能打开的申请）。

- [ ] **Step 1: 写失败的测试**

```ts
// submit.test.ts
test('a release member submits a change that delays its milestone', async () => { /* pending、第 1 修订；base_version_id 为当前版本；payload_hash；根负责人和有效代理收到通知 */ });
test('targets must be readable and the applicant must be a member, root owner or delegate of at least one', async () => { /* 第 B11 条 */ });
test('a baselined target needs a draft; an unbaselined target only receives moved items; every move source and destination is a target', async () => { /* VALIDATION */ });
test('drafts list only existing, non-cancelled milestones and deliverables of the target after the moves, each under its nearest milestone', async () => { /* 类型不对、重复、归组不符、条件不属于该工作项 → VALIDATION */ });
test('conditions of a closed milestone and release conditions of a published release cannot be changed', async () => { /* 第 B16 条 */ });
test('an applicant without business access must omit external commitments and they stay unchanged', async () => { /* 带了 → VALIDATION */ });
test('touching external commitments is detected from commitments, external items or the applicant mark', async () => { /* external_triggers 三种各一例 */ });
test('a change with no difference is rejected', async () => { /* VALIDATION「没有改动」 */ });
test('revising creates a new revision and notifies the approvers again; ended requests cannot be revised', async () => { /* 第 2 修订；第 1 修订不变；已撤回 → INVALID_STATE */ });
test('withdrawing ends the request; only the applicant or an admin withdraws', async () => { /* withdrawn、ended_at */ });
test('pending requests block confirming and correcting the baseline of their targets', async () => { /* INVALID_STATE */ });
test('closed or cancelled scopes cannot be targets', async () => { /* INVALID_STATE */ });
test('revisions, targets and downstream rows are append-only for teamhub_app', async () => { /* … */ });
// impact.test.ts
test('AT-13 the change lists M_A in project A as needing confirmation and project B as reference only', async () => { /* M_A 依赖 V 里程碑子树中的 W；B 只引用 W */ });
test('impact follows dependencies transitively and skips cancelled ones', async () => { /* … */ });
test('moved subtrees count, and project references that the move invalidates are listed', async () => { /* via=moved_reference */ });
test('targets are never listed as downstream', async () => { /* … */ });
test('readers see what their access allows', async () => { /* 商务/市场看到对外承诺；下游当事人看到一般内容、没有对外承诺；能看 V 不能看 A 的成员看不到 A 的名称和内容；无关成员 INACCESSIBLE；受影响工作项只露标题、负责人、状态 */ });
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test changes/` → FAIL。
- [ ] **Step 3: 实现** 表、迁移、服务、路由。`checkPayload` 先在内存里套用 `moves`，再按移动后的树校验草稿；`payload_hash` 用 `requestHash({ title, reason, impact, payload, marksExternal })`。通知按第 B20 条，`objectType='change_request'`。页面：`ChangeRequestForm`（标题、原因、影响说明；每个目标一个 `BaselineDraftEditor`，从当前基线视图起步，可改范围文字、里程碑标题/日期/标记/必要条件、交付物标题/标记/条件，可从本范围基线外的里程碑和交付物中纳入、可移出；资源、发布条件；对外承诺只在读者能看商务资料时出现；移动；项目目标可选要调出的未完成内容；「涉及对外承诺」勾选；「预览影响」列出「须确认」「仅提示」，能查看的须确认范围旁有「纳入本次变更」）；`ChangeRequestPage`（状态、每个目标的改动对比、受影响范围、修订列表、申请人和管理员的「修改申请」「撤回」）；项目或版本详情页加「变更申请」列表和「发起变更申请」入口；`BaselinePanel` 和受控提示旁链接到新建表单。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test changes/ baselines/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: submit, revise and withdraw baseline change requests"`

---

### Task 5: 批准、下游确认、对外确认与生效

**Review Focus：** 生效只看当前修订上的决定和对外确认；生效时先按 ID 锁全部目标、重查每个目标的基线版本和内容，再一次写完，并结束同基线的其他待决申请。

**Files:**
- Create: `apps/api/src/modules/changes/{decide.ts,status.ts,effect.ts}`、`apps/api/migrations/0038_change_decisions.sql`
- Modify: `apps/api/src/modules/changes/{schema.ts,service.ts,router.ts}`、`apps/api/src/modules/workitems/service.ts`（把 `moveItem` 的事务内部分抽成 `moveSubtree`，直接移动和生效共用）、`apps/api/src/modules/delivery/{schema.ts,service.ts}`（未完成内容 `removed`）、`apps/web/src/pages/changes/ChangeRequestPage.tsx`、`apps/web/src/pages/scopes/ProjectDeliveryPanel.tsx`
- Test: `apps/api/tests/changes/decide.test.ts`、`apps/api/tests/changes/effect.test.ts`

**Interfaces:**
- Consumes: Task 2 `resolveDraft`、`syncBaseline`，Task 1 `writeBaselineVersion`，Task 3 `canApproveFor`、`approverIds`，Task 4 `checkPayload`、`computeAffected`、`changeRequestAccess`。
- Produces: 表 `change_decisions`（`revision_id`、`scope_id`、`kind`：`approve`/`reject`/`no_impact`/`require_inclusion`、`actor_id`、`acting_as`、`is_self_approval`、`marks_external`、`comment`、`created_at`；`(revision_id, scope_id)` 唯一）；`external_confirmations`（`revision_id`、`form`：`email`/`screenshot`/`oral`、`confirmer`、`confirmed_on`（`date`）、`content`、`recorded_by`、`acting_as`、`created_at`）；两张只追加。`delivery_outstanding_items.state` 加 `removed`，加 `removed_change_request_id`（`removed` 时非空）。
- Produces：

```ts
type EffectStatus = { targets: { scopeId: string; decision: 'approve' | 'reject' | null }[];
  downstream: { scopeId: string; decision: 'no_impact' | 'require_inclusion' | null }[];
  external: { required: boolean; triggers: string[]; confirmed: boolean };
  contentProblems: string[]; ready: boolean };
function effectStatus(q: Queryable, requestId: string): Promise<EffectStatus>;   // 详情页、生效判断、待办共用
function tryEffect(c: CommandContext, actingAs: ActingAs, requestId: string): Promise<boolean>;
function moveSubtree(c: CommandContext, actingAs: ActingAs, input: { workItemId: string; toScopeId: string; toParentId: string | null; reason?: string }): Promise<WorkItem>;
```

- Produces 过程：`changeRequest.decide({ id, revisionId, scopeId, kind, comment?, marksExternal? })` → `{ state, effective }`（目标只能 `approve`/`reject`，须确认的下游只能 `no_impact`/`require_inclusion`；`canApproveFor(scopeId)`）；`changeRequest.recordExternalConfirmation({ id, revisionId, form, confirmer, confirmedOn, content })` → `{ state, effective }`（商务/市场，`acting_as='business'`）。`changeRequest.get` 增加 `status: EffectStatus`、决定列表（含「申请人自批」）、对外确认列表（只给能看商务资料的人）。
- 生效顺序（设计 7.2，同一事务）：① 锁全部目标范围（先读当前修订得到目标，锁后再锁申请行并确认修订没变，变了返回 `STALE_VERSION`）；② 每个目标的 `base_version_id` 仍是当前版本，否则本申请标「基线已变化」；③ `effectStatus` 就绪（内容有问题时按第 B10 条通知申请人后返回）；④ 锁涉及的工作项，执行 `moves`；⑤ 逐个目标 `resolveDraft` → `syncBaseline({ recheckDone: true })` → `writeBaselineVersion(kind='change')`；⑥ 调出列出的未完成内容；⑦ 把当前修订以这些范围为目标的其他待决申请标「基线已变化」、写 `ended_at`、通知申请人；⑧ 本申请 `effective`，写审计和通知。

- [ ] **Step 1: 写失败的测试**

```ts
// decide.test.ts
test('each target root owner or effective delegate approves their own baseline; others cannot', async () => { /* acting_as root_owner / delegate；过期代理 INACCESSIBLE */ });
test('AT-20 an applicant approving their own baseline is marked self approval and other approvals are still required', async () => { /* … */ });
test('any rejection ends the request, notifies the applicant and refuses further decisions', async () => { /* rejected；意见必填 */ });
test('downstream confirmers answer no impact or require inclusion; require inclusion keeps the request pending until revised', async () => { /* AT-13 第 3 项后半 */ });
test('decisions bind to a revision: after revising, earlier approvals and external confirmations do not count', async () => { /* AT-13 第 4 项 */ });
test('a stale revision id is rejected, a repeated click records one decision, and a second decision for the same side says already handled', async () => { /* STALE_VERSION；同一幂等键同一结果；换键 INVALID_STATE「本方已处理」 */ });
test('an approver may mark the change as touching external commitments without voiding approvals', async () => { /* … */ });
test('only business or an admin records an external confirmation, only on the current revision of a change that needs one', async () => { /* … */ });
test('an admin decides for any side and is recorded as admin', async () => { /* AT-20 第 3 项 */ });
test('a downstream that appears after submission must confirm before the change takes effect', async () => { /* 提交后新建依赖；决定时追加 change_downstream 并通知；不生效 */ });
// effect.test.ts
test('AT-13 V approved and A silent keeps both baselines unchanged', async () => { /* 两个范围的 current_baseline_version_id 不变 */ });
test('with every approval, confirmation and external record in place, each target gets a new version in one transaction', async () => { /* kind=change、change_request_id；里程碑日期和标题同步；改过的条件有新版本；旧验收记录仍指向旧版本 */ });
test('AT-20 an admin-approved customer date change waits for the external record and takes effect once the admin records it', async () => { /* 第 5 项 */ });
test('moves in the change carry the whole subtree and drop the project references they invalidate', async () => { /* … */ });
test('listed outstanding items become removed with the change request id', async () => { /* AT-22 第 3 项后半的前提 */ });
test('AT-21 the first effective change ends the other pending change on the same baseline and notifies its applicant', async () => { /* ended_baseline_changed；不再催办；新申请从零开始，没有旧批准 */ });
test('two changes on one baseline approved at the same time: exactly one takes effect', async () => { /* 两个并发 decide */ });
test('a change whose content no longer fits stays pending and the applicant is told once', async () => { /* 待纳入的交付物被取消；contentProblems 非空 */ });
test('closed milestones, published releases and confirmed deliveries keep their records', async () => { /* FR-03 第 12 条：closure、publication、delivery 行不变，closure_state 仍 closed */ });
test('removing an item from the baseline does not cancel it', async () => { /* … */ });
test('a done item whose title or conditions change is put up for recheck, and a later milestone date notifies cross-scope downstream owners', async () => { /* FR-04、FR-14 第 4 条 */ });
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test changes/` → FAIL。
- [ ] **Step 3: 实现** 迁移、`decide`、`recordExternalConfirmation`、`effectStatus`、`tryEffect`、`moveSubtree`（`workItem.move` 改为在原锁序下调用它，行为不变）。`ChangeRequestPage`：顶部「还差：…」（来自 `status`）；每个目标和须确认的下游一行，显示决定和意见，批准人（含管理员）看到对应按钮，批准时可勾选「涉及对外承诺」；对外确认列表和登记表单（形式、确认人、确认日期、内容，内容旁注明「截图或邮件请写明出处」）只给能看商务资料的人，登记按钮给商务/市场和管理员。`ProjectDeliveryPanel` 对已调出的内容显示「已调出基线」并链接到申请。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test changes/ workitems/ delivery/ baselines/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: approve, confirm and apply baseline changes"`

---

### Task 6: 条件变更后的重验决定，交付完成按基线判定

**Review Focus：** 只有「这次变更改了它的条件」且「最新修订已有结论」的交付物才要决定；有基线的项目，交付完成只看当前基线内的交付物。

**Files:**
- Create: `apps/api/migrations/0039_acceptance_rechecks.sql`
- Modify: `apps/api/src/modules/deliverables/{schema.ts,service.ts,router.ts,rules.ts}`、`apps/api/src/modules/changes/effect.ts`（第 ⑤ 步后调用 `createRechecks`）、`apps/api/src/modules/delivery/service.ts`（覆盖集合）、`apps/web/src/pages/scopes/{DeliverablePanel.tsx,ProjectDeliveryPanel.tsx}`
- Test: `apps/api/tests/deliverables/recheck.test.ts`、`apps/api/tests/delivery/baseline-coverage.test.ts`

**Interfaces:**
- Consumes: Task 1 `currentBaseline`、`baselineItemIds`，Task 5 `tryEffect`，M2 `acceptanceOwnerQuery`、`latestRevision`、`recordAcceptance`。
- Produces: 表 `acceptance_recheck_items`（`deliverable_id`、`revision_id`、`change_request_id`、`baseline_version_id`、`state`：`pending`/`kept`/`rechecked`、`reason`、`acceptance_record_id`、`decided_by`、`acting_as`、`decided_at`、`version`、时间戳；`(deliverable_id, change_request_id)` 唯一）。
- Produces：

```ts
function createRechecks(c: CommandContext, input: { changeRequestId: string; baselineVersionId: string; before: BaselineContent; after: BaselineContent }): Promise<void>;
function pendingRecheckQuery(deliverableId: SQL): SQL;   // pending 且 revision_id 仍是最新修订、交付物未取消、范围未结束；Task 8 用
function projectDeliverableIds(q: Queryable, projectId: string): Promise<string[]>; // 有基线：当前基线内的交付物；没有：M2 第 8 条
```

- Produces 过程：`deliverable.keepConclusion({ recheckId, reason, expectedVersion })`（验收负责人）→ `kept`；`recordAcceptance` 的非更正记录写在有待决重验的修订上时，同一事务把它标为 `rechecked` 并记 `acceptance_record_id`。`deliverable.get` 带 `recheck: { id, changeRequestId, version } | null`。

- [ ] **Step 1: 写失败的测试**

```ts
// recheck.test.ts
test('a change that revises the conditions of an accepted deliverable asks its acceptance owner to decide', async () => { /* pending；原记录不变，状态仍为验收通过 */ });
test('keeping the conclusion needs a reason and is recorded', async () => { /* kept、decided_by、acting_as；审计带原因 */ });
test('rechecking is a new acceptance record on the latest revision against the current conditions', async () => { /* rechecked；结论改为未通过时验收型依赖照 M2 置待复核 */ });
test('no decision is needed when the latest revision has no conclusion or the conditions did not change', async () => { /* … */ });
test('a newer revision makes the pending decision disappear', async () => { /* pendingRecheckQuery 不再返回 */ });
test('a text correction never asks for a recheck', async () => { /* … */ });
test('only the acceptance owner or an admin decides, and the decision follows an acceptance owner change', async () => { /* … */ });
// baseline-coverage.test.ts
test('with a baseline, complete delivery needs every baseline deliverable covered and nothing outside it', async () => { /* 基线外的交付物不要求 */ });
test('AT-22 with D2 moved out of the baseline together with its outstanding item, the project confirms complete delivery and the partial record stays', async () => { /* 第 3 项后半 */ });
test('without a baseline the M2 rule is unchanged', async () => { /* … */ });
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test deliverables/ delivery/` → FAIL。
- [ ] **Step 3: 实现** 迁移、服务、路由；`createRechecks` 比较前后内容里同一交付物的 `conditionVersionIds`。`DeliverablePanel`：有待决重验时显示「验收条件已变更，待验收负责人决定是否重验」，验收负责人和管理员看到「维持原结论」（原因必填）和「按新条件重验」（打开验收表单）；修订的记录列表里显示决定。`ProjectDeliveryPanel` 的覆盖提示注明「按当前基线」。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test deliverables/ delivery/ changes/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: let acceptance owners decide on rechecks and count baseline deliverables for delivery"`

---

### Task 7: 原计划与实际对比、项目历史

**Review Focus：** 三列各取各的来源（第 1 版、当前版本、工作项当前状态和关闭记录）；工作项已移到读者看不到的地方时，「实际」只露标题、负责人和状态。

**Files:**
- Create: `apps/api/src/modules/baselines/compare.ts`、`apps/web/src/pages/scopes/{BaselineCompare.tsx,ScopeHistory.tsx}`
- Modify: `apps/api/src/modules/baselines/router.ts`、`apps/api/src/modules/scopes/{service.ts,router.ts}`、`apps/web/src/pages/scopes/ScopeDetailPage.tsx`
- Test: `apps/api/tests/baselines/compare.test.ts`

**Interfaces:**
- Consumes: Task 1、Task 5 的表；M2 `deliverableState`、`milestone_closures`；`ItemRef`。
- Produces 过程 `baseline.compare({ scopeId })` →

```ts
type BaselineCompare = {
  versions: { id: string; versionNo: number; kind: string; effectiveAt: string; reason: string | null;
    changeRequest: { id: string; title: string; canOpen: boolean } | null;
    approvals: { actorName: string; actingAs: string; isSelfApproval: boolean; decidedAt: string }[] }[]; // 本范围的批准
  scopeText: Record<'goal' | 'scopeText' | 'acceptanceRequirements', { first: string; current: string }>;
  milestones: { workItemId: string; first: { title: string; targetDate: string } | null; current: { title: string; targetDate: string } | null;
    dates: { versionNo: number; targetDate: string | null }[];
    actual: ItemRef & { closureState: string | null; closedAt: string | null } }[];   // closedAt 取最近一次未重新打开的关闭
  deliverables: { workItemId: string; first: { title: string } | null; current: { title: string } | null;
    actual: ItemRef & { deliveryState: DeliverableState | null } }[];
} | null;   // 没有基线时为 null
```

- Produces 过程 `scope.history({ id, cursor? })`：该范围的 `scope`、`baseline_version`、`delegation` 审计，带操作人姓名、`acting_as`、原因、前后值；不能看商务资料的读者看不到 `customerText`。

- [ ] **Step 1: 写失败的测试**

```ts
test('AT-10 a milestone delayed twice shows the original date, each change with its approvers, and the actual result', async () => { /* dates 三版；每版的申请和批准人；「申请人自批」 */ });
test('the actual column comes from current status and the closing date', async () => { /* 关闭后重新打开 → closedAt 为空 */ });
test('items added or removed by later versions show an empty first or current column', async () => { /* … */ });
test('items now in a scope the reader cannot see expose only title, owner and status', async () => { /* canOpen=false，没有 deliveryState */ });
test('scope history lists owner changes, baseline versions and delegations with reasons and hides business data from ordinary readers', async () => { /* … */ });
test('readers of the scope may compare; others get INACCESSIBLE', async () => { /* … */ });
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test baselines/` → FAIL。
- [ ] **Step 3: 实现** 服务和路由。`BaselineCompare`（桌面）：范围文字和每个里程碑、交付物一行，三列用 Global Constraints 的列名；下方是版本时间线（类型、生效日期、原因、申请链接、批准人和「申请人自批」）。`ScopeHistory`：按时间列出审计，带原因。两块都放在项目或版本详情页的基线区之后。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test baselines/ scopes/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: compare original, current and actual plans and show scope history"`

---

### Task 8: 待办、催办与负责人视图

**Review Focus：** 待办和催办共用 `changeTodoQuery`；只催尚未处理的人，申请结束、代理失效、根负责人更换后立刻不再催原来的人。

**Files:**
- Create: `apps/api/src/modules/center/changeTodos.ts`
- Modify: `apps/api/src/modules/center/service.ts`（`Todo.kind`、`Cursors`、`portfolio` 加 `changes`）、`apps/api/src/modules/jobs/reminders.ts`（按 `deliveryTodoKinds` 的写法注册四类）、`apps/web/src/pages/center/{MyCenterPage.tsx,ScopeOwnerView.tsx,TeamManagerView.tsx}`
- Test: `apps/api/tests/center/m3-todos.test.ts`、`apps/api/tests/jobs/m3-reminders.test.ts`

**Interfaces:**
- Consumes: Task 3 `effectiveDelegationWhere`，Task 5 的表，Task 6 `pendingRecheckQuery`，M2 `acceptanceOwnerQuery`。
- Produces：

```ts
const changeTodoKinds = ['change_approval', 'downstream_confirmation', 'external_confirmation', 'recheck_decision'] as const;
function changeTodoQuery(kind: (typeof changeTodoKinds)[number], options: { recipient?: string; cursor?: string; limit?: number; before?: Date; ids?: string[] }): SQL;
  // 行形状同 DeliveryTodoRow；前三类 objectType='change_request'、objectId=申请 ID，recheck_decision 为 work_item
  // change_approval：待决申请当前修订中尚无决定的目标，收件人为在职根负责人和有效代理；downstream_confirmation 同理；
  // external_confirmation：需要且尚无对外确认的待决申请，收件人为在职的商务/市场；recheck_decision：验收负责人
  // since：修订的 created_at（重验为 created_at）
```

- Produces: `portfolio` 返回 `changes: Page<{ id: string; title: string; state: string; effectiveAt: string | null }>`（第 B22 条）。

- [ ] **Step 1: 写失败的测试**

```ts
// m3-todos.test.ts
test('each change todo goes to the right people', async () => { /* 四类各一例；管理员不是当事人时不收到 */ });
test('todos disappear once decided or when the request ends, and follow delegation lapses and root owner changes', async () => { /* AT-20 第 2 项：换人后新负责人看到、旧的看不到 */ });
test('a departed delegate is neither listed nor reminded', async () => { /* AT-20 第 6 项：待批准仍在根负责人那里 */ });
test('the scope owner and team manager views list pending and recently effective changes', async () => { /* 31 天前生效的不列 */ });
// m3-reminders.test.ts
test('AT-13 with V approved and A silent only the root owner of A is reminded; nothing after A rejects', async () => { /* … */ });
test('reminders follow the interval and work hours and re-check eligibility in the inserting statement', async () => { /* 候选取出后、写通知前申请被撤回 → 不发 */ });
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test center/ jobs/` → FAIL。
- [ ] **Step 3: 实现** 查询、注册催办（`stillPending` 用 `changeTodoQuery(kind, { recipient, ids })`，与 M2 一样在插入通知的同一条语句里核对）。`MyCenterPage`：标签「待批准变更」「待确认下游影响」「待登记对外确认」「待决定是否重验」，链接到申请详情或工作项；`ScopeOwnerView`、`TeamManagerView` 加「延期及变更」区块。
- [ ] **Step 4: 确认通过** — Run: `pnpm --filter api test center/ jobs/; pnpm check` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat: surface change approvals, confirmations and rechecks as todos and reminders"`

---

### Task 9: M3 验收与 AT-19 全程

**Review Focus：** 每个 AT 一条端到端场景，走真实路由，不调前面任务的内部函数；AT-19 在关闭 AI 的情况下跑完八步。

**Files:**
- Create: `apps/api/tests/m3/acceptance.test.ts`、`apps/web/e2e/m3-baseline.spec.ts`
- Modify: `docs/switchover.md`（「切换后上线 M2」之后加「切换后上线 M3」一节）
- Test: 上述两个文件

**Interfaces:**
- Consumes: Task 1–8 的全部过程，M1、M2 的现有过程。

- [ ] **Step 1: 写测试**

```ts
test('AT-10 original plan versus actual', async () => { /* 两次正式延期：原定交期、历次变更、批准人、最终实际结果 */ });
test('AT-13 project references and multi-baseline change', async () => { /* 第 1–4 项逐句断言；第 1 项含 V、A、B 视图的负责人、进度、状态一致，工作量只统计一次 */ });
test('AT-20 self approval, owner change and the super administrator', async () => { /* 第 1–6 项；第 4 项断言没有改写或删除历史的过程，管理员更正验收形成新记录；第 6 项组长办离职不能指定新的验收负责人、根负责人收到通知 */ });
test('AT-21 two pending changes on one baseline', async () => { /* … */ });
test('AT-22 item 3 second half: removing D2 from the baseline', async () => { /* … */ });
test('AT-19 the P0 main flow with AI off', async () => { /* 八步：建项目并关联版本、确认基线；分解并建完成型和验收型依赖；连续数日记录和结构化汇总；阻塞登记、通知、关闭；推迟里程碑的变更经根负责人批准生效；修订验收通过、验收型依赖满足；里程碑共同确认关闭；对比视图和各步审计 */ });
```

Playwright（桌面尺寸，AI 关闭）：按 AT-19 八步在页面上走一遍：根负责人建项目、关联版本、写目标和范围、建里程碑并确认基线 → 分解工作包、任务、交付物并建两类依赖 → 成员两天写工作记录，汇总页显示 → 登记阻塞并指派，处理人在通知里看到后关闭 → 发起推迟里程碑的变更，根负责人批准，页面显示「已生效」、基线「第 2 版」→ 提交修订并验收通过，依赖显示「已满足」→ 申请关闭并由两人确认，显示「已关闭」→ 打开对比视图看到「原定（第 1 版）」「当前批准」「实际」三列和项目历史。并检查页面上没有「依赖网络图」入口。

- [ ] **Step 2: 运行** — Run: `pnpm --filter api test m3/; pnpm --filter web exec playwright test e2e/m3-baseline.spec.ts` → PASS（前面任务已实现，这里失败说明有缺口，回到对应任务修）。
- [ ] **Step 3: 写说明** `docs/switchover.md` 新节（给成员的行为变化）：根负责人确认基线后，目标、范围、里程碑日期和标题、交付物标题、条件要经变更申请修改；任务级内容照常直接改；申请的批准人、下游确认、对外确认怎么办；可以指定代理；对比视图在哪里看。
- [ ] **Step 4: 全量** — Run: `pnpm check && pnpm test && pnpm --filter web exec playwright test` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "test: add M3 acceptance scenarios and the AT-19 main flow"`

---

## 计划外、由 Claude 执行

1. 在 `feat/m3`（从 `feat/m2` 拉出）上执行本计划；main 有新提交时先合进 `feat/m2`，再合进 `feat/m3`。
2. 全部任务完成后做整体终审；合入 main 在 M2 合入之后，合入前核对迁移编号没有和 main 冲突。
3. 合入 main 后按「攒着一起上」安排部署；部署前在本机用最新备份恢复的库跑一遍迁移和 M3 场景。
