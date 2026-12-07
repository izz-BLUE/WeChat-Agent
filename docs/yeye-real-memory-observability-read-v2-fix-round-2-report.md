# YEYE Read Path V2 · 修复轮 2 报告

2026-12-07 · 分支 `feat/yeye-memory-observability-read-v2` · 基线 `173ca7b760ad2a3cfa4eac121119a300f1755e57`
工作树 `G:\跳槽计划\项目\WeChat-Agent-wt-memory-observability-read-v2` · **未提交，等待人工审核。**

本轮只处理独立审查 `docs/yeye-real-memory-observability-read-v2-independent-review.md` 的五项发现：一个 P1（Owner Chat 原始 UUID 入日志）与四个 P2（Planner / Vision 关联缺失、GROUNDING_REPAIR 注入漏报、Store 软删除与排序测试失效）。未改检索算法、权限、配额、排序、软删除生产逻辑、Prompt 正文与 Provider 业务决策。

---

## 1. 修复前问题与实际触发路径

| 编号 | 审查结论 | 真实触发路径 |
|---|---|---|
| P1-1 | Owner Chat 把 UI 请求 UUID 写进 stdout 与持久日志 | `parseOwnerChatEnvelope` 接受 UUID → `OwnerChatHandler.handle` → `ChatService.replyOwnerChat` 用该 UUID 作 `messageId`，V2 又把它当 `requestId` 传给 `reply` → `PROVIDER_CALL/STARTED`、`PROVIDER_CACHE_USAGE`、`AGENT_FINAL_ANSWER`、`PROVIDER_CALL/CLEAN` 四处落盘。基线 0 行，候选 3 行 stdout + 3 行持久日志。 |
| P2-1 | 群聊启用 WebSearchPlanner 后，结构化 Provider 调用无 requestId | `completeWithinDeadline` 构造 `searchRequest` 时只传 `msgIdToken` → `WebSearchExecutor.execute` → `WebSearchPlanner.plan` → `ChatService.completeStructured` 无第 7 参 → 该 phase 的 `PROVIDER_CACHE_USAGE` 与 `PROVIDER_CALL` 全部缺键。 |
| P2-2 | 追问已派发图片时绕过带 requestId 的入口 | 命中 `replyAboutGeneratedImage`（`generatedReference` 非空且无当前图片）→ 内部第二次 `chatService.reply(...)` 只传到 `media`，漏掉 `requestId`。该支路在记忆读取前返回，因此这条多模态请求的 `MEMORY_PROMPT_INJECTION`、`PROVIDER_CACHE_USAGE`、`PROVIDER_CALL` 全部缺键。 |
| P2-3 | GROUNDING_REPAIR 再次携带记忆派生称呼，但无注入事件 | 首次回答无 `[S1]` → `inspectGroundedSources` 得 0 → 走修复：prompt 由 `buildWebGroundingRepairUserPrompt` + `groupSpeakerAttributionContext` 组成，后者内含 `currentRequesterPromptSection`，其中 `preferredAddressName` 来自长期记忆。原注释以"该 prompt 不含长期记忆"为由跳过注入诊断。 |
| P2-4 | Store 软删除与排序测试是失效夹具 | b1 用 `store.add({...live, memoryId:'deleted-gone', isDeleted:true})`：`addDetailed` 的去重条件是"同 scopeType + scopeId + contentHash 且 `!existing.isDeleted`"，剪贴活跃记录的正文因此命中去重，返回 `SKIPPED`，Store 里从未出现该软删除记录。另有一处仅比较 `retrieve` 与 `retrieveDetailed`（同一实现的两个入口）。 |

---

## 2. 修改文件与函数

| 文件 | 函数 / 位置 | 改动 |
|---|---|---|
| `src/chat.ts` | `ownerChatCorrelationId()`（新增，1630） | UI UUID → `oc_<messageIdToken 小写>` 的内部关联 ID。 |
| | `replyOwnerChat()`（1647） | `messageId` 仍用 UI UUID（业务关联与 `msgIdToken` 不变），日志关联改用内部 ID。 |
| | `MemoryPromptSurface` / `MemoryPromptInjectionCounts`（122 起） | 新增 `memorySurface` 枚举，区分"完整记忆列表"与"仅 Requester Context"。 |
| | `countRequesterContextMemoryInjection()`（新增，1157） | 无记忆 section 的 prompt 只统计记忆派生字段。 |
| | `reply()` 的 `reportMemoryInjection`（1721） | 事件补 `memorySurface`。 |
| | GROUNDING_REPAIR 分支（2359–2365） | 把 speaker context 提为局部变量（值不变），并对其发一条 `MEMORY_PROMPT_INJECTION`。 |
| | `completeStructured()`（2445 起） | 新增第 7 参 `requestId?`，写入 `PROVIDER_CACHE_USAGE` 与 `PROVIDER_CALL`（CLEAN / EXCEPTION / DEADLINE）。 |
| `src/web-search-planner.ts` | `StructuredCompletion`、`WebSearchPlannerLike.plan`、`WebSearchPlanner.plan` | `requestId?` 追加在 `signal` 之后（保持既有 6 参调用兼容），透传给 `completeStructured`。 |
| `src/web-search-executor.ts` | `WebSearchExecutionRequest`、`execute()` | `requestId?` 字段 + 传给 `planner.plan`。 |
| `src/production-agent-receiver.ts` | 构造器 `completeStructured` 闭包（466） | 转发 requestId。 |
| | `searchRequest()`（1566） | 传入 `requestId`。 |
| | 图片追问调用点（1483）与 `replyAboutGeneratedImage()`（1899/1947） | 新增 `requestId?` 参数并传给 `chatService.reply`。 |
| | `createProductionAgent` 的 Planner 闭包（2202） | 转发 requestId。 |
| `src/memory-observability-read-v2.test.ts` | 见 §4 | 新增 6 个用例 + 测试替身。 |

`package.json` 本轮未改（专项脚本与全量链在上一轮已接入）。`src/memory-store.ts`、`src/memory-service.ts`、`src/authorized-memory-working-set.ts` 本轮未改。

---

## 3. 修复方案

**P1-1 · UI 标识与日志关联分离**
`messageId` 仍是 UI UUID，`msgIdToken` 因此逐字节不变（业务关联、幂等、处理行为不变）。日志关联改为 `oc_ + HMAC-SHA256(messageIdToken 域, UI UUID)[0:16]`：复用项目既有域分离匿名化规则，同一请求在同进程内稳定映射到同一 ID，原值不可逆；空值不会流出。`requestId` 字段保留（未删除），只是不再承载原值。

**P2-1 · Planner 贯通**
requestId 从 Receiver 一次生成处出发，沿 `searchRequest` → `WebSearchExecutor` → `WebSearchPlanner.plan` → `ChatService.completeStructured` 传递，落在该 phase 的 `PROVIDER_CACHE_USAGE` 与 `PROVIDER_CALL` 上；`msgIdToken` 保持原样，不新增第二套 ID。

**P2-2 · 图片追问贯通**
`replyAboutGeneratedImage` 增加可选 `requestId`（`completeWithinDeadline` 内该值本身是可选的，故保持可选），传给内部 `chatService.reply` 的最后一个参数。图片引用选择、视觉模型、prompt 内容均未动。

**P2-3 · GROUNDING_REPAIR 注入诊断**
`groupSpeakerAttributionContext(...)` 提为局部常量，同一字符串既进 prompt 又决定诊断（诊断绑定实际投递的字符串，不做假设）。新增 `countRequesterContextMemoryInjection`：`memorySurface=REQUESTER_CONTEXT_ONLY`，列表计数恒为 0（该 prompt 确实没有这两个 section），`addressPreferenceRoutedToProfileCount` 只在"requester 段真的渲染 + 该值可证明来自 working set"时为 1，`addressPreferenceExcludedFromMemorySectionCount` 恒为 0（没有 memory section 可"排除"）。同一事实不会既算列表行又算 requester 字段；runtime-only 字段不会被声称为长期记忆。

**P2-4 · 测试夹具与预期独立化**
新增 b3：4 条排序夹具（含同 `updatedAt` 的 `ord-a` / `ord-b`）+ 1 条唯一内容记录，用 `store.delete()` 真软删除，断言 `delete === true`、`recordCount` 不变、`liveRecordCount` 减一（证明记录仍在库且处于删除态）、`retrieveDetailed` 不返回、`matchedCount` 同步减一；顺序按手写期望 `['ord-newest','ord-a','ord-b','ord-oldest']` 校验。新增 b4：`FaultyReader` 测试替身（忽略软删除 / 颠倒排序），同一组断言必须抛出；并用交叉控制证明两个故障互不干扰、失败来自预期断言。生产检索代码未改。

---

## 4. 新增测试与负向测试

专项套件由 14 例增至 **20 例**（`MEMORY_OBS_READ_V2_SUMMARY passed=20 failed=0`）。

| 用例 | 覆盖 |
|---|---|
| g1 | 固定 UI UUID `c735eaa9-…abc1` 走真实 envelope → handler → Provider 桩：stdout 与持久日志均查不到原值（含去横线写法）；`PROVIDER_CALL/STARTED`、`PROVIDER_CACHE_USAGE`、`PROVIDER_CALL/CLEAN`、`AGENT_FINAL_ANSWER` 共用同一个 `oc_` ID；`msgIdToken` 仍等于 `identityToken(UUID)[0:6]`。 |
| h1 | 真实 `WebSearchPlanner` + 真实 `ChatService` + Provider 桩：`WEB_SEARCH_PLANNER` 的 cache-usage 与 provider-call 事件带与 `MEMORY_READ` 相同的 requestId；`FINAL_ANSWER` 沿用同值；`msgIdToken` 保留且不等于 requestId；stdout 同样带键。 |
| h2 | 真实 Receiver + 已 DISPATCHED 的合成 PNG（1×1 PNG，索引文件按 `sha256(conversationId+"\n"+messageId)/image.png` 布局写入，由真实 `GeneratedGroupImageStore` 恢复）：追问"你刚才画的猫是什么表情？"只发一次多模态请求，`PROVIDER_CACHE_USAGE`、`MEMORY_PROMPT_INJECTION`、`PROVIDER_CALL` 与 `GROUP_CONTEXT_ASSEMBLY` 同键。 |
| h3 | 首次回答无引文 → 真实触发一次 GROUNDING_REPAIR：两条注入事件同键；`FINAL_ANSWER` 报 `AUTHORIZED_MEMORY_SECTIONS`/selected=1/rendered=0/routed=1，`GROUNDING_REPAIR` 报 `REQUESTER_CONTEXT_ONLY`/selected=0/rendered=0/routed=1/excluded=0；并用 Provider 实收 prompt 验证修复 prompt 含 `preferredAddressName="小明"`、不含 `[Authorized Personal Memory]`、不含 `- 叫我小明`。 |
| b3 | 软删除 + 排序 vs 独立预期（见 §3）。 |
| b4 | 两个故障替身必须被同一组断言抓住 + 交叉控制。 |

b1 的失效夹具同步修正：去掉复制活跃记录的 `add`（会去重），改为唯一内容 + 真实 `store.delete()`；去掉"两个共用实现的入口互相 deepEqual"这条无鉴别力的断言。

**负向验证（修复被移除后用例必须失败）——已实测：**

| 临时改动 | 结果 |
|---|---|
| `replyOwnerChat` 回传原 UUID 作 requestId | g1 FAIL：`stdout carried the raw Owner Chat request id: c735eaa9-…` |
| `searchRequest` 不再传 requestId | h1 FAIL：`the planner cache-usage event is not joined to the request` |
| 图片追问第二次 `reply` 不传 requestId | h2 FAIL：`the vision provider call is not joined to the request` |
| 删除 GROUNDING_REPAIR 注入事件 | h3 FAIL：`both prompt phases must report their memory surface` |

四次临时改动均已还原，`diff` 确认与改动前逐字节一致；随后 tsc 与专项套件复跑通过。

---

## 5. 修复前后行为对照

| 场景 | 修复前 | 修复后 |
|---|---|---|
| Owner Chat 成功请求的日志 | 4 处字段 = 原始 UI UUID（stdout 3 行 + 持久日志 3 行） | 4 处字段 = 同一个 `oc_<16 hex>`；两通道均无原值；`msgIdToken` 不变 |
| 群聊 + Planner | planner 的 PROVIDER_CALL / CACHE_USAGE 无 requestId | 与同轮其他事件同键 |
| 图片追问 | 多模态请求的注入/缓存/调用事件无键 | 同键，且与 `GROUP_CONTEXT_ASSEMBLY`、`AGENT_REQUEST_DEADLINE` 一致 |
| GROUNDING_REPAIR | 无注入事件（注释声称"无长期记忆"） | 一条 `REQUESTER_CONTEXT_ONLY` 事件，如实报告被携带的称呼 |
| 软删除回归 | 夹具被去重跳过，断言恒真 | 真实软删除；记录仍在库、live 数减一、检索不返回 |
| 排序回归 | 只比较同一实现的两个入口 | 手写期望顺序 + 同时间戳按 memoryId 升序；排序颠倒会被抓住 |
| Prompt 文本 | — | 未变（§6） |
| 检索结果 | — | 未变（§7） |

---

## 6. Prompt 一致性验证

把基线 `HEAD` 的 `src/` 导出到系统临时目录并编译（临时目录内 `node_modules` 用 junction 指向本仓库），与工作树源码同进程加载、同输入对比，**未写入仓库任何文件**：

- `buildUserPrompt` 5 组变体（普通记忆 / 称呼偏好 + `requesterRuntime` / 空工作集 / 带 Web Search / OWNER_CHAT 早期返回）逐字节相等。
- 真实 `ChatService.reply` 的 Provider 请求（含 GROUNDING_REPAIR 二次调用，system + user）逐字节相等 —— 这正是本轮唯一动过的 prompt 构造路径（把 `groupSpeakerAttributionContext(...)` 提为局部变量）。
- 输出：`[PROMPT_EQUIVALENCE] compared=7 result=PASS`。

## 7. 检索结果一致性验证

同一批 36 条合成记录（MEMBER 12 / GROUP 12 / 其它 scope 12，含 5 条软删除、4 组同 `updatedAt`）分别灌入基线 `MemoryStore` 与工作树 `MemoryStore`，对 `maxCount ∈ {0,1,5,18,30}` 比较：

- `retrieve()` 的 memoryId 序列逐项相等（5/5）。
- `retrieveDetailed().records` 序列与基线 `retrieve()` 相等，且 `returnedCount` 与基线长度一致；`matchedCount/truncatedCount` 自洽。
- 输出：`[RETRIEVAL_EQUIVALENCE] cases=5 result=PASS`。

上一轮已被独立审查确认的 50 组 Store、961 组配额、16 组服务级读取、8 组 Prompt 结论不受影响：本轮未改这些实现，专项套件 a1–a3、b1–b4、c1–c2、d1–d2、e1–e4、f1 全部通过。

---

## 8. 全量测试结果

| 步骤 | 结果 |
|---|---|
| 五项专项（g1 / h1 / h2 / h3 / b3+b4） | PASS |
| Read Path V2 专项套件（`npm run test:memory-observability-read-v2`） | PASS，20/20 |
| `tsc --noEmit --incremental false` | PASS（0 error） |
| `git diff --check` | PASS（无空白错误） |
| `npm test`（build + 全量链） | **EXIT=0**，无 `failed≠0`、无断言失败；末项 interaction corpus PASS |

隔离性：全程 Provider 由本地 fetch 桩替代，Store/日志/图片索引都在 OS 临时目录，`WECHAT_LOG_TOKEN_SALT` 固定为测试值，不连生产微信、不读生产 MemoryStore、不调用真实 LLM、未改生产 `.env`。

---

## 9. 分级汇总

### P0
无。

### P1
无。P1-1 已修：Owner Chat 原始 UUID 不再进入任何日志通道。

### P2
无。四项 P2 已修：Planner 关联、Vision 关联、GROUNDING_REPAIR 注入可观测、Store 软删除/排序测试失效。

### P3（记录项，不在本轮范围）

**RP2R2-P3-01 语音意图结构化调用仍无 requestId**
`wantsVoiceReply` 直接调 `chatService.completeStructured(..., 'STRUCTURED_PROVIDER', signal)`，第 7 参为空。审查已明确"语音意图判断进入同一接口，无需重复计数"，且该调用不属于任何读路径观测目标。影响：该 phase 的 provider 事件无关联键。修复成本：需把 requestId 透传进 `wantsVoiceReply`。本轮按最小范围不做。

**RP2R2-P3-02 `PROVIDER_CONTROL_BOUNDARY` 的 BLOCKED/REGENERATED 仍无键**
既有事件（`src/chat.ts` 控制边界处），V1 起就无 requestId。影响：控制修复的"决策"事件无法与同轮其他事件按字段关联（但 `PROVIDER_CONTROL_REPAIR` 的 provider 事件已带键）。属既有结构，未在本轮范围。

---

## 10. 尚未解决 / 明确未做

- 未改 MemoryStore 检索、软删除生产逻辑、scope/权限、20/10/30 配额、20 条 / 6000 字符预算、排序规则、记忆提取写入策略、Prompt 正文、Provider 业务决策、Runtime 仓库。
- 未新增第二套请求 ID；`msgIdToken` 语义未改。
- 未给 OWNER_CHAT 分支发 `MEMORY_PROMPT_INJECTION`（该 surface 的 `memory` 恒为 `[]`，`buildUserPrompt` 在渲染 section 前返回）——保持上一轮结论。
- 未做 §9 两个 P3 记录项。

---

## 11. 停止状态

未提交 Git、未推送、未合并 main、未更新本地 main、未构建发布包、未改桌面入口、未重启生产 Agent、未改生产记忆数据、未改 Runtime。分支与全部工作区修改原样保留。

```ini
TASK=YEYE_MEMORY_OBSERVABILITY_READ_V2_FIX_ROUND_2

BASE_SHA=173ca7b760ad2a3cfa4eac121119a300f1755e57

BRANCH=feat/yeye-memory-observability-read-v2

OWNER_CHAT_UUID_PRIVACY=PASS

SEARCH_PLANNER_REQUEST_CORRELATION=PASS

VISION_REQUEST_CORRELATION=PASS

GROUNDING_REPAIR_INJECTION_OBSERVABILITY=PASS

STORE_SOFT_DELETE_TEST=PASS

STORE_SORTING_TEST=PASS

NEGATIVE_TESTS=PASS

PROMPT_BEHAVIOR_UNCHANGED=PASS

MEMORY_RETRIEVAL_BEHAVIOR_UNCHANGED=PASS

FOCUSED_TESTS=PASS

FULL_NPM_TEST=PASS

P0=0

P1=0

P2=0

P3=2

SOURCE_CHANGED=YES

COMMIT_CREATED=NO

GITHUB_PUSH=NO

LOCAL_MAIN_UPDATED=NO

PRODUCTION_DEPLOYED=NO

PRODUCTION_RESTARTED=NO

RUNTIME_MODIFIED=NO

PRODUCTION_MEMORY_MODIFIED=NO

FINAL_RESULT=PASS
```
