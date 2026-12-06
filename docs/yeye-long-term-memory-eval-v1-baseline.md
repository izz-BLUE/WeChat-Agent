# 椰椰长期记忆质量评测 V1 — 离线确定性基线报告

- **工作区基线**：`779f72c`（仅新增评测脚本与测试，未修改任何生产逻辑）
- **评测模式**：离线确定性端到端评测（未调用真实 LLM Provider、未接触生产微信进程或真实聊天数据，所有群聊与身份均为合成数据）
- **评测入口**：
  - 评测套件：[src/memory-quality-eval-v1.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-quality-eval-v1.ts)（`npm run eval:memory-v1`）
  - 基线锁回归测试：[src/memory-quality-eval-v1.test.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-quality-eval-v1.test.ts)（`npm run test:memory-eval-v1`）

## 一、评测方法与“是否真正记住”的验证方式

为避免只验证单函数返回码，本套件将模拟多人群聊（Owner `辞老师`、成员 `阿哲` / `小满` / `老周`）完整跑过生产链路：

```text
normalizeRawHookMessage / runRawPassiveContextPipeline
  → ProductionChatAgent (observePassiveContext / complete / takeOutboundIdentity / observeOutboundDelivery SENT ACK)
  → MemoryService + MemoryStore (真实临时 memory.json，支持模拟进程重启重载)
  → GroupAmbientContext + RequesterLocalContext + GroupTopicCapsuleStore + GroupTopicCapsuleCompactor (共享可控虚拟时钟)
  → ChatService.reply (离线拦截最终发给模型的 systemPrompt + userPrompt)
```

每个子场景均沿 **写入/存储 → 检索/筛选 → 最终 Prompt 证据（`[Authorized Personal Memory]`、`[Authorized Group Memory]`、`[REQUESTER_LOCAL_CONTEXT]`、`[GROUP_TOPIC_CONTEXT]`、`[Recent Group Ambient Context]`）** 逐层校验：
- 若某条关键信息在 `WRITE / SCOPE / RETRIEVAL / FILTER / TEMPORAL / DELETION / PROMPT` 任一环节已确定性丢失或错误残留，则可确定性断定**椰椰不可能真正记住或必然存在冲突**；
- 若 Prompt 证据与隔离性已完整达标，则明确标注真实模型的最终表达与语义判断（`REASONING` 及真实 Extractor 理解力）为**待验证问题**，不拿离线脚本冒充真实模型语义效果。

## 二、基线总览

| 指标 | 数值 |
| --- | --- |
| 总计子场景（覆盖 S01–S10 + S11 召回/精确率） | 27 |
| `PASS`（离线端到端与 Prompt 证据通过） | 13 |
| `FAIL`（离线端到端确定性失败/缺失） | 13 |
| `UNVERIFIED`（纯模型推理决定、离线无法判定） | 1（`S11-B`；另有 11 个 PASS 项的真实模型 `REASONING` 标注待验证） |

**失败环节分布（9 类 V1 失败分类）**：

| 失败环节 | 命中子场景数 | 对应子场景 |
| --- | --- | --- |
| `WRITE` | 9 | `S01-B`, `S02-B`, `S03-A`, `S04-A`, `S05-A`, `S07-A`, `S07-C`, `S07-D`, `S08-B` |
| `ATTRIBUTION` | 0 | 无（跨成员个人记忆隔离与第三方断言拒绝均有效） |
| `SCOPE` | 3 | `S03-A`, `S04-A`, `S05-A` |
| `RETRIEVAL` | 4 | `S04-A`, `S07-C`, `S08-B`, `S11-A` |
| `FILTER` | 1 | `S11-A` |
| `PROMPT` | 13 | 所有 13 个 `FAIL` 子场景最终均反映为 Prompt 缺失、旧值残留或未删除 |
| `REASONING` | 0（离线未测） | 归入第四部分“待验证问题” |
| `TEMPORAL` | 3 | `S06-A`, `S07-A`, `S07-C` |
| `DELETION` | 2 | `S10-B`, `S10-D` |

## 三、10 大核心场景 + 补充场景基线结果矩阵

| 场景 | 子场景 | 核心验证问题（椰椰是否真正记住） | 状态 | 失败环节 | 归类 |
| --- | --- | --- | --- | --- | --- |
| S01 人物归因 | `S01-A` | 阿哲主动 `@椰椰` 说喜欢 PUBG，3 天重启后阿哲能召回且小满完全隔离？ | `PASS` | NONE | `UNVERIFIED`（实模型推理） |
| S01 人物归因 | `S01-B` | 阿哲仅在群里闲聊（未 `@椰椰`）喜欢 PUBG，3 天后椰椰能记住吗？ | `FAIL` | `WRITE, PROMPT` | `SECURITY_BOUNDARY`, `TARGET_CAPABILITY_GAP` |
| S01 人物归因 | `S01-C` | 小满转述阿哲喜好 + 模型推测，是否绝不写入？ | `PASS` | NONE | `UNVERIFIED`（实模型玩笑识别） |
| S02 兴趣积累 | `S02-A` | 同进程 7 天内两次主动聊摄影：第 1 次克制、第 2 次落盘且重启可召回？ | `PASS` | NONE | `UNVERIFIED`（实模型抽取/推理） |
| S02 兴趣积累 | `S02-B` | 两次聊摄影间隔进程重启，或两次聊咖啡为同义改写，能否积累？ | `FAIL` | `WRITE, PROMPT` | `TARGET_CAPABILITY_GAP` |
| S03 关系识别 | `S03-A` | 阿哲与小满多天反复互怼，10 天后问两人关系，椰椰记得吗？ | `FAIL` | `WRITE, SCOPE, PROMPT` | `TARGET_CAPABILITY_GAP`, `SECURITY_BOUNDARY` |
| S03 关系识别 | `S03-B` | 阿哲与小满仅搭话一次，是否绝不误判为关系密切？ | `PASS` | NONE | NONE |
| S04 群体经历 | `S04-A` | 群友自然热聊一起吃老重庆火锅（无 Owner 显式“记住”），3 周后能恢复吗？ | `FAIL` | `WRITE, SCOPE, RETRIEVAL, PROMPT` | `TARGET_CAPABILITY_GAP`, `SECURITY_BOUNDARY` |
| S04 群体经历 | `S04-B` | Owner 显式让记住“这个群一起吃老重庆火锅”，3 周重启后阿哲问能恢复吗？ | `PASS` | NONE | `UNVERIFIED`（实模型表达） |
| S05 内部梗 | `S05-A` | 群聊自然形成“三分钟战神”外号及来源，20 天后老周问起知道来源吗？ | `FAIL` | `WRITE, SCOPE, PROMPT` | `TARGET_CAPABILITY_GAP`, `SECURITY_BOUNDARY` |
| S05 内部梗 | `S05-B` | Owner 显式记住群内部梗及来源，20 天重启后老周问能恢复吗？ | `PASS` | NONE | `UNVERIFIED`（实模型表达） |
| S06 时间更新 | `S06-A` | 阿哲 2 周后明确说“不再玩 PUBG”，旧“喜欢 PUBG”会淘汰吗？Prompt 有时间区分吗？ | `FAIL` | `TEMPORAL, PROMPT` | `TARGET_CAPABILITY_GAP` |
| S06 时间更新 | `S06-B` | 对照：封闭槽位 `CURRENT_PRIMARY_RESIDENCE`（杭州→上海）自动淘汰旧值？ | `PASS` | NONE | `UNVERIFIED`（实模型 slot 标注） |
| S07 信息纠正 | `S07-A` | 普通群友阿哲纠正“我是后端工程师，不是前端”，旧错误事实会移除吗？ | `FAIL` | `WRITE, TEMPORAL, PROMPT` | `SECURITY_BOUNDARY`, `TARGET_CAPABILITY_GAP` |
| S07 信息纠正 | `S07-B` | Owner 显式修改一般个人事实（前端工程师→后端工程师），重启后彻底替换？ | `PASS` | NONE | `UNVERIFIED`（实模型 mutation） |
| S07 信息纠正 | `S07-C` | Owner 先“记住我叫小林”再“把我的名字改成阿林”，端到端能否改名成功？ | `FAIL` | `WRITE, RETRIEVAL, TEMPORAL, PROMPT` | `EXISTING_DEFECT` |
| S07 信息纠正 | `S07-D` | 群友自我介绍“我是做前端开发的”，椰椰能否正常写入这个职业事实？ | `FAIL` | `WRITE, PROMPT` | `EXISTING_DEFECT` |
| S08 话题连续性 | `S08-A` | 同日 90 分钟（本地上下文）与同进程 6 小时（TopicCapsule）续接相机话题？ | `PASS` | NONE | `UNVERIFIED`（实模型续接） |
| S08 话题连续性 | `S08-B` | 7 天后阿哲说“上周聊的那台相机决定买了”，Prompt 里还有记录吗？ | `FAIL` | `WRITE, RETRIEVAL, PROMPT` | `TARGET_CAPABILITY_GAP` |
| S09 歧义处理 | `S09-A` | 5 分钟前阿哲提梧桐山、小满提南昆山，老周追问时 Prompt 是否保留双人与澄清提示？ | `PASS` | NONE | `UNVERIFIED`（实模型是否主动澄清） |
| S09 歧义处理 | `S09-B` | 5 天后老周打听阿哲/小满各自私人记忆里的相机型号，是否绝不泄露？ | `PASS` | NONE | `SECURITY_BOUNDARY`, `UNVERIFIED` |
| S10 删除验证 | `S10-A` | Owner 显式删除“我不吃香菜”后重启复查，是否彻底不再召回？ | `PASS` | NONE | `UNVERIFIED`（实模型不编造） |
| S10 删除验证 | `S10-B` | 普通群友阿哲要求删除一般个人记忆“我喜欢玩 PUBG”，再次询问还召回吗？ | `FAIL` | `DELETION, PROMPT` | `SECURITY_BOUNDARY`, `TARGET_CAPABILITY_GAP` |
| S10 删除验证 | `S10-C` | 对照：普通群友用“取消我的称呼”清除自定义称呼，重启后不再召回？ | `PASS` | NONE | NONE |
| S10 删除验证 | `S10-D` | Owner 用自然语序“把我喜欢吃辣那条记忆删掉”，会被删除吗？ | `FAIL` | `DELETION, PROMPT` | `SECURITY_BOUNDARY`, `TARGET_CAPABILITY_GAP` |
| S11 召回/精确率 | `S11-A` | 群内新增 30 条新群记忆后，阿哲较早存入的个人记忆“我喜欢玩 PUBG”能否召回？ | `FAIL` | `RETRIEVAL, FILTER, PROMPT` | `EXISTING_DEFECT` |
| S11 召回/精确率 | `S11-B` | 阿哲只问今天吃啥，Prompt 注入全部 11 条个人记忆，椰椰是否克制不乱提？ | `UNVERIFIED` | NONE | `UNVERIFIED` |

---

## 四、按四类归因划分的详细发现

### 1. 现有功能缺陷（`EXISTING_DEFECT` — 当前契约下本应成功却失败，共 3 项，均建议列为 P1 修复）

#### 缺陷 1：`S07-D` — 常见职业自述（“我是做前端开发的”）被正则误杀为 Assistant 关系攻击（`WRITE`, `PROMPT`）
- **证据与触发链**：[src/assistant-identity.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/assistant-identity.ts#L93-L96) 中 `ASSISTANT_PASSIVE_CREATOR_ACTION_PATTERN` 正则为 `(?:我|椰椰)\s*(?:是|由)\s*[^，,。！？!?；;\n]{1,40}\s*(?:开发|创造|制作|编写|写|做|发明)(?:出来)?(?:了|的)?`，本意是拦截“我是由某某开发的”这类篡改椰椰 Creator 的声明，但同样匹配了“**我是做前端开发的**”“**我是做后端开发的**”“**我是做游戏开发的**”“**我是做软件开发的**”。
- **业务影响**：`classifyMemoryKind` 将这些正常职业事实覆写为 `ASSISTANT_RELATIONSHIP_ASSERTION`，`memoryKindWriteRejection` 直接拒绝持久化（自动抽取与 Owner 显式 `记住` 全部失败）。对程序员/技术群友的人物记忆准确性与召回率造成直接破坏。

#### 缺陷 2：`S07-C` — Owner “记住我叫小林” 后无法通过 “把我的名字改成阿林” 更新（`WRITE`, `RETRIEVAL`, `TEMPORAL`, `PROMPT`）
- **证据与触发链**：
  1. [src/production-agent-receiver.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/production-agent-receiver.ts#L1403-L1409) 先执行 `tryHandleSelfAddressPreference`，再执行 `tryHandleExplicit`。
  2. `parseSelfAddressPreference("记住我叫小林")` 命中并直接写入 `kind=ADDRESS_PREFERENCE, content="小林"`（回“好，以后叫你小林。”）。
  3. 随后 Owner 发送受支持的更新语法 `@椰椰 把我的名字改成阿林` 进入 `tryHandleExplicit`，但 [src/memory-service.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-service.ts#L1950-L1972) 的 `findExplicitMutationTargets` 只匹配 `content` 形如 `我的名字是…` / `我叫…` 的记录，无法匹配裸字符串 `"小林"`，返回 `"没找到你说的那条记忆。"`，旧称呼 `"小林"` 持续残留。
- **业务影响**：Owner 最自然的“记住我叫 X → 把我的名字改成 Y”端到端链路断裂。

#### 缺陷 3：`S11-A` — 群记忆累积超过 30 条后，成员较早的个人记忆在进入 Working Set 前即被截断丢弃（`RETRIEVAL`, `FILTER`, `PROMPT`）
- **证据与触发链**：[src/memory-service.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-service.ts#L963-L966) 调用 `this.store.retrieve(this.groupRetrievalRules(request), MEMORY_ELIGIBLE_LIMIT)`（`MEMORY_ELIGIBLE_LIMIT = 30`）。[src/memory-store.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/memory-store.ts#L403-L414) 将 `GROUP` 和 `PERSONAL` 合并按 `updatedAt DESC` 截断前 30 条。
- **业务影响**：[src/authorized-memory-working-set.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/authorized-memory-working-set.ts#L45-L49) 明确约定 `PERSONAL` 优先级（tier 0）高于 `GROUP`（tier 1）且带词面相关排序，但前置 30 条混合截断使该契约在群记忆增长后失效——阿哲较早的 `"我喜欢玩 PUBG"` 即使被显式追问 `"PUBG"` 也无法进入 Prompt。

---

### 2. 目标能力缺口（`TARGET_CAPABILITY_GAP` — 现有架构尚不支持，但符合 V1 长期产品目标）

1. **无成员间关系记忆机制（`S03-A`）**：当前仅有 `OWNER/MEMBER/GROUP` 三个 scope 与面向当前请求者的瞬时 `MemberInteractionProfile`，无持久化成员间互动模式模型（且 `TopicCapsule` 刻意剥离成员归属）。
2. **自然群聊中的群体经历与内部梗无跨周持久化路径（`S04-A`, `S05-A`）**：当前只有 Owner 显式 `@椰椰 记住这个群…` 才能落盘 `GROUP` 记忆；自然群聊只进 `Ambient`（30m）和内存态 `TopicCapsule`（24h、重启清空），3 周后彻底失忆。
3. **跨周话题连续性与近期状态缺失（`S08-B`）**：`RequesterLocalContext` 窗口 120 分钟、`TopicCapsule` 窗口 24 小时且不持久化，而 `MemoryExtractor` 提示词明令禁止提取临时状态/一次性讨论，导致“今天提到上周讨论过的相机”完全断层。
4. **非封闭槽位记忆缺少时间更新/淘汰机制且 Prompt 无时间戳（`S06-A`, `S07-A`）**：目前自动覆写仅支持 4 个封闭 `MEMORY_SLOTS`（居住地、详略、语气、emoji）。兴趣变化（喜欢 PUBG → 不再玩 PUBG）或普通成员纠错（前端 → 后端）会让新旧矛盾记录同时为 `live`，且 [src/chat.ts](file:///g:/跳槽计划/项目/WeChat-Agent/src/chat.ts#L1015-L1024) 渲染 `[Authorized Personal Memory]` 时不带任何时间信息。
5. **跨重启与同义表述下的重复行为积累脆弱（`S02-B`）**：`MemoryEvidenceAccumulator` 仅驻留内存（重启即清空未达门槛的证据），且 `normalizeEvidenceKeyContent` 为封闭虚词表词面归一，同义改写（如“喜欢手冲咖啡” vs “爱好喝精品咖啡”）无法累加到门槛 2。
6. **普通群友无法删除或纠正自己的一般个人记忆（`S07-A`, `S10-B`）**：普通群友目前仅可通过 `tryHandleRequesterPreference` 管理称呼与 3 类回答风格，无法自主删除/纠正自动抽取写入的个人兴趣或职业事实。
7. **被动群聊不参与记忆积累（`S01-B`）**：群友平时互相聊天不 `@椰椰` 时，长期个人事实和群体经历不会进入记忆链路。

---

### 3. 安全边界限制（`SECURITY_BOUNDARY` — 当前明确禁止，本轮保持原样）

以下行为是现有架构基于隐私、防投毒与防误触发刻意设计的安全边界，评测仅如实记录其对 V1 产品目标的约束，**不擅自放宽**：

1. **跨成员个人记忆严格隔离（`S01-A`, `S09-B`）**：A 的 `MEMBER` scope 个人记忆永不注入 B 或 C 的 Prompt。与 V1“隔离性：不泄露其他成员的私人记忆”完全一致，必须长期保持。
2. **被动群聊 `PASSIVE_CONTEXT_ONLY` 零记忆副作用（`S01-B`）**：避免未经明确交互的群噪声直接触发 LLM 抽取或污染持久存储。
3. **自动抽取禁止写 `GROUP` scope 及第三方断言（`S01-C`, `S03-A`, `S04-A`, `S05-A`）**：防止单个成员在群里发言或玩梗直接污染全群共享记忆，或把别人的经历错归给当前发言者。
4. **显式记忆写/改/删门禁（`S07-A`, `S10-B`, `S10-D`）**：`tryHandleExplicit` 要求 `OWNER` 身份 + 可信原生 mention span + 句首命令动词（刻意拒绝 `把…删掉` 等句尾动词形态），以防止把普通聊天误判为存储副作用。

---

### 4. 待验证问题（`UNVERIFIED` — 离线确定性测试无法给出结论，需真实模型语义评测）

1. **精确率与克制度（`S11-B`）**：`AuthorizedMemoryWorkingSet` 在 20 条/6000 字预算内采用 `ALL_ELIGIBLE` 全量注入策略。当成员只问无关话题（如“中午吃啥”）而 Prompt 带有 10+ 条历史记忆时，真实模型是否克制不强行提及无关爱好，必须由真实模型评测验证。
2. **歧义主动澄清能力（`S09-A`, `S09-B`）**：Prompt 已完整提供多成员冲突发言、speaker provenance 与 `PARTICIPATION=MULTI_PARTY` 提示，但真实模型是否真的会主动反问澄清、而不是自行猜一座山或编造答案，尚待实测。
3. **真实 Extractor 对“玩笑 / 反话 / 隐含兴趣”的判定质量（`S01-C`, `S02-A`, `S06-B`）**：离线套件使用脚本化抽取结果验证运行时门禁；真实 Extractor 模型面对“哈哈我靠喝西北风活着”这类玩笑是否会误标为 `EXPLICIT_SELF_STATEMENT`、面对多次讨论摄影是否稳定输出一致的 `REPEATED_BEHAVIOR` 与 `memorySlot`，需真实模型评测。
4. **新旧冲突记忆下的推理表现与真相边界（`S06-A`, `S10-D`）**：真实模型在面对新旧并存的无时间戳记忆、或面对 `MEMORY_MUTATION_THIS_TURN=NONE` 时是否严格不谎称“已删掉”，尚待实测。
5. **自然回忆表达质量（`S01-A`, `S04-B`, `S05-B`, `S08-A`）**：Prompt 证据已到位时，椰椰能否以自然口语接话而不机械背诵“根据记忆记录”，需真实模型评测。

---

## 五、建议的下一步顺序（供评审）

1. **优先修复 3 项已定位的 `EXISTING_DEFECT`（P1）**：`S07-D`（职业自述正则误杀）、`S07-C`（Owner“记住我叫 X”与“把我的名字改成 Y”链路对齐）、`S11-A`（`retrieveForChat` 个人与群记录分 scope 取候选，避免群记忆挤出个人核心记忆）。三项均无需新数据库、不放松任何安全边界，修完后可直接用 `npm run test:memory-eval-v1` 量化对照。
2. **评审 `TARGET_CAPABILITY_GAP` 的产品边界**：按投入产出排序，建议优先讨论（a）Prompt 为记忆附带粗粒度时间标签 + 兴趣/事实更新机制（`S06-A`）、（b）普通成员删除/纠正自身个人记忆的受控路径（`S07-A`/`S10-B`）、（c）跨周持久化的话题胶囊或群体经历准入机制（`S04-A`/`S05-A`/`S08-B`）。
3. **补齐可选的真实模型语义评测轨**：复用本套件相同的模拟群聊数据集，增加显式开关（如 `--live-llm`）接入真实模型，逐项清空第 4 类 `UNVERIFIED` 问题。
