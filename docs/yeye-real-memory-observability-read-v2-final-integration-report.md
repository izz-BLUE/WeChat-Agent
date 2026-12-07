# YEYE Read Path V2 · 最终补充 + 主仓库集成 + 正式发布报告

2026-12-08 · 分支 `feat/yeye-memory-observability-read-v2` · 基线 `173ca7b760ad2a3cfa4eac121119a300f1755e57`

---

## 1. 阶段一：最后一个 P2 的源码变更

独立审查后继续排查 `src/web-search-executor.ts`，确认 Search Executor 内部还有三条结构化模型调用没有贯通 requestId：Adaptive Search Recovery Gate、Round-1 Retrieval Quality Gate、Same-day News Review（延迟闭包）。这三条路径都携带 Authorized Memory 进模型，缺键即无法与同轮 `MEMORY_READ` 关联。

| 文件 | 变更 |
|---|---|
| `src/adaptive-search.ts` | `AdaptiveSearchRecoveryGateLike.decide` / `AdaptiveSearchRecoveryGate.decide` 末尾追加可选 `requestId?: string`，透传为 `completeStructured` 第 7 参 |
| `src/retrieval-quality.ts` | `RetrievalQualityGateLike.decide` / `RetrievalQualityGate.decide` 同上；`evaluateRetrievalQuality` 与 `reviewSameDayAnswer` 共用同一实现，因此两处自动覆盖 |
| `src/web-search-executor.ts` | `recover()` → `adaptiveSearchGate.decide(..., msgIdToken, input.requestId)`；`execute()` → `evaluateRetrievalQuality(..., input.requestId)`；`evaluateRetrievalQuality` 新增 `requestId?` 并传给 `decide`；same-day 闭包在创建时捕获 `input.requestId`，`reviewSameDayAnswer` 读取捕获值（不重新生成） |

接口兼容策略：只在既有参数末尾追加可选参数，复用既定第 7 参通道；`msgIdToken` 不变；无第二套请求 ID；不传 requestId 的旧调用方输出与前一轮完全一致。未改 Gate 决策规则、重试策略、预算、Prompt、授权记忆内容、Provider 选择。

## 2. 三条 Gate 请求关联验证

新增 `src/web-search-gate-correlation.test.ts`（5 用例，已接入 `package.json` 专项脚本与全量链）。全部使用**真实** `AdaptiveSearchRecoveryGate` / `RetrievalQualityGate` + 真实 `ChatService`，仅 HTTP 端点用本地桩；没有使用 `answerableRetrievalQualityGate()` 这类绕过模型的替身。

| 用例 | 覆盖 | 断言 |
|---|---|---|
| j1 | `execute()` → round-1 Retrieval Quality Gate | `RETRIEVAL_QUALITY_GATE` 的 `PROVIDER_CACHE_USAGE`（1 条）与 `PROVIDER_CALL` 均带 `requestId=req_9f3c…`，`msgIdToken=ABC123` 不变 |
| j2 | `recover()` → Adaptive Search Recovery Gate | `ADAPTIVE_SEARCH_GATE` 两个事件同键；随后的 recovery quality gate 复用同键 |
| j3 | `execute()` 生成 same-day 闭包 → 异步 `reviewSameDayAnswer` | 延迟调用后的 `RETRIEVAL_QUALITY_GATE` 事件仍为创建时捕获的原始 requestId |
| j4 | 旧调用方（不传 requestId） | 两个 gate 的 provider 事件不出现 `requestId` 字段，决策不变 |
| j5 | 真实 Receiver → `searchRequest` → `recover` 端到端 | 真实记忆读取生成的 `req_<32hex>` 与 `ADAPTIVE_SEARCH_GATE`、`RETRIEVAL_QUALITY_GATE`、`ADAPTIVE_SEARCH_FINAL_ANSWER` 全部一致 |

**负向验证（实测）**：把三处 `input.requestId` 同时改为 `undefined` 后，j1/j2/j3/j5 各自以对应断言失败（`a retrieval-quality provider event is not joined…`、`an adaptive-gate provider event…`、`the same-day review lost the original request id`、`a recovery-stage provider event left the request behind`），j4 仍 PASS（旧兼容路径本来就该无键）。还原后 5/5 通过。

结果：`ADAPTIVE_SEARCH_REQUEST_CORRELATION=PASS`、`RETRIEVAL_QUALITY_REQUEST_CORRELATION=PASS`、`SAME_DAY_NEWS_REQUEST_CORRELATION=PASS`。

## 3. 原有五项修复的最终状态

| 项 | 状态 | 证据 |
|---|---|---|
| Owner Chat 原始 UUID 不入日志 | PASS | read-v2 用例 g1：两条日志通道均无原值，`oc_<16hex>` 统一关联，`msgIdToken` 仍等于 `identityToken(UUID)[0:6]` |
| Planner 请求关联 | PASS | 用例 h1 |
| Vision 图片追问关联 | PASS | 用例 h2（真实 Receiver + 合成 PNG + 多模态桩） |
| GROUNDING_REPAIR 注入可观测 | PASS | 用例 h3（`REQUESTER_CONTEXT_ONLY`，列表计数 0，routed=1，并核对 provider 实收 prompt） |
| Store 软删除 + 排序测试 | PASS | 用例 b3（真实 `delete`，`recordCount` 不变 / `liveRecordCount` 减一，手写排序期望）+ b4（`FaultyReader` 两个故障必须被抓住） |

## 4. Prompt 等价验证

临时目录编译基线 `HEAD` 的 `src/`，工作树源码同进程加载、同输入对比（探针在系统临时目录，未写入仓库）：

- `buildUserPrompt` 5 组变体逐字节相等（普通记忆 / 称呼偏好 + requesterRuntime / 空工作集 / Web Search / OWNER_CHAT）。
- 真实 `ChatService.reply` 的两次 provider 请求（FINAL_ANSWER + GROUNDING_REPAIR，system 与 user）逐字节相等。
- 输出：`[PROMPT_EQUIVALENCE] compared=7 result=PASS`。
- 本轮 chat.ts 未改动（`git diff` 中无 chat.ts 差异），Prompt 构造路径与前一轮完全一致。

## 5. Retrieval 等价验证

36 条合成记录（MEMBER 12 / GROUP 12 / 其它 scope 12，含 5 条软删除、4 组同 `updatedAt`），`maxCount ∈ {0,1,5,18,30}`：

- `retrieve()` memoryId 序列与基线逐项相等（5/5）；
- `retrieveDetailed().records` 与基线 `retrieve()` 相等，`matched−truncated == 基线长度` 自洽；
- 输出：`[RETRIEVAL_EQUIVALENCE] cases=5 result=PASS`。
- 工作树本轮未改 `memory-store.ts` / `memory-service.ts` / `authorized-memory-working-set.ts`。

## 6. 全量测试结果

| 步骤 | 结果 |
|---|---|
| 三条 Gate 专项（j1–j5） | PASS 5/5 |
| Read Path V2 专项（a–h 共 20 例） | PASS 20/20 |
| Adaptive Search 回归 | PASS 9/9 |
| Retrieval Quality 回归（含 same-day / adaptive 共享路径） | PASS |
| Web Search 回归 | PASS 120/120 |
| `tsc --noEmit` | 0 error |
| `git diff --check` | 干净 |
| 工作树 `npm test` | EXIT=0 |
| 归档内 `source-test`（`npm ci` + 全量 `npm test` + 3 个语音套件，隔离 profile、离线守卫） | `FULL_NPM_TEST=PASS` |

## 7–9. 集成结果

| 项 | 值 |
|---|---|
| Commit SHA（发布构建使用） | `2176707f57ba605c81192889ca324177e9ae4786` |
| GitHub main | 含 `2176707…` 与报告提交 `1b922b5a1eac818a84c731a6b6954d7c99b3e65` |
| 本地主仓库 main | 与 origin/main 完全一致（`git rev-parse main` 实测，见 §18 尾部） |
| origin/main | 同上 |

> 说明：`2176707` 是纳入本次正式发布的代码提交，`1b922b5` 是随后的报告提交；主仓库 main 头以 `git rev-parse main` 实测值为准（两次推送 `173ca7b..2176707..1b922b5` 均为快进，无强推）。

方式：`git push origin HEAD:main`（`173ca7b..2176707`，远端拒绝非快进即视为需停止，未使用任何强推）；主仓库 `git fetch` + `git merge --ff-only origin/main`。主仓库未跟踪的 `tools/`、`docs/yeye-real-memory-observability-read-v2-audit.md`、`.workbuddy/` 原样保留；20 个 worktree 未触碰；未删除任何历史分支。

提交清单（15 个文件，3146 insertions / 60 deletions）：9 个 `src/` 生产文件、2 个测试文件、3 份既有报告 + `package.json`。无无关文件。

## 10–13. 发布产物

| 项 | 值 |
|---|---|
| PairId | `yeye-slim-final-release-20261207-235726-2176707f57ba` |
| 发布目录 | `E:\wxhook-artifacts\yeye-slim-final-release-20261207-235726-2176707f57ba` |
| Agent SHA | `2176707f57ba605c81192889ca324177e9ae4786` |
| Runtime SHA | `c94944b9afbd3aec31932d7d6671f54011d421b5`（逐文件复用上一正式配对 `…172703-173ca7b760ad\runtime`，未重新构建、未因 Runtime main 前移而升级） |
| Runtime 清单 | `manifest.txt` SHA-256 `745C749BFF19137A8DE7607412C12DAC3BFD2239BEA7D94EC19E9DE5A7C4537B` |
| Runtime 冻结 | `freeze.txt` SHA-256 `6649ED37734F001669476172369434A2F9FA1CD629FF2CAB736B51CAC2ED5A13`，`CreatedFromCommit=c94944b9…`，`CandidateContentSHA256=569CE8DE…` |
| `release.json` SHA-256 | `2757274AD8997A60F1E3B369E29127D56FB14AC4B95503ABB0BBC13E1FE02A20` |
| `payload.sha256` SHA-256 | `6BE72D28E16F461E6396E4999A89510984154776A331BE5FA1C654B75FB22D7E`（1091 文件 / 13,809,414 字节） |
| Rollback 引用 | `8754D58860D898BA6717AA345970CE6BD80B368A882333C5696F2E4D50BA8802` → 上一配对 `…172703` |

构建流水线输出：`SOURCE_FILES=21079` → `PLANNED_FILES=1055`（字节压缩 95.56%），`SELF_CHECKS=9/9 PASS`（生产可达 dist 78 个、入口保留、闭包 94 包、undeclared 链 `phin>centra>follow-redirects`、3 个运维工具、无拼接式动态加载、manifest 命名、无未解析依赖边、311 个解析文件保留）。

`package` 验收：`checks = FULL_NPM_TEST, DEPENDENCY_CLOSURE, PRODUCTION_IMPORT, FUNCTIONAL_TESTS, LICENSE_VALIDATION, PAIR_ID_VALIDATION, MANIFEST_VALIDATION, PAYLOAD_HASH_VALIDATION, CHECK_ONLY, ROLLBACK_PREFLIGHT, PRODUCTION_UNCHANGED` → `PACKAGE_ACCEPTANCE=PASS`。

新包含：Read Path V2（Memory 读取可观测 + 五项修复）、Write Path V1（基线已有）、Owner Chat UUID 隐私修复、Planner / Vision / Grounding Repair 关联、Adaptive Search Recovery 与 Retrieval Quality Gate 关联（确认 `agent-artifacts.json` commit = `2176707…`，79 个 dist 产物）。

## 14. 启动脚本与桌面快捷方式

| 项 | 结果 |
|---|---|
| `%LOCALAPPDATA%\WeChatAgent\startup\Start-YeyeAgent.ps1` | 已指向 `…235726-2176707f57ba\Start-Yeye.ps1` |
| 桌面「椰椰Agent」 | 指向 `Start-YeyeAgent.ps1`（新配对）；二进制内 UTF-16 路径含新 PairId、不含旧 PairId |
| 桌面「椰椰Hook」 | 指向 `…235726-…\Start-Yeye.ps1`；同上 |
| 官方回读 | `DESKTOP_ENTRY_READBACK=PASS`（更新脚本输出） |
| 备份 | `…\startup\backups\yeye-slim-final-release-20261207-235726-2176707f57ba\`：`Start-YeyeAgent.before-swap.ps1`、`Start-YeyeAgent.ps1`、`椰椰Agent.lnk`、`椰椰Hook.lnk`、`desktop-readback.json` |
| 保留项 | DPAPI、用户配置、Google Flow 配置（`GFLOW_CONFIG=PASS`，profile `default`，代理 `127.0.0.1:7897` LISTENING）、TTS / Chat / Vision 配置 |

## 15. CheckOnly 与回滚验证

使用发布清单声明的 `PowerShell`（pwsh 7）执行：

```
新包 Agent   : AGENT_CHECK_ONLY=PASS  FILES=79  CHAT_CONFIG=PASS VISION_CONFIG=PASS GFLOW_CONFIG=PASS
新包 Runtime : RUNTIME_CHECK_ONLY=PASS FILES=25 RUNTIME_MAIN_SHA=c94944b9…
回滚 Agent   : AGENT_CHECK_ONLY=PASS  PAIR=…172703-173ca7b760ad
回滚 Runtime : RUNTIME_CHECK_ONLY=PASS PAIR=…172703-173ca7b760ad
```

回滚目标按实际运行版本核实：当前生产 Agent 进程的 entry 为 `…172703-173ca7b760ad\agent\dist\production-agent-receiver.js`，启动包装脚本 `releaseEntry` 也指向同一目录，故回滚目标 = `172703`（新包 `release.json.Rollback` 亦指向它），不是历史目录猜测。

**环境备注（非产品缺陷，但会误判验收）**：用 Windows PowerShell 5.1 直接跑 `Start-Yeye.ps1 -Component Agent -CheckOnly` 会因脚本无 BOM 而被按 ANSI 解码，硬编码的 `C:\Users\饭团\.local\bin\gflow.exe` 变成乱码路径并抛 `GFLOW_EXECUTABLE_MISSING`。按清单声明的 `PowerShell`（pwsh 7，UTF-8 默认）执行即通过，与 `package` 的 CheckOnly 结论一致。真实启动入口由包装脚本调起，历史上一直使用该 pwsh，故不影响生产。

## 16. 生产进程快照

`production-before.json` 与 `production-after.json` 逐字节相同 → `PRODUCTION_SNAPSHOT_IDENTICAL=True`。

| 进程 | PID | 说明 |
|---|---|---|
| Weixin.exe ×5 | 22220 / 22264 / 36512 / 38192 / 41124 | 未重启 |
| node.exe（Agent） | 32812 | 仍为上一正式配对 `…172703`，未重启 |
| WeixinHook.UI.exe | 45088 | 未重启 |

`pipe=True`（`WeChat-Agent-Production` 仍在）。未停止、未重启任何进程，未修改 Runtime 源码、生产 MemoryStore、生产 `.env`、生产 HMAC 密钥。

## 17. 未解决的 P3

1. **语音意图结构化调用无 requestId**：`wantsVoiceReply` 直接调 `completeStructured(... 'STRUCTURED_PROVIDER', signal)`，第 7 参为空。影响：该 phase 的 provider 事件无法按字段与同轮关联。修复需把 requestId 透传进 `wantsVoiceReply`。
2. **`PROVIDER_CONTROL_BOUNDARY` 的 BLOCKED/REGENERATED 无 requestId**：既有结构（V1 起），provider 侧控制修复事件已带键，但边界决策事件无键。

---

## 18. 停止状态

未强推、未重置、未清理、未删除分支或 worktree；未修改 Runtime；未重启生产；未改生产记忆。桌面入口已切换到新配对，等待用户人工决定何时重启生产 Agent。

SHA 口径：`2176707f57ba…` 是发布构建使用的代码提交，`1b922b5a…` 是报告提交；main 头在报告提交之上仅多一个"字段口径修正"文档提交，权威值以 `git rev-parse main` 与 `git ls-remote origin refs/heads/main` 实测为准。

```ini
TASK=YEYE_MEMORY_OBSERVABILITY_READ_V2_FINAL_INTEGRATION_RELEASE

ADAPTIVE_SEARCH_REQUEST_CORRELATION=PASS

RETRIEVAL_QUALITY_REQUEST_CORRELATION=PASS

SAME_DAY_NEWS_REQUEST_CORRELATION=PASS

OWNER_CHAT_UUID_PRIVACY=PASS

VISION_REQUEST_CORRELATION=PASS

GROUNDING_REPAIR_INJECTION=PASS

STORE_SOFT_DELETE=PASS

STORE_SORTING=PASS

PROMPT_EQUIVALENCE=PASS

RETRIEVAL_EQUIVALENCE=PASS

FOCUSED_TESTS=PASS

FULL_NPM_TEST=PASS

P0=0
P1=0
P2=0
P3=2

COMMIT_SHA=2176707f57ba605c81192889ca324177e9ae4786

GITHUB_MAIN_SHA=1b922b52a1eac818a84c731a6b6954d7c99b3e65

LOCAL_MAIN_SHA=1b922b52a1eac818a84c731a6b6954d7c99b3e65

NEW_PAIR_ID=yeye-slim-final-release-20261207-235726-2176707f57ba

AGENT_SHA=2176707f57ba605c81192889ca324177e9ae4786

RUNTIME_SHA=c94944b9afbd3aec31932d7d6671f54011d421b5

RELEASE_BUILD=PASS

MANIFEST=PASS

PAYLOAD_SHA256=PASS

AGENT_CHECKONLY=PASS

RUNTIME_CHECKONLY=PASS

ROLLBACK_CHECKONLY=PASS

DESKTOP_ENTRY_READBACK=PASS

PRODUCTION_SNAPSHOT_IDENTICAL=YES

PRODUCTION_RESTARTED=NO

WECHAT_RESTARTED=NO

RUNTIME_SOURCE_MODIFIED=NO

PRODUCTION_MEMORY_MODIFIED=NO

FINAL_RESULT=PASS
```
