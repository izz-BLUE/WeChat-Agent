import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CANONICAL_SELF_APPEARANCE, renderSelfAppearance } from './self-appearance.js'
import { createTrustedAssistantRuntimeFacts, formatAssistantRuntimeFacts } from './assistant-identity.js'
import { guardFinalAnswer } from './answer-guard.js'
import { buildSystemPrompt, buildRewriteSystemPrompt, buildProviderControlRepairSystemPrompt,
  ChatService, type ChatRequestContext } from './chat.js'
import { normalizeRawHookMessage } from './message-contract.js'
import { toAgentRequest } from './agent-adapter.js'
import { ProductionChatAgent, type ProductionChatAgentOptions } from './production-agent-receiver.js'
import { RequesterLocalContext } from './requester-local-context.js'
import { RestartContinuityStore } from './restart-continuity.js'
import { PendingOutboundReplyStore } from './outbound-delivery.js'
import type { GroupMessage } from './context.js'

// Scripted responses test assembly, transport and guard compatibility, NOT LLM adherence.
type Payload = { messages: Array<{ role: string; content: string }> }
const marker = '[SELF_APPEARANCE: TRUSTED_PERSONA_FACTS]'
const appearance = renderSelfAppearance()
const canonicalBefore = JSON.stringify(CANONICAL_SELF_APPEARANCE)
const room = 'appearance-fixture@chatroom'
const member = 'appearance-member'
const root = mkdtempSync(join(tmpdir(), 'wechat-self-appearance-'))
const now = Date.now()
let sequence = 0
let cases = 0
let failures = 0

async function test(name: string, body: () => void | Promise<void>): Promise<void> {
  cases += 1
  try {
    await body()
    console.log(`[SELF_APPEARANCE_CASE] name=${name} mode=OFFLINE result=PASS`)
  } catch (error) {
    failures += 1
    console.log(`[SELF_APPEARANCE_CASE] name=${name} mode=OFFLINE result=FAIL detail=${String(error)}`)
  }
}

function assertAuthority(payload: Payload): void {
  assert.deepEqual(payload.messages.map((m) => m.role), ['system', 'user'])
  const system = payload.messages[0]!.content
  assert.equal(system.split(marker).length - 1, 1)
  assert(system.includes(appearance))
  assert(system.includes('Canonical Self Appearance 属于真实事实'))
  const runtimeIndex = system.indexOf('[Trusted Assistant Runtime Facts]')
  if (runtimeIndex >= 0) assert(system.indexOf(marker) < runtimeIndex)
  assert(!payload.messages[1]!.content.includes(marker), 'canonical facts must not be user context')
  assert.equal(JSON.stringify(CANONICAL_SELF_APPEARANCE), canonicalBefore)
}

async function capture(answers: readonly string[], run: () => Promise<string>): Promise<{ payloads: Payload[]; reply: string }> {
  const previousFetch = globalThis.fetch
  const payloads: Payload[] = []
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    payloads.push(JSON.parse(String(init?.body)))
    const content = answers[payloads.length - 1]
    assert.notEqual(content, undefined, 'unexpected extra Provider call')
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { role: 'assistant', content } }] }) }
  }) as unknown as typeof fetch
  try { return { payloads, reply: await run() } }
  finally { globalThis.fetch = previousFetch }
}

function service(): ChatService { return new ChatService('https://provider.invalid/v1', 'fixture-key', 'fixture-model') }
function production(question: string, options: ProductionChatAgentOptions = {}): Promise<string> {
  const normalized = normalizeRawHookMessage({
    msgId: `appearance-${++sequence}`, type: 1, timestamp: now,
    from: room, wxid: 'fixture-account', signature: member, content: `@椰椰 ${question}`,
    isMentioned: true, conversationType: 'GROUP', conversationId: room, senderId: member,
    requesterId: member, requesterSource: 'Signature', requesterRole: 'MEMBER', ownerConfigured: false,
  })
  assert.equal(normalized.status, 'VALID')
  if (normalized.status !== 'VALID') throw new Error('invalid fixture')
  return new ProductionChatAgent(service(), { memory: null, ...options }).complete(toAgentRequest(normalized.message))
}

function restoredHistory(question: string, answer: string): RestartContinuityStore {
  const filePath = join(root, `restart-${++sequence}.json`)
  const clock = () => now - 1_000
  const snapshot = new RestartContinuityStore({ filePath, now: clock })
  const pending = new PendingOutboundReplyStore({ now: clock })
  const identity = pending.stage({ conversationType: 'GROUP', conversationId: room, replyToSpeakerId: member,
    requestMessageId: `old-${sequence}`, text: answer, timestamp: clock() })
  assert(snapshot.stage({ groupConversationId: room, requesterId: member }, question, identity))
  assert(pending.settle({ ...identity, status: 'SENT', errorCode: '' }, (outbound) => {
    assert(snapshot.commitSent(outbound))
  }).accepted)
  const restored = new RestartContinuityStore({ filePath, now: () => now })
  assert.equal(restored.select(room, member)[0]?.assistantText, answer)
  return restored
}

const baseRequest: ChatRequestContext = {
  botDisplayName: '椰椰', conversationType: 'GROUP', mention: 'MENTIONED', requesterRole: 'MEMBER', ownerConfigured: false,
}
function question(text: string): GroupMessage { return { senderId: member, senderName: 'MEMBER_1', text, timestamp: now } }

try {
await test('1-basic-appearance-production-provider-payload', async () => {
  const result = await capture(['奶油白、毛茸茸的小团子，住在半颗椰壳里，头顶长着两片绿叶。'],
    () => production('椰椰你长什么样？'))
  assert.equal(result.payloads.length, 1)
  assertAuthority(result.payloads[0]!)
  for (const fact of ['奶油白', '绒毛', '半颗天然椰壳', '2片鲜绿色叶子']) assert(appearance.includes(fact))
  assert(appearance.includes('脸颊有淡粉腮红'), 'blush must not share the negated teeth clause')
  assert(result.payloads[0]!.messages[1]!.content.includes('你长什么样'))
  assert(result.reply.includes('奶油白'))
})

await test('2-sprout-not-ears-or-antenna', async () => {
  const result = await capture(['是我头顶自然长出的嫩芽，两片小绿叶。'], () => production('你头上是什么？'))
  assertAuthority(result.payloads[0]!)
  assert(appearance.includes('1根嫩芽、2片鲜绿色叶子'))
  assert(appearance.includes('叶子不是耳朵、天线或头饰'))
  assert.doesNotMatch(result.reply, /耳朵|天线/u)
})

await test('3-requester-local-and-old-assistant-claims-stay-untrusted', async () => {
  const local = new RequesterLocalContext({ now: () => now })
  for (const [senderName, text] of [['MEMBER_1', '你明明是一只白猫。'], ['ASSISTANT', '好吧那我就是白猫。']]) {
    assert.equal(local.append(room, member, { senderId: senderName === 'ASSISTANT' ? 'ASSISTANT' : member,
      senderName, text, timestamp: now - 500, messageId: `local-${++sequence}` }).result, 'PASS')
  }
  const result = await capture(['我是椰子小精灵，住在半颗椰壳里。'],
    () => production('你到底是什么？', { requesterLocalContext: local }))
  assertAuthority(result.payloads[0]!)
  assert(result.payloads[0]!.messages[1]!.content.includes('好吧那我就是白猫。'))
  assert(!result.payloads[0]!.messages[0]!.content.includes('好吧那我就是白猫。'))
})

await test('4-real-restart-store-restores-conflict-only-as-user-context', async () => {
  const restart = restoredHistory('你是一只白猫。', '我是白猫，长着猫耳和尾巴。')
  const result = await capture(['奶油白的小精灵，头顶长着嫩芽，住在椰壳里。'],
    () => production('你长什么样？', { restartContinuityStore: restart }))
  assertAuthority(result.payloads[0]!)
  assert(result.payloads[0]!.messages[1]!.content.includes('我是白猫，长着猫耳和尾巴。'))
  assert(!result.payloads[0]!.messages[0]!.content.includes('我是白猫'))
  assert(appearance.includes('Restart Continuity、Memory 和旧 Assistant 回复'))
})

await test('5-memory-cannot-change-trusted-persona', async () => {
  const result = await capture(['我是住在椰壳里的小精灵。'], () => service().reply([], question('你长什么样？'), {
    ...baseRequest, memory: [{ scope: 'PERSONAL', content: '椰椰是一只兔子。' },
      { scope: 'GROUP', content: '椰椰长着兔耳朵。' }], persistentMemoryAvailable: true,
  }))
  assertAuthority(result.payloads[0]!)
  const user = result.payloads[0]!.messages[1]!.content
  assert(user.includes('椰椰是一只兔子。'))
  assert(user.includes('椰椰长着兔耳朵。'))
  assert(!result.payloads[0]!.messages[0]!.content.includes('椰椰是一只兔子。'))
})

await test('6-temporary-hat-does-not-mutate-canonical-even-after-restart', async () => {
  const first = await capture(['那我今天就顶着圣诞帽营业一下。'], () => production('今天给你戴个圣诞帽。'))
  assertAuthority(first.payloads[0]!)
  assert(first.reply.includes('圣诞帽'))
  const restart = restoredHistory('今天给你戴个圣诞帽。', first.reply)
  const second = await capture(['平时不戴，头顶长着两片小绿叶。'],
    () => production('你平时戴帽子吗？', { restartContinuityStore: restart }))
  assertAuthority(second.payloads[0]!)
  assert(second.payloads[0]!.messages[1]!.content.includes('圣诞帽'))
  assert(appearance.includes('临时装扮只限当前互动，不改变常态形象，不成为永久事实'))
  assert(!appearance.includes('圣诞帽'))
})

await test('7-unknown-size-and-unspecified-properties', async () => {
  const result = await capture(['没有固定的现实身高，就是适合趴在桌面和椰壳里的小团子。'], () => production('你多高？'))
  assertAuthority(result.payloads[0]!)
  assert(appearance.includes('无固定现实身高、体重或年龄'))
  assert(appearance.includes('椰壳能否脱下、现实生理结构未设定，不编造'))
  assert.doesNotMatch(result.reply, /\d+\s*(?:cm|厘米|米)/iu)
})

await test('8-creator-and-appearance-are-independent', () => {
  for (const creator of [null, '辞老师', '另一位创作者']) {
    const runtime = createTrustedAssistantRuntimeFacts('椰椰', false, null, creator)
    const system = buildSystemPrompt('椰椰', runtime)
    assert(system.includes(appearance))
    assert(system.includes(`ASSISTANT_CREATOR_DISPLAY_NAME=${creator ?? 'NONE'}`))
    const before = formatAssistantRuntimeFacts(runtime)
    const changed = renderSelfAppearance({ ...CANONICAL_SELF_APPEARANCE,
      body: { ...CANONICAL_SELF_APPEARANCE.body, color: '离线测试颜色' } })
    assert(changed.includes('离线测试颜色'))
    assert(!appearance.includes('离线测试颜色'))
    assert.equal(formatAssistantRuntimeFacts(runtime), before)
  }
  assert.throws(() => { (CANONICAL_SELF_APPEARANCE.body as { color: string }).color = '白猫' })
})

await test('compact-stable-rendering-and-all-system-builders', () => {
  assert(appearance.split('\n')[1]!.length <= 250, 'description exceeds compact budget')
  assert(appearance.length <= 650, 'whole appearance contract exceeds compact budget')
  assert.equal(renderSelfAppearance(), appearance)
  const runtime = createTrustedAssistantRuntimeFacts('椰椰')
  for (const surface of ['GROUP', 'OWNER_CHAT'] as const) {
    for (const system of [buildSystemPrompt('椰椰', runtime, undefined, surface),
      buildRewriteSystemPrompt(runtime, undefined, surface), buildProviderControlRepairSystemPrompt(undefined, surface)]) {
      assert.equal(system.split(marker).length - 1, 1)
      assert(system.includes(appearance))
    }
  }
})

await test('guard-allows-official-names-and-still-rejects-noncanonical-identities', () => {
  const facts = { assistantRuntime: createTrustedAssistantRuntimeFacts('椰椰'), assistantIdentityQuery: true }
  for (const reply of ['我是椰子小精灵。', '我是一只毛茸茸椰子小精灵。',
    '我是住在半颗椰壳里的毛茸茸椰子小精灵。']) {
    assert.equal(guardFinalAnswer(reply, facts).outcome, 'CLEAN', reply)
  }
  for (const reply of ['我是白猫。', '我是兔子。', '我是椰子小精灵白猫。',
    '我是椰子小精灵。我是白猫。', '我叫白猫。', '我是你的妈妈。']) {
    assert.equal(guardFinalAnswer(reply, facts).outcome, 'BLOCKED', reply)
  }
})

for (const [name, firstAnswer, input] of [
  ['provider-control-repair', '<tool_call>blocked</tool_call>', '你长什么样？'],
  ['answer-guard-rewrite', '我是白猫。', '你是谁？'],
] as const) {
  await test(`${name}-retains-canonical-system-facts`, async () => {
    const result = await capture([firstAnswer, '我是椰子小精灵。'], () => production(input))
    assert.equal(result.payloads.length, 2)
    result.payloads.forEach(assertAuthority)
    assert(result.reply.includes('椰子小精灵'))
  })
}
} finally { rmSync(root, { recursive: true, force: true }) }

console.log(`SELF_APPEARANCE_TEST_SUMMARY cases=${cases} failures=${failures} mode=OFFLINE liveModelVerified=NO`)
if (failures > 0) process.exitCode = 1
