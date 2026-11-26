# Runtime Ownership — HARD RULE

Windows 微信运行时生命周期完全由用户人工控制。

Coding Agent 永远不得：

- 关闭 Weixin.exe
- 启动 Weixin.exe
- 重启 Weixin.exe
- 关闭 WeixinHook.UI.exe
- 启动 WeixinHook.UI.exe
- 重启 WeixinHook.UI.exe
- kill / terminate / suspend 任何微信相关进程
- 为了刷新环境变量而自行重启进程
- 为了刷新 DLL/artifact 而自行重启进程
- 自动执行 Inject
- 自动执行真实微信发送操作

明确禁止执行，包括但不限于：

- taskkill
- Stop-Process
- kill
- TerminateProcess
- Start-Process ...Weixin...
- Start-Process ...WeixinHook.UI...
- 直接执行 Weixin.exe
- 直接执行 WeixinHook.UI.exe

允许：

- Get-Process / tasklist 等只读检查
- 查询 PID、模块、版本、hash
- 读取日志
- build
- test
- 静态分析
- 准备运行时 artifact
- 给用户生成需要人工执行的命令

如果下一步需要：

- 重启微信
- 重启 Hook UI
- 设置必须在进程启动前继承的环境变量
- Inject
- 人工发送微信消息

Coding Agent 必须立即停止，并输出：

MANUAL_RUNTIME_ACTION_REQUIRED=YES  
REASON=<原因>  
USER_STEPS=<用户需要人工执行的最小步骤>  
RESUME_CONDITION=<什么证据出现后再继续>

然后等待用户提供结果。

不得自行执行 USER_STEPS。

此规则优先级高于任务正文中的 runtime 测试要求。

## 代码复用与修改范围

### 开发前检索

新增功能、修改已有功能或引入新状态前，先按需求范围确认相关模块是否已有实现。从现有架构文档定位模块，用 `rg` 等代码搜索工具查找相关函数、接口、类及其调用方，核对现有测试和配置。必要时查 Git 历史，确认功能是否曾经实现或废弃。架构文档用于导航，最终以源码和实际调用路径为准。简单局部修改只做针对性检索。

### 复用判断

- **REUSE** — 完整实现已存在时直接复用，禁止新增承担相同职责的模块、服务或状态。
- **EXTEND** — 现有能力部分满足时优先扩展当前权威实现。涉及职责变更时，先确认实际调用链和影响范围。
- **NEW** — 确实缺少能力时，先明确现有模块职责和接口边界，再新增最小完整实现。避免为将来可能的扩展提前引入抽象、适配器或状态管理组件。

实质性新增功能、跨模块修改或新增状态管理机制，在编码前给出简短判断。

```ini
EXISTING_IMPLEMENTATION=<现有实现位置及证据>
CALL_PATH=<相关实际调用链>
REUSE_DECISION=REUSE | EXTEND | NEW
CHANGE_SCOPE=<预计修改文件>
```

简单 Bug 修复、局部调整和文档修改可简化输出。检索范围由需求决定，无须为填表额外调查。

### 职责与范围

- 沿实际调用路径检查同一业务能力是否有多个独立实现、同一状态是否被多个组件各自维护、是否在权威模块之外添加重复校验，或在现有发送、ACK、重试机制之外另建同职责的状态机。跨仓库时确认 Agent 与 Runtime 是否重复承担同一项权威职责。代码相似只作为排查线索，禁止仅凭相似性合并或重构。
- 按“当前需求 → 现有实现确认 → 最小修改 → 验证”推进。优先解决当前明确需求，避免扩大范围、因理论风险重复防御，或为未来可能的变化预先设计复杂机制。已有权威边界能够处理的问题，上游无须复制同类保护。
- 对开发中额外发现的问题，只有与当前需求直接相关、存在真实触发路径且影响明确的 P0/P1 才默认纳入修复。P2/P3 仅记录风险，除非用户明确要求修复。

### 开发后验证

- 确认当前需求得到满足，按仓库现有要求运行相关测试并确认通过。
- 检查实际调用路径和 Git diff，确认没有新增重复的权威状态来源、引入职责冲突或修改无关模块。
- 仅在相关模块职责发生实质变化时更新架构文档。

## Agent 与 Runtime 职责边界

开发前优先使用 [Agent 架构](docs/architecture.md) 定位现有模块，用 [Runtime 集成说明](docs/runtime-and-native-integration.md) 查阅跨端契约。

Agent 负责入站契约校验、上下文、Memory、Search、Chat 和回答生成。Runtime 提供可信入站事实，执行实际发送并回传送达 ACK。Agent 沿用现有出站暂存和 ACK 状态机，只在匹配的 `SENT` ACK 后提交助手上下文。跨仓库改动先确认两端的权威职责及现有通信契约，不得在 Agent 内另建 Runtime 的身份来源、实发逻辑或送达判定。
