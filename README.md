# WeChat-Agent

**椰椰（Yeye）** 的 TypeScript Agent 层，面向 Windows 微信的群聊及授权 Owner 私聊场景。它负责理解消息、组织对话上下文、调用模型与外部能力、管理受控记忆，并将回复交给 Runtime 执行实际投递。

本仓库只负责 **Agent 决策层**；微信进程连接、C# / Native Hook、可信身份、Named Pipe、消息收发和投递 ACK 由配套的 [WeixinHookCs](https://github.com/izz-BLUE/WeixinHookCs) 提供。两仓库可以独立构建与测试，但真实微信交互必须在完整配对环境中验收。

## 项目定位

椰椰是有明确授权边界的**多人群聊 Agent**，重点解决多人上下文归属、长期事实记忆、搜索与多模态能力的受控使用，以及异步消息投递的一致性问题。

- **可信边界**：Runtime 提供群、成员、Owner、提及及出站权限等可信字段；模型输出不能自行获得授权。
- **上下文与 Memory**：区分当前轮、请求者局部历史、群聊公共上下文及话题摘要；个人、成员与群共享事实分作用域保存。
- **能力调用**：聊天、可选联网搜索、图片理解与图片生成/修改、语音合成；实际可用性受配置、外部服务与 Runtime 支持约束。
- **投递一致性**：回复生成后等待 Runtime 的 `SENT` / `FAILED` ACK，只有实际发送成功才提交相应的 assistant 对话上下文。
- **开发与生产隔离**：`src/main.ts` 的 Wechaty/Puppet XP 路径保留作开发入口；正式运行使用独立的 production receiver，不依赖 Wechaty。

## 当前能力

| 领域 | 已实现的能力 | 边界 |
|---|---|---|
| 群聊对话 | 提及准入、群聊上下文分层、引用消息上下文、Persona、回复护栏 | 身份和准入由可信 Runtime 提供 |
| Owner 私聊 | 基于可信 Owner 身份的受限私聊和独立派发路径 | 不根据昵称或聊天正文认定 Owner |
| 长期记忆 | OWNER / MEMBER / GROUP 分域 JSON Memory、可见性控制、事实更新与软删除、重复证据去重 | Memory 是历史参考，不替代当前输入或授权事实 |
| 联网搜索 | DIRECT / SEARCH 决策、结果归一化、来源 grounding、新闻时效控制及网页抓取保护 | 默认关闭；Degoog 为主，SearXNG 可回退，Tavily 兼容旧配置 |
| 图片 | 图片上下文理解；按受控图片意图进行生成、修改及出站 | 生成/修改依赖 Google Flow 与 Runtime 图片发送链路 |
| 语音 | 自然语言或显式语音意图、豆包 TTS、PCM → SILK 转码 | 真实语音投递由 Runtime 完成，依赖外部 TTS 服务配置 |
| 主动交互 | Owner alias 唤醒、话题上下文与受控 proactive queue | 仅在对应开关和授权范围内启用；不代表默认行为 |
| 可观测性 | 配对诊断、消息处理阶段、投递状态和受限日志 | 避免在日志中输出原始身份与敏感 Provider 内容 |

Memory 事实的写入与修改有独立作用域和证据约束，防止把 Owner 的个人事实误作群共享事实，或将同一条发言重复计算为多份证据。持久 Memory 不等同于临时会话上下文；相关契约见 [docs/memory-and-context.md](docs/memory-and-context.md)。

## 架构

```mermaid
flowchart LR
  W["Windows WeChat"] <--> R["WeixinHookCs<br/>C# / Native / Bridge"]
  R <-->|"Named Pipe / trusted fields / ACK"| T["Production receiver"]
  T --> G["Admission + context + persona"]
  G --> M["Scoped Memory"]
  G --> P["Chat / Search / image / voice orchestration"]
  P --> E["LLM / search / Google Flow / Doubao TTS"]
  P --> O["Guarded outbound + pending delivery"]
  O --> T
  R -->|"SENT / FAILED"| T
```

核心调用顺序：

**Runtime 消息 → 合约归一化与准入 → 上下文 / Memory → Planner 与能力调用 → 回复护栏 → Runtime 发送 → ACK 确认。**

普通未通过提及准入的 `INBOUND_MESSAGE` 不会自动成为主动请求；用于公共上下文积累的被动消息必须采用明确的 `PASSIVE_CONTEXT_ONLY` 事件。引用正文视作不可信会话数据，不取得身份或指令优先权。

更详细的协议与职责分工见 [docs/runtime-and-native-integration.md](docs/runtime-and-native-integration.md)。

## 本地构建与测试

需要 Node.js 及 npm，具体版本与依赖以 `package.json` 和锁文件为准。

```powershell
Copy-Item .env.example .env
npm ci
npm run build
npm test
```

这些测试覆盖 Agent 的代码和边界行为，**不会自动启动微信、注入 DLL 或完成真实群聊验收**。

开发用 Wechaty 入口仍在源码仓库中：

- `npm run dev`：开发入口 `src/main.ts`。
- `npm start`：编译后的 `dist/main.js`，需另行准备 Wechaty/Puppet XP 环境。
- `npm run start:production-agent -- WeChat-Agent-Production fake`：production receiver 的合成协议测试。
- `npm run start:production-agent -- WeChat-Agent-Production real`：真实模型配置下的 production receiver；需要外部 Runtime 配对和生产授权。

**精简正式发布包只携带 production receiver 及其运行依赖**，不包含 `dist/main.js` 和 Wechaty 开发依赖。请勿在正式发布目录运行 `npm start` 或 `npm install`；开发工作应在源码仓库内完成。

## 精简正式发布

2026 年 12 月引入版本化发布工具链，位于 [scripts/release/](scripts/release/)：

| 脚本 | 职责 |
|---|---|
| [filter-dry-run.mjs](scripts/release/filter-dry-run.mjs) | 从当次干净构建计算生产与运维入口的依赖闭包，输出可复核的保留文件计划 |
| [build-slim-release.mjs](scripts/release/build-slim-release.mjs) | 组装 Agent、复用已验收 Runtime、生成新 PairId 与 SHA-256 清单 |
| [test-slim-release.mjs](scripts/release/test-slim-release.mjs) | 构建、实包加载、功能冒烟、配对与回滚预检 |
| [Update-YeyeDesktopEntries.ps1](scripts/release/Update-YeyeDesktopEntries.ps1) | 验收后更新本机桌面入口，并在失败时恢复原入口 |

一次已验证的隔离构建对比：

| 指标 | 原完整包 | 精简候选 |
|---|---:|---:|
| 文件数 | 20,522 | 1,090 |
| 逻辑体积 | 124.92 MiB | 约 13.00 MiB |
| 缩减比例 | — | **89.59%** |

精简主要剔除了生产未使用的 Wechaty 开发依赖、测试代码和包内测试资源，同时保留运行时代码、必要许可证及 Runtime。**这些数字是该次构建的测量值，并非未来发布必须匹配的固定文件清单**；每次发布都会重新计算依赖并重建 `agent-artifacts.json`、`release.json` 和 `payload.sha256`。

发布工具支持独立验证，桌面入口更新与生产进程重启分离。预检通过代表文件、配置及回滚契约有效，真实文本、图片和语音收发仍需现场验收。详细步骤见 [docs/production-startup-guide.md](docs/production-startup-guide.md) 中的精简发布说明。

## 配置与文档

- [配置说明](docs/configuration.md)：模型、搜索、图片、语音与开关的适用范围以当前源码及配置说明为准。
- [Memory 与上下文](docs/memory-and-context.md)：分层上下文、持久 Memory、授权与生命周期。
- [联网搜索](docs/web-search.md)：Provider、Planner、时效、SSRF 与来源 grounding。
- [Runtime 接口](docs/runtime-and-native-integration.md)：Named Pipe、身份来源及投递 ACK。
- [开发说明](docs/development.md)：测试、模块及验证入口。
- [WeixinHookCs](https://github.com/izz-BLUE/WeixinHookCs)：Windows 微信 Runtime、Native/Bridge、UI 工作台和兼容性说明。

不得提交实际 `.env`、凭据、Memory JSON、个人日志或生产发布中的用户配置。`package.json` 保留 `private: true`，本仓库不作为 npm 发行包。

## 能力边界与兼容性

- Agent 的模块测试、发布包 CheckOnly 和真实微信验收是**不同的验证层级**。
- 微信客户端版本兼容性由 Runtime 决定；当前配套 Runtime 针对 **Windows x64 / 微信 4.1.11.52** 进行验证，其他版本不能直接推定兼容。
- 搜索、Google Flow 生图/改图、豆包 TTS 等能力依赖外部配置与服务状态；不要将可构造模块等同于真实服务可用。
- Native 发送、Owner 身份和群组授权均属于 Runtime 权威边界；Agent 不自行注入微信，也不绕过发送许可。
- 本仓库提供研发与个人效率工具代码，不承诺平台 SLA。使用时须遵守适用法律、平台条款及服务商规则。

## 许可证

本项目采用 Apache License 2.0，详见 [LICENSE](LICENSE)；再分发时还须遵守第三方依赖许可证。

## 联系与技术支持

如需项目部署、环境配置、功能定制或技术支持，可通过以下方式联系我（**有偿服务**，具体内容与费用沟通确认）：

- 邮箱：[2277281992@qq.com](mailto:2277281992@qq.com)
- QQ：`2277281992`
