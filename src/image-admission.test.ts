import { strict as assert } from 'node:assert'
import { connect } from 'node:net'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { config } from './config.js'
import { decodeAgentImage, MAX_AGENT_IMAGE_BYTES, MAX_INBOUND_FRAME_BYTES, MEDIA_INBOUND_KIND, type AgentImageInput } from './agent-image-input.js'
import { runRawAgentPipeline, runRawMediaAgentPipeline, toAgentRequest, type AgentExecutor, type AgentRequest } from './agent-adapter.js'
import { normalizeRawHookMessage, type RawHookMessage } from './message-contract.js'
import { ChatService, type ChatRequestContext } from './chat.js'
import { ProductionChatAgent } from './production-agent-receiver.js'
import { ProductionAgentTransportServer } from './production-agent-transport.js'
import type { MemoryService } from './memory-service.js'

const originalFetch = globalThis.fetch
const originalEnabled = config.imageAdmissionEnabled
const originalModel = config.openAiImageModel
const originalLog = console.log
const originalError = console.error
const logs: string[] = []
console.log = (...values: unknown[]) => { logs.push(values.join(' ')) }
console.error = (...values: unknown[]) => { logs.push(values.join(' ')) }
config.imageAdmissionEnabled = true
config.openAiImageModel = 'synthetic-vision'
const bytes = Buffer.from([0xff, 0xd8, 0xff, 0x73, 0x79, 0x6e, 0x74, 0x68])
const wire = { kind: 'IMAGE', mime: 'image/jpeg', bytesBase64: bytes.toString('base64'), senderRelation: 'CURRENT_REQUESTER' }
const image: AgentImageInput = { kind: 'IMAGE', mime: 'image/jpeg', bytes, senderRelation: 'CURRENT_REQUESTER' }
let count = 0
let failed = 0
async function test(name: string, body: () => unknown | Promise<unknown>): Promise<void> {
  count++
  try { await body(); originalLog(`[IMAGE_ADMISSION_CASE] name=${name} result=PASS`) }
  catch (error) { failed++; originalLog(`[IMAGE_ADMISSION_CASE] name=${name} result=FAIL detail=${error instanceof Error ? error.message : 'exception'}`) }
}
function raw(overrides: Partial<RawHookMessage> = {}): RawHookMessage {
  const content = 'synthetic-sender:\n@椰椰\u2005这张图是什么？'
  return { msgId: randomUUID(), type: 1, timestamp: Date.now(), from: 'synthetic-room@chatroom', wxid: 'unused',
    signature: 'synthetic-sender', content, conversationType: 'GROUP', conversationId: 'synthetic-room@chatroom',
    senderId: 'synthetic-sender', requesterId: 'synthetic-sender', requesterSource: 'Signature', requesterRole: 'MEMBER',
    ownerConfigured: false, isMentioned: true, userContentSpan: { start: 18, length: content.length - 18 },
    botMentionSpans: [{ start: 18, length: 4 }], ...overrides }
}
function request(): AgentRequest {
  const normalized = normalizeRawHookMessage(raw())
  assert.equal(normalized.status, 'VALID')
  if (normalized.status !== 'VALID') throw new Error('invalid fixture')
  return toAgentRequest(normalized.message)
}
function handTypedRaw(overrides: Partial<RawHookMessage> = {}): RawHookMessage {
  const content = 'synthetic-sender:\n@椰椰 这张图是什么？'
  return raw({ content, isMentioned: false, explicitlyAddressed: true, activationSource: 'TEXT_MENTION',
    botMentionSpans: [], userContentSpan: { start: 18, length: content.length - 18 }, ...overrides })
}
const chatRequest: ChatRequestContext = { botDisplayName: '椰椰', conversationType: 'GROUP', mention: 'MENTIONED', requesterRole: 'MEMBER', ownerConfigured: false, memoryMutationThisTurn: 'NONE' }
const question = { senderId: 'synthetic-sender', senderName: 'MEMBER_1', text: '这张图是什么？', timestamp: Date.now() }
const chat = new ChatService('https://synthetic.invalid', 'synthetic-key', 'synthetic-text')
const bodies: any[] = []
let replies: string[] = []
function mockProvider(values: string[] = ['图中是一只猫。']): void {
  bodies.length = 0
  replies = [...values]
  globalThis.fetch = (async (_url, init) => {
    bodies.push(JSON.parse(init?.body as string))
    return new Response(JSON.stringify({ choices: [{ message: { content: replies.shift() ?? '图中是一只猫。' } }] }), { status: 200 })
  }) as typeof fetch
}
async function reply(media?: AgentImageInput, overrides: Partial<ChatRequestContext> = {}): Promise<string> {
  return chat.reply([], question, { ...chatRequest, ...overrides }, [], undefined, 'synthetic-message', undefined, undefined, media)
}
function assertMultimodal(body: any): void {
  assert.equal(body.model, 'synthetic-vision')
  assert.equal(typeof body.messages[0].content, 'string')
  assert.equal(body.messages[0].content.includes(wire.bytesBase64), false)
  assert(body.messages[0].content.includes('media.senderRelation=CURRENT_REQUESTER'))
  assert(body.messages[0].content.includes('图片由当前请求者本人发送'))
  assert.equal(body.messages[1].content.length, 2)
  for (const identity of ['synthetic-sender', 'synthetic-room@chatroom', 'unused']) assert.equal(JSON.stringify(body.messages).includes(identity), false)
  assert.equal(body.messages[1].content[0].type, 'text')
  assert.equal(body.messages[1].content[1].image_url.url, `data:image/jpeg;base64,${wire.bytesBase64}`)
}
try {
  await test('capability defaults disabled and image model has no text fallback', () => {
    const env = { ...process.env }; delete env.WECHAT_IMAGE_ADMISSION_ENABLED; delete env.OPENAI_IMAGE_MODEL
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', "import {config} from './dist/config.js'; if(config.imageAdmissionEnabled || config.openAiImageModel) process.exit(1)"], { env: { ...env, DOTENV_CONFIG_PATH: '__synthetic_missing_env__' } })
    assert.equal(child.status, 0)
  })
  for (const [mime, payload] of [
    ['image/jpeg', bytes], ['image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10])],
    ['image/webp', Buffer.from('RIFF1234WEBP')],
  ] as const) await test(`${mime} magic accepted`, () => {
    const decoded = decodeAgentImage({ ...wire, mime, bytesBase64: payload.toString('base64') })
    assert.deepEqual(decoded.bytes, payload); decoded.bytes.fill(0)
  })
  for (const encoded of ['', '%%%=', ' /9j/', '/9j/\n', '/9j', 'AAAA====', '/9j_','/9j/====', 'Zh=='])
    await test('strict base64 rejects malformed or noncanonical encoding', () => assert.throws(() => decodeAgentImage({ ...wire, bytesBase64: encoded })))
  await test('MIME allowlist and magic mismatch fail closed', () => {
    for (const mime of ['image/gif', 'image/svg+xml', 'unknown', 'image/png', 'image/webp']) assert.throws(() => decodeAgentImage({ ...wire, mime }))
    assert.throws(() => decodeAgentImage({ ...wire, path: 'synthetic-path' }))
  })
  await test('sender relation is an exact runtime enum, never a wire string or identity', () => {
    for (const senderRelation of ['OTHER_MEMBER ', 'other_member', 'OWNER', 'ASSISTANT', 'UNKNOWN', 'current_requester', 'CURRENT_REQUESTER ', undefined, 'synthetic-sender']) {
      assert.throws(() => decodeAgentImage({ ...wire, senderRelation }))
    }
    assert.throws(() => decodeAgentImage([wire, wire]))
  })
  await test('2 MiB succeeds and larger decoded size is refused before allocation', () => {
    const large = Buffer.alloc(MAX_AGENT_IMAGE_BYTES, 1); bytes.copy(large)
    const valid = decodeAgentImage({ ...wire, bytesBase64: large.toString('base64') }); valid.bytes.fill(0)
    assert.throws(() => decodeAgentImage({ ...wire, bytesBase64: Buffer.concat([large, Buffer.from([1])]).toString('base64') }))
  })
  for (const overrides of [{ conversationType: 'DIRECT' }, { type: 3 }, { type: 49 }, { isMentioned: false }, { isMentioned: null }, { requesterId: '' }, { senderId: 'other' }] as Partial<RawHookMessage>[])
    await test('only normalized GROUP Type1 existing mentioned admission reaches executor', async () => {
      let calls = 0
      await runRawMediaAgentPipeline(raw(overrides), wire, { complete: async () => { calls++; return '不应发生' } }).catch(() => undefined)
      assert.equal(calls, 0)
    })
  await test('media reaches AgentRequest once and is zeroed/removed after completion', async () => {
    let seen: AgentImageInput | undefined
    const result = await runRawMediaAgentPipeline(raw(), wire, { complete: async (r) => { seen = r.media; assert.deepEqual(r.media?.bytes, bytes); return '图中是一只猫。' } })
    assert.equal(result.status, 'AGENT_RESULT'); assert(seen); assert(seen.bytes.every((b) => b === 0))
    if (result.status === 'AGENT_RESULT') { assert.equal(result.request.media, undefined); assert.equal('media' in (result.outboundCommand ?? {}), false) }
  })
  await test('executor exception still clears current image', async () => {
    let seen: AgentImageInput | undefined
    const result = await runRawMediaAgentPipeline(raw(), wire, { complete: async (r) => { seen = r.media; throw new Error('synthetic') } })
    assert(seen?.bytes.every((b) => b === 0)); assert.equal(result.status, 'AGENT_RESULT')
  })
  await test('ordinary adapter request shape contains no media', async () => {
    await runRawAgentPipeline(raw(), { complete: async (r) => { assert.equal('media' in r, false); return '你好' } })
  })
  await test('text final provider content and model unchanged', async () => {
    mockProvider(); await reply(); assert.equal(bodies[0].model, 'synthetic-text'); assert.equal(typeof bodies[0].messages[1].content, 'string')
  })
  await test('image provider content is an array and uses explicit vision model', async () => {
    mockProvider(); await reply(image); assert.equal(bodies.length, 1); assertMultimodal(bodies[0])
  })
  await test('OTHER_MEMBER survives decoding and media pipeline without changing requester identity', async () => {
    const decoded = decodeAgentImage({ ...wire, senderRelation: 'OTHER_MEMBER' })
    assert.equal(decoded.senderRelation, 'OTHER_MEMBER'); decoded.bytes.fill(0)
    let calls = 0
    await runRawMediaAgentPipeline(raw(), { ...wire, senderRelation: 'OTHER_MEMBER' }, { complete: async (r) => {
      calls++; assert.equal(r.media?.senderRelation, 'OTHER_MEMBER'); assert.equal(r.requesterId, 'synthetic-sender'); return '图里是猫。'
    } })
    assert.equal(calls, 1)
  })
  for (const senderRelation of ['CURRENT_REQUESTER', 'OTHER_MEMBER'] as const)
    await test(`hand-typed address carries ${senderRelation} image through provider and SENT ACK`, async () => {
      mockProvider()
      const agent = new ProductionChatAgent(chat)
      const result = await runRawMediaAgentPipeline(handTypedRaw(), { ...wire, senderRelation }, agent)
      assert.equal(result.status, 'AGENT_RESULT')
      if (result.status === 'AGENT_RESULT') {
        assert.equal(result.request.mentionState, 'NOT_MENTIONED')
        assert.equal(result.request.explicitlyAddressed, true)
        assert.equal(result.request.botMentionSpans?.spans.length, 0)
        assert(result.outboundCommand)
        assert.equal(agent.observeOutboundDelivery({ ...result.outboundCommand, status: 'SENT', errorCode: '' }).accepted, true)
      }
      assert.equal(bodies.length, 1)
      assert.equal(bodies[0].model, 'synthetic-vision')
      assert(bodies[0].messages[0].content.includes(`media.senderRelation=${senderRelation}`))
      assert.equal(bodies[0].messages[1].content[1].type, 'image_url')
    })
  await test('hand-typed address clarifies selection failures without provider and commits SENT once', async () => {
    for (const imageAssociationStatus of ['AMBIGUOUS', 'UNAVAILABLE', 'UNSUPPORTED_REFERENCE'] as const) {
      mockProvider()
      const agent = new ProductionChatAgent(chat)
      const result = await runRawAgentPipeline(handTypedRaw({ imageAssociationStatus }), agent)
      assert.equal(result.status, 'AGENT_RESULT')
      if (result.status === 'AGENT_RESULT') {
        assert(result.outboundCommand)
        const ack = { ...result.outboundCommand, status: 'SENT' as const, errorCode: '' }
        assert.equal(agent.observeOutboundDelivery(ack).accepted, true)
        assert.equal(agent.observeOutboundDelivery(ack).reason, 'DUPLICATE_ACK')
      }
      assert.equal(bodies.length, 0)
    }
  })
  await test('OTHER_MEMBER provider and repair requests never attribute picture to requester', async () => {
    mockProvider(['<tool_call><invoke>secret</invoke></tool_call>', '图中是一只猫。'])
    await reply({ ...image, senderRelation: 'OTHER_MEMBER' })
    assert.equal(bodies.length, 2)
    for (const body of bodies) {
      assert.equal(body.model, 'synthetic-vision')
      assert(body.messages[0].content.includes('media.senderRelation=OTHER_MEMBER'))
      assert(body.messages[0].content.includes('图片由同群的另一位成员发送'))
      assert.equal(body.messages[0].content.includes('图片由当前请求者本人发送'), false)
      assert.equal(body.messages[1].content[1].type, 'image_url')
    }
  })
  for (const imageAssociationStatus of ['AMBIGUOUS', 'UNAVAILABLE', 'UNSUPPORTED_REFERENCE'] as const)
    await test(`${imageAssociationStatus} gives a deterministic clarification without provider calls`, async () => {
      mockProvider()
      const agent = new ProductionChatAgent(chat)
      const result = await runRawAgentPipeline(raw({ imageAssociationStatus }), agent)
      assert.equal(result.status, 'AGENT_RESULT')
      if (result.status === 'AGENT_RESULT') {
        assert(result.outboundCommand?.text.includes(imageAssociationStatus === 'AMBIGUOUS' ? '你指的是哪张图片' : imageAssociationStatus === 'UNAVAILABLE' ? '没有可用的图片' : '无法读取这条图片引用'))
        const command = result.outboundCommand!
        const ack = { ...command, status: 'SENT' as const, errorCode: '' }
        assert.equal(agent.observeOutboundDelivery(ack).accepted, true)
        assert.equal(agent.observeOutboundDelivery(ack).reason, 'DUPLICATE_ACK')
      }
      assert.equal(bodies.length, 0)
      await assert.rejects(() => runRawMediaAgentPipeline(raw({ imageAssociationStatus }), wire, { complete: async () => 'must not run' }))
    })
  await test('selection status is closed, active GROUP only, and never recovered from message text', () => {
    for (const overrides of [
      { imageAssociationStatus: 'GUESS' }, { imageAssociationStatus: null },
      { imageAssociationStatus: 'AMBIGUOUS', isMentioned: false },
      { imageAssociationStatus: 'AMBIGUOUS', conversationType: 'DIRECT' },
    ]) assert.equal(normalizeRawHookMessage(raw(overrides as Partial<RawHookMessage>)).status, 'INVALID')
    assert.equal(request().metadata.imageAssociationStatus, undefined)
  })
  await test('provider control repair retains same image', async () => {
    mockProvider(['<tool_call><invoke>secret</invoke></tool_call>', '图中是一只猫。']); await reply(image)
    assert.equal(bodies.length, 2); bodies.forEach(assertMultimodal)
  })
  await test('answer guard regeneration retains same image', async () => {
    mockProvider(['我已经帮你保存好了。', '图中是一只猫。']); await reply(image)
    assert.equal(bodies.length, 2); bodies.forEach(assertMultimodal)
  })
  await test('structured planner/memory API always remains text-only', async () => {
    mockProvider(['{"ok":true}']); await chat.completeStructured('synthetic structured system', 'synthetic structured user')
    assert.equal(bodies[0].model, 'synthetic-text'); assert.equal(typeof bodies[0].messages[1].content, 'string'); assert.equal(JSON.stringify(bodies).includes('data:image'), false)
  })
  for (const mode of ['DISABLED', 'MISSING_MODEL'] as const) await test(`${mode} rejects before any provider or side effect`, async () => {
    mockProvider(); const oldEnabled = config.imageAdmissionEnabled; const oldModel = config.openAiImageModel
    if (mode === 'DISABLED') config.imageAdmissionEnabled = false; else config.openAiImageModel = ''
    try {
      await assert.rejects(() => reply(image)); await assert.rejects(() => new ProductionChatAgent(chat).complete({ ...request(), media: image }))
      await assert.rejects(() => runRawMediaAgentPipeline(raw(), wire, { complete: async () => { throw new Error('must not run') } }))
      assert.equal(bodies.length, 0)
    } finally { config.imageAdmissionEnabled = oldEnabled; config.openAiImageModel = oldModel }
  })
  for (const overrides of [{ surface: 'OWNER_CHAT' }, { ownerAliasWake: true }, { conversationType: 'DIRECT' }, { mention: 'NOT_MENTIONED' }] as Partial<ChatRequestContext>[])
    await test('Owner Chat, alias wake, DIRECT and passive cannot carry media', async () => { mockProvider(); await assert.rejects(() => reply(image, overrides)); assert.equal(bodies.length, 0) })
  await test('production memory/search/background/context callers see text-only request', async () => {
    mockProvider()
    const seen: unknown[] = []
    const memory = { isEnabled: true, tryHandleExplicit: async (v: unknown) => { seen.push(v); return { handled: false } },
      observeHumanMessage: (v: unknown) => { seen.push(v) }, retrieveForChat: async (v: unknown) => { seen.push(v); return [] },
      reportUntrustedUserContentSpan: () => undefined,
    } as unknown as MemoryService
    const agent = new ProductionChatAgent(chat, { memory, webSearchPlanner: {
      plan: async (...values: unknown[]) => { seen.push(values); return { result: 'PASS', decision: { action: 'DIRECT', reason: 'NO_SEARCH_NEEDED' } } as any },
    } })
    const result = await runRawMediaAgentPipeline(raw(), wire, agent)
    assert.equal(result.status, 'AGENT_RESULT'); assert(seen.length >= 3)
    const rendered = JSON.stringify(seen); assert.equal(rendered.includes('bytesBase64'), false); assert.equal(rendered.includes('"media"'), false)
    assert.equal(rendered.includes(wire.bytesBase64), false); assert.equal(rendered.includes('data:image'), false)
    assertMultimodal(bodies.at(-1))
    assert.equal(JSON.stringify(agent).includes(wire.bytesBase64), false)
  })
  await test('reflected image provider errors are never exposed in diagnostics', async () => {
    globalThis.fetch = (async () => new Response(`data:image/jpeg;base64,${wire.bytesBase64}`, { status: 400 })) as typeof fetch
    await assert.rejects(() => reply(image), /IMAGE_PROVIDER_ERROR/)
  })

  // Real isolated named pipe tests; no production Agent or WeChat lifecycle action.
  let modelCalls = 0
  const executor: AgentExecutor = { complete: async (r) => { modelCalls++; return r.media ? '图中是一只猫。' : '普通文本回复' } }
  const server = new ProductionAgentTransportServer({ pipeName: `synthetic-image-admission-${randomUUID()}`, agent: executor })
  await server.start()
  async function send(value: unknown, fragment = false): Promise<any> {
    return new Promise((resolve, reject) => {
      const socket = connect(server.endpoint); let response = ''
      const timer = setTimeout(() => { socket.destroy(); reject(new Error('synthetic pipe timeout')) }, 5000)
      socket.on('error', reject)
      socket.on('connect', () => { const line = JSON.stringify(value) + '\n'; if (fragment) { socket.write(line.slice(0, 17)); socket.write(line.slice(17)) } else socket.write(line) })
      socket.on('data', (chunk) => { response += chunk.toString(); if (response.includes('\n')) { clearTimeout(timer); socket.end(); resolve(JSON.parse(response.split('\n')[0]!)) } })
      socket.on('close', () => clearTimeout(timer))
    })
  }
  try {
    await test('fragmented new media envelope produces text-only outbound', async () => {
      const response = await send({ kind: MEDIA_INBOUND_KIND, message: raw(), media: wire }, true)
      assert.equal(response.kind, 'OUTBOUND_COMMAND'); assert.equal(typeof response.text, 'string'); assert.equal('media' in response, false)
    })
    await test('legacy text envelope response shape unchanged', async () => {
      const response = await send({ kind: 'INBOUND_MESSAGE', message: raw() }); assert.equal(response.kind, 'OUTBOUND_COMMAND')
      assert.deepEqual(Object.keys(response).sort(), ['kind', 'outboundId', 'requestMessageId', 'contentSha256', 'conversationType', 'conversationId', 'text'].sort())
    })
    for (const kind of ['INBOUND_MESSAGE', 'PASSIVE_CONTEXT_ONLY', 'OWNER_CHAT_REQUEST', 'UNKNOWN'])
      await test(`${kind} cannot smuggle media`, async () => {
        const before = modelCalls; const response = await send({ kind, message: raw({ isMentioned: false }), media: wire })
        assert.equal(response.kind, 'ERROR'); assert.equal(modelCalls, before)
      })
    await test('invalid media and nonmentioned envelopes return closed errors', async () => {
      const before = modelCalls
      for (const envelope of [{ kind: MEDIA_INBOUND_KIND, message: raw({ isMentioned: false }), media: wire },
        { kind: MEDIA_INBOUND_KIND, message: raw(), media: { ...wire, bytesBase64: 'not-base64' } }]) assert.equal((await send(envelope)).kind, 'ERROR')
      assert.equal(modelCalls, before)
    })
    await test('oversized unterminated UTF8 frame disconnects and next client works', async () => {
      const before = modelCalls
      await new Promise<void>((resolve, reject) => {
        const socket = connect(server.endpoint)
        const timer = setTimeout(() => { socket.destroy(); reject(new Error('frame rejection timeout')) }, 5000)
        socket.on('error', () => undefined)
        socket.on('connect', () => { for (let i = 0; i < 70; i++) socket.write('界'.repeat(22000)) })
        socket.on('close', () => { clearTimeout(timer); resolve() })
      })
      assert.equal(modelCalls, before)
      assert.equal((await send({ kind: 'INBOUND_MESSAGE', message: raw() })).kind, 'OUTBOUND_COMMAND')
      assert.equal(MAX_INBOUND_FRAME_BYTES, 4 * 1024 * 1024)
      assert.equal(JSON.stringify(server.entries).includes('bytesBase64'), false)
    })
  } finally { await server.stop() }
  await test('diagnostics contain no image payload, data URL or source path', () => {
    assert.equal(logs.some((line) => line.includes(wire.bytesBase64) || line.includes('data:image') || line.includes('synthetic-path')), false)
  })
} finally {
  globalThis.fetch = originalFetch; config.imageAdmissionEnabled = originalEnabled; config.openAiImageModel = originalModel
  console.log = originalLog; console.error = originalError
}
console.log(`IMAGE_ADMISSION_TESTS=${failed === 0 ? 'PASS' : 'FAIL'} cases=${count} failed=${failed}`)
if (failed) process.exitCode = 1
