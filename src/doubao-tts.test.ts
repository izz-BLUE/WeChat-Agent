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
  assert.equal(ttsCalls, 10)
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
  assert.throws(() => validateVoicePcm(Buffer.alloc(638)), /VOICE_DURATION_OUT_OF_RANGE/)
  assert.throws(() => validateVoicePcm(Buffer.alloc(1920000)), /VOICE_DURATION_OUT_OF_RANGE/)
  // Short valid speech PCM (e.g. 2-char "你好" -> ~640ms) must pass PCM validation and pad with trailing silence to 1000ms SILK.
  {
    const shortPcm = Buffer.alloc(20480) // 640 ms at 16kHz 16-bit mono
    for (let index = 0; index < shortPcm.length / 2; index++) {
      shortPcm.writeInt16LE(Math.round(16000 * Math.sin(index * Math.PI / 20)), index * 2)
    }
    assert.equal(validateVoicePcm(shortPcm), 640)
    const shortEncoded = await encodeVoiceSilk(shortPcm)
    assert.equal(shortEncoded.durationMs, 1000)
    assert.equal(validateVoiceSilk(shortEncoded.silk), 1000)
    const shortDecoded = await decode(shortEncoded.silk, 16000)
    assert.equal(shortDecoded.data.length, 32000)
    const shortSamples = Buffer.from(shortDecoded.data)
    const speechRms = Math.sqrt(Array.from({ length: 10240 }, (_, i) => shortSamples.readInt16LE(i * 2) ** 2)
      .reduce((sum, point) => sum + point, 0) / 10240)
    assert(speechRms > 1000)
  }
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

  // VOICE-01 regressions: native/hand-typed/mixed mentions, 99/100/101 rune boundaries,
  // prefix-similar member names, and exact TTS text parity with Runtime authorization.
  {
    const spokenTexts: string[] = []
    const captureFetch: typeof fetch = async (_url, options) => {
      const body = JSON.parse(options?.body as string) as { text: string }
      spokenTexts.push(body.text)
      return stream(responseBody)
    }
    const captureTts = new DoubaoTtsClient('fixture-key', undefined, undefined, captureFetch)
    const voiceChat = new ChatService('https://unused.invalid', 'fixture', 'fixture')
    let voiceFallbackTextCalls = 0
    voiceChat.reply = async () => { voiceFallbackTextCalls++; return '普通回复。' }
    const voiceAgent = new ProductionChatAgent(voiceChat, { voiceTts: captureTts })
    let voiceMsgId = 600

    async function runVoiceCase(content: string, options: {
      nativeSpans?: Array<{ start: number; length: number }>
      isMentioned?: boolean
      activationSource?: 'NATIVE_MENTION' | 'TEXT_MENTION'
      botMentionSpans?: RawHookMessage['botMentionSpans']
    } = {}) {
      const prefix = 'synthetic-member:\n'
      const rawContent = prefix + content
      const spans = options.nativeSpans?.map((s) => ({ start: prefix.length + s.start, length: s.length }))
      const isNative = options.isMentioned ?? (spans !== undefined && spans.length > 0)
      const msg: RawHookMessage = {
        msgId: String(++voiceMsgId), type: 1, timestamp: Date.now(), from: '123@chatroom', wxid: 'synthetic-member',
        content: rawContent, conversationType: 'GROUP', conversationId: '123@chatroom', senderId: 'synthetic-member',
        signature: 'synthetic-member', requesterId: 'synthetic-member', requesterSource: 'Signature',
        requesterRole: 'MEMBER', ownerConfigured: false,
        isMentioned: isNative, explicitlyAddressed: true,
        activationSource: options.activationSource ?? (isNative ? 'NATIVE_MENTION' : 'TEXT_MENTION'),
        botMentionSpans: options.botMentionSpans !== undefined ? options.botMentionSpans : (spans ?? []),
        userContentSpan: { start: prefix.length, length: content.length },
        groupVoiceAuthorized: true,
      }
      const before = spokenTexts.length
      const res = await runRawAgentPipeline(msg, voiceAgent)
      return {
        res,
        spoken: spokenTexts.length > before ? spokenTexts[spokenTexts.length - 1] : null,
      }
    }

    const nativeToken = '@椰椰\u2005'
    // 1. Native @ at start, middle, end
    {
      const c1 = `@椰椰\u2005 /语音 你好`
      const r1 = await runVoiceCase(c1, { nativeSpans: [{ start: 0, length: nativeToken.length }] })
      assert.equal(r1.spoken, '你好', 'native prefix voice text mismatch')

      const c2 = `/语音 你好 @椰椰\u2005 世界`
      const r2 = await runVoiceCase(c2, { nativeSpans: [{ start: c2.indexOf(nativeToken), length: nativeToken.length }] })
      assert.equal(r2.spoken, '你好  世界', 'native middle voice text mismatch')

      const c3 = `/语音 你好 @椰椰\u2005`
      const r3 = await runVoiceCase(c3, { nativeSpans: [{ start: c3.indexOf(nativeToken), length: nativeToken.length }] })
      assert.equal(r3.spoken, '你好', 'native suffix voice text mismatch')
    }

    // 2. Hand-typed @ at start, middle, end
    {
      const r1 = await runVoiceCase('@椰椰 /语音 你好')
      assert.equal(r1.spoken, '你好', 'hand-typed prefix voice text mismatch')
      assert.equal(r1.res.status === 'AGENT_RESULT' && r1.res.request.mentionState, 'NOT_MENTIONED')

      const r2 = await runVoiceCase('/语音 你好 @椰椰 世界')
      assert.equal(r2.spoken, '你好  世界', 'hand-typed middle voice text mismatch')

      const r3 = await runVoiceCase('/语音 你好 @椰椰')
      assert.equal(r3.spoken, '你好', 'hand-typed suffix voice text mismatch')
    }

    // 3. Mixed native + hand-typed @
    {
      const c1 = `@椰椰\u2005 /语音 你好 @椰椰`
      const r1 = await runVoiceCase(c1, { nativeSpans: [{ start: 0, length: nativeToken.length }] })
      assert.equal(r1.spoken, '你好', 'mixed native-prefix + hand-suffix voice text mismatch')

      const c2 = `@椰椰 /语音 你好 @椰椰\u2005`
      const r2 = await runVoiceCase(c2, { nativeSpans: [{ start: c2.indexOf(nativeToken), length: nativeToken.length }] })
      assert.equal(r2.spoken, '你好', 'mixed hand-prefix + native-suffix voice text mismatch')

      const c3 = `/语音 @椰椰\u2005 你好 @椰椰`
      const r3 = await runVoiceCase(c3, { nativeSpans: [{ start: c3.indexOf(nativeToken), length: nativeToken.length }] })
      assert.equal(r3.spoken, '你好', 'mixed native-middle + hand-suffix voice text mismatch')
    }

    // 4. 99 / 100 / 101 Unicode code points with trailing hand-typed @椰椰
    {
      const text99 = '😀'.repeat(99)
      const r99 = await runVoiceCase(`/语音 ${text99} @椰椰`)
      assert.equal(r99.spoken, text99, '99-codepoint trailing hand-typed @ failed')

      const text100 = '𠮷'.repeat(100)
      const r100 = await runVoiceCase(`/语音 ${text100} @椰椰`)
      assert.equal(r100.spoken, text100, '100-codepoint trailing hand-typed @ failed')

      const text101 = '😀'.repeat(101)
      const r101 = await runVoiceCase(`/语音 ${text101} @椰椰`)
      assert.equal(r101.spoken, null, '101-codepoint text should be rejected by TTS length limit')
      assert(r101.res.status === 'AGENT_RESULT' && !r101.res.outboundCommand)
    }

    // 5. Prefix-similar group member names must NEVER be stripped
    {
      const r1 = await runVoiceCase('@椰椰 /语音 你好 @椰椰奶 @张三')
      assert.equal(r1.spoken, '你好 @椰椰奶 @张三', 'prefix-similar member name was stripped')

      const c2 = '@椰椰\u2005 /语音 你好 @椰椰子 @椰椰123 @椰椰𠮷'
      const r2 = await runVoiceCase(c2, { nativeSpans: [{ start: 0, length: nativeToken.length }] })
      assert.equal(r2.spoken, '你好 @椰椰子 @椰椰123 @椰椰𠮷', 'prefix-similar member name with native mention was stripped')

      const callsBefore = voiceFallbackTextCalls
      const r3 = await runVoiceCase('@椰椰奶 /语音 你好 @椰椰')
      assert.equal(r3.spoken, null, 'message starting with @椰椰奶 should not become /语音 command')
      assert.equal(voiceFallbackTextCalls, callsBefore + 1, 'non-command message starting with @椰椰奶 should fall through to chat')
    }

    // 6. Native @椰椰\u2005 without valid native span must NOT be stripped as hand-typed mention
    {
      const rInvalid = await runVoiceCase('/语音 你好 @椰椰\u2005', {
        isMentioned: true,
        activationSource: 'NATIVE_MENTION',
        botMentionSpans: [{ start: 0, length: 9999 }], // invalid span -> trust=INVALID
      })
      assert.equal(rInvalid.spoken, null, 'invalid native mention span should not produce trusted voice command')
    }

    // 7. Short utterance ("/语音 你好 @椰椰\u2005") whose TTS audio is < 1000ms must succeed as 1000ms SILK
    {
      const shortAudioPcm = Buffer.alloc(20480) // 640 ms
      for (let i = 0; i < shortAudioPcm.length / 2; i++) {
        shortAudioPcm.writeInt16LE(Math.round(14000 * Math.sin(i * Math.PI / 20)), i * 2)
      }
      const shortResponseBody = [ready, audio(shortAudioPcm), final].join('\n')
      let capturedShortText: string | null = null
      const shortTts = new DoubaoTtsClient('fixture-key', undefined, undefined, async (_u, opts) => {
        capturedShortText = (JSON.parse(opts?.body as string) as { text: string }).text
        return stream(shortResponseBody)
      })
      const shortAgent = new ProductionChatAgent(voiceChat, { voiceTts: shortTts })
      const body = '/语音 你好 @椰椰\u2005'
      const prefix = 'owner-sig:\n'
      const rawContent = prefix + body
      const shortMsg: RawHookMessage = {
        msgId: String(++voiceMsgId), type: 1, timestamp: Date.now(), from: '123@chatroom', wxid: 'owner-sig',
        content: rawContent, conversationType: 'GROUP', conversationId: '123@chatroom', senderId: 'owner-sig',
        signature: 'owner-sig', requesterId: 'owner-sig', requesterSource: 'Signature',
        requesterRole: 'OWNER', ownerConfigured: true,
        isMentioned: true, explicitlyAddressed: true, activationSource: 'NATIVE_MENTION',
        botMentionSpans: [{ start: rawContent.indexOf(nativeToken), length: nativeToken.length }],
        userContentSpan: { start: prefix.length, length: body.length },
        groupVoiceAuthorized: true,
      }
      const shortRes = await runRawAgentPipeline(shortMsg, shortAgent)
      assert.equal(capturedShortText, '你好')
      assert.equal(shortRes.status, 'AGENT_RESULT')
      assert(shortRes.status === 'AGENT_RESULT' && shortRes.outboundCommand?.voiceSilk,
        'short utterance /语音 你好 @椰椰 must produce valid 1000ms SILK outbound instead of NO_REPLY')
      assert.equal(validateVoiceSilk(Buffer.from(shortRes.outboundCommand.voiceSilk, 'base64')), 1000)
    }
  }
  console.log('DOUBAO_TTS_OFFLINE=PASS')
}
