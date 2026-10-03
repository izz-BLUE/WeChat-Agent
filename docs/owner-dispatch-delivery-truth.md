# Owner Chat 显式群发送的送达状态

成功 enqueue 只代表队列接纳。生产 `OwnerChatHandler` 在接纳后以 taskId 注册 completion，最多等待 8000ms；普通聊天、目标解析/Planner/队列拒绝不进入 delivery tracking。

`OwnerDispatchDeliveryTracker` 是每个 ProductionChatAgent 独立的进程内 Map，最多 64 项，不缓存 ACK、不持久化、不轮询、不自动重试。enqueue 与 waiter 注册在同一个 JavaScript turn 内完成。超时、取消、连接断开均删除 waiter；重启不会恢复等待状态。

`pollProactiveOutbound()` 保持原有 claim/stage/finalize 路径及 `requestMessageId=proactive:<taskId>`。`observeOutboundDelivery()` 先经过已有 PendingOutboundReplyStore 的 identity/hash/TTL/duplicate 校验，再检查 staged origin 为 `OWNER_COMMANDED_DISPATCH`，只通知对应任务。GROUP reply、Ambient、自主 Proactive 和重复 ACK 不会完成其他 Owner 请求。SENT 的原有 Ambient/continuity 提交仍恰好一次，FAILED 仍不提交。

最终文案区分 SENT、SEND_RATE_LIMITED、SEND_DISABLED、SEND_CIRCUIT_OPEN、generic SEND_FAILED 和 UNKNOWN。未来未知 errorCode 归为 generic SEND_FAILED；可选 `retryAfterSeconds` 严格校验为 1–3600 的整数，缺失时提示“请稍后再试”。网页只收到原有 Owner Chat response 的安全 text，没有任务 ID、原始身份、hash 或异常文本。

等待时 Owner Chat 专用连接不占生产 GROUP/poll/ACK 连接。等待不调用 provider、Memory 或搜索。8 秒内没有可用 ACK，或 waiter 容量耗尽时，显示“已加入发送队列，但暂未确认最终发送结果”。这不取消队列任务；迟到 ACK 仍按原有语义结算 outbound，但不会重建已返回的 UI waiter。

部署建议：Agent 先于 Hook。旧 Hook ACK 兼容新 Agent，只缺限流秒数；新 Hook 添加可选秒数，并将独立 Owner 预算调整为 6/room、20/global、60s window、2s cooldown。不要自动重试。真实运行时生命周期和现场发送由用户人工操作。

验证入口：`npm run test:owner-dispatch-delivery`、现有 Owner Chat/dispatch/participation、outbound ACK、owner-dispatch 队列测试和 `npm test`。

群目录及目标匹配保持原行为；`TRANSIENT_TARGET_MISS=UNPROVEN_DEFERRED`。
