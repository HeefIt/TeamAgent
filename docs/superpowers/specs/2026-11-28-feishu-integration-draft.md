# 飞书接入 需求草案

日期：2026-11-28。状态：**草案，等飞书小范围试用的结论出来后再定**。不写计划、不写代码。资料是 2026-11-28 查的飞书官方文档，来源列在文末；标「待核实」的，实施前要再查一遍。

## 1. 背景和用户的决定

用户 2026-11-28 看了一段「AI 幕僚长」类产品的介绍，归纳出五件事：汇总群消息、跟进项目、安排日程、会议纪要、整理文档。团队日常用个人微信，没有正规接口，这五件事都要靠飞书这类平台。用户的决定：

1. **飞书先小范围试用**：用户和几位愿意的同事试用 1–2 周飞书自带的功能（会议纪要、群聊摘要、日历等），再决定全员换不换、TeamHub 要补什么。不和 TeamHub 切换同时让全员换聊天工具。
2. **代办**（AI 代发消息、@人、订会、写文档）以后先做实验，测「代办结果不符合人的想法」的概率；效果好，才在**成员主动开启**的情况下启用。TeamHub 里的正式记录仍只能由人确认。
3. 这一期先做 TeamHub 的对话式问答（设计 `2026-11-28-conversational-qa-design.md`，已留飞书入口的接口），同时核实飞书开放平台的能力，就是本文。

## 2. 五件事：飞书自带的、开放接口能做的、要 TeamHub 补的

| 事情 | 飞书自带 | 开放接口 | TeamHub 补什么 |
|---|---|---|---|
| 汇总群消息 | 群聊消息总结（豆包工作伙伴）：总结近几天群消息并给出待办 | 机器人可以拉取所在群的历史消息、接收群里全部消息（敏感权限） | 先看自带的够不够；不重复做。要做的话，是把群里提到的卡点和 TeamHub 的工作项对上 |
| 跟进项目 | 不知道项目、里程碑、基线、日报 | 机器人发消息、@人、私聊 | **主要在这里**：飞书不知道的结构化数据（项目、里程碑、基线、日报）和对照计划判断逾期、卡点。入口可以是问答机器人和推到飞书的晨报 |
| 安排日程 | 日历、忙闲、会议室 | 查忙闲、建日程、加参与人和会议室 | 「哪些事等着拍板」来自 TeamHub 的待批准、待确认、待判定；把它们合并成会议并订好属于代办，实验之后再说 |
| 会议纪要 | 妙记转写、智能会议纪要、待办提取 | 导出妙记文字记录；会议录制；妙记生成事件 | 先看自带的够不够。以后可以把纪要里的事项和 TeamHub 的项目、工作项对照 |
| 整理文档 | 云文档和其中的 AI | 建文档、写入内容（Markdown 可转成块）、建任务 | 以后可以把交付物、验收结论写成文档；写文档属于代办 |

## 3. 开放平台能力核实

### 3.1 机器人和消息

- **只接收 @ 机器人的消息**：权限 `im:message.group_at_msg`（或其只读版）。问答机器人用这个就够。
- **接收群里的全部消息**：权限 `im:message.group_msg`「获取群组中所有消息」，**敏感权限**；不含机器人自己发的。要连其他机器人的消息一起收，另有 `im:message.group_msg.include_bot:read`。
- **拉取历史消息**：`GET /open-apis/im/v1/messages`，机器人必须已在群里，还要有上面的「群组中所有消息」权限；每页 1–50 条，按 `page_token` 翻页；话题里的回复要按 `thread` 再取一次；限频每分钟 1000 次、每秒 50 次。
- **发消息、回复、@ 人、私聊**：有发送消息、回复消息接口；单聊和群聊都支持；机器人也能加入外部群、和外部用户单聊（另有说明）。
- **权限生效**：企业自建应用要在开发者后台发布版本，权限才生效；敏感权限由企业管理员审核。试用时用户自己建的飞书企业，用户就是管理员。

### 3.2 事件怎么送到国内服务器

- **长连接（推荐）**：用官方 SDK（有 Node.js 版）和开放平台建一条 WebSocket 连接，事件经它推送。服务器**只需要能访问公网，不需要公网 IP、域名或对外开放的回调地址**；只在建连时鉴权，推送不用自己解密验签。限制：
  - 只支持企业自建应用；
  - 每个应用最多 50 个连接；
  - 部署了多个客户端时，只有随机一个能收到，不广播；
  - 收到后要在 3 秒内处理完，否则会重推（所以只登记、不在里面调用模型）；
  - 断网后 SDK 自动重连；不支持配置代理。
- **回调地址**：开放平台把事件推送到开发者服务器的 HTTPS 地址，要自己做加密和验签。商店应用只能用这种方式。
- 对 TeamHub：杭州服务器能出公网，用长连接就不用在 nginx 上为飞书开新入口。

### 3.3 日历

- **查忙闲**：`POST /open-apis/calendar/v4/freebusy/list`（用户主日历或会议室）；批量 `freebusy/batch` 按用户列表查，时间跨度不超过 2 周，以应用身份调用要开机器人能力。
- **建日程**：`POST /open-apis/calendar/v4/calendars/:calendar_id/events`，只建日程本身。
- **邀请参会人**：`POST .../events/:event_id/attendees`，参与人可以是用户、群、会议室、邮箱，订会议室也走这个接口；每个日程最多 3000 人。以应用身份建的日程，要加上参与人才会出现在用户的日历上。

### 3.4 视频会议和妙记

- **会议录制**：`GET /open-apis/vc/v1/meetings/:meeting_id/recording`，要 `user_access_token`（用户授权），返回录制链接（指向妙记）。
- **事件**：「会议结束」`vc.meeting.meeting_ended_v1`，文档说明**只对通过开放接口预约的会议触发**；「录制完成」`vc.meeting.recording_ready_v1`。
- **妙记文字记录**：`GET /open-apis/minutes/v1/minutes/:minute_token/transcript`，权限 `minutes:minutes.transcript:export`，可以带说话人和时间戳，格式 txt 或 srt，限频每秒 5 次；还没转写完时返回 2091003。
- **妙记的 AI 产物（总结、待办、章节）**：开放平台更新日志提到飞书命令行工具能按需取回这些，并有「妙记生成」事件 `minutes.minute.generated_v1`；**正式的 REST 接口文档没找到，待核实**。
- 自带能力：会议开始时录制，妙记在会后自动生成智能会议纪要；智能会议纪要支持会中实时总结、转写、声纹识别、提取待办。

### 3.5 云文档和任务

- **建文档**：`POST /open-apis/docx/v1/documents`，只能指定标题和文件夹，不能带内容；写内容要先把 Markdown 或 HTML 转换成块，再批量插入（支持标题、列表、代码、引用、待办、图片、表格）。
- **建任务**：`POST /open-apis/task/v2/tasks`，权限 `task:task:write`，可以设负责人和关注人、截止时间、提醒、任务清单；限频每秒 10 次。文档里的任务块只能读任务 ID，不能在文档里建任务。

### 3.6 账号对应（待接入设计时定）

飞书消息里给的是飞书用户 ID，TeamHub 要知道是哪个账号，才能按提问人的权限回答。做法（用户授权登录一次完成绑定，或由管理员按邮箱、手机号对应）和所需的通讯录权限，到接入设计时再查、再定。

## 4. 飞书自带的 AI 功能和费用

- **智能会议纪要和妙记**：会中实时总结、转写、待办提取。
- **群聊消息总结（豆包工作伙伴）**：官方帮助中心的计费说明里，「总结群聊消息」（查一个群近 3 天的消息、总结并给出待办）一次约 10 额度，约 0.6 元。2026-09-01 起新增「主动工作」，会推送每日前瞻和回顾卡片。这和视频里的「晨报」最接近，但它只看飞书里的内容。
- **知识问答**：基于企业在飞书里的文档做 AI 搜索和问答。
- **价格**（官方定价页的正文是脚本渲染的，没能读到，以下来自搜索摘要，**试用前要在官网或找销售核实**）：
  - 免费版 0 元；
  - 商业标准版 50、专业版 80、旗舰版 120 元/人/月，按年付；专业版及以上含智能纪要和豆包工作伙伴；
  - 智能会议单独的个人版 69 元/人/月，含每月 50 篇 AI 纪要；
  - 免费版（基础版）单次会议 60 分钟（官方帮助中心）；
  - 妙记转写每人每月 300 分钟（转载的公告）；
  - 开放接口每月 1 万次（来自搜索摘要里的一篇第三方文章，出处没能确定，未在官方核实）。
- **试用前要确认的一点**：按上面的定价摘要推断，免费版很可能用不了智能纪要和群聊总结，所以试用这两项需要专业版或单独的 AI 额度。用哪个版本试、花多少钱，由用户定。

## 5. 可能的接入形态（等试用后定，从轻到重）

| 形态 | 内容 | 需要的权限 | 数据流向 |
|---|---|---|---|
| A. 通知出口 | TeamHub 的通知、晨报推到成员的飞书私聊 | 发消息 | TeamHub 数据进飞书（境内） |
| B. 问答机器人 | 私聊或 @ 机器人提问，转给 TeamHub 问答服务，按提问人权限回答 | 接收 @ 消息和单聊、发消息、账号对应 | 同问答（TeamHub 数据经中转给海外模型，已获同意），回答进飞书 |
| C. 读群消息和会议转写 | 和 TeamHub 数据结合，比如从群聊里识别卡点、对照计划 | 群组全部消息（敏感）、妙记导出、会议录制 | **新的一类外发**：群消息和会议转写交给海外模型（第 6 节） |
| D. 代办 | 代发消息、@ 人追问、订会、写文档、建任务 | 发消息、日历写、文档写、任务写 | 实验之后、成员主动开启（第 6 节） |

- **B 有一个要定的问题**：群里的人权限各不相同，在群里提问时，回答如果按提问人的权限给，群里其他人也会看到。可选的做法有两种：群里只回「已私聊回复你」，答案私聊发给提问人；或者只答群里每个人都能看的内容。到接入设计时定。
- **A、B 不读聊天内容**，只用 TeamHub 自己的数据，不涉及新的外发类别，可以先于 C、D。

## 6. 前提（列出来，不替用户定）

- **数据存放**：飞书隐私政策称，在中国境内运营时收集的个人信息存放在境内；豆包相关说明称企业数据在中国大陆机房。知识问答、aily、豆包工作伙伴的说明都称不用企业数据训练模型。这些是厂商自述；如果选用第三方模型，按第三方的政策处理。
- **新的一类外发**：把群消息、会议转写交给海外模型（形态 C），和领导 2026-11-21 同意的「TeamHub 数据经中转」不是同一件事。需要：
  - 领导另行同意；
  - 告知成员并取得同意；
  - 定保存期；
  - 更新「AI 与数据说明」页。
- **代办**（形态 D）：
  - 默认关闭，成员主动开启；
  - 先做实验，评测「代办结果不符合人的想法」的概率，效果好才启用；
  - TeamHub 的正式记录仍只能由人确认。
- **主动追问**：@ 人追进度要定频率和语气，避免让人觉得被监控（NFR-09）。
- **审批**：敏感权限要飞书企业管理员审批。
- **时间**：全员换聊天工具不和 TeamHub 切换同时进行。

## 7. 试用时值得留意的

这些问题的答案会决定第 5 节选哪几种形态：

- 群聊总结准不准、有没有漏掉要紧的事；会议纪要里的待办准不准。
- 免费版的额度够不够用：会议 60 分钟、转写每月 300 分钟。
- 大家愿不愿意在飞书里讨论工作，还是仍回到微信。
- 试用中有哪些问题要 TeamHub 的数据才答得了（比如「这个版本还卡在哪」），这决定 A、B 值不值得做。
- 「主动工作」的每日前瞻和回顾，和 TeamHub 能给的晨报相比缺了什么。

## 8. 待核实

- 妙记 AI 产物（总结、待办、章节）的 REST 接口和权限。
- 各版本价格、免费版的开放接口次数、智能纪要和群聊总结在免费版能不能用。
- 「会议结束」事件只对开放接口预约的会议触发，对成员自己发起的会议怎么拿到录制。
- 账号对应的做法和所需权限。

## 9. 来源（2026-11-28 查阅）

- 接收消息：<https://open.feishu.cn/document/server-docs/im-v1/message/events/receive?lang=zh-CN>
- API 权限列表：<https://open.feishu.cn/document/ukTMukTMukTM/uYTM5UjL2ETO14iNxkTN/scope-list?lang=zh-CN>
- 消息常见问题：<https://open.feishu.cn/document/server-docs/im-v1/faq?lang=en-US>
- 发送消息：<https://open.feishu.cn/document/server-docs/im-v1/message/create?lang=zh-CN>
- 回复消息：<https://open.feishu.cn/document/server-docs/im-v1/message/reply?lang=zh-CN>
- 机器人支持外部群和外部用户单聊：<https://open.feishu.cn/document/uAjLw4CM/ukzMukzMukzM/develop-robots/add-bot-to-external-group?lang=zh-CN>
- 获取会话历史消息：<https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/list>
- 使用长连接接收事件：<https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/request-url-configuration-case?lang=zh-CN>
- 事件概述：<https://open.feishu.cn/document/server-docs/event-subscription-guide/overview?lang=zh-CN>
- Node.js SDK 处理事件：<https://open.feishu.cn/document/server-side-sdk/nodejs-sdk/handling-events?lang=zh-CN>
- 日历概述：<https://open.feishu.cn/document/server-docs/calendar-v4/overview?lang=zh-CN>
- 查询忙闲教程：<https://open.feishu.cn/document/quickly-build-a-feishu-calendar-schedule/step-4-view-user-or-conference-room-schedule-freebusy?lang=zh-CN>
- 批量查询忙闲：<https://open.feishu.cn/document/calendar-v4/calendar/batch?lang=zh-CN>
- 创建日程：<https://open.feishu.cn/document/server-docs/calendar-v4/calendar-event/create?lang=zh-CN>
- 添加日程参与人：<https://open.feishu.cn/document/server-docs/calendar-v4/calendar-event-attendee/create?lang=zh-CN>
- 智能会务集成方案：<https://open.feishu.cn/solutions/detail/meetings?lang=zh-CN>
- 会议录制：<https://open.feishu.cn/document/server-docs/vc-v1/meeting-recording/recording-overview?lang=zh-CN>
- 会议结束事件：<https://open.feishu.cn/document/server-docs/vc-v1/meeting/events/meeting_ended?lang=zh-CN>
- 导出妙记文字记录：<https://open.feishu.cn/document/minutes-v1/minute-transcript/get?lang=zh-CN>
- 获取妙记信息：<https://open.feishu.cn/document/server-docs/minutes-v1/minute/get?lang=zh-CN>
- 开放平台更新日志：<https://open.feishu.cn/changelog?lang=zh-CN>
- 创建文档：<https://open.feishu.cn/document/server-docs/docs/docs/docx-v1/document/create?lang=zh-CN>
- Markdown/HTML 转换为文档块：<https://open.feishu.cn/document/ukTMukTMukTM/uUDN04SN0QjL1QDN/document-docx/docx-v1/document/convert?lang=zh-CN>
- 创建任务：<https://open.feishu.cn/document/task-v2/task/create?lang=zh-CN>
- 豆包工作伙伴计费说明：<https://aily.feishu.cn/hc/1u7kleqg/1cnvbb55>
- 豆包工作伙伴隐私合规声明：<https://aily.feishu.cn/hc/1u7kleqg_uh19suln>
- 飞书智能会议纪要介绍：<https://www.feishu.cn/content/article/7594772423082396858>
- 飞书智能会议：<https://www.feishu.cn/paid/meeting>
- 飞书定价（正文未能读取）：<https://www.feishu.cn/price-list>
- 视频会议常见上限：<https://www.feishu.cn/hc/zh-CN/articles/778360370936-%E8%A7%86%E9%A2%91%E4%BC%9A%E8%AE%AE%E5%B8%B8%E8%A7%81%E4%B8%8A%E9%99%90>
- 知识问答安全说明：<https://www.feishu.cn/hc/zh-CN/articles/961189047591-%E7%9F%A5%E8%AF%86%E9%97%AE%E7%AD%94%E5%AE%89%E5%85%A8%E8%AF%B4%E6%98%8E>
- 飞书隐私政策：<https://www.feishu.cn/privacy>
- AI 办公数据安全（权限继承、训练边界）：<https://www.feishu.cn/content/article/7667878618747456452>
- 妙记转写额度（转载公告，非官方）：<https://linux.do/t/topic/249216>
