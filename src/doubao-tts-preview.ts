import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DoubaoTtsError, doubaoTtsFromEnvironment, type DoubaoTtsClient } from './doubao-tts.js'
import { encodeVoiceSilk, validateVoicePcm, VOICE_SAMPLE_RATE } from './voice-silk.js'

type PreviewStage = 'ARGUMENTS' | 'CONFIGURATION' | DoubaoTtsError['stage'] |
  'SILK_ENCODE' | 'SILK_DECODE' | 'FILE_WRITE'

const stageMessages: Record<PreviewStage, string> = {
  ARGUMENTS: '用法为 node dist/doubao-tts-preview.js --real-tts <新建本地目录> <朗读文本>。',
  CONFIGURATION: '请设置 DOUBAO_TTS_ENABLED=1 和 DOUBAO_TTS_API_KEY。',
  HTTP_REQUEST: '请求豆包服务失败。',
  RESPONSE_PARSE: '无法读取或解析豆包流式响应。',
  PCM_VALIDATION: '豆包返回的音频未通过 PCM 校验。',
  SILK_ENCODE: '无法编码或校验 SILK 音频。',
  SILK_DECODE: 'SILK 解码回环校验失败。',
  FILE_WRITE: '无法创建预览目录或写入预览文件。',
}

// Only known contract codes and system codes may enter diagnostic output.
// Provider content, SDK exception text, paths and request metadata stay out of stderr.
const safeMessages = new Map([
  ['TTS_TEXT_INVALID', '朗读文本须为 1 至 100 个字符，且不能含空字符。'],
  ['TTS_KEY_MISSING', '豆包 API Key 为空。'],
  ['TTS_BODY_MISSING', '豆包返回成功状态，但缺少响应体。'],
  ['TTS_PROVIDER_ERROR', '豆包返回了 error 事件。'],
  ['TTS_EVENT_INVALID', 'JSONL 事件类型或顺序不符合预期。'],
  ['TTS_AUDIO_INVALID', 'JSONL 音频事件包含无效或空的 Base64。'],
  ['TTS_STREAM_INCOMPLETE', '流式响应在完整结束事件之前截断或含有未完成的尾部。'],
  ['TTS_AUDIO_TOO_LONG', 'PCM 字节数超过语音时长上限。'],
  ['VOICE_PCM_INVALID', 'PCM 为空、采样字节不完整，或包含容器头。'],
  ['VOICE_DURATION_OUT_OF_RANGE', '音频时长超出允许范围（PCM 须为 20 至 59980 毫秒，SILK 须为 1000 至 59980 毫秒）。'],
  ['VOICE_SILK_INVALID', 'SILK 头部或总字节数无效。'],
  ['VOICE_SILK_TRUNCATED', 'SILK 帧头不完整。'],
  ['VOICE_SILK_FRAME_INVALID', 'SILK 帧长度无效。'],
  ['VOICE_SILK_DURATION_MISMATCH', 'SILK 帧时长与 PCM 帧数不一致。'],
  ['VOICE_ROUNDTRIP_DURATION_MISMATCH', '解码后的 PCM 长度与 SILK 帧时长不一致。'],
  ['ENOTFOUND', '无法解析服务域名。'],
  ['EAI_AGAIN', 'DNS 查询暂时失败。'],
  ['ECONNREFUSED', '服务端或代理拒绝连接。'],
  ['ECONNRESET', '网络连接被重置。'],
  ['ENETUNREACH', '目标网络不可达。'],
  ['ETIMEDOUT', '网络操作超时。'],
  ['UND_ERR_CONNECT_TIMEOUT', '连接豆包服务超时。'],
  ['UND_ERR_HEADERS_TIMEOUT', '等待 HTTP 响应头超时。'],
  ['UND_ERR_BODY_TIMEOUT', '接收 HTTP 响应体超时。'],
  ['UND_ERR_SOCKET', 'HTTP 连接在传输期间关闭。'],
  ['ERR_INVALID_CHAR', 'HTTP 请求头含无效字符。'],
  ['ERR_TLS_CERT_ALTNAME_INVALID', 'TLS 证书与服务域名不匹配。'],
  ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', '无法验证 TLS 证书链。'],
  ['SELF_SIGNED_CERT_IN_CHAIN', 'TLS 证书链中存在自签名证书。'],
  ['CERT_HAS_EXPIRED', 'TLS 证书已过期。'],
  ['EEXIST', '目标目录或文件已存在，请使用一个新的预览目录。'],
  ['ENOENT', '目标路径的上级目录不存在。'],
  ['ENOTDIR', '目标路径中的上级路径不是目录。'],
  ['EACCES', '没有写入目标位置的权限。'],
  ['EPERM', '系统拒绝文件操作。'],
  ['ENOSPC', '目标磁盘空间不足。'],
  ['ENAMETOOLONG', '目标路径过长。'],
])

function formatFailure(stage: PreviewStage, error: unknown): string {
  const serviceError = error instanceof DoubaoTtsError ? error : undefined
  stage = serviceError?.stage ?? stage
  const source = serviceError?.cause ?? error
  const errorType = source instanceof DOMException
    ? (source.name === 'TimeoutError' || source.name === 'AbortError' ? source.name : 'DOMException')
    : source instanceof SyntaxError ? 'SyntaxError'
      : source instanceof TypeError ? 'TypeError'
        : source instanceof RangeError ? 'RangeError'
          : source instanceof DoubaoTtsError ? 'DoubaoTtsError'
            : source instanceof Error ? 'Error' : 'UnknownError'

  let knownCode: string | undefined
  let current = source
  for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
    const code = (current as NodeJS.ErrnoException).code
    knownCode = [code, current.message].find((value) => typeof value === 'string' && safeMessages.has(value))
    if (knownCode) break
    current = current.cause
  }

  const status = serviceError?.httpStatus
  const httpFailure = stage === 'HTTP_REQUEST' && status !== undefined
  const detail = knownCode ? safeMessages.get(knownCode)
    : errorType === 'TimeoutError' ? '豆包合成或流式读取超过 20 秒。'
      : errorType === 'AbortError' ? '请求已中止。'
        : stage === 'RESPONSE_PARSE' && errorType === 'SyntaxError' ? '豆包响应中存在无效的 JSON 行。'
          : httpFailure ? '豆包返回非成功 HTTP 状态。'
            : stageMessages[stage]
  const tags = [
    `stage=${stage}`,
    `errorType=${errorType}`,
    ...(status !== undefined ? [`httpStatus=${status}`] : []),
    ...(knownCode ? [`code=${knownCode}`] : []),
  ]
  return `[DOUBAO_TTS_PREVIEW] ${tags.join(' ')} message=${detail}`
}

export async function runDoubaoTtsPreview(
  args: string[],
  createClient: () => Pick<DoubaoTtsClient, 'synthesize'> | undefined = doubaoTtsFromEnvironment,
  encode = encodeVoiceSilk,
  decode = async (silk: Buffer, sampleRate: number) => (await import('silk-wasm')).decode(silk, sampleRate),
): Promise<number> {
  let stage: PreviewStage = 'ARGUMENTS'
  try {
    const [confirmation, directory, text] = args
    if (confirmation !== '--real-tts' || !directory || !text || args.length !== 3) throw new Error()

    stage = 'CONFIGURATION'
    const tts = createClient()
    if (!tts) throw new Error()

    stage = 'FILE_WRITE'
    await mkdir(directory)
    stage = 'HTTP_REQUEST'
    const pcm = await tts.synthesize(text, AbortSignal.timeout(20_000))
    stage = 'PCM_VALIDATION'
    const pcmMs = validateVoicePcm(pcm)
    stage = 'SILK_ENCODE'
    const { silk, durationMs } = await encode(pcm)
    stage = 'SILK_DECODE'
    const { data: decoded } = await decode(silk, VOICE_SAMPLE_RATE)
    if (decoded.length !== durationMs * 32) throw new Error('VOICE_ROUNDTRIP_DURATION_MISMATCH')

    stage = 'FILE_WRITE'
    await writeFile(join(directory, 'voice.pcm'), pcm, { flag: 'wx' })
    await writeFile(join(directory, 'voice.silk'), silk, { flag: 'wx' })
    await writeFile(join(directory, 'voice-decoded.pcm'), decoded, { flag: 'wx' })
    console.log(`GENERATED pcmBytes=${pcm.length} pcmMs=${pcmMs} silkBytes=${silk.length} silkMs=${durationMs}`)
    return 0
  } catch (error) {
    console.error(formatFailure(stage, error))
    return 1
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await runDoubaoTtsPreview(process.argv.slice(2))
}
