import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { randomUUID } from 'node:crypto'
import { config } from './config.js'
import { ChatService } from './chat.js'
import { ProductionChatAgent } from './production-agent-receiver.js'
import { ProductionAgentTransportServer } from './production-agent-transport.js'
import { normalizeRawHookMessage, type RawHookMessage } from './message-contract.js'
import { runRawAgentPipeline, toAgentRequest } from './agent-adapter.js'
import { RequestDeadline } from './request-deadline.js'
import { ImageIntentPlanner, IMAGE_INTENT_SYSTEM_PROMPT, GROUP_IMAGE_INTENT_SYSTEM_PROMPT,
  parseImageIntentDecision, parseImageIntentRequest,
  type ImageIntentRequest } from './image-intent-planner.js'

let cases = 0
async function test(name: string, body: () => unknown | Promise<unknown>) {
  await body(); cases++; console.log(`[IMAGE_INTENT_CASE] name=${name} result=PASS`)
}
function message(text = '这张图片看到不'): RawHookMessage {
  const prefix = 'synthetic-sender:\n'
  const content = prefix + '@椰椰\u2005' + text
  return { msgId: 'image-intent-request', type: 1, timestamp: Date.now(), from: 'semantic-room@chatroom', wxid: 'internal-wxid',
    signature: 'synthetic-sender', content, conversationType: 'GROUP', conversationId: 'semantic-room@chatroom',
    senderId: 'synthetic-sender', requesterId: 'synthetic-sender', requesterSource: 'Signature', requesterRole: 'MEMBER',
    ownerConfigured: false, isMentioned: true, explicitlyAddressed: true, activationSource: 'NATIVE_MENTION',
    botMentionSpans: [{ start: prefix.length, length: 4 }], userContentSpan: { start: prefix.length, length: content.length - prefix.length } }
}
function request(text?: string): ImageIntentRequest {
  return { kind: 'IMAGE_INTENT_REQUEST', requestId: 'image-intent-request', snapshotToken: 'a'.repeat(32), deadlineAtMs: Date.now() + 5000,
    message: message(text), summary: { observationCount: 1, availableCount: 1, currentRequesterCount: 0, otherMemberCount: 1, uncertain: false } }
}
const signal = new AbortController().signal
const old = { enabled: config.imageSemanticAdmissionEnabled, admission: config.imageAdmissionEnabled, model: config.openAiImageModel, timeout: config.imageIntentTimeoutMs, fetch: globalThis.fetch }
try {
  await test('feature defaults disabled', () => assert.equal(config.imageSemanticAdmissionEnabled, false))
  config.imageSemanticAdmissionEnabled = true; config.imageAdmissionEnabled = true; config.openAiImageModel = 'synthetic-vision'
  for (const text of ['这张图片看到不', '你能看懂上面的图吗', '看看刚才发的是什么', '这图什么意思', '你觉得刚才那张怎么样']) {
    await test(`positive fixture reaches one text planner: ${text}`, async () => {
      let calls = 0
      const planner = new ImageIntentPlanner(async (system, user) => {
        calls++; assert.equal(system, IMAGE_INTENT_SYSTEM_PROMPT)
        assert.equal(JSON.parse(user).currentRequest, text)
        assert.equal('image_url' in JSON.parse(user), false)
        return '{"action":"REQUEST_IMAGE","selector":"UNSPECIFIED"}'
      })
      assert.equal((await planner.plan(parseImageIntentRequest(request(text) as unknown as Record<string, unknown>), [], signal)).action, 'REQUEST_IMAGE')
      assert.equal(calls, 1)
    })
  }
  await test('consumed controller then staged cup: original followup accepted with mocked self intent', async () => {
    const text = '我发的这张你看不到吗'
    const input = request(text)
    input.summary = { observationCount: 2, availableCount: 1, currentRequesterCount: 2, otherMemberCount: 0, uncertain: false }
    let calls = 0
    const planner = new ImageIntentPlanner(async (_system, user) => {
      calls++
      assert.equal(JSON.parse(user).currentRequest, text)
      assert.deepEqual(JSON.parse(user).summary, input.summary)
      return '{"action":"REQUEST_IMAGE","selector":"CURRENT_REQUESTER"}'
    })
    assert.deepEqual(await planner.plan(parseImageIntentRequest(input as unknown as Record<string, unknown>), [], signal),
      { action: 'REQUEST_IMAGE', selector: 'CURRENT_REQUESTER' })
    assert.equal(calls, 1) // Protocol coverage only; the real model is not called.
  })
  await test('an explicit reference to an Agent-generated image leaves Runtime image candidates untouched', async () => {
    const planner = new ImageIntentPlanner(async () => { throw new Error('must not consult the Runtime image planner') })
    for (const text of ['你刚才画的猫是什么表情？', '能说说刚生成的图里有什么吗？', '你上张图画得好奇怪。']) {
      assert.deepEqual(await planner.plan(request(text), [], signal), { action: 'NONE', selector: 'UNSPECIFIED' })
    }
  })
  for (const text of ['你好', '今天天气不错', '图片缓存有效期是多少', '如何配置图片模型', '帮我生成一张图片']) {
    await test(`negative fixture remains NONE: ${text}`, async () => {
      const planner = new ImageIntentPlanner(async (_system, user) => {
        assert.equal(JSON.parse(user).currentRequest, text); return '{"action":"NONE","selector":"UNSPECIFIED"}'
      })
      assert.equal((await planner.plan(request(text), [], signal)).action, 'NONE')
    })
  }
  for (const raw of ['{}', '{"action":"REQUEST_IMAGE","selector":"UNSPECIFIED","imageId":"x"}',
    '{"action":"NONE","selector":"CURRENT_REQUESTER"}', '```json\n{}\n```', '<tool_call>secret</tool_call>', 'x'.repeat(513)]) {
    await test('invalid model output conservatively clarifies without repair', async () => {
      let calls = 0
      const planner = new ImageIntentPlanner(async () => { calls++; return raw })
      assert.equal((await planner.plan(request(), [], signal)).action, 'CLARIFY'); assert.equal(calls, 1)
    })
  }
  await test('combined planning requires capability and a presented reference', async () => {
    const emptySummary = { observationCount: 0, availableCount: 0, currentRequesterCount: 0, otherMemberCount: 0, uncertain: false }
    const wire = { ...request('把和上次一样的主角换成红衣。'), allowGeneration: true, summary: emptySummary }
    const parsed = parseImageIntentRequest(wire as unknown as Record<string, unknown>)
    const result = { action: 'IMAGE_EDIT', selector: 'UNSPECIFIED', referenceId: '123456abcdef' }
    const candidate = { id: '123456abcdef', description: '穿宇航服的橘猫', requestedByCurrentUser: true }
    let attempts = 0
    const planner = new ImageIntentPlanner(async () => { attempts++; return JSON.stringify(result) })
    assert.throws(() => parseImageIntentDecision(result))
    assert.deepEqual(await planner.plan(parsed, [], signal, [candidate]), result)
    assert.equal(attempts, 1)
    assert.equal((await planner.plan(parsed, [], signal, [])).action, 'NONE')
    assert.equal(attempts, 2)
    assert.throws(() => parseImageIntentRequest({ ...wire, message: { ...wire.message,
      groupImageGeneration: { status: 'PLANNED_GENERATE' } } }))
  })
  await test('tokens and identities excluded; context and summary bounded', async () => {
    const input = request()
    const planner = new ImageIntentPlanner(async (_system, user) => {
      for (const token of [input.snapshotToken, input.requestId, input.message.signature, input.message.from, input.message.wxid]) assert(!user.includes(token!))
      assert.equal(JSON.parse(user).recentText.length, 6)
      return '{"action":"CLARIFY","selector":"UNSPECIFIED"}'
    })
    await planner.plan(input, Array(20).fill(input.snapshotToken + input.message.signature + input.message.from), signal)
  })
  await test('hung provider has one short bounded attempt', async () => {
    config.imageIntentTimeoutMs = 25
    let calls = 0; const start = Date.now()
    const planner = new ImageIntentPlanner(async () => { calls++; return new Promise<string>(() => {}) })
    assert.equal((await planner.plan(request(), [], signal)).action, 'CLARIFY')
    assert.equal(calls, 1); assert(Date.now() - start < 1000)
    config.imageIntentTimeoutMs = old.timeout
  })
  await test('expired or cancelled preflight makes no provider call', async () => {
    const planner = new ImageIntentPlanner(async () => { throw new Error('must not call') })
    assert.equal((await planner.plan({ ...request(), deadlineAtMs: Date.now() - 1 }, [], signal)).action, 'CLARIFY')
    const controller = new AbortController(); controller.abort()
    assert.equal((await planner.plan(request(), [], controller.signal)).action, 'CLARIFY')
  })
  await test('disconnect cancellation aborts structured Provider without a repair attempt', async () => {
    const controller = new AbortController(); let aborted = false; let calls = 0
    globalThis.fetch = (async (_url, init) => {
      calls++
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => { aborted = true; reject(new Error('cancelled fixture')) }, { once: true })
        controller.abort()
      })
    }) as typeof fetch
    const chat = new ChatService('https://synthetic.invalid', 'synthetic', 'text')
    const planner = new ImageIntentPlanner((system, user, deadline, token, phase, providerSignal) => chat.completeStructured(system, user, deadline, token, phase, providerSignal))
    assert.equal((await planner.plan(request(), [], controller.signal)).action, 'CLARIFY')
    assert.equal(aborted, true); assert.equal(calls, 1)
  })
  await test('request binding, summary and admission reject forged inputs', () => {
    for (const input of [ { ...request(), requestId: 'other' }, { ...request(), snapshotToken: 'path' },
      { ...request(), summary: { ...request().summary, senderId: 'forged' } },
      { ...request(), summary: { ...request().summary, availableCount: 2 } },
      { ...request(), summary: { observationCount: 0, availableCount: 0, currentRequesterCount: 0, otherMemberCount: 0, uncertain: true } },
      { ...request(), message: { ...message(), requesterSource: 'TEST' } },
      { ...request(), message: { ...message(), explicitlyAddressed: false, isMentioned: false } } ]) {
      assert.throws(() => parseImageIntentRequest(input as unknown as Record<string, unknown>))
    }
    assert.throws(() => parseImageIntentDecision({ action: 'REQUEST_IMAGE', selector: 'latest' }))
  })
  await test('production preflight has no formal side effects, uses text model only', async () => {
    const bodies: any[] = []
    globalThis.fetch = (async (_url, init) => {
      bodies.push(JSON.parse(init?.body as string))
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"action":"REQUEST_IMAGE","selector":"UNSPECIFIED"}' } }] }))
    }) as typeof fetch
    const agent = new ProductionChatAgent(new ChatService('https://synthetic.invalid', 'synthetic-key', 'synthetic-text'))
    agent.complete = async () => { throw new Error('formal execution forbidden') }
    assert.equal((await agent.planImageIntent(request(), signal)).action, 'REQUEST_IMAGE')
    assert.equal(bodies.length, 1); assert.equal(bodies[0].model, 'synthetic-text')
    assert.equal(typeof bodies[0].messages[1].content, 'string')
    const n = normalizeRawHookMessage(message()); assert.equal(n.status, 'VALID')
    if (n.status === 'VALID') assert.equal(agent.takeOutboundIdentity(toAgentRequest(n.message), 'unused'), null)
    assert.equal(agent.pollProactiveOutbound(), null)
  })
  await test('formal execution inherits residual deadline, uncertainty has truthful fixed reply and ACK', async () => {
    let budget = 0
    const agent = new ProductionChatAgent(new ChatService('https://synthetic.invalid', 'synthetic', 'text'), {
      requestDeadlineFactory: (ms) => { budget = ms; return new RequestDeadline(ms) },
    })
    const result = await runRawAgentPipeline({ ...message(), requestDeadlineAtMs: Date.now() + 200, imageAssociationStatus: 'INTENT_UNCERTAIN' }, agent)
    assert(budget > 0 && budget <= 200)
    if (result.status !== 'AGENT_RESULT' || !result.outboundCommand) throw new Error('missing command')
    assert(result.outboundCommand.text.includes('是否想让我看'))
    const ack = { ...result.outboundCommand, status: 'SENT' as const, errorCode: '' }
    assert.equal(agent.observeOutboundDelivery(ack).accepted, true)
    assert.equal(agent.observeOutboundDelivery(ack).reason, 'DUPLICATE_ACK')
  })

  await test('real pipe control finishes before formal request, ACK/POLL may interleave', async () => {
    let complete = 0; let preflight = 0
    const server = new ProductionAgentTransportServer({ pipeName: `synthetic-image-intent-${randomUUID()}`,
      agent: { complete: async () => { complete++; return '一次回复' } },
      imageIntentHandler: async () => { preflight++; return { action: 'REQUEST_IMAGE', selector: 'UNSPECIFIED' } },
    })
    await server.start()
    const socket = connect(server.endpoint)
    await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
    let buffer = ''; const lines: string[] = []; let wake: (() => void) | undefined
    socket.on('data', (data) => { buffer += data.toString(); let i: number; while ((i = buffer.indexOf('\n')) >= 0) { lines.push(buffer.slice(0, i)); buffer = buffer.slice(i + 1) }; wake?.() })
    async function exchange(value: unknown) {
      socket.write(JSON.stringify(value) + '\n')
      if (!lines.length) await new Promise<void>((resolve, reject) => { const t = setTimeout(() => reject(new Error('pipe wait')), 2000); wake = () => { clearTimeout(t); resolve() } })
      wake = undefined; return JSON.parse(lines.shift()!)
    }
    try {
      const input = request(); const output = await exchange(input)
      assert.deepEqual(output, { kind: 'IMAGE_INTENT_DECISION', requestId: input.requestId, snapshotToken: input.snapshotToken, action: 'REQUEST_IMAGE', selector: 'UNSPECIFIED' })
      assert.equal(complete, 0); assert.equal(server.entries.length, 0)
      assert.equal((await exchange({ kind: 'PROACTIVE_OUTBOUND_POLL', pollId: 'synthetic-poll' })).kind, 'NO_PROACTIVE_OUTBOUND')
      assert.equal((await exchange({ kind: 'OUTBOUND_DELIVERY_ACK', payload: { outboundId: 'unknown', requestMessageId: input.requestId, contentSha256: 'a'.repeat(64), status: 'SENT', errorCode: '' } })).kind, 'DELIVERY_ACK_REJECTED')
      assert.equal((await exchange({ kind: 'INBOUND_MESSAGE', message: message() })).kind, 'OUTBOUND_COMMAND')
      assert.equal(complete, 1); assert.equal(preflight, 1)
      config.imageSemanticAdmissionEnabled = false
      assert.equal((await exchange(request())).code, 'IMAGE_INTENT_UNSUPPORTED')
      config.imageSemanticAdmissionEnabled = true
      assert.equal((await exchange({ ...request(), deadlineAtMs: Date.now() - 1 })).code, 'IMAGE_INTENT_FAILED')
      assert.equal(preflight, 1); assert.equal(complete, 1)
    } finally { socket.destroy(); await server.stop() }
  })

  const CHAT_TEXTS: ReadonlySet<string> = new Set(['你好', '今天天气不错', '1+1等于几', '给我来个笑话', '谢谢椰椰', '你喜欢女仆装吗', '这条普通聊天属于另一个群。'])
  const TALK_ABOUT_IMAGES: ReadonlySet<string> = new Set(['你会画画吗', '你画过女仆装吗', '你觉得这张图怎么样', '我想学习怎么写生图提示词', '你上次画得挺好看'])

  await test('every creation-eligible turn reaches the semantic decision without a local cue veto', async () => {
    const emptySummary = { observationCount: 0, availableCount: 0, currentRequesterCount: 0, otherMemberCount: 0, uncertain: false }
    const candidates = [{ id: '123456abcdef', description: '穿女仆装的椰椰', requestedByCurrentUser: true }]
    let calls = 0
    const seen: string[] = []
    const planner = new ImageIntentPlanner(async (system, user) => {
      calls++
      assert.equal(system, GROUP_IMAGE_INTENT_SYSTEM_PROMPT)
      const text = JSON.parse(user).currentRequest as string
      seen.push(text)
      if (text === '帮我处理一下图') return '{"action":"CLARIFY_CREATION","selector":"UNSPECIFIED"}'
      if (text === '给你换一套黑色西装' || text === '再给椰椰加一副眼镜' || text === '给刚才那张图戴个草帽' ||
          text === '把刚才的背景改成雪夜' || text === '把上一张图片换成动漫风格' || text === '挺好的，不过让它手里再拿面五星红旗吧。') {
        return '{"action":"IMAGE_EDIT","selector":"UNSPECIFIED"}'
      }
      if (CHAT_TEXTS.has(text) || TALK_ABOUT_IMAGES.has(text)) {
        return '{"action":"NONE","selector":"UNSPECIFIED"}'
      }
      return '{"action":"IMAGE_GENERATE","selector":"UNSPECIFIED"}'
    })
    const send = (text: string, generated = [] as typeof candidates) => planner.plan({
      ...request(text), allowGeneration: true, summary: emptySummary,
    }, [], signal, generated)

    // Ordinary chat is decided by the structured decision, not by a local veto:
    // it is admitted (the Runtime already labelled the turn creation-eligible)
    // and answered NONE, with exactly one provider attempt per turn.
    for (const chat of CHAT_TEXTS) {
      assert.deepEqual(await send(chat, []), { action: 'NONE', selector: 'UNSPECIFIED' }, chat)
    }
    assert.equal(calls, CHAT_TEXTS.size)
    for (const chat of ['你好', '今天天气不错', '谢谢椰椰']) {
      assert.deepEqual(await send(chat, candidates), { action: 'NONE', selector: 'UNSPECIFIED' })
    }

    // Phrasings the removed cue list could not enumerate must now reach the model.
    const previouslyDropped = ['帮我弄张你穿西装的样子', '来个椰椰穿汉服的']
    for (const gen of previouslyDropped) {
      assert.equal((await send(gen, [])).action, 'IMAGE_GENERATE', gen)
    }
    for (const gen of previouslyDropped) {
      assert.ok(seen.includes(gen), `planner never saw: ${gen}`)
    }

    for (const gen of ['画一下你穿女仆装的样子', '你能画一下你穿女仆装的样子吗😺', '我想看看椰椰穿西装的样子，画一张',
      '我想看看你穿女仆装是什么样', '你能不能穿着女仆装给我画一张', '给我整张赛博朋克猫咪头像', '画一张椰椰在海边喝奶茶的图片',
      '生成一张海边照片', '给我搞个穿西装的椰椰']) {
      assert.equal((await send(gen, [])).action, 'IMAGE_GENERATE', gen)
    }
    for (const edit of ['给你换一套黑色西装', '给刚才那张图戴个草帽', '把刚才的背景改成雪夜', '再给椰椰加一副眼镜', '把上一张图片换成动漫风格']) {
      assert.equal((await send(edit, [])).action, 'IMAGE_EDIT', edit)
    }
    assert.equal((await send('挺好的，不过让它手里再拿面五星红旗吧。', candidates)).action, 'IMAGE_EDIT')
    for (const talk of TALK_ABOUT_IMAGES) {
      assert.equal((await send(talk, candidates)).action, 'NONE', talk)
    }
    assert.equal((await send('帮我处理一下图', candidates)).action, 'CLARIFY_CREATION')
    assert.match(IMAGE_INTENT_SYSTEM_PROMPT, /画一下你穿女仆装的样子.*一律输出 NONE/u)
    // No duplicate attempt: the count equals the number of planned turns.
    assert.equal(calls, CHAT_TEXTS.size + 3 + previouslyDropped.length + 9 + 5 + 1 + TALK_ABOUT_IMAGES.size + 1)
  })

} finally {
  config.imageSemanticAdmissionEnabled = old.enabled; config.imageAdmissionEnabled = old.admission
  config.openAiImageModel = old.model; config.imageIntentTimeoutMs = old.timeout; globalThis.fetch = old.fetch
}
console.log(`IMAGE_INTENT_TESTS=PASS cases=${cases} failed=0 MOCK_SEMANTICS_ONLY=YES`)
