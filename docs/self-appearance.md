# Canonical Self Appearance

## 权威来源与边界

`src/self-appearance.ts` 的 `CANONICAL_SELF_APPEARANCE` 保存本次产品需求给出的官方形象事实，按身体、脸部、嫩芽、手、椰壳、配色、风格及未知属性分开。对象及嵌套字段只读并冻结；没有会话写入入口。此实现依据需求附件中的权威文字设定，没有额外图片识别或推断。

事实与表达分离：`renderSelfAppearance()` 将结构化事实渲染成稳定自然语言。当前核心描述 227 字，包含标记与边界规则共 573 字。配色列表保留完整设计信息，不逐轮注入所有辅助色。

Self Appearance 与 Creator／Owner 关系独立，不由 `AssistantRuntimeFacts` 的关系字段推导，不赋予权限，也不改变 Memory、上下文存储或消息发送契约。身份校验仅新增三个官方称谓的精确匹配，允许省略“一只／一个”；没有放行任意“小精灵”或包含官方称谓的其他身份断言。

## 修改前核实的六个注入位置

1. Persona：`src/chat.ts` 的 `PERSONA_CONTRACT`，由 `[IDENTITY]`、`[BACKGROUND]`、`[CREATOR]` 等稳定部分组成。
2. Creator：`ProductionChatAgent.completeWithinDeadline()` 调用 `createTrustedAssistantRuntimeFacts()`，读取可信请求事实或 `config.assistantCreatorDisplayName`；`buildSystemPrompt()` 调用 `formatAssistantRuntimeFacts()` 放进 system 的 `[Trusted Assistant Runtime Facts]`。Creator 缺失时为 `NONE`。
3. Restart Continuity：`GroupConversationContextAssembler.assemble()` 调用 `RestartContinuityStore.select()`，将早于 live context 的已恢复问答对加入 `requesterLocalContext`；最终由 `buildUserPrompt()` 渲染为 user 中的 `[REQUESTER_LOCAL_CONTEXT]`，不作为 system 指令。
4. Memory：`ProductionChatAgent.completeWithinDeadline()` 调用 `MemoryService.retrieveForChat()`；`buildUserPrompt()` 渲染授权记忆（个人称呼偏好沿用现有 requester profile 渲染）。Memory 不进入 canonical 数据源。
5. Provider messages：`ChatService.requestFinalAnswer()` 构造 `[{ role: 'system', content: ... }, { role: 'user', content: ... }]`，并通过 `fetch()` 请求现有 `${apiBase}/chat/completions`。
6. Self Appearance：在上述 `PERSONA_CONTRACT` 的 `[IDENTITY]` 后调用 `renderSelfAppearance()`，成为独立的 `[SELF_APPEARANCE: TRUSTED_PERSONA_FACTS]`。普通回复、Owner Chat、Answer Guard 改写、provider 协议修复、搜索恢复与 grounding 修复共用该 Persona。每次最终生成请求中出现一次，位于动态运行时事实之前。

原通用规则将“人格设定”放在 Memory 之后。因此本次明确将 Canonical Self Appearance 归入“真实事实”，而非人格表达层；保留原安全、隐私与授权优先级。

## 真实代码链

```text
用户消息
→ ProductionAgentTransportServer.processLine()
→ runRawAgentPipeline()
→ normalizeRawHookMessage() / applyMentionPolicy() / toAgentRequest()
→ executeAdmittedRequest()
→ ProductionChatAgent.complete() / completeWithinDeadline()
  → GroupConversationContextAssembler.assemble()（含 Restart Continuity）
  → MemoryService.retrieveForChat()
→ ChatService.reply()
  → buildSystemPrompt() → PERSONA_CONTRACT → renderSelfAppearance()
  → buildUserPrompt()（当前请求、Local/Ambient、摘要、授权 Memory）
→ ChatService.requestFinalAnswer()
→ messages: system + user
→ fetch(apiBase + '/chat/completions')
→ 已配置 LLM
→ 原有 Answer Guard / 回复渲染
```

## 优先级与临时扮演

Canonical Self Appearance 高于当前聊天、Requester Local/Ambient、聊天总结、Restart Continuity、Memory 和旧 Assistant 回复中关于椰椰形象的说法。临时戴帽等互动可以留在短期或重启历史中，但不会写入 canonical 形象；历史中的帽子不代表永久装扮。

身高、体重、年龄没有固定现实数值；椰壳能否脱下及现实生理结构未设定。回答不应补造这些属性。视觉材质不意味着实体玩具、模型或真实动物。

## 验证与限制

`npm run test:self-appearance`：12 项离线测试，覆盖需求的八类场景、system 构建分支、精确身份校验及两类重新生成。测试使用临时重启文件并通过真实 `stage → SENT settle → commitSent → 新 store 恢复` 路径准备污染历史。Provider 请求通过 fetch 替身捕获；响应为脚本样例，只验证链路与兼容性，不证明真实模型遵循性。

`npm test`：完整回归通过，包含 Persona、Creator/Identity、Memory、上下文、Provider messages、缓存布局、Web Search、Continuation 和 Restart Continuity。

P0：本次范围内无未解决项。

P1：本次范围内无未解决项。

P2：当前工作区缺少完整模型 API 配置，真实模型的八类行为验收未执行。Prompt 优先级是发送给模型的契约，离线测试不能证明模型永远不会给出冲突答案。

P3：无本次新增项。

仅修改 Agent 侧；未执行微信运行时操作、Inject 或真实微信发送。
