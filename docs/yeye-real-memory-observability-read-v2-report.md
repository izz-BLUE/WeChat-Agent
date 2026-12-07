# YEYE 长期记忆 Read Path V2 可观测性实施报告

TASK = YEYE_MEMORY_OBSERVABILITY_READ_PATH_V2
性质 = 读取链路可观测性增强。未改变记忆策略、权限、排序、Prompt 内容与 Provider 缓存结构。

```text
SOURCE_CHANGED=YES
TEST_CHANGED=YES
COMMIT_CREATED=NO
GITHUB_PUSH=NO
PRODUCTION_TOUCHED=NO
RUNTIME_MODIFIED=NO
PRODUCTION_MEMORY_MODIFIED=NO
READY_FOR_INDEPENDENT_REVIEW=YES
```

---

## 0. 基线核验

| 项 | 实际值 |
|---|---|
| BASE_SHA（任务给定） | `173ca7b760ad2a3cfa4eac121119a300f1755e57` |
| 本地 `main` | `173ca7b760ad2a3cfa4eac121119a300f1755e57` |
| `origin/main` | `173ca7b760ad2a3cfa4eac121119a300f1755e57` |
| GitHub `refs/heads/main`（`git ls-remote`） | `173ca7b760ad2a3cfa4eac121119a300f1755e57` |
| main 是否前移 | 否，三点一致 |
| 主工作区状态 | 仅 `?? docs/yeye-real-memory-observability-read-v2-audit.md` 与 `?? tools/`（均原样保留，未纳入本轮 diff） |
| 开发 worktree | `G:\跳槽计划\项目\WeChat-Agent-wt-memory-observability-read-v2`（创建前确认不存在） |
| 分支 | `feat/yeye-memory-observability-read-v2` |

任务书写"当前已知工作区只有未跟踪 `tools/`"，实际还有上一轮审计文档 `docs/yeye-real-memory-observability-read-v2-audit.md`。
两项都在主 worktree，均未修改、未提交、未删除。

其他 worktree：本轮创建前 `git worktree list` 共 19 条，本轮只新增 1 条，现在 20 条。未切换、未清理、未覆盖任何其他 worktree。

依赖：新 worktree 无 `node_modules`，从主 worktree 按同一 `package.json` 复制（`node_modules/` 已在 `.gitignore`，不进 diff）。

---

## 1. 代码交付

| 文件 | 类型 | 解决什么问题 |
|---|---|---|
| `src/memory-store.ts` | 修改 | 新增 `MemoryRetrieveResult` 与 `retrieveDetailed()`，把 `maxCount` 静默硬截断变成可计数事实（`matchedCount` / `returnedCount` / `truncatedCount`）。`retrieve()` 改为委托调用，返回类型、排序、去重、软删除、授权过滤全部不变。 |
| `src/memory-service.ts` | 修改 | ① `MemoryReadRequest` 增加可选 `requestId`；② 新增 `MEMORY_RETRIEVAL` 聚合事件；③ 三条静默可读性过滤与 requester-scope 过滤改为"同一判定顺序 + 首次命中计数"；④ `mergeScopedEligible` 拆出 detailed 版本，20/10/30 算术原样搬移；⑤ `MEMORY_READ` 与 `MEMORY_WORKING_SET` 带同一 `requestId`。 |
| `src/authorized-memory-working-set.ts` | 修改 | `emitMemoryWorkingSet()` 增加可选 `requestId`，字段与语义不变，仅在存在时追加。 |
| `src/chat.ts` | 修改 | ① 新增 `MEMORY_PROMPT_INJECTION` 事件与 `MemoryPromptInjectionCounts`；② 抽出 `resolvePreferredAddress()`（原 precedence 不变）以区分"Profile 的值是否来自 working set"；③ `buildUserPrompt()` / `rewriteUserPrompt()` 增加可选注入计数回调，Prompt 字符串逐字节不变；④ `reply()` / `requestFinalAnswer()` 增加可选 `requestId`，贯通到 Prompt 诊断、`PROVIDER_CALL`、`PROVIDER_CACHE_USAGE`、`AGENT_FINAL_ANSWER`；⑤ 保留 `msgIdToken` 原样。 |
| `src/production-agent-receiver.ts` | 修改 | 把接收端已生成的同一个 `requestId` 透传给 `retrieveForChat`、`GROUP_CONTEXT_ASSEMBLY`、`ChatService.reply`。未重新生成任何 id。 |
| `src/memory-observability-read-v2.test.ts` | 新增 | 14 个专项用例（A–F 全部覆盖，见 §3）。 |
| `package.json` | 修改 | 新增 `test:memory-observability-read-v2`，并把该测试插入 `test` 链（`inline`，紧接 write-v1 之后）。 |
| `docs/yeye-real-memory-observability-read-v2-report.md` | 新增 | 本报告。 |

未修改：`memory-models.ts`、`memory-relevance.ts`、`assistant-identity.ts`、`persistent-runtime-log.ts`、Runtime 仓库、任何配置/密钥/生产数据。

### 1.1 关键实现选择

**Store 截断判定**：`truncatedCount > 0` 才是截断证据。用例 `b1` 显式验证 `matched=30 / returned=30 / truncated=0`，证明 `returnedCount === MEMORY_ELIGIBLE_LIMIT` 不能当作截断结论。

**多条件命中不重复计数**：`readableRecordsDetailed()` 按原短路顺序逐条判定，第一个命中的规则计数后即 `continue`。用例 `c1` 用一条同时满足"历史 AUTOMATIC+GROUP"和"脏 requester 本地偏好"的记录，验证只计入 historical，并且三条规则计数之和精确等于 `matched - readable`。

**`addressPreferenceRoutedToProfileCount` 的证明链**（本轮最容易造假的地方）：

- Profile 实际渲染值由 `resolvePreferredAddress()` 唯一决定，precedence 与旧代码一致（runtime 值优先，否则取 `preferredAddressNameFromMemory(working set)`）。
- 计入 `routed` 的条件（全部满足才计）：
  1. 本轮 Profile section 真的渲染了（`requesterToken !== undefined`）；
  2. 渲染值可从 working set 证明：runtime 未提供值（此时唯一来源就是 working set），或 `preferredAddressSource === 'MEMORY_SELF_DECLARED'` 且该值与 working set 解析值相等；
  3. 该条 `ADDRESS_PREFERENCE` 的规范值等于渲染值。
- 上述任一不满足 → 计入 `addressPreferenceExcludedFromMemorySectionCount`，不声称已送达。
- 生产接收端的真实行为：`preferredAddressName` 只从 `preferredAddressNameFromMemory(memory)` 取（`production-agent-receiver.ts:1520`），`preferredAddressSource` 因而只在"确实来自 memory"时为 `MEMORY_SELF_DECLARED`。
- 用例 `e2` 用真实 Prompt 断言 `preferredAddressName="小明"` 存在且 `[Authorized Personal Memory]` 不含该行；用例 `e3` 构造 runtime 自带称呼（source=NONE）场景，验证必须报 `excluded=1 / routed=0`。

**`MEMORY_PROMPT_INJECTION` 的触发条件**：每次 `buildUserPrompt()` 构建含记忆 section 的 Prompt 一次。`OWNER_CHAT` 分支在渲染 memory section 之前就返回（该 surface 的 `memory` 恒为 `[]`），因此不产生该事件。同一 `requestId` 允许出现多条不同 `phase`。

---

## 2. 关联链路验证（真实运行日志，非构造）

一次性真实请求（生产 `ProductionChatAgent.complete` → `ChatService.reply` → stub provider），单一 `requestId` 贯穿全部事件：

```text
ANSWER=记得。🌴˙ᵕ˙
REQUEST_ID=req_4e19ae6c489c4910909cc81257b7011e

[MEMORY_READ] requestId=req_4e19ae6c489c4910909cc81257b7011e scope=MEMBER selfIdentityQuery=false
  personalCount=2 groupCount=1 candidateCount=3 selectedCount=3 result=PASS

[MEMORY_RETRIEVAL] requestId=req_4e19ae6c489c4910909cc81257b7011e scope=MEMBER
  personalStoreMatchedCount=2 personalStoreReturnedCount=2 personalStoreTruncatedCount=0
  groupStoreMatchedCount=1 groupStoreReturnedCount=1 groupStoreTruncatedCount=0
  personalReadableCount=2 groupReadableCount=1
  personalDroppedHistoricalAutomaticGroupCount=0 personalDroppedUnreadableKindCount=0
  personalDroppedDirtyRequesterLocalPreferenceCount=0 personalDroppedRequesterScopeCount=0
  groupDroppedHistoricalAutomaticGroupCount=0 groupDroppedUnreadableKindCount=0
  groupDroppedDirtyRequesterLocalPreferenceCount=0
  personalEligibleCount=2 groupEligibleCount=1
  personalQuotaDroppedCount=0 groupQuotaDroppedCount=0 result=PASS

[MEMORY_WORKING_SET] requestId=req_4e19ae6c489c4910909cc81257b7011e
  eligibleCount=3 includedCount=3 includedChars=17 budgetTruncated=false strategy=ALL_ELIGIBLE result=PASS

[GROUP_CONTEXT_ASSEMBLY] ... result=PASS requestId=req_4e19ae6c489c4910909cc81257b7011e

[MEMORY_PROMPT_INJECTION] requestId=req_4e19ae6c489c4910909cc81257b7011e msgIdToken=4336D5 phase=FINAL_ANSWER
  personalSelectedCount=2 groupSelectedCount=1 personalRenderedCount=1 groupRenderedCount=1
  addressPreferenceRoutedToProfileCount=1 addressPreferenceExcludedFromMemorySectionCount=0 result=PASS

[PROVIDER_CALL] requestId=req_4e19ae6c489c4910909cc81257b7011e result=CLEAN phase=FINAL_ANSWER latencyMs=2 answerLength=3 msgIdToken=4336D5

[PROVIDER_CACHE_USAGE] requestId=req_4e19ae6c489c4910909cc81257b7011e phase=FINAL_ANSWER model=test-model
  promptTokens=UNKNOWN cachedTokens=UNKNOWN cacheMissTokens=UNKNOWN cacheHitRate=UNKNOWN
  systemChars=25349 userChars=2550 msgIdToken=4336D5

[AGENT_FINAL_ANSWER] requestId=req_4e19ae6c489c4910909cc81257b7011e source=content contentPresent=true
  reasoningFieldPresent=false reasoningFields=NONE removedThinkingBlocks=0 unterminatedThinkingTag=false
  finalAnswerChars=3 latencyMs=2 phase=FINAL_ANSWER msgIdToken=4336D5
```

本次请求的读出结论：Store 有 2 条个人 + 1 条群记忆，无截断；可读性过滤 0 丢弃；配额 0 裁剪；working set 全收 3 条；Prompt 侧个人渲染 1 条 + 称呼偏好 1 条（走 Profile，可证明）；Provider 实际收到 `userChars=2550`。

### 2.1 各事件的产生条件（不得伪造完整链路）

| 事件 | 是否每次请求必然产生 | 条件 |
|---|---|---|
| `MEMORY_READ` | 是（记忆启用时） | 三次 emit：`STORE_UNAVAILABLE` / `DIRECT_MEMORY_DISABLED` / 正常 `PASS` |
| `MEMORY_RETRIEVAL` | 否 | 仅在"store 启用 + `conversationType=GROUP`"的正常读取路径产生；上述两条 FAIL/禁用路径不产生（原因已由 `MEMORY_READ.reason` 表达） |
| `MEMORY_WORKING_SET` | 与 `MEMORY_RETRIEVAL` 同条件 | — |
| `GROUP_CONTEXT_ASSEMBLY` | GROUP 且非 direct 路径 | 现有实现条件，本轮只在字段上追加 `requestId` |
| `MEMORY_PROMPT_INJECTION` | 每次 `buildUserPrompt` 构建一次 | `OWNER_CHAT` surface 不产生；`GROUNDING_REPAIR` 不产生（该 phase 的 prompt 构造器本就不接收 memory） |
| `PROVIDER_CALL` | 每次 provider 调用 ≥1 条 | `STARTED`（durable）/ `CLEAN` / `EMPTY` / `EXCEPTION` / `DEADLINE` |
| `PROVIDER_CACHE_USAGE` | 每次 provider 响应解析后 1 条 | 请求抛错且无响应时不产生 |
| `AGENT_FINAL_ANSWER` | provider 返回可解析最终答案时 | 仍为 stdout 单通道（现有设计未改），带 `requestId` |

用例 `a2` 验证"一次请求多次 Provider 调用"：首轮返回 provider 控制协议 → `PROVIDER_CONTROL_REPAIR` 二次构建与二次调用。断言两次 `MEMORY_PROMPT_INJECTION` 的 `phase` 分别为 `FINAL_ANSWER` / `PROVIDER_CONTROL_REPAIR`，且与 `PROVIDER_CACHE_USAGE` 共用同一个 `requestId`。

---

## 3. 测试结果

```text
FOCUSED_TEST=PASS        (14/14, src/memory-observability-read-v2.test.ts)
FULL_NPM_TEST=PASS       (exit 0；pretest=test:owner-chat 通过；test 链 79 个测试二进制全部通过)
TEST_SUITES=79 binaries + pretest
GIT_DIFF_CHECK=PASS      (仅 5 个源文件 + 1 个新测试 + package.json + 本报告)
```

专项用例（`[MEMORY_OBS_READ_V2_CASE] ... result=PASS` ×14）：

| 编号 | 用例 | 覆盖要求 |
|---|---|---|
| a1 | `single-request-joins-every-read-and-provider-event` | A1–A5 同一 requestId；单条 MEMORY_RETRIEVAL；phase=FINAL_ANSWER；msgIdToken 保留且不等于 requestId |
| a2 | `second-provider-phase-reuses-the-same-requestId` | A6 多次 Provider 调用不重新生成 requestId；A2 不同 phase |
| a3 | `legacy-callers-without-request-id-stay-compatible` | A7 缺失 requestId 时不发该字段、不自行造键 |
| b1 | `truncation-is-proven-by-matched-not-by-returned-30` | B：15/30/80 三档；软删除与跨 scope 不计入 matched；`retrieve()` 与 detailed 完全一致；`maxCount=0` 行为不变 |
| b2 | `retrieval-event-carries-store-counts` | B：真实链路中 35 → 30 / truncated=5 |
| c1 | `each-filter-counts-once-and-output-is-unchanged` | C：四规则各自计数准确；双命中不重复；records 内容与顺序不变 |
| c2 | `owner-read-path-keeps-its-behaviour` | C：OWNER 既有行为不变（requester-scope 过滤不生效） |
| d1 | `thirty-plus-thirty-becomes-twenty-plus-ten` | D：30/30 → 20/10，丢弃 10/20 |
| d2 | `short-personal-lends-its-reserve-to-group` | D：personal 不足 20 时剩余额度分配（5+25） |
| e1 | `personal-and-group-render-counts` | E：正常 PERSONAL / GROUP 记忆，计数与实际 Prompt 行一致 |
| e2 | `address-preference-is-proved-routed-to-the-profile` | E：ADDRESS_PREFERENCE 由 Profile 承载（以真实 Prompt 证明） |
| e3 | `address-preference-is-reported-excluded-when-not-carried` | E：无法证明送达时必须报 excluded |
| e4 | `empty-working-set-still-emits-and-reports-zero` | E：空 working set 仍产生事件且全 0 |
| f1 | `new-events-carry-no-raw-identifier-or-content` | F：无 messageId / requesterId / conversationId / scopeId / memoryId / 记忆正文 / 完整 Prompt / 全量 identityToken |

测试隔离：

- 全部使用 `mkdtempSync()` 临时目录（store 与持久日志），用完 `rmSync`。
- 持久日志显式传 `tokenSalt`，并固定 `WECHAT_LOG_TOKEN_SALT` 后才建测试；结尾恢复原值并清空 `setProcessSaltOverride(null)`。不依赖随机 HMAC 盐，未重新引入 `explicit-address` 的历史耦合问题。
- 新 worktree 内无 `.env`，`config` 走默认值；未读取、未覆盖生产 `.env`。
- provider 全部 stub；结构化调用（记忆提取器）在本套件内一律抛错，保证零额外 LLM 调用。

---

## 4. Git 状态

```text
BASE_SHA=173ca7b760ad2a3cfa4eac121119a300f1755e57
CURRENT_HEAD=173ca7b760ad2a3cfa4eac121119a300f1755e57   (worktree 未提交)
BRANCH=feat/yeye-memory-observability-read-v2
FILES_CHANGED=7  (5 源码 + 1 新测试 + package.json) + 1 新文档
WORKTREE_STATUS=
 M package.json
 M src/authorized-memory-working-set.ts
 M src/chat.ts
 M src/memory-service.ts
 M src/memory-store.ts
 M src/production-agent-receiver.ts
?? src/memory-observability-read-v2.test.ts
?? docs/yeye-real-memory-observability-read-v2-report.md
TOOLS_DIRECTORY_PRESERVED=YES   (主 worktree tools/ 原样，未触及)
OTHER_WORKTREES_PRESERVED=YES   (19 条既有 worktree 全部未改动，新增仅 1 条)
```

主 worktree `main` HEAD 仍为 `173ca7b`，`git status` 与开工前完全一致。

---

## 5. 风险分级

### P0
无。

### P1
无。本轮未修复任何业务缺陷；所有改动为诊断字段与计数，未改变读取判定、排序、配额、Prompt 内容或权限。

### P2

**RP2V2-P2-01 `MEMORY_RETRIEVAL` 不覆盖 store 不可用 / 直聊路径**

```
触发路径：MemoryStore 未启用，或 conversationType !== 'GROUP'。
影响：这两条路径只有 MEMORY_READ（带 reason=STORE_UNAVAILABLE / DIRECT_MEMORY_DISABLED），
      没有 MEMORY_RETRIEVAL。排查时需回落到 MEMORY_READ.reason 判断。
现有兜底：MEMORY_READ 的 result/reason 已能唯一解释这两种情况，无信息丢失。
建议：仅当后续需要"所有分支统一一条 retrieval 事件"时再补；本轮按最小方案不做。
```

**RP2V2-P2-02 `answerPreference` 之外的偏好类记忆仍无渲染证据**

```
触发路径：PERSONAL 侧 CONTENT_PREFERENCE / SOFT_STYLE_PREFERENCE 不进 Profile，
      仍按普通记忆行渲染，已在 personalRenderedCount 内计入，无需额外字段。
      但 [Requester Preference] 类运行时上下文不在本轮诊断范围。
影响：偏好型记忆只有"渲染行数"，没有"是否被模型采用"的证据。
现有兜底：属于设计内，且本轮明确不扩大到 Prompt 语义。
```

### P3

**RP2V2-P3-01 `MEMORY_PROMPT_INJECTION` 的 `routed` 依赖调用方正确声明 `preferredAddressSource`**

```
假设：除生产 receiver 之外的新调用方若只设置 preferredAddressName 而谎报
      MEMORY_SELF_DECLARED，会把"非 memory 来源"记为 routed。
真实可达性：当前仓库只有 production-agent-receiver 设置该字段（只从 memory 取值）；
      main.ts 旧路径根本不设置。无现实触发路径。
附带保守方向：证明不足时一律计入 excluded，不会虚假声称已送达。
```

**RP2V2-P3-02 `personalRenderedCount` 是结构性推导，不是逐条渲染记录**

```
实现：PERSONAL 渲染行数 = 选中条数 - PERSONAL ADDRESS_PREFERENCE 条数。
依据：memorySection 对 PERSONAL 只有 ADDRESS_PREFERENCE 一个跳过分支。
影响：若将来 memorySection 增加新的抑制分支而未同步此计数，二者会漂移。
现有兜底：用例 e1/e2 以真实 Prompt 断言行存在/不存在；无逐条日志（符合本轮约束）。
建议：新增抑制分支时必须同时更新 countMemoryPromptInjection。
```

---

## 6. 明确未做（与任务书一致）

未做 provenance 读取侧接入；未把 memoryId 注入 Prompt；未引入 `retrievalId` / `promptMemoryRef` / `workingSetDecision`；未产生逐条 Candidate / Filter 事件；未改 Store 数据结构；未引入 TTL；未调整 30/20/10/20/6000；未修 `GROUNDING_REPAIR` 记忆缺失；未新增 LLM 调用；未改 Runtime；未扩展 Provider 的 `memoryRenderedChars` 等额外诊断。

参数原值核对：`MEMORY_ELIGIBLE_LIMIT=30`、`MEMORY_PERSONAL_ELIGIBLE_RESERVE=20`、`MEMORY_GROUP_ELIGIBLE_RESERVE=10`、`MAX_WORKING_MEMORIES=20`、`MAX_WORKING_MEMORY_CHARS=6000`——均未修改（diff 中无这五个常量）。

---

## 7. 停止状态

未提交 Git、未推送、未合并 main、未构建正式发布包、未更新桌面启动入口、未停止或重启生产 Agent、未操作微信进程、未修改生产 MemoryStore、未触碰其他 worktree。

```text
SOURCE_CHANGED=YES
TEST_CHANGED=YES
COMMIT_CREATED=NO
GITHUB_PUSH=NO
PRODUCTION_TOUCHED=NO
RUNTIME_MODIFIED=NO
PRODUCTION_MEMORY_MODIFIED=NO
READY_FOR_INDEPENDENT_REVIEW=YES
```
