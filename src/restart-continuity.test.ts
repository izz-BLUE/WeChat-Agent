import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, mkdirSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { RestartContinuityStore, restartContinuityScopeKey, RESTART_CONTINUITY_TTL_MS,
  RESTART_CONTINUITY_MAX_SCOPES, RESTART_CONTINUITY_MAX_REQUEST_CHARS,
  RESTART_CONTINUITY_MAX_ASSISTANT_CHARS, type RestartContinuityScope } from './restart-continuity.js'
import { PendingOutboundReplyStore, sha256Utf8, DEFAULT_PENDING_OUTBOUND_TTL_MS,
  DEFAULT_PENDING_OUTBOUND_MAX, type OutboundIdentity } from './outbound-delivery.js'
import { RequesterLocalContext } from './requester-local-context.js'
import { GroupAmbientContext } from './group-ambient-context.js'
import { GroupConversationContextAssembler } from './group-conversation-context.js'
import { GroupTopicCapsuleStore } from './group-topic-capsule.js'
import { ContinuationSessionStore, CONTINUATION_BUSY_REPLY, CONTINUATION_MAX_UNIT_REPLY,
  CONTINUATION_MAX_UNITS } from './continuation-session.js'
import { deriveMemberInteractionProfile } from './member-interaction-profile.js'
import { ChatService, buildUserPrompt, REQUEST_DEADLINE_FALLBACK_REPLY,
  type ChatRequestContext } from './chat.js'
import { ProductionChatAgent, REQUEST_FAILURE_FALLBACK_REPLY, type ProductionChatAgentOptions } from './production-agent-receiver.js'
import { RequestDeadline } from './request-deadline.js'
import { decorateYeyeReplySignature as finalizeYeyeReply } from './chat-renderer.js'
import { runRawPassiveContextPipeline, type AgentRequest } from './agent-adapter.js'
import { ProactiveGroupQueue } from './proactive-group-queue.js'
import type { WebSearchPlanInput } from './web-search-planner.js'
import type { GroupMessage } from './context.js'

const root = mkdtempSync(join(tmpdir(), 'wechat-b4-'))
const SCOPE: RestartContinuityScope = { groupConversationId: 'ROOM_RAW_SECRET_123@chatroom', requesterId: 'REQUESTER_RAW_SECRET_456' }
let now = 1_800_000_000_000
let sequence = 0
let cases = 0
let failures = 0
const log = console.log.bind(console)
const logs: string[] = []
console.log = (...values: unknown[]) => { logs.push(values.map(String).join(' ')) }
function path(): string { return join(root, `${++sequence}`, 'snapshot.json') }
function store(filePath = path()): RestartContinuityStore { return new RestartContinuityStore({ filePath, now: () => now }) }
async function test(name: string, body: () => void | Promise<void>): Promise<void> {
  cases += 1
  try { await body(); log(`[RESTART_CONTINUITY_CASE] name=${name} result=PASS`) }
  catch (error) { failures += 1; log(`[RESTART_CONTINUITY_CASE] name=${name} result=FAIL detail=${String(error)}`) }
}
function stage(snapshot: RestartContinuityStore, pending: PendingOutboundReplyStore, requestText: string,
  assistantText: string, scope = SCOPE): OutboundIdentity {
  const identity = pending.stage({ conversationType: 'GROUP', conversationId: scope.groupConversationId,
    replyToSpeakerId: scope.requesterId, requestMessageId: `request-${++sequence}`, text: assistantText, timestamp: now })
  snapshot.stage(scope, requestText, identity)
  return identity
}
function commit(snapshot: RestartContinuityStore, requestText: string, assistantText: string, scope = SCOPE): void {
  const pending = new PendingOutboundReplyStore({ now: () => now })
  const identity = stage(snapshot, pending, requestText, assistantText, scope)
  assert.equal(pending.settle({ ...identity, status: 'SENT', errorCode: '' }, (outbound) => {
    assert(snapshot.commitSent(outbound))
  }).accepted, true)
}
function pairs(snapshot: RestartContinuityStore, scope = SCOPE): string[][] {
  return snapshot.select(scope.groupConversationId, scope.requesterId).map((turn) => [turn.requestText, turn.assistantText])
}
function read(filePath: string): { scopes: Array<{ scopeKey: string; turns: Array<{ requestText: string; assistantText: string }> }> } {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}
function message(text: string, senderName = 'MEMBER_1', timestamp = now, messageId = `live-${++sequence}`): GroupMessage {
  return { text, senderName, timestamp, messageId, senderId: senderName === 'ASSISTANT' ? 'ASSISTANT' : SCOPE.requesterId }
}
function assemble(snapshot?: RestartContinuityStore, local = new RequesterLocalContext({ now: () => now }),
  options: { requesterLocalMaxEntries?: number; requesterLocalMaxChars?: number } = {}, currentSpeakerLabel = 'MEMBER_1') {
  const current = message('第二个呢', currentSpeakerLabel, now + 1)
  return new GroupConversationContextAssembler(local, new GroupAmbientContext(), {
    ...options, restartContinuityStore: snapshot,
  }).assemble({ ...SCOPE, requesterIdentity: SCOPE.requesterId, currentEventId: current.messageId!,
    currentTurn: current, currentSpeakerLabel })
}

try {
await test('round trip restores ordered two pairs, only after restart', () => {
  const file = path(), snapshot = store(file)
  commit(snapshot, 'Q1', 'A1'); now += 1; commit(snapshot, 'Q2', 'A2')
  assert.deepEqual(pairs(snapshot), [])
  assert.deepEqual(pairs(store(file)), [['Q1', 'A1'], ['Q2', 'A2']])
})
await test('third pair evicts oldest, even identical text represents separate events', () => {
  const file = path(), snapshot = store(file)
  commit(snapshot, 'Q1', 'A1'); now += 1; commit(snapshot, 'Q2', 'A2'); now += 1; commit(snapshot, 'Q2', 'A2')
  const restored = store(file).select(SCOPE.groupConversationId, SCOPE.requesterId)
  assert.deepEqual(restored.map((turn) => turn.requestText), ['Q2', 'Q2'])
  assert.notEqual(restored[0]!.eventId, restored[1]!.eventId)
})
for (const delta of [119 * 60 * 1000, RESTART_CONTINUITY_TTL_MS, RESTART_CONTINUITY_TTL_MS + 1]) {
  await test(`TTL inclusive boundary delta=${delta}`, () => {
    const file = path(); commit(store(file), 'Q', 'A')
    const previous = now; now += delta
    assert.equal(pairs(store(file)).length, delta <= RESTART_CONTINUITY_TTL_MS ? 1 : 0)
    now = previous
  })
}
await test('read and write prune expired data, next successful save removes old scopes', () => {
  const file = path(); commit(store(file), 'expired', 'old')
  const restored = store(file); now += RESTART_CONTINUITY_TTL_MS + 1
  assert.deepEqual(pairs(restored), [])
  commit(restored, 'new', 'new', { ...SCOPE, requesterId: 'new-requester' })
  assert(!readFileSync(file, 'utf8').includes('expired'))
})
await test('requester and group isolation, framing collisions and Unicode ids', () => {
  const file = path(), snapshot = store(file)
  const scopes = [SCOPE, { ...SCOPE, requesterId: 'other' }, { ...SCOPE, groupConversationId: 'other' },
    { groupConversationId: 'a:b', requesterId: 'c' }, { groupConversationId: 'a', requesterId: 'b:c' },
    { groupConversationId: '群🙂', requesterId: '成员椰' }]
  scopes.forEach((scope, index) => { commit(snapshot, `Q${index}`, `A${index}`, scope) })
  assert.equal(new Set(scopes.map(restartContinuityScopeKey)).size, scopes.length)
  scopes.forEach((scope, index) => assert.deepEqual(pairs(store(file), scope), [[`Q${index}`, `A${index}`]]))
  assert.deepEqual(pairs(store(file), { ...SCOPE, requesterId: 'unknown' }), [])
})
await test('disk document has exact safe fields and excludes raw scope/outbound identity', () => {
  const file = path(); commit(store(file), 'canonical question', 'final answer')
  const raw = readFileSync(file, 'utf8'), doc = JSON.parse(raw)
  for (const secret of [SCOPE.groupConversationId, SCOPE.requesterId, 'displayName', 'publicDisplayName',
    'MEMBER_3', 'senderId', 'outboundId', 'messageId', 'sessionId', 'memoryId', 'scopeId']) assert(!raw.includes(secret))
  assert.deepEqual(Object.keys(doc), ['schemaVersion', 'updatedAt', 'scopes'])
  assert.deepEqual(Object.keys(doc.scopes[0]), ['scopeKey', 'turns'])
  assert.deepEqual(Object.keys(doc.scopes[0].turns[0]), ['requestText', 'assistantText', 'sentAt'])
  assert.match(doc.scopes[0].scopeKey, /^[0-9a-f]{64}$/)
})
await test('staging never writes, FAILED discards and restart has no pair', () => {
  const file = path(), snapshot = store(file), pending = new PendingOutboundReplyStore()
  const identity = stage(snapshot, pending, 'Q', 'A')
  assert(!existsSync(file))
  assert(pending.settle({ ...identity, status: 'FAILED', errorCode: 'ERROR' }).accepted)
  snapshot.discardFailed(identity.requestMessageId, identity.outboundId)
  assert(!existsSync(file)); assert.deepEqual(pairs(store(file)), [])
})
for (const kind of ['hash', 'request', 'unknown', 'invalid', 'expired', 'duplicate'] as const) {
  await test(`outbound ACK authority rejects ${kind} without persistence`, () => {
    const file = path(), snapshot = store(file), pending = new PendingOutboundReplyStore({ now: () => now })
    const identity = stage(snapshot, pending, 'Q', 'A')
    const ack = { ...identity, status: 'SENT' as const, errorCode: '' }
    if (kind === 'hash') ack.contentSha256 = 'a'.repeat(64)
    if (kind === 'request') ack.requestMessageId = 'wrong'
    if (kind === 'unknown') ack.outboundId = 'unknown'
    if (kind === 'invalid') ack.contentSha256 = 'invalid'
    if (kind === 'expired') now += DEFAULT_PENDING_OUTBOUND_TTL_MS
    if (kind === 'duplicate') {
      assert(pending.settle({ ...identity, status: 'FAILED', errorCode: 'ERROR' }).accepted)
      snapshot.discardFailed(identity.requestMessageId, identity.outboundId)
    }
    assert.equal(pending.settle(ack, (outbound) => snapshot.commitSent(outbound)).accepted, false)
    assert(!existsSync(file))
  })
}
for (const [requestSize, assistantSize, expected] of [
  [RESTART_CONTINUITY_MAX_REQUEST_CHARS, RESTART_CONTINUITY_MAX_ASSISTANT_CHARS, 1],
  [RESTART_CONTINUITY_MAX_REQUEST_CHARS + 1, 1, 0], [1, RESTART_CONTINUITY_MAX_ASSISTANT_CHARS + 1, 0],
] as const) {
  await test(`complete-text bounds request=${requestSize} assistant=${assistantSize}`, () => {
    const file = path(), snapshot = store(file), pending = new PendingOutboundReplyStore({ now: () => now })
    const identity = stage(snapshot, pending, 'Q'.repeat(requestSize), 'A'.repeat(assistantSize))
    pending.settle({ ...identity, status: 'SENT', errorCode: '' }, (outbound) => snapshot.commitSent(outbound))
    assert.equal(pairs(store(file)).length, expected)
    if (expected) assert.equal(pairs(store(file))[0]![0]!.length, requestSize)
  })
}
await test('pending capture is bounded, expired and evicted captures cannot commit', () => {
  const file = path(), snapshot = store(file), pending = new PendingOutboundReplyStore({ maxEntries: 1000, now: () => now })
  const oldest = stage(snapshot, pending, 'oldest', 'A')
  for (let index = 0; index < DEFAULT_PENDING_OUTBOUND_MAX; index += 1) stage(snapshot, pending, `Q${index}`, 'A')
  pending.settle({ ...oldest, status: 'SENT', errorCode: '' }, (outbound) => assert.equal(snapshot.commitSent(outbound), false))
  assert(!existsSync(file))
})
await test('65 scopes evict oldest committed deterministically, tied timestamps use hash', () => {
  const file = path(), snapshot = store(file)
  for (let index = 0; index < 65; index += 1) { now += 1; commit(snapshot, `Q${index}`, 'A', { ...SCOPE, requesterId: `r${index}` }) }
  assert.equal(read(file).scopes.length, RESTART_CONTINUITY_MAX_SCOPES)
  assert.deepEqual(pairs(store(file), { ...SCOPE, requesterId: 'r0' }), [])
  assert.equal(pairs(store(file), { ...SCOPE, requesterId: 'r64' }).length, 1)
})
for (const corrupt of ['{invalid', '{"schemaVersion":99,"updatedAt":1,"scopes":[]}',
  '{"schemaVersion":1,"updatedAt":1,"scopes":[{}]}']) {
  await test('corrupt or incompatible document disables continuity and preserves bytes', () => {
    const file = path(); mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, corrupt)
    const snapshot = store(file)
    assert.deepEqual(pairs(snapshot), [])
    assert.equal(snapshot.stage(SCOPE, 'Q', { outboundId: 'o', requestMessageId: 'r', contentSha256: sha256Utf8('A') }), false)
    assert.equal(readFileSync(file, 'utf8'), corrupt)
  })
}
await test('unexpected metadata and oversize document are rejected and never overwritten', () => {
  const file = path(); commit(store(file), 'Q', 'A')
  const doc = JSON.parse(readFileSync(file, 'utf8')); doc.scopes[0].displayName = 'private'
  const raw = JSON.stringify(doc); writeFileSync(file, raw); assert.deepEqual(pairs(store(file)), [])
  assert.equal(readFileSync(file, 'utf8'), raw)
  writeFileSync(file, ' '.repeat(3 * 1024 * 1024 + 1)); assert.deepEqual(pairs(store(file)), [])
})
await test('save failure keeps previous atomic file and diagnostics accurately report FAIL', () => {
  const file = path(); commit(store(file), 'durable', 'old')
  const snapshot = store(file), before = readFileSync(file, 'utf8')
  rmSync(file); mkdirSync(file)
  const pending = new PendingOutboundReplyStore({ now: () => now }); const identity = stage(snapshot, pending, 'new', 'A')
  const marker = logs.length
  pending.settle({ ...identity, status: 'SENT', errorCode: '' }, (outbound) => assert.equal(snapshot.commitSent(outbound), false))
  assert(logs.slice(marker).some((line) => /operation=SAVE.*result=FAIL/.test(line)))
  assert.equal(readdirSync(join(file, '..')).filter((name) => name.includes('.tmp-')).length, 0)
  rmSync(file, { recursive: true }); writeFileSync(file, before)
  assert.deepEqual(pairs(store(file)), [['durable', 'old']])
})
await test('restore binds fresh speaker provenance, untrusted prompt data, no local/ambient/topic writes', () => {
  const file = path(); commit(store(file), '比较方案A和方案B', '方案A先实现；方案B再优化。')
  const local = new RequesterLocalContext(), ambient = new GroupAmbientContext(), topic = new GroupTopicCapsuleStore()
  const context = assemble(store(file), local, {}, 'MEMBER_1')
  assert.deepEqual(context.requesterLocalContext.map((item) => item.senderName), ['MEMBER_1', 'ASSISTANT'])
  assert(context.requesterLocalContext.every((item) => item.messageId?.startsWith('restart:') && item.publicDisplayName === null))
  assert.equal(local.count(SCOPE.groupConversationId, SCOPE.requesterId), 0)
  assert.equal(ambient.count(SCOPE.groupConversationId), 0); assert.equal(topic.count(SCOPE.groupConversationId), 0)
  const prompt = buildUserPrompt([], { ...context.currentTurn, senderId: SCOPE.requesterId }, { botDisplayName: '椰椰', mention: 'MENTIONED',
    requesterRole: 'MEMBER', ownerConfigured: false, conversationType: 'GROUP', currentSpeakerLabel: 'MEMBER_1',
    groupConversationContext: context })
  assert(prompt.includes('[REQUESTER_LOCAL_CONTEXT]'))
  assert(prompt.includes('比较方案A和方案B')); assert(prompt.includes('第二个呢'))
  assert(!prompt.includes(SCOPE.groupConversationId)); assert(!prompt.includes(SCOPE.requesterId))
})
await test('restored ASSISTANT evidence cannot affect requester depth, tone or familiarity', () => {
  const file = path(); commit(store(file), '嗯', '详细展开技术代码细节🙂'.repeat(90))
  const context = assemble(store(file))
  const input = { currentSpeakerLabel: 'MEMBER_1', recentRequesterActiveContext: context.requesterLocalContext }
  assert.deepEqual(deriveMemberInteractionProfile(input), deriveMemberInteractionProfile({ ...input,
    recentRequesterActiveContext: context.requesterLocalContext.filter((item) => item.senderName === 'MEMBER_1') }))
  assert.equal(deriveMemberInteractionProfile(input).familiarity, 'NEW')
})
await test('older restored pairs precede live; same-process new SENT pair is not duplicated', () => {
  const file = path(); const first = store(file)
  commit(first, 'Q1', 'A1'); now += 1; commit(first, 'Q2', 'A2')
  const restored = store(file), local = new RequesterLocalContext({ now: () => now })
  now += 1
  local.append(SCOPE.groupConversationId, SCOPE.requesterId, message('Q3'))
  local.append(SCOPE.groupConversationId, SCOPE.requesterId, message('A3', 'ASSISTANT'))
  commit(restored, 'Q3', 'A3')
  assert.deepEqual(assemble(restored, local).requesterLocalContext.map((item) => item.text), ['Q1', 'A1', 'Q2', 'A2', 'Q3', 'A3'])
  assert.deepEqual(pairs(store(file)), [['Q2', 'A2'], ['Q3', 'A3']])
})
await test('live priority excludes newer/equal snapshot; never correlates by text equality', () => {
  const file = path(); commit(store(file), 'repeat', 'repeat')
  const local = new RequesterLocalContext({ now: () => now })
  local.append(SCOPE.groupConversationId, SCOPE.requesterId, message('repeat'))
  assert.deepEqual(assemble(store(file), local).requesterLocalContext.map((item) => item.text), ['repeat'])
  now += 1
  const later = new RequesterLocalContext({ now: () => now })
  later.append(SCOPE.groupConversationId, SCOPE.requesterId, message('repeat'))
  assert.equal(assemble(store(file), later).requesterLocalContext.length, 3)
})
for (const bound of ['entries', 'chars'] as const) {
  await test(`restored context stays within existing ${bound} budget, live wins`, () => {
    const file = path(); commit(store(file), 'Q1', 'A1'); now += 1; commit(store(file), 'Q2', 'A2'); now += 1
    const local = new RequesterLocalContext({ now: () => now })
    for (let index = 0; index < 48; index += 1) local.append(SCOPE.groupConversationId, SCOPE.requesterId,
      message(bound === 'chars' ? 'L'.repeat(155) : `L${index}`))
    const context = assemble(store(file), local)
    assert(context.requesterLocalContext.length <= 50)
    assert(context.requesterLocalContext.reduce((sum, item) => sum + item.senderName.length + item.text.length + 3, 0) <= 8000)
    assert.equal(context.requesterLocalContext.filter((item) => item.messageId?.startsWith('live:')).length, 0)
    assert.equal(context.requesterLocalContext.filter((item) => item.messageId?.startsWith('live-')).length, 48)
  })
}
await test('fresh install and expired snapshot preserve complete baseline context and prompt', () => {
  const local = new RequesterLocalContext(), current = message('普通问题')
  const input = { groupConversationId: SCOPE.groupConversationId, requesterIdentity: SCOPE.requesterId,
    currentEventId: current.messageId!, currentTurn: current, currentSpeakerLabel: 'MEMBER_1' }
  const ambient = new GroupAmbientContext()
  const baseline = new GroupConversationContextAssembler(local, ambient).assemble(input)
  const withEmpty = new GroupConversationContextAssembler(local, ambient, { restartContinuityStore: store() }).assemble(input)
  assert.deepEqual(withEmpty, baseline)
  const request: ChatRequestContext = { botDisplayName: '椰椰', mention: 'MENTIONED', requesterRole: 'MEMBER', ownerConfigured: false,
    conversationType: 'GROUP' }
  assert.equal(buildUserPrompt([], current, { ...request, groupConversationContext: baseline }),
    buildUserPrompt([], current, { ...request, groupConversationContext: withEmpty }))
  const file = path(); commit(store(file), 'expired', 'old'); now += RESTART_CONTINUITY_TTL_MS + 1
  const expired = new GroupConversationContextAssembler(local, ambient, { restartContinuityStore: store(file) }).assemble(input)
  assert.deepEqual(expired, baseline)
})

await test('JSON escape expansion at all hard bounds remains reloadable', () => {
  const file = path(), snapshot = store(file)
  for (let index = 0; index < 64; index += 1) {
    for (let turn = 0; turn < 2; turn += 1) commit(snapshot, '\u0000'.repeat(2000), '\u0000'.repeat(1200),
      { ...SCOPE, requesterId: `escaped${index}` })
  }
  assert(readFileSync(file).length > 2 * 1024 * 1024)
  const restored = store(file)
  assert.equal(pairs(restored, { ...SCOPE, requesterId: 'escaped63' }).length, 2)
})
await test('equal-time capacity eviction uses deterministic hash order and evicts startup fallback too', () => {
  const file = path(), snapshot = store(file)
  const scopes = Array.from({ length: 65 }, (_, index) => ({ ...SCOPE, requesterId: `tie${index}` }))
  scopes.slice(0, 64).forEach((scope) => commit(snapshot, 'Q', 'A', scope))
  const restarted = store(file); commit(restarted, 'Q', 'A', scopes[64]!)
  const oldest = [...scopes].sort((a, b) => restartContinuityScopeKey(a).localeCompare(restartContinuityScopeKey(b)))[0]!
  assert.deepEqual(pairs(restarted, oldest), [])
  assert.deepEqual(pairs(store(file), oldest), [])
  assert.equal(read(file).scopes.length, 64)
})

function request(text: string, overrides: Partial<AgentRequest> = {}): AgentRequest {
  const rawText = `@椰椰\u2005${text}`
  return { conversationKey: `group:${SCOPE.groupConversationId}`, messageId: `runtime-${++sequence}`,
    conversationType: 'GROUP', conversationId: SCOPE.groupConversationId, requesterId: SCOPE.requesterId,
    senderId: SCOPE.requesterId, requesterSource: 'Signature', requesterRole: 'MEMBER', ownerConfigured: false,
    ownerDisplayName: null, publicDisplayName: 'PRIVATE_DISPLAY_METADATA', senderName: 'PRIVATE_SENDER_METADATA',
    text: rawText, rawText, timestamp: Date.now() + sequence, mentionState: 'MENTIONED',
    explicitlyAddressed: true,
    activationSource: 'NATIVE_MENTION',
    botMentionSpans: { trust: 'VALID', spans: [{ start: 0, length: 4 }] },
    userContentSpan: { trust: 'VALID', span: { start: 0, length: rawText.length } }, metadata: { rawMessageType: 1 }, ...overrides }
}
function fixture(file: string, answers: Array<string | Error>, options: ProductionChatAgentOptions = {}) {
  const originalFetch = globalThis.fetch
  const calls: Array<{ system: string; user: string }> = []
  const planner: WebSearchPlanInput[] = []
  let structured = 0, searches = 0
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body)); calls.push({ system: body.messages[0].content, user: body.messages[1].content })
    const answer = answers[Math.min(calls.length - 1, answers.length - 1)] ?? ''
    if (answer instanceof Error) throw answer
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: answer } }] }) } as Response
  }) as typeof fetch
  const chat = new ChatService('https://provider.invalid/v1', 'synthetic', 'synthetic')
  chat.completeStructured = async () => { structured += 1; throw new Error('unexpected structured call') }
  const local = new RequesterLocalContext(), ambient = new GroupAmbientContext(), topics = new GroupTopicCapsuleStore()
  const continuation = new ContinuationSessionStore()
  const snapshot = new RestartContinuityStore({ filePath: file })
  const agent = new ProductionChatAgent(chat, { restartContinuityStore: snapshot, requesterLocalContext: local,
    ambientContext: ambient, topicCapsuleStore: topics, continuationSessionStore: continuation,
    webSearchPlanner: { async plan(input) { planner.push(input); return { result: 'PASS', decision: { action: 'DIRECT',
      query: null, reasonCode: 'DIRECT_SUFFICIENT', mode: 'GENERAL', recencyWindow: 'NONE' } } } },
    webSearchProvider: { async search() { searches += 1; throw new Error('unexpected search') } }, ...options })
  function ack(req: AgentRequest, text: string, status: 'SENT' | 'FAILED' = 'SENT') {
    const identity = agent.takeOutboundIdentity(req, text); assert(identity)
    const value = { ...identity, status, errorCode: status === 'SENT' ? '' : 'SYNTHETIC' }
    assert.equal(agent.observeOutboundDelivery(value).accepted, true)
    return value
  }
  return { agent, chat, calls, planner, local, ambient, topics, continuation, snapshot, ack,
    counts: () => ({ final: calls.length, planner: planner.length, structured, searches }),
    restore: () => { globalThis.fetch = originalFetch } }
}
await test('real receiver saves canonical trusted suffix and exact guarded rendered SENT output', async () => {
  const file = path(), draft = '先检查共享状态。'.repeat(180) + 'UNSENT_DRAFT_SECRET'
  const h = fixture(file, [draft])
  try {
    const prefix = 'RAW_ENVELOPE_SECRET\n', rawText = `${prefix}@椰椰\u2005比较方案A和方案B`
    const req = request('比较方案A和方案B', { quotedContext: { text: 'PRIVATE_QUOTE_SECRET', speakerRelation: 'UNKNOWN' }, rawText, text: rawText,
      botMentionSpans: { trust: 'VALID', spans: [{ start: prefix.length, length: 4 }] },
      userContentSpan: { trust: 'VALID', span: { start: prefix.length, length: rawText.length - prefix.length } } })
    const answer = await h.agent.complete(req); assert(!existsSync(file)); assert(!answer.includes('UNSENT_DRAFT_SECRET'))
    h.ack(req, answer)
    assert.deepEqual(new RestartContinuityStore({ filePath: file }).select(SCOPE.groupConversationId, SCOPE.requesterId)
      .map((turn) => [turn.requestText, turn.assistantText]), [['比较方案A和方案B', answer]])
    assert.notEqual(answer, draft)
    const raw = readFileSync(file, 'utf8')
    for (const secret of ['RAW_ENVELOPE_SECRET', 'PRIVATE_QUOTE_SECRET', 'PRIVATE_SENDER_METADATA', '@椰椰', 'MEMBER_', 'UNSENT_DRAFT_SECRET']) assert(!raw.includes(secret))
    assert.deepEqual(h.counts(), { final: 1, planner: 1, structured: 0, searches: 0 })
  } finally { h.restore() }
})
for (const framing of ['absent', 'invalid'] as const) {
  await test(`untrusted ${framing} framing still permits Chat but never snapshots raw envelope`, async () => {
    const file = path(), h = fixture(file, ['两个方案都可以分阶段实现。'])
    try {
      const rawText = 'UNTRUSTED_ENVELOPE_SECRET\n@椰椰 比较两个方案'
      const req = request('比较两个方案', { text: rawText, rawText, botMentionSpans: framing === 'absent' ? undefined
        : { trust: 'INVALID', spans: [] }, userContentSpan: framing === 'absent' ? undefined
        : { trust: 'INVALID', span: null } })
      h.ack(req, await h.agent.complete(req)); assert(!existsSync(file)); assert.equal(h.calls.length, 1)
    } finally { h.restore() }
  })
}
await test('fresh Agent uses restored history for final Chat and existing Planner, B3 and other stores stay empty', async () => {
  const file = path(), a = fixture(file, ['方案A先上线，方案B适合扩展。'])
  try { const req = request('比较方案A和方案B'); a.ack(req, await a.agent.complete(req)) } finally { a.restore() }
  const b = fixture(file, ['方案B需要先明确扩展边界。'])
  try {
    assert.equal(b.local.count(SCOPE.groupConversationId, SCOPE.requesterId), 0)
    assert.equal(b.ambient.count(SCOPE.groupConversationId), 0); assert.equal(b.topics.count(SCOPE.groupConversationId), 0)
    assert.deepEqual(b.continuation.counts(), { scopes: 0, active: 0, pending: 0, inFlight: 0 })
    const req = request('继续'); await b.agent.complete(req)
    assert(b.calls[0]!.user.includes('比较方案A和方案B')); assert(b.calls[0]!.user.includes('方案B适合扩展'))
    assert(!b.calls[0]!.user.includes('CONTINUATION_UNIT='))
    assert(JSON.stringify(b.planner[0]!.groupConversationContext).includes('比较方案A和方案B'))
    assert.deepEqual(b.counts(), { final: 1, planner: 1, structured: 0, searches: 0 })
  } finally { b.restore() }
})
await test('receiver invalid ACKs do not save, valid SENT commits once and duplicate does not rewrite', async () => {
  const file = path(), h = fixture(file, ['方案可以逐步实现。'])
  try {
    const req = request('比较两个方案'), answer = await h.agent.complete(req)
    const identity = h.agent.takeOutboundIdentity(req, answer)!; assert(identity)
    for (const modified of [{ contentSha256: 'a'.repeat(64) }, { outboundId: 'unknown' }, { requestMessageId: 'wrong' }]) {
      assert.equal(h.agent.observeOutboundDelivery({ ...identity, status: 'SENT', errorCode: '', ...modified }).accepted, false)
      assert(!existsSync(file))
    }
    const ack = h.ack(req, answer), before = readFileSync(file, 'utf8')
    assert.equal(h.agent.observeOutboundDelivery(ack).reason, 'DUPLICATE_ACK')
    assert.equal(readFileSync(file, 'utf8'), before)
  } finally { h.restore() }
})
await test('receiver FAILED ACK has no persistence', async () => {
  const file = path(), h = fixture(file, ['方案可以逐步实现。'])
  try { const req = request('比较两个方案'); h.ack(req, await h.agent.complete(req), 'FAILED'); assert(!existsSync(file)) }
  finally { h.restore() }
})
for (const kind of ['failure', 'deadline'] as const) {
  await test(`${kind} fallback SENT is excluded`, async () => {
    const file = path(), h = fixture(file, [new Error('synthetic failure')], kind === 'deadline' ? {
      requestDeadlineFactory: (budget) => new RequestDeadline(budget, () => Date.now() + budget + 1, Date.now()),
    } : {})
    try {
      const req = request('比较方案'), answer = await h.agent.complete(req)
      assert.equal(answer, finalizeYeyeReply(kind === 'failure' ? REQUEST_FAILURE_FALLBACK_REPLY : REQUEST_DEADLINE_FALLBACK_REPLY))
      h.ack(req, answer); assert(!existsSync(file))
    } finally { h.restore() }
  })
}
for (const kind of ['busy', 'max'] as const) {
  await test(`B3 ${kind} SENT is excluded, prior valid pair preserved`, async () => {
    const file = path(), h = fixture(file, ['先检查状态。'.repeat(180)])
    try {
      const req = request('详细分析并发设计'), first = await h.agent.complete(req)
      if (kind === 'max') {
        h.ack(req, first)
        for (let unit = 2; unit <= CONTINUATION_MAX_UNITS; unit += 1) {
          const next = request('继续'); h.ack(next, await h.agent.complete(next))
        }
      }
      const before = existsSync(file) ? readFileSync(file, 'utf8') : null
      const next = request('继续'), answer = await h.agent.complete(next)
      assert.equal(answer, finalizeYeyeReply(kind === 'busy' ? CONTINUATION_BUSY_REPLY : CONTINUATION_MAX_UNIT_REPLY))
      h.ack(next, answer)
      assert.equal(existsSync(file) ? readFileSync(file, 'utf8') : null, before)
    } finally { h.restore() }
  })
}
await test('passive capture and proactive SENT never persist other-member chatter', async () => {
  const file = path(), queue = new ProactiveGroupQueue(), h = fixture(file, [], { proactiveQueue: queue })
  try {
    const result = await runRawPassiveContextPipeline({ msgId: 'passive-private', timestamp: Date.now(), type: 1,
      conversationType: 'GROUP', conversationId: SCOPE.groupConversationId, signature: 'OTHER_MEMBER',
      from: SCOPE.groupConversationId, wxid: 'synthetic-account', senderId: 'OTHER_MEMBER', requesterId: 'OTHER_MEMBER',
      requesterSource: 'Signature', requesterRole: 'MEMBER', ownerConfigured: false,
      content: 'PASSIVE_CHAT_SECRET', isMentioned: false, userContentSpan: { start: 0, length: 19 } }, h.agent)
    assert.equal(result.status, 'PASSIVE_CONTEXT')
    queue.enqueue({ conversationType: 'GROUP', conversationId: SCOPE.groupConversationId,
      text: 'PROACTIVE_REPLY_SECRET', intent: 'OWNER_COMMANDED_DISPATCH' })
    const outbound = h.agent.pollProactiveOutbound(); assert(outbound)
    assert(h.agent.observeOutboundDelivery({ ...outbound, status: 'SENT', errorCode: '' }).accepted)
    assert(!existsSync(file)); assert.deepEqual(h.counts(), { final: 0, planner: 0, structured: 0, searches: 0 })
  } finally { h.restore() }
})
await test('management/store-unavailable reply and legacy missing outcome never snapshot', async () => {
  const file = path(), h = fixture(file, [])
  try {
    assert.equal(await h.agent.complete(request('查看我的记忆')), finalizeYeyeReply('记忆功能现在不可用，暂时没法查看。'))
    h.chat.reply = async () => 'legacy chat answer'
    const req = request('普通问题'); h.ack(req, await h.agent.complete(req))
    assert(!existsSync(file))
  } finally { h.restore() }
})
await test('corrupt store does not prevent ordinary Chat or overwrite evidence', async () => {
  const file = path(); mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, '{bad')
  const h = fixture(file, ['正常回复可以继续。'])
  try { const req = request('普通问题'); h.ack(req, await h.agent.complete(req)); assert.equal(readFileSync(file, 'utf8'), '{bad') }
  finally { h.restore() }
})
await test('diagnostics expose only enums/counts, never paths, hashes, identities or texts', () => {
  const lines = logs.filter((line) => line.includes('RESTART_CONTINUITY_STORE'))
  assert(lines.some((line) => line.includes('result=FAIL')))
  for (const secret of [root, SCOPE.groupConversationId, SCOPE.requesterId, restartContinuityScopeKey(SCOPE),
    'canonical question', 'PRIVATE_DISPLAY_METADATA', 'UNSENT_DRAFT_SECRET']) assert(lines.every((line) => !line.includes(secret)))
})
await test('bounded atomic ACK save latency measured at full capacity', () => {
  const file = path(), snapshot = store(file), timings: number[] = []
  for (let index = 0; index < 64; index += 1) {
    commit(snapshot, '问'.repeat(2000), '答'.repeat(1200), { ...SCOPE, requesterId: `bench${index}` })
    commit(snapshot, '问'.repeat(2000), '答'.repeat(1200), { ...SCOPE, requesterId: `bench${index}` })
  }
  for (let index = 0; index < 20; index += 1) {
    const started = performance.now()
    commit(snapshot, '问'.repeat(2000), '答'.repeat(1200), { ...SCOPE, requesterId: 'bench63' })
    timings.push(performance.now() - started)
  }
  timings.sort((a, b) => a - b)
  log(`RESTART_CONTINUITY_BENCHMARK saves=20 scopes=64 turnsPerScope=2 fileBytes=${readFileSync(file).length} p50Ms=${timings[10]!.toFixed(2)} p95Ms=${timings[19]!.toFixed(2)}`)
})
} finally {
  console.log = log
  rmSync(root, { recursive: true, force: true })
}
console.log(`RESTART_CONTINUITY_TESTS=${failures === 0 ? 'PASS' : 'FAIL'} cases=${cases} failures=${failures}`)
if (failures > 0) process.exitCode = 1
