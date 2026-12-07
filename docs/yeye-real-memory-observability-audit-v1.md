# 椰椰真实记忆链路可观测性审计 V1

**结论：READY，可制定最小实施方案。** 当前能复核某批候选通过了哪些规则、Store 是否完成一次保存、某次读取选中了多少条。对“群友曾提过的那件事，椰椰今天为什么答错”，最大的断点有两个：从来源消息到持久记录没有可回查的关系，从选中记录到某次模型调用也没有逐条凭据。InteractionCorpus 足以抽样评价已收录问答的表现，无法单独计算提取准确率、归因错误率、跨周召回率或模型使用率。

## 1. 基线、证据和范围

审计日期为 2026-12-07（北京时间）。只检查 Agent、发布身份、Agent 消费的接口契约和本地聚合。以下区分发布文件、进程、历史语料与离线验证。

| 对象 | 只读核验 | 结果 |
|---|---|---|
| Agent 仓库 | `G:\跳槽计划\项目\WeChat-Agent`，HEAD、本地 main、本地跟踪引用 origin/main、`git ls-remote origin refs/heads/main` | 四者均为 `935d43a90df517fca5bacfc1911820798e28105e`，远端为 izz-BLUE/WeChat-Agent。审计前存在未跟踪的 `tools/` |
| Runtime 仓库 | `E:\wxhook-worktrees\main`，仅核对 Git 引用 | HEAD、本地 main、origin/main 均为 `c94944b9afbd3aec31932d7d6671f54011d421b5`。GitHub 实时 main 为 `446a11c729228511b3c7bba819a12d378ff16645`，不能用远端新头替代发布配对 |
| 磁盘发布 | `E:\wxhook-artifacts\yeye-slim-final-release-20261206-152046-935d43a90df5\release.json` | PairId 与目录名一致，两端 SHA 与交接一致。核对 payload.sha256 的 1,090 项，失败 0。Agent 清单、Runtime manifest、freeze 的 SHA-256 均与 release.json 相符 |
| 运行中的 Agent | 匹配 release.json 的完整 AgentEntry 的 Node 进程 1 个，PID 20908。仅按该 PID 汇总 Agent 持久日志 | 北京时间 12-06 15:29:53 至 12-07 14:08:20 的已读日志，3 个文件。STARTED、CONNECTED、Corpus enabled=true、LOAD/INIT PASS 各 1 次，启动 live recordCount=26。Agent 报 token 模式 SHARED，传输 summary 为 DISABLED。Runtime 实际加载的二进制、本次微信端到端行为均为 UNVERIFIED |
| 历史语料 | 使用发布目录内已核对哈希的 `agent/dist/interaction-corpus-stats.js` 只读统计，另投影白名单字段做分布计数 | 数据覆盖多个 UTC 事件月份及多个运行期。合计数不能归属于这次发布。未向审计者展示正文、单条回复、身份、盐或记录指纹；生产 memory.json 的内容未调阅 |
| 离线证据 | 对当前源码以 tsx 执行现有的 `src/memory-runtime-log.test.ts`、`src/interaction-corpus.test.ts`、`src/contextual-memory-working-set.test.ts` | 分别通过 7 个用例、8 组场景、29 个用例。使用 OS 临时数据目录、合成输入和测试 Provider。另用临时文件验证日志留存，见 §8 |

**现场窗口。** 共 1,105 次 INBOUND_DISPATCHED，其中 passive-context 1,102、pipeline 3。3 次 MEMORY_TRIGGER 均为 BUFFERED，3 次 MEMORY_READ 均为 PASS；1 次为个人/群/选中 0/0/0，另 2 次为 5/0/5。3 次 Working Set 均未因自身预算裁剪。Corpus 记录 3 次 WRITE PASS ACK。另有 4 次 FINAL_ANSWER CLEAN，其他入口也可产生该事件，不能按行数配对。这个窗口的 MEMORY_EXTRACTOR Provider 调用、MEMORY_WRITE、MEMORY_STORE SAVE 均为 0；无法据此推断历史上从未写入或当前有请求丢失。这里的计数针对事件，不代表唯一群友或语义正确的次数。

## 2. 生产入口与状态所有权

1. `src/production-agent-receiver.ts` 的 `runProductionReceiver → createProductionAgent → createMemoryService` 将现有 PersistentRuntimeLogSink 接入 MemoryStore、MemoryService 和 ChatService。关闭 Memory 会记录 INIT 并返回 null；Store 加载失败有诊断，普通聊天可继续。
2. `src/production-agent-transport.ts` 的 `ProductionAgentTransportServer.processLine` 分派入站、被动上下文、ACK 等包。主动文本走 `src/agent-adapter.ts` 的 `runRawAgentPipeline → normalizeRawHookMessage → applyMentionPolicy → executeAdmittedRequest → ProductionChatAgent.completeResponse/complete → completeWithinDeadline`。附带媒体有独立的 `runRawMediaAgentPipeline`。身份事实由 Runtime 提供，Agent 的 `src/message-contract.ts` 中 `resolveIdentity/resolveExplicitAddress` 核验 GROUP 的 sender/requester、会话、角色、owner 配置和寻址；普通文本的 resolveIdentity 传递来源标签，缺失时为 UNKNOWN。Corpus 另行要求 Signature，不能用它的较严门槛概括所有主动聊天。角色与实际自然人的对应仅由 Agent 源码无法独立验证。
3. 主动请求复用 `canonicalUserText`，先处理专用路由。在可进入普通记忆流程的分支，顺序为本人称呼/偏好 → Owner 显式变更 → 自查等确定性路由 → 自动观察入缓冲 → 授权读取 → 搜索规划及普通 Chat。各提前返回点决定哪些步骤实际发生。自动 flush 是后台工作，当次读取不会等待该批写完。
4. 被动 GROUP 经 `runRawPassiveContextPipeline → observePassiveContext` 进入 ambient 和 requester-local。它本身不采语料、不读取或提取长期记忆。被动事件可能引起单独的 alias wake，但该回复跳过 Corpus 和 Memory。后续主动回复可从短期上下文知道某件事。
5. Runtime 执行发送。`processDeliveryAck → ProductionChatAgent.observeOutboundDelivery → PendingOutboundReplyStore.settle`（`src/outbound-delivery.ts`）核对 pending、请求、内容哈希、过期与重复。文字 SENT 才提交相应助手上下文，FAILED 丢弃，媒体 DISPATCHED 有独立语义。Memory 写入和 ACK 是两条不同时间线；文字 ACK 不能证明记忆成功写入。接口见 [Runtime 集成说明](runtime-and-native-integration.md)。

## 3. InteractionCorpus 能回答什么

权威入口为 `src/interaction-corpus.ts` 的 `InteractionCorpusCollector.begin/generated/delivered/failed/submit`，调用点位于 `src/production-agent-receiver.ts` 的 `createProductionAgent`、`completeWithinDeadline`、`complete`、`observeOutboundDelivery`。

| 核对项 | 当前行为 |
|---|---|
| 开关与消息范围 | 默认关；real 生产工厂、正式 pipe、无 maxMessages/invalidOutbound 测试参数、开启配置才装 Collector。begin 要求 GROUP、原生 mentionState=MENTIONED、Signature、sender=requester 且与群分离、有效 ID/时间、type 1 或 49。原生 mention 取自 isMentioned；仅 TEXT_MENTION 的主动请求即使进入 Chat，也过不了 begin |
| 是否收尽 @ 交互 | 只覆盖走到采集点并有相应结算的子集。支持带引用的合格文字，保存 canonical 当前正文，未另存被引消息或媒体。Owner 私聊、Owner Chat、alias wake、纯被动消息、主动轮询、Owner dispatch 不在该集。生图等提前返回及真正的 voice/media 派发也不能按文本 ACK 收录；部分在 begin 之后返回的确定性文字回复可收录 |
| 成功与失败 | generated 只暂存。已接受文本 SENT 写 success/ack，已接受 FAILED 写 success/failed 与 OUTBOUND_FAILED；生成异常、已开始采集但无可 stage 正文/身份，走 failed/unknown、空回复与 GENERATION_FAILED。已生成但没有可接受的终态 ACK 可能完全无行；并非超时都会写 unknown。重启、容量淘汰、异步追加失败也会漏样本 |
| 数据字段 | v1 共 16 项：schema_version、interaction_id、scope_id、timestamp、trigger、user_message、assistant_reply、generation_status、delivery_status、quality_eligible、model、web_search_used、memory_used、latency_ms、message_id_hash、error_code。latency_ms 从 begin 至 submit，成功路径含等待 ACK 的时间。model/search 来自回复 outcome，确定性短路可为 null |
| Memory 标志 | receiver 在 retrieveForChat 返回后赋 `memoryUsed = memory.length > 0`。true 表示得到非空工作集；false 可包含服务缺席时的空数组；null 表示未到赋值点。无法用这三值确定是否运行提取、写入、淘汰哪条、哪条进 Prompt 或被答案采用 |
| 来源与后续召回 | scope_id 可将同群同请求者已收录的话放在一起，interaction_id 去重，message_id_hash 区分来源消息。MemoryRecord 没有这两个消息键，后续读取也不输出记录集合，不能建立“历史某句话 → 这条记忆 → 几周后被召回”的证明 |

**实际样本分布。** `src/interaction-corpus-stats.ts::interactionCorpusStats` 校验、按 interaction_id 去重。363 条、32 个有记录的 scope、363 条 eligible/文本 ACK、发送失败 0、生成失败 0、无效 0；32 个 scope 不是 32 位独立群友。UTC 事件月 2026-10/11/12 各为 76/148/139。16 个已知字段均出现于 363 行，额外字段行数为 0。memory_used 为 true/false/null 各 296/56/11，web_search_used 各 12/340/11，model 非空 352，error_code 非空 0。语料统计阈值 300 已达到；缺失 ACK 的分母未知，不能据此给出全站成功率或记忆质量比例。

**历史问题的证据边界。** 有授权时，可以按匿名 scope 核对 A 在已收录交互中的说法及最终文字；普通发言无此档案。某句是否入批、模型如何概括、哪个目标落盘、几周后被哪一轮选中、是否进入那次实际 Provider 请求，每一步都缺少至少一侧的关联键。事后找到相似回答只能构成待查案例。即使重新运行相同检索，当前记录状态也可能与当时不同。

## 4. 写入链路与六种结果

**自动路径。** `MemoryService.observeHumanMessage` 核验可用性、会话、请求者、正文和 messageId 去重；receiver 在群内缺可信 userContentSpan 时另记拒绝。按（群，请求者）分缓冲；批阈值 8，chatTriggered 满 3 可启动，5 分钟定时器也仅 flush 满 3 的缓冲。正在 flush 或未达门槛可继续 BUFFERED。每槽待处理上限 32，最近去重 ID 上限 512。达到条件后 `scheduleFlush → flushAsync → MemoryExtractor.extract → ChatService.completeStructured(phase=MEMORY_EXTRACTOR)`，默认独立 8 秒 deadline。M1/M2 是本批下标。

`src/memory-extractor.ts::extract` 规范化返回结构；`src/assistant-identity.ts::classifyMemoryKind/classifyMemorySubject/memoryKindWriteRejection`、`src/memory-service.ts` 的 `MemoryService.buildAutomaticRecord` 与 `validateContent` 决定 Kind、主体、scope 和安全边界。自动群域普通事实拒绝，特定请求者偏好可归回个人 scope。随后 `src/memory-evidence.ts::admitAutomaticEvidence` 检查类别、引用存在/范围/唯一性，拒绝纯推断；重复行为由 `src/memory-evidence-accumulator.ts::MemoryEvidenceAccumulator.addEvidence` 按不同来源消息累计，达 2 条才具备准入条件。批内引用不会持久化。可信度由规则导出，不是对玩笑、反话或第三方真实身份的验证。跨批 accumulator 使用进程内键和滑动 7 天 TTL；该内部键包含规范化候选文本，不宜直接写日志。

| 需要区分的状态 | 确认信号 | 尚不能下的结论 |
|---|---|---|
| 未执行提取 | 被动/确定性分支可由调用链确定；MEMORY_TRIGGER 的 NONE/SKIPPED 有具体原因，BUFFERED/pending 仅说明此刻留在缓冲 | 无提取日志不能证明某句从未进入后面的批。进程退出、缓冲溢出没有逐句终态 |
| 提取无候选 | 某批完成时 `candidates=0`，Provider phase 可另证调用有结果 | 该数为解析后数量。模型主动返回空数组、非 JSON、错误根结构、条目全被解析器丢弃可以相同；没有原始条数、解析拒绝统计 |
| 候选被拒绝 | MEMORY_CANDIDATE_POLICY 有 subject/kind/reason；MEMORY_EVIDENCE 有证据类、有效数、置信度档和原因；MEMORY_WRITE 可见 scope、安全/角色/内容/stale 等拒绝 | 部分拒绝只发 WRITE，成功路径没有统一的逐候选 kind/subject 对照。不能核对具体一句是否误被当作某人的事实 |
| 候选通过但未写入 | `MemoryStore.add` 同 scope 内容哈希重复返回 SKIPPED；slot 的 SKIP/replacedCount 或偏好 NOOP 另可见。Evidence 等待与策略拒绝也各有事件 | 批末 skipped 汇总多类结果；普通 SKIPPED 没有命中旧记录的 ID。Evidence ADMITTED 只在相应写成功后发出，不是所有候选的前置许可凭据 |
| 写入失败 | MEMORY_WRITE 可见 FAILED/INVALID/DISABLED 等，实际 I/O 异常另有 MEMORY_STORE SAVE FAIL/reason；Store 回滚内存快照 | SAVE 的 reason 通常只是异常类。逐项返回 FAILED 仍可计入 skipped，批本身 PASS 并消费；不会因此自动重试该项。flush 抛异常才回填缓冲，保留末 32 条，超时另有 MEMORY_BACKGROUND_TIMEOUT |
| 写入成功 | Store 临时文件写入、fsync、关闭、rename 成功后才发 SAVE PASS；服务报告 WRITTEN，部分路径另有 EVIDENCE ADMITTED。recordCount 为当时 live 条数 | 一次 SAVE 可同时软退役多条；计数不变也可成功更新。日志没有可靠的来源消息—候选—实际 recordId 对照 |

**显式与修订路径。** `tryHandleSelfAddressPreference → upsertAddressPreference` 可复用主记录、合并多条有效称呼并软退役其余项。`tryHandleRequesterPreference → upsertCurrentSlot/retireCurrentPreference` 处理闭集 SET/CLEAR，记录 operation、preference、枚举 value、role、PASS/NOOP/FAIL 与 reason。成功的偏好变更使 `invalidatePendingPreferenceEvidence` 增加内存 revision，旧候选可记录 STALE_PRESENTATION_PREFERENCE_EVIDENCE。该 revision 没有持久历史链。普通成员的自助偏好与通用 Owner 变更有不同权限。

`tryHandleExplicit → ChatService.completeStructured(MEMORY_MUTATION) → parseMemoryMutationDetailed → MemoryStore.add/update/delete` 要求 Owner、命令语法及可信 mention/body span；ADD 根据正文与 subject 判定可写 GROUP 或个人，UPDATE/DELETE 在授权集合中前后复核唯一目标。ADMISSION 的 role、文本形状、blocker 和 TRIGGER 的 MUTATION_NONE、TARGET_AMBIGUOUS、TARGET_NOT_FOUND 等可解释部分降级或失败。通用成功 WRITE 未记录操作类型、候选或旧新版本号，UPDATE 覆盖原内容，DELETE 软删。自动当前值槽由 `upsertCurrentSlot` 执行 INSERT/SUPERSEDE/SKIP，TEMPORAL_UPDATE 有 slot/action/replacedCount/result；它没有旧、新记录对应表。以上 Store 实现均在 `src/memory-store.ts`。

## 5. 召回、Prompt 和模型调用

| 步骤 | 真实调用与能核对的值 | 诊断断点 |
|---|---|---|
| 入口和查询 | 普通分支 `completeWithinDeadline → MemoryService.retrieveForChat` 使用 canonical question、conversationType/Id、requesterId/Role。MEMORY_READ 含个人 scope 类、selfIdentityQuery、result/reason；DIRECT 禁用、Store 不可用有分支 | 查询正文、scope 身份键不进该事件；提前返回、alias wake 或 Memory 服务缺席不会都有 READ |
| 授权和候选上限 | `personalScopeRules/groupScopeRule → MemoryStore.retrieve` 按 live、scopeType、scopeId、SHARED，按更新时间/ID 排序，每路先取 30；OWNER 按请求者，MEMBER 用群+请求者复合键，旧 MEMBER 身份再验来源群。随后 `readableRecords/filterRequesterScopedRecords` 排历史自动群记录、不安全种类或脏偏好等 | 没有全库/软删/越权/旧域不符/可读性排除/每路截断的分阶段计数。不能从 selected=0 断言库里没有记录 |
| 合并、排序与预算 | `orderForBudget → mergeScopedEligible` 在总 30 内先保留个人 20、群 10，余量互补。MEMORY_READ.personalCount/groupCount 是合并后分布。随后 `src/authorized-memory-working-set.ts::buildAuthorizedMemoryWorkingSet/emitMemoryWorkingSet` 按请求者个人、群及其他层次，再按词法分数、更新时间、ID 排序。默认 20 条、6,000 个内容字符，首条特殊保留 | eligibleCount、includedCount、includedChars、strategy、budgetTruncated 已有。两数之差可算本层淘汰数；无法反推此前每路被截断数，也无法点名谁排在预算外。没有额外语义检索模型 |
| 注入与例外 | working set 投影为 scope/content/kind 后交给 `src/chat.ts::ChatService.reply → buildUserPrompt → memorySection → requestFinalAnswer`。个人/群正文分别渲染。PERSONAL 称呼从普通列表移除，`src/requester-profile.ts::preferredAddressNameFromMemory` 仅在有唯一有效称呼时投影到 Current Requester Profile。存在歧义时可不展示；REQUESTER_PROFILE 有 present/source | working set 已丢弃 memoryId；预算条数不等于渲染条数。RETRIEVED_MEMORY_COUNT 是 Prompt 内从输入数组派生的事实。没有按条渲染回执、Prompt 来源清单或完整实发 Prompt |
| 最终请求与回答 | `ChatService.requestFinalAnswer` 发实际 messages，PROVIDER_CALL 带 phase/result/latencyMs/answerLength/msgIdToken，PROVIDER_CACHE_USAGE 有 model、token 数及 systemChars/userChars；部分字段依赖 Provider。控制字符修复、改写、搜索恢复可再次调用；`buildWebGroundingRepairUserPrompt` 使用专用证据/草稿输入，没有普通 Memory 列表 | 可定位请求的模型阶段，不能用第一次构造的 Prompt 代替最后一次。模型服务端请求 ID、逐条消费或注意力归因均无证据。MEMORY_TRUTHFULNESS_BOUNDARY 检查无依据的变更声称，无法判断事实引用是否准确 |

**定位顺序。** 历史存储是否有目标事实 → 是否匹配当时的授权查询 → 是否通过可读性与限额 → 是否进入 Working Set → 是否被该次实际调用渲染 → 输出语义是否正确。这六个判断不能互换。即使有请求级注入证明，也只能说明模型获得了该信息。回答与某条记忆一致，还可能来自当前问题、近期上下文或其他证据；模型实际如何使用为 UNVERIFIED。

## 6. 现有组件、日志与跨阶段关联

表中“运行日志”指 `src/persistent-runtime-log.ts::emitDiagnostic/PersistentRuntimeLogSink.writeStructured/PersistentRuntimeLog.write` 的本地事件。共同封套含 UTC 时间、进程名、组件、事件、PID，再加调用方提供的字段。Sink 可缺席，I/O 失败可降级。下表的运行日志沿用 §8 的轮转策略；stdout 是否另行保存、保存多久为 UNVERIFIED。

| 组件和位置 | 事件、失败诊断及敏感性 | 是否可归到一次交互 |
|---|---|---|
| transport、contract 与 `src/identity-observer.ts::logRequesterIdentity` | INBOUND_DISPATCHED 含 phase、status/result、conversationType、群/人 token、msgIdToken；REQUESTER_IDENTITY 在 stdout 给 source、sender/requester token 与相等性。可选 observeRawInbound 只记形状与 token。运行日志还可用 AGENT_DISPLAY_NAME 核对展示字段是否存在 | 入站与部分 Provider/出站可用短消息 token，能检查身份契约内部一致性，不能验证外部身份的现实真值 |
| receiver、pending、Collector | AGENT_REQUEST_DEADLINE 有预算、阶段、耗时、结果、msgIdToken；文本 staging 与 DELIVERY_ACK 有 outbound token、结果和拒绝原因。Collector 初始化/写盘有 enabled、write、短 scope 前缀、status 或 CORPUS_INIT_FAILED/CORPUS_IO_FAILED，正文只在 Corpus 文件 | ACK 在内存用完整 identity 严格匹配；日志用短 token。Corpus 写入事件没有 interaction_id/msgIdToken |
| MemoryService、MemoryExtractor、策略与 Store | §4 的 ADMISSION/TRIGGER/WRITE/CANDIDATE_POLICY/EVIDENCE/EVIDENCE_ACCUMULATOR/TEMPORAL_UPDATE、偏好 mutation、STORE；字段为枚举、计数、文字形状、结果。提取器本身无独立解析日志。后台超时可带触发 msgIdToken，定时批可无；structured Provider 有 phase 与耗时 | 多数 Memory 事件无 requestId、msgIdToken、batchId、candidateId 或 recordId。触发某批的消息不是批中所有证据；混合并发或重启后按时间猜配不可靠 |
| `MemoryService.inspectRequesterMemory`、`src/memory-inspection.ts::renderMemoryInspection` | MEMORY_INSPECTION 记录角色、分页、returnedCount、hasMore、truncated、result/reason。实际受权列表会成为该次回复内容，可被 Corpus 保存 | 自查走专门分支，仅说明当时的个人可见列表；不能重建普通 Chat 读取、群记忆或历史版本 |
| Working Set、Chat、answer guard | §5 的 READ、WORKING_SET、PROFILE、PROVIDER_CALL、CACHE_USAGE、MEMORY_TRUTHFULNESS_BOUNDARY、CHAT_RENDERER；AGENT_FINAL_ANSWER/AGENT_STRUCTURED_ANSWER 的 stdout 给载体、长度及清理结果。正常诊断不含候选、Prompt 或模型输出正文 | READ/WORKING_SET 无消息 token；Provider/guard 的短 token 可归请求与阶段，不能连接到记录集合或证明模型采用某条事实 |
| `src/context.ts::GroupContext.window/append`，receiver 注入 agent-receiver sink | 短期主动 transcript 使用 CONTEXT_READ/APPEND 记录读写条数、roomSize、阶段与结果；requester-local/ambient 的同名事件另有 scope、条数与过期诊断 | **同名键有例外**：GroupContext 这两处 msgIdToken 实际是原始 messageId 的末 6 字符，短 ID 可原样出现；不能和 transport 的 HMAC 前缀连接。现场仅按阶段统计到 4 次 read、3 次 append，未输出后缀值 |
| `src/group-conversation-context.ts::GroupConversationContextAssembler.assemble` 与 receiver | GROUP_CONTEXT_ASSEMBLY 记录 requester-local/ambient/topic 的 available/selected、各类裁剪、跨人跨群丢弃和 answerContextSources；GROUP_CONTEXT_RENDER 有当前 requesterToken、人数/条数和归因完整性 | 仅本次装配的计数，事件没有消息键。语义文本在短期上下文，不能据此恢复长期事实 |
| `src/group-topic-capsule.ts::GroupTopicCapsuleCompactor.schedule` / `GroupTopicCapsuleStore.addMany` | SENT 后按阈值后台压缩。GROUP_TOPIC_COMPACTION 有 eligibleEvents/Chars、selectedEvents、capsulesProduced、coveredEvents、providerCalled、reason/result；阈值不足、空结果、失败可见 | Provider 使用固定 TOPIC_CAPSULE 标记，批覆盖的 sourceEventIds 属于进程内主题数据，与 Memory evidence/interaction_id 不通 |
| `src/restart-continuity.ts::RestartContinuityStore.stage/commitSent/select/prune/save` | RESTART_CONTINUITY_STORE 有 operation、结果、原因、scopePresent、恢复/过期条数等；正文保存在单独的短期文件。匹配的普通群文字回复 SENT 后才可提交 | pending 中有 outbound 身份，恢复时用独立 scope 哈希/合成事件；不能充当记忆记录的 revision 或历史召回证据 |

**现有键的实际边界。**

- Wire 的 messageId、requestMessageId、outboundId 和 contentSha256 在一次生成到 ACK 的协议中可严格校验。Agent 日志的身份 HMAC 通常取 12 个十六进制字符，msgIdToken 默认取 6 个；会碰撞。生产 Agent 报 SHARED，未核验 Runtime 同盐，跨进程不能仅凭这一行认定成功。Owner Chat 等接口另有 requestId，普通 GROUP 没有贯穿 Memory 的统一 traceId。
- Corpus 独立本机盐，scope_id 是群与请求者的 HMAC，interaction_id 再绑定 scope 和消息，message_id_hash 使用独立域。稳定盐支持本地重启去重；不能通过截取 Corpus 哈希得到运行日志 token。弱时间相关或同一 scope 没有逐消息证明力。
- 自动缓冲暂存来源 messageId；批内 M 编号和 accumulator 来源摘要都不进持久记录。成功记录有 memoryId、scope/subject/kind、来源群/请求者、证据类别/次数/时间等，旧记录可能缺可选字段。没有来源消息或候选 ID，没有完整变更历史。原地 UPDATE 时即使同一 memoryId，其历史内容也可能不同。
- 读取阶段返回授权记录，Working Set 投影时去掉 ID；Prompt/API 日志没有补回。当前无法构造从一条 Corpus 记录出发，经候选、写盘、后续读取和实际 Prompt 的完整证据链。跨周输出可比较同一匿名 scope 下已保存的问答；日志轮转、版本变化和内容相似度都不能补成确定性关联。

## 7. 可观测性覆盖矩阵

状态评价的是列明的技术事件。交互关联单列评价；PASS 不代表语义正确或所有业务请求均被收录。

| 环节 | 当前是否可观察 | 现有数据来源 | 能否关联一次交互 | 主要缺口 |
|---|---|---|---|---|
| 消息进入 | PASS | INBOUND_DISPATCHED、AGENT_DISPLAY_NAME | 可，短消息 token/阶段 | 仅已到 Agent 的帧；非全群逐句档案 |
| 身份识别 | PASS | resolveIdentity、REQUESTER_IDENTITY、入站 token | 可核对该次契约与匿名 requester | 外部自然人真值未验证 |
| 记忆提取 | PARTIAL | BUFFERED、PROVIDER_CALL、TRIGGER 批末计数 | 部分，触发消息可带 token | 缺批成员及解析前后差异 |
| 人物归因 | PARTIAL | POLICY 拒绝字段、Store 当前 subject/kind/source | 通常不能指回原句 | 成功/被丢弃候选归属及语义正误不全 |
| 写入准入 | PARTIAL | ADMISSION、EVIDENCE、WRITE、偏好诊断 | 通常不能 | 缺逐候选统一决策关系 |
| 实际持久化 | PASS | STORE SAVE、WRITTEN/FAILED、原子保存与回滚 | 无稳定请求键 | 能确定某次文件保存结果，难归到一条历史消息 |
| 记忆更新 | PARTIAL | TEMPORAL_UPDATE、偏好 mutation、WRITE、当前 Store | 通常不能 | 原地 UPDATE 与新增可同形，缺旧新记录关系 |
| 记忆删除 | PARTIAL | 显式目标失败、偏好 CLEAR、WRITE、isDeleted | 通常不能 | 通用 DELETE 成功日志无目标/操作，软删未记录来源命令 |
| 候选召回 | PARTIAL | MEMORY_READ 分域计数 | 语料仅有布尔值 | 缺候选记录 ID、截断前数量 |
| Scope 过滤 | PARTIAL | scope 规则、分域后计数、合成隔离用例 | 通常不能 | 不知多少因权限、旧域或可读性被排除 |
| Working Set | PASS | MEMORY_WORKING_SET 计数、字符、策略、预算 | 无消息键 | 能核对选择规模，不能列出选中/淘汰记录 |
| Prompt 注入 | PARTIAL | buildUserPrompt、REQUESTER_PROFILE、Provider 阶段、离线渲染测试 | Provider 可关联，具体条目不能 | 缺实发阶段的来源凭据，称呼有二次投影 |
| 模型响应 | PASS | PROVIDER_CALL、guard/renderer、Corpus 最终文字、ACK | 模型阶段可关联；Corpus 单独关联其问答 | 原始输出、修复各稿及跨系统连接不完整 |
| 记忆使用效果 | PARTIAL | 已收录问答、自报纠正线索、truthfulness guard | 可评价可见回答；记忆因果不可归属 | 无真实语义标注或实际使用证明 |

**合计 14 环节：PASS 5、PARTIAL 9、MISSING 0、UNVERIFIED 0。** 宽环节内有可验证的子能力，因此矩阵没有整行 MISSING；来源消息到记录的持久映射、实际注入记录清单两项细粒度能力均为 MISSING。生产归因正确率、模型因果使用均为 UNVERIFIED。

## 8. 隐私、保存位置和留存

| 数据类别 | 内容、标识与位置 | 保留及清理的实际边界 |
|---|---|---|
| 运行诊断日志 | 默认 `%LOCALAPPDATA%\WeChatAgent\logs\agent-*.log`，可用 WECHAT_LOG_PATH 覆盖。记忆事件输出计数、枚举、token、文字形状。短期 GroupContext 的同名 token 暴露原始消息 ID 后缀（见 §6）。业务正文/完整 Prompt 不在这些事件字段内；通用 transport 有异常 detail/stdout，sink 的 sanitizeInline 是行格式清理，不能视为全局 DLP | 按 UTC 日/约 5 MiB 轮转，配置 7 天与 20 文件，rotate 时 best effort prune。**7 天目前不能作为删除保证**：formatStamp 生成 yyyyMMdd，prune 直接用它拼 UTC 日期，Node 得 Invalid Date，年龄比较不成立。临时目录保留一份 2000-01-01 文件并触发当日写入，旧文件仍在。数量检查在新文件首次 append 前运行，本机当时看到 21 个 agent 文件，按文件名没有早于本次 7 天截点的文件。未证实发生实际超龄泄露 |
| InteractionCorpus | 默认 `%LOCALAPPDATA%\WeChat-Agent\interaction-corpus\v1\<scope_id>\YYYY-MM.jsonl`，可用 WECHAT_INTERACTION_CORPUS_DIR 覆盖。群/人/消息标识通过根目录独立 .identity-salt（32 字节）生成 HMAC。正文精确命中的本群/当前请求者 ID 和部分凭据模式会替换，姓名、普通号码、第三方身份或私人事实仍可能保留。成功生成条目保存最终可发送文字，即使发送失败也可保留 | 按月分片，没有发现 collector 内按天删除。首次写某 scope 会读其月份做去重；幂等与保留期限是两件事。等待 ACK 上限 256、5 分钟（staging 时清理），异步追加、退出可能丢样；追加失败可使该 scope 本进程停写。独立控制台归档、备份、ACL 为 UNVERIFIED |
| Persistent Memory | 默认 `%LOCALAPPDATA%\WeChatAgent\memory\memory.json` 或 WECHAT_MEMORY_PATH。保存事实、原始 sourceSenderId/sourceConversationId、scopeId、memoryId 和 contentHash。MEMBER 复合键是长度编码，可还原其组成部分。正文校验与日志 HMAC 不会匿名化这份文件 | 无通用 TTL；DELETE 和 supersede 可保留软删旧内容，原地更新可覆盖旧值。证据时间不等于来源消息。Store 只作业务状态使用 |
| 临时群上下文、证据池 | `src/requester-local-context.ts`、`src/group-ambient-context.ts`、`src/group-topic-capsule.ts` 保存有界原文、角色/标签、主题摘要；自动缓冲含原消息和 ID；accumulator 在内存持有候选键/来源摘要 | requester-local 默认 120 分钟/50 条/8,000 字，ambient 30 分钟/30 条/4,000 字，topic 默认 24 小时、每群 8、选 3/2,400 字。缓冲/证据池在重启时消失。压缩和过期解释短期连续性，不能用来证明长期记忆删除 |
| 重启连续性 | `%LOCALAPPDATA%\WeChatAgent\continuity\restart-continuity.json`。单独的 scopeKey 用长度分帧 SHA-256，合成事件 ID，存受限请求和助手文字 | 2 小时读取有效期、每 scope 2 轮、最多 64 个 scope；内存 prune，后续 save 原子替换磁盘。空闲时不能将 2 小时等同为定时物理擦除 |
| 人工诊断样本 | 本轮没有创建。未来仅在授权范围中选取明确的自然交互，局部核对必要语义 | 先定参与者/用途/可阅人/到期日，遮蔽其他成员、身份和无关内容，仅留最短必要片段；默认报告只留分类与计数，不向外部模型或仓库发送语料 |

现有默认持久化链路未发现完整 Provider 请求、原始返回 JSON 或推理正文的专门档案。最终可发送回复在 Corpus、部分已送达回复在 continuity 中存在。凭据正则、哈希和“本地文件”均不能代替访问控制。外部 Provider 自身的数据政策、本机备份和外部采集工具超出本次证据。若只需趋势，可关闭独立 Corpus 开关并保留既有结构化诊断；本次没有改变开关或删减数据。

## 9. 难以定位的问题与分级

分级按独立问题组计数。没有调阅真实语义案例，因此不把无法计算错误率列为已发生的错误。

| 级别 | 数量 | 证据及业务含义 |
|---|---:|---|
| P0 | 0 项已证实 | 发现本地敏感数据面，但没有确认越权披露、生产泄露或现实伤害 |
| P1 | 0 项已证实 | 真实读取事件已证明关联缺失；目前无经授权核实的正常路径错误案例能同时证明实际业务损害和完全不可定位。实际发生率 UNVERIFIED |
| P2 | 5 | ① 来源消息 → 候选/解析/归因断链，真实空候选与坏返回可能同形。② 准入 → 目标记录/版本 → 落盘断链，Store 能判 I/O、部分拒绝和 slot 替代。③ 授权前后 → 工作集 → 实发 Prompt 断链，有聚合与离线路径但无逐记录佐证。④ 按天淘汰失效且文件数可超目标，年龄问题已离线复现，现场仍有数量轮转。⑤ 短期 transcript 将原始消息 ID 后缀记为 msgIdToken，既暴露标识片段，又可能导致错误关联；入站和 Provider 仍有真正的 HMAC 诊断 |
| P3 | 1 | 在已有授权和明确期限下人工复核少量自然问答的语义质量，例如玩笑、指代、旧事实、答对但来源不明。当前没有此类标签 |

例如，A 只在被动群聊提过的偏好，后来回答正确，近期上下文可能足以解释；A 原生 @ 过，几周后答错，现有资料通常不能排除当时只入缓冲、解析丢弃、作用域有误、后来被更新或当轮未渲染。即使看到 SAVE PASS、READ PASS 与模型 CLEAN 三种日志，也不能在没有连接证据时把它们归属于同一个事实。

## 10. 最小补齐契约与实施顺序（待人工审核）

| 阶段 | 直接复用的位置及最小增量 | 验收条件 |
|---|---|---|
| 1．先让已有结果可归请求、可按期删除 | 在 `src/persistent-runtime-log.ts` 修正 UTC 截点及文件数边界，`src/context.ts` 复用已有 identityToken 替换原始消息 ID 后缀；在 receiver 与 MemoryService 的现有 READ/WRITE/ADMISSION/TRIGGER/WORKING_SET 补现有消息 token。短 token 用作短窗查询；出现歧义返回不确定。后台独立使用批号、大小、触发类型，保留有上限的来源关联；timer 不借用无关前台请求 ID。提取器只增加解析状态、输入条目数/合法数/丢弃数，无法解析时原始数量记未知。继续使用既有 sink | 两个并发请求和一次 timer flush 下能分开六种结果；成功解析的空数组与非法响应可区分。临时目录验证跨月 UTC 过期、数量上限、活动文件保留及空闲期语义 |
| 2．仅对需要逐条核对的本机短期样本补关联 | Corpus 已启用且样本入选时复用其现有 interaction_id 算法，借现有异步写入队列输出短期关联事件，含来源 interaction_id（可用时）、批号/批内候选序号、合法证据的消息引用、kind/subject/scope、决策与 reason。对已写/被更新/被取代的**实际目标记录**加域隔离的匿名 recordToken 和版本标记，去重关联 Store 已命中的旧项。未采语料的来源可仅留短期请求 token。仅在现有筛选循环计每路限额前后数、可读性排除数；按授权域聚合，越权数量不得进入用户回复或 Provider。在 Working Set 内部保留诊断用引用，按每次实际调用的 phase/attempt 与个人/群/Profile 渲染结果汇总，旁路记录有界入选/注入 token。业务 DTO 与 Provider 输入继续保持现行最小字段 | 一组授权合成输入能把来源连到旧/新实际记录和指定的 Provider 尝试；能区分没有记录、规则排除、截断、预算淘汰、称呼抑制、专用修复无该段。无身份原值、正文、Prompt 或模型输出进入事件；重复、超时和多轮 repair 不产生虚假成功 |
| 3．观察自然流量并停止 | 阶段 1 可先独立上线观察，阶段 2 的详细诊断默认关。经人工审核后再在限定 scope/样本量内短期开启，只观察自然交互。建议最长 7 天的本地明细窗口并落实到期清理；明细放在短期运行诊断中，Corpus 月文件不扩充候选列表，也不随诊断到期删除。趋势只留不可回指的计数。需要跨周核对时，单独授权少数案例、期限与销毁方式 | 仅报告各阶段可归因数量、无法归因数量、记录留存和开销；授权人工标签区分“与事实一致”“与事实冲突”“证据不足”。样本达到约定上限或期限即结束 |

**文件和成本。** 核心候选文件为 `src/context.ts`、`src/production-agent-receiver.ts`、`src/memory-service.ts`、`src/memory-extractor.ts`、`src/authorized-memory-working-set.ts`、`src/persistent-runtime-log.ts`。逐记录采样需要 `src/memory-store.ts`、`src/interaction-corpus.ts`、`src/chat.ts`，并扩展对应现有测试。以上是预计修改面，本次只新增本报告。扩展现有筛选与渲染时计数，避免再扫全库；候选/工作集明细仅对样本启用且有上限。已有运行日志是同步 append，不能承诺零开销；优先扩充原事件，详细日志有界异步、可丢弃并计数，不等磁盘、不占发送/ACK 等待预算。无需新增模型调用，真实 P95/P99、日志字节与丢弃率尚未测量，上线前用合成并发核对。

**无需建设的能力。** 现阶段不需要新数据库/向量库、第二套身份/授权/发送状态机、全群原文采集、永久 trace 平台、逐次 Prompt/模型返回归档、多 Agent 或模拟群聊评测系统。无需为追溯而把 recordId、候选 ID 或身份标识加入实际 Prompt，也无需回填历史语料。审计到此结束，实施与生产观察留待人工审核。
