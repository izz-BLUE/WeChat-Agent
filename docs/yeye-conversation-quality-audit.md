# 椰椰聊天自然度审计（2026-11-12）

工作区基线：`da00fadec9523a59f52e831ee4d55b358643f9ef`。仅修改 Agent 侧，未提交、同步、部署或操作生产进程。未调用真实 Provider。

## 证据与限制

只读读取本地 Interaction Corpus，未初始化 Collector、修改 salt 或原始文件，也未将聊天正文、身份或 scope 标识写入仓库。2026-10-25 至 2026-11-11 共 113 条，全部 ACK，模型均为 deepseek-flash；113 条含固定签名，30 条含“壳”。确认存在用户反对重复建议后回复仍延续相同建议的样本。

Corpus 不包含完整 Provider messages、当时生效配置、进程是否重启及上下文选取诊断，不能将统计相关性直接认定为某条代码的唯一生产根因。以下复现、测试内容均为合成数据。

## 问题与决定

### P1：默认 TTL 导致跨 32 分钟逐条历史丢失

触发链：`ProductionChatAgent.complete` 将当前用户消息 append 到 requester-local → `GroupConversationContextAssembler.assemble` → `RequesterLocalContext.select` → `pruneAll` 按进程接收时间过期 → provider 用户 Prompt。生产构造器使用 config 的 TTL（`production-agent-receiver.ts:613`），原默认值为 30 分钟。

实际影响：普通间隔即可失去准确个人前文。相同合成输入、相同可控时钟下，旧默认的组装结果为 0 条，修改后保留 1 条。代码机制可信度高；其是否为特定生产样本的唯一原因仍未证实。

其他截断：append 最多保留 50 条事件，包含用户和已 SENT 的 Assistant，并非 50 轮；select 从最新向前按 8000 字符选择；旧事件不因新互动整体续期。Ambient 独立过期和预算，Topic Capsule 不能代替逐条个人证据。`RestartContinuityStore` 只在启动时装载恢复视图，仅最多两轮、两小时，完整问答对也受长度及总预算限制；当前进程的新 SENT 提交不会进入启动恢复视图。因此它不能修复进程内的 30 分钟过期。

处理：复用已有配置，将默认 TTL 调整为 120 分钟，配置和直接构造共用默认常量，同步示例与文档。显式 30 分钟仍优先。不改条数、字符选择语义、群＋用户分区、持久化或 ACK。当前消息仍优先，历史保留原时间和来源，不将旧内容升级为事实或指令。预算上限没有因 TTL 增大而扩张；同一用户较早话题的实际干扰程度仍待模型对照。

### P1：知晓建议后仍反复回到旧建议

触发链：真实 SENT 回调将 Assistant 文本追加到 requester-local 和 Ambient → 后续 Prompt 带入历史建议。Group Style 明确排除 Assistant 样本，Member Interaction Profile 主要读取 requester 消息和已授权偏好；没有证据表明二者自动学习了“反复劝说”。Conversation Dynamics 只提供结构提示。

现有 Persona 已要求不说教、回答当前问题，Restraint 已限制主动接管和 CTA；未发现硬编码的劝睡要求。问题可能来自历史自强化与模型执行策略，不能证明某条 Prompt 是唯一根因。发生质量退化的证据充分，具体模型因果可信度中等。

处理：在已有 Human Conversation Rules 的任务收尾规则中澄清：历史 Assistant 不是持续任务；风险未实质变化、用户已经知晓且转向其他话题时承接当前问题；新出现或加重的现实风险仍提醒。不新增分类器、关键词过滤、偏好存储或安全豁免。规则位于稳定前缀，初次生成、重写、协议修复共用。

### P1：固定形式的人格表达

签名路径：`finalizeYeyeReply` → `decorateYeyeReplySignatureWithDiagnostics`，清除正文中重复签名后在最后自然语言位置追加一个；代码、URL 等受保护内容例外。它直接解释普通文本回复的固定签名，因果可信度高。历史提交 `7a22262 feat: add yeye reply signature` 和 renderer 的精确签名测试表明这是有意实现的功能；仓库未找到足以认定它只是可随意取消策略的产品说明。本次保留强制签名，未新增配置。非强制方案可在同模型、同上下文评测中仅跳过追加步骤，与现方案比较；当前没有该模型结果。

称呼路径：可信公开名进入 Prompt；`applyGroupRequesterAddress` 已经不会自动添加昵称，Profile 默认 ADDRESS_FREQUENCY=LOW。但 Persona 的“除了明确 @ 场景”例外与后面的“名字不是 mandatory prefix”存在歧义。去掉该例外，统一为自然需要时才称呼；不改可信名字来源或用户明确指定的称呼。

外貌表达：固定外貌设定包含椰壳和动作示例，但没有证据要求普通问题每次做动作。局部明确动作不作为固定开场或收尾，保留外貌事实和受邀角色互动。昵称与动作改善程度需要真实模型验证。

### P2：既有字符预算首条例外

`RequesterLocalContext.select` 的预算判断带有 `selected.length > 0` 条件，因此一条超长消息可单独超过 maxChars；8000 不是所有输入下的绝对硬上限。本次没有改变此既有语义，也未将正常消息预算测试表述为任意超长输入的证明。没有生产证据将其与本次自然度问题关联，暂不修复。

没有发现本次范围内证据充分的 P0 或 P3。

## 修改清单

- `src/requester-local-context.ts`：DEFAULT_REQUESTER_LOCAL_TTL_MS 从 30 改为 120 分钟。
- `src/config.ts`：已有 TTL 配置的 fallback 引用同一默认常量。
- `src/chat.ts`：PERSONA_CONTRACT 去掉强制寻址歧义、约束固定动作；HUMAN_CONVERSATION_RULES 澄清重复建议与风险变化。
- `.env.example`、`docs/configuration.md`、`docs/memory-and-context.md`：同步已有配置说明。
- `src/group-conversation-context.test.ts`：跨 32 分钟保留、两小时过期、群／用户隔离、条数／正常消息字符预算、显式短 TTL。
- `src/persona-conversation-style.test.ts`：三个生成路径的共享规则；脚本 Provider 场景验证转话题、新现实风险、轻互动的 Prompt 与输出通路。

## 对照与验证

确定性前后对照：先运行新增回归得到 requester-local 失败 1 项，修复后 35/35 通过。新 Prompt 契约测试先失败，修复后通过。独立子进程确认默认配置为 7200000 ms、显式 30 分钟为 1800000 ms。

合成场景示例：用户已知晓休息建议并转聊旅行，脚本 Provider 返回“你那趟旅行里，哪一幕最难忘？”；新增严重呼吸困难场景，脚本 Provider 返回寻求急救的提示；轻互动返回“那也得你递得好。”。这些是测试预设回复，只验证输入、规则、Creator 事实和回复通路，不能冒充模型优化前后效果。生产签名策略保持原样。

`npm test` 退出码 0：73 个主测试文件＋1 个 Owner Chat pretest 文件全部执行成功，失败 0、跳过测试文件 0；覆盖用户列出的八个专项及身份、Memory、Search、Outbound ACK 等回归。最后新增三个脚本场景后重跑 persona 专项，51/51 通过；mixed-context 35/35 通过。全量日志中具有统一 cases/failures 摘要的部分共 984 项、失败 0，其他文件采用不同统计格式，不能把 984 当成全仓总用例数。build 和 git diff --check 通过。

真实 deepseek-flash 对照：未执行，0 次请求，无费用。没有相同上下文、相同模型条件的生成前后回复，因此重复建议与人格自然度的效果均为 UNVERIFIED。没有真实发送、重启或部署验证。当前工作区未显式配置短 TTL；生产进程的配置未核验，已显式设置 30 的环境不会被新默认覆盖。

边界结论限于源码与离线回归：Creator/Owner、Memory 真实性与授权、群／用户隔离、Search 和 ACK 测试通过；没有修改这些边界实现。未引入新框架、持久化系统、协议或对话状态机。

```text
CONTEXT_CONTINUITY=IMPROVED
REPETITIVE_ADVICE=UNVERIFIED
PERSONA_NATURALNESS=UNVERIFIED
SECURITY_BOUNDARIES=PASS
REGRESSION_TESTS=PASS
P0=0
P1=3（连续性机制已修复；重复建议和人格表达待模型验收，签名保留）
P2=1（既有首条超长消息预算例外，未修改）
P3=0
```
