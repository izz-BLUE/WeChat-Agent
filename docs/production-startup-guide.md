# 椰椰生产环境启动操作手册

2026-11-26 已核对本机的磁盘发布产物、启动配置和桌面入口。当前生产配对以发布目录的 `candidate-pair.json` 为准。运行中的 Agent 入口、Hook UI 和微信内已加载模块版本，以及现场交互结果，仍需人工核实。以下启动、关闭、连接和试发由操作者执行。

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
$agentEntry = '.\.local\semantic-release-949b094-20261124\dist\production-agent-receiver.js'
node.exe $agentEntry WeChat-Agent-Production real
```

这条命令使用 2026-11-26 发布配对中的 Agent `9c71886ae2305d5fc34f33c31f6eda78b8feb9de`。仓库的 `npm run start:production-agent` 读取根目录 `dist/`，用于启动本地构建。生产入口缺失或切换配对时，先按第 3 节核对清单及入口。

等控制台出现 `[PRODUCTION_AGENT_TRANSPORT] lifecycle=STARTED endpoint=\\.\pipe\WeChat-Agent-Production`。另开窗口执行 `Test-Path -LiteralPath '\\.\pipe\WeChat-Agent-Production'`，应返回 `True`。持久日志以 `TRANSPORT_LIFECYCLE result=STARTED phase=listen` 为监听信号，`RECEIVER_LIFECYCLE result=STARTED phase=boot` 表示初始化开始。

生产 JS 用 `dotenv/config` 加载工作目录的 `.env`，进程已继承的变量优先。启动时应保留 Agent 的现有 Provider 配置。本机 `.env` 已设置图片及语义预判开关，并配置了 `OPENAI_IMAGE_MODEL`。可从 [群图片语义预判](semantic-image-admission.md) 核对双端开关。

## 3. 启动 Hook UI

双击桌面上的「椰椰Hook」。已核对该快捷方式的工作目录为 Agent 主仓库，调用 `.local\Start-FixedImageHook.ps1`。

启动前可在 PowerShell 做只读预检。

```powershell
Set-Location -LiteralPath 'G:\跳槽计划\项目\WeChat-Agent'
pwsh.exe -NoProfile -ExecutionPolicy Bypass -File '.\.local\Start-FixedImageHook.ps1' -CheckOnly
```

启动器从 `.local\image-production.json` 读取 `HookExecutable`、`HookWorkingDirectory` 和 `HookArtifactManifest`。2026-11-26 配置指向 `E:\wxhook-artifacts\production-6060f74-20261126\runtime\WeixinHook.UI.exe`，工作目录为同一 `runtime` 目录。`release-artifacts.json` 记录 Runtime 提交 `6060f74b2651cf701c057620c2f155113ec39b34`，26 项文件的 SHA-256 已逐项核对。

启动器按 Profile 为 Hook 子进程设置环境。本机 Profile 中图片与语义预判开关均开启，发送 Adapter 为 Native，媒体账户的 `msg\attach` 目录存在。`-CheckOnly` 会复核清单哈希、图片开关、媒体目录，并报告 Agent 管道和现有 Hook 实例数。

Agent 管道就绪后，操作者可双击快捷方式启动 Hook UI，也可使用上面的命令并省略 `-CheckOnly`。

同一发布目录的 `Verify-Pair.ps1` 用于核对 Agent 和 Runtime 配对。回滚前可运行该目录的 `Restore-PreviousPair.ps1 -CheckOnly`。发布报告记录了已准备的磁盘版本及仍需人工核实的现场状态。

## 4. 完整冷启动

1. 打开微信并登录，保留主窗口。磁盘上的 `E:\Weixin\Weixin.exe` 版本为 `4.1.11.52`，连接前以 Hook UI 对当前进程的版本与兼容性检查为准。
2. 执行第 2 节，等生产管道就绪。
3. 双击「椰椰Hook」，看到 `FIXED_HOOK_STARTED` 后进入 UI，点击「连接微信」。UI 检查微信目标后，尝试 Attach 已有兼容运行时，或在冷启动时 Inject Bridge 并自动连接、启动接收及绑定 Native。
4. 打开 UI 的「连接详情」，按第 6 节核对。要人工验证回复，可在已配置的测试群用另一成员账号发一条普通文本并明确 @椰椰。

## 5. 日常重启与精准停止

- **只重启 Agent。** 在原窗口按 `Ctrl+C`。确认生产管道消失后执行第 2 节。Hook 到 Agent 的连接暂时中断，UI 有后台轮询及重连机制。看到「椰椰已连接」后继续使用，通常无需重新 Attach 微信。
- **只重启 Hook UI。** 在界面关闭旧 Hook，确认第 7 节的 Hook 进程检查无输出。保持 Agent 与微信运行，再打开「椰椰Hook」并点「连接微信」。UI 优先复用已有运行时。若报告运行时陈旧或不匹配，按全部重启步骤刷新微信后重连。
- **全部重启。** 手动关闭 Hook UI，在原窗口停止 Agent，从微信客户端退出。确认旧 Hook 和生产 Agent 已退出、管道释放，再按第 4 节启动。

查询 PID、命令行和路径。`NodePath` 是 Node 可执行文件，`EntryFromCommandLine` 是 JS 启动参数。相对入口需结合原启动窗口的工作目录，与发布清单中的 `Agent.Entry` 核对。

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
| 图片识别 | 在同一测试群由一位成员发一张可解析图片，并在图片原始接收后不到 300 秒内明确 @椰椰询问。依次核对 `MEDIA_RESOLVE result=RESOLVED`、语义模式的 `IMAGE_INTENT result=REQUEST_IMAGE`、`IMAGE_CONTEXT action=CONSUMED`、图片内容相符的回复和对应的 `SENT` ACK。使用新图片重复独立用例。 |
| Corpus | Agent 控制台出现 `[INTERACTION_CORPUS] enabled=true`。符合条件的群文本 @ 回复成功投递后，检查 `[INTERACTION_CORPUS] write=PASS … status=ACK`。 |

Corpus 集成在 Agent 中，无独立服务。代码默认关闭，本机 `.env` 已启用。采集范围是身份可确认、通过微信原生 @椰椰的群文本或引用文本交互，成功投递由终态 ACK 确认。普通群闲聊与私聊不计入。人工验证时，先统计，再在收到回复后重跑，对比 `TOTAL_INTERACTIONS` 和 `DELIVERY_ACK`。统计只输出汇总，异步写入可能稍有延迟。

```powershell
Set-Location -LiteralPath 'G:\跳槽计划\项目\WeChat-Agent'
node.exe '.\.local\semantic-release-949b094-20261124\dist\interaction-corpus-stats.js'
```

运行日志默认位于 `%LOCALAPPDATA%\WeChatAgent\logs`，文件名为 `agent-*.log`、`hook-ui-*.log`。组合启动器的控制台输出另存于 `.local\image-agent-console.log` 和 `.local\image-agent-error.log`。Corpus 默认位于 `%LOCALAPPDATA%\WeChat-Agent\interaction-corpus`，详见 [Interaction Corpus](interaction-corpus.md)。真实冷启动、图片回复和 Corpus 新增记录需要现场验收。

## 7. 常见故障

- **EADDRINUSE。** 执行 `Test-Path -LiteralPath '\\.\pipe\WeChat-Agent-Production'` 并按第 5 节查 PID。复用正确实例，或精准停止已确认的旧实例后重开。若管道存在但无匹配 PID，先查清占用者。
- **Hook 未连接。** 执行 `Get-Process WeixinHook.UI -ErrorAction SilentlyContinue` 和 `Get-Process Weixin -ErrorAction SilentlyContinue | Where-Object MainWindowHandle -ne 0 | Select-Object Id,Path`。检查生产管道与 UI 的「连接详情」，区分椰椰连接和微信 Bridge 连接。
- **Agent 不回复。** 执行 `Test-Path -LiteralPath '\\.\pipe\WeChat-Agent-Production'`。两段连接正常时，在配置的测试群明确 @验证。下方命令可区分 `NO_REPLY`、`AGENT_ERROR` 和 `SEND_BOUNDARY_ERROR`。
- **图片无法识别。** 用第 3 节的 `-CheckOnly` 核对发布物及媒体目录，再查 `MEDIA_RESOLVE`、`IMAGE_INTENT` 和 `IMAGE_CONTEXT`，依次定位解析、预判及消费。`IMAGE_READINESS_TIMEOUT` 表示本轮等待图片解析超时。
- **Corpus 未记录。** 执行第 6 节的统计命令，检查 `enabled=true`、`CORPUS_INIT_FAILED` 或 `CORPUS_IO_FAILED`。确认测试消息符合采集条件并成功投递后，再对比计数。

下列命令只输出诊断标记。结合文件时间与本次启动窗口判断。

```powershell
$logDir = Join-Path $env:LOCALAPPDATA 'WeChatAgent\logs'
$patterns = 'EADDRINUSE|BRIDGE_NOT_READY|NO_REPLY|AGENT_ERROR|SEND_BOUNDARY_ERROR|MEDIA_RESOLVE\]?\s+result=[A-Z_]+|IMAGE_INTENT\]?\s+result=[A-Z_]+(?:\s+reason=[A-Z_]+)?|IMAGE_CONTEXT\]?\s+action=[A-Z_]+|CORPUS_INIT_FAILED|CORPUS_IO_FAILED|INTERACTION_CORPUS\]?\s+(?:enabled=true|write=PASS|write=FAIL)'
foreach ($component in 'agent', 'hook-ui') {
    Get-ChildItem -LiteralPath $logDir -Filter "$component-*.log" |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1 |
        Select-String -Pattern $patterns -AllMatches |
        Select-Object -Last 12 |
        ForEach-Object { '{0}:{1} {2}' -f $_.Filename, $_.LineNumber, ($_.Matches.Value -join ', ') }
}
```
