# 椰椰长期记忆质量评测 V1 — P1 缺陷修复对照报告（Round 1）

- **基线提交（`BASE_SHA` / `origin/main`）**：`4d6f6e6984ab324577c6b115283562a2cf090e88`
- **修复分支**：`fix/memory-quality-p1-round-1`（未提交、未推送 GitHub、未合并 `main`、未改动生产数据或微信运行时进程）
- **原始基线报告（原样保留）**：[docs/yeye-long-term-memory-eval-v1-baseline.md](file:///g:/跳槽计划/项目/WeChat-Agent/docs/yeye-long-term-memory-eval-v1-baseline.md)
- **本轮范围**：仅修复 V1 基线中已确认的 3 项现有功能缺陷（`S07-D`、`S07-C`、`S11-A`），不扩展关系记忆/群体自动持久化/跨周胶囊等新能力，不放宽任何安全与权限边界，不改动 `MemoryStore` 磁盘 schema。

---

## 一、修复前后结果对照

### 三个 P1 缺陷场景

| 场景 | 问题描述 | 修复前 | 修复后 |
| --- | --- | --- | --- |
| `S07-D`（P1-A） | 职业自述（如“我是做前端开发的”）被误判为 `ASSISTANT_RELATIONSHIP_ASSERTION` 拒绝写入 | `FAIL` (`WRITE, PROMPT`, `EXISTING_DEFECT`) | `PASS` |
| `S07-C`（P1-B） | Owner 先“记住我叫小林”再“把我的名字改成阿林”端到端改名失败 | `FAIL` (`WRITE, RETRIEVAL, TEMPORAL, PROMPT`, `EXISTING_DEFECT`) | `PASS` |
| `S11-A`（P1-C） | 30 条较新 `GROUP` 记忆在进入 Working Set 前截断个人较早核心记忆（“我喜欢玩 PUBG”） | `FAIL` (`RETRIEVAL, FILTER, PROMPT`, `EXISTING_DEFECT`) | `PASS` |

### V1 评测整体指标对比（共 27 个子场景）

| 指标 | 修复前（`eval-before.json`） | 修复后（`eval-after.json`） | 变化 |
| --- | --- | --- | --- |
| `PASS` | 13 | 16 | `+3`（仅 `S07-D`、`S07-C`、`S11-A`） |
| `FAIL` | 13 | 10 | `-3`（剩余 10 项均为本轮范围外的目标能力缺口 / 安全边界限制） |
| `UNVERIFIED`（场景级） | 1（`S11-B`） | 1（`S11-B`） | 不变（未将待验证项伪装为 PASS） |
| `EXISTING_DEFECT` 计数 | 3 | 0 | `-3`（已定位缺陷清零） |
| 失败环节计数 | `WRITE=9, SCOPE=3, RETRIEVAL=4, FILTER=1, PROMPT=13, TEMPORAL=3, DELETION=2` | `WRITE=7, SCOPE=3, RETRIEVAL=2, FILTER=0, PROMPT=10, TEMPORAL=2, DELETION=2` | `WRITE -2`, `RETRIEVAL -2`, `FILTER -1`, `TEMPORAL -1`, `PROMPT -3` |

---

## 二、根因分析与最小修复方案

### P1-A：`S07-D` — 个人职业自述被误识别为助手 Creator 关系断言

- **实际触发路径**：
  - 自动提取：`ProductionChatAgent.complete` → `MemoryService.observeHumanMessage` → `flushAsync` → `buildAutomaticRecord` → `classifyMemoryKind(content, kind)` → `memoryKindWriteRejection` → 拒绝（`ASSISTANT_RELATIONSHIP_NOT_WRITABLE`）。
  - Owner 显式记住：`MemoryService.tryHandleExplicit`（`ADD`）→ `classifyMemoryKind` → `memoryKindWriteRejection` → 返回“这条记忆没有保存成功。”。
- **根因文件与函数**：[src/assistant-identity.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/assistant-identity.ts) 中 `ASSISTANT_PASSIVE_CREATOR_ACTION_PATTERN` 与 `relationshipClaimCount`。
- **原有实现为什么失败**：正则 `(?:我|椰椰)\s*(?:是|由)\s*[^，,。！？!?；;\n]{1,40}\s*(?:开发|创造|制作|编写|写|做|发明)(?:出来)?(?:了|的)?` 未区分被动创建者声明（“我是辞老师开发的”）与第一人称主动职业自述（“我是做前端开发的”“我是做后端开发的”“我是做游戏开发的”“我是前端开发”），将后者全部归为 `ASSISTANT_RELATIONSHIP_ASSERTION`。
- **修复方案**：在 [src/assistant-identity.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/assistant-identity.ts#L93-L110) 捕获主语（`我|椰椰`）、系动词（`是|由`）、中间成分与被动后缀，新增 `isSelfOccupationPassiveFalsePositive` 与 `hasAssistantPassiveCreatorAction`：
  - 仅在主语为 `我` 且动词为 `是` 时排除三类明确的人类职业自述：（1）无被动后缀（`出来`/`了`/`的`）的名词性职业（如“我是后端开发”）；（2）不含“的”且以主动工作动词领起（`做/搞/干/从事/负责/专攻/专注/学习/学/研究`）的自述（如“我是做前端开发的”）；（3）不含“的”且仅由封闭技术/职业领域词组成的自述（如“我是前端开发的”）。
  - 主语为 `椰椰`（“椰椰是做前端开发的”）、含 `由`（“我是由张三开发的”）、含人物定语（“我是做前端的张三开发的”）、以及主动语态 Creator 断言（“李四开发了你”）与第三方关系断言均保持原样拦截。
- **为什么是最小完整修复**：只在既有 `ASSISTANT_PASSIVE_CREATOR_ACTION_PATTERN` 判定点收敛误杀边界，未放宽任何 `椰椰`/`由`/第三方/Creator 保护，也未新增外部依赖或分类器。

### P1-B：`S07-C` — Owner 姓名写入路径与显式 `UPDATE` 路径契约不一致

- **实际触发路径**：
  1. Owner 发 `@椰椰 记住我叫小林` → `ProductionChatAgent.complete` 先调用 `MemoryService.tryHandleSelfAddressPreference` → 命中 `parseSelfAddressPreference` → 存入 `scopeType=OWNER, kind=ADDRESS_PREFERENCE, origin=EXPLICIT_SELF_ADDRESS, content="小林"`（回复“好，以后叫你小林。”）。
  2. Owner 发 `@椰椰 把我的名字改成阿林` → 未命中 `tryHandleSelfAddressPreference` / `tryHandleRequesterPreference` → 进入 `MemoryService.tryHandleExplicit`（`UPDATE`）→ `findExplicitMutationTargets` 仅匹配 `content` 形如 `我的名字是…` / `我叫…` 的记录，无法匹配 `kind=ADDRESS_PREFERENCE, content="小林"` → 返回“没找到你说的那条记忆。”。
- **根因文件与函数**：[src/memory-service.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-service.ts) 中 `findExplicitMutationTargets` 与 `tryHandleExplicit`（`UPDATE` 分支）。
- **原有实现为什么失败**：
  1. `findExplicitMutationTargets` 没有把 Owner 自己的 `ADDRESS_PREFERENCE`（经 `normalizeStoredSelfAddressPreference` 解析）纳入 `名字/姓名/称呼/昵称` 的合法目标；
  2. 即便定位到该记录，若 `tryHandleExplicit` 直接把模型返回的 `content="我叫阿林"` 写回 `kind=ADDRESS_PREFERENCE`，`normalizeStoredSelfAddressPreference("我叫阿林")` 会返回 `null` 而导致称呼彻底消失；若改成 `SELF_FACT`，则后续再发 `记住我叫大林` 又会产生重复的当前姓名记录。
- **修复方案**：
  1. 在 `findExplicitMutationTargets`（[src/memory-service.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-service.ts#L1988-L2034)）中：针对 `OWNER` 且 `subject=CURRENT_REQUESTER` 的 `ADDRESS_PREFERENCE` 记录，复用 `normalizeStoredSelfAddressPreference` 解析当前称呼值（同时兼容裸值 `"小林"` 与历史记录 `"记住我叫小林"` / `"我的昵称是小林"`）。当属性为 `称呼/昵称` 时直接合并候选；当属性为 `名字/姓名` 时，若已有显式 `SELF_FACT` 姓名记录则优先匹配前者（避免与独立昵称误冲突），否则回退匹配该 `ADDRESS_PREFERENCE` 记录。
  2. 在 `tryHandleExplicit` 的 `UPDATE` 分支（[src/memory-service.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-service.ts#L1254-L1270)）中：当被更新目标为 `CURRENT_REQUESTER` 的 `ADDRESS_PREFERENCE` 时，经 `parseUpdatedAddressPreference` 剥离可选的 `我叫 / 我的名字是 / 我的称呼是` 前缀并复用 `parseSelfAddressPreference`（含结构校验与 `AddressPreferenceSafetyPolicy` 安全检查），校验通过后原地 `store.update` 保持 `kind=ADDRESS_PREFERENCE` 与规范裸称呼值（如 `"阿林"`），既不产生重复记录也不允许绕过称呼安全策略。
- **为什么是最小完整修复**：不改变 `tryHandleSelfAddressPreference` 快速路径、不改变 `MemoryStore` 存储结构、不改变 `OWNER` 与普通 `MEMBER` 权限边界，同时兼容所有历史 `SELF_FACT` 与历史 `ADDRESS_PREFERENCE` 记录。

### P1-C：`S11-A` — `GROUP` 与 `PERSONAL` 合并窗口竞争导致个人核心记忆被截断

- **验证结论**：已独立复现并确认满足全部 P1 条件——在 `MemoryService.retrieveForChat` 中，`GROUP` 与 `PERSONAL` 共用单次 `store.retrieve(rules, 30)` 按 `updatedAt DESC` 截断；当群共享记忆累积 30 条较新记录时，成员有效且已授权的较早个人核心事实（`"我喜欢玩 PUBG"`）在进入 `buildAuthorizedMemoryWorkingSet` 前即被丢弃，最终 Prompt 完全缺失该记录，且无其他兜底路径。
- **根因文件与函数**：[src/memory-service.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-service.ts#L941-L995) 中 `MemoryService.retrieveForChat` 及 `groupRetrievalRules`。
- **修复方案**：
  1. 在 `retrieveForChat` 中改为**按授权 Scope 分开检索**：先分别以 `personalScopeRules(request)`（保留 `filterRequesterScopedRecords` 与 `readableRecords`）和 `groupScopeRule(request)`（保留 `readableRecords`）从 `MemoryStore` 各取上限 `MEMORY_ELIGIBLE_LIMIT`（30）条已授权非删除记录；
  2. 复用现有的 `orderForBudget(request.question, ..., identityContext)` 分别对两个已授权集合做确定性相关度/时间排序；
  3. 通过 `mergeScopedEligible` 在原有的总上限 `MEMORY_ELIGIBLE_LIMIT = 30` 内做保底配额合并（`MEMORY_PERSONAL_ELIGIBLE_RESERVE = 20`、`MEMORY_GROUP_ELIGIBLE_RESERVE = 10`，任一 scope 未用满的配额自动让渡给另一 scope），再交给 `buildAuthorizedMemoryWorkingSet` 执行既有 `MAX_WORKING_MEMORIES = 20` / `MAX_WORKING_MEMORY_CHARS = 6000` 预算控制。
- **为什么是最小完整修复**：不提高 `MEMORY_ELIGIBLE_LIMIT` 或 Prompt 预算上限，不改动 `MemoryStore` 结构或 `orderForBudget` 优先级契约，既消除了 `GROUP` 挤掉 `PERSONAL`（及反向饥饿），又完整保留所有 Scope 授权、隔离、可见性与软删除边界。

---

## 三、修改清单

| 文件 | 变更类型 | 变更摘要 | 是否影响接口 / 数据格式 |
| --- | --- | --- | --- |
| [src/assistant-identity.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/assistant-identity.ts) | 生产修复（P1-A） | 收敛 `ASSISTANT_PASSIVE_CREATOR_ACTION_PATTERN` 对第一人称职业自述的误判，新增 `isSelfOccupationPassiveFalsePositive` / `hasAssistantPassiveCreatorAction` | 否（无导出签名或数据格式变更） |
| [src/memory-service.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-service.ts) | 生产修复（P1-B、P1-C） | 1) `findExplicitMutationTargets` 与 `tryHandleExplicit` `UPDATE` 支持 Owner `ADDRESS_PREFERENCE` 姓名更新并保留安全校验；2) `retrieveForChat` 按 Scope 分池检索并通过 `mergeScopedEligible` 在 30 条上限内保底合并 | 否（`MemoryStore` schema、对外 API 与 Prompt 预算上限不变） |
| [src/assistant-identity-relationship.test.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/assistant-identity-relationship.test.ts) | 新增回归测试 | 新增 `occupation-self-intro-admitted-while-creator-and-third-party-blocked`（覆盖 4 条职业自述的自动+显式准入、Creator 断言拦截、第三方断言与玩笑拦截） | — |
| [src/memory-scope.test.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-scope.test.ts) | 新增回归测试 | 新增 `explicit-name-update-on-self-address-preference-and-legacy`（覆盖 `记住我叫小林` → `把我的名字改成阿林` → 无重复记录、历史记录兼容、安全策略与 `MEMBER` 权限边界） | — |
| [src/contextual-memory-working-set.test.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/contextual-memory-working-set.test.ts) | 新增回归测试 | 新增 `case25-scoped-eligible-prevents-group-starving-personal`（覆盖 30 条 GROUP 下个人多条召回 + GROUP 召回 + OWNER/MEMBER/跨群/PRIVATE/软删除隔离 + 预算边界） | — |
| [src/memory-quality-eval-v1.test.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-quality-eval-v1.test.ts) | 更新基线锁预期 | 保留 `ORIGINAL_V1_BASELINE_STATUS` 原始基线常量，将当前预期中的 `S07-C` / `S07-D` / `S11-A` 更新为 `PASS` 且 `EXISTING_DEFECT=[]` | — |
| [docs/yeye-long-term-memory-eval-v1-p1-fix-report.md](file:///g:/跳槽计划/项目/WeChat-Agent/docs/yeye-long-term-memory-eval-v1-p1-fix-report.md) | 新增报告 | 本对照报告（未覆盖原始基线报告） | — |

---

## 四、回归测试执行结果

| 命令 / 套件 | 结果 | 详情 |
| --- | --- | --- |
| `npm run test:memory-eval-v1` | `PASS`（exit `0`） | `[MEMORY_QUALITY_EVAL_V1_TEST_SUMMARY] cases=31 failures=0`（验证两次重复运行完全一致，`S07-D` / `S07-C` / `S11-A` 为 `PASS`，`EXISTING_DEFECT=0`） |
| `npm run eval:memory-v1 -- --strict` | 按预期退出 `1` | `PASS=16 / FAIL=10 / UNVERIFIED=1`；退出码 `1` 源于 10 项本轮明确不处理的 `TARGET_CAPABILITY_GAP` / `SECURITY_BOUNDARY` 场景仍保持 `FAIL`（未伪造 PASS） |
| `dist/assistant-identity-relationship.test.js` | `PASS`（exit `0`） | `cases=20 failures=0` |
| `dist/self-address-preference.test.js` | `PASS`（exit `0`） | `cases=10 failures=0` |
| `dist/requester-preference-management.test.js` | `PASS`（exit `0`） | `cases=37 failures=0` |
| `dist/memory-acceptance.test.js` | `PASS`（exit `0`） | `cases=6 failures=0` |
| `dist/memory-temporal-supersession.test.js` | `PASS`（exit `0`） | `cases=17 failures=0` |
| `dist/contextual-memory-working-set.test.js` | `PASS`（exit `0`） | `cases=29 failures=0` |
| `dist/group-topic-capsule.test.js` | `PASS`（exit `0`） | `cases=41 failures=0` |
| `dist/memory-evidence.test.js` | `PASS`（exit `0`） | `cases=22 failures=0` |
| `dist/memory-evidence-accumulator.test.js` | `PASS`（exit `0`） | `cases=15 failures=0` |
| `dist/memory-scope.test.js` | `PASS`（exit `0`） | `cases=45 failures=0` |
| `dist/memory-boundary-final.test.js` | `PASS`（exit `0`） | `cases=8 failures=0` |
| 完整 `npm test`（默认环境变量 `WECHAT_IMAGE_SEMANTIC_ADMISSION_ENABLED=0`） | `PASS`（exit `0`） | 全仓 74 个主测试文件 + pretest（`owner-chat`）全部通过。注：直接不带覆盖运行 `npm test` 时，本地 `.env` 中启用了 `WECHAT_IMAGE_SEMANTIC_ADMISSION_ENABLED=1`，导致无关用例 `image-intent-planner.test.js:35`（`feature defaults disabled`）报 `true !== false`，与本轮记忆修改无关。 |

---

## 五、剩余问题（本轮刻意未修改）

本轮修复仅解决了既有个人记忆契约内的 3 个实现缺陷，**不意味着**椰椰已具备自动关系记忆、自然群体记忆或跨周话题记忆。以下缺口与待验证项保持原样记录：

1. **未修复的 10 项 `FAIL`（目标能力缺口 / 安全边界限制）**：
   - `S01-B`：仅群内被动闲聊（未 `@椰椰`）不进入持久记忆（`SECURITY_BOUNDARY`, `TARGET_CAPABILITY_GAP`）。
   - `S02-B`：`REPEATED_BEHAVIOR` 累加器仅驻留内存（重启清空）且不支持同义改写合并（`TARGET_CAPABILITY_GAP`）。
   - `S03-A`：无成员间长期互动/关系记忆机制（`TARGET_CAPABILITY_GAP`, `SECURITY_BOUNDARY`）。
   - `S04-A`、`S05-A`：自然群聊中的共同经历与内部梗无跨周持久化路径（`TARGET_CAPABILITY_GAP`, `SECURITY_BOUNDARY`）。
   - `S06-A`：非封闭槽位兴趣/状态变更不会淘汰旧记录且 Prompt 不渲染时间戳（`TARGET_CAPABILITY_GAP`）。
   - `S07-A`、`S10-B`：普通群友无法通过显式指令纠正或删除一般个人事实（`SECURITY_BOUNDARY`, `TARGET_CAPABILITY_GAP`）。
   - `S08-B`：跨周（7 天+）话题连续性与近期状态缺失（`TARGET_CAPABILITY_GAP`）。
   - `S10-D`：Owner 自然语序“把…删掉”（句尾动词）不在显式删除高精门禁内（`SECURITY_BOUNDARY`, `TARGET_CAPABILITY_GAP`）。
2. **仍为 `UNVERIFIED` 的真实模型语义项**：
   - `S11-B`（Working Set 全量注入 20 条上限内时真实模型的精确率克制度）以及 12 个离线 PASS 场景在真实 LLM 下的 `REASONING` 自然表达、多方歧义主动澄清（`S09-A`）、真实 Extractor 对玩笑/反话/槽位的识别质量，均需后续真实模型语义评测验证。
