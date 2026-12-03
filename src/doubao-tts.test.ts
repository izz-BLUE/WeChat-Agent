import assert from 'node:assert/strict'
import { decode } from 'silk-wasm'
import { ChatService } from './chat.js'
import { DoubaoTtsClient, DoubaoTtsError, DOUBAO_VOICE, DOUBAO_MODEL } from './doubao-tts.js'
import { ProductionChatAgent } from './production-agent-receiver.js'
import { ProductionAgentTransportServer } from './production-agent-transport.js'
import { encodeVoiceSilk, validateVoicePcm, validateVoiceSilk } from './voice-silk.js'
import { VOICE_REPLY_INTENT_PROMPT } from './voice-reply.js'
import { runRawAgentPipeline } from './agent-adapter.js'
import type { RawHookMessage } from './message-contract.js'

const pcm = Buffer.alloc(32002)
for (let index = 0; index < pcm.length / 2; index++) {
  pcm.writeInt16LE(Math.round(20000 * Math.sin(index * Math.PI / 20)), index * 2)
}
const ready = '{"event":"ready"}'
const audio = (bytes: Buffer) => JSON.stringify({ event: 'audio', audio: bytes.toString('base64') })
const final = '{"event":"final","is_final":true,"reason":"TTS_STREAM_FINAL_REASON_CLOSED"}'
const responseBody = [ready, audio(pcm.subarray(0, 11111)), audio(pcm.subarray(11111)), final].join('\n')
const signal = AbortSignal.timeout(5000)

function stream(input: string): Response {
  const bytes = Buffer.from(input)
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, 3))
      controller.enqueue(bytes.subarray(3, 12000))
      controller.enqueue(bytes.subarray(12000))
      controller.close()
    },
  }))
}

let ttsCalls = 0
const mockFetch: typeof fetch = async (url, options) => {
  ttsCalls++
  assert.equal(url, `https://voice.cn-beijing.volces.com/api/v3/text-to-speech/${DOUBAO_VOICE}/streaming`)
  assert.equal(options?.method, 'POST')
  assert.equal(options.redirect, 'error')
  const headers = new Headers(options.headers)
  assert.equal(headers.get('X-Api-Key'), 'fixture-key')
  assert.match(headers.get('X-Request-Id') ?? '', /^[0-9a-f-]{36}$/)
  const body = JSON.parse(options.body as string) as { text: string }
  if (body.text === '模拟语音准备失败。') return new Response(null, { status: 503 })
  assert.deepEqual(body, {
    text: '你好，我是椰椰！',
    model_id: DOUBAO_MODEL,
    language_code: 'zh',
    output_format: { format: 'pcm', sample_rate: 16000 },
    voice_settings: { speed: 1, volume: 1, pitch: 0 },
    enable_subtitle: false,
  })
  return stream(responseBody)
}
const tts = new DoubaoTtsClient('fixture-key', undefined, undefined, mockFetch)
const chat = new ChatService('https://unused.invalid', 'fixture', 'fixture')
let textCalls = 0
chat.reply = async () => { textCalls++; return '离线普通文本。' }
const agent = new ProductionChatAgent(chat, { voiceTts: tts })

const pipeName = process.argv[2]
if (pipeName) {
  assert.match(pipeName, /^synthetic-voice-[0-9a-f]{32}$/)
  chat.completeStructured = async (system, user) => {
    assert.equal(system, VOICE_REPLY_INTENT_PROMPT)
    const content = JSON.parse(user) as string
    return content.startsWith('用语音') ? 'VOICE' : 'TEXT'
  }
  chat.reply = async (_context, question, request) => {
    textCalls++
    if (request.responseMode !== 'VOICE') return '离线普通文本。'
    return question.text.includes('准备失败') ? '模拟语音准备失败。' : '你好，我是椰椰！'
  }
  const completeVoice = agent.completeVoice.bind(agent)
  agent.completeVoice = async (request) => {
    const command = await completeVoice(request)
    return command && request.messageId === '509'
      ? { ...command, conversationId: '654321@chatroom' }
      : command
  }
  const observeAck = agent.observeOutboundDelivery.bind(agent)
  agent.observeOutboundDelivery = (ack) => ack.requestMessageId === '513'
    ? { accepted: false, reason: 'UNKNOWN_OUTBOUND' }
    : observeAck(ack)
  const server = new ProductionAgentTransportServer({ pipeName, agent })
  await server.start()
  console.log('SYNTHETIC_VOICE_READY')
  await new Promise<void>((resolve) => { process.stdin.once('data', () => resolve()); process.stdin.once('end', resolve) })
  process.stdin.destroy()
  await server.stop()
  assert.equal(ttsCalls, 8)
  assert.equal(textCalls, 7)
  console.log('SYNTHETIC_VOICE_PIPE=PASS')
} else {
  assert.deepEqual(await tts.synthesize('你好，我是椰椰！', signal), pcm)
  const invalid = [
    [ready, audio(pcm)].join('\n'),
    [ready, audio(pcm), '{"event":"error","message":"private"}'].join('\n'),
    [ready, '{"event":"audio","audio":"a?"}', final].join('\n'),
    [ready, audio(pcm.subarray(0, pcm.length - 1)), final].join('\n'),
    [audio(pcm), final].join('\n'),
    [ready, audio(pcm), '{"event":"final","is_final":false,"reason":"TTS_STREAM_FINAL_REASON_CLOSED"}'].join('\n'),
  ]
  for (const body of invalid) {
    const client = new DoubaoTtsClient('fixture', undefined, undefined, async () => stream(body))
    await assert.rejects(client.synthesize('音频错误', signal), /^Error: (TTS|VOICE)_/)
  }
  const httpError = new DoubaoTtsClient('fixture', undefined, undefined, async () => new Response(null, { status: 403 }))
  await assert.rejects(httpError.synthesize('出错', signal), /TTS_HTTP_403/)
  const cut = new DoubaoTtsClient('fixture', undefined, undefined, async () => new Response(new ReadableStream({
    pull(controller) { controller.error(new Error('mock disconnect')) },
  })))
  await assert.rejects(cut.synthesize('断流', signal), (error: unknown) =>
    error instanceof DoubaoTtsError && error.stage === 'RESPONSE_PARSE' &&
    error.httpStatus === 200 && error.cause instanceof Error && error.cause.message === 'mock disconnect')

  assert.throws(() => validateVoicePcm(pcm, 24000), /VOICE_PCM_INVALID/)
  assert.throws(() => validateVoicePcm(Buffer.alloc(0)), /VOICE_PCM_INVALID/)
  assert.throws(() => validateVoicePcm(Buffer.alloc(639)), /VOICE_PCM_INVALID/)
  assert.throws(() => validateVoicePcm(Buffer.alloc(31998)), /VOICE_DURATION_OUT_OF_RANGE/)
  assert.throws(() => validateVoicePcm(Buffer.alloc(1920000)), /VOICE_DURATION_OUT_OF_RANGE/)
  const encoded = await encodeVoiceSilk(pcm)
  assert.equal(encoded.durationMs, 1020)
  assert.equal(validateVoiceSilk(encoded.silk), 1020)
  assert.throws(() => validateVoiceSilk(encoded.silk.subarray(0, -1)), /VOICE_SILK_/)
  assert.throws(() => validateVoiceSilk(Buffer.concat([encoded.silk, Buffer.from([255, 255])])), /VOICE_SILK_/)
  const decoded = await decode(encoded.silk, 16000)
  assert.equal(decoded.data.length, 32640)
  const samples = Buffer.from(decoded.data)
  const rms = Math.sqrt(Array.from({ length: 16000 }, (_, i) => samples.readInt16LE(i * 2) ** 2)
    .reduce((sum, point) => sum + point, 0) / 16000)
  assert(rms > 1000)

  const commandText = '@椰椰 /语音 你好，我是椰椰！'
  const inbound: RawHookMessage = {
    msgId: '501', type: 1, timestamp: Date.now(), from: '123@chatroom', wxid: 'synthetic-member',
    content: commandText, conversationType: 'GROUP', conversationId: '123@chatroom', senderId: 'synthetic-member',
    signature: 'synthetic-member', requesterId: 'synthetic-member', requesterSource: 'Signature', requesterRole: 'MEMBER', ownerConfigured: false,
    isMentioned: false, explicitlyAddressed: true, activationSource: 'TEXT_MENTION',
    userContentSpan: { start: 0, length: commandText.length }, groupVoiceAuthorized: true,
  }
  const result = await runRawAgentPipeline(inbound, agent)
  assert.equal(result.status, 'AGENT_RESULT')
  if (result.status !== 'AGENT_RESULT' || !result.outboundCommand?.voiceSilk) throw new Error('voice command missing')
  const outbound = result.outboundCommand
  assert.equal(outbound.text, '')
  assert.equal(validateVoiceSilk(Buffer.from(outbound.voiceSilk!, 'base64')), 1020)
  const ack = { ...outbound, contentSha256: outbound.contentSha256, errorCode: '' }
  assert.equal(agent.observeOutboundDelivery({ ...ack, status: 'SENT' }).accepted, false)
  assert.equal(agent.observeOutboundDelivery({ ...ack, contentSha256: '0'.repeat(64), status: 'DISPATCHED' }).accepted, false)
  assert.deepEqual(agent.observeOutboundDelivery({ ...ack, status: 'DISPATCHED' }),
    { accepted: true, reason: 'DISPATCH_CONFIRMED' })
  assert.equal(agent.observeOutboundDelivery({ ...ack, status: 'DISPATCHED' }).accepted, false)
  const commaText = '@椰椰 /语音，你好，我是椰椰！'
  const comma = await runRawAgentPipeline({ ...inbound, msgId: '502', content: commaText,
    userContentSpan: { start: 0, length: commaText.length } }, agent)
  assert(comma.status === 'AGENT_RESULT' && comma.outboundCommand?.voiceSilk)

  const voiceDisabledAgent = new ProductionChatAgent(chat)
  const disabled = await runRawAgentPipeline({ ...inbound, msgId: '503' }, voiceDisabledAgent)
  assert(disabled.status === 'AGENT_RESULT' && !disabled.outboundCommand)
  await runRawAgentPipeline({ ...inbound, msgId: '504', groupVoiceAuthorized: false }, agent)
  assert.equal(textCalls, 1)
  assert.equal(ttsCalls, 3)
  console.log('DOUBAO_TTS_OFFLINE=PASS')
}
