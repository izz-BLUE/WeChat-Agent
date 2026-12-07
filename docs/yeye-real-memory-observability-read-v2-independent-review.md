# YEYE Read Path V2 独立审查

2026-12-07 · `feat/yeye-memory-observability-read-v2` · **NOT_READY，暂缓合并，等待人工审核。**

| 审查对象 | P0 | P1 | P2 | P3 | 合并判断 |
|---|---:|---:|---:|---:|---|
| 指定三点 diff | 0 | 0 | 0 | 0 | HEAD 等于基线，分支没有可合并的 V2 提交 |
| 当前工作树候选实现 | 0 | 1 | 4 | 0 | Owner Chat 的日志新增原始 UI 消息标识，两个 Provider 入口缺少关联，另有一处称呼注入漏报和一处测试盲区 |

**原有读行为。** 在此次覆盖的输入上，授权、软删除、记录排序、Readable 过滤、配额、最终工作集以及普通回答的用户 Prompt 均与基线一致。已复现的生产差异集中在日志内容及其关联性。没有发现读出其他成员记忆、复活软删除记录或改变业务回复的证据。

## 版本与方法

在指定工作树执行 `git diff 173ca7b760ad2a3cfa4eac121119a300f1755e57...HEAD`，输出为空。`git rev-parse HEAD` 和 merge-base 均为该 SHA，左右差异提交数为 0，暂存区为空。六个已跟踪候选文件有未暂存修改，专项测试及已有实现报告未跟踪。以下源码行号均属于这份工作树快照。专项测试文件的 SHA-256 为 `9E156680A369B021BBCF33902749152C5F0FC15311913A9AA3A0BBA65F5BE54B`。

通过 `git show <基线>:src/<文件>` 直接取得原实现，在内存中加载基线和候选方法，用相同合成输入比对。Provider 由本地 fetch 桩替代，持久日志和测试数据位于临时目录。独立探针均未写回源码或构建目录。

## 逐项发现

### 1. P1 · Owner Chat 将 UI 消息所用的原始 UUID 写入日志

**位置与触发。** `src/owner-chat-contract.ts:93` 接受符合格式的请求 UUID。普通 Owner Chat 经 `src/owner-chat-handler.ts:107–113` 进入 `replyOwnerChat`，在 `src/chat.ts:1592` 把 UI 的 requestId 用作本条消息的 messageId。候选代码在 `src/chat.ts:1606` 将同一值再次作为日志关联键传给 `reply`。原始值由 `src/chat.ts:1684、2508、2516、2541` 进入日志。

**复现。** 将 `requestId=c735eaa9-0853-45c7-8fef-a4be7f38abc1`、文本“你好”、合法本地 Owner authority 及空的 recentContext 交给 `parseOwnerChatEnvelope → OwnerChatHandler.handle`，Provider 返回“收到。”。使用真实 PersistentRuntimeLog，在 flush 后查找完整 UUID。

| 相同输入 | 含完整 UUID 的 stdout | 含完整 UUID 的持久日志 |
|---|---|---|
| 基线 | 0 行 | 0 行 |
| 工作树 | 3 行，包括缓存用量、最终答案诊断、调用结果 | 3 行，分别为 PROVIDER_CALL/STARTED、PROVIDER_CACHE_USAGE、PROVIDER_CALL/CLEAN |

**影响和定级。** 这是本地 Owner Chat 的请求 UUID，同时充当该条聊天消息的原始标识。普通成功请求即可把原值持久化，故按明确的隐私副作用列 P1。观察到的暴露限于这个标识。普通微信群路径生成独立的 `req_<32 hex>`，本次没有观察到微信原始消息 ID、微信身份或记忆正文进入新增读日志。人工验收可用同一信封核对各事件仍可关联，同时两个日志通道均查不到输入 UUID。

### 2. P2 · 启用搜索 Planner 后，结构化 Provider 调用缺少 requestId

**位置与触发。** 群记忆已经在 `src/production-agent-receiver.ts:1508–1518` 读取。随后构造搜索请求时只传短消息 token（`src/production-agent-receiver.ts:1555–1573`）。Planner 调用见 `src/web-search-executor.ts:376–395`、`src/web-search-planner.ts:371–376`。生产接线在 `src/production-agent-receiver.ts:2198`，而 `ChatService.completeStructured` 的参数及其缓存、成功、异常事件均没有 requestId（`src/chat.ts:2368–2375、2406、2424–2438`）。

**复现。** 对专项测试相同的群 @ 请求启用实际 WebSearchPlanner，以桩替代 fetch，经 ProductionChatAgent.complete 执行。两次 Provider 请求中，WEB_SEARCH_PLANNER 的 PROVIDER_CACHE_USAGE、PROVIDER_CALL 均无 requestId；同轮 FINAL_ANSWER 的两个事件和 Receiver 收尾事件均有关联键。Planner 自己的 user prompt 可以包含授权记忆（`src/web-search-planner.ts:224–226、249`）。短消息 token 仍保留，可以辅助排查。语音意图判断也进入同一结构化接口（`src/production-agent-receiver.ts:937–939`），无需为同一接口重复计数。

### 3. P2 · 追问已派发图片时绕过了带 requestId 的 Chat 入口

**位置与触发。** Receiver 于 `src/production-agent-receiver.ts:995` 建立关联键。对已有图片的明确追问命中 `src/production-agent-receiver.ts:1481–1483`，在普通记忆读取前返回。`src/production-agent-receiver.ts:1936–1944` 的第二个 `chatService.reply` 调用只传到 media，遗漏末尾的 requestId。

**复现。** 使用同群唯一一张 DISPATCHED 的合成 PNG 和可用的桩视觉模型，向 ProductionChatAgent.complete 输入“你刚才画的猫是什么表情？”。桩收到一次含图片的多模态请求。该请求的 MEMORY_PROMPT_INJECTION、PROVIDER_CACHE_USAGE、PROVIDER_CALL 均无 requestId，同轮 AGENT_REQUEST_DEADLINE 有 Receiver 生成的 requestId。该支路没有执行 retrieveForChat，模型调用仍可完成。

### 4. P2 · Grounding 修复再次携带记忆称呼，注入事件漏掉该阶段

**位置与触发。** `src/chat.ts:2288–2310` 生成 GROUNDING_REPAIR，传入带 requester facts 的系统 Prompt 和 groupSpeakerAttributionContext。后者在 `src/chat.ts:1037` 加入当前请求者段，`src/chat.ts:1557–1559` 将其放入修复 Prompt。第 2307 行注释以“没有长期记忆”为由省略注入诊断。

**复现。** 为群请求提供 PERSONAL/ADDRESS_PREFERENCE“叫我小明”及同源 requesterRuntime，配置成功的 S1 检索结果，令第一个答案没有引文、第二个答案引用 [S1]。桩收到两次请求，缓存使用事件的两个 phase 均携带同一 requestId。第二次的 user prompt 含 `preferredAddressName="小明"`，system prompt 含 `PREFERRED_ADDRESS_NAME=小明`，两个 Authorized Memory 列表均未被拼入。实际只有 FINAL_ANSWER 的一条注入事件，routed=1。

**影响。** 常规事件的 Selected/Rendered 算术正确。按阶段核对 Provider 实际收到的记忆派生信息时，修复阶段只能从捕获的 Prompt 确认称呼。此项仅计为可观测性缺口。

### 5. P2 · Store 回归用例在排序颠倒、软删除过滤失效时仍可通过

**位置与触发。** `src/memory-observability-read-v2.test.ts:583–588` 比较的是共享同一实现的两个入口（委托见 `src/memory-store.ts:636–637`）。第 591 行复制活跃记录，沿用相同 scope 和正文，在 `src/memory-store.ts:198–212` 命中去重。用例未检查 add 返回值。

**复现。** 观测原用例的写入结果为 `deleted-gone: SKIPPED, rows 80 → 80`。另在独立 Node 进程中，仅对已加载的 Store 方法加内存替身，读取时将所有记录视为未删除，并反转返回数组；然后原样执行新增的 14 个用例。结果仍为 `passed=14 failed=0`。生产 Store 的基线差分另行通过。该发现是测试漏检，未观察到生产读取回归。

## 七项核验结果

| 核验项 | 独立证据与结论 |
|---|---|
| 1 · retrieveDetailed | `src/memory-store.ts:653–684` 保留原守卫、访问规则去重、软删除过滤和 scopeType/scopeId/visibility 三元匹配，按 updatedAt 降序、同时间按 memoryId 升序，最后截取。两种启用状态 × 五组访问规则 × 五个上限共 50 组与基线逐记录相等。独立预期顺序 `p02,a,z` 命中，已删除、不同 scope 和 PRIVATE 记录未混入 SHARED 结果。非正上限走短路，records 与计数均为零，这个分支没有扫描匹配总数。 |
| 2 · Readable 与配额 | `src/memory-service.ts:2178、2260、2632` 保留“历史自动群记录 → 不可读类型 → 脏偏好”的短路次序、MEMBER 旧 scope 的本群检验，以及 20/10 预留、总额 30、余量先个人后群的规则。对个人及群输入长度各取 0 至 30，961 组入选序列与基线逐项相等，两个 kept 数也与序列吻合。另对 8 种两侧数量 × MEMBER/OWNER 共 16 组比较 retrieveForChat 完整返回值，包含历史数据、越群旧 scope 和过滤项，全部一致。20/10/30 用于 eligible 阶段，后续仍受工作集条数及字符预算限制（`src/authorized-memory-working-set.ts:70–72、122–138`）。 |
| 3 · requestId | 普通群请求在 Receiver 生成一次，GROUP_CONTEXT_ASSEMBLY、Memory、Working Set、Chat 均收到同值（`src/production-agent-receiver.ts:995、1270、1517、1695`，`src/memory-service.ts:1107、1138–1142`，`src/authorized-memory-working-set.ts:197–204`）。实测 FINAL_ANSWER、PROVIDER_CONTROL_REPAIR、ADAPTIVE_SEARCH_FINAL_ANSWER、ANSWER_GUARD_REGENERATION、GROUNDING_REPAIR 的最终回答调用均可关联，EMPTY 与 EXCEPTION 也保留该键，DEADLINE 使用同一异常发射点（`src/chat.ts:2551–2557`）。外围调用的例外见发现 2、3。控制修复的调用事件有键，既有 PROVIDER_CONTROL_BOUNDARY 的 BLOCKED/REGENERATED 事件仍无键（`src/chat.ts:1727、1758`）。 |
| 4 · Selected / Rendered | `src/chat.ts:1085–1094、1108–1126、1460–1467`。Selected 数工作集输入项。Rendered 数对应列表实际渲染的记录条目，群称呼占一条，个人称呼跳过，空段的“（无）”计零。对 8 组称呼及 scope 输入，从生成的 Prompt 分段数出条目并比较计数，全部吻合；同组 user prompt 与基线字符串逐字一致。阶段覆盖例外见发现 4。 |
| 5 · ADDRESS_PREFERENCE | 对用户 Prompt 中的 `[Current Requester]`，已验证唯一称呼、冲突、非法值、无 requester 段、runtime 异值、同值但来源未确认、重复同值和群称呼。发现的 routed 数对应实际承载的个人记录数；同值两条可计 2，Profile 输出一个值。普通生产路径从授权工作集取称呼并注明来源（`src/production-agent-receiver.ts:1520、1636–1637`）。字段语义限于此用户段：直接 Chat 调用省略 requesterRuntime 时，实测 routed=1，用户段含“小明”，系统 Prompt 的 `[Current Requester Profile: TRUSTED_RUNTIME_FACT]` 段缺席（`src/requester-runtime.ts:30–40`）。因此不能把 routed=1 解读为已验证该系统段。另在 e3 的外部称呼/来源 NONE 输入下，user 段既有的 source 文案仍由“有称呼”决定（`src/chat.ts:1016、1020`），新事件按排除计数。 |
| 6 · 隐私 | 主群链路的消息短 token 来自 HMAC，检索和注入新字段承载计数、枚举及独立关联键。专项 f1 在真实持久日志逐一查找原消息 ID、后缀、成员、群、scope、memoryId、记忆正文和 Prompt 标记。其通过结论适用于该群样例；Owner Chat 的实际反例见发现 1。授权记忆按照原设计进入相应 Provider Prompt。 |
| 7 · 测试可信度 | a1 走真实 Receiver、Memory、Chat 和本地 Provider 桩，核对同一请求跨事件的值；a2 实际触发二次调用；c1/c2 核对幸存内容和 scope；e1/e2 检查桩收到的 Prompt。d1/d2 仅检查配额计数，未比对具体入选记录（`src/memory-observability-read-v2.test.ts:765–771、777–795`）。f1 仅检查所列持久事件（同文件 388–396、940–960），不覆盖 Owner Chat 或全部 stdout。排序与软删除的实际盲区见发现 5。 |

## 验证与交付

- `node --import tsx src/memory-observability-read-v2.test.ts` 从工作树源码运行，**14 通过，0 失败**。TypeScript 的 `node node_modules/typescript/bin/tsc --noEmit --incremental false` 及 `git diff --check HEAD` 均通过。
- `package.json:65、106` 已将专项用例接入独立脚本和全量链。本次按要求跳过全量 npm test；已有实现报告中的全量通过记录来自此前执行。
- **合并建议为暂缓。** 当前 HEAD 合并不会带入本次候选实现。人工审核应先确认 Owner Chat 原始 UUID 的处理，再核对请求关联与测试覆盖。此次唯一新增的仓库文件为本报告，未暂存、提交或推送。
