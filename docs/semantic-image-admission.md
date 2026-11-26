# 群图片语义预判（方案 C）

本功能默认关闭。下方离线验证保留语义主路径开发阶段的基线，Agent `97937eb9fa6fea44778dace2797ce30947e762e1`，Runtime `fa3108e2d7edcec89bf122b47fa04866b2d8ecce`。当前生产配对和人工验证步骤见 [生产启动手册](production-startup-guide.md)。

## 运行边界

LLM 只判断本轮用户是否希望理解近期群图片。Runtime 保留群、requester、来源、候选选择、300000ms 原接收时间 TTL 和单次消费的权威。没有通用工具注册、反向 Pipe、嵌套 RPC、持久化图片任务或 AgentExecutor pause/resume。

```text
Runtime 既有 Type1 身份/寻址 admission
  → 同群非消费观察摘要（含不可用/已消费/覆盖的观察；容量溢出不确定性保守保留）
  → 本群当前请求者的最新观察仍在解析时，限时等待该次解析并重新取快照
  → 无有效观察窗口及等待对象：直接走普通文本
  → 等待超时：转入 INTENT_UNCERTAIN 澄清，不消费图片
  → 有窗口：IMAGE_INTENT_REQUEST → IMAGE_INTENT_DECISION，第一轮交换结束
      NONE：普通正式文本请求，不再回到图片正则
      REQUEST_IMAGE：Runtime 重验原快照、候选、来源证明、TTL → 现有媒体请求或失败状态
      CLARIFY/预判失败：INTENT_UNCERTAIN 文本请求，不消费
  → 正式 complete 最多一次 → 原有 Pending / Outbound / SENT或FAILED ACK
```

`IsImageRequest()` 只用于图片能力开启、语义开关关闭的旧模式。语义模式要求本群至少一条未过期观察才会发起预判，即使图片暂时不可用。全局容量溢出可阻止关联。LLM 根据当前请求判定 selector，Runtime 用已验证的群、请求者、接收顺序、消费状态和来源证明选图。

## 配置

| 环境变量 | 端 | 默认与上限 |
|---|---|---|
| `WECHAT_IMAGE_ADMISSION_ENABLED` | 两端 | 沿用现有图片能力开关；仍需开启 |
| `OPENAI_IMAGE_MODEL` | Agent | 沿用现有显式视觉模型配置；缺失时拒绝预判能力 |
| `WECHAT_IMAGE_SEMANTIC_ADMISSION_ENABLED` | 两端 | `0`；精确 `1` 开启本功能 |
| `WECHAT_IMAGE_SEMANTIC_TOTAL_BUDGET_MS` | Runtime | 50000，上限60000，非法/非正值回默认 |
| `WECHAT_IMAGE_INTENT_TIMEOUT_MS` | 两端 | 5000，上限10000，非法/非正值回默认 |
| `AGENT_REQUEST_DEADLINE_MS` | Agent | 原有50000默认值；正式执行仍受其上限限制 |

Runtime 的预判子预算为 `min(IntentTimeoutMs, max(1, TotalBudgetMs/5))`，Agent 也应用自己的预判上限。若要先等待图片解析，等待上限取图片剩余 TTL、解析等待上限 `1500 ms` 和 `max(1, TotalBudgetMs/5)` 中的最小值。解析等待与后续交换共享总业务预算。

两端完成配对和协议检查后，由用户人工启用。语义开关关闭且图片能力开启时，走原有关联路径。Owner Chat、DIRECT、引用与 passive 消息不进入预判。

人工启用时，前台 Agent 在工作目录的 `.env` 设置 `WECHAT_IMAGE_SEMANTIC_ADMISSION_ENABLED=1`（已继承的同名环境变量优先）；Hook 启动器在 `.local\image-production.json` 的 `HookEnvironment` 中设置同名键为字符串 `"1"`。若使用从该文件注入 Agent 环境的组合启动器，在 `AgentEnvironment` 中也设置同名键为 `"1"`。两端保留 `WECHAT_IMAGE_ADMISSION_ENABLED=1`，Agent 保留有效的 `OPENAI_IMAGE_MODEL`；超时无需改动，未设置时为 `5000` 毫秒。

## 最终 Pipe 合同

UTF-8 换行 JSON；仍由 Runtime 作为 client 发起两次顺序交换。

第一轮请求：

```json
{
  "kind": "IMAGE_INTENT_REQUEST",
  "requestId": "原始msgId字符串",
  "snapshotToken": "32位小写十六进制随机匹配标识",
  "deadlineAtMs": 1790000005000,
  "message": { "...": "复用现有可信入站DTO；包含原文、身份和span事实" },
  "summary": {
    "observationCount": 1,
    "availableCount": 1,
    "currentRequesterCount": 0,
    "otherMemberCount": 1,
    "uncertain": false
  }
}
```

此处 `message` 省略号只作说明，不是实际字段。它沿用既有完整 InboundPayload；`message.requestDeadlineAtMs` 是本次业务的总 deadline，根部 `deadlineAtMs` 是较早的预判子 deadline。时间均为同一 Windows 主机的 Unix epoch 毫秒，只在应用代码处理，不进入模型 Prompt。

候选计数是观察元数据统计；unbound 作者不计入本人/他人计数。观察数上限128，可用数上限64。摘要不读取或复制图片 bytes，不消费，不刷新原接收时间；正常清理只淘汰本就已过期的记录。原始图片作者 ID、路径和缓存句柄不出现在摘要中。

第一轮成功响应，恰好五个字段：

```json
{
  "kind": "IMAGE_INTENT_DECISION",
  "requestId": "原始msgId字符串",
  "snapshotToken": "原样回显",
  "action": "REQUEST_IMAGE",
  "selector": "UNSPECIFIED"
}
```

`action` 只允许 `NONE | REQUEST_IMAGE | CLARIFY`。

`selector` 只允许 `UNSPECIFIED | CURRENT_REQUESTER | CURRENT_REQUESTER_LATEST`，NONE/CLARIFY 必须为 UNSPECIFIED。`UNSPECIFIED` 保留本群唯一候选与 ACK 续问规则，`CURRENT_REQUESTER` 要求已验证请求者范围内的候选唯一，`CURRENT_REQUESTER_LATEST` 要求该范围内可确认的最新接收已有可信媒体且尚未消费。三种 selector 均受 Runtime 的群、身份、TTL、snapshot 和来源校验约束。

模型只输出 `action`、`selector` 两个字段的 JSON。应用代码校验闭集，并回显 requestId、snapshotToken。身份、权限、任意 imageId/路径、额外字段或未知枚举均不接受。这里使用现有 `completeStructured()` 的文本请求和严格应用层 JSON 解析，没有更换 Provider/API 协议，也不声称启用了远端原生 JSON Schema 能力。

Agent 的新控制分支位于普通入站 observer、Corpus、上下文写入和 Executor 之前。它只读必要的群文字，最多6条、每条300字符；本轮正文最多8192字符。绑定 token、request ID、已知内部身份不传给模型。稳定系统规则在前，动态正文/历史/摘要在 user 消息中。单次 Provider 尝试，解析失败/超时保守澄清，不执行修复循环。

第二轮保持现有 `INBOUND_MESSAGE` / `INBOUND_MESSAGE_WITH_MEDIA`，仅在本语义请求的 message 中增加可选 `requestDeadlineAtMs`。媒体仍为：

```json
{
  "kind": "IMAGE",
  "mime": "image/jpeg",
  "bytesBase64": "现有受限canonical base64",
  "senderRelation": "OTHER_MEMBER"
}
```

`senderRelation` 仍只由 Runtime 以原图片作者和当前可信 requester 比较得出，保持 CURRENT_REQUESTER/OTHER_MEMBER。AgentImageInput 和视觉 image_url 构造不变。

新增唯一图片澄清状态 `INTENT_UNCERTAIN`，固定回复“我还不能确定你是否想让我看刚才的图片。请明确一下要看的图片和问题。”；其余 AMBIGUOUS、UNAVAILABLE、UNSUPPORTED_REFERENCE 沿用现有处理。不会把语义不确定伪装成图片丢失。

## 并发、超时和失败

- Runtime 保留本次调用局部的原 admission/消息与快照，无持久化 continuation。快照保存原始观察和对应可用 generation，没有 bytes 副本。
- 关联时在 cache lock 内比较当前元数据与原快照，再消费；期间有新图、过期、解析完成或别的请求先消费，均不能换成另一张图。未解析、已消费、覆盖/淘汰观察仍参与原有歧义判断。
- 保留 Ingress 的最新 receive sequence/关联证明重验、群与 Signature 身份校验。cache/image gate 中不 await。
- `_ioGate` 每轮只获取一次，第一轮返回前已释放；ACK/POLL 可正常排队穿插，不嵌套调用同一 gate。预判响应与原消息、快照 token、连接 generation 校验；控制响应不能成为 OutboundCommand。
- 已进入 Pipe 交换的预判超时、无效响应或旧端 `ERROR` 会断开会话，避免迟到响应混入下一次正式交换。排队时超时或等待图片超时无需断开。还有业务预算时，Runtime 至多发起一次带 `INTENT_UNCERTAIN` 的正式文本请求，期间不消费图片。Agent 通过该状态给出固定澄清。
- Runtime 总预算覆盖预判和正式交换中的排队、连接/写读等待。正式 Agent 使用 `min(本地上限, 总deadline-now)`，不会重新得到完整业务预算。预判根部子 deadline 也约束 Agent 的等待。
- 总预算耗尽返回 `IMAGE_BUSINESS_DEADLINE`，停止当前流程，已派发的正式请求也不会重试。语义媒体在 Pipe 队列中跨过 TTL 时返回 `IMAGE_EXPIRED_BEFORE_WRITE`，不发送过期图或改发另一张图。
- 单次消费时点仍为关联成功、正式发 Agent 之前。之后传输/Provider 失败不回滚、不复活缓存；owned bytes 按现有 lease/finally 清零。
- 预判不登记 Pending，不新增 WAIT_IMAGE。只有最终正式文本拥有 outboundId；发送后仍用既有 SENT/FAILED ACK 提交或丢弃历史。没有提前提交 assistant 历史。

## 离线验证

所有新增模型测试使用 mock，只证明协议和执行流程；不是实际模型语义准确率或真实群聊验收。

Agent（独立开发 worktree）：

```powershell
$env:DOTENV_CONFIG_PATH='__synthetic_missing_env__'
npm.cmd run test:image-intent
npm.cmd run test:image-admission
npm.cmd test
```

Runtime（独立开发 worktree）：

```powershell
dotnet build WeixinHookCs/src/WeixinHook.Bridge.TestHost/WeixinHook.Bridge.TestHost.csproj
$testHost='.\WeixinHookCs\src\WeixinHook.Bridge.TestHost\bin\Debug\net8.0-windows\WeixinHook.Bridge.TestHost.exe'
& $testHost --semantic-image-admission-test
& $testHost --image-admission-test
& $testHost --group-reply-loop-test
& $testHost --outbound-delivery-ack-test
& $testHost --semantic-image-agent-e2e '<Agent独立worktree的绝对路径>\dist\semantic-image-pipe.test-fixture.js'
```

跨端测试只启动随机 `synthetic-semantic-e2e-*` 的 Node 测试进程，使用本地 fetch mock，自动正常退出，不启动生产接收器、微信或 Hook UI。23 条正式请求对应 22 次预判和 23 次模拟发送/SENT ACK；16 次视觉调用（本人 3、他人 13）、6 次普通文本调用和一次固定澄清。另以不同合成字节验证已消费手柄后选中新杯子；无窗口的「这是啥」不预判，仅凭昵称的指代澄清且不消费。计数验证的是控制流，不是模型语义效果。

Runtime 专项还覆盖：五个漏判表达的原生/手写寻址；五个普通聊天/配置/生图负例；无观察和跨群；自指与多图；原始299999/300000ms边界；预判时过期/新图/已消费/解析完成；过期后只剩另一张图也不换选；错误 ID/token/kind/selector/额外字段/旧协议；预判与正式超时；实际 Bridge 排队跨 TTL/总deadline；一次正式执行/出站/ACK。

## 人工集成与真实验收前提

人工验收前，按 [生产启动手册](production-startup-guide.md) 核对发布清单、回滚入口和双端配置。启用语义预判时，两端均需开启图片能力和语义预判，Agent 需配置有效的视觉模型。

真实 Provider 的 JSON 遵循率、自然语言正负例质量、耗时和费用，以及真实微信图片内容/来源/发送闭环均尚待人工验收。应使用本次自然表达用例和独立聊天负例，并检查多图、过期、跨群；不能用 mock 数字替代。语义模式不依赖 Runtime 意图关键词入口，但 LLM 仍可能误判。

微信、Hook UI 及生产 Agent 的启停、环境继承、Inject 和真实微信发送由用户人工操作。涉及现场操作时遵循 [Runtime Ownership](../AGENTS.md)。
