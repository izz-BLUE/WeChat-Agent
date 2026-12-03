# 椰椰豆包语音 V1 人工验收

适用版本为 Windows 微信 4.1.11.52 x64。默认关闭，开启后仅允许可信群目录中 FNV-1a 为 `0x0e75492df53e810c` 的「椰椰后援团」。在该群显式 @ 椰椰并输入 `/语音 <正文>`。Agent 朗读命令正文，限 100 个 Unicode 字符。SILK 时长按 20 ms 帧计，可发送范围为 1000–59980 ms。

## 构建和离线复测

使用 Node.js 18+、.NET 8 Desktop Runtime、支持 .NET 8 NativeAOT 的 SDK，以及 Visual Studio 2022 C++ x64 工具链。Agent 发布需要保留锁定的 `silk-wasm` 包及其 `lib/silk.wasm`。

在 Agent 功能工作树执行以下命令。

```powershell
npm ci --ignore-scripts
npm run test:doubao-tts
npm test
npm run test:google-flow-image
```

在 Runtime 功能工作树的 `WeixinHookCs` 目录执行以下命令。选用新的输出目录。

```powershell
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
$msbuild = Join-Path $vs 'MSBuild\Current\Bin\MSBuild.exe'
$runtimeOut = Join-Path $env:TEMP ('yeye-voice-runtime-' + [guid]::NewGuid().ToString('N'))
dotnet publish src/WeixinHook.Native -c Release -r win-x64
& $msbuild src/WeixinHook.Bridge/WeixinHook.Bridge.vcxproj /p:Configuration=Release /p:Platform=x64 /m:1
& $msbuild src/WeixinHook.VehShim/WeixinHook.VehShim.vcxproj /p:Configuration=Release /p:Platform=x64 /m:1
dotnet publish src/WeixinHook.UI -c Release -r win-x64 --self-contained false -o $runtimeOut
dotnet build src/WeixinHook.Bridge.TestHost -c Release
```

在 VS x64 Native Tools 命令提示符，从 Runtime 目录用 MSVC 编译 `tools\tests\voice-send-contract.c`，例如 `cl /nologo /utf-8 /std:c17 /W4 /WX /O2 /MT tools\tests\voice-send-contract.c /Fe:%TEMP%\voice-send-contract.exe`。运行该测试 exe，预期 `VOICE_NATIVE_CONTRACT=PASS`。

跨仓库 Mock 可用两个终端。Agent 终端执行 `node dist/doubao-tts.test.js <pipe>`，其中 `<pipe>` 为 `synthetic-voice-` 加 32 位随机小写十六进制。看到 `SYNTHETIC_VOICE_READY` 后，在 Runtime 终端执行 `dotnet src/WeixinHook.Bridge.TestHost/bin/Release/net8.0-windows/WeixinHook.Bridge.TestHost.dll --voice-outbound-agent-e2e <pipe>`。测试只读既有可信群目录，在本地模拟共享内存和发送。看到 `VOICE_E2E=PASS` 后，在 Agent 终端按 Enter 结束隔离服务，预期 `SYNTHETIC_VOICE_PIPE=PASS`。

## 验收一，真实豆包合成与 SILK 回环

人工允许一个计费请求后，在 Agent 终端设置 `DOUBAO_TTS_ENABLED=1`，并通过本地凭证配置或无回显输入设置 `DOUBAO_TTS_API_KEY`。默认音色 `multi_male_yangguangqingnian_v3_uranus_bigtts`，默认模型 `doubao-seed-tts-3.0`。可用 `DOUBAO_TTS_VOICE_ID` 与 `DOUBAO_TTS_MODEL_ID` 配置；本次验收使用默认值。

```powershell
$sample = Join-Path $env:TEMP ('yeye-tts-sample-' + [guid]::NewGuid().ToString('N'))
node dist/doubao-tts-preview.js --real-tts $sample "你好，我是椰椰。今天也很高兴见到大家。"
```

预览会写入原始 `voice.pcm`、微信容器 `voice.silk` 和解码后的 `voice-decoded.pcm`。检查控制台 `GENERATED` 和字节数，在本地音频工具按 16000 Hz、单声道、16 位有符号小端 PCM 导入两份 PCM，试听语速、文本、音色和时长。火山引擎 HTTP 文档明确支持 16 kHz PCM，返回示例未标注位深、声道或字节序。原始 PCM 字节对齐是必要条件，现场音质和时长用于核对该服务的输出假设。可将 `voice.silk` 交给已验收原型的 `parse_wechat_silk_v3` 再做独立帧校验。 [单向流式 HTTP](https://docs.volcengine.com/docs/doubao-voice/seed-tts-3-0-http-streaming?lang=zh) · [音色列表](https://docs.volcengine.com/docs/doubao-voice/voice-list-3-0-1?lang=zh)

## 验收二，唯一测试群的原生气泡

由操作者安排切换窗口。候选 Hook UI 使用现有 `WeChat-Agent-Production` 管道。先人工释放旧 Agent 占用的生产管道和旧微信会话，确认新微信进程使用 4.1.11.52 x64、`Weixin.dll` SHA-256 为 `0a445fc9f8090d814a45ea68239b16245d7bcade6475cbcea22872ae4e06486e`，并使用同一份候选包中的 UI、Bridge、Native、VehShim。依照原有启动配置为 Agent 提供 Chat Provider 环境和豆包凭据，其余环境沿用现用配置。Hook UI 终端只需语音开关，不接触豆包密钥。

1. 在 Agent 工作树用已就绪的本地环境启动 `npm run start:production-agent -- WeChat-Agent-Production real`。确认管道监听成功。
2. 在另一个终端设置 `$env:DOUBAO_TTS_ENABLED='1'`，人工启动候选目录里的 `WeixinHook.UI.exe`，按 [生产启动流程](production-startup-guide.md) 连接微信，确认接收入站和 Native 出站已就绪。可信群目录沿用现有数据。
3. 在椰椰后援团用成员账号手动发一次 `@椰椰 /语音 你好，我是椰椰。今天也很高兴见到大家。`。核对 Agent 出现一条 `GENERATED`，Runtime 出现一条 `DISPATCHED` 且对应 ACK 被接受。手机端确认同群只收到一个原生语音气泡并完整播放，这条现场证据才确认送达。
4. 核对同一群普通文本、原生图片和入站接收。超时或派发结果不确定时，先在手机端核查实际状态，再决定是否重新人工触发。回滚时关掉语音开关，按原启动流程切回留存的成对发布包。
