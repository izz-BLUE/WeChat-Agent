# 椰椰第一批记忆写入链路可观测性（Write Path V1）独立 Clean-Room 审查报告

- **审查任务**：`YEYE_MEMORY_OBSERVABILITY_WRITE_V1_CARBON_REVIEW`
- **审查模式**：独立 Clean-Room 只读架构、安全与源码审计（不信任既有开发报告结论，全部结论由真实源码、完整 Git Diff、隔离沙箱全量测试及 OS 级故障注入反例独立重建）
- **审查时间**：2026-12-07（UTC+8）
- **审查结论**：**`READY`**（`P0=0`、`P1=0`、`P2=4`、`P3=3`；三大核心契约——群友来源归属正确性、Store 成功报告与磁盘落盘一致性、重启恢复状态一致性——均通过源码与故障注入独立证明，允许合入并进入第二批开发）

---

## 1. Git 基线和工作区状态

独立执行 `git status`、`git rev-parse`、`git ls-remote`、`git diff` 与 `git worktree list` 核验结果如下：

| 核验项 | 实测值 | 状态 |
|---|---|---|
| 仓库路径 | `G:\跳槽计划\项目\WeChat-Agent` (`izz-BLUE/WeChat-Agent`) | PASS |
| 当前分支 (`CURRENT_BRANCH`) | `feat/yeye-memory-observability-write-v1` | PASS |
| `HEAD` / 分支 SHA / `origin/main` / 远端 `refs/heads/main` | `935d43a90df517fca5bacfc1911820798e28105e`（四者完全一致） | PASS |
| 暂存区状态 (`git diff --cached --stat`) | 空（0 staged） | PASS |
| 新提交 / 远端推送 | `COMMIT_CREATED=NO`、`GITHUB_PUSH=NO` | PASS |
| `git diff --check` | 0 空白/冲突标记错误（仅 Git Windows LF→CRLF 常规提示） | PASS |
| 其他 Worktree 与生产隔离 | 其余 18 个 worktree 未触碰；未连接或读取生产 Agent、生产 `.env`、生产 `memory.json`、Runtime 或微信进程 | PASS |

---

## 2. 实际修改文件

### 2.1 已跟踪修改文件（13 个，`1305 insertions(+), 149 deletions(-)`）

| 文件 | 行数变更 | 独立核实的实际改动范围 |
|---|---|---|
| `package.json` | `+2 / -1` | 新增 `test:memory-observability-write-v1` 并串入 `npm test` |
| `src/identity-observer.ts` | `+75 / -0` | 新增 `MESSAGE_ID_TOKEN_LENGTH`(16)、`SOURCE_MESSAGE_REF_LENGTH`(24)、域常量、`hasStableTokenKey`、`messageIdToken`、`sourceMessageRef` |
| `src/context.ts` | `+3 / -2` | `GroupContext.append`（L69）与 `GroupContext.window`（L107）将 `messageId.slice(-6)` 替换为 `messageIdToken(messageId)` |
| `src/production-agent-transport.ts` | `+2 / -1` | `ProductionAgentTransportServer.messageIdToken`（L687）统一委托 `messageIdTokenFor` / `messageIdToken` |
| `src/production-agent-receiver.ts` | `+17 / -5` | `complete`（L995）与 `handleOwnerAliasWake`（L661）生成独立 `req_<uuid32>` 并统一切换 16 位 `msgIdToken`；向 `MemoryService` 透传 `requestId`、`sourceMessageId`、`sourceOccurredAt` |
| `src/web-search-router-shadow-report.ts` | `+1 / -1` | `envelope` 中 `msgIdToken` 校验正则由 `{6,12}` 放宽至 `{6,16}` |
| `src/memory-models.ts` | `+104 / -0` | 定义 `MemoryRecordProvenance`（v1，上限 32 条）、`provenanceStatusOf`、`buildMemoryProvenance`；扩展可选字段 `MemoryRecord.provenance?` |
| `src/memory-evidence-accumulator.ts` | `+24 / -1` | `EvidenceAccumulatorEntry` 增补 `sourceProvenanceEntries`，在 `addEvidence` 中按既有 `sourceMessageKey` 跨批去重保留 `{ ref, occurredAt }` |
| `src/memory-extractor.ts` | `+72 / -9` | 新增 `extractDetailed`（保留 `extract` 兼容包装），输出 `ExtractorParseOutcome` 及 `rawCandidateCount` / `parsedCandidateCount` / `parseRejectedCount` |
| `src/memory-store.ts` | `+348 / -52` | 新增 `*Detailed` 写入方法与 `MemoryStoreSaveContext`；`save` 返回 `{ ok, failureCategory }` 并在 `MEMORY_STORE` 附带关联键；原地 `update` / `upsertAddressPreference` 剥离旧 `provenance`；软删保留原 `provenance`；`parseProvenance` 严格校验 v1 结构 |
| `src/memory-service.ts` | `+556 / -57` | 缓冲条目保存独立 `requestId`/`occurredAt`/`sourceMessageRef`；实现 `batchId`、`candidateId`、`resolveBatchEvidenceSources`、`MEMORY_FLUSH`、`MEMORY_CANDIDATE` 及扩展 `MEMORY_TRIGGER`/`MEMORY_WRITE` |
| `src/persistent-runtime-log.ts` | `+98 / -21` | 新增 `now`/`unlinkFile` 注入与 `messageIdTokenFor`；用 `utcDayCutoffMs` 修复 `YYYYMMDD` `Invalid Date` 7 天清理失效；收紧 `tryParseStamp` 托管匹配；修正 `maxFiles` 新活动文件计数并增加 `stderr` fail-open 诊断 |
| `src/memory-background-deadline.test.ts` | `+2 / -0` | 在 25ms 重试断言前预热一次 `completionResponse('[]').json()`，未放宽超时阈值、未弱化任何断言 |

### 2.2 未跟踪条目（4 项）

- `src/memory-observability-write-v1.test.ts`：本轮新增 11 组专项回归测试（1,108 行）。
- `docs/yeye-real-memory-observability-write-v1-report.md`：本轮开发交付报告。
- `docs/yeye-real-memory-observability-audit-v1.md`：前置只读审计基线文档。
- `tools/`：既有历史未跟踪目录（`ImagePhase2BAnalyzer`，2026-10-21），与本轮无关且未改动。

未修改边界确认：`src/chat.ts`、`src/authorized-memory-working-set.ts`、`src/interaction-corpus.ts` 均零改动。

---

## 3. Provenance 正确性

从 `src/production-agent-receiver.ts` → `src/memory-service.ts` → `src/memory-evidence.ts` → `src/memory-models.ts` 全调用链逐行核查并在隔离沙箱构造反例验证：

1. **跨群友物理分槽隔离（根绝跨人串线）**：
   - `MemoryService.observeHumanMessage`（`src/memory-service.ts#L741`）按 `key = "${conversationId}\u0000${requesterId}"` 隔离 `PendingSlot`；群聊入口在 `userContentSpan.trust !== 'VALID'` 时拒绝入缓冲（`src/production-agent-receiver.ts#L1485`），且 `quotedContext` 独立于 `question.text`，不进入 `observeHumanMessage`。
   - **反例实测（群友 A「我最近喜欢玩 PUBG」vs 群友 B「我最近喜欢玩原神」同群交错并发发言）**：A 与 B 在进入提取器前即分属不同 `PendingBuffer`，产出的两条 `MemoryRecord` 分别绑定各自 `MEMBER` 复合 `scopeId`，Candidate A 的 `provenance.sourceMessageRefs` 仅含 A 的 `msg-A-1` HMAC 引用，Candidate B 仅含 B 的 `msg-B-1` HMAC 引用，交叉检索与磁盘 JSON 均零串扰。
2. **同批次多候选与多 `requestId` 精确归属**：
   - 每条 `BufferedEntry` 独立持有自身的 `(requestId, occurredAt, sourceMessageRef)`（`src/memory-service.ts#L753-L764`）。
   - `buildAutomaticRecord`（`src/memory-service.ts#L2010-L2014`）**仅**将通过 `admitAutomaticEvidence` 校验的 `gate.validRefs`（如 `['M2', 'M4']`）映射为对应下标的 `BufferedEntry`，绝不将整批 `batch` 的全部消息挂到单个 Candidate 上。
   - Timer Flush（`flushPendingBuffers` → `trigger='AUTO_TIMER'`）在 `flushAsync`（L1535）显式令 `requestId = undefined`（日志记为 `NONE`），而每条 `BufferedEntry` 落盘时仍从自身缓存的 `sourceMessageRef` 与 `occurredAt` 生成精确 `provenance`。
3. **模型伪造引用防御（Fail-Closed）**：
   - `admitAutomaticEvidence`（`src/memory-evidence.ts#L217-L230`）强制每个引用匹配 `/^M[1-9][0-9]*$/u`、`1 <= index <= batchSize` 且批内无重复。
   - **对抗样本实测**：构造 `['M1','M1']`（重复引用冲抵阈值）、`['M4']`（批大小 3 时越界）、`['M0']`、`['M01']`（前导零）、`['M1','M99']`（半真半假混合）及 `['forged-msg-id']`，5 类伪造候选全部被 `EVIDENCE_INVALID` 拦截，写入记录数为 `0`，且伪造字符串不进入任何日志或 `memory.json`。
4. **缺失来源降级语义**：
   - 单来源缺失 `messageId` 或未配置稳定盐（`sourceMessageRef === null`）时，`buildMemoryProvenance` 输出 `status: 'UNKNOWN'`、`sourceMessageRefs: []`、`sourceMessageCount: 1`。
   - 多来源中部分有稳定 `ref`、部分缺失时，`missingCount > 0 && sourceMessageRefs.length > 0`，准确标记为 `status: 'PARTIAL'`。

---

## 4. EvidenceAccumulator 来源归属

核查 `src/memory-evidence-accumulator.ts` 与 `src/memory-service.ts#L2033-L2089`，并通过沙箱专项反例验证：

1. **跨批次合并与同源去重**：`addEvidence` 以 `sourceMessageKey = SHA256([conversationId, requesterId, messageId])` 为键维护 `sourceProvenanceEntries` Map。跨批次的两条不同消息准确合并为 2 条 `sourceMessageRefs`；同一消息重放时 `newMessageCount === 0` 且不会重复追加 `ref`。
2. **拒绝候选零残留**：在 `buildAutomaticRecord` 中，所有 Policy 校验（L1917-L1958）及非 `INSUFFICIENT_EVIDENCE` 的 Evidence 门禁拒绝（如 `INFERRED_PATTERN`、`EVIDENCE_INVALID`，L1966-L2027）均在 `this.accumulator.addEvidence`（L2044）**之前**短路返回。实测被拒绝候选在 `MemoryEvidenceAccumulator` 中残留条目数为 `0`（`accumulator.size === 0`）。
3. **跨人/跨群零串扰**：`candidateKey`（L2033）包含 `[scopeType, scopeId, subject, kind, normalizedContent]`，其中 `MEMBER` 的 `scopeId` 为长度前缀编码的 `${convLen}:${convId}${reqLen}:${reqId}`。实测 `MEMBER_A@ROOM_1`、`MEMBER_B@ROOM_1`、`MEMBER_A@ROOM_2` 各发送一次相同文本「直接给结论」，三者在池中保持 3 个独立键，均未误触发阈值 2。
4. **重启恢复行为**：`MemoryEvidenceAccumulator` 按设计为纯内存短期池（不落盘）。实测重启后未达门槛的单次半成品证据自然清空；重启后重新累计满 2 次时，落盘记录的 `evidenceCount=2`、`provenance.sourceMessageCount=2`、`sourceMessageRefs.length=2` 三者严格自洽，不存在悬空计数。
5. **三项计数严格区分与 >32 截断验证**：
   - **实测 35 条独立跨批消息累计**：
     - `Evidence Count`（`entry.evidenceCount` / `record.evidenceCount`）= `35`；
     - `Source Message Count`（`record.provenance.sourceMessageCount`）= `35`；
     - `Stored Source Reference Count`（`record.provenance.sourceMessageRefs.length`）= `32`，`truncated = true`（按 `occurredAt` 升序保留最早 32 条）。
   - **显式 `UPDATE` 生命周期区分**：Owner `ADD` 后再 `UPDATE` 时，`upgradedExplicitEvidence` 将生命周期 `evidenceCount` 置为 `2`，而 `provenance` 被替换为本次新命令的单一来源（`sourceMessageCount = 1`，`sourceMessageRefs.length = 1`），二者职责清晰、未混用。
6. **变更操作语义核对**：
   - `ADD`：携带新事实支持来源。
   - 原地 `UPDATE`（`MemoryStore.updateDetailed` L543、`upsertAddressPreferenceDetailed` L452）：先通过对象解构 `const { provenance: _staleProvenance, ...withoutProvenance } = previous` **彻底剥离旧事实 `provenance`**，再写入新来源（即使调用方未传新 `provenance`，也会回退为无 `provenance` / `UNKNOWN`，绝不会让旧来源冒充新内容依据）。
   - `SUPERSEDE`（`upsertCurrentSlotDetailed` L296-L300）：旧槽位记录软删除并保留旧 `provenance`，新槽位记录独立携带新 `provenance`。
   - `SKIPPED`：去重命中时 `saveResult: 'NOT_ATTEMPTED'`，不改写磁盘、不产生虚假新记录。
   - `DELETE` / `RETIRE_PREFERENCE`：仅标记 `isDeleted: true` 与 `updatedAt`，保留原事实 `provenance` 供离线审计，删除命令的 `sourceMessageRef` 仅写入 `MEMORY_WRITE` 诊断日志而不污染原事实证据；所有读取入口均经 `MemoryStore.retrieve` 的 `.filter((record) => !record.isDeleted)`（L635）过滤，已删除记录绝不会重新进入召回。

---

## 5. MemoryStore 部分写入失败验证

针对最高优先级调查线索，审查确认：**开发专项测试 `src/memory-observability-write-v1.test.ts`（L898-L909）确实只覆盖了空库首次 `openSync` 失败（`TEST_GAP`，记为 `[P2-1]`），但 `MemoryStore` 底层生产实现在 Windows 真实故障下具备完整的临时文件隔离与内存回滚能力。**

在 OS 临时目录中使用 Node 24 `module.registerHooks`（对真实 `node:fs` 注入写半截字节后抛错）及外部独立 `powershell.exe` 进程持有真实 Windows 内核文件锁（无 `FileShare.Delete`）执行了 8 组故障场景验证：

| 故障场景 | API 返回值 | 磁盘 `memory.json` 实际内容 | 重启重载 `new MemoryStore` 状态 | 结果 |
|---|---|---|---|---|
| 1. 正常写入 (`ADD`) | `status=WRITTEN, operation=ADD, saveResult=PASS` | 完整 JSON（含 v1 `provenance`） | `isEnabled=true, liveRecordCount=1`，记录与内存完全一致 | PASS |
| 2. 已有存量记录时 `.tmp-<pid>` 写入半截字节（826 B 截断损坏 JSON）后抛 `ENOSPC` | `status=FAILED, operation=ADD, saveResult=FAIL` | 与故障前字节**逐字节完全一致** | `isEnabled=true, liveRecordCount=1`，仅含原记录 | PASS |
| 3. `.tmp-<pid>` 写入半截损坏 JSON 失败且 `rmSync` 清理亦失败（磁盘残留损坏 `.tmp-<pid>`） | `status=FAILED, saveResult=FAIL` | `memory.json` 完好无损 | 重载完全忽略 `.tmp-<pid>`（`isEnabled=true`）；后续正常保存以 `'w'` 截断覆盖 `.tmp-<pid>` 成功落盘 | PASS |
| 4. `.tmp-<pid>` 写满后 `fsyncSync` 抛 `EIO` | `status=FAILED, saveResult=FAIL` | `memory.json` 完好无损，`.tmp-<pid>` 已清理 | 重载状态与故障前完全一致 | PASS |
| 5. **真实 Windows 内核文件锁**阻塞 `renameSync`（外部进程以 `FileShare.Read` 锁定 `memory.json`，零 Mock） | `ADD` / `UPDATE` / `DELETE` 全部返回 `status=FAILED, saveResult=FAIL` | `memory.json` 逐字节未变 | 解锁后重载，原记录内容、`isDeleted=false` 与原 `provenance` 100% 完好 | PASS |
| 6. 连续 `UPDATE`（`V1→V2→V3` 成功后，`V4` 半截写盘失败） | `V4` 返回 `status=FAILED, operation=UPDATE, saveResult=FAIL` | 磁盘保持 `V3` 内容与 `provV3` | 重载恢复为 `V3` 与 `provV3`（旧记录与 `V3` 溯源均未丢失） | PASS |
| 7. `SUPERSEDE` / `UPSERT_ADDRESS` / `DELETE` 提交失败 | `status=FAILED, saveResult=FAIL` | 旧槽位/旧称呼/待删记录在磁盘仍为 `isDeleted=false` | 内存与重载均保持 `isDeleted=false`，**不存在“内存已删、磁盘仍在”或旧记录丢失** | PASS |
| 8. 6 名群友异步抖动并发 Flush 连续落盘 | 6 批全部 `WRITTEN, saveResult=PASS` | JSON 结构完整，6 条记录无覆盖丢失 | 重载 6 条记录及各自独立 `provenance` 100% 匹配 | PASS |

**补充边界探针（非抛错静默短写 `[P3-1]`）**：`src/memory-store.ts#L728` 的既有代码 `writeSync(handle, payload, 0, payload.length, 0)` 未检查返回字节数。在 Windows 本地同步常规 NTFS 文件（< 4 GiB）下，磁盘满会由 Win32 `WriteFile` 直接抛错并进入上述安全回滚分支；仅在人为模拟“写入半截字节但不抛异常直接返回短字节数”的 POSIX 风格探针下，才会把截断文件重命名覆盖正式文件（导致下次启动 `CORRUPT` 停用）。已在 `[P3-1]` 给出 3 行加固建议。

---

## 6. 内存与磁盘一致性

逐一核对四类状态机的映射关系：

1. **`BUSINESS_MUTATION_PASS` + `MEMORY_STATE_UPDATED` + `DISK_SAVE_PASS`**：仅当 `openSync` → `writeSync` → `fsyncSync` → `closeSync` → `renameSync` 全部同步完成后，才返回 `status: 'WRITTEN', saveResult: 'PASS'` 并保留内存新状态。
2. **`BUSINESS_MUTATION_PASS`（尝试变更）+ `DISK_SAVE_FAILED` → 内存同步回滚**：`MemoryStore` 的全部 6 个变更入口（`addDetailed`、`upsertCurrentSlotDetailed`、`retireCurrentPreferenceDetailed`、`upsertAddressPreferenceDetailed`、`updateDetailed`、`deleteDetailed`）均采用不可变对象替换或栈尾 `push/pop`，在 `!saved.ok` 时**同一事件循环 Tick 内同步回滚** `this.records`（含 `provenance`、`evidence*`、`isDeleted`）。同时 `MemoryService` 中 `invalidatePendingPreferenceEvidence` 与 `MEMORY_EVIDENCE result=ADMITTED` 均严格置于 `status === 'WRITTEN'` 之后，不会在写盘失败时提前污染偏好版本号。
3. **业务幂等跳过 / 前置拒绝**：重复内容或无目标偏好清理返回 `status: 'SKIPPED', saveResult: 'NOT_ATTEMPTED'`（并携带 `matchedMemoryId`）；禁用、空内容或 `UPDATE`/`DELETE` 目标不存在返回 `saveResult: 'NOT_ATTEMPTED'`，与磁盘 I/O 失败（`saveResult: 'FAIL'`）严格区分。
4. **单进程并发安全性**：由于 Node.js 主线程单事件循环特性，异步提取/解析在 `await` 返回后，`MemoryStore` 的“查重/定位 → 修改内存 → `save()` 写临时文件并 `renameSync` → 失败回滚”全程为同步调用，多次并发异步 Flush 绝不会在同一个 `.tmp-${process.pid}` 文件上发生指令交错；显式 `UPDATE`/`DELETE` 在 `await this.mutate(...)` 前后对目标快照做引用一致性复核（`current[0] !== candidate`，`src/memory-service.ts#L1365`），防止异步窗口内目标被并发取代。
5. **发现的次要诊断偏差（`[P2-4]`）**：`save()` 的 `catch` 块在调用方执行内存回滚**之前**输出 `MEMORY_STORE operation=SAVE result=FAIL`，导致该行日志中的 `recordCount` 反映的是未回滚的尝试计数（如 1 条存量记录新增失败时打印 `recordCount=2`，回滚后实际为 `1`），且 `failureCategory` 取 `error.name` 恒为 `'Error'` 而非 `errno.code`（如 `'ENOSPC'`/`'EPERM'`）。不影响真实内存与磁盘状态一致性。

---

## 7. 重启恢复一致性

1. **故障后重启零分裂**：在第 5 节全部故障注入场景（半截写盘 `ENOSPC`、`fsync` `EIO`、残留损坏 `.tmp-<pid>`、真实 Windows 内核句柄锁阻塞 `renameSync`）后，使用同一路径实例化全新 `new MemoryStore({ filePath })`，其 `isEnabled`、`liveRecordCount`、`retrieve()` 返回的记录内容及 `provenance` 与故障回滚后的原进程内存状态 100% 一致，不存在任何“业务返回失败但重启冒出脏数据”或“业务返回成功但重启丢失”的矛盾状态。
2. **历史 `MemoryRecord` 零迁移兼容**：`parseProvenance(undefined)` 直接返回 `undefined`；历史无 `provenance` 记录加载与检索不触发任何隐式磁盘改写，`provenanceStatusOf(record)` 如实返回 `'UNKNOWN'`，不按时间戳或文本猜测来源。
3. **损坏文件保护**：当 `memory.json` 本身出现非法 JSON 或非法 `provenance` 结构（如伪造小写/短 `ref`、`sourceMessageCount < sourceMessageRefs.length`）时，`parseDocument` fail-closed 返回 `null`，Store 置为 `enabled=false, reason='CORRUPT'` 并保留原文件现场不覆盖，普通群聊继续降级可用。

---

## 8. HMAC 密钥稳定性

核查 `src/config.ts`、`src/identity-observer.ts`、`src/persistent-runtime-log.ts` 并实测验证：

1. **密钥加载与唯一性**：生产入口通过 `src/config.ts#L1`（`import 'dotenv/config'`）及进程环境变量加载 `WECHAT_LOG_TOKEN_SALT`（要求 UTF-8 字节长度 `>= 16`）。全进程日志 Token（`identityToken`、`messageIdToken`）与记忆来源引用（`sourceMessageRef`）共享唯一盐源 `processSalt()`。（`InteractionCorpus` 维持其既有独立的本机 `.identity-salt` 文件，设计上与运行日志隔离，互不混用。）
2. **域分离与跨进程重启稳定性**：
   - `identityToken(raw)`：`HMAC-SHA256(salt, raw).slice(0, 12).toUpperCase()`（无域前缀，保持 C# UI 既有契约）。
   - `messageIdToken(raw)`：`HMAC-SHA256(salt, "wechat-agent:message-id-token:v1\0" + raw).slice(0, 16).toUpperCase()`。
   - `sourceMessageRef(raw, { requireStableKey: true })`：`HMAC-SHA256(salt, "wechat-agent:memory-source-message-ref:v1\0" + raw).slice(0, 24).toUpperCase()`。
   - 三者输出长度与域前缀严格分离，互不相等、互不为前缀；双独立子进程实测相同 `WECHAT_LOG_TOKEN_SALT` 下跨重启输出字节级一致。
3. **缺密钥 / 空串 / 短密钥 Fail-Closed 实测**：
   - 未设置、空字符串 `""` 或 `< 16` 字节短密钥时：`hasStableTokenKey()` 为 `false`；`messageIdToken` 回退进程内 32 字节随机 `FALLBACK_SALT` 输出 16 位 HMAC（绝不泄露明文 ID）；`sourceMessageRef(..., { requireStableKey: true })` 返回 `null`。
   - **端到端无盐写入实测**：删除 `WECHAT_LOG_TOKEN_SALT` 后执行完整 `MemoryService` 自动提取落盘，磁盘 `memory.json` 零原始消息 ID 泄露，`provenance` 准确降级为 `{ version: 1, status: "UNKNOWN", sourceMessageRefs: [], sourceMessageCount: 1, truncated: false }`。
4. **独立发现的两项边界问题**：
   - **`[P2-2]` `sourceMessageRef` 的 `options.env` 参数取盐不一致**：`src/identity-observer.ts#L212-L215` 用 `hasStableTokenKey(options.env)` 校验 `options.env`，随后 `domainScopedHmacToken` 却调用无参 `processSalt()` 读取全局 `process.env`。实测当全局无盐而 `options.env` 有盐时，会绕过 `requireStableKey` 门禁并用随机 `FALLBACK_SALT` 产出不稳定引用（当前生产调用方均未传 `options.env`，现实未触发）。
   - **`[P3-2]` 全空白字符密钥未拦截**：`WECHAT_LOG_TOKEN_SALT="                "`（16 个空格）会通过 `Buffer.byteLength >= 16` 被判定为稳定密钥。

---

## 9. `context.ts` 隐私修复

1. 完整检查 `src/context.ts` 全部 125 行及全仓 `src/*.ts` 所有日志输出点（含 `requester-local-context.ts`、`group-ambient-context.ts`、`production-agent-receiver.ts`、`production-agent-transport.ts`）。
2. `GroupContext.append`（L69）与 `GroupContext.window`（L107）原有的 `messageId.slice(-6)` 已彻底移除，统一替换为 `messageId ? messageIdToken(messageId) : null`（16 位域分离大写十六进制 HMAC）。
3. 全仓 `git grep` 复核确认：没有任何其他生产日志路径继续输出原始 `messageId` 或原始 `messageId` 切片后缀；`GroupContext`、`ProductionAgentTransportServer`、`ProductionChatAgent` 与 `MemoryService` 对同一 `messageId` 产出完全一致的 16 位 `msgIdToken`。

---

## 10. `src/chat.ts` 六位 Token 风险评估

针对 `src/chat.ts` L1517（`ChatService.reply`）与 L2317（`ChatService.requestFinalAnswer`）保留的 `const msgIdToken = identityToken(messageId).slice(0, 6)`，独立评估如下：

1. **代表含义与使用范围**：其输入是单条微信消息的投递标识 `messageId`（**并非**群友 `requesterId` / `wxid` / `signature` 或群 `conversationId`），算法为 `HMAC-SHA256(processSalt, messageId).slice(0, 6)`（24-bit 大写十六进制）。仅用于本地 stdout 与 `PersistentRuntimeLog`（7 天 / 20 文件上限）中 `ChatService` 回复阶段诊断事件（`PROVIDER_CALL`、`PROVIDER_CACHE_USAGE`、`AGENT_FINAL_ANSWER`、`CHAT_RENDERER`、`MEMORY_TRUTHFULNESS_BOUNDARY` 等），不进入 Prompt、不写入 `MemoryStore` 或 `InteractionCorpus`、不发往外部客户端。
2. **跨群身份关联与成员身份推导风险**：**无**。一来输入不包含任何成员身份；二来有 `WECHAT_LOG_TOKEN_SALT`（或 32 字节随机盐）做 HMAC 密钥保护并截断至 24 位，不可逆且无法用于跨群关联同一成员或推导自然人身份。
3. **碰撞概率**：空间为 $16^6 = 16,777,216$（24 bits）。按生日悖论，约 **580** 次活跃回复出现 ~1% 碰撞概率，约 **4,823** 次活跃回复出现 50% 碰撞概率。在 7 天日志窗口内仅凭该 6 位 Token 做无时间窗关联可能发生日志行碰撞，但因不承载权限或业务状态，仅影响诊断日志检索唯一性。
4. **对开发报告结论的修正（`[P2-3]`）**：
   - 开发报告 §15 称其“与新 16 位 `messageIdToken` 长度不同”，**这一表述不准确**。由于新 `messageIdToken` 引入了域分离前缀 `'wechat-agent:message-id-token:v1\0'`，实测同一消息 `'1234567890'` 下 `chat.ts` 输出 `453269`，而 `messageIdToken` 输出 `36F9425ECB1BA309`——**二者并非前缀关系，而是完全不相关的哈希值**（全量测试日志亦实证同轮 `CHAT_RENDERER msgIdToken=86ACE9` vs `AGENT_REQUEST_DEADLINE msgIdToken=783966743CDD645D`）。同理，`src/production-agent-transport.ts#L468-L485` 注释声称 C# UI 与 Agent 写出相同 `INBOUND_DISPATCHED` token，对 `msgIdToken` 已不再成立（C# Runtime 未加该域前缀）。
   - **分级结论：维持 `P2`（不升级为 `P1`）**。原因：无隐私泄露、无业务状态错误；本轮第一批范围内的写入侧 Provider 调用（`MEMORY_EXTRACTOR`、`MEMORY_MUTATION`）走 `completeStructured`，**已接收调用方传入的 16 位 `msgIdToken`**，写入观测闭环不受影响；`FINAL_ANSWER` 阶段的 `msgIdToken` 与 `requestId` 统一本来就属于第二批（读取/Working Set/Prompt/Chat 观测）的目标修改面。

---

## 11. `PersistentRuntimeLog` 七天清理

核查 `src/persistent-runtime-log.ts` 并在临时目录使用可控时钟验证全部 10 项边界：

1. **`Invalid Date` 根因修复**：原实现把紧凑 `todayStamp`（`20261208`）拼成 `new Date("20261208T00:00:00.000Z")` 得到 `NaN`，现改为 `utcDayCutoffMs(todayStamp, retentionDays)`，以正则提取年月日并调用 `Date.UTC(year, month - 1, day - retentionDays)`，彻底消除 `Invalid Date`。
2. **严格文件名解析与公历合法性**：`tryParseStamp` 仅接受 `{baseName}-(\d{4})(\d{2})(\d{2})(?:-\d{9})?\.log`，并通过 `date.getUTCFullYear() === year && date.getUTCMonth() + 1 === month && date.getUTCDate() === day` 反向核验真实公历（如 `20260230`、`20260229` 非闰年均返回 `null`，不误删）。
3. **7 天 UTC 边界与跨年/跨时区一致性**：全链路统一使用 UTC（`formatStamp`、`rotate`、`tryParseStamp`、`utcDayCutoffMs`）。实测北京时间 `2026-01-04 00:30:00+08:00`（即 `2026-01-03T16:30:00.000Z`，跨年 + 本地午夜跨日）下，UTC 截点精确落在 `2025-12-27T00:00:00.000Z`：`20251226` 被清理，满 7 天边界 `20251227` 被保留。
4. **`maxFiles` 计数与当前活动文件保护**：`pendingActive` 准确计入刚轮转但尚未首次 `appendFileSync` 落盘的新活动文件，使总托管文件数严格 `<= maxFiles`。在按天清理与数量溢出两个循环中均显式跳过 `activeName`；**极端实测 `maxFiles = 1` 时，正在写入的活动文件绝不会被删除**，旧文件被准确淘汰。
5. **无关文件绝对保护与失败 Fail-Open 降级**：实测同目录下放置 `memory.json`、`restart-continuity.json`、`2025-12.jsonl`（InteractionCorpus）、`hook-ui-20000101-000000000.log`、同前缀邻居 `agent-memory-20200101-000000000.log` 及畸形文件名 `agent-20260230-000000000.log`，全部完好无损。注入 `unlinkFile` 抛 `EPERM` 时，仅向 `stderr` 输出脱敏 `[persistent-runtime-log] phase=prune-unlink result=FAIL`，正常日志写入完全不受阻断。

---

## 12. 结构化诊断准确性

逐条核对控制流与实际输出日志字段：

1. **关联键真实性**：
   - `requestId`：每次主动进入 `ProductionChatAgent.complete` 或 `handleOwnerAliasWake` 独立生成 `req_<uuid32>`，不源自微信原始 `messageId`，不同请求绝不复用；Timer Flush 严格记为 `NONE`。
   - `batchId`：每次 `flushAsync` 独立生成 `batch_<uuid32>`，贯穿 `MEMORY_FLUSH`（5 个阶段）、`MEMORY_CANDIDATE`、`MEMORY_WRITE`、`MEMORY_STORE`、`MEMORY_TRIGGER` 及超时 `MEMORY_BACKGROUND_TIMEOUT`。
   - `candidateId`：按解析后候选顺序生成 `${batchId}:c${index + 1}`，批内与全局唯一。
   - `memoryId`：新增/取代时对应实际落盘记录 ID；`SKIPPED` 去重命中时准确指向已存在的 `matchedMemoryId`；原地 `upsertAddressPreferenceDetailed` 覆盖旧称呼时准确修正为被更新的主记录 `targetMemoryId`；前置拒绝时为 `NONE`。
2. **全分支区分度与异常完整性**：
   - **Provider 异常 / 超时** vs **解析失败** vs **空候选**：`flushAsync` 的 `try/catch` 保证即使 `extractor.extractDetailed` 抛异常或超时，也必发出 `FLUSH_STARTED` → `EXTRACTOR_INVOKED` →（超时则发 `MEMORY_BACKGROUND_TIMEOUT`）→ `EXTRACTOR_COMPLETED (TIMEOUT|PROVIDER_ERROR)` → `FLUSH_COMPLETED (outcome=EXTRACTOR_FAILED, result=FAIL)` → `MEMORY_TRIGGER (result=FAIL, reason=EXTRACTOR_FAILED)`，无任何诊断事件丢失，且缓冲消息被完整回填（`slot.buffer.complete(batch, false)`）。
   - `MemoryExtractor.extractDetailed` 精确区分 `UNTERMINATED_REASONING`、`EMPTY_RESPONSE`、`INVALID_JSON`、`INVALID_ROOT_SCHEMA`（汇总为 `outcome=PARSE_FAILED`）与合法 JSON 空数组 `[]`（`parseOutcome=PARSED, rawCandidateCount=0, outcome=NO_CANDIDATES`），并输出 `parseRejectedCount` 反映数组内坏条目剔除数。
   - `MEMORY_CANDIDATE` 准确区分 `POLICY_REJECTED`、`EVIDENCE_REJECTED`、`SKIPPED`（去重跳过，`saveResult=NOT_ATTEMPTED`）、`FAILED`（落盘失败，`saveResult=FAIL`）与 `ACCEPTED`（`saveResult=PASS`）。
3. **隐私零泄露验证**：核对全部新增/扩展事件字段与实测落盘日志，均不含原始群聊正文、原始 `messageId`、原始 `wxid`/`requesterId`/`conversationId`、群友昵称、完整 `MemoryRecord.content`、Extractor 原始 JSON、完整 Prompt 或 `EvidenceAccumulator` 内部文本键。

---

## 13. 原有业务行为变化

逐模块对比 Git Diff 与全量回归套件确认：**零业务语义变更**。

- **触发策略与去重**：批阈值 `8`、主动触发阈值 `3`、5 分钟定时器、待处理缓冲上限 `32`、消息 ID 去重窗口 `512` 均未改动。
- **权限与隔离边界**：显式 `记住` 仍仅限 `OWNER` + 可信原生 `@` span + 可信 `userContentSpan`；自动提取仍禁止写入 `GROUP` 普通事实；`OWNER`/`MEMBER` 与 `GROUP`/`PERSONAL` 读写隔离规则、`retrieveForChat` 预算排序与 Working Set 选择逻辑完全未改动。
- **周边模块无侵入**：`RestartContinuityStore`、`InteractionCorpusCollector` 零改动；日志与诊断均保持 fail-open，sink 抛错不会影响记忆决策或聊天回复。

---

## 14. 测试完整性

1. **独立沙箱实跑复核**（在不含任何 `.env` 生产开关的 OS 临时隔离副本中编译并执行）：
   - `npm run test:memory-observability-write-v1`：**11/11 PASS**（exit code 0）。
   - 全量 `npm test`（含 `pretest` `owner-chat.test.js` + 全部 78 个测试脚本）：**全部 PASS**（exit code 0）。
   - 核查测试 Diff：除新增 `memory-observability-write-v1.test.ts` 外，仅 `src/memory-background-deadline.test.ts` 增加 1 行 `Response.json()` 冷启动预热，**没有任何删除、跳过或弱化既有断言的行为**。
2. **现有专项测试覆盖评估与缺口（`[P2-1]`）**：
   - 已有效覆盖：多 `requestId` 混入单次 Flush、同批多候选局部引用归属、跨批 `EvidenceAccumulator` 合并、Timer Flush 与越界/伪造引用拦截、>32 截断、10 类写入终态、历史记录零迁移兼容、`context.ts` 后缀防泄露、HMAC 双子进程跨重启稳定性、日志 7 天边界与 `maxFiles`/失败降级。
   - 存在覆盖缺口（已由本轮审查脚本 `carbon-cleanroom-audit.mjs` 9 组独立实验补齐验证）：① 已有存量数据下的临时文件半截写入、`fsync`/`rename` 失败、`UPDATE`/`DELETE`/`SUPERSEDE` 回滚及重启 `new MemoryStore` 恢复验证；② 同群双成员（A PUBG / B 原神）并发交错归因端到端测试；③ 缺省 `WECHAT_LOG_TOKEN_SALT` 下的 `MemoryService` 端到端落盘测试。

---

## 15. 隐私和性能分析

- **LLM 调用与主链路延迟**：LLM 调用增量为 **0**（未新增调用、未改动任何 System/User Prompt）。前台请求入口仅增加一次 `randomUUID()` 与 1~2 次微秒级内存 HMAC-SHA256 计算；`MEMORY_FLUSH` 与 `MEMORY_CANDIDATE` 均在后台异步 `flushAsync` 中输出，不阻塞群聊回复和出站 ACK 预算。
- **磁盘与日志体积受控**：`MemoryRecord.provenance` 硬上限 32 条 `{ ref(24B), occurredAt(24B) }`，单条常规单来源记录仅增约 130 字节，最大截断记录约 2.2 KB；运行日志受 5 MiB 单文件轮转、20 文件上限及已修复的 7 天自动清理三重约束，无无限增长或无限制重试风险。
- **隐私边界**：`memory.json` 新增的 `provenance` 仅存 24 位域分离 HMAC `ref` 与 UTC ISO 时间戳，不存 `requestId`、不存原始 `messageId`；缺少稳定盐时宁可记 `UNKNOWN` 也不回退明文或伪造不可复现的随机盐引用。

---

## 16. P0 / P1 / P2 / P3 问题列表

严格按分级标准评定：**`P0 = 0`、`P1 = 0`、`P2 = 4`、`P3 = 3`**。

### P0 / P1（阻断级问题）

**无（0 项）。**

### P2（异常组合、边缘场景或非阻断缺陷，均存在有效兜底）

1. **`[P2-1]` `[TEST_GAP]` `src/memory-observability-write-v1.test.ts` 对磁盘故障与重启恢复的一致性覆盖不足**
   - **位置**：`src/memory-observability-write-v1.test.ts#L891-L942`
   - **详情**：专项测试仅在空库首次 `ADD` 时将 `.tmp-<pid>` 预建为目录以触发 `openSync` 失败，未覆盖已有存量数据下临时文件部分写入、`fsyncSync`/`renameSync` 提交失败、`UPDATE`/`DELETE`/`SUPERSEDE` 失败回滚及重启 `new MemoryStore` 恢复验证。
   - **现有兜底与建议**：本轮独立审计已通过真实半截写盘与 Windows 内核文件锁证明生产实现回滚与恢复正确；建议在测试套件中补充存量数据下的半截写/重命名失败 + 重启重载断言。
2. **`[P2-2]` `[IMPLEMENTATION_DEFECT]` `sourceMessageRef` 的可选参数 `options.env` 与 HMAC 实际取盐源不一致**
   - **位置**：`src/identity-observer.ts#L159`、`src/identity-observer.ts#L204-L216`
   - **详情**：`sourceMessageRef(input, { requireStableKey: true, env })` 使用 `hasStableTokenKey(options.env)` 检查传入 `env`，但随后调用的 `domainScopedHmacToken` 固定使用 `processSalt()`（读取全局 `process.env` / `FALLBACK_SALT`）。当全局未设盐而 `options.env` 传入稳定盐时，会放行并用随机 `FALLBACK_SALT` 计算引用（实测 `optionsEnvMatchesProcessSalt=false`）。
   - **现有兜底与建议**：当前全仓生产调用点均未传 `options.env`，业务路径不可达；建议在第二批前令 `domainScopedHmacToken` 接收 `options?.env`（`configuredSalt(env)`）。
3. **`[P2-3]` `[IMPLEMENTATION_DEFECT / DOCUMENTATION_ERROR]` `msgIdToken` 域分离导致的阶段性关联断层（`src/chat.ts` L1517/L2317 及 `production-agent-transport.ts` 注释）**
   - **位置**：`src/chat.ts#L1517`、`src/chat.ts#L2317`、`src/production-agent-transport.ts#L468-L485`
   - **详情**：新 16 位 `messageIdToken` 增加了域前缀 `'wechat-agent:message-id-token:v1\0'`，与 `chat.ts` 的 6 位无域前缀 `identityToken(messageId).slice(0, 6)`（以及未改动的 C# Runtime UI 消息 token）**完全不同源而非前缀关系**；在第二批改造 `chat.ts` 前，`FINAL_ANSWER` Provider 日志无法仅凭 `msgIdToken` 与 `INBOUND_DISPATCHED` / `AGENT_REQUEST_DEADLINE` 直接等值或前缀连接，且 `production-agent-transport.ts` L472 注释关于跨端消息 token 一致的描述已失真。
   - **现有兜底与建议**：第一批写入侧调用（`MEMORY_EXTRACTOR` / `MEMORY_MUTATION`）走 `completeStructured` 已统一为 16 位 `msgIdToken`；跨端仍有 `conversationToken` + `requesterToken` 关联。第二批修改 `src/chat.ts` 时应统一切换至 `messageIdToken(messageId)` 并透传 `requestId`，同步更新 `production-agent-transport.ts` 注释。
4. **`[P2-4]` `[IMPLEMENTATION_DEFECT]` `MemoryStore.save` 失败日志中的 `recordCount` 为回滚前计数，且 `failureCategory` 仅输出 `'Error'` 而非系统 `errno.code`**
   - **位置**：`src/memory-store.ts#L740-L749`
   - **详情**：`MEMORY_STORE operation=SAVE result=FAIL` 在调用方回滚 `this.records` 前发出，打印的是未生效的尝试计数；且 Node `fs` 异常的 `error.name` 恒为 `'Error'`，丢失了 `ENOSPC`/`EPERM`/`EISDIR` 细分类别。
   - **现有兜底与建议**：`saveResult=FAIL` 与内存/磁盘实际回滚完全准确；建议优先提取 `(error as NodeJS.ErrnoException).code || error.name`，并在回滚后（或传入回滚后计数）记录 `recordCount`。

### P3（理论风险或额外加固机会）

1. **`[P3-1]` `src/memory-store.ts#L728` 校验 `writeSync` 返回字节数**：Windows 本地常规文件写满会直接抛错回滚，但为防御跨平台/虚拟文件系统静默短写，建议循环写满或断言 `written === payload.length`。
2. **`[P3-2]` `src/identity-observer.ts#L53-L60` 拒绝全空白字符密钥**：建议在保留原始字节不 trim 的前提下增加 `configured.trim().length === 0` 校验，拒绝 16 个空格等纯空白误配。
3. **`[P3-3]` `src/memory-service.ts#L1787-L1819` 单批部分写成功 + 部分写失败时的 `outcome` 标签**：当前 `result=FAIL` 与 `failedCount` 已准确反映失败，若需更直观可在 `written > 0 && failedCount > 0` 时将 `outcome` 细分为 `PARTIAL_WRITE_FAILED`。

---

## 17. 是否允许进入第二批开发

**结论：允许合入当前第一批成果，并允许进入第二批（召回、Working Set、Prompt 注入与模型调用侧可观测性）开发（`MERGE_RECOMMENDATION=READY`、`SECOND_BATCH_READINESS=READY`）。**

1. **核心不变量已独立得证**：
   - 长期记忆的 `provenance` 严格归属于对应群友的真实来源消息，跨人分槽、同批多候选隔离、模型伪造引用拦截、跨批 `EvidenceAccumulator` 合并及 `UPDATE`/`SUPERSEDE`/`DELETE` 溯源演进均准确无误。
   - `MemoryStore` 报告 `WRITTEN` / `saveResult=PASS` 时，完整 JSON 已完成 `writeSync` + `fsyncSync` + `closeSync` + `renameSync` 原子提交；任何中间故障均安全回滚内存并保持磁盘原文件逐字节完好。
   - Agent 重启后从磁盘恢复的 `MemoryStore` 状态与此前确认的业务返回值及内存状态严格一致，历史无 `provenance` 记录零迁移兼容。
2. **进入第二批时的衔接要求**：
   - 在第二批修改 `src/chat.ts` 时一并收敛 `[P2-3]`（将 L1517/L2317 切换至 16 位 `messageIdToken(messageId)` 并贯穿 `requestId`，更新 `production-agent-transport.ts` 注释）；
   - 建议顺带做最小局部修补收敛 `[P2-1]`、`[P2-2]`、`[P2-4]`（合计不足 30 行改动，无架构风险）；
   - 部署生产前确保启动环境中的 `WECHAT_LOG_TOKEN_SALT` 保持跨版本恒定，避免盐值变更造成新旧 `sourceMessageRef` 断代。
