# 椰椰真实记忆写入链路可观测性 V1 交付报告

## 1. 开发前基线

| 检查项 | 核验结果 |
|---|---|
| Agent 仓库 | `G:\跳槽计划\项目\WeChat-Agent` (`izz-BLUE/WeChat-Agent`) |
| 基线 SHA (`HEAD` / `main` / `origin/main` / `git ls-remote`) | `935d43a90df517fca5bacfc1911820798e28105e`（四者完全一致） |
| 开发分支 | `feat/yeye-memory-observability-write-v1`（从 `main` 切出） |
| 当前提交状态 | `COMMIT_CREATED=NO`、`GITHUB_PUSH=NO`（`HEAD` 保持 `935d43a90df517fca5bacfc1911820798e28105e`） |
| 工作区基线 | tracked 工作区干净；原有未跟踪 `tools/` 及 `docs/yeye-real-memory-observability-audit-v1.md` 保持未改动；其余 18 个 worktree 未改动 |
| 生产配对边界 | 仅修改 Agent 源码与测试；未修改 Runtime (`c94944b9afbd3aec31932d7d6671f54011d421b5`)、生产发布目录 `E:\wxhook-artifacts\yeye-slim-final-release-20261206-152046-935d43a90df5`、生产 `memory.json` 或生产进程 |
| 密钥环境核验 | Windows 用户级环境变量已配置 `WECHAT_LOG_TOKEN_SALT`（未读取或导出明文值），生产 Agent 已以 `TOKEN_CORRELATION mode=SHARED` 运行 |

---

## 2. 实际根因

1. **写入链路关联断点**：主动请求入口未生成独立于原始微信 `messageId` 的 `requestId`；`MemoryService` 缓冲条目仅存原始 `messageId` 和正文，未保留每条消息的匿名来源引用与独立 `requestId`；后台 Flush 缺少 `batchId` 与逐候选 `candidateId`；`MemoryExtractor.extract` 将空响应、未闭合推理、非法 JSON、错误根结构与真实空数组统一吞为 `[]`。
2. **持久记录缺少来源溯源**：`MemoryRecord` 未记录支持该事实的匿名来源消息集合，跨批次 `MemoryEvidenceAccumulator` 仅保留内部去重键，导致日志 7 天轮转后无法回查事实依据；原地 `UPDATE` 与 `upsertAddressPreference` 也缺少随内容更新来源的约束。
3. **业务写入与落盘结果混同**：`MemoryStore.add` / `update` / `delete` / `upsertCurrentSlot` 未向调用方暴露结构化的 `memoryId`、`matchedMemoryId`、`supersededMemoryIds`、`saveResult` 与 `failureCategory`，且 `MEMORY_STORE operation=SAVE` 未携带 `batchId`/`candidateId`/`memoryId`。
4. **`src/context.ts` 原始消息 ID 后缀泄露**：`GroupContext.append`（L68）与 `GroupContext.window`（L106）直接记录 `messageId.slice(-6)`，既暴露原始消息 ID 末 6 位，又无法与 transport 的 HMAC `msgIdToken` 对应。
5. **`src/persistent-runtime-log.ts` 七天清理失效**：`formatStamp(date)` 输出紧凑格式 `YYYYMMDD`，但 `prune()` 第 429 行以 `new Date(`${todayStamp}T00:00:00.000Z`)` 解析，在 Node 中得到 `Invalid Date`（`NaN`），导致 `stamp.getTime() < retentionCutoff.getTime()` 恒为 `false`。此外，`tryParseStamp` 未校验日历合法性与后缀格式，且 `maxFiles` 溢出计数未计入即将首次落盘的新活动文件，清理失败时也缺少 stderr 诊断。

---

## 3. 修改文件和函数

| 文件 | 主要修改函数 / 类型 |
|---|---|
| `src/identity-observer.ts` | 新增 `MESSAGE_ID_TOKEN_LENGTH` (16)、`SOURCE_MESSAGE_REF_LENGTH` (24)、`MESSAGE_ID_TOKEN_DOMAIN`、`SOURCE_MESSAGE_REF_DOMAIN`、`hasStableTokenKey`、`messageIdToken`、`sourceMessageRef` |
| `src/persistent-runtime-log.ts` | 新增 `PersistentRuntimeLogOptions.now` / `unlinkFile`、`PersistentRuntimeLog.messageIdTokenFor`；修复 `tryParseStamp`、`utcDayCutoffMs`、`prune` 及 fail-open stderr 诊断 |
| `src/context.ts` | `GroupContext.append`、`GroupContext.window` 改用统一 `messageIdToken(messageId)` |
| `src/production-agent-transport.ts` | `ProductionAgentTransportServer.messageIdToken` 复用 `PersistentRuntimeLog.messageIdTokenFor` / `messageIdToken` |
| `src/production-agent-receiver.ts` | `ProductionChatAgent.complete`、`handleOwnerAliasWake`、`completeWithinDeadline` 生成独立 `requestId`，统一使用 16 位 `messageIdToken`，并向 `MemoryService` 传递 `requestId`、`sourceMessageId`、`sourceOccurredAt` |
| `src/web-search-router-shadow-report.ts` | `envelope` 中 `msgIdToken` 正则兼容 `{6,16}` |
| `src/memory-models.ts` | 新增 `MEMORY_PROVENANCE_VERSION`、`MEMORY_PROVENANCE_MAX_REFS` (32)、`MemoryRecordProvenance`、`provenanceStatusOf`、`buildMemoryProvenance`；扩展 `MemoryRecord.provenance?` |
| `src/memory-evidence-accumulator.ts` | 扩展 `EvidenceSourceReference`、`EvidenceAccumulatorContribution.sourceReferences?`、`EvidenceAccumulatorEntry.sourceProvenanceEntries`，在 `addEvidence` 中按 `sourceMessageKey` 跨批去重合并来源 |
| `src/memory-extractor.ts` | 新增 `ExtractorParseOutcome`、`MemoryExtractionResult`、`MemoryExtractor.extractDetailed`（`extract` 保持向后兼容） |
| `src/memory-store.ts` | 新增 `MemoryStoreSaveContext`、`MemoryStoreWriteResult`、`CurrentSlotDetailedWriteResult` 及 `*Detailed` 写入方法；`save(saveContext?)` 返回真实落盘结果与 `failureCategory` 并附带关联字段；`parseProvenance` 严格校验 v1 provenance；原地 `update`/`upsertAddressPreference` 覆盖内容时清理旧 provenance，`delete`/`retireCurrentPreference` 保留原事实 provenance |
| `src/memory-service.ts` | 扩展 `MemoryObservation`、`ExplicitMemoryRequest`、`BufferedEntry`；实现 `batchId`、`candidateId`、`resolveBatchEvidenceSources`、`MEMORY_FLUSH`、`MEMORY_CANDIDATE` 及扩展字段的 `MEMORY_TRIGGER`/`MEMORY_WRITE` |
| `src/memory-observability-write-v1.test.ts` | 新增 11 组全覆盖回归测试 |
| `src/memory-background-deadline.test.ts` | 在 25ms 重试预算前预热 Node 24 懒加载的 `Response` 解析器（消除冷启动抖动，未改变超时阈值或断言） |
| `package.json` | 新增 `test:memory-observability-write-v1` 并接入 `npm test` |

未修改文件确认：`src/authorized-memory-working-set.ts`、`src/chat.ts`、`src/interaction-corpus.ts` 均未改动。

---

## 4. `requestId` / `batchId` / `candidateId` 关联关系

```text
ProductionChatAgent.complete
  └─ requestId = req_<uuid32>（不来源于原始微信 messageId，不同请求绝不共享）
       ├─ AGENT_REQUEST_DEADLINE (requestId, msgIdToken)
       ├─ 显式写入/更新/删除 → MEMORY_WRITE / MEMORY_STORE (requestId, sourceMessageRef, memoryId, operation, saveResult)
       └─ MemoryService.observeHumanMessage
            ├─ 每条 BufferedEntry 保留自身 (requestId, occurredAt, sourceMessageRef)
            ├─ MEMORY_TRIGGER trigger=BUFFERED (requestId, msgIdToken, sourceMessageRef, pending)
            └─ scheduleFlush → flushAsync
                 └─ batchId = batch_<uuid32>（每次 Flush 独立，不消耗 MemoryStore 的 idFactory）
                      ├─ trigger = CHAT_TRIGGER | TIMER | OTHER（TIMER 时 requestId=NONE）
                      ├─ sourceMessageCount + distinctRequestCount + sourceMessageRefs
                      ├─ candidateId = <batchId>:c<1..N>
                      │    ├─ 仅通过服务端校验的 M1..M<batchSize> 映射到 sourceMessageRefs（无效/伪造标 UNKNOWN）
                      │    └─ MEMORY_CANDIDATE (batchId, candidateId, sourceMessageRefs, decision, reason, memoryId, operation, saveResult)
                      └─ MEMORY_STORE operation=SAVE (result=PASS|FAIL, batchId, candidateId, memoryId, mutationOp, failureCategory)
```

---

## 5. 来源消息 HMAC 契约

- **密钥来源**：复用 `src/identity-observer.ts` 既有 `WECHAT_LOG_TOKEN_SALT`（>= 16 UTF-8 字节）与 `setProcessSaltOverride` 机制。未引入新密钥管理系统。
- **域分离规则**（均为 HMAC-SHA256，绝不使用无密钥 SHA-256，绝不回退原始 ID）：
  1. `identityToken(raw)`：保持既有无前缀 12 位大写十六进制（兼容 C# UI `IdentityTokens.Token` 跨进程契约）。
  2. `messageIdToken(raw)`：域 `wechat-agent:message-id-token:v1\0<raw>`，**16 位大写十六进制**，空值返回 `NONE`。`context.ts`、`production-agent-transport.ts`、`production-agent-receiver.ts` 统一复用。
  3. `sourceMessageRef(raw, { requireStableKey: true })`：域 `wechat-agent:memory-source-message-ref:v1\0<raw>`，**24 位大写十六进制**（>= 16 位）。
- **缺密钥与重启稳定性**：
  - 配置 `WECHAT_LOG_TOKEN_SALT` (>= 16 字节) 时，`hasStableTokenKey()` 为 `true`，跨独立 Node 子进程重启产出字节一致的 `messageIdToken` 与 `sourceMessageRef`（已由双子进程回归验证）。
  - 缺少稳定密钥时，`messageIdToken` 使用进程随机 `FALLBACK_SALT` 输出 16 位 HMAC（绝不泄露明文），`sourceMessageRef(..., { requireStableKey: true })` fail-closed 返回 `null`，`provenance.status` 如实降级为 `UNKNOWN`，不会把随机盐伪装成可跨重启的 `VERIFIED` 来源。

---

## 6. `MemoryRecord.provenance` 数据结构

Schema 保持 `version: 1`，新增向后兼容的可选字段 `provenance?: MemoryRecordProvenance`：

```typescript
export interface MemoryRecordProvenance {
  version: 1
  status: 'VERIFIED' | 'PARTIAL' | 'UNKNOWN'
  sourceMessageRefs: Array<{
    ref: string        // 24 位大写十六进制稳定 HMAC，匹配 /^[A-F0-9]{16,64}$/
    occurredAt: string // ISO-8601 UTC 时间戳
  }>
  sourceMessageCount: number // 去重后的完整支持来源总数（含缺失 ref 的条目）
  truncated: boolean         // 超出 MEMORY_PROVENANCE_MAX_REFS (32) 时为 true
}
```

- **更新与删除规则**：
  - `ADD` / `SUPERSEDE`：新记录携带对应支持消息的 `provenance`；被取代的旧记录软删除并保留原 `provenance`。
  - 原地 `UPDATE`（含 `upsertAddressPreference` 原地覆盖）：先移除旧记录的 `provenance`，再写入新语句对应的 `provenance`，防止旧来源冒充新事实证据。
  - `DELETE` / `RETIRE_PREFERENCE`：仅软删除并记录删除命令的诊断 `requestId`/`sourceMessageRef`，不修改原事实 `provenance`。
  - 不写入 `requestId`、原始 `messageId` 或原始 `wxid`。

---

## 7. `EvidenceAccumulator` 跨批次来源处理

- `MemoryEvidenceAccumulator` 保持纯内存、不落盘、7 天滑动 TTL 契约。
- `EvidenceAccumulatorEntry` 新增 `sourceProvenanceEntries: ReadonlyMap<string, EvidenceSourceReference>`，以已有的 `sourceMessageKey` 为键保存 `{ ref, occurredAt }`：
  - 同消息重放不会重复计数或重复追加来源。
  - 跨批次 `REPEATED_BEHAVIOR` 达到准入门槛（2 条不同来源）时，将所有累积的 `sourceProvenanceEntries` 传入 `buildMemoryProvenance`，完整保留跨批次支持来源。
  - TTL 过期时随条目整体清除，不混入已过期的旧来源。

---

## 8. 写入诊断事件及字段

均通过既有 `PersistentRuntimeLog` / `emitDiagnostic`（stdout + 持久日志同源）输出，不新增第二套 Logger：

1. **`MEMORY_TRIGGER`（既有事件扩展）**：
   - `BUFFERED` / `NONE`：附带 `requestId`、`msgIdToken`、`sourceMessageRef`。
   - Flush 结束：保留 `trigger`/`role`/`result`/`candidates`/`written`/`skipped`，补充 `batchId`、`triggerKind`、`requestId`、`sourceMessageCount`、`parseOutcome`、`rawCandidateCount`、`parsedCandidateCount`、`parseRejectedCount`、`acceptedCount`、`rejectedCount`、`failedCount`、`durationMs`。
2. **`MEMORY_FLUSH`（批次生命周期）**：
   - 阶段：`FLUSH_STARTED` → `EXTRACTOR_INVOKED` → `EXTRACTOR_COMPLETED` → `CANDIDATES_PARSED` → `FLUSH_COMPLETED`。
   - 完整记录 `requestId`、`batchId`、`trigger` (`CHAT_TRIGGER`/`TIMER`/`OTHER`)、`sourceMessageCount`、`extractorInvoked`、`extractorResult` (`PASS`/`TIMEOUT`/`PROVIDER_ERROR`)、`parseOutcome`、`rawCandidateCount`、`parsedCandidateCount`、`parseRejectedCount`、`acceptedCount`、`rejectedCount`、`writtenCount`、`skippedCount`、`failedCount`、`durationMs`、`outcome`。
   - 明确区分六类结果：未执行提取 (`MEMORY_TRIGGER NONE/BUFFERED`)、提取执行但无有效候选 (`NO_CANDIDATES`) vs 解析失败 (`PARSE_FAILED`)、候选被策略/证据拒绝 (`ALL_REJECTED`)、去重跳过 (`ALL_SKIPPED`)、提取失败 (`EXTRACTOR_FAILED`)、落盘失败 (`WRITE_FAILED`)、实际持久化成功 (`WRITTEN`)。
3. **`MEMORY_CANDIDATE`（逐候选决策）**：
   - `stage=CANDIDATE_DECIDED`，记录 `batchId`、`candidateId`、`sourceMessageRefs`、`sourceRefStatus`、`kind`、`subjectType`（仅安全枚举）、`scopeType`、`decision` (`ACCEPTED`/`POLICY_REJECTED`/`EVIDENCE_REJECTED`/`SKIPPED`/`FAILED`)、`reason`、`memoryId`、`supersededMemoryIds`、`operation`、`result`、`saveResult`。
4. **`MEMORY_WRITE` & `MEMORY_STORE`（落盘区分）**：
   - `MEMORY_WRITE` 附带 `batchId`/`candidateId`/`requestId`/`memoryId`/`operation`/`saveResult` (`PASS`/`FAIL`/`NOT_ATTEMPTED`)/`failureCategory`。
   - `MEMORY_STORE operation=SAVE` 仅在临时文件 `writeSync` + `fsyncSync` + `closeSync` + `renameSync` 全部成功后才记 `result=PASS`，失败时回滚内存快照并记 `result=FAIL` 与 `failureCategory`，同时携带 `requestId`/`batchId`/`candidateId`/`memoryId`/`mutationOp`。

---

## 9. 日志清理修复

- **根因修复**：在 `src/persistent-runtime-log.ts` 用 `utcDayCutoffMs(todayStamp, retentionDays)`（基于 `Date.UTC(year, month - 1, day - retentionDays)`）替代失效的 `new Date(`${todayStamp}T00:00:00.000Z`)`。
- **严格托管范围**：`tryParseStamp` 仅匹配 `^{baseName}-(\d{4})(\d{2})(\d{2})(?:-\d{9})?\.log$` 且校验真实公历年月日。非本模块文件（`memory.json`、`restart-continuity.json`、`*.jsonl`、其他 `fileBaseName`）和格式异常文件名不会被删除。
- **数量上限与安全降级**：`maxFiles` 溢出计算计入尚未首次 append 的新 `activePath`，并永不删除当前活动文件；`unlink` 或目录读取异常通过 `reportStartupFailure('prune*', cause)` 记录 stderr 诊断且 fail-open，绝不阻断启动或后续日志写入。

---

## 10. `context.ts` 隐私修复

- 检查 `src/context.ts` 全部 124 行，确认仅两处诊断位置（`GroupContext.append` L68、`GroupContext.window` L106）。
- 两处均由 `messageId.slice(-6)` 替换为 `messageIdToken(messageId)`（16 位大写十六进制 HMAC），与 `ProductionAgentTransportServer`、`ProductionChatAgent` 生成完全一致的 Token，无明文后缀回退。
- 回归断言已输出：`RAW_MESSAGE_ID_SUFFIX_LEAK=FAIL`、`HMAC_TOKEN_CONSISTENCY=PASS`、`TOKEN_STABLE_ACROSS_RESTART=PASS`、`NO_RAW_FALLBACK=PASS`。

---

## 11. 历史 `MemoryRecord` 兼容性

- `MemoryStore.parseRecord` 在 `provenance === undefined` 时直接接受历史记录，不执行全量迁移或磁盘改写。
- `provenanceStatusOf(record)` 对无 `provenance` 的历史记录返回 `UNKNOWN`，不根据 `createdAt`/`updatedAt` 或文本相似度猜测来源。
- 现有 `retrieveForChat` 与权限/范围过滤逻辑保持不变。

---

## 12. 测试结果

| 测试项 | 命令 | 结果 |
|---|---|---|
| 新增专项回归 | `npm run test:memory-observability-write-v1` | PASS（11/11 场景通过，含子进程重启稳定性、7 天边界与失败降级、10 种写入终态、隐私零泄露） |
| 全量回归（含 `pretest` + 78 个测试脚本） | `WECHAT_IMAGE_SEMANTIC_ADMISSION_ENABLED=0 WECHAT_IMAGE_ADMISSION_ENABLED=0 WECHAT_INTERACTION_CORPUS_ENABLED=0 npm test` | PASS（78/78 全部通过，exit code 0） |

注：本地工作目录 `.env` 开启了图片语义预判等生产特性开关，与 `source-test` 归档隔离测试一致，全量 `npm test` 需以默认关闭开关运行 `image-intent-planner.test.js` 等默认开关断言。另修复了 `src/memory-background-deadline.test.ts` 在 Node 24 下首次 `new Response().json()` 冷启动约 31-45ms 触发 25ms 重试预算的预热问题。

---

## 13. 性能与日志增量评估

- **LLM 调用增量**：`0`（不增加任何模型调用，不改变 Prompt）。
- **前台热路径影响**：`requestId`（`randomUUID()`）与 16/24 位 HMAC-SHA256 均为微秒级内存计算；自动 Flush 仍为后台异步执行，不阻塞群聊回复；日志 I/O 保持 fail-open，异常不影响记忆决策或回复。
- **日志增量**：单条 `BUFFERED` 仅增加约 70-100 字节；每次实际 Flush 增加 5 条 `MEMORY_FLUSH` 生命周期行 + 每候选 1 条 `MEMORY_CANDIDATE` 行（均受现有 5 MiB 轮转、20 文件上限与已修复的 7 天清理约束）。
- **`memory.json` 增量**：每条新写入记录增加 1 个有界 `provenance` 对象（最多 32 个 `{ ref, occurredAt }`，单条单来源约 130 字节）。

---

## 14. 隐私风险复核

- 已通过专项与全量隐私测试验证：原始群聊正文、原始微信 `messageId` 及其后缀、原始 `wxid`/群 ID、真实昵称、完整 `MemoryRecord.content`、Prompt、Extractor 原始 JSON、Accumulator 内部规范化文本键均不进入任何新增日志或 `provenance`。
- `MEMORY_CANDIDATE` 的 `subjectType` 仅允许闭集枚举（`CURRENT_REQUESTER`/`OTHER_MEMBER`/`GROUP`/`ASSISTANT`）。
- 唯一长期持久化标识为 24 位域隔离 HMAC `sourceMessageRef`（依赖 `WECHAT_LOG_TOKEN_SALT`，不可逆且绝不明文回退）。

---

## 15. 遗留问题及第二批接口建议

1. **`src/chat.ts` `msgIdToken` 长度统一（P2，留待第二批）**：本轮按边界不修改 `src/chat.ts`，其 L1517 / L2317 仍使用 `identityToken(messageId).slice(0, 6)`（已为 HMAC，无原始 ID 泄露，但与新 16 位 `messageIdToken` 长度不同）。建议第二批接入召回与 Prompt 注入观测修改 `src/chat.ts` 时一并切至 `messageIdToken(messageId)`。
2. **第二批接口衔接建议**：
   - 将本轮在 `ProductionChatAgent.complete` 生成的 `requestId` 向下透传至 `MemoryService.retrieveForChat`、`AuthorizedMemoryWorkingSet`（内部诊断字段保留 `memoryId`）及 `ChatService.reply`。
   - 召回诊断可直接按 `memoryId` 关联本轮已落盘的 `MemoryRecord.provenance.sourceMessageRefs`，从而闭合“来源消息 → 候选 → MemoryRecord → 跨周召回 → Working Set → 实发 Prompt”全链路证据。
   - 生产环境部署前需核验启动环境中 `WECHAT_LOG_TOKEN_SALT` 保持跨版本不变，否则更换盐值会导致新旧 `sourceMessageRef` 不可比对。
