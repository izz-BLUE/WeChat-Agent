# 椰椰生产环境启动操作手册

2026-11-09 本机核查。Agent 主仓库为 `G:\跳槽计划\项目\WeChat-Agent`，核查基线为 `main@aeb00bd7a335bd2533c82eaf29f56b0ef2770193`。Hook 主仓库为 `E:\wxhook-worktrees\main\WeixinHookCs`，核查基线为 `main@ccc95e13f56e7b1b265937c31f2b1995a3c0b796`，存在未提交改动。核查时微信正在运行，未发现生产 Agent、Hook UI 或生产管道。以下启动、关闭、连接和试发均由操作者执行。

## 1. 一句话启动顺序

**打开并登录微信 → 启动 Agent，等生产管道就绪 → 双击「椰椰Hook」→ 点「连接微信」→ 验证。**

Agent 可以独立启动。它监听 `\\.\pipe\WeChat-Agent-Production`，Hook UI 是客户端。桌面启动器要求 Agent 管道先就绪。Hook UI 另通过 Bridge 管道连接微信，Bridge 和 Native 随 UI 连接流程加载或复用，无需另开程序。

## 2. 启动生产 Agent

在 PowerShell 执行，并保持窗口打开。状态检查请另开窗口。

```powershell
Set-Location -LiteralPath 'G:\跳槽计划\项目\WeChat-Agent'
if (Test-Path -LiteralPath '\\.\pipe\WeChat-Agent-Production') {
    throw '生产管道已存在，请按第 5 节核对实例。'
}
npm.cmd run start:production-agent -- WeChat-Agent-Production real
```

npm 脚本定义为 `node dist/production-agent-receiver.js`。核查时临时编译的 144 个文件与现有 `dist` 逐文件哈希一致，当前直接启动即可。更新源码或产物缺失、过期时，先在同一目录执行 `npm.cmd run build`，成功后再启动。

等控制台出现 `[PRODUCTION_AGENT_TRANSPORT] lifecycle=STARTED endpoint=\\.\pipe\WeChat-Agent-Production`。另开窗口执行 `Test-Path -LiteralPath '\\.\pipe\WeChat-Agent-Production'`，应返回 `True`。持久日志以 `TRANSPORT_LIFECYCLE result=STARTED phase=listen` 为监听信号，`RECEIVER_LIFECYCLE result=STARTED phase=boot` 表示初始化开始。

生产 JS 用 `dotenv/config` 加载工作目录的 `.env`，已继承的进程变量优先。实测导入生产配置模块，`OPENAI_API_BASE`、`OPENAI_API_KEY`、`OPENAI_MODEL`、`OPENAI_IMAGE_MODEL` 均已配置，图片及 Corpus 开关均生效。`.env.example` 是模板。`DOTENV_CONFIG_PATH` 与 `WECHAT_LOG_PATH` 未配置。

## 3. 启动 Hook UI

双击 `C:\Users\饭团\Desktop\椰椰Hook.lnk`。该快捷方式的工作目录是 Agent 主仓库，目标与参数分别为：

```text
C:\Users\饭团\.cache\codex-runtimes\codex-primary-runtime\dependencies\native\powershell\pwsh.exe
-NoProfile -NoExit -ExecutionPolicy Bypass -File "G:\跳槽计划\项目\WeChat-Agent\.local\Start-FixedImageHook.ps1"
```

也可在 PowerShell 执行同一启动器。末尾加 `-CheckOnly` 只读检查发布哈希、媒体目录与进程状态。

```powershell
Set-Location -LiteralPath 'G:\跳槽计划\项目\WeChat-Agent'
& 'C:\Users\饭团\.cache\codex-runtimes\codex-primary-runtime\dependencies\native\powershell\pwsh.exe' -NoProfile -ExecutionPolicy Bypass -File '.\.local\Start-FixedImageHook.ps1'
```

启动器实际运行 `E:\wxhook-artifacts\media-resolver-capacity-ccc95e1\WeixinHook.UI.exe`，并以 EXE 所在目录为工作目录。文件版本 `1.0.0.0`，产品版本 `1.0.0+ccc95e13f56e7b1b265937c31f2b1995a3c0b796`。同目录清单 `media-capacity-artifacts.json` 记录图片修复提交，六项文件哈希全匹配，涵盖 UI EXE、UI DLL、Shared、Bridge、Native 和 VehShim。只读预检通过。

启动器从 Agent 主仓库的 `.local\image-production.json` 给 Hook 子进程注入配置。`WECHAT_IMAGE_ADMISSION_ENABLED` 已启用，`WECHAT_MEDIA_CACHE_ROOT` 与 `WECHAT_MEDIA_ACCOUNT_DIR` 已配置，`msg\attach` 存在，缓存目录链无重解析点。`WECHAT_SEND_ADAPTER` 当前为 Native。通过启动器进入可同时获得发布校验与进程配置。

Hook 主仓库的 `src\WeixinHook.UI\bin\Release\net8.0-windows\win-x64\publish` 还有一个不同哈希的 EXE，版本标注 `80bbf1465e7e620ac3c2da9af7f5b5efe2a7e328`，其构建来源及验收状态为 `UNVERIFIED`。`E:\wxhook-artifacts` 中还有 `media-capacity-main-regression-ccc95e1` 和多代 `canonical-weixinhook-runtime-*`。桌面旧 `WeixinHook.UI.exe.lnk` 的目标已不存在，公共桌面无匹配入口。「椰椰图片链路启动」会通过 `Start-ImageProduction.ps1` 隐藏启动 Agent 并启动 Hook。按本手册使用前台 Agent 与「椰椰Hook」这一组入口。

## 4. 完整冷启动

1. 打开 `E:\Weixin\Weixin.exe` 并登录，打开微信主窗口。本机版本为 `4.1.11.52`。Hook 自动选择此路径下唯一有主窗口的受支持微信进程，多个微信辅助进程可以正常存在。
2. 执行第 2 节，等生产管道就绪。
3. 双击「椰椰Hook」，看到 `FIXED_HOOK_STARTED` 后进入 UI，点击「连接微信」。UI 检查微信目标后，尝试 Attach 已有兼容运行时，或在冷启动时 Inject Bridge 并自动连接、启动接收及绑定 Native。
4. 打开 UI 的「连接详情」，按第 6 节核对。要人工验证回复，可在已配置的测试群用另一成员账号发一条普通文本并明确 @椰椰。

## 5. 日常重启与精准停止

- **只重启 Agent。** 在原窗口按 `Ctrl+C`。确认生产管道消失后执行第 2 节。Hook 到 Agent 的连接暂时中断，UI 有后台轮询及重连机制。看到「椰椰已连接」后继续使用，通常无需重新 Attach 微信。
- **只重启 Hook UI。** 在界面关闭旧 Hook，确认第 7 节的 Hook 进程检查无输出。保持 Agent 与微信运行，再打开「椰椰Hook」并点「连接微信」。UI 优先复用已有运行时。若报告运行时陈旧或不匹配，按全部重启步骤刷新微信后重连。
- **全部重启。** 手动关闭 Hook UI，在原窗口停止 Agent，从微信客户端退出。确认旧 Hook 和生产 Agent 已退出、管道释放，再按第 4 节启动。

查询 PID、命令行和路径。`NodePath` 是 Node 可执行文件，`EntryFromCommandLine` 是 JS 启动参数。相对入口需通过原启动窗口或启动器核实工作目录。若希望命令行直接显示完整入口，可在第 2 节的目录、确认管道空闲后改用 `node.exe 'G:\跳槽计划\项目\WeChat-Agent\dist\production-agent-receiver.js' WeChat-Agent-Production real`。

```powershell
function Get-ProductionAgent {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
        Where-Object { $_.CommandLine -match '(?i)production-agent-receiver\.js"?\s+"?WeChat-Agent-Production(?:"|\s|$)' }
}
Get-ProductionAgent | Select-Object ProcessId, CreationDate,
    @{n='NodePath';e={$_.ExecutablePath}},
    @{n='EntryFromCommandLine';e={
        if ($_.CommandLine -match '(?i)(?:"([^"]*production-agent-receiver\.js)"|(\S*production-agent-receiver\.js))\s') {
            $Matches[1] + $Matches[2]
        }
    }}, CommandLine | Format-List
Test-Path -LiteralPath '\\.\pipe\WeChat-Agent-Production'
```

核对唯一实例、主仓库入口、`real` 模式和管道。没有前台窗口时，在定义了上述函数的同一窗口执行下列命令。`Stop-Process` 仅作为强制停止指定 PID 的后备方式，可能中断正在处理的请求。

```powershell
$agentId = [int](Read-Host '输入已核对的生产 Agent PID')
$target = Get-ProductionAgent | Where-Object ProcessId -eq $agentId
if (!$target) { throw 'PID 未匹配生产 Agent' }
$target | Format-List ProcessId, CreationDate, ExecutablePath, CommandLine
if ((Read-Host "确认停止 PID $agentId？请输入 STOP") -ceq 'STOP') {
    $current = Get-ProductionAgent | Where-Object ProcessId -eq $agentId
    if (!$current -or $current.CreationDate -ne $target.CreationDate) {
        throw '进程身份已变化'
    }
    Stop-Process -Id $agentId -ErrorAction Stop
}
Test-Path -LiteralPath '\\.\pipe\WeChat-Agent-Production'
```

## 6. 运行状态验证

| 项目 | 确认方法 |
|---|---|
| Agent | 出现第 2 节的监听信号，管道存在，进程命令行匹配生产入口。 |
| Hook 到 Agent | 「椰椰已连接」，对应 `[AGENT_BRIDGE] client=CONNECTED`。`lifecycle=STARTED` 仅表示客户端已启动。 |
| 微信 Bridge 与 Native | 「微信已连接」，连接详情中 Bridge 已连接、Bridge 接收 `READY`。Native 应为 `READY`，对应 `[NATIVE_BOOTSTRAP_STATE] state=READY`。 |
| 图片识别 | 在同一测试群用同一成员发图，再于 60 秒内明确 @椰椰询问图片。检查 `MEDIA_RESOLVE result=RESOLVED`、`IMAGE_CONTEXT action=CONSUMED`，并确认收到与图片相符的回复。 |
| Corpus | Agent 控制台出现 `[INTERACTION_CORPUS] enabled=true`。符合条件的群文本 @ 回复成功投递后，检查 `[INTERACTION_CORPUS] write=PASS … status=ACK`。 |

Corpus 集成在 Agent 中，无独立服务。代码默认关闭，本机 `.env` 已启用。采集范围是身份可确认的群文本或引用文本明确 @椰椰的交互，成功投递由终态 ACK 确认。普通群闲聊与私聊不计入。人工验证时，先统计，再在收到回复后重跑，对比 `TOTAL_INTERACTIONS` 和 `DELIVERY_ACK`。统计只输出汇总，异步写入可能稍有延迟。

```powershell
Set-Location -LiteralPath 'G:\跳槽计划\项目\WeChat-Agent'
npm.cmd run corpus:stats
```

运行日志在 `C:\Users\饭团\AppData\Local\WeChatAgent\logs`，文件为 `agent-*.log` 和 `hook-ui-*.log`。隐藏启动器另写仓库 `.local\image-agent-console.log` 和 `.local\image-agent-error.log`。Corpus 在 `C:\Users\饭团\AppData\Local\WeChat-Agent\interaction-corpus`，月度数据为 `v1\<范围标识>\<年月>.jsonl`。本次只核对 Corpus 文件元数据和运行日志的诊断标记。历史日志有图片解析成功记录，本次冷启动、图片回复和 Corpus 新增待人工验证。

## 7. 常见故障

- **EADDRINUSE。** 执行 `Test-Path -LiteralPath '\\.\pipe\WeChat-Agent-Production'` 并按第 5 节查 PID。复用正确实例，或精准停止已确认的旧实例后重开。若管道存在但无匹配 PID，先查清占用者。
- **Hook 未连接。** 执行 `Get-Process WeixinHook.UI -ErrorAction SilentlyContinue` 和 `Get-Process Weixin -ErrorAction SilentlyContinue | Where-Object MainWindowHandle -ne 0 | Select-Object Id,Path`。检查生产管道与 UI 的「连接详情」，区分椰椰连接和微信 Bridge 连接。
- **Agent 不回复。** 执行 `Test-Path -LiteralPath '\\.\pipe\WeChat-Agent-Production'`。两段连接正常时，在配置的测试群明确 @验证。下方命令可区分 `NO_REPLY`、`AGENT_ERROR` 和 `SEND_BOUNDARY_ERROR`。
- **图片无法识别。** 用第 3 节的 `-CheckOnly` 核对发布物及媒体目录，再看 `MEDIA_RESOLVE` 和 `IMAGE_CONTEXT`，区分解析、消费与最终回答。
- **Corpus 未记录。** 执行 `npm.cmd run corpus:stats`，查 `enabled=true`、`CORPUS_INIT_FAILED` 或 `CORPUS_IO_FAILED`。确认测试消息符合采集条件且成功投递，再比对计数。

下列命令只输出诊断标记。结合文件时间与本次启动窗口判断。

```powershell
$logDir = Join-Path $env:LOCALAPPDATA 'WeChatAgent\logs'
$patterns = 'EADDRINUSE|BRIDGE_NOT_READY|NO_REPLY|AGENT_ERROR|SEND_BOUNDARY_ERROR|MEDIA_RESOLVE\]?\s+result=[A-Z_]+|IMAGE_CONTEXT\]?\s+action=[A-Z_]+|CORPUS_INIT_FAILED|CORPUS_IO_FAILED|INTERACTION_CORPUS\]?\s+(?:enabled=true|write=PASS|write=FAIL)'
foreach ($component in 'agent', 'hook-ui') {
    Get-ChildItem -LiteralPath $logDir -Filter "$component-*.log" |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1 |
        Select-String -Pattern $patterns -AllMatches |
        Select-Object -Last 12 |
        ForEach-Object { '{0}:{1} {2}' -f $_.Filename, $_.LineNumber, ($_.Matches.Value -join ', ') }
}
```
