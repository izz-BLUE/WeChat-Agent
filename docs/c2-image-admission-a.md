# C2-IMAGE-ADMISSION-A

> 本文保留最初 C2 阶段合同及验收历史。当前群级关联和 300000 ms TTL 的增量实现见 [群级短时图片关联](group-short-image-association.md)；下文原有 60 秒、仅同 requester 限制不再代表该增量实现的行为。

本阶段实现一张近期已解析 GROUP 图片，在同群、同 requester 后续真实 @ Type1 文本请求中参与图片理解。Type3 自身继续拒绝，零 Agent transport、零 outbound。默认禁用。本文档是该阶段的实现与验收记录；Agent 侧实现已通过 PR#21 合入 main，下文的 stage 分支、worktree 路径与 runbook 仅作历史证据保留。

## 基线与合同

- Agent base：`1fcb8d6f6214e65db4a26516c4eaa98948f48d96`，分支 `feat/c2-image-admission-agent`。
- Hook base：`c58733d7a0f03375116abcad304e1a2e19c49778`，分支 `feat/c2-image-admission-hook`，stacked PR base `feat/c2-v2-key-source-production`。
- `INBOUND_MESSAGE` 文本 shape 和最终回答的字符串 content 不变。
- 媒体 envelope：`INBOUND_MESSAGE_WITH_MEDIA`；旧 Agent 拒绝未知 kind，禁止忽略图片后作文本回答。
- 图片 store：纯内存，TTL 60 秒，最多 64 项，每个 `(conversationId, canonical requesterId)` 一张。最新接收的已解析图片替换旧图，防止异步 resolver 完成顺序颠倒归属。替换、过期、容量淘汰、dispose 清零；消费立即移除，transport scope 结束清零。
- 原始图片最多 2 MiB；NDJSON frame 最多 4 MiB UTF-8 字节。Agent 对 canonical padded base64、解码大小、MIME allowlist 和 JPEG/PNG/WEBP magic 再验证。超限连接被关闭，缓冲状态清理。
- `MAX_MEDIA_PER_ACTIVE_REQUEST=1`，`MAX_IMAGES_PER_REQUESTER=1`。不是数组，不支持多图。
- `media.senderRelation=CURRENT_REQUESTER` 为唯一允许值。Hook 用 `ReceivedMessage.Signature` 的同一 canonical helper 验证图片与文本的同群、同 requester、TTL 后固定生产该关系；Agent 不从图片、OCR、昵称或文本重新判断。任意其他值或额外媒体字段都拒绝。
- 最终回答 system metadata 包含 `[Current Request Media: TRUSTED_RUNTIME_FACT]`、`media.senderRelation=CURRENT_REQUESTER`、有 1 张图片、图片由当前请求者本人发送。这里没有图片 bytes 或 raw identity；user content 是一个 text part 和一个 image part。具体称呼仍服从现有 requester addressing 规则。
- `FINAL_ANSWER`、`ANSWER_GUARD_REGENERATION`、`PROVIDER_CONTROL_REPAIR` 保留同一图片；同一请求的 adaptive-search final answer / grounding repair 也保留图片。所有 structured、Memory、Search planner、Owner dispatch planner、搜索 provider 调用仍 text-only。
- ProductionChatAgent 在调用任何上下文或后台任务前移除 request.media，单独显式传递 `currentRequestMedia` 给回答链路。没有图片持久化、临时图片文件或视觉 Memory；只有现有文本问题/回复可能进入现有文本历史。
- 图片字节清零不等同于擦除 JS/.NET 的不可变 base64/JSON string；这些 string 只存在当前 transport/provider 调用作用域，没有 store、日志或历史持久化。

```json
{
  "kind": "INBOUND_MESSAGE_WITH_MEDIA",
  "message": { "...": "existing RawHookMessage fields" },
  "media": {
    "kind": "IMAGE",
    "mime": "image/jpeg",
    "bytesBase64": "<bounded canonical padded base64>",
    "senderRelation": "CURRENT_REQUESTER"
  }
}
```

## 离线验证

Agent：`npm run test:image-admission`、`npm test`、`npm run build`。专项测试覆盖新 envelope、旧文本、GROUP/Type1/mention/身份 gates、MIME/magic/base64/size、senderRelation exact enum、单图 provider shape、文本/视觉模型分离、禁用/缺模型零 provider、修复保图、后台调用零媒体、bytes 清零和日志隐私。Named Pipe 测试只启动带 synthetic 随机 pipe name 的隔离测试 server；不启动 production Agent。

Hook：TestHost `--image-admission-test`、`--active-release-selftest`；UiaProbe `selftest`；Release build、NativeAOT publish、Bridge/VehShim build、win-x64 UI publish。当前存在原项目的 WindowsBase 版本冲突警告、TestHost 未使用函数警告和 Native nullable 警告，未扩大修改。

## 唯一人工 multimodal smoke runbook（Agent 不执行）

1. 操作者人工选择本阶段两个分支构建的 artifact。Hook UI 使用 `E:\wxhook-worktrees\c2-image-admission\WeixinHookCs\src\WeixinHook.UI\bin\Release\net8.0-windows\win-x64\publish` 的完整目录及 sidecars；Agent 使用 `C:\Users\饭团\.codex\worktrees\7436\WeChat-Agent\dist\production-agent-receiver.js`。不要覆盖仍在运行的生产目录；不要混用旧 Agent 与新 Hook。若 UI acceptance mode 需要 frozen manifest，必须沿用现有人工批准的打包/manifest 流程，不能绕过其校验；本阶段没有生成 frozen candidate。
2. 操作者在各自进程启动前的环境设置 `WECHAT_IMAGE_ADMISSION_ENABLED=1`。Agent 另外设置经操作者确认可用的 `OPENAI_IMAGE_MODEL`；保留现有 `OPENAI_API_BASE`、`OPENAI_API_KEY`、`OPENAI_MODEL` 和两端相同 pipe 配置。Hook 沿用已验证的 `WECHAT_MEDIA_CACHE_ROOT`、account、V2 key source 配置。所有启动、停止、重启、Inject/Attach 及微信操作均由操作者人工完成；本文件不授权 Coding Agent 执行。
3. 在群 G，成员 A 发一张内容清楚、≤2 MiB 的 JPG/PNG/WEBP。先确认 `[UNSUPPORTED_CONVERSATION] type=3 ... DROP_BEFORE_AGENT`、`[MEDIA_RESOLVE] result=RESOLVED`、`[IMAGE_CONTEXT] action=STAGED`、Type3 bridge `UNSUPPORTED_CONVERSATION / transportSent=false / outbound=false`。此时不能出现该 Type3 的 Agent 调用或群回复。
4. 在 A 发图后的 60 秒内，成员 B 在群 G 从微信 @ 选择器真正 @ 椰椰询问这张图；再由 A 在另一个测试群真正 @ 询问。两者都不能出现该图片的 CONSUMED 或 AGENT_MEDIA；允许既有普通文本回答，但不能声称已看到了 G 中 A 的图片。
5. 仍在有效期内，由 A 在群 G 从 @ 选择器发送“@椰椰 这张图是什么？”。确认 mention admission PASS，然后 `[IMAGE_CONTEXT] action=CONSUMED binding=SAME_GROUP_SAME_REQUESTER result=PASS`，`[AGENT_MEDIA] validation=PASS`；该日志只会由新媒体 envelope 路径产生，从而证明 `INBOUND_MESSAGE_WITH_MEDIA` 已接收。provider 日志显示 `phase=FINAL_ANSWER model=<OPENAI_IMAGE_MODEL>`，随后出现正常文本 outbound / SENT ACK。人工核对回答确实对应图片，可用“你这张图里……”表述，不能把关系推成未经可信 presentation 提供的昵称。
6. A 在群 G 再发一张图，确认 STAGED，等待至少 61 秒后再真正 @ 同一问题；不能 CONSUMED、不能 AGENT_MEDIA，仍走普通文本模型。之后连续发送两张容易区分的图，等第二张 STAGED 后在 60 秒内 @；回答只能基于后一张，每次只消费一张。每次 Type3 自身都必须继续零 transport、零 outbound。
7. 只回传 closed enums、计数、时间和已有 token 的证据；不要回传图片 bytes、base64/data URL、路径、cache 文件名、Signature/requesterId/wxid 或凭据。没有人工 smoke 证据前，阶段状态最多为 `READY_FOR_MANUAL_MULTIMODAL_SMOKE`，`LIVE_MULTIMODAL_VERIFIED=NO`。

```text
MANUAL_RUNTIME_ACTION_REQUIRED=YES
REASON=需要操作者在进程启动前配置 gate/vision model，人工装载新 artifact 并完成真实微信交互。
USER_STEPS=按上面的唯一 runbook 人工完成。
RESUME_CONDITION=提供完整正向序列及跨 requester/过期/Type3 零回复的 closed diagnostics。
```
