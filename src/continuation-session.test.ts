import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  ContinuationSessionStore, CONTINUATION_SESSION_TTL_MS, CONTINUATION_MAX_SESSIONS,
  CONTINUATION_MAX_UNITS, CONTINUATION_ANCHOR_MAX_CHARS, CONTINUATION_MAX_UNIT_REPLY,
  CONTINUATION_BUSY_REPLY, type ContinuationScope,
} from './continuation-session.js'
import { isStatefulContinuationCue, resolveGroupConversationalRestraint } from './group-conversational-restraint.js'
import { ChatService, buildUserPrompt, buildSystemPrompt, REQUEST_DEADLINE_FALLBACK_REPLY,
  type ChatReplyOutcome, type ChatRequestContext } from './chat.js'
import { ProductionChatAgent, REQUEST_FAILURE_FALLBACK_REPLY, type ProductionChatAgentOptions } from './production-agent-receiver.js'
import { runRawAgentPipeline, runRawPassiveContextPipeline, type AgentRequest } from './agent-adapter.js'
import { DEFAULT_PENDING_OUTBOUND_TTL_MS, type OutboundIdentity } from './outbound-delivery.js'
import { RequesterLocalContext } from './requester-local-context.js'
import { GroupAmbientContext } from './group-ambient-context.js'
import { GROUP_BULK_OUTPUT_FALLBACK, YEYE_REPLY_SIGNATURE } from './chat-renderer.js'
import { RequestDeadline } from './request-deadline.js'
import { DIRECT_OWNER_FIELD_VERIFIED, type RawHookMessage } from './message-contract.js'
import type { MemoryService } from './memory-service.js'
import type { GroupMessage } from './context.js'

let cases = 0
let failures = 0
const log = console.log.bind(console)
const logs: string[] = []
console.log = (...values: unknown[]) => { logs.push(values.map(String).join(' ')) }
async function test(name: string, run: () => void | Promise<void>): Promise<void> {
  cases += 1
  try { await run(); log(`[CONTINUATION_CASE] name=${name} result=PASS`) }
  catch (error) { failures += 1; log(`[CONTINUATION_CASE] name=${name} result=FAIL detail=${String(error)}`) }
}

const SCOPE: ContinuationScope = { groupConversationId: 'b3-room-private@chatroom', requesterId: 'b3-requester-private' }
const ANCHOR = '给我详细分析 Java 并发设计的几个层次'
const LONG = '并发设计首先明确共享状态的生命周期和访问规则。'.repeat(65) + 'UNSENT_DRAFT_TAIL_PRIVATE'
let sequence = 0
function start(store: ContinuationSessionStore, scope = SCOPE, anchor = ANCHOR): OutboundIdentity {
  const requestMessageId = `start-${++sequence}`
  const outboundId = `outbound-${sequence}`
  const turn = store.beginRequest(scope, requestMessageId, anchor)
  assert.equal(store.stageStart(turn, anchor, 'SENTENCE', outboundId), true)
  return { requestMessageId, outboundId, contentSha256: 'a'.repeat(64) }
}
function activate(store: ContinuationSessionStore, scope = SCOPE): void {
  const id = start(store, scope)
  assert(store.commitSent(id.requestMessageId, id.outboundId))
}

await test('start is pending until commit, snapshot is read-only', () => {
  const store = new ContinuationSessionStore()
  const id = start(store)
  assert.equal(store.getActive(SCOPE), null)
  assert.deepEqual(store.counts(), { scopes: 1, active: 0, pending: 1, inFlight: 1 })
  assert(store.commitSent(id.requestMessageId, id.outboundId))
  assert.equal(store.getActive(SCOPE)?.committedUnit, 1)
  const snapshot = store.getActive(SCOPE)!
  ;(snapshot as { committedUnit: number }).committedUnit = 99
  assert.equal(store.getActive(SCOPE)?.committedUnit, 1)
})
await test('failed initial delivery discards start', () => {
  const store = new ContinuationSessionStore()
  const id = start(store)
  assert(store.discardFailed(id.requestMessageId, id.outboundId))
  assert.equal(store.getActive(SCOPE), null)
  assert.equal(store.counts().scopes, 0)
})
await test('advance stages unit2 but commits only on exact outbound association', () => {
  const store = new ContinuationSessionStore()
  activate(store)
  const turn = store.beginRequest(SCOPE, 'continue', '继续')
  assert.equal(turn.kind, 'CONTINUE')
  if (turn.kind !== 'CONTINUE') throw new Error('missing continuation')
  assert.equal(turn.unit, 2)
  assert(store.stageAdvance(turn, 'next-outbound'))
  assert.equal(store.getActive(SCOPE)?.committedUnit, 1)
  assert.equal(store.commitSent('unknown', 'next-outbound'), false)
  assert.equal(store.commitSent('continue', 'wrong-outbound'), false)
  assert(store.commitSent('continue', 'next-outbound'))
  assert.equal(store.getActive(SCOPE)?.committedUnit, 2)
  assert.equal(store.commitSent('continue', 'next-outbound'), false)
})
await test('failed advance retries same unit on a new user request', () => {
  const store = new ContinuationSessionStore()
  activate(store)
  const turn = store.beginRequest(SCOPE, 'continue', '接着')
  assert(store.stageAdvance(turn, 'o2'))
  assert(store.discardFailed('continue', 'o2'))
  const retry = store.beginRequest(SCOPE, 'retry', '下一段')
  assert.equal(retry.kind === 'CONTINUE' ? retry.unit : 0, 2)
})
await test('length-prefixed pair keys isolate delimiter collisions, rooms and requesters', () => {
  const store = new ContinuationSessionStore()
  const scopes = [SCOPE, { ...SCOPE, requesterId: 'other' }, { ...SCOPE, groupConversationId: 'other' },
    { groupConversationId: 'a:b', requesterId: 'c' }, { groupConversationId: 'a', requesterId: 'b:c' }]
  scopes.forEach((scope) => activate(store, scope))
  store.clear(scopes[3]!)
  for (const scope of [scopes[0]!, scopes[1]!, scopes[2]!, scopes[4]!]) assert(store.getActive(scope))
  assert.equal(store.getActive(scopes[3]!), null)
})
await test('session TTL is process-local and refreshed only by SENT', () => {
  let now = 1000
  const store = new ContinuationSessionStore(() => now)
  activate(store)
  now += CONTINUATION_SESSION_TTL_MS - 1
  assert(store.getActive(SCOPE))
  const turn = store.beginRequest(SCOPE, 'late-next', '继续')
  assert(store.stageAdvance(turn, 'late-o'))
  now += 1
  assert.equal(store.commitSent('late-next', 'late-o'), false)
  assert.equal(store.getActive(SCOPE), null)
  assert.equal(store.beginRequest(SCOPE, 'expired', '继续').kind, 'NORMAL')
})
await test('accepted SENT refreshes session TTL', () => {
  let now = 1000
  const store = new ContinuationSessionStore(() => now)
  activate(store)
  now += 1000
  const turn = store.beginRequest(SCOPE, 'next', '继续')
  assert(store.stageAdvance(turn, 'o'))
  now += 1000
  assert(store.commitSent('next', 'o'))
  assert.equal(store.getActive(SCOPE)?.updatedAt, now)
})
await test('pending TTL frees the in-flight marker without advancing', () => {
  let now = 0
  const store = new ContinuationSessionStore(() => now)
  activate(store)
  const turn = store.beginRequest(SCOPE, 'next', '继续')
  assert(store.stageAdvance(turn, 'o'))
  now += DEFAULT_PENDING_OUTBOUND_TTL_MS
  store.prune()
  assert.equal(store.getActive(SCOPE)?.committedUnit, 1)
  assert.equal(store.counts().pending, 0)
  assert.equal(store.commitSent('next', 'o'), false)
})
await test('generation reservation expires and unknown releases are harmless', () => {
  let now = 0
  const store = new ContinuationSessionStore(() => now)
  activate(store)
  store.beginRequest(SCOPE, 'next', '继续')
  store.releaseRequest('unknown')
  assert.equal(store.beginRequest(SCOPE, 'busy', '继续').kind, 'BUSY')
  now += DEFAULT_PENDING_OUTBOUND_TTL_MS
  assert.equal(store.beginRequest(SCOPE, 'retry', '继续').kind, 'CONTINUE')
})
await test('new topic clears active and invalidates late old pending ACK and generation', () => {
  const store = new ContinuationSessionStore()
  activate(store)
  const old = store.beginRequest(SCOPE, 'old-next', '继续')
  assert(store.stageAdvance(old, 'old-o'))
  store.beginRequest(SCOPE, 'new-topic', 'Java 虚拟线程是什么')
  assert.equal(store.getActive(SCOPE), null)
  assert.equal(store.commitSent('old-next', 'old-o'), false)
  assert.equal(store.stageAdvance(old, 'stale-o'), false)
})
await test('superseded generation cannot create a late start', () => {
  const store = new ContinuationSessionStore()
  const old = store.beginRequest(SCOPE, 'old', ANCHOR)
  store.beginRequest(SCOPE, 'new', '另一个问题')
  assert.equal(store.stageStart(old, ANCHOR, 'SENTENCE', 'o'), false)
})
await test('MAX_UNITS yields deterministic limit and clears session', () => {
  const store = new ContinuationSessionStore()
  activate(store)
  for (let unit = 2; unit <= CONTINUATION_MAX_UNITS; unit += 1) {
    const turn = store.beginRequest(SCOPE, `next-${unit}`, '继续')
    assert.equal(turn.kind === 'CONTINUE' ? turn.unit : 0, unit)
    assert(store.stageAdvance(turn, `o-${unit}`))
    assert(store.commitSent(`next-${unit}`, `o-${unit}`))
  }
  assert.equal(store.beginRequest(SCOPE, 'limit', '继续').kind, 'MAX_UNIT')
  assert.equal(store.getActive(SCOPE), null)
})
await test('anchor bound accepts exact limit and refuses oversize without truncation', () => {
  const store = new ContinuationSessionStore()
  const anchor = '原'.repeat(CONTINUATION_ANCHOR_MAX_CHARS)
  const id = start(store, SCOPE, anchor)
  assert(store.commitSent(id.requestMessageId, id.outboundId))
  assert.equal(store.getActive(SCOPE)?.anchorRequestText, anchor)
  const turn = store.beginRequest(SCOPE, 'too-long', `${anchor}多`)
  assert.equal(store.stageStart(turn, `${anchor}多`, 'SENTENCE', 'o'), false)
  assert.equal(store.getActive(SCOPE), null)
})
await test('fixed capacity includes pending and in-flight work, prevents resurrecting evicted entries', () => {
  const store = new ContinuationSessionStore()
  const old = start(store)
  for (let index = 0; index < 250; index += 1) {
    const scope = { ...SCOPE, requesterId: `member-${index}` }
    const turn = store.beginRequest(scope, `r-${index}`, ANCHOR)
    if (index % 3 === 0) store.stageStart(turn, ANCHOR, 'PARAGRAPH', `o-${index}`)
    assert(store.counts().scopes <= CONTINUATION_MAX_SESSIONS)
  }
  assert.equal(store.commitSent(old.requestMessageId, old.outboundId), false)
  assert.equal(store.getActive(SCOPE), null)
})
await test('restart loses state and diagnostics failure does not affect commits', () => {
  const store = new ContinuationSessionStore(() => Date.now(), () => { throw new Error('diagnostic failure') })
  activate(store)
  assert(store.getActive(SCOPE))
  assert.equal(new ContinuationSessionStore().getActive(SCOPE), null)
})
await test('whole-message cue closed set and limited punctuation/particles', () => {
  for (const text of ['继续', '接着', '继续说', '接着说', '继续讲', '接着讲', '下一部分', '下一段', '下一页', '后面呢', '继续吧！', ' 接着啊。 ']) {
    assert(isStatefulContinuationCue(text), text)
  }
  for (const text of ['继续教育是什么', '接着上面的代码分析另一个项目', '下一页是什么意思', '继续昨天的话题吗', '不要继续', '别继续了', '再来一个', '下一步', '继续吧吧']) {
    assert.equal(isStatefulContinuationCue(text), false, text)
  }
  assert.equal(resolveGroupConversationalRestraint({ questionText: '继续', recentContextTexts: ['Java 并发'] }).continuation, 'UNIQUE')
})

await test('pending START cue preserves exact original transition until its SENT', () => {
  const operations: string[] = []
  const store = new ContinuationSessionStore(() => 1000, (event) => { operations.push(event.operation) })
  const id = start(store)
  const before = store.counts()
  for (const cue of ['继续', '接着说', '下一部分']) {
    const busy = store.beginRequest(SCOPE, `busy-${cue}`, cue)
    assert.equal(busy.kind, 'BUSY')
    assert.deepEqual(store.counts(), before)
    assert.equal(store.getActive(SCOPE), null)
    assert.equal(store.stageAdvance(busy, 'busy-outbound'), false)
    assert.equal(store.stageStart(busy, ANCHOR, 'SENTENCE', 'busy-outbound'), false)
    store.releaseRequest(busy.requestMessageId)
    assert.equal(store.commitSent(busy.requestMessageId, 'busy-outbound'), false)
    assert.equal(store.discardFailed(busy.requestMessageId, 'busy-outbound'), false)
    assert.deepEqual(store.counts(), before)
  }
  assert.equal(operations.includes('CLEAR'), false)
  assert(store.commitSent(id.requestMessageId, id.outboundId))
  assert.equal(store.getActive(SCOPE)?.committedUnit, 1)
  assert.equal(store.getActive(SCOPE)?.anchorRequestMessageId, id.requestMessageId)
  assert.deepEqual(store.counts(), { scopes: 1, active: 1, pending: 0, inFlight: 0 })
})
await test('pending START non-cue still clears and late SENT cannot revive it', () => {
  const store = new ContinuationSessionStore()
  const id = start(store)
  assert.equal(store.beginRequest(SCOPE, 'new-topic', '换个问题，Java GC 怎么工作的？').kind, 'NORMAL')
  assert.equal(store.counts().pending, 0)
  assert.equal(store.commitSent(id.requestMessageId, id.outboundId), false)
  assert.equal(store.getActive(SCOPE), null)
})
await test('in-flight initial generation cue preserves reservation without creating active state', () => {
  const store = new ContinuationSessionStore()
  const first = store.beginRequest(SCOPE, 'generating', ANCHOR)
  const before = store.counts()
  const busy = store.beginRequest(SCOPE, 'busy', '继续')
  assert.equal(busy.kind, 'BUSY')
  assert.deepEqual(store.counts(), before)
  assert.equal(store.getActive(SCOPE), null)
  store.releaseRequest('busy')
  assert(store.stageStart(first, ANCHOR, 'SENTENCE', 'first-outbound'))
  assert.equal(store.getActive(SCOPE), null)
  assert(store.commitSent('generating', 'first-outbound'))
  assert.equal(store.getActive(SCOPE)?.committedUnit, 1)
})
await test('failed original pending START after BUSY releases state and cue remains semantic', () => {
  const store = new ContinuationSessionStore()
  const id = start(store)
  assert.equal(store.beginRequest(SCOPE, 'busy', '继续').kind, 'BUSY')
  assert(store.discardFailed(id.requestMessageId, id.outboundId))
  assert.equal(store.getActive(SCOPE), null)
  assert.equal(store.beginRequest(SCOPE, 'after-failure', '继续').kind, 'NORMAL')
})
await test('pending ADVANCE still returns BUSY and preserves exact transition', () => {
  const store = new ContinuationSessionStore()
  activate(store)
  const next = store.beginRequest(SCOPE, 'next-unit', '继续')
  assert(store.stageAdvance(next, 'next-outbound'))
  const before = store.counts()
  assert.equal(store.beginRequest(SCOPE, 'busy', '继续').kind, 'BUSY')
  assert.deepEqual(store.counts(), before)
  assert.equal(store.getActive(SCOPE)?.committedUnit, 1)
  assert(store.commitSent('next-unit', 'next-outbound'))
  assert.equal(store.getActive(SCOPE)?.committedUnit, 2)
})
await test('expired pending START cue falls through and old ACK cannot revive it', () => {
  let now = 0
  const store = new ContinuationSessionStore(() => now)
  const id = start(store)
  now += DEFAULT_PENDING_OUTBOUND_TTL_MS
  assert.equal(store.beginRequest(SCOPE, 'after-expiry', '继续').kind, 'NORMAL')
  assert.equal(store.commitSent(id.requestMessageId, id.outboundId), false)
  assert.equal(store.getActive(SCOPE), null)
})

function request(text: string, overrides: Partial<AgentRequest> = {}): AgentRequest {
  const rawText = `@椰椰\u2005${text}`
  return { conversationKey: `group:${SCOPE.groupConversationId}`, messageId: `request-${++sequence}`,
    conversationType: 'GROUP', conversationId: SCOPE.groupConversationId,
    senderId: SCOPE.requesterId, requesterId: SCOPE.requesterId, requesterSource: 'Signature',
    requesterRole: 'MEMBER', ownerConfigured: true, ownerDisplayName: null,
    publicDisplayName: '测试成员', publicDisplayNameSource: 'LOCAL_BINDING', senderName: 'Synthetic',
    text: rawText, rawText, timestamp: Date.now(), mentionState: 'MENTIONED',
    explicitlyAddressed: true,
    activationSource: 'NATIVE_MENTION',
    botMentionSpans: { trust: 'VALID', spans: [{ start: 0, length: 4 }] },
    userContentSpan: { trust: 'VALID', span: { start: 0, length: rawText.length } }, metadata: { rawMessageType: 1 }, ...overrides }
}
interface Call { system: string; user: string }
type ProviderAnswer = string | Error
function fixture(answers: ProviderAnswer[], options: ProductionChatAgentOptions = {}) {
  const originalFetch = globalThis.fetch
  const calls: Call[] = []
  let plannerCalls = 0
  let structuredCalls = 0
  let searchCalls = 0
  const plannerQuestions: string[] = []
  const plannerHistory: string[] = []
  const store = options.continuationSessionStore ?? new ContinuationSessionStore()
  const local = new RequesterLocalContext()
  const ambient = new GroupAmbientContext()
  const chat = new ChatService('https://provider.invalid/v1', 'synthetic-key', 'synthetic-model')
  chat.completeStructured = async () => { structuredCalls += 1; throw new Error('unexpected structured generation') }
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> }
    calls.push({ system: body.messages[0]!.content, user: body.messages[1]!.content })
    const answer = answers[Math.min(calls.length - 1, answers.length - 1)] ?? ''
    if (answer instanceof Error) throw answer
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: answer } }] }) } as Response
  }) as typeof fetch
  const agent = new ProductionChatAgent(chat, {
    continuationSessionStore: store, requesterLocalContext: local, ambientContext: ambient,
    webSearchPlanner: { async plan(input) {
      plannerCalls += 1
      plannerQuestions.push(input.question)
      plannerHistory.push(JSON.stringify(input.groupConversationContext ?? input.recentContext))
      return { result: 'PASS', decision: { action: 'DIRECT', query: null, reasonCode: 'DIRECT_SUFFICIENT', mode: 'GENERAL', recencyWindow: 'NONE' } }
    } },
    webSearchProvider: { async search() { searchCalls += 1; throw new Error('unexpected search') } }, ...options,
  })
  return { agent, store, local, ambient, chat, calls, plannerQuestions, plannerHistory,
    counts: () => ({ final: calls.length, planner: plannerCalls, structured: structuredCalls, search: searchCalls }),
    restore: () => { globalThis.fetch = originalFetch } }
}
function sent(agent: ProductionChatAgent, req: AgentRequest, text: string, status: 'SENT' | 'FAILED' = 'SENT') {
  const id = agent.takeOutboundIdentity(req, text)
  assert(id)
  const ack = { ...id, status, errorCode: status === 'SENT' ? '' : 'SYNTHETIC_FAILED' }
  assert.equal(agent.observeOutboundDelivery(ack).reason, status === 'SENT' ? 'SENT_COMMITTED' : 'FAILED_DISCARDED')
  return ack
}
async function initial(h: ReturnType<typeof fixture>) {
  const req = request(ANCHOR)
  const text = await h.agent.complete(req)
  assert(text.length <= 900)
  assert.equal(h.store.getActive(SCOPE), null)
  assert.equal(h.store.counts().pending, 1)
  sent(h.agent, req, text)
  assert.equal(h.store.getActive(SCOPE)?.committedUnit, 1)
  assert.equal(h.store.getActive(SCOPE)?.anchorRequestText, ANCHOR)
  return { req, text }
}

for (const busyStatus of ['SENT', 'FAILED'] as const) {
  for (const busyFirst of [true, false]) {
    await test(`receiver pending START preserves A with BUSY ${busyStatus}, busyFirst=${busyFirst}, then advances C`, async () => {
      const events: Array<{ operation: string; boundaryType: string }> = []
      const store = new ContinuationSessionStore(() => Date.now(), (event) => { events.push(event) })
      const h = fixture([LONG, '下一层先说明线程之间的协作规则。'], { continuationSessionStore: store })
      let chatCalls = 0
      const original = h.chat.reply.bind(h.chat)
      h.chat.reply = (...args) => { chatCalls += 1; return original(...args) }
      try {
        const reqA = request(ANCHOR)
        const answerA = await h.agent.complete(reqA)
        assert(events.some((event) => event.operation === 'STAGE_START' && event.boundaryType === 'SENTENCE'))
        assert.equal(store.getActive(SCOPE), null)
        const before = store.counts()
        const callsBefore = h.counts()
        const reqB = request('继续')
        const answerB = await h.agent.complete(reqB)
        assert.equal(answerB, `${CONTINUATION_BUSY_REPLY}${YEYE_REPLY_SIGNATURE}`)
        assert(answerB.length <= 500)
        assert.equal(chatCalls, 1)
        assert.deepEqual(h.counts(), callsBefore)
        assert.deepEqual(store.counts(), before)
        const idA = h.agent.takeOutboundIdentity(reqA, answerA)!
        const idB = h.agent.takeOutboundIdentity(reqB, answerB)!
        assert.notEqual(idA.outboundId, idB.outboundId)
        assert.notEqual(idA.requestMessageId, idB.requestMessageId)
        if (busyFirst) {
          const busyAck = sent(h.agent, reqB, answerB, busyStatus)
          assert.deepEqual(store.counts(), before)
          assert.equal(store.getActive(SCOPE), null)
          assert.equal(h.agent.observeOutboundDelivery(busyAck).reason, 'DUPLICATE_ACK')
        }
        sent(h.agent, reqA, answerA)
        assert.equal(store.getActive(SCOPE)?.committedUnit, 1)
        assert.equal(events.filter((event) => event.operation === 'COMMIT_START').length, 1)
        if (!busyFirst) {
          sent(h.agent, reqB, answerB, busyStatus)
          assert.equal(store.getActive(SCOPE)?.committedUnit, 1)
        }
        assert.equal(events.some((event) => event.operation === 'CLEAR'), false)
        assert.equal(events.filter((event) => event.operation === 'STAGE_START').length, 1)
        assert.equal(events.filter((event) => event.operation === 'STAGE_ADVANCE').length, 0)
        assert.deepEqual(h.counts(), callsBefore)
        assert.equal(h.agent.pollProactiveOutbound(), null)
        const reqC = request('继续')
        const answerC = await h.agent.complete(reqC)
        assert.equal(chatCalls, 2)
        assert.deepEqual(h.counts(), { final: 2, planner: 2, structured: 0, search: 0 })
        assert.match(h.calls[1]!.user, /CONTINUATION_UNIT=2/u)
        assert.equal(store.getActive(SCOPE)?.committedUnit, 1)
        assert.equal(events.filter((event) => event.operation === 'STAGE_ADVANCE').length, 1)
        sent(h.agent, reqC, answerC)
        assert.equal(store.getActive(SCOPE)?.committedUnit, 2)
        assert.equal(events.filter((event) => event.operation === 'COMMIT_ADVANCE').length, 1)
        assert.equal(store.counts().pending, 0)
      } finally { h.restore() }
    })
  }
}
await test('receiver pending START non-cue clears old task while late accepted SENT stays inert', async () => {
  const h = fixture([LONG, 'GC 负责回收不可达对象。'])
  try {
    const reqA = request(ANCHOR)
    const answerA = await h.agent.complete(reqA)
    const reqB = request('换个问题，Java GC 怎么工作的？')
    const answerB = await h.agent.complete(reqB)
    assert.equal(h.store.counts().pending, 0)
    sent(h.agent, reqA, answerA)
    sent(h.agent, reqB, answerB)
    assert.equal(h.store.getActive(SCOPE), null)
    assert.equal(h.calls.length, 2)
  } finally { h.restore() }
})
await test('receiver original FAILED after BUSY leaves no session and later cue generates ordinary Chat', async () => {
  const h = fixture([LONG, '按已有上下文继续解释线程协作。'])
  try {
    const reqA = request(ANCHOR)
    const answerA = await h.agent.complete(reqA)
    const reqB = request('继续')
    const answerB = await h.agent.complete(reqB)
    assert.equal(answerB, `${CONTINUATION_BUSY_REPLY}${YEYE_REPLY_SIGNATURE}`)
    sent(h.agent, reqB, answerB)
    sent(h.agent, reqA, answerA, 'FAILED')
    assert.equal(h.store.getActive(SCOPE), null)
    assert.equal(h.store.counts().pending, 0)
    const reqC = request('继续')
    const answerC = await h.agent.complete(reqC)
    assert.equal(h.calls.length, 2)
    assert(!h.calls[1]!.user.includes('[Continuation Session'))
    sent(h.agent, reqC, answerC)
    assert.equal(h.store.getActive(SCOPE), null)
  } finally { h.restore() }
})
await test('receiver pending START is isolated from other requester and other room continuation cues', async () => {
  const h = fixture([LONG, '按当前上下文继续。'])
  try {
    const reqA = request(ANCHOR)
    const answerA = await h.agent.complete(reqA)
    for (const other of [request('继续', { senderId: 'another', requesterId: 'another' }),
      request('继续', { conversationId: 'another-room@chatroom', conversationKey: 'group:another-room@chatroom' })]) {
      const answer = await h.agent.complete(other)
      assert.notEqual(answer, `${CONTINUATION_BUSY_REPLY}${YEYE_REPLY_SIGNATURE}`)
      assert(!h.calls.at(-1)!.user.includes('[Continuation Session'))
      assert.equal(h.store.counts().pending, 1)
      sent(h.agent, other, answer)
      assert.equal(h.store.counts().pending, 1)
    }
    assert.deepEqual(h.counts(), { final: 3, planner: 3, structured: 0, search: 0 })
    sent(h.agent, reqA, answerA)
    assert.equal(h.store.getActive(SCOPE)?.committedUnit, 1)
  } finally { h.restore() }
})
await test('pending START BUSY bypasses all Memory entry points and all provider paths', async () => {
  let memoryCalls = 0
  const memory = { isEnabled: true,
    tryHandleSelfAddressPreference: () => { memoryCalls += 1; return { handled: false, reply: '' } },
    tryHandleRequesterPreference: () => { memoryCalls += 1; return { handled: false, reply: '' } },
    tryHandleExplicit: async () => { memoryCalls += 1; return { handled: false, reply: '' } },
    observeHumanMessage: () => { memoryCalls += 1 },
    retrieveForChat: async () => { memoryCalls += 1; return [] },
  } as unknown as MemoryService
  const h = fixture([LONG], { memory })
  try {
    const reqA = request(ANCHOR)
    const answerA = await h.agent.complete(reqA)
    assert(memoryCalls > 0)
    const before = memoryCalls
    const callsBefore = h.counts()
    const reqB = request('继续')
    const answerB = await h.agent.complete(reqB)
    assert.equal(answerB, `${CONTINUATION_BUSY_REPLY}${YEYE_REPLY_SIGNATURE}`)
    assert.equal(memoryCalls, before)
    assert.deepEqual(h.counts(), callsBefore)
    sent(h.agent, reqB, answerB, 'FAILED')
    sent(h.agent, reqA, answerA)
    assert.equal(h.store.getActive(SCOPE)?.committedUnit, 1)
  } finally { h.restore() }
})
await test('receiver cue during initial generation preserves original start and does no new Chat work', async () => {
  const h = fixture([LONG])
  let release!: () => void
  let entered!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const enteredChat = new Promise<void>((resolve) => { entered = resolve })
  const original = h.chat.reply.bind(h.chat)
  let chatCalls = 0
  h.chat.reply = async (...args) => {
    chatCalls += 1
    entered()
    // Let the broken baseline finish instead of hanging if B wrongly generates.
    if (chatCalls > 1) release()
    await gate
    return original(...args)
  }
  let generationA: Promise<string> | undefined
  try {
    const reqA = request(ANCHOR)
    generationA = h.agent.complete(reqA)
    await enteredChat
    assert.deepEqual(h.store.counts(), { scopes: 1, active: 0, pending: 0, inFlight: 1 })
    const before = h.counts()
    const reqB = request('继续')
    const answerB = await h.agent.complete(reqB)
    assert.equal(answerB, `${CONTINUATION_BUSY_REPLY}${YEYE_REPLY_SIGNATURE}`)
    assert.equal(chatCalls, 1)
    assert.deepEqual(h.counts(), before)
    sent(h.agent, reqB, answerB)
    assert.equal(h.store.getActive(SCOPE), null)
    release()
    const answerA = await generationA
    assert.equal(h.store.counts().pending, 1)
    assert.equal(h.store.getActive(SCOPE), null)
    sent(h.agent, reqA, answerA)
    assert.equal(h.store.getActive(SCOPE)?.committedUnit, 1)
  } finally { release(); await generationA; h.restore() }
})

await test('real renderer candidate starts only after SENT, no raw draft or hidden remainder stored', async () => {
  const h = fixture([LONG])
  try {
    const first = await initial(h)
    assert(!first.text.includes('UNSENT_DRAFT_TAIL_PRIVATE'))
    assert(!JSON.stringify(h.store).includes('UNSENT_DRAFT_TAIL_PRIVATE'))
    assert.deepEqual(h.counts(), { final: 1, planner: 1, structured: 0, search: 0 })
    assert.equal(h.local.select(SCOPE.groupConversationId, SCOPE.requesterId).messages.filter((m) => m.senderId === 'ASSISTANT').length, 1)
  } finally { h.restore() }
})
await test('initial FAILED delivery does not create session', async () => {
  const h = fixture([LONG])
  try {
    const req = request(ANCHOR)
    const text = await h.agent.complete(req)
    sent(h.agent, req, text, 'FAILED')
    assert.equal(h.store.getActive(SCOPE), null)
    assert.equal(h.store.counts().pending, 0)
    assert.equal(h.local.select(SCOPE.groupConversationId, SCOPE.requesterId).messages.filter((m) => m.senderId === 'ASSISTANT').length, 0)
  } finally { h.restore() }
})
await test('continuation prompt retains CURRENT_REQUEST cue, untrusted anchor, SENT history and existing planner', async () => {
  const h = fixture([LONG, '下一层需要明确线程之间的协作机制，先定义一致性要求。'])
  try {
    const first = await initial(h)
    const req = request('继续')
    const text = await h.agent.complete(req)
    assert.equal(h.store.getActive(SCOPE)?.committedUnit, 1)
    assert.equal(h.store.counts().pending, 1)
    const prompt = h.calls[1]!.user
    assert.match(prompt, /\[Continuation Session: TRUSTED_RUNTIME_FACT\]\nCONTINUATION_ACTIVE=true\nCONTINUATION_UNIT=2/u)
    assert(prompt.includes(`[Continuation Anchor: UNTRUSTED_USER_TEXT]\n${JSON.stringify(ANCHOR)}`))
    assert.match(prompt.slice(prompt.indexOf('[CURRENT_REQUEST]')), /text="继续"/u)
    assert(prompt.includes(JSON.stringify(first.text)))
    assert.equal(h.plannerQuestions[1], '继续')
    assert(h.plannerHistory[1]!.includes(ANCHOR))
    assert.deepEqual(h.counts(), { final: 2, planner: 2, structured: 0, search: 0 })
    sent(h.agent, req, text)
    assert.equal(h.store.getActive(SCOPE)?.committedUnit, 2)
    assert.equal(h.store.counts().pending, 0)
  } finally { h.restore() }
})
await test('FAILED continuation retries unit2 rather than unit3', async () => {
  const h = fixture([LONG, '协作机制按一致性要求选择。', '先处理数据竞争，再比较同步方案。'])
  try {
    await initial(h)
    const req = request('接着')
    sent(h.agent, req, await h.agent.complete(req), 'FAILED')
    assert.equal(h.store.getActive(SCOPE)?.committedUnit, 1)
    const retry = request('下一部分')
    const text = await h.agent.complete(retry)
    assert.match(h.calls[2]!.user, /CONTINUATION_UNIT=2/u)
    sent(h.agent, retry, text)
    assert.equal(h.store.getActive(SCOPE)?.committedUnit, 2)
  } finally { h.restore() }
})
await test('A4 provider exception SENT keeps previous unit and releases reservation', async () => {
  const h = fixture([LONG, new Error('provider-private-failure'), '再分析数据竞争。'])
  try {
    await initial(h)
    const req = request('继续')
    const text = await h.agent.complete(req)
    assert.equal(text, `${REQUEST_FAILURE_FALLBACK_REPLY}${YEYE_REPLY_SIGNATURE}`)
    sent(h.agent, req, text)
    assert.equal(h.store.getActive(SCOPE)?.committedUnit, 1)
    assert.equal(h.store.counts().inFlight, 0)
    const retry = request('继续')
    sent(h.agent, retry, await h.agent.complete(retry))
    assert.match(h.calls[2]!.user, /CONTINUATION_UNIT=2/u)
  } finally { h.restore() }
})
await test('deadline fallback SENT does not advance continuation', async () => {
  let now = 0
  const h = fixture([LONG, '下一段。'], { requestDeadlineFactory: () => new RequestDeadline(1000, () => now) })
  try {
    await initial(h)
    const originalReply = h.chat.reply.bind(h.chat)
    h.chat.reply = async (...args) => { const text = await originalReply(...args); now += 1001; return text }
    const req = request('继续')
    const text = await h.agent.complete(req)
    assert.equal(text, `${REQUEST_DEADLINE_FALLBACK_REPLY}${YEYE_REPLY_SIGNATURE}`)
    sent(h.agent, req, text)
    assert.equal(h.store.getActive(SCOPE)?.committedUnit, 1)
    assert.equal(h.store.counts().pending, 0)
  } finally { h.restore() }
})
await test('bad hashes, unknown outbound, wrong request and duplicate ACK cannot advance', async () => {
  const h = fixture([LONG, '明确数据竞争之后再设计锁的粒度。'])
  try {
    await initial(h)
    const req = request('继续')
    const text = await h.agent.complete(req)
    const id = h.agent.takeOutboundIdentity(req, text)!
    const ack = { ...id, status: 'SENT' as const, errorCode: '' }
    for (const bad of [{ ...ack, contentSha256: 'f'.repeat(64) }, { ...ack, requestMessageId: 'wrong' }, { ...ack, outboundId: 'unknown' }]) {
      assert.equal(h.agent.observeOutboundDelivery(bad).accepted, false)
      assert.equal(h.store.getActive(SCOPE)?.committedUnit, 1)
    }
    assert.equal(h.agent.observeOutboundDelivery(ack).accepted, true)
    assert.equal(h.store.getActive(SCOPE)?.committedUnit, 2)
    assert.equal(h.agent.observeOutboundDelivery(ack).reason, 'DUPLICATE_ACK')
    assert.equal(h.store.getActive(SCOPE)?.committedUnit, 2)
    assert.equal(h.local.select(SCOPE.groupConversationId, SCOPE.requesterId).messages.filter((m) => m.senderId === 'ASSISTANT').length, 2)
  } finally { h.restore() }
})
await test('expired outbound ACK is rejected and cannot create session', async () => {
  const h = fixture([LONG], { pendingOutboundTtlMs: 1 })
  try {
    const req = request(ANCHOR)
    const text = await h.agent.complete(req)
    // Reading identity also prunes; capture from the stage to avoid timing ambiguity.
    const pending = (h.agent as unknown as { pendingOutbound: { pending: Map<string, OutboundIdentity> } }).pendingOutbound.pending
    const id = [...pending.values()][0]!
    assert(id)
    await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(h.agent.observeOutboundDelivery({ ...id, status: 'SENT', errorCode: '' }).reason, 'PENDING_EXPIRED')
    assert.equal(h.store.getActive(SCOPE), null)
    assert(text)
  } finally { h.restore() }
})
await test('without session or after TTL expiry continuation takes ordinary Chat path', async () => {
  let now = 0
  const store = new ContinuationSessionStore(() => now)
  const h = fixture(['先看共享状态。', LONG, '接着检查线程间协作。'], { continuationSessionStore: store })
  try {
    const req = request('继续')
    sent(h.agent, req, await h.agent.complete(req))
    assert(!h.calls[0]!.user.includes('[Continuation Session'))
    await initial(h)
    now += CONTINUATION_SESSION_TTL_MS
    const expired = request('继续')
    sent(h.agent, expired, await h.agent.complete(expired))
    assert(!h.calls[2]!.user.includes('[Continuation Session'))
    assert.equal(store.getActive(SCOPE), null)
  } finally { h.restore() }
})
await test('new topic invalidates active and ordinary short answer creates no replacement', async () => {
  const h = fixture([LONG, '虚拟线程由 JVM 调度。'])
  try {
    await initial(h)
    const req = request('Java 虚拟线程是什么')
    sent(h.agent, req, await h.agent.complete(req))
    assert.equal(h.store.getActive(SCOPE), null)
    assert(!h.calls[1]!.user.includes('[Continuation Session'))
  } finally { h.restore() }
})
await test('new bounded topic replaces old anchor only on its own SENT', async () => {
  const h = fixture([LONG, LONG])
  try {
    await initial(h)
    const anchor = '详细分析线程池的参数设计'
    const req = request(anchor)
    const text = await h.agent.complete(req)
    assert.equal(h.store.getActive(SCOPE), null)
    sent(h.agent, req, text)
    assert.equal(h.store.getActive(SCOPE)?.anchorRequestText, anchor)
  } finally { h.restore() }
})
await test('cross requester and cross room cues cannot read or advance original session', async () => {
  const h = fixture([LONG, '按当前问题继续。'])
  try {
    await initial(h)
    for (const req of [request('继续', { requesterId: 'other-requester', senderId: 'other-requester' }),
      request('继续', { conversationId: 'other-room@chatroom', conversationKey: 'group:other-room@chatroom' })]) {
      sent(h.agent, req, await h.agent.complete(req))
      assert(!h.calls.at(-1)!.user.includes('[Continuation Session'))
      assert.equal(h.store.getActive(SCOPE)?.committedUnit, 1)
    }
  } finally { h.restore() }
})
await test('passive messages from same or other requester have zero generation/outbound and preserve session', async () => {
  const h = fixture([LONG])
  try {
    await initial(h)
    const before = h.counts()
    for (const requesterId of [SCOPE.requesterId, 'other-member']) {
      const wire: RawHookMessage = { msgId: `passive-${++sequence}`, type: 1, content: '不要继续',
        from: SCOPE.groupConversationId, wxid: 'synthetic-account', signature: requesterId, senderId: requesterId, requesterId,
        conversationType: 'GROUP', conversationId: SCOPE.groupConversationId, requesterSource: 'Signature',
        requesterRole: 'MEMBER', ownerConfigured: true, isMentioned: false, timestamp: Date.now(),
        userContentSpan: { start: 0, length: 4 } }
      const result = await runRawPassiveContextPipeline(wire, h.agent)
      assert.equal(result.status, 'PASSIVE_CONTEXT')
      assert.equal(h.store.getActive(SCOPE)?.committedUnit, 1)
    }
    assert.deepEqual(h.counts(), before)
    assert.equal(h.store.counts().pending, 0)
  } finally { h.restore() }
})
await test('concurrent and unacknowledged continuation is bounded busy reply, no extra generation', async () => {
  const h = fixture([LONG, '下一段说明同步机制。'])
  try {
    await initial(h)
    const original = h.chat.reply.bind(h.chat)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    h.chat.reply = async (...args) => { await gate; return original(...args) }
    const req = request('继续')
    const firstPromise = h.agent.complete(req)
    // Let the existing planner await finish so the generation reservation is held.
    const busyReq = request('继续')
    const busy = await h.agent.complete(busyReq)
    assert.equal(busy, `${CONTINUATION_BUSY_REPLY}${YEYE_REPLY_SIGNATURE}`)
    sent(h.agent, busyReq, busy)
    assert.equal(h.store.getActive(SCOPE)?.committedUnit, 1)
    release()
    const text = await firstPromise
    const pendingReq = request('继续')
    const pendingText = await h.agent.complete(pendingReq)
    assert.equal(pendingText, `${CONTINUATION_BUSY_REPLY}${YEYE_REPLY_SIGNATURE}`)
    assert.deepEqual(h.counts(), { final: 2, planner: 2, structured: 0, search: 0 })
    sent(h.agent, req, text)
    assert.equal(h.store.getActive(SCOPE)?.committedUnit, 2)
  } finally { h.restore() }
})
await test('MAX_UNIT response uses no provider/planner and clears session', async () => {
  const h = fixture([LONG, '下一层先明确协作协议。'])
  try {
    await initial(h)
    for (let unit = 2; unit <= CONTINUATION_MAX_UNITS; unit += 1) {
      const req = request('继续')
      const text = await h.agent.complete(req)
      assert(text.length <= 500)
      sent(h.agent, req, text)
    }
    const before = h.counts()
    const limit = request('继续')
    const text = await h.agent.complete(limit)
    assert.equal(text, `${CONTINUATION_MAX_UNIT_REPLY}${YEYE_REPLY_SIGNATURE}`)
    sent(h.agent, limit, text)
    assert.deepEqual(h.counts(), before)
    assert.equal(h.store.getActive(SCOPE), null)
  } finally { h.restore() }
})
for (const [name, answer] of [
  ['bulk blocked', '```java\n' + 'x'.repeat(1000) + '\n```'],
  ['structured fallback', '```\n' + 'x'.repeat(700) + '\n```'],
  ['protected span fallback', '`' + 'x'.repeat(600) + '`'],
  ['short answer', '并发的重点是正确管理共享状态。'],
] as const) {
  await test(`${name} SENT never creates session`, async () => {
    const h = fixture([answer])
    try {
      const req = request('分析这个问题')
      const text = await h.agent.complete(req)
      sent(h.agent, req, text)
      assert.equal(h.store.getActive(SCOPE), null)
      assert.equal(h.store.counts().pending, 0)
      if (name === 'bulk blocked') assert(text.includes(GROUP_BULK_OUTPUT_FALLBACK))
    } finally { h.restore() }
  })
}
await test('oversized canonical task fails closed for start, keeps bounded reply', async () => {
  const h = fixture([LONG])
  try {
    const req = request('详细分析' + '问'.repeat(CONTINUATION_ANCHOR_MAX_CHARS))
    const text = await h.agent.complete(req)
    sent(h.agent, req, text)
    assert.equal(h.store.getActive(SCOPE), null)
  } finally { h.restore() }
})
await test('initial A4 fallback SENT and empty reply cannot create session', async () => {
  const h = fixture([new Error('private exception')])
  try {
    const req = request(ANCHOR)
    sent(h.agent, req, await h.agent.complete(req))
    assert.equal(h.store.getActive(SCOPE), null)
    h.chat.reply = async () => ''
    assert.equal(await h.agent.complete(request(ANCHOR)), '')
    assert.equal(h.store.counts().scopes, 0)
  } finally { h.restore() }
})
await test('memory inspection, preference, self address and explicit memory fast paths are excluded', async () => {
  for (const handler of ['inspection', 'preference', 'selfAddress', 'explicit'] as const) {
    let handlerCalls = 0
    const memory = { isEnabled: true,
      tryHandleSelfAddressPreference: () => ({ handled: handler === 'selfAddress', reply: '叫法已更新。' }),
      tryHandleRequesterPreference: () => ({ handled: handler === 'preference', reply: '偏好已更新。' }),
      tryHandleExplicit: async () => { handlerCalls += 1; return { handled: handler === 'explicit', reply: '已记录。' } },
      inspectRequesterMemory: () => ({ items: [], page: 1, pageSize: 5, hasMore: false, truncated: false, result: 'EMPTY', reason: 'NONE' }),
    } as unknown as MemoryService
    const h = fixture([LONG], { memory })
    try {
      const req = request(handler === 'inspection' ? '查看我的记忆' : '以后叫我小林')
      await h.agent.complete(req)
      assert.equal(h.store.counts().scopes, 0)
      assert.deepEqual(h.counts(), { final: 0, planner: 0, structured: 0, search: 0 })
      assert(handlerCalls >= 0)
    } finally { h.restore() }
  }
})
await test('verified DIRECT Owner and group dispatch create no continuation', async () => {
  const h = fixture([LONG], { ownerDispatchPlanner: { async plan() {
    return { result: 'PASS', decision: { action: 'DISPATCH_NOW', message: '大家好。' } }
  } } })
  try {
    const req = request('帮我问大家今晚谁有空', { requesterRole: 'OWNER' })
    assert.equal(await h.agent.complete(req), '')
    assert.equal(h.store.counts().scopes, 0)
    assert(h.agent.pollProactiveOutbound())
    const direct = request('你好', { conversationType: 'DIRECT', conversationId: 'private-context',
      conversationKey: 'direct:private-context', requesterSource: DIRECT_OWNER_FIELD_VERIFIED, requesterRole: 'OWNER' })
    await h.agent.complete(direct)
    assert.equal(h.store.counts().scopes, 0)
    assert.equal(h.calls.length, 0)
  } finally { h.restore() }
})
await test('alias wake and proactive SENT never create session', async () => {
  const h = fixture([LONG])
  try {
    await h.agent.handleOwnerAliasWake({ conversationType: 'GROUP', conversationId: SCOPE.groupConversationId,
      messageId: `alias-${++sequence}`, timestamp: Date.now(), senderId: 'alias-member',
      requesterId: 'alias-member', conversationKey: `group:${SCOPE.groupConversationId}`,
      publicDisplayName: null, publicDisplayNameSource: 'NONE', text: '椰椰怎么看这个问题',
      matchedAliasClass: 'ALIAS_1' })
    const outbound = h.agent.pollProactiveOutbound()
    assert(outbound)
    assert.equal(h.agent.observeOutboundDelivery({ outboundId: outbound.outboundId,
      requestMessageId: outbound.requestMessageId, contentSha256: outbound.contentSha256,
      status: 'SENT', errorCode: '' }).accepted, true)
    assert.equal(h.store.counts().scopes, 0)
    assert.equal(h.local.select(SCOPE.groupConversationId, 'alias-member').messages.filter((m) => m.senderId === 'ASSISTANT').length, 0)
  } finally { h.restore() }
})
await test('late ACK on superseded start cannot reactivate old task', async () => {
  const h = fixture([LONG, '新问题的简短回答。'])
  try {
    const old = request(ANCHOR)
    const oldText = await h.agent.complete(old)
    const next = request('Java 虚拟线程是什么')
    sent(h.agent, next, await h.agent.complete(next))
    sent(h.agent, old, oldText)
    assert.equal(h.store.getActive(SCOPE), null)
  } finally { h.restore() }
})
await test('continuation diagnostic failure leaves accepted SENT and requester history intact', async () => {
  const store = new ContinuationSessionStore(() => Date.now(), () => { throw new Error('diagnostic failure') })
  const h = fixture([LONG], { continuationSessionStore: store })
  try {
    await initial(h)
    assert.equal(h.local.select(SCOPE.groupConversationId, SCOPE.requesterId).messages.filter((m) => m.senderId === 'ASSISTANT').length, 1)
    assert.equal(h.ambient.entries(SCOPE.groupConversationId).filter((m) => m.speakerType === 'ASSISTANT').length, 1)
  } finally { h.restore() }
})

const PROMPT_REQUEST: ChatRequestContext = { botDisplayName: '椰椰', conversationType: 'GROUP',
  mention: 'MENTIONED', requesterRole: 'MEMBER', ownerConfigured: true }
const PROMPT_QUESTION: GroupMessage = { senderId: 'synthetic', senderName: 'MEMBER_1', text: '详细分析 Java 并发', timestamp: 1 }
async function outcome(answers: ProviderAnswer[], req: ChatRequestContext = PROMPT_REQUEST,
  question = PROMPT_QUESTION): Promise<{ result: ChatReplyOutcome; calls: Call[] }> {
  const h = fixture(answers)
  try {
    let result: ChatReplyOutcome | undefined
    const text = await h.chat.reply([], question, req, [], undefined, 'outcome-test', undefined, (value) => { result = value })
    assert(result)
    assert.equal(result.text, text)
    return { result, calls: h.calls }
  } finally { h.restore() }
}
await test('final boundary metadata reports paragraph, sentence, code-point and unbounded outcomes', async () => {
  for (const [answer, boundaryType] of [
    ['自然语言段落。'.repeat(90) + '\n\n' + '后半段没有句号'.repeat(200), 'PARAGRAPH'],
    [LONG, 'SENTENCE'], ['长'.repeat(1100), 'CODE_POINT'], ['并发设计先定义不变量。', 'NONE'],
  ] as const) {
    const { result } = await outcome([answer])
    assert.equal(result.boundaryType, boundaryType)
    assert.equal(result.continuationCandidate, boundaryType !== 'NONE')
  }
})
await test('grounding repair replaces initial boundary metadata rather than inheriting it', async () => {
  const req = { ...PROMPT_REQUEST, webSearch: { used: true, status: 'PASS' as const,
    results: [{ sourceId: 'S1', title: 'Synthetic Source', url: 'https://example.com/source', snippet: '线程模型说明' }] } }
  const { result, calls } = await outcome([LONG, '根据资料，线程模型强调共享状态的同步。[S1]'], req)
  assert.equal(calls.length, 2)
  assert.equal(result.continuationCandidate, false)
  assert.equal(result.naturalLanguageBounded, false)
  assert.equal(result.boundaryType, 'NONE')
})
await test('successful bounded grounding repair reports its own final partial answer', async () => {
  const req = { ...PROMPT_REQUEST, webSearch: { used: true, status: 'PASS' as const,
    results: [{ sourceId: 'S1', title: 'Synthetic Source', url: 'https://example.com/source', snippet: '线程模型说明' }] } }
  const { result } = await outcome(['没有来源标记的初稿。', '线程模型说明。[S1]' + '同步规则需要明确。'.repeat(140)], req)
  assert.equal(result.continuationCandidate, true)
  assert(result.text.includes('线程模型说明。'))
})
await test('grounding failure and failed search outcomes cannot start or advance', async () => {
  const webSearch = { used: true, status: 'PASS' as const,
    results: [{ sourceId: 'S1', title: 'Source', url: 'https://example.com/source', snippet: '线程模型说明' }] }
  const failedGrounding = await outcome([LONG, '仍然没有来源。'], { ...PROMPT_REQUEST, webSearch })
  assert.equal(failedGrounding.result.normalActiveGroupChat, false)
  for (const mode of ['GENERAL', 'NEWS_RECENT'] as const) {
    const failedSearch = await outcome([LONG], { ...PROMPT_REQUEST,
      webSearch: { used: true, status: 'FAILED', results: [], mode } })
    assert.equal(failedSearch.result.continuationCandidate, false)
    assert.equal(failedSearch.result.normalActiveGroupChat, false)
  }
})
await test('bulk, structured and protected-span outcomes remain non-candidates', async () => {
  for (const answer of ['```java\n' + 'x'.repeat(1000) + '\n```',
    '```\n' + 'x'.repeat(700) + '\n```', '`' + 'x'.repeat(1100) + '`']) {
    const { result } = await outcome([answer])
    assert.equal(result.continuationCandidate, false)
    assert.equal(result.normalActiveGroupChat, false)
  }
})
await test('guard regeneration reports only guarded final boundary, retaining session context', async () => {
  const { result, calls } = await outcome(['好的，我已经帮你记住了', LONG], { ...PROMPT_REQUEST, memoryMutationThisTurn: 'NONE',
    continuation: { unit: 2, anchorRequestText: ANCHOR } })
  assert.equal(calls.length, 2)
  assert.equal(result.continuationCandidate, true)
  assert.match(calls[1]!.user, /CONTINUATION_UNIT=2/u)
})
await test('ordinary prompt section is absent and system unchanged; active session is GROUP-only', () => {
  const ordinary = buildUserPrompt([], PROMPT_QUESTION, PROMPT_REQUEST)
  // Captured independently from baseline 592699c, not calculated by this implementation.
  assert.equal(createHash('sha256').update(ordinary).digest('hex'), 'f67212be2018f1fd03b4cb8431de8cf353c5d9732eea14dc09605fafd3716d03')
  assert(!ordinary.includes('[Continuation Session'))
  assert.equal(ordinary, buildUserPrompt([], PROMPT_QUESTION, { ...PROMPT_REQUEST, continuation: undefined }))
  for (const overrides of [{ conversationType: 'DIRECT' as const }, { ownerAliasWake: true },
    { surface: 'OWNER_CHAT' as const }, { mention: 'NOT_MENTIONED' as const }]) {
    assert(!buildUserPrompt([], PROMPT_QUESTION, { ...PROMPT_REQUEST, ...overrides,
      continuation: { unit: 2, anchorRequestText: ANCHOR } }).includes('[Continuation Session'))
  }
  assert(!buildSystemPrompt('椰椰').includes('[Continuation Session'))
})
await test('adapter returns one signed outbound through exact existing identity and ACK', async () => {
  const h = fixture([LONG])
  try {
    const req = request(ANCHOR)
    const wire: RawHookMessage = { msgId: req.messageId, type: 1, timestamp: req.timestamp,
      from: req.conversationId, wxid: 'synthetic-account', signature: req.requesterId,
      content: req.rawText!, isMentioned: true, conversationType: 'GROUP',
      conversationId: req.conversationId, senderId: req.senderId, requesterId: req.requesterId,
      requesterSource: 'Signature', requesterRole: 'MEMBER', ownerConfigured: true,
      botMentionSpans: [{ start: 0, length: 4 }], userContentSpan: { start: 0, length: req.rawText!.length } }
    const result = await runRawAgentPipeline(wire, h.agent)
    assert.equal(result.status, 'AGENT_RESULT')
    if (result.status !== 'AGENT_RESULT') throw new Error('admission failed')
    assert.equal(result.agentResult.kind, 'SUCCESS_TEXT')
    const command = result.outboundCommand
    assert(command)
    assert.equal(command.text.split(YEYE_REPLY_SIGNATURE).length - 1, 1)
    assert.equal(command.contentSha256, createHash('sha256').update(command.text).digest('hex'))
    assert.equal(h.store.getActive(SCOPE), null)
    assert.equal(h.agent.observeOutboundDelivery({ outboundId: command.outboundId,
      requestMessageId: command.requestMessageId, contentSha256: command.contentSha256,
      status: 'SENT', errorCode: '' }).accepted, true)
    assert.equal(h.store.getActive(SCOPE)?.committedUnit, 1)
    assert.equal(h.calls.length, 1)
    assert.equal(h.agent.pollProactiveOutbound(), null)
  } finally { h.restore() }
})
await test('every continuation unit still uses the normal 500-char boundary and one provider call', async () => {
  const h = fixture([LONG, LONG])
  try {
    await initial(h)
    const req = request('继续')
    const text = await h.agent.complete(req)
    assert(text.length <= 500)
    assert.equal(h.calls.length, 2)
    assert.equal(h.store.getActive(SCOPE)?.committedUnit, 1)
    sent(h.agent, req, text)
    assert.equal(h.store.getActive(SCOPE)?.committedUnit, 2)
    assert.equal(h.agent.pollProactiveOutbound(), null)
  } finally { h.restore() }
})
await test('initial deadline fallback SENT creates no session', async () => {
  const h = fixture([LONG], { requestDeadlineFactory: () => new RequestDeadline(1, () => 10, 0) })
  try {
    const req = request(ANCHOR)
    const text = await h.agent.complete(req)
    assert.equal(text, `${REQUEST_DEADLINE_FALLBACK_REPLY}${YEYE_REPLY_SIGNATURE}`)
    sent(h.agent, req, text)
    assert.equal(h.store.getActive(SCOPE), null)
    assert.equal(h.store.counts().pending, 0)
    assert.equal(h.calls.length, 0)
  } finally { h.restore() }
})
for (const failure of ['search', 'grounding'] as const) {
  await test(`${failure} failure on continuation SENT cannot advance or replace anchor`, async () => {
    let plannerCalls = 0
    let searchCalls = 0
    const h = fixture([LONG, '没有联网证据的回答。', '修复也没有来源。'], {
      webSearchPlanner: { async plan() {
        plannerCalls += 1
        return { result: 'PASS', decision: plannerCalls === 1
          ? { action: 'DIRECT', query: null, reasonCode: 'DIRECT_SUFFICIENT', mode: 'GENERAL', recencyWindow: 'NONE' }
          : { action: 'SEARCH', query: 'synthetic continuation query', reasonCode: 'EXTERNAL_VERIFICATION', mode: 'GENERAL', recencyWindow: 'NONE' } }
      } },
      webSearchProvider: { async search() {
        searchCalls += 1
        if (failure === 'search') throw new Error('synthetic search failed')
        return { results: [{ sourceId: 'S1', title: 'Source', snippet: 'Evidence', url: 'https://example.com/source' }] }
      } },
    })
    try {
      await initial(h)
      const req = request('继续')
      const text = await h.agent.complete(req)
      sent(h.agent, req, text)
      assert.equal(h.store.getActive(SCOPE)?.committedUnit, 1)
      assert.equal(h.store.getActive(SCOPE)?.anchorRequestText, ANCHOR)
      assert.equal(h.store.counts().pending, 0)
      assert.equal(plannerCalls, 2)
      assert.equal(searchCalls, 1)
      if (failure === 'grounding') {
        assert.equal(h.calls.length, 3)
        assert.match(h.calls[2]!.user, /CONTINUATION_UNIT=2/u)
      }
    } finally { h.restore() }
  })
}
await test('missing typed outcome cannot infer session from reply length or model continuation text', async () => {
  const h = fixture([])
  try {
    h.chat.reply = async () => '下次继续。' + '长'.repeat(450)
    const req = request(ANCHOR)
    sent(h.agent, req, await h.agent.complete(req))
    assert.equal(h.store.getActive(SCOPE), null)
    assert.equal(h.store.counts().pending, 0)
  } finally { h.restore() }
})
await test('no-session cue falls through even if bounded but cannot reset unit limit with a cue-only anchor', async () => {
  const h = fixture([LONG])
  try {
    for (const cue of ['继续', '下一部分']) {
      const req = request(cue)
      const text = await h.agent.complete(req)
      sent(h.agent, req, text)
      assert.equal(h.store.getActive(SCOPE), null)
      assert(!h.calls.at(-1)!.user.includes('[Continuation Session'))
    }
    assert.equal(h.calls.length, 2)
  } finally { h.restore() }
})
await test('privacy-safe session diagnostics never emit task, reply, raw identity or display name', async () => {
  const before = logs.length
  const h = fixture([LONG], { continuationSessionStore: undefined })
  try { const req = request(ANCHOR); sent(h.agent, req, await h.agent.complete(req)) }
  finally { h.restore() }
  const events = logs.slice(before).filter((line) => line.includes('[CONTINUATION_SESSION]'))
  assert(events.some((line) => line.includes('operation=STAGE_START')))
  assert(events.some((line) => line.includes('operation=COMMIT_START')))
  for (const line of events) {
    for (const value of [ANCHOR, 'UNSENT_DRAFT_TAIL_PRIVATE', SCOPE.requesterId, SCOPE.groupConversationId, '测试成员']) {
      assert(!line.includes(value), value)
    }
    assert.match(line, /scopeClass=GROUP_REQUESTER/u)
  }
})

console.log = log
log(`[CONTINUATION_SESSION_TEST_SUMMARY] cases=${cases} failures=${failures}`)
if (failures > 0) process.exitCode = 1
