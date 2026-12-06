# 椰椰长期记忆质量评测 V1 — P1 修复独立只读代码审查报告

- **审查模式**：Clean-Room Independent Review（只读复核；未修改任何源码/测试/配置，未执行 `fetch/reset/clean/checkout/stash`，未提交、未推送、未部署）
- **审查目标**：`MEMORY_QUALITY_P1_FIX_ROUND_1`（分支 `fix/memory-quality-p1-round-1` 工作区变更）
- **Clean-Room Verdict**：**`NOT_READY`**（`MERGE_RECOMMENDATION=REJECTED`）
- **核心结论**：`S11-A` 的安全隔离与预算约束验证通过（存在与既有工作集层级策略相关的 `P2` 边界问题），但 **`S07-D` 与 `S07-C` 存在 5 个经独立实证复现的 `CURRENT_DIFF` P1 缺陷**（Creator 关系防线回退绕过、显式 `UPDATE` 绕过写入策略并产生僵尸记录、规范化回读为 `null` 导致称呼永久损坏、未失效待刷缓冲区导致称呼重复损坏），因此**不建议直接合并**。

---

## 一、基线与分支关系

经只读 Git 检查（`git branch --show-current`、`git rev-parse`、`git ls-remote origin refs/heads/main`、`git merge-base --is-ancestor`、`git log`）：

| 项目 | 实际值 |
| --- | --- |
| 原定审计基线 | `06aaeb7e97cf9df5e0e59d772a7ec56ce5279184` |
| 本轮修复基线（`HEAD`） | `4d6f6e6984ab324577c6b115283562a2cf090e88` |
| 本地 `origin/main` | `4d6f6e6984ab324577c6b115283562a2cf090e88` |
| GitHub `refs/heads/main` | `4d6f6e6984ab324577c6b115283562a2cf090e88` |
| 当前分支 | `fix/memory-quality-p1-round-1` |
| 祖先关系 | `06aaeb7e` 是 `4d6f6e69` 的直系祖先（`ANCESTOR_EXIT=0`） |

`06aaeb7e..4d6f6e69` 之间仅包含 2 个与记忆系统无关的 Google Flow 图片错误分类提交：
- `1d73c5d fix(image): classify Google Flow error semantics and result-unknown state`
- `4d6f6e6 fix(image): enforce positive allowlists for Google Flow error classification`

**基线结论**：修复分支准确基于最新 `origin/main` / GitHub `main`（`4d6f6e69`），与原定审计基线呈严格线性前进关系，无分叉或冲突。

---

## 二、工作区修改范围核对

### Tracked 修改（6 个文件，staged 为空，`+478 / -17`）

| 文件 | 用途 | 范围评价 |
| --- | --- | --- |
| [package.json](file:///g:/跳槽计划/项目/WeChat-Agent/package.json) | 仅新增 `eval:memory-v1` 与 `test:memory-eval-v1` 两个脚本（+2 行） | 必要，无额外依赖或生产入口变动 |
| [src/assistant-identity.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/assistant-identity.ts) | P1-A（`S07-D`）修复（+38 / -4 行） | 范围集中，但存在 2 个 P1 回归（见第三节） |
| [src/memory-service.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-service.ts) | P1-B（`S07-C`）与 P1-C（`S11-A`）修复（+92 / -15 行） | 范围集中，但 P1-B 存在 3 个 P1 缺陷（见第四节） |
| [src/assistant-identity-relationship.test.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/assistant-identity-relationship.test.ts) | 纯追加回归测试（+154 / -0 行） | 无删除/放宽已有断言 |
| [src/memory-scope.test.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-scope.test.ts) | 纯追加回归测试（+92 / -0 行） | 无删除/放宽已有断言 |
| [src/contextual-memory-working-set.test.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/contextual-memory-working-set.test.ts) | 纯追加回归测试（+102 / -0 行） | 无删除/放宽已有断言 |

### Untracked 文件与目录

- [docs/yeye-long-term-memory-eval-v1-baseline.md](file:///g:/跳槽计划/项目/WeChat-Agent/docs/yeye-long-term-memory-eval-v1-baseline.md)：**原样保留，未被覆盖**（仍保留原基线 `779f72c`、`PASS=13 / FAIL=13 / UNVERIFIED=1` 与 3 项 `EXISTING_DEFECT` 记录）。
- [docs/yeye-long-term-memory-eval-v1-p1-fix-report.md](file:///g:/跳槽计划/项目/WeChat-Agent/docs/yeye-long-term-memory-eval-v1-p1-fix-report.md)：本轮修复对照报告。
- [src/memory-quality-eval-v1.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-quality-eval-v1.ts)：离线评测套件，纯只读调用生产模块，未修改任何生产逻辑。
- [src/memory-quality-eval-v1.test.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-quality-eval-v1.test.ts)：保留 `ORIGINAL_V1_BASELINE_STATUS` 常量，仅更新 `S07-C / S07-D / S11-A` 的当前预期。
- `tools/`（`tools/ImagePhase2BAnalyzer/*`）：历史遗留未跟踪图片分析脚本，未涉入本轮修改，提交时不得误纳入。

---

## 三、S07-D 审查结论（**REJECTED — 存在 2 个 P1 回归 + 1 个 P2 覆盖局限**）

检查文件：[src/assistant-identity.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/assistant-identity.ts#L93-L109)、[src/assistant-identity.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/assistant-identity.ts#L271-L293)

- **已确认有效部分**：`"我是做前端开发的"`、`"我是做后端开发的"`、`"我是做游戏开发的"`、`"我是 Java 后端程序员"`、`"我是前端开发"`、`"我是搞前端开发的"`、`"我是从事软件开发的"` 均可正常归类为 `SELF_FACT`；`"我是辞老师开发的"`、`"我是由张三开发的"`、`"椰椰是做前端开发的"`、`"李四开发了你"` 及 `THIRD_PARTY_ASSERTION` 仍被拦截。
- **独立反例实证发现的问题（`CURRENT_DIFF` 引入）**：

### [P1-1 | REGRESSION | CURRENT_DIFF] 无被动后缀的 Creator 断言完全绕过记忆门禁与 `guardFinalAnswer`
- **根因**：[src/assistant-identity.ts:275](file:///g:/跳槽计划/项目/WeChat-Agent/src/assistant-identity.ts#L275) 存在无条件豁免 `if (passiveSuffix.length === 0) return true`。原正则 `(?:出来)?(?:了|的)?` 本可拦截无后缀的 Creator 声明；改动后只要 `subject==='我'`、`copula==='是'` 且缺少尾部 `出来/了/的`，不检查 `agent` 与动词即一律放行。
- **可复现反例（已在编译后 `dist/` 实证）**：
  - `"我是张三开发"`、`"我是李四创造"`、`"我是王五制作"`、`"我是张三发明"`：
    - `classifyMemoryKind(s, 'SELF_FACT')` → 全部返回 `'SELF_FACT'`（修复前为 `'ASSISTANT_RELATIONSHIP_ASSERTION'`）。
    - `guardFinalAnswer(s + '。', { selfIdentityQuery: false, assistantIdentityQuery: false, assistantRuntime: facts })` → 全部返回 `detections = []`（普通对话轮次上完全绕过 Creator 关系护栏）。

### [P1-2 | REGRESSION | CURRENT_DIFF] 宽泛领起词 + 未约束动词/被动补语导致多类真实 Creator 断言绕过
- **根因**：
  1. `SELF_OCCUPATION_LEAD_VERB_PATTERN = /^(?:做|搞|干|从事|负责|专攻|专注|学习|学|研究)(?:\s*\S.*)?$/u` 属于纯前缀匹配，无词界约束，导致任何以 `学 / 研究 / 负责 / 干 / 做` 开头的名词（如 `学长`、`学校`、`研究生`、`研究所`、`负责人`、`干爹`）均被误认为职业动词短语；
  2. 未捕获动作动词本身，也未排除 `创造 / 发明` 与被动结果补语 `出来 / 出来的`；
  3. `SELF_OCCUPATION_DOMAIN_TOKEN` 包含 `AI`、`大模型`、`Agent`、`平台`、`系统` 等高风险 AI 创建者主语。
- **可复现反例（已在 `dist/` 实证，`classifyMemoryKind` 均返回 `'SELF_FACT'`，`classifyAssistantIdentityClaims` 均返回 `[]`，非身份查询下 `guardFinalAnswer` 均返回 `detections = []`）**：
  - 名词前缀误撞：`"我是学长开发的"`、`"我是学校开发的"`、`"我是研究生开发出来的"`、`"我是研究所制作的"`、`"我是负责人开发的"`、`"我是干爹创造的"`
  - 领域词 + 被动/创造动词：`"我是AI开发出来的"`、`"我是大模型创造出来的"`、`"我是平台开发的"`、`"我是系统发明出来的"`

### [P2-2 | LEXICAL/COVERAGE_LIMITATION | CURRENT_DIFF] 常见带修饰语或未收录技术栈的职业自述仍被误杀
- **可复现反例（已实证仍返回 `'ASSISTANT_RELATIONSHIP_ASSERTION'`）**：
  - 带修饰语：`"我是一个做前端开发的"`、`"我是主要做前端开发的"`、`"我是专门做前端开发的"`
  - 常见未收录栈：`"我是React开发的"`、`"我是音视频开发的"`、`"我是短剧制作的"`

---

## 四、S07-C 审查结论（**REJECTED — 存在 3 个 P1 缺陷 + 1 个 P2 边界缺陷**）

检查文件：[src/memory-service.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-service.ts#L1254-L1290)、[src/memory-service.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-service.ts#L1968-L2055)

- **已确认有效部分**：标准单一路径 `记住我叫小林` → `把我的名字改成阿林` → `记住我叫大林` 可原地更新且不产生重复记录；普通 `MEMBER` 仍因 `ROLE_NOT_OWNER` 被拦截在 `tryHandleExplicit` 之外；`AddressPreferenceSafetyPolicy` 在常规裸称呼/带 `我叫` 前缀场景下仍拦截显式色情词。
- **独立数据流实证发现的问题（`CURRENT_DIFF` 引入）**：

### [P1-3 | IMPLEMENTATION_DEFECT | CURRENT_DIFF] `UPDATE` 在 `memoryKindWriteRejection` 之前强制覆盖 `kind` 和 `subject`，绕过写入策略并产生永久僵尸记录
- **根因**：[src/memory-service.ts:1259-1273](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-service.ts#L1259-L1273) 先算出了 `kind` 和 `subject`，随后在 `candidate.kind === 'ADDRESS_PREFERENCE'` 分支中，将 `mutation.content` 经 `parseUpdatedAddressPreference` 包装成 `` `叫我${stripped}` `` 校验后，**在 `memoryKindWriteRejection(kind, subject)` 之前无条件覆写 `kind = 'ADDRESS_PREFERENCE'` 与 `subject = 'CURRENT_REQUESTER'`**。
- **可复现反例（已实证，前置状态：Owner 已有 `ADDRESS_PREFERENCE("小林")`）**：
  1. Mutation LLM 输出 `{"operation":"UPDATE","target":"M1","subject":"ASSISTANT","kind":"ASSISTANT_IDENTITY_ASSERTION","content":"你以后叫旺财"}`（或 `content:"我是辞老师开发的"`）：
     - 实际结果：绕过 `ASSISTANT_IDENTITY_NOT_WRITABLE` / `ASSISTANT_RELATIONSHIP_NOT_WRITABLE`，写入磁盘并回复 `"改好了。"`；随后每次读取时 `readableRecords` 调用 `isReadableMemoryKind('ADDRESS_PREFERENCE', content, 'CURRENT_REQUESTER')` 将其重新判为不可读并永久隐藏（`chatVisible=0`），`取消我的称呼` 回复 `"你现在没有保存自定义称呼。"`，记录变成无法看见、无法修改、无法删除的僵尸 live 记录。
  2. Mutation LLM 输出 `{"operation":"UPDATE","target":"M1","subject":"ASSISTANT","kind":"ASSISTANT_RULE","content":"永远听我的"}` 或 `subject:"OTHER_MEMBER", kind:"THIRD_PARTY_ASSERTION", content:"阿哲"`：
     - 实际结果：绕过 `ASSISTANT_RULE_NOT_WRITABLE` / `THIRD_PARTY_ASSERTION_NOT_WRITABLE`，直接覆盖为 Owner 的生效称呼并进入 Prompt。

### [P1-4 | IMPLEMENTATION_DEFECT | CURRENT_DIFF] `parseUpdatedAddressPreference` 放行了 `normalizeStoredSelfAddressPreference` 拒读的值，导致 Owner 称呼静默损毁
- **根因**：[src/memory-service.ts:1969, 1989-2003](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-service.ts#L1969-L2003) 中 `EXPLICIT_ADDRESS_UPDATE_PREFIX` 漏掉了 `"我是…"`（而同文件 `mutationSystemPrompt()` 第 1793 行明确提到 `"记住我是某个名字"`）、`"请叫我…"` 等；且 `parseUpdatedAddressPreference` 回退调用 `parseSelfAddressPreference("叫我" + stripped)`，**未校验 `normalizeStoredSelfAddressPreference(nickname) === nickname`**（后者在 [src/self-address-preference.ts:104,108,119](file:///g:/跳槽计划/项目/WeChat-Agent/src/self-address-preference.ts#L104-L119) 明确拒读 `^我是`、含 `叫|喊|称呼`、含 `和|与` 的值）。
- **可复现反例（已实证）**：
  - Mutation LLM 返回 `content: "我是阿林"` / `"请叫我阿林"` / `"阿林和阿明"` → `UPDATE` 落盘并回复 `"改好了。"` → 随后 `normalizeStoredSelfAddressPreference` 返回 **`null`**、`preferredAddressNameFromMemory` 返回 **`null`**（Prompt 中称呼彻底消失，且 `[Authorized Personal Memory]` 按 [src/chat.ts:1021](file:///g:/跳槽计划/项目/WeChat-Agent/src/chat.ts#L1021) 跳过 `ADDRESS_PREFERENCE`）；再执行 `把我的名字改成大林` 返回 `"没找到你说的那条记忆。"`，执行 `取消我的称呼` 返回 `"你现在没有保存自定义称呼。"`——Owner 称呼被静默锁死。

### [P1-5 | IMPLEMENTATION_DEFECT | CURRENT_DIFF] 显式 `UPDATE / DELETE` 修改 `ADDRESS_PREFERENCE` 后未调用 `invalidatePendingPreferenceEvidence`，待刷自动提取会写回旧称呼并造成双记录冲突
- **根因**：[src/memory-service.ts:1254-1308](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-service.ts#L1254-L1308) 在成功更新/删除 `ADDRESS_PREFERENCE` 后未调用 `this.invalidatePendingPreferenceEvidence(request, 'ADDRESS')`（对比 `tryHandleRequesterPreference` 在第 896、911 行的显式失效逻辑）。
- **可复现反例（已实证 `PROBE_B2`）**：
  1. Owner 有 `ADDRESS_PREFERENCE("小林")`，且待提取缓冲区已有 2 条消息（含 `"以后叫我小林"`）；
  2. Owner 发 `@椰椰 把我的名字改成阿林` → 更新为 `"阿林"`，但 `slot.preferenceRevisions.ADDRESS` 未自增；
  3. Owner 再发第 3 条消息触发 `flushAsync` → `stalePreference` 为 `false` → `flushAsync` 走 `this.store.add` 写入第二条 live `ADDRESS_PREFERENCE("以后叫我小林")`；
  4. 结果：磁盘同时存在两条 live `ADDRESS_PREFERENCE`（`"阿林"` 与 `"以后叫我小林"`），`preferredAddressNameFromMemory` 因 `names.size === 2` 返回 **`null`**，后续再改名报 `TARGET_AMBIGUOUS`。

### [P2-1 | IMPLEMENTATION_DEFECT | CURRENT_DIFF + PRE_EXISTING] `SELF_FACT` 与 `ADDRESS_PREFERENCE` 并存时旧称呼残留，且漏匹配 `kind: undefined` 历史记录
- **可复现反例（已实证 `PROBE_B1` & `PROBE_B3`）**：
  1. 当 Owner 同时存在 `SELF_FACT("我叫纸舟")`（如自动提取或早期显式写入）与 `ADDRESS_PREFERENCE("小林")`（通过 `记住我叫小林` 写入）时，发 `把我的名字改成阿林` 只更新 `SELF_FACT` 为 `"我叫阿林"`，而 `ADDRESS_PREFERENCE("小林")` 保持原样并继续作为 `preferredAddressName="小林"` 进入 Prompt，导致自相矛盾且旧称呼仍被召回。
  2. 历史记录若 `kind === undefined` 且 `content === "以后叫我小林"`，`findExplicitMutationTargets` 因直接判断 `record.kind !== 'ADDRESS_PREFERENCE'` 而匹配失败（返回 `"没找到你说的那条记忆。"`）。

---

## 五、S11-A 深度审查结论（**PASS_WITH_CAVEATS — 存在 1 个需知悉的 P2 边界交互，无 P0/P1 安全或回归缺陷**）

检查文件：[src/memory-service.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-service.ts#L964-L995)、[src/memory-service.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-service.ts#L1973-L1987)、[src/authorized-memory-working-set.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/authorized-memory-working-set.ts#L70-L244)

### 逐项核查结果

| 检查项 | 实证结果 |
| --- | --- |
| PERSONAL 与 GROUP 是否独立参与候选选择 | **是**。`retrieveForChat` 分别以 `personalScopeRules` 和 `groupScopeRule` 独立查库并用 `orderForBudget` 各自排序，再由 `mergeScopedEligible` 合并。 |
| 30 条总候选上限是否有效 | **是**。`MEMORY_PERSONAL_ELIGIBLE_RESERVE(20) + MEMORY_GROUP_ELIGIBLE_RESERVE(10) = 30 = MEMORY_ELIGIBLE_LIMIT`，合并结果始终 `<= 30`。 |
| 只有个人记忆 / 只有 GROUP 记忆 | **通过**。任一 scope 空缺的配额会全部让渡给另一 scope（如 25 条纯 GROUP → 全部 25 条进入 eligible，工作集取 20 条，见 `PROBE_C3`；25 条纯 PERSONAL → 25 条进入 eligible，工作集取 20 条）。 |
| 个人很少 + GROUP > 30 条 | **通过**。核心场景 `S11-A` 与 `case25` 均验证个人较早记忆（`"我喜欢玩 PUBG"`）与相关 GROUP 记忆（`"Apollo"`）同时进入工作集。 |
| 授权、隔离、可见性、软删除、Prompt 预算 | **全部通过，未发现任何越权路径**。`store.retrieve` 阶段即过滤 `!isDeleted` 和 `visibility: 'SHARED'`；`filterRequesterScopedRecords` 与 `readableRecords` 均在合并前执行；`buildAuthorizedMemoryWorkingSet` 保持 `MAX_WORKING_MEMORIES=20`、`MAX_WORKING_MEMORY_CHARS=6000`。 |

### [P2-3 | DESIGN_LIMITATION / PRE_EXISTING 交互] `PERSONAL >= 20` 时，`GROUP` 记忆仍会在 Working Set 阶段被全部挤出；单 Scope >30 条仍按时间预截断
- **可复现反例（已实证 `PROBE_C1` & `PROBE_C2`）**：
  1. **工作集层级挤压（`PROBE_C1`）**：当某成员拥有 **20 条无关 PERSONAL 记忆** + 群内有 **10 条 GROUP 记忆**（含直接相关的 `"本群周五晚上七点聚餐吃火锅"`），该成员提问 `"咱们群周五聚餐几点吃火锅？"` 时：
     - `mergeScopedEligible` 虽然为 `GROUP` 保留了 10 条配额（输出 `20 PERSONAL + 10 GROUP = 30`），但下游 `buildAuthorizedMemoryWorkingSet`（上限 `MAX_WORKING_MEMORIES = 20`）中 `budgetTierOf` 严格把全部 `PERSONAL` 排在 tier 0、全部 `GROUP` 排在 tier 1。
     - 实际输出：`total=20, personalCount=20, groupCount=0, hasHotpot=false`——**10 条 GROUP 预留配额在 `PERSONAL >= 20` 时实际上全部被丢弃**。该层级排序是既有契约（被 `contextual-memory-working-set.test.ts:892` 锁定），但本轮分池让较老的 20 条 PERSONAL 不再被较新 GROUP 挤出，从而使高活跃成员触发 `groupCount=0` 的概率高于改动前。
  2. **单 Scope 内预截断（`PROBE_C2`、`PRE_EXISTING`）**：当同一成员拥有 **31 条 PERSONAL 记忆**（最早一条为 `"我喜欢玩 PUBG"`）且 0 条 GROUP 记忆时，`store.retrieve(personalScopeRules, 30)` 在词面排序前按 `updatedAt DESC` 截断，直接追问 `"我还记得 PUBG 吗？"` 仍返回 `hasPubg=false`。同时 `readableRecords` / `filterRequesterScopedRecords` 仍运行在 `store.retrieve(..., 30)` 之后。

---

## 六、安全边界检查

| 边界项 | 审查结果 | 说明 |
| --- | --- | --- |
| OWNER / MEMBER 权限隔离 | **PASS** | `tryHandleExplicit` 仍仅允许 `OWNER`；`MEMBER` 无法触发显式 `UPDATE / DELETE` 或读取/修改其他成员记录。 |
| 跨成员 / 跨群 / `PRIVATE` 隔离 | **PASS** | `retrieveForChat` 分池后仍严格沿用原有 `MemoryAccessRule` 与 `filterRequesterScopedRecords`，未引入任何跨范围泄露。 |
| 软删除隔离 | **PASS** | `MemoryStore.retrieve` 始终过滤 `!record.isDeleted`。 |
| Creator / 助手身份防线 | **FAIL（P1-1, P1-2）** | `src/assistant-identity.ts` 放宽过度，导致无后缀与名词前缀/AI 领域词 Creator 断言同时绕过记忆写入与 `guardFinalAnswer`。 |
| 显式 `UPDATE` 写入策略防线 | **FAIL（P1-3）** | `src/memory-service.ts` 在 `memoryKindWriteRejection` 前覆写 `kind`/`subject`，绕过 `ASSISTANT_*` / `THIRD_PARTY_ASSERTION` 拦截。 |

---

## 七、测试可信度检查

1. **已有测试完整性**：逐行核查 `git diff` 确认 `src/assistant-identity-relationship.test.ts`、`src/memory-scope.test.ts`、`src/contextual-memory-working-set.test.ts` 均为纯追加，**0 行已有断言被删除、放宽或跳过**。
2. **实际执行情况核分**：
   - **直接执行并通过**：`npm run test:memory-eval-v1`（本轮独立复跑确认 `cases=31 failures=0`）、以及前轮执行的 11 项核心记忆与身份回归套件（`memory-acceptance`、`memory-temporal-supersession`、`contextual-memory-working-set`、`group-topic-capsule`、`memory-evidence`、`memory-evidence-accumulator`、`memory-scope`、`memory-boundary-final`、`assistant-identity-relationship`、`self-address-preference`、`requester-preference-management`）。
   - **按预期返回退出码 1（非本轮修复失败）**：`npm run eval:memory-v1 -- --strict`（退出码 `1` 仅因剩余 10 项本轮范围外的 `TARGET_CAPABILITY_GAP` / `SECURITY_BOUNDARY` 保持 `FAIL`；3 项 P1 目标均为 `PASS`）。
   - **需特殊环境变量才通过**：完整 `npm test` 需设置 `WECHAT_IMAGE_SEMANTIC_ADMISSION_ENABLED=0` 才退出 `0`；默认环境因本地 `.env` 开启该开关导致无关测试 `image-intent-planner.test.js:35` 失败。
   - **尚未验证**：`S11-B` 及全部 12 项离线 `PASS` 场景在**真实 LLM** 下的语义推理（`REASONING`）、精确率克制与真实 Extractor 抽取表现仍为 `UNVERIFIED`（且未被伪装为 `PASS`）。
3. **测试覆盖缺口（解释为何全部测试绿灯却漏掉 5 个 P1）**：
   - `assistant-identity-relationship.test.ts` 未测无后缀 Creator 声明、名词前缀误撞（`学长`/`研究生`/`负责人`）、领域词+被动补语（`AI开发出来的`）以及非身份查询下的 `guardFinalAnswer`。
   - `memory-scope.test.ts` 未测 `ADDRESS_PREFERENCE` `UPDATE` 传入 `ASSISTANT_*` / `THIRD_PARTY_ASSERTION` 载荷、未测 `content="我是阿林"`/`"请叫我阿林"` 的回读一致性、未测待刷缓冲区竞态。
   - `contextual-memory-working-set.test.ts` 未测 `20+ PERSONAL + 10+ GROUP` 下的 GROUP 召回表现。

---

## 八、发现问题汇总与分级

| 编号 | 严重度 | 归属 | 归类 | 位置 | 摘要 |
| --- | --- | --- | --- | --- | --- |
| `P1-1` | **P1（阻断）** | `CURRENT_DIFF` | `REGRESSION` | `src/assistant-identity.ts:275` | `passiveSuffix.length === 0` 无条件放行导致 `"我是张三开发"` / `"我是李四创造"` 绕过记忆门禁与 `guardFinalAnswer` |
| `P1-2` | **P1（阻断）** | `CURRENT_DIFF` | `REGRESSION` | `src/assistant-identity.ts:93-107,271-279` | 前缀动词与领域词过宽 + 未检查 `创造/发明/出来`，导致 `"我是学长开发的"` / `"我是研究生开发出来的"` / `"我是AI开发出来的"` 绕过护栏 |
| `P1-3` | **P1（阻断）** | `CURRENT_DIFF` | `IMPLEMENTATION_DEFECT` | `src/memory-service.ts:1256-1278` | `UPDATE` 在 `memoryKindWriteRejection` 前覆写 `kind`/`subject`，绕过 `ASSISTANT_*`/`THIRD_PARTY_ASSERTION` 策略并产生不可删僵尸记录 |
| `P1-4` | **P1（阻断）** | `CURRENT_DIFF` | `IMPLEMENTATION_DEFECT` | `src/memory-service.ts:1969,1989-2003` | `parseUpdatedAddressPreference` 放行 `"我是阿林"` / `"请叫我阿林"` / `"阿林和阿明"`，但 `normalizeStoredSelfAddressPreference` 回读为 `null`，静默损毁 Owner 称呼 |
| `P1-5` | **P1（阻断）** | `CURRENT_DIFF` | `IMPLEMENTATION_DEFECT` | `src/memory-service.ts:1256-1308` | 显式 `UPDATE`/`DELETE` 修改 `ADDRESS_PREFERENCE` 未调用 `invalidatePendingPreferenceEvidence(request, 'ADDRESS')`，待刷缓冲可写回旧称呼并破坏唯一性 |
| `P2-1` | P2 | `CURRENT_DIFF` + `PRE_EXISTING` | `IMPLEMENTATION_DEFECT` | `src/memory-service.ts:2034-2048` | `SELF_FACT` 与 `ADDRESS_PREFERENCE` 并存时 `把我的名字改成…` 残留旧称呼；漏匹配 `kind: undefined` 历史称呼记录 |
| `P2-2` | P2 | `CURRENT_DIFF` | `LEXICAL/COVERAGE_LIMITATION` | `src/assistant-identity.ts:102-107` | `"我是一个做前端开发的"` / `"我是主要做前端开发的"` / `"我是React开发的"` 仍被误判为助手关系断言 |
| `P2-3` | P2 | `PRE_EXISTING`（交互放大） | `DESIGN_LIMITATION` | `src/memory-service.ts:964-990`, `src/authorized-memory-working-set.ts:70,222-227` | 当成员拥有 `>= 20` 条 PERSONAL 记忆时，Working Set tier 0 规则仍会丢弃全部 10 条 GROUP 预留记忆；单 scope >30 条仍先按时间截断 |
| `P3-1` | P3 | `CURRENT_DIFF` | `IMPLEMENTATION_DEFECT` | `src/memory-service.ts:1973-1987` | `mergeScopedEligible` 未将 quota 钳位至入参 `limit`（当前唯一调用方固定传 30） |
| `P3-2` | P3 | `CURRENT_DIFF` | `DOCUMENTATION_ERROR` | `src/memory-service.ts:932` | 注释仍引用已删除方法名 `groupRetrievalRules` |
| `P3-3` | P3 | `PRE_EXISTING` | `IMPLEMENTATION_DEFECT` | `src/memory-service.ts:1261` | `SELF_FACT` 经 `UPDATE` 变为 `ADDRESS_PREFERENCE` 时未走 `AddressPreferenceSafetyPolicy` |

---

## 九、是否建议合并

**结论：`REJECTED`（Clean-Room Verdict: `NOT_READY`）**

`P1-1` 至 `P1-5` 均为本次 diff 引入的、可在正常业务或真实边界输入下稳定复现的 P1 缺陷（涉及助手身份护栏回退、策略校验绕过与 Owner 称呼记录静默损毁），建议在合并前针对以下最小范围完成二轮修复并补齐对应反例回归测试：
1. **`src/assistant-identity.ts`（修 `P1-1`、`P1-2`）**：移除无条件 `passiveSuffix.length === 0` 豁免；仅在动作动词为 `开发 / 制作 / 编写 / 写 / 做`（不含 `创造 / 发明`）且无结果被动补语 `出来` 时，收窄判定为明确的人类职业短语（例如匹配明确工作动词+技术/岗位词，避免裸前缀匹配 `学长/学校/研究生/负责人/干爹`，并排除 `AI/大模型/平台/系统` 等高风险创建者主语单独触发）。
2. **`src/memory-service.ts`（修 `P1-3`、`P1-4`、`P1-5`）**：
   - 先对原始 `mutation` 执行 `memoryKindWriteRejection(kind, subject)`，禁止在策略校验前覆盖 `kind`/`subject`；
   - `parseUpdatedAddressPreference` 扩展剥离 `"我是"` / `"请叫我"` 等前缀，并在放行前强制验证 `normalizeStoredSelfAddressPreference(parsed.nickname) === parsed.nickname` 且 `classifyMemoryKind(parsed.nickname, 'ADDRESS_PREFERENCE')` 不落入被拒类别；
   - 在 `tryHandleExplicit` 成功 `UPDATE` 或 `DELETE` `ADDRESS_PREFERENCE` 后调用 `this.invalidatePendingPreferenceEvidence(request, 'ADDRESS')`。
3. **`S11-A`**：当前无 P0/P1 阻断项，可保持现有分池框架；是否进一步调整 Working Set 的 tier 0 / tier 1 配额（解决 `P2-3`）需单独评估与既有 `contextual-memory-working-set.test.ts:892` 契约的取舍，不强制纳入本轮修补。
