# 群级短时图片关联

> 群图片能力已适配统一显式寻址，原生与手写 `@椰椰` 的会话合同见 [显式寻址合同](explicit-address-contract.md)。下方自动化数量保留最初群图片阶段记录，后续整合会增加交叉测试。

## 行为与边界

`CACHE_TTL_MS=300000`。有效期为原始 managed 图片接收时间之后的 `[0, 300000)` 毫秒；解析完成、查询、失败关联和重复接收不刷新该时间。300000 ms 时即过期，缓存主动定时清理并清零字节。

生产链路保持为 Resolver → 内存图片缓存 → 确定性关联 → `INBOUND_MESSAGE_WITH_MEDIA` → ChatService → 现有文本出站。图片原消息仍不触发 Agent 回复，图片 bytes 不进入群历史、Memory、搜索规划或日志。

Runtime 保留 `(groupId, senderId)` 的最新图片槽位，最多 64 张，每张不超过 2 MiB，字节缓存总上限为 128 MiB。群级候选索引只保存最多 128 条原始接收元数据，不重复保存图片。源群、原发送者、原 MsgId、原接收时间和接收序号保留在 Runtime 内存中；线上的媒体 payload 只提供来源关系，不传原始身份。

关联规则：

1. 仍需通过原有群、统一显式寻址（原生或手写 `@椰椰`）、Signature 身份和开关校验。只识别有限的图片理解表达，例如“这是什么”“这个是什么”“这张呢”“这张图片是什么”“看看这张图”；普通聊天、图片能力配置和生图请求不消耗缓存。不调用 LLM 选择图片。
2. 同群只有一个明确且可用的候选时，允许本人或其他成员关联。多个候选时不默认选择最新图。
3. “我发的图片是什么”按可信当前 requester 选择其唯一候选；“我最新发的图片是什么”可以按该 requester 的可信接收序号选择最新事件。昵称和正文中的归属声明不能决定作者身份。
4. 微信图片引用仍受现有严格引用 parser 限制，本次不扩展它。可进入 Agent 的引用或无法验证的序号指代，不回退到最近图片。原生图片引用未被现有 gate 接纳时，仍保持拒绝。
5. 失败解析、作者身份未验证、被覆盖、已消费和已淘汰的图片元数据在原始窗口内仍参与歧义判断，防止另一张旧图因候选丢失而被错误选中。元数据容量溢出时，保守暂停图片关联，直至被丢弃记录的原始窗口结束；不猜测缺失记录。
6. 沿用原有**单次消费**：成功关联后缓存移除，transport 作用域结束清零。再次看同一图片需要重发。本次不改成可重复读取的多模态历史系统。

## 双端合同

媒体 envelope 的字段和单图结构保持不变，`media.senderRelation` 扩展为：

- `CURRENT_REQUESTER`：原图片发送者等于当前经过验证的 requester。
- `OTHER_MEMBER`：原图片来自同一个群的另一位成员。

关系由 Runtime 的原始图片来源与当前入站身份比较产生，Bridge 再校验源群、来源完整性及原始 TTL。Agent 精确校验两个枚举值；ChatService 的可信事实区明确区别本人和其他成员，后者不得称为“你发的图片”。当前请求者身份、Owner 权限和 Memory 范围均不改变。

没有图片时，普通文本 envelope 可以携带可选字段 `message.imageAssociationStatus`：`AMBIGUOUS`、`UNAVAILABLE` 或 `UNSUPPORTED_REFERENCE`。Agent 校验它只用于主动 GROUP 请求，并通过现有确定性回复/出站 ACK 链路澄清，不调用 Provider 猜测。普通文本消息不携带该字段，旧文本 shape 保持不变；媒体 envelope 不得同时携带失败状态。

部署时必须协调更新两端。旧 Agent 会拒绝 `OTHER_MEMBER` 媒体；旧端不保证认识新的无媒体澄清状态，不应把混用版本视为已启用该功能。

## 修改位置

Agent 位于本 worktree：

- `src/agent-image-input.ts`：媒体来源允许值及解码。
- `src/chat.ts`：视觉调用的来源事实。
- `src/message-contract.ts`、`src/agent-adapter.ts`：关联状态校验和传递。
- `src/production-agent-receiver.ts`：确定性澄清，沿用出站与 ACK。
- `src/image-admission.test.ts`：新关系、修复保图、无 Provider 澄清及原有合同回归。

配套 Runtime 修改位于独立 worktree `E:\wxhook-worktrees\group-short-image-aaca`，基于发布基线 `ccc95e13f56e7b1b265937c31f2b1995a3c0b796`，未混入 main 工作目录原有的显式寻址修改：

- `RecentResolvedImageStore.cs`：TTL、字节所有权、原始事件元数据、有限候选选择和单次消费。
- `LocalImageMediaResolver.cs`：解析结果上的 Runtime 来源事实。
- `ProductionAgentIngress.cs`：原始接收登记、关联和状态转发。
- `RuntimeAdapterV2.cs`、`ProductionAgentBridge.cs`：可信状态和媒体来源合同。
- TestHost 的 `GroupImageAssociationTests.cs`、`RecentResolvedImageTests.cs`、`AdjacentImageCorrelationTests.cs`、`ImageReceiveFingerprintTests.cs`、`InboundIdentityFingerprintTests.cs`、`Program.cs`：新功能与现有接收/解析/诊断回归。

## 自动化验收

Agent：`npm.cmd test`、`npm.cmd run test:image-admission`。

Runtime：Release 构建后运行 TestHost 的 `--image-admission-test` 和 `--active-release-selftest`。测试使用 synthetic 图片、模拟 Provider、随机隔离 pipe 和可控时钟，不连接生产微信或付费视觉模型。

时间覆盖本人和跨成员的 59、60、61、120、299、300、300.001 秒，以及延迟解析和重复接收。其他覆盖包括多图澄清、明确本人指代、跨群隔离、未解析候选、单次消费、容量淘汰、元数据溢出、来源校验、普通聊天和日志隐私。修改旧“多图默认取最新”断言时，同时保留歧义拒绝断言和“明确请求本人最新图”的正向验证，不放宽图片解析或身份检查。

独立发布目录用于离线验证，不代表部署：`E:\wxhook-artifacts\group-short-image-aaca-offline`。Native/Bridge/VehShim 复用既有发布文件，不改底层实现。测试和产物 hash 记录在当前调查输出目录的 `group-image-implementation` 子目录。

本次自动化结果（2026-11-15）：

| 检查 | 结果 |
|---|---|
| Agent 构建及 `npm.cmd test` | PASS |
| Agent 图片合同专项 | 54 项，0 失败；含 OTHER_MEMBER、修复保图、澄清回复及重复 ACK |
| Runtime Release 构建、UI/TestHost publish | PASS；仍有已有 WindowsBase 引用及测试未使用函数警告 |
| 发布 DLL 图片专项 | 57 项，0 失败（原有 28 项、新增 29 项）；测试所用 UI/Shared DLL hash 与 UI 发布目录一致 |
| 相邻图片解析专项 | 47 项，0 失败 |
| 图片接收指纹、身份指纹专项 | 分别 20、25 项，0 失败 |
| Runtime 可选离线合同回归 | 93 项，0 失败 |
| Runtime 全量 active-release | 1113 项，9 失败；8 个 V2ProductionKeyProvider 用例、1 个 AcceptanceCandidate 托管程序集原生装载拒绝用例 |
| 未修改 Runtime 基线对照 | 1084 项，13 失败；当前 9 个失败名称全部在基线中失败，新增失败名称为 0 |
| Git diff whitespace check | 双端 PASS |

全量 Runtime **不是全绿**，不能把专项通过表述为全部图片相关历史测试均通过。现有基线失败未通过删除测试、放宽检查或修改无关生产代码来消除。基线与当前 worktree 的原生产物测试旁文件准备情况不同，故不把失败总数从 13 降至 9 宣称为本次修复收益。

## 后续人工验收清单

本次实施完成后停止，不自行装载或部署产物。后续如人工决定验收：

1. 由操作者协调使用同版本 Agent 和 Hook 产物，保留既有开关、Provider、缓存目录及 pipe 配置。任何启停、重启、装载和 Inject 由用户人工执行。
2. 在测试群由 A 发一张可解析图片；两分钟后 A @ 问图，检查本人来源及正常视觉回答。
3. 使用新图片，由 B 在五分钟内 @ 问“这是什么”，检查 `SAME_GROUP_OTHER_MEMBER`，并核对回答不把 A 的图片认成 B 发的。
4. 分别验证超过五分钟不关联、A/B 各发一图后 C 的泛指请求澄清、明确本人指代、跨群不可见，以及普通文本不消费图片。
5. 核对正常出站 ACK。只收集闭合状态、计数和已有诊断 token，不收集图片 bytes、base64、原始身份或凭据。

尚未完成真实微信验收；离线成功不等于真实视觉理解已经验证。
