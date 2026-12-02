# Architecture

本文以当前两仓库的源码、配置和测试为依据，描述生产 Agent 的模块入口、主要调用链和 WeixinHookCs 接口边界。开发前从下表定位模块，再沿实际调用方确认复用或扩展位置。`ACTIVE` 表示生产入口静态可达，部署、开关启用和现场效果需独立确认。

## 边界与模块

| 层 | 核心入口 | 责任与复用边界 |
| --- | --- | --- |
| Wire transport | `src/production-agent-receiver.ts` 的 `runProductionReceiver` → `src/production-agent-transport.ts` 的 `ProductionAgentTransportServer` | `start:production-agent` 使用此入口。Agent 作为 Windows Named Pipe 服务端，按连接处理 UTF-8 JSONL 帧和 envelope 分发。Runtime 客户端发起入站、轮询和 ACK 交换。 |
| Contract gate | `src/message-contract.ts` 的 `normalizeRawHookMessage`、`resolveExplicitAddress` → `src/agent-adapter.ts` 的 `applyMentionPolicy` | 校验 Runtime 提供的 GROUP/DIRECT、身份、显式寻址、引用和 span。统一寻址语义供后续模块复用。显式 Memory 变更、受保护的偏好修改和 Owner 群操作继续使用原生 mention、身份及 span 证明。 |
| Production agent | `src/production-agent-receiver.ts` 的 `ProductionChatAgent.complete` | 统一管理请求期限、确定性命令、上下文、Memory、搜索、回答和出站暂存。Owner 专用路径按各自契约进入，不经过普通问答流程。 |
| Group Context | `src/context.ts` 的 `GroupContext`、`src/group-conversation-context.ts` 的 `GroupConversationContextAssembler` | `GroupContext` 提供生产 active 窗口，旧入口也使用该类。Assembler 合并当前请求、`src/requester-local-context.ts` 的同群同 requester 近期上下文、`src/group-ambient-context.ts` 的同群公共上下文及低优先级 Topic Capsule，处理事件去重和预算。 |
| Topic Capsule 与连续性 | `src/group-topic-capsule.ts` 的 `GroupTopicCapsuleCompactor`、`src/continuation-session.ts` 的 `ContinuationSessionStore`、`src/restart-continuity.ts` 的 `RestartContinuityStore` | Capsule 在进程内按群压缩旧 ambient，`GROUP_TOPIC_CAPSULE_ENABLED` 默认开启。Continuation 跟踪同群同 requester 的连续轮次，重启连续性另存有限的已确认问答供恢复。各层作为回答上下文使用，不能授权身份。 |
| Persistent Memory | `src/memory-service.ts` 的 `MemoryService.retrieveForChat`、`src/memory-store.ts` 的 `MemoryStore` | `WECHAT_MEMORY_ENABLED` 默认开启。确定性授权先于检索，按 scope/visibility 产生有预算的 working set。显式变更和自动提取走各自的写入门槛，持久化与软删除由 Store 管理。 |
| Planner / Search / Grounding | `src/web-search-planner.ts` 的 `WebSearchPlanner`、`src/search-provider.ts` 的 provider 契约、`src/web-search.ts` 的 `buildWebSearchContext` 和 `inspectGroundedSources` | `OPTIONAL`，`WEB_SEARCH_ENABLED` 默认关闭。正式 Planner 决定是否搜索；`src/web-search-executor.ts` 承担搜索执行（provider 选择与有限 fallback、首轮主备查询、网页证据、检索质量、二轮重试与搜索预算），receiver 只发起搜索并消费结果，`ChatService` 校验引用并在发送前清理内部来源标记。网页内容作为不可信证据进入同一链路。`src/web-search-router.ts` 的 `classifyWebSearchShadowCandidate` 是 `SHADOW`，用于对照正式决策。 |
| Chat 与输出 | `src/chat.ts` 的 `ChatService.reply`、`src/answer-guard.ts` 的 `guardFinalAnswer`、`src/chat-renderer.ts` 的 `renderHumanChat` | 统一构造模型输入、生成草稿、处理输出护栏、grounding 与回复渲染。受预算限制的搜索恢复和回答修复在这一轮完成。 |
| 图片意图与视觉 | `src/image-intent-planner.ts` 的 `ImageIntentPlanner`、`src/agent-adapter.ts` 的 `runRawMediaAgentPipeline`、`src/agent-image-input.ts` 的 `decodeAgentImage` | `OPTIONAL`。意图 Planner 返回看图、生成、改图、澄清或普通聊天的结构化判断。Runtime 在预判后签发自然语言生图或改图许可。正式媒体请求复用 GROUP admission、媒体校验和 `ChatService.reply`，从配置指定的视觉模型得到回答。 |
| Outbound / Proactive | `src/outbound-delivery.ts` 的 `PendingOutboundReplyStore`、`src/proactive-group-queue.ts` 的 `ProactiveGroupQueue` | 同步回复和轮询取出的任务都进入同一个 pending store。Store 对 ACK 作请求、哈希、有效期和重复校验；实际发送与发送结果由 Runtime 负责。 |
| Google Flow 文生图 | `ProductionChatAgent` 消费 Runtime 的生图许可，`src/google-flow-image-generator.ts` 调用 gflow | 默认关闭。获授权后复用群聊上下文补充视觉细节，保留原始要求。Agent 验证生成文件并复用出站队列。Runtime 核对许可、原始群和指定文件后执行派发。 |
| 生图追问 | `src/generated-group-images.ts` 保存短期图片关联，`ChatService` 复用视觉模型调用 | 在当前群解析图片指代。可靠派发 ACK 后按需读取已验证的本地图片，图片字节只驻留于本次请求。 |
| Observability | `src/persistent-runtime-log.ts` 的 `PersistentRuntimeLog`、`PersistentRuntimeLogSink` | 统一记录脱敏身份 token、计数、枚举和错误码。可选交互语料由独立的 `src/interaction-corpus.ts` 管理。 |

上下文分层、权限和搜索预算详见 [Memory and Context](memory-and-context.md)、[Web Search](web-search.md) 和 [Configuration](configuration.md)。

### WeixinHookCs 接口边界

以下路径相对于 WeixinHookCs 仓库根目录。收消息与发送分别由 Bridge 和 Native/VehShim 提供。Shared 的 `WeixinHookCs/src/WeixinHook.Shared/WxHookSession.cs` 负责 Bridge 客户端与接收会话，UI 的 `WeixinHookCs/src/WeixinHook.UI/MainForm.cs` 将接收事件接到 `WeixinHookCs/src/WeixinHook.UI/ProductionAgentIngress.cs` 的 `DispatchAsync`，并提供运行状态、人工操作和出站接线。

- **可信事实。** `WeixinHookCs/src/WeixinHook.Shared/RuntimeInboundNormalizer.cs` 归一化群、Signature 派生的发送者/requester、寻址和引用，Ingress 应用 Owner 解析和本地展示名绑定。主接入链路可产生 `LOCAL_BINDING`，无可用展示名时为 `NONE`。Agent 接受契约定义的来源值，群展示名只用于称呼。
- **通信与实发。** `WeixinHookCs/src/WeixinHook.Shared/ProductionAgentBridge.cs` 的 `ProductionAgentBridge` 负责 Agent pipe 的请求关联、超时和重连。Runtime 消费 Agent 的 `OUTBOUND_COMMAND`，校验目标、内容和发送策略，再使用 `WeixinHookCs/src/WeixinHook.UI/NativeOutboundSendAdapter.cs` 的原生发送边界。Ingress 根据结果通过 Bridge 回传 `SENT` / `FAILED` ACK。Agent 消费 ACK 并管理自己的待发送记录与上下文。
- **生命周期。** 微信和 Hook UI 的生命周期、注入与现场发送均按 `AGENTS.md` 由用户操作。跨端接口细节见 [Runtime and Native Integration](runtime-and-native-integration.md) 和 [显式寻址合同](explicit-address-contract.md)。

## 主动请求链路

```mermaid
flowchart TD
  R["Runtime / ProductionAgentBridge"] -->|"INBOUND_MESSAGE 或 INBOUND_MESSAGE_WITH_MEDIA"| T["Agent pipe / JSONL"]
  T --> N["normalizeRawHookMessage → applyMentionPolicy"]
  N -->|"GROUP 显式寻址"| G["ProductionChatAgent.complete"]
  N -->|"verified Owner DIRECT"| D["Owner 私聊指令 → GROUP proactive queue"]
  N -->|"未准入"| Z["拒绝或 NO_REPLY"]
  G --> P["确定性处理，或上下文 + Memory → 可选 Search → ChatService"]
  P --> O["stageOutbound → OUTBOUND_COMMAND"]
  O --> S["Runtime 校验与实际发送"]
  S -->|"OUTBOUND_DELIVERY_ACK"| A["PendingOutboundReplyStore.settle"]
  A -->|"有效 SENT"| C["提交符合条件的助手上下文与连续性"]
```

- GROUP 原生 mention 和 Runtime 确认的手写显式寻址统一为 `explicitlyAddressed`。`isMentioned` 保留原生事实和旧 wire 兼容语义，`activationSource` 供诊断。普通 DIRECT 不进入私聊问答，只有明确验证的 Owner DIRECT 可进入专用指令路径。被拒的主动请求不会转成被动事件。
- 回复生成与发送结算相互独立。`ProductionChatAgent.observeOutboundDelivery` 对匹配的 `SENT` 提交对应的 ambient、requester-local 或连续性状态，`FAILED` 丢弃 pending。ACK 不同步调用 LLM、Memory 或 Search，也不自动重发。符合条件的主动群回复收到 `SENT` 后可调度异步 Topic Capsule 压缩。

### 图片理解与语义预判

两端 `WECHAT_IMAGE_ADMISSION_ENABLED=1` 且 Agent 配置 `OPENAI_IMAGE_MODEL` 时，正式图片请求沿用 `INBOUND_MESSAGE_WITH_MEDIA`。语义预判还要求两端 `WECHAT_IMAGE_SEMANTIC_ADMISSION_ENABLED=1`。相应开关默认关闭。Type 3 在 Runtime 侧观察及解析。`WeixinHookCs/src/WeixinHook.Shared/RecentResolvedImageStore.cs` 管理同群观察、来源、快照、TTL 和消费。`GetSnapshotForPreflight` 查找同群当前 requester 已观察且仍解析中的图片，由 `ProductionAgentIngress.SendSemanticImageRequestAsync` 在预算内等待。

```text
Runtime 的显式寻址 Type 1 请求 → 同群快照 / 必要时等待已观察的图片
  → IMAGE_INTENT_REQUEST / IMAGE_INTENT_DECISION
  → Runtime 复验候选及来源 → 正式文本、确定性澄清，或正式媒体请求
```

若入口既没有同群有效观察窗口，也没有可等待的图片，语义模式直接走普通文本。关闭语义而保留图片能力时，Runtime 走既有文本匹配与图片关联。`ProductionChatAgent.planImageIntent` 只做意图和 selector 判断。Runtime 持有选图和消费权威，Agent 校验正式媒体载荷并在当前调用内使用图片。协议、selector 和失败分支见 [群图片语义预判](semantic-image-admission.md)。

## 被动上下文与 proactive 路径

```mermaid
sequenceDiagram
  participant R as WeixinHookCs
  participant T as ProductionAgentTransportServer
  participant A as ProductionChatAgent
  participant Q as ProactiveGroupQueue
  R->>T: PASSIVE_CONTEXT_ONLY
  T->>A: observePassiveContext
  T-->>R: CONTEXT_ACCEPTED 或 CONTEXT_NOT_ACCEPTED
  Note over A,Q: 有效 alias wake 可异步生成并入队，Owner 派发也复用此队列
  R->>T: PROACTIVE_OUTBOUND_POLL
  T->>A: pollProactiveOutbound
  A->>Q: claimReady
  T-->>R: 已暂存的出站命令或空队列
  R->>T: OUTBOUND_DELIVERY_ACK
  T->>A: observeOutboundDelivery
```

- `PASSIVE_CONTEXT_ONLY` 只收符合契约的 GROUP 被动事件。`observePassiveContext` 写入群 ambient 和该发言者的 requester-local，自身没有模型调用、Persistent Memory 读写或同步出站。生产接线中的 `src/owner-alias-wake.ts` 使用有限别名、冷却与并发限制，命中才走独立的异步生成。
- Owner 群内指令、验证后的 Owner DIRECT 指令和 UI Owner Chat 的显式群派发已接入同一个队列。UI 的 `OWNER_CHAT_REQUEST` 由 `src/owner-chat-handler.ts` 的 `OwnerChatHandler` 处理。UI 派发按任务等待已校验的 ACK，入队和已送达各有独立状态。详见 [Owner Chat 送达状态](owner-dispatch-delivery-truth.md)。

## 稳定、可选、测试与外部依赖

- **生产入口可达（`ACTIVE`）。** 显式寻址、普通主动问答、被动上下文、Alias Wake、Owner 已验证指令与 ACK 交付均有当前生产接线。Persistent Memory 与 Topic Capsule 默认开启，关闭条件见配置。`src/main.ts` 的 Wechaty/Puppet XP 是独立的 `LEGACY` 入口。
- **可选、影子与现场状态。** 搜索、图片链路及 [交互语料](interaction-corpus.md) 有明确开启条件。Search Router 只提供影子诊断。当前部署实际开关、真实 Provider 的搜索与视觉效果、现场微信发送及 ACK 表现为 `UNVERIFIED`。
- **测试入口。** Agent 通过 `package.json` 的 `test:transport-framing`、`test:mixed-group-context`、`test:topic-capsule`、`test:restart-continuity`、`test:web-search`、`test:web-search-router`、`test:image-intent`、`test:image-admission`、`test:outbound-delivery-ack`、`test:owner-alias-wake` 和 `test:owner-dispatch-delivery` 等脚本覆盖各边界。Runtime 的 Bridge TestHost 提供 `--outbound-delivery-ack-test`、`--semantic-image-admission-test` 和使用合成数据与 mock Provider 的 `--semantic-image-agent-e2e`。receiver `fake` 及其测试参数用于离线验证。
- **外部依赖。** 生产 Agent 依赖 Node/npm、OpenAI-compatible endpoint 和 Runtime pipe 客户端。Degoog/SearXNG 或兼容的 Tavily 配置仅在启用 Web Search 时参与。旧 Wechaty 入口使用独立依赖。

## 运行时数据与日志

Persistent Memory 默认写入 `%LOCALAPPDATA%\WeChatAgent\memory\memory.json`，重启连续性写入 `%LOCALAPPDATA%\WeChatAgent\continuity\restart-continuity.json`，日志默认写入 `%LOCALAPPDATA%\WeChatAgent\logs`。Memory 和日志可分别由 `WECHAT_MEMORY_PATH`、`WECHAT_LOG_PATH` 指定。交互语料默认关闭。这些运行时数据留在本地。
