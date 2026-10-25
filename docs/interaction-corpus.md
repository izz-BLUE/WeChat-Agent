# Interaction Corpus v1

本地私有、只写旁路。Corpus 不进入 Prompt、Persona、Memory、遥测或云端；没有 Analyzer。

## 真实生产路径及采集点

- Hook UI 的 `ProductionAgentIngress` 在规范化后拒绝 self、无效身份和不支持事件；普通群消息走 passive 分支。`ProductionAgentBridge.SendInboundAsync` 将正式活动消息传给 Agent Named Pipe。
- `ProductionAgentTransportServer.processLine` → `runRawAgentPipeline` / `runRawMediaAgentPipeline` → `normalizeRawHookMessage` → `applyMentionPolicy`。只有 GROUP、运行时 `isMentioned=true` 的普通聊天请求进入本采集范围。Owner DIRECT、Owner Chat UI、alias wake、proactive poll 不采集。
- `ProductionChatAgent.completeWithinDeadline` 使用 `canonicalUserText` 得到同一份 `questionText`，在拼接上下文前捕获用户正文。原始 Hook payload、quotedContext、Local、Ambient、continuity、Memory 命中和 Provider messages 均不复制。
- `MemoryService.retrieveForChat` 返回的命中数量提供 `memory_used`；`ChatService.reply` 的最终 outcome 提供实际模型及最终 `effectiveRequest.webSearch.used`（覆盖 adaptive recovery）。未经过这些边界的确定性回复保留 null，不从文本猜测。
- `ProductionChatAgent.complete` 捕获最终清理、签名后的发送正文，关联 `stageOutbound` 产生的 outbound identity。`toOutboundCommand` → Agent wire response → Hook `MainForm.HandleAgentOutboundAsync` → Native outbound。生成本身不追加成功记录。Owner 群内 dispatch 命令由专用处理器消费后走独立 proactive send，也排除采集。
- Hook `ProductionAgentIngress.SendDeliveryAckSafelyAsync` → `OUTBOUND_DELIVERY_ACK` → `ProductionAgentTransportServer.processDeliveryAck` → `ProductionChatAgent.observeOutboundDelivery` → `PendingOutboundReplyStore.settle` 校验 identity/hash/expiry/重复，再调用 Collector `delivered`。
- generation 抛错或没有可发送正文时单独记录 failed/null/unknown。发送失败反馈即使随后 SENT，也不会把原生成失败计成质量样本。

身份源：`msgId` 是稳定请求 message ID；`conversationId` 是群 ID；`senderId=requesterId` 由 Hook 的 GROUP Signature 身份契约提供。Agent 没有独立 trace ID，故不伪造 trace 字段。昵称不参与隔离或去重。

现有 Hook ingress 在有界最近消息集合中按稳定消息 ID 去重；Agent ACK store 在进程内拒绝重复/过期/不匹配 ACK。Corpus 额外使用同 salt 的确定性 interaction HMAC，并在该 scope 首次写入时读取已有月份的 interaction IDs，覆盖重启及跨月重放。不改变现有聊天 retry/dedup 行为。

上述结论来自源码。离线测试不等同于一次真实微信端到端验收。

## 配置与保存

代码默认 `WECHAT_INTERACTION_CORPUS_ENABLED=false`。在正式 Agent 工作目录现有的私有 `.env` 中配置 `true`，由原有 dotenv 读取；不引入第二套配置系统。本地 `.env` 不提交。

生产工厂仅在 `real`、pipeName=`WeChat-Agent-Production`、没有 maxMessages/invalidOutbound 测试参数时安装 Collector。普通测试构造 Agent 不会因环境开关而自动获得 Collector；采集测试显式注入 OS temp 路径并在结束时清理。候选/探测专用 pipe 和 fake receiver 不采集；当前 wire 没有可认证的 candidate/test 来源字段，因此不得把这些流量注入正式生产 pipe。

`WECHAT_INTERACTION_CORPUS_DIR` 可覆盖根路径。Windows 默认 `%LOCALAPPDATA%\WeChat-Agent\interaction-corpus`，其他系统默认 `~/.wechat-agent/interaction-corpus`。根下 `.identity-salt` 用排他创建生成 32 随机 bytes，重启读取同一文件，异常时不覆盖。身份盐与 Corpus 必须始终留在本机。

`scope_id = HMAC-SHA256(salt, group_id + NUL + requester_id)`。
`interaction_id = HMAC-SHA256(salt, "interaction" + NUL + scope_id + NUL + message_id)`。

布局为 `v1/<scope_id>/<UTC事件月份 YYYY-MM>.jsonl`。不写明文身份映射；正文中精确出现当前群/成员 ID 时也替换。轻量凭据脱敏覆盖 Bearer、Authorization/Cookie headers、sk-、API key、password、access/refresh token、PEM private key。它不试图实现完整 DLP，普通数字及人名保留。

每 scope 串行追加完整一行 JSON。所有文件 I/O 均为异步旁路，聊天、发送和 ACK 不等待磁盘。无法读 salt、解析旧文件或追加时仅输出常量安全错误码。追加失败的 scope 在当前进程停写，旧数据存在截断行时拒绝继续追加，避免破坏后续 JSONL。

单正式 Collector/单 Agent writer 是 v1 的运行约束，无分布式锁。最多保留 256 个待 ACK 项，五分钟到期在后续 staging 时清理；进程退出、过期或容量淘汰导致无 terminal ACK 的交互可以丢失。没有 WAL/DB/crash recovery。写入完成前退出也可能丢样本。

## 统计与验证

先 `npm run build`，再 `npm run corpus:stats`。统计只读，不创建数据目录或 salt，不调用模型，不输出聊天正文。`QUALITY_ELIGIBLE >= 300` 时 `READY_FOR_ANALYSIS=YES`；资格严格等于 generation success 且 delivery ack。无效记录单独计数，不计入有效总数。

`npm run test:interaction-corpus` 覆盖 scope 稳定/隔离、重启去重、mention/admission gate、引用消息、真实 ACK store 验证、失败生成与失败发送、并发、跨月、Secret Redaction、ID/上下文隔离、坏 salt/root、卡住及失败 append 不阻塞回复与 ACK、299/300 阈值。`npm test` 包含该专项及既有全量回归。

生产启用需要用户人工让 Agent 读取新产物与 `.env`。Coding Agent 不控制微信/Hook UI 生命周期，不 Inject，不真实发送。P3/FUTURE：累计足够样本后另行授权离线分析。
