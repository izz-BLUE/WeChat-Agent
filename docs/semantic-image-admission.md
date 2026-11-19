# 群图片语义预判（方案 C）

本功能默认关闭。语义主路径正式化基线：Agent `97937eb9fa6fea44778dace2797ce30947e762e1`，Runtime `fa3108e2d7edcec89bf122b47fa04866b2d8ecce`。此文随双端开发分支交付；没有合并、部署或修改生产配置。

## 运行边界

LLM 只判断本轮用户是否希望理解近期群图片。Runtime 保留群、requester、来源、候选选择、300000ms 原接收时间 TTL 和单次消费的权威。没有通用工具注册、反向 Pipe、嵌套 RPC、持久化图片任务或 AgentExecutor pause/resume。

```text
Runtime 既有 Type1 身份/寻址 admission
  → 同群非消费观察摘要（含不可用/已消费/覆盖的观察；容量溢出不确定性保守保留）
  → 没有本群有效观察窗口：普通文本，不调用 Planner 或图片正则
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

Runtime 的实际预判子预算还取 `min(IntentTimeoutMs, max(1, TotalBudgetMs/5))`，为正式执行保留预算。Agent 继续将预判限制在自己的配置上限内。配置较小总预算时不保证完整模型回答；预算耗尽会明确终止。

两端升级且完成协议检查后，才由用户人工启用。此改动不写 `.env`、启动脚本或生产 artifact。开关关闭时走原有关联路径；Owner Chat、DIRECT、引用与 passive 消息不进入新预判。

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
- 预判超时、响应类型/字段/绑定不符、旧端 ERROR：断开该 Pipe 会话，清除迟到控制响应的可能性；不消费，至多发起一次 INTENT_UNCERTAIN 正式请求。新 Agent 能给出固定反馈；旧 Agent 不认识新状态时仍 fail closed，不能视为兼容或成功预判。
- Runtime 总预算覆盖预判和正式交换中的排队、连接/写读等待。正式 Agent 使用 `min(本地上限, 总deadline-now)`，不会重新得到完整业务预算。预判根部子 deadline 也约束 Agent 的等待。
- 总预算耗尽返回 `IMAGE_BUSINESS_DEADLINE`，停止且不再发起正式执行。语义媒体在 Pipe 队列中跨过 TTL 时返回 `IMAGE_EXPIRED_BEFORE_WRITE`，不发送过期图、不重试另一张图。原关闭开关的媒体路径不增加这项行为变化。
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

开发提交通过离线验证后，仍须人工审查/集成两个提交、构建新的独立 candidate 并执行现有 artifact 校验。禁止覆盖 `E:\wxhook-artifacts\production-a2dfa2c-20261115` 或回滚版本。先保持本功能关闭核对原行为，再由用户人工配对启用两端开关及现有图片能力/视觉配置。

真实 Provider 的 JSON 遵循率、自然语言正负例质量、耗时和费用，以及真实微信图片内容/来源/发送闭环均尚待人工验收。应使用本次自然表达用例和独立聊天负例，并检查多图、过期、跨群；不能用 mock 数字替代。语义模式不依赖 Runtime 意图关键词入口，但 LLM 仍可能误判。

任何微信/Hook UI/Agent 生产生命周期、环境继承、Inject 或真实微信发送均由用户操作。进入该阶段前应输出 MANUAL_RUNTIME_ACTION_REQUIRED 及最小人工步骤/恢复证据；本开发任务到离线代码与提交为止。
