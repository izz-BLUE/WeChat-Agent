# Runtime and Native Integration

本仓库是 Agent 端。生产链路中的 Windows 微信客户端、C# runtime、Native Hook/Bridge、pipe client 和实际发送端不在仓库中，因此这里记录的是接口边界与人工验收前提，而不是一个可独立运行的微信集成包。

## 传输方式

`src/production-agent-transport.ts` 使用 Windows Named Pipe：

```text
\\.\pipe\<pipe-name>
```

Agent 作为 Named Pipe 服务端监听，Runtime 作为客户端连接。每条连接使用按行分隔的 UTF-8 JSON。receiver 的启动参数如下。

```text
production-agent-receiver <pipeName> [real|fake] [summaryPath] [maxMessages] [invalidOutboundMessageId]
```

`pipeName` 必填；mode 默认 `real`；`maxMessages` 必须是正整数。`fake` 只用于测试和协议演练，不能证明真实微信链路。

## 入站 contract

外部 runtime 必须提供消息类型、时间、正文及受信的身份/会话字段。GROUP 主动请求必须使用一致的 `senderId`/`requesterId`、会话标识、请求者角色和 owner 配置状态，并由可信 Runtime 提供 `explicitlyAddressed=true`。旧 Runtime 的 `isMentioned=true` 仍按原生寻址处理。两者的来源与权限边界见 [显式寻址合同](explicit-address-contract.md)。`botMentionSpans` 和 `userContentSpan` 用于 canonical framing 与受保护副作用边界；某些普通 Chat 路径允许 `ABSENT` span，而 Memory mutation、Owner dispatch、passive 及其他受保护路径会要求更强的 span trust。以下只是字段形状示意，不是可用身份值：

```json
{
  "kind": "INBOUND_MESSAGE",
  "message": {
    "msgId": "<message-id>",
    "type": 1,
    "timestamp": 0,
    "conversationType": "GROUP",
    "conversationId": "<group-conversation-id>",
    "senderId": "<sender-id>",
    "requesterId": "<requester-id>",
    "publicDisplayName": "<room-scoped-display-name-or-null>",
    "publicDisplayNameSource": "ROOM_DATA",
    "requesterRole": "MEMBER",
    "ownerConfigured": false,
    "isMentioned": true,
    "content": "<user-content>",
    "signature": "<runtime-signature>"
  }
}
```

`publicDisplayName` 是受信 Runtime 提供的可选群展示元数据。`ROOM_DATA` 表示群成员记录的显示字段，`LOCAL_BINDING` 表示按当前群和已验证成员绑定的本地显示名。没有可用名称时使用 `publicDisplayName=null` 和 `publicDisplayNameSource=NONE`。展示字段不参与授权，也不改变 `(conversationId, requesterId)` 身份和 Memory scope。

这些字段必须由可信 runtime 产生。Agent 不接受通过昵称、消息正文、`wxid`、signature 模式或模型输出推导出来的权限结论。`PASSIVE_CONTEXT_ONLY` 只接受普通 GROUP 被动事件，不能附带 owner authority 字段；它不产生同步 direct reply。命中 Owner Alias Wake 时，Agent 可能异步生成独立的 proactive outbound，但这不属于当前 passive transport response。

## 出站与 ACK

主动请求可能得到 `OUTBOUND_COMMAND`、`NO_REPLY` 或 `ERROR`；被动请求得到 `CONTEXT_ACCEPTED` 或 `CONTEXT_NOT_ACCEPTED`。外部 runtime 负责实际发送 `OUTBOUND_COMMAND`，再回传：

```json
{
  "kind": "OUTBOUND_DELIVERY_ACK",
  "outboundId": "<outbound-id>",
  "requestMessageId": "<message-id>",
  "status": "SENT",
  "contentSha256": "<sha256-of-sent-content>"
}
```

合法 ACK 必须匹配 pending outbound、request message 和内容哈希。`SENT` 才会提交 assistant ambient；`FAILED` 会丢弃待发送状态。重复、未知、过期、字段不匹配或哈希错误的 ACK 会被拒绝。ACK 不会触发新的 LLM、Memory 或 Search 工作。

外部 runtime 还可以发送 `PROACTIVE_OUTBOUND_POLL` 读取 owner alias wake 产生的有限 proactive command；取出的 command 仍必须经过同一发送与 ACK 责任边界。

## Owner Chat 本地图片派发

在已配置 Owner 的本地 Owner Chat 输入一条命令，群名或群 token 必须匹配可信群目录中的唯一群。

```text
/发图 测试群 | C:\图片\示例.jpg
```

支持本机盘符开头的 JPG、JPEG 或 PNG 绝对路径，文件须可由 Runtime 读取，路径最多 2046 个 UTF-16 单元。Agent 取群目录中的原始 `conversationId` 用于发送。

Runtime 以 `supportsImages: true` 轮询时可以取出图片。图片复用 `PROACTIVE_OUTBOUND_COMMAND` 和 `OWNER_COMMANDED_DISPATCH`，使用 `imagePath`、空 `text` 和路径的 UTF-8 SHA-256。ACK 复用 `OUTBOUND_DELIVERY_ACK` 的请求关联字段，图片成功状态为 `DISPATCHED`，表示 Native 派发调用完成，接收端送达仍未知。图片派发不提交助手上下文。

## 群聊 Google Flow 生图与改图

功能默认关闭。测试环境在 Agent 启动前设置 `WECHAT_GFLOW_IMAGE_ENABLED=1`。默认使用当前 Windows 用户的 `%USERPROFILE%\.local\bin\gflow.exe` 和已登录的 `default` Profile。可用 `WECHAT_GFLOW_EXECUTABLE` 指定本机 `.exe` 的绝对路径，使用 `WECHAT_GFLOW_PROFILE` 指定现有 Profile，使用 `WECHAT_GFLOW_MODEL` 覆盖生图模型（默认 `nano3`，回滚可选 `nano2` 或 `nano-pro`）。

在 **Runtime** 启动环境设置 `WECHAT_GROUP_IMAGE_GENERATION_GROUPS`，值为以逗号分隔的原始 `@chatroom` ID。再设置 `WECHAT_GFLOW_IMAGE_DIRECTORY` 为 Agent 可写、Runtime 可读的本机盘符绝对目录，例如 Agent 项目下的 `.local\generated-images`。Runtime 为每条授权命令指定输出文件。同一测试群里的 Owner 与普通成员都可原生 @ 或手写 `@椰椰`，发送「帮我画一只坐在月亮上的猫」或「/生图 一只坐在月亮上的猫」。Owner Chat `/发图` 继续通过可信群目录选择目标。

Runtime 核对可信用户正文、显式寻址、群准入配置和发送总开关。`AUTHORIZED` 授权 `/生图`，`EDIT_AUTHORIZED` 授权 `/改图`，两个显式命令直接执行。符合相同资格的自然语言先进入 `IMAGE_INTENT_REQUEST`，默认最多等五秒，Agent 的图片 Planner 结合当前正文和同群候选摘要返回一次结构化判断。Runtime 仅对有效的生成或改图决定签发 `PLANNED_GENERATE` 或 `PLANNED_EDIT` 许可。规划失败回到普通聊天。自然语言执行需要搭配此契约的 Agent 和 Runtime。

Agent 获取有效授权并确认生图需求完整后回复生成状态，后台调用一次 gflow，默认使用 `nano3`（Nano Banana 3）、一张、`1:1`（文生图和图生图共用同一模型配置）。CLI 超时为三分钟，同 Profile 繁忙时本次请求会收到提示。

验证后的图片复用现有轮询队列，声明 `GROUP_IMAGE_GENERATION` 并回传 `groupImageGrantId`。Runtime 一次性消费五分钟许可，校验原始群、指定 PNG 或等价的 JPG 文件，再走既有 `UserTriggeredReply` 发送预算与 Native。生成失败可使用该许可发送一条原群提示。确认派发失败后，Runtime 可放行一条原群失败提示，仍受发送预算和总开关约束。图片成功回传 `DISPATCHED` ACK，ACK 超时记为派发未知。

Agent 根据本地生图配置介绍 Google Flow 用法，具体指令仍须获得 Runtime 许可。获许可且完成任务去重后，自足请求用一次限时模型调用补充视觉细节，失败时使用原提示词。依赖前文的请求用同一次调用从同群发起人与椰椰的近期对话补全主体、必要要求和视觉细节，再按解析出来的主体绑定官方形象。无法补全时先澄清，跳过 gflow。只输入空的 `/生图` 仍由 Runtime 返回 `INVALID_PROMPT`。

生图关联保存在 `%LOCALAPPDATA%\WeChatAgent\continuity\generated-group-images.json`，最多保留 64 条近期记录，可查询范围为生成后两小时。记录包含原始请求、提示词、本地文件引用和已观察到的派发结果。派发通过校验后，可在同群 @ 椰椰追问画面细节。需配置 Agent 的 `OPENAI_IMAGE_MODEL`，使用现有 Provider。追问时临时读取图片像素，超过模型输入限制的受支持文件会尝试缩放；多图无法确定时会追问，文件丢失或视觉调用失败时会说明暂时看不到。图片本身不写入关联文件。

在同一测试群用 `@椰椰 /改图 把耳机换成红色` 或 `@椰椰 把背景改成下雪的夜晚` 发起改图。只有一组符合条件的生图时，椰椰取该组最近生成且已收到 `DISPATCHED` ACK 的版本。存在多组时，Planner 可以从提供的同群编号中选择。无法确定时，椰椰给出近期候选，可用 `@椰椰 /改图 #图片编号 修改内容` 指定。Agent 校验原文件后用 `gflow image i2i --ref` 提交，按原样保留用户的修改要求，并提示 Flow 保留未指定修改的细节。每个派发成功的版本都有自己的两小时引用有效期。参考图不可用或 Flow 拒绝图生图时，本次改图失败。

Agent 处理派发 ACK 时只更新关联和调度本地写入。Runtime 的现有 Bridge 在同一连接上串行处理请求，视觉回复期间，同一 Bridge 的后续 ACK 可能等待连接空闲。

任务目录以原始群 ID、换行和入站消息 ID 的 SHA-256 命名。失败和超时目录也保留，用于跨 Agent 重启去重。Runtime 重启会丢弃临时许可，Agent 重启会丢弃待派发队列。验收时可用 `GROUP_IMAGE_GENERATION` 的消息 token 与目录前缀关联本地文件，并确认群里实际出现图片。

运行 `npm run test:google-flow-image` 可使用模拟 gflow 和模拟 Runtime 验证 Agent 路径。

## 群聊豆包语音

所有能接收可信群消息并具备原生群发送地址的微信群均可使用语音。两端启用 `DOUBAO_TTS_ENABLED=1` 后，显式 @ 椰椰并发送 `/语音 <正文>` 或 `/语音，<正文>`。Runtime 核验可信入站、命令及 100 字符上限，在合格请求上标注 `groupVoiceAuthorized: true`。Agent 在同一次命名管道请求中返回 `OUTBOUND_COMMAND`，用空 `text` 和内联 `voiceSilk` 承载单条 Base64 SILK v3，`contentSha256` 为该 Base64 文本的 UTF-8 SHA-256。Runtime 校验请求 ID、原群、内容哈希和音频容器，再使用现有实例共享内存及 VehShim 协程发出。Native 返回后回传 `DISPATCHED` ACK，送达由现场证据确认。详见 [人工验收](doubao-tts-manual-acceptance.md)。

V1.1 要求配对运行两端候选。Runtime 将同一 `groupVoiceAuthorized` 许可用于符合原有身份、显式寻址、群地址和发送策略要求的文字入站。显式命令仍直接朗读。其他已获许可的请求由 Agent 结合本轮正文判断是否明确要求语音。请求先通过现有 Planner、搜索、回答与来源校验，再将最终回答适配为最多 100 个 Unicode 字符的口语。需要缩短时，使用现有模型从已校验回答中选取完整句子，发送前核对句子和长度。

自然语言路径只在准备语音失败且出站尚未开始时返回原文字回答。Runtime 对语音继续核对原群、请求 ID、哈希与语音出站结果。Native 调用或 ACK 出现不确定时沿用现有处理，无补发。语音的 `DISPATCHED` ACK 只结算派发，助手上下文仍由文字的 `SENT` ACK 提交。

## 外部 runtime 的责任

- 管理微信客户端、Native/Hook/Bridge 的生命周期和权限。
- 以可信来源填充契约中的身份、会话、mention 和 user-content span。
- 连接 Agent 的 Named Pipe、处理 JSONL framing、发送入站事件并消费 Agent 响应。
- 负责真实发送、返回文本或图片对应的 ACK，并处理重复投递、断线、升级和恢复。
- 在实际部署中保护原始消息、身份映射、日志、Memory 和 provider credentials。

本仓库不提供自动启动、关闭、重启、注入或真实发送操作。任何需要这些动作的验收都必须由用户人工完成。

## 已知限制

源码没有绑定特定微信版本或 Native build 的兼容矩阵，也没有在仓库内携带 C# / Native 实现。群 display name 的可用性取决于当前群内是否有有效的成员显示字段或可信本地绑定。因而公开发布时只能声称“提供 Agent 与 wire contract”，不能声称“所有群成员昵称都可解析”、“开箱即用支持某个微信版本”或“已完成真实生产链路验证”。
