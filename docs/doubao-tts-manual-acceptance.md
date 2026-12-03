# 椰椰全群语音 V1 人工验收

成对候选包为 `E:\wxhook-artifacts\yeye-voice-all-groups-v1-20261204`。部署以包内 `release.json` 的双仓库 SHA 为准，校验表为 `payload.sha256`。回滚基线为已完成实机验收的 `E:\wxhook-artifacts\yeye-doubao-tts-v1-live-acceptance-20261204`。

## 群语音授权

在能正常接收可信入站、具备原生群发送地址的微信群中，成员显式 @ 椰椰后使用 `/语音 正文`。也接受 `/语音，正文`，原有的冒号格式继续有效。文本上限为 100 个 Unicode 字符，语音仍遵守现有 SILK 容器与时长约束。

Runtime 从当前可信群入站确定派发地址，校验请求 ID 和 Agent 回传的群 ID 后，才执行现有去重、风险策略、Native 派发与 ACK 流程。群语音范围由 Runtime 入站和原生群地址契约决定。普通消息延续文本策略，私聊范围维持原状。

## 只读预检

在 PowerShell 7 使用明确的包路径。切换前保留两个目录，记录当前的 Agent、Hook UI 路径和微信 PID。候选和回滚共用 `WeChat-Agent-Production` 管道。

```powershell
$candidate = 'E:\wxhook-artifacts\yeye-voice-all-groups-v1-20261204'
$rollback = 'E:\wxhook-artifacts\yeye-doubao-tts-v1-live-acceptance-20261204'
foreach ($root in $candidate, $rollback) {
    & (Join-Path $root 'Start-ReleaseAgent.ps1') -CheckOnly
    & (Join-Path $root 'Start-ReleaseRuntime.ps1') -CheckOnly
}
Get-Process -Name Weixin,'WeixinHook.UI' -ErrorAction SilentlyContinue | Select-Object Id,Path,StartTime
[IO.Directory]::GetFiles('\\.\pipe\') | Where-Object { $_ -match 'WeChat-Agent-Production|WeixinHookBridge-' }
```

预检时两个启动入口均应显示各自的 `CHECK_ONLY=PASS`。确认 Windows 微信为 4.1.11.52 x64，加载的 `Weixin.dll` SHA-256 为 `0A445FC9F8090D814A45EA68239B16245D7BCADE6475CBCEA22872AE4E06486E`。旧配对仍运行时，预检显示生产管道被占用属于正常状态。

## 人工切换

由操作者安排窗口。先退出旧 Hook UI、旧 Agent 和微信，确认原管道释放。使用同一候选目录里的 Agent 和 Runtime。各启动器会核对成对清单，Hook UI 入口还会确认候选 Agent 已在监听。

Agent PowerShell 7 终端使用已通过真实预览的密钥。输入保持无回显，密钥只放在启动会话的进程环境。模型和音色沿用验收基线。

```powershell
$candidate = 'E:\wxhook-artifacts\yeye-voice-all-groups-v1-20261204'
$env:DOUBAO_TTS_ENABLED = '1'
$env:DOUBAO_TTS_MODEL_ID = 'doubao-seed-tts-3.0'
$env:DOUBAO_TTS_VOICE_ID = 'multi_male_yangguangqingnian_v3_uranus_bigtts'
$voiceKey = Read-Host '输入豆包 API Key' -AsSecureString
try {
    $env:DOUBAO_TTS_API_KEY = [Net.NetworkCredential]::new('', $voiceKey).Password.Trim()
    if ([string]::IsNullOrWhiteSpace($env:DOUBAO_TTS_API_KEY)) { throw 'DOUBAO_API_KEY_EMPTY' }
    & (Join-Path $candidate 'Start-ReleaseAgent.ps1')
} finally {
    Remove-Item Env:DOUBAO_TTS_API_KEY -ErrorAction SilentlyContinue
    $voiceKey.Dispose()
}
```

看到 Agent 监听固定管道后，人工开启并登录一个干净的微信会话。在另一个 PowerShell 7 终端启动 Hook UI，再人工点击「连接微信」。

```powershell
$candidate = 'E:\wxhook-artifacts\yeye-voice-all-groups-v1-20261204'
Remove-Item Env:DOUBAO_TTS_API_KEY,Env:DOUBAO_TTS_MODEL_ID,Env:DOUBAO_TTS_VOICE_ID -ErrorAction SilentlyContinue
$env:DOUBAO_TTS_ENABLED = '1'
& (Join-Path $candidate 'Start-ReleaseRuntime.ps1')
```

Hook UI 只需语音开关。先确认入站、Agent 和 Native 出站就绪，微信新进程加载同一候选目录的 Bridge、Native、VehShim，然后用普通群 @ 验证文字回到正确的群。

## 真实微信验收及回滚

1. 由操作者选原验收群和另外两个可控微信群，各触发一次。原群及一个新群用 `@椰椰 /语音 你好，我是椰椰。`，另一个群用 `@椰椰 /语音，你好，我是椰椰。`。
2. 对每次触发，核对 Agent `GENERATED`、Runtime `DISPATCHED` 和匹配的 `ackResult=ACCEPTED`。预期每个群手机端仅收到各自的一条原生语音气泡，音色与预览一致，完整播放才确认实际送达。
3. 核对原有文本、图片和入站。遇到超时、失败或 ACK 不确定，先查看手机和同次出站记录。再次发指令会产生新的语音任务和可能的计费。
4. 回滚时人工关闭全群候选 Hook UI、Agent 和微信，释放管道与已加载模块。随后在两个启动代码块中把 `$candidate` 换成上面的 `$rollback` 绝对路径，按相同顺序启动成对的单群验收包。恢复后确认原验收群和原有文本、图片、入站链路。

切换会短时中断服务，微信可能需要重新登录。候选一旦开始接收群消息，现有文本和图片策略会照常工作。真实合成只有收到匹配指令时才会发生，需计费。
