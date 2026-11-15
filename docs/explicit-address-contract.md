# 群聊显式寻址合同

## 目标与来源

显式寻址表示当前群成员呼叫椰椰，不是选择收件人、解析其他群成员昵称或授予 Owner 权限。当前支持微信选择器的原生 `@椰椰`，以及在当前消息正文中手写 ASCII `@椰椰`。名称可出现在句首、句中或句尾；只有裸名字、`@不存在`、`@椰椰奶` 等更长名称不会触发。昵称和 LLM 推断不能决定 requester 或目标身份。

Runtime 继续按既有群 ID 和 Signature 产生可信群/发送者/requester 身份，使用同一个原生命名边界规则检查当前用户正文。Type49 引用仅检查 parser 选出的本轮问题；被引用的历史文字和 XML 不能触发寻址。未知或不支持的消息类型仍按既有 gate 拒绝。

## 双端字段

| 字段 | 含义 |
|---|---|
| `isMentioned` / Agent `mentionState` | 原生微信 mention 事实，手写寻址不伪造它 |
| `botMentionSpans` | 原生 token 的结构证明，手写寻址不生成 spans |
| `explicitlyAddressed` | Runtime 已确认当前群消息呼叫机器人，统一的主动会话 admission |
| `activationSource` | `NATIVE_MENTION` / `TEXT_MENTION` / `NONE`；只作来源诊断，不授权身份或决定下游会话行为 |

原生 mention 推导 `explicitlyAddressed=true`，与矛盾的 false 新字段共存时仍不丢失原生请求。旧 Runtime 省略新字段时继续按旧原生布尔值兼容。只有 `activationSource` 标签、没有实际布尔事实，不能唤醒 Agent。Agent 不从消息正文重新扫描目标；即使标签声称 `NATIVE_MENTION`，没有原生事实时也不能据此制造原生证明。

普通未寻址群消息仍进入被动上下文；被动 envelope 携带 `explicitlyAddressed=true` 属于合同冲突，拒绝。私聊仍只允许既有 verified Owner DIRECT 合同，新字段不能改变私聊或群角色授权。

## 会话和副作用边界

两种有效寻址来源共用主动回答、上下文、continuation、restart continuity、图片理解、确定性澄清、pending outbound 和 SENT/FAILED ACK 路径。模型只被告知当前用户确实在呼叫自己；原生 wire 事实保持独立。

下列原有约束继续保留：

- 显式 Memory mutation、闭合偏好修改和 Owner 敏感群操作继续要求原生 mention 与有效 token/span/身份证明；手写 `@` 不提供这些证明。
- 自动 Memory 提取沿用主动聊天的 `chatTriggered`、角色、主体和 scope 规则。手写寻址是新的合法主动聊天来源，因此仍可进入原有自动提取；本次没有新增“所有自动记忆必须原生 mention”的政策，也不改变其授权主体。
- 记忆读取只能读取当前 requester/群的既有授权范围，不从昵称或引用声明改换主体。
- Owner enrollment 保留原有原生 mention 与本机操作者确认边界。
- 出站仍使用原有内容哈希、请求关联及 ACK；相同 ACK 不重复提交回复。

## 图片交叉合同

保持 `CACHE_TTL_MS=300000`、原始图片接收时间、同群候选、单次消费、跨群隔离和 `CURRENT_REQUESTER` / `OTHER_MEMBER` 来源关系。手写寻址只增加合法主动提问来源，不增加持久化、视觉索引或图片选择 LLM。

Runtime 图片意图解析先使用同一名称规则去掉当前呼叫标记，不把手写名称伪造为原生 spans。普通聊天不消耗图片；无图片、过期或多图不明确时返回既有可信选择状态，Agent 确定性澄清。媒体 Bridge 使用真实原生 mention 值，不再把媒体请求硬编码成 `isMentioned=true`。

## 恢复与验证

Agent 来源是固定 stash 对象 `d2d98ac340781bee5ec27d5c7778e2271b63bc75`，基线 `b347395b7528ee27feae81e7eb2f022e745a340f`；新增测试来自第三父树 `f6f18eaeefe9647db1bf92aa0d5ad45bb2153318`。未使用 stash pop，也未恢复含现场数据的历史取证文档。

Runtime 原始 7 文件改动保存为本地保护提交 `396199e2fd20d5ba4ca0f479f5c9e6d5f079f164`，在最新群图片 main 上进行三方迁移，再适配媒体交叉点。该保护提交不直接进入 main 历史；正式提交仅包含当前整合增量。

验证入口：

- Agent：`npm.cmd run build`、`npm.cmd test`、`npm.cmd run test:explicit-address`、`npm.cmd run test:group-mention-trigger`、`npm.cmd run test:image-admission`。
- Runtime：Release build；TestHost `--explicit-address-test`、`--image-admission-test`、`--group-reply-loop-test`、`--runtime-adapter-v2-test`、`--outbound-delivery-ack-test`、`--active-release-selftest`；UI/TestHost publish 与隔离 DLL 验证。

自动化只使用 synthetic 账号/群、模拟 Provider、临时数据和隔离 pipe，不启动生产微信/Hook/Agent，也不调用付费视觉模型。真实环境的启停、连接和发送仍服从仓库 Runtime Ownership 规则；未实际触发的场景不得记为 PASS。
