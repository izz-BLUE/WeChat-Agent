import assert from 'node:assert/strict'
import { createConnection } from 'node:net'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256Utf8, PendingOutboundReplyStore, type OutboundDeliveryAck } from './outbound-delivery.js'
import { applyMentionPolicy, runRawAgentPipeline, runRawPassiveContextPipeline, toAgentRequest, toOutboundCommand, type AgentRequest } from './agent-adapter.js'
import { ChatService, REQUEST_DEADLINE_FALLBACK_REPLY } from './chat.js'
import { GroupAmbientContext } from './group-ambient-context.js'
import { ProductionChatAgent, REQUEST_FAILURE_FALLBACK_REPLY, type ProductionChatAgentOptions } from './production-agent-receiver.js'
import { RequestDeadlineExceededError } from './request-deadline.js'
import { RequesterLocalContext } from './requester-local-context.js'
import { ProactiveGroupQueue } from './proactive-group-queue.js'
import { YEYE_REPLY_SIGNATURE } from './chat-renderer.js'
import { ProductionAgentTransportServer } from './production-agent-transport.js'
import { DIRECT_OWNER_FIELD_VERIFIED, type InboundMessage, type RawHookMessage } from './message-contract.js'
import { MemoryService } from './memory-service.js'
import { MemoryStore } from './memory-store.js'
import { MemoryExtractor } from './memory-extractor.js'
import { ContinuationSessionStore } from './continuation-session.js'
import { RestartContinuityStore } from './restart-continuity.js'

const ROOM = 'delivery-ack@chatroom'
const REQUEST_ID = 'request-delivery-1'
const BASE_REQUEST: AgentRequest = {
  conversationKey: `group:${ROOM}`,
  messageId: REQUEST_ID,
  conversationType: 'GROUP',
  conversationId: ROOM,
  senderId: 'member-delivery',
  requesterId: 'member-delivery',
  requesterSource: 'synthetic',
  requesterRole: 'OWNER',
  ownerConfigured: true,
  ownerDisplayName: null,
  senderName: 'Synthetic Member',
  text: '你好',
  rawText: '你好',
  timestamp: 1_757_000_000_000,
  mentionState: 'MENTIONED',
  explicitlyAddressed: true,
  activationSource: 'NATIVE_MENTION',
  botMentionSpans: { trust: 'VALID', spans: [] },
  userContentSpan: { trust: 'VALID', span: { start: 0, length: 2 } },
  metadata: { rawMessageType: 1 },
}

function rawMessage(messageId = REQUEST_ID, content = '@椰椰\u2005你好'): RawHookMessage {
  return {
    msgId: messageId,
    type: 1,
    timestamp: BASE_REQUEST.timestamp,
    from: ROOM,
    wxid: 'account-delivery',
    content,
    signature: 'member-delivery',
    senderName: 'Synthetic Member',
    isMentioned: true,
    conversationType: 'GROUP',
    conversationId: ROOM,
    senderId: 'member-delivery',
    requesterId: 'member-delivery',
    requesterSource: 'synthetic',
    requesterRole: 'OWNER',
    ownerConfigured: true,
    ownerDisplayName: null,
    publicDisplayName: null,
    publicDisplayNameSource: 'NONE',
    botMentionSpans: [{ start: 0, length: 4 }],
    userContentSpan: { start: 4, length: 2 },
  }
}

function chatReturning(text: string): ChatService {
  const chat = new ChatService('https://provider.invalid/v1', 'synthetic-key', 'synthetic-model')
  chat.reply = async () => text
  return chat
}

function createAgent(reply = '收到。'): { agent: ProductionChatAgent; ambient: GroupAmbientContext } {
  const ambient = new GroupAmbientContext({ now: () => BASE_REQUEST.timestamp })
  return { agent: new ProductionChatAgent(chatReturning(reply), { ambientContext: ambient }), ambient }
}

function assertNoAssistant(ambient: GroupAmbientContext): void {
  assert.equal(ambient.entries(ROOM).some((line) => line.speakerType === 'ASSISTANT'), false)
}

function inboundMessage(messageId: string, text: string): InboundMessage {
  return {
    messageId,
    conversationType: 'GROUP',
    conversationId: ROOM,
    senderId: 'member-delivery',
    requesterId: 'member-delivery',
    requesterSource: 'synthetic',
    requesterRole: 'OWNER',
    ownerConfigured: true,
    ownerDisplayName: null,
    publicDisplayName: null,
    publicDisplayNameSource: 'NONE',
    senderName: 'Synthetic Member',
    text,
    rawText: text,
    isMentioned: true,
    explicitlyAddressed: true,
    activationSource: 'NATIVE_MENTION',
    timestamp: BASE_REQUEST.timestamp,
    rawMessageType: 1,
    botMentionSpans: { trust: 'VALID', spans: [] },
    userContentSpan: { trust: 'VALID', span: { start: 0, length: text.length } },
  }
}

async function testPendingAndHashContract(): Promise<void> {
  const lengths = [799, 800, 801, 965]
  for (const length of lengths) {
    const text = 'x'.repeat(length)
    const command = toOutboundCommand(inboundMessage(`length-${length}`, text), {
      kind: 'SUCCESS_TEXT',
      text,
    })
    assert(command)
    assert.equal(command.text, text)
    assert.equal(command.contentSha256, sha256Utf8(text))
    assert.match(command.outboundId, /^[0-9a-f-]{36}$/u)
    assert.equal(command.requestMessageId, `length-${length}`)
  }

  const mixed = '中文🙂é'
  assert.equal(sha256Utf8(mixed).length, 64)
  assert.equal(Buffer.byteLength(mixed, 'utf8'), 12)
  assert.equal('🙂'.length, 2)
}

async function testStoreCapacityAndAckOutcomes(): Promise<void> {
  let now = 1_000
  let sequence = 0
  const store = new PendingOutboundReplyStore({
    maxEntries: 2,
    ttlMs: 100,
    now: () => now,
    idFactory: () => `outbound-${++sequence}`,
  })
  const first = store.stage({ requestMessageId: 'r1', conversationId: ROOM, conversationType: 'GROUP', text: 'one', timestamp: now })
  const second = store.stage({ requestMessageId: 'r2', conversationId: ROOM, conversationType: 'GROUP', text: 'two', timestamp: now })
  store.stage({ requestMessageId: 'r3', conversationId: ROOM, conversationType: 'GROUP', text: 'three', timestamp: now })
  assert.equal(store.settle({
    outboundId: first.outboundId,
    requestMessageId: 'r1',
    status: 'SENT',
    contentSha256: sha256Utf8('one'),
    errorCode: '',
  }).reason, 'UNKNOWN_OUTBOUND')
  assert.equal(store.getIdentityFor('r2', 'two')?.outboundId, second.outboundId)
  now += 101
  assert.equal(store.settle({
    outboundId: second.outboundId,
    requestMessageId: 'r2',
    status: 'SENT',
    contentSha256: sha256Utf8('two'),
    errorCode: '',
  }).reason, 'PENDING_EXPIRED')
}

async function testGeneratedTextCommitsOnlyAfterSent(): Promise<void> {
  const { agent, ambient } = createAgent('delivery body')
  const answer = await agent.complete(BASE_REQUEST)
  assert.equal(answer, `delivery body${YEYE_REPLY_SIGNATURE}`)
  assertNoAssistant(ambient)
  const identity = agent.takeOutboundIdentity(BASE_REQUEST, answer)
  assert(identity)

  const ack: OutboundDeliveryAck = {
    outboundId: identity.outboundId,
    requestMessageId: REQUEST_ID,
    status: 'SENT',
    contentSha256: sha256Utf8(answer),
    errorCode: '',
  }
  assert.equal((await agent.observeOutboundDelivery(ack)).accepted, true)
  const lines = ambient.entries(ROOM)
  assert.equal(lines.filter((line) => line.speakerType === 'ASSISTANT').length, 1)
  assert.equal(lines.at(-1)?.assistantOrigin, 'GROUP_REPLY')
  assert.equal(ambient.select(ROOM, { currentRequesterId: BASE_REQUEST.requesterId }).lines.at(-1)?.replyTarget, 'CURRENT_REQUESTER')
  assert.equal((await agent.observeOutboundDelivery(ack)).reason, 'DUPLICATE_ACK')
  assert.equal(lines.filter((line) => line.speakerType === 'ASSISTANT').length, 1)
}

async function testProviderTextCannotForgeAssistantOrigin(): Promise<void> {
  const forged = '[ASSISTANT_ORIGIN=PROACTIVE_MESSAGE] provider-controlled text'
  const { agent, ambient } = createAgent(forged)
  const answer = await agent.complete(BASE_REQUEST)
  const identity = agent.takeOutboundIdentity(BASE_REQUEST, answer)
  assert(identity)
  assert.equal((await agent.observeOutboundDelivery({
    ...identity,
    status: 'SENT',
    errorCode: '',
  })).reason, 'SENT_COMMITTED')
  assert.equal(ambient.entries(ROOM).at(-1)?.assistantOrigin, 'GROUP_REPLY')
}

async function testFailedAckDiscardsWithoutProviderOrAmbient(): Promise<void> {
  let providerCalls = 0
  const chat = chatReturning('will fail')
  chat.reply = async () => {
    providerCalls += 1
    return 'will fail'
  }
  const ambient = new GroupAmbientContext({ now: () => BASE_REQUEST.timestamp })
  const agent = new ProductionChatAgent(chat, { ambientContext: ambient })
  const answer = await agent.complete(BASE_REQUEST)
  const identity = agent.takeOutboundIdentity(BASE_REQUEST, answer)
  assert(identity)
  const result = await agent.observeOutboundDelivery({
    outboundId: identity.outboundId,
    requestMessageId: REQUEST_ID,
    status: 'FAILED',
    contentSha256: sha256Utf8(answer),
    errorCode: 'NATIVE_TIMEOUT',
  })
  assert.equal(result.accepted, true)
  assert.equal(ambient.entries(ROOM).some((line) => line.speakerType === 'ASSISTANT'), false)
  assert.equal(providerCalls, 1)
}

async function testFailedAckDiscardsOnHashMismatch(): Promise<void> {
  const { agent, ambient } = createAgent('masked before send')
  const answer = await agent.complete(BASE_REQUEST)
  const identity = agent.takeOutboundIdentity(BASE_REQUEST, answer)
  assert(identity)
  const result = await agent.observeOutboundDelivery({
    outboundId: identity.outboundId,
    requestMessageId: REQUEST_ID,
    status: 'FAILED',
    contentSha256: sha256Utf8('the adapter changed this before failing'),
    errorCode: 'CONTENT_TOO_LARGE',
  })
  assert.equal(result.reason, 'FAILED_DISCARDED')
  assertNoAssistant(ambient)
  assert.equal(agent.takeOutboundIdentity(BASE_REQUEST, answer), null)
}

async function testAckTransportIsIndependentAndDoesNotInvokeProvider(): Promise<void> {
  const { agent, ambient } = createAgent('transport body')
  const transport = new ProductionAgentTransportServer({
    pipeName: `wechat-agent-ack-${process.pid}-${Date.now()}`,
    agent,
  })
  await transport.start()
  const socket = createConnection(transport.endpoint)
  let buffer = ''
  const readLine = async (): Promise<Record<string, unknown>> => {
    while (!buffer.includes('\n')) {
      const chunk = await new Promise<string>((resolve, reject) => {
        const onData = (value: Buffer | string): void => {
          socket.off('error', onError)
          resolve(value.toString())
        }
        const onError = (error: Error): void => {
          socket.off('data', onData)
          reject(error)
        }
        socket.once('data', onData)
        socket.once('error', onError)
      })
      buffer += chunk
    }
    const line = buffer.slice(0, buffer.indexOf('\n'))
    buffer = buffer.slice(line.length + 1)
    return JSON.parse(line) as Record<string, unknown>
  }
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve())
      socket.once('error', reject)
    })
    const request = JSON.stringify({ kind: 'INBOUND_MESSAGE', message: rawMessage() })
    socket.write(`${request}\n`)
    const outbound = await readLine()
    assert.equal(outbound.kind, 'OUTBOUND_COMMAND')
    const command = outbound as typeof outbound & { outboundId: string; requestMessageId: string; contentSha256: string; text: string }
    assert.equal(command.requestMessageId, REQUEST_ID)
    assert.equal(command.contentSha256, sha256Utf8(command.text))
    assertNoAssistant(ambient)

    socket.write(`${JSON.stringify({
      kind: 'OUTBOUND_DELIVERY_ACK',
      payload: {
        outboundId: command.outboundId,
        requestMessageId: command.requestMessageId,
        status: 'SENT',
        contentSha256: command.contentSha256,
        errorCode: '',
      },
    })}\n`)
    const ack = await readLine()
    assert.equal(ack.kind, 'DELIVERY_ACK_ACCEPTED')
    assert.equal(ambient.entries(ROOM).some((line) => line.speakerType === 'ASSISTANT'), true)
  } finally {
    socket.destroy()
    await transport.stop()
  }
}

async function testRequestAndHashMismatchFailClosed(): Promise<void> {
  const store = new PendingOutboundReplyStore({ now: () => 1000, ttlMs: 5000 })
  const identity = store.stage({
    requestMessageId: 'request-1',
    conversationId: ROOM,
    conversationType: 'GROUP',
    text: 'body',
    timestamp: 1000,
  })
  assert.equal(
    store.settle({ ...identity, requestMessageId: 'request-forged', status: 'SENT', errorCode: '' }).reason,
    'REQUEST_ID_MISMATCH',
  )
  assert.equal(
    store.settle({
      ...identity,
      status: 'SENT',
      contentSha256: sha256Utf8('forged'),
      errorCode: '',
    }).reason,
    'CONTENT_HASH_MISMATCH',
  )
  assert.equal(store.settle({ ...identity, status: 'FAILED', errorCode: 'NATIVE_TIMEOUT' }).accepted, true)
}

async function testMalformedAckIsRejected(): Promise<void> {
  const store = new PendingOutboundReplyStore({ now: () => 1000 })
  const identity = store.stage({
    requestMessageId: 'request-malformed',
    conversationId: ROOM,
    conversationType: 'GROUP',
    text: 'body',
    timestamp: 1000,
  })
  assert.equal(
    store.settle({ ...identity, status: 'SENT', contentSha256: 'not-a-hash', errorCode: '' }).reason,
    'INVALID_ACK',
  )
}

async function testRestartClearsPendingState(): Promise<void> {
  const first = new PendingOutboundReplyStore({ now: () => 1000 })
  const identity = first.stage({
    requestMessageId: 'request-restart',
    conversationId: ROOM,
    conversationType: 'GROUP',
    text: 'body',
    timestamp: 1000,
  })
  const restarted = new PendingOutboundReplyStore({ now: () => 1000 })
  assert.equal(restarted.settle({ ...identity, status: 'SENT', errorCode: '' }).reason, 'UNKNOWN_OUTBOUND')
}

async function testExplicitMemoryReplyCommitsOnlyAfterSent(): Promise<void> {
  const memory = {
    tryHandleExplicit: async () => ({ handled: true, reply: '已记住' }),
  } as unknown as MemoryService
  const ambient = new GroupAmbientContext({ now: () => BASE_REQUEST.timestamp })
  const agent = new ProductionChatAgent(chatReturning('provider must not run'), {
    memory,
    ambientContext: ambient,
  })
  const answer = await agent.complete(BASE_REQUEST)
  assert.equal(answer, `已记住${YEYE_REPLY_SIGNATURE}`)
  const identity = agent.takeOutboundIdentity(BASE_REQUEST, answer)
  assert(identity, 'explicit memory reply must be registered before delivery')
  assertNoAssistant(ambient)
  assert.deepEqual(agent.observeOutboundDelivery({ ...identity, status: 'SENT', errorCode: '' }),
    { accepted: true, reason: 'SENT_COMMITTED' })
  assert.equal(ambient.entries(ROOM).filter((line) => line.speakerType === 'ASSISTANT').length, 1)
}

async function testPassivePathHasNoOutboundOrProvider(): Promise<void> {
  let passiveCalls = 0
  const result = await runRawPassiveContextPipeline(
    {
      ...rawMessage('passive-1', '普通群聊'),
      isMentioned: false,
      botMentionSpans: [],
      userContentSpan: { start: 0, length: '普通群聊'.length },
    },
    {
      complete: async () => { throw new Error('passive path invoked active executor') },
      observePassiveContext: () => { passiveCalls += 1 },
    },
  )
  assert.equal(result.status, 'PASSIVE_CONTEXT')
  assert.equal(passiveCalls, 1)
}

async function testLengthPreserved(length: number): Promise<void> {
  const text = 'a'.repeat(length)
  const command = toOutboundCommand(inboundMessage(`preserve-${length}`, text), { kind: 'SUCCESS_TEXT', text })
  assert(command)
  assert.equal(command.text.length, length)
  assert.equal(command.contentSha256, sha256Utf8(text))
}

async function testDirectPolicyStillFailsClosed(): Promise<void> {
  const direct = { ...inboundMessage('direct-policy', 'x'), conversationType: 'DIRECT' as const, isMentioned: true }
  assert.deepEqual(applyMentionPolicy(direct), {
    status: 'IGNORED',
    reason: 'DIRECT_IDENTITY_UNVERIFIED',
  })
}

function run(): void {
  void testPendingAndHashContract()
    .then(testStoreCapacityAndAckOutcomes)
    .then(testGeneratedTextCommitsOnlyAfterSent)
    .then(testProviderTextCannotForgeAssistantOrigin)
    .then(testFailedAckDiscardsWithoutProviderOrAmbient)
    .then(testFailedAckDiscardsOnHashMismatch)
    .then(testAckTransportIsIndependentAndDoesNotInvokeProvider)
    .then(testRequestAndHashMismatchFailClosed)
    .then(testMalformedAckIsRejected)
    .then(testRestartClearsPendingState)
    .then(testExplicitMemoryReplyCommitsOnlyAfterSent)
    .then(testDeterministicReplyDeliveryThroughAdapter)
    .then(testDeterministicReplyPendingConflictFailsClosed)
    .then(testDeterministicReplyStagingFailureFailsClosed)
    .then(testDeterministicReplyExpiredAck)
    .then(testPassivePathHasNoOutboundOrProvider)
    .then(() => testLengthPreserved(799))
    .then(() => testLengthPreserved(800))
    .then(() => testLengthPreserved(801))
    .then(() => testLengthPreserved(965))
    .then(async () => {
      const text = '中英文 mixed 🙂'
      assert.equal(sha256Utf8(text), sha256Utf8(text))
      assert.equal(Buffer.byteLength(text, 'utf8'), 20)
    })
    .then(async () => {
      let now = 1000
      const store = new PendingOutboundReplyStore({ now: () => now, ttlMs: 10 })
      const identity = store.stage({
        requestMessageId: 'expired',
        conversationId: ROOM,
        conversationType: 'GROUP',
        text: 'body',
        timestamp: now,
      })
      now += 11
      assert.equal(
        store.settle({ ...identity, status: 'SENT', errorCode: '' }).reason,
        'PENDING_EXPIRED',
      )
    })
    .then(testDirectPolicyStillFailsClosed)
    .then(testPendingRequestQueryIsReadOnly)
    .then(testAdmittedProviderFailureFeedback)
    .then(testFailureFeedbackSentAck)
    .then(testFailureFeedbackFailedAck)
    .then(testFailureFeedbackPreservesDeadline)
    .then(testFailureAfterStagingDoesNotDoubleStage)
    .then(testExistingPendingSuppressesFailureFeedback)
    .then(testFailureFeedbackStagingErrorFailsClosed)
    .then(testDirectOwnerExceptionHasNoFailureFeedback)
    .then(testUnmentionedExceptionHasNoFailureFeedback)
    .then(testOwnerDispatchNoReplyIsPreserved)
    .then(testUnexpectedMemoryExceptionGetsFailureFeedback)
    .then(testAliasWakeFailureHasNoFailureFeedback)
    .then(testProactivePollFailureHasNoFailureFeedback)
    .then(testEmptyReplyHasNoFailureFeedback)
    .then(testNormalSuccessStillStagesOnce)
    .then(() => console.log('REQUEST_FAILURE_FEEDBACK_TESTS=PASS cases=16'))
    .then(() => console.log('DETERMINISTIC_REPLY_ACK_TESTS=PASS cases=21'))
    .then(() => console.log('OUTBOUND_DELIVERY_ACK_TESTS=PASS cases=58'))
    .catch((error: unknown) => {
      console.error(error)
      process.exitCode = 1
    })
}

const FAILURE_TEXT = `${REQUEST_FAILURE_FALLBACK_REPLY}${YEYE_REPLY_SIGNATURE}`
const PRIVATE_ERROR_TEXT = 'synthetic private exception with provider and memory data'

/** Inspect existing process-local state without adding production test seams. */
function pendingStore(agent: ProductionChatAgent): PendingOutboundReplyStore {
  return (agent as unknown as { pendingOutbound: PendingOutboundReplyStore }).pendingOutbound
}

function pendingCount(agent: ProductionChatAgent): number {
  return (pendingStore(agent) as unknown as { pending: Map<string, unknown> }).pending.size
}

async function captureDiagnostics(action: () => Promise<void>): Promise<string[]> {
  const originalLog = console.log
  const lines: string[] = []
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')) }
  try {
    await action()
    return lines
  } finally {
    console.log = originalLog
  }
}

function failureFixture(options: ProductionChatAgentOptions = {}) {
  const calls = { final: 0, structured: 0, planner: 0, search: 0 }
  const chat = chatReturning('unused')
  chat.reply = async (...args) => {
    calls.final += 1
    args[6]?.mark('FINAL_ANSWER')
    throw new Error(PRIVATE_ERROR_TEXT)
  }
  chat.completeStructured = async () => {
    calls.structured += 1
    throw new Error('unexpected structured provider call')
  }
  const ambient = new GroupAmbientContext({ now: () => BASE_REQUEST.timestamp })
  const requesterLocal = new RequesterLocalContext()
  const agent = new ProductionChatAgent(chat, {
    ambientContext: ambient,
    requesterLocalContext: requesterLocal,
    webSearchPlanner: {
      async plan() {
        calls.planner += 1
        return {
          result: 'PASS',
          decision: { action: 'DIRECT', query: null, reasonCode: 'DIRECT_SUFFICIENT', mode: 'GENERAL', recencyWindow: 'NONE' },
          attempts: 1,
        }
      },
    },
    webSearchProvider: {
      async search() {
        calls.search += 1
        throw new Error('unexpected search call')
      },
    },
    ...options,
  })
  return { agent, chat, calls, ambient, requesterLocal }
}

function assertNoFailureFeedback(lines: readonly string[]): void {
  assert.equal(lines.some((line) => line.includes('result=FALLBACK_STAGED')), false)
}

function assertNoAssistantLocal(local: RequesterLocalContext): void {
  assert.equal(local.select(ROOM, BASE_REQUEST.requesterId).messages.some((line) => line.senderId === 'ASSISTANT'), false)
}

async function testPendingRequestQueryIsReadOnly(): Promise<void> {
  let now = 1_000
  const store = new PendingOutboundReplyStore({ now: () => now, ttlMs: 10 })
  assert.equal(store.hasPendingForRequest(REQUEST_ID), false)
  const identity = store.stage({
    requestMessageId: REQUEST_ID, conversationId: ROOM, conversationType: 'GROUP', text: 'existing', timestamp: now,
  })
  assert.equal(store.hasPendingForRequest(REQUEST_ID), true)
  assert.equal(store.hasPendingForRequest('other-request'), false)
  now += 11
  // The defensive query does not prune or mutate an expired pending record.
  assert.equal(store.hasPendingForRequest(REQUEST_ID), true)
  assert.equal(store.settle({ ...identity, status: 'SENT', errorCode: '' }).reason, 'PENDING_EXPIRED')
  assert.equal(store.hasPendingForRequest(REQUEST_ID), false)
}

async function testAdmittedProviderFailureFeedback(): Promise<void> {
  const { agent, calls } = failureFixture()
  const lines = await captureDiagnostics(async () => {
    const result = await runRawAgentPipeline(rawMessage(), agent)
    assert.equal(result.status, 'AGENT_RESULT')
    if (result.status !== 'AGENT_RESULT') throw new Error('expected admitted request')
    assert.deepEqual(result.agentResult, { kind: 'SUCCESS_TEXT', text: FAILURE_TEXT })
    assert(result.outboundCommand)
    assert.equal(result.outboundCommand.text, FAILURE_TEXT)
    assert.equal(result.outboundCommand.contentSha256, sha256Utf8(FAILURE_TEXT))
    assert.equal(result.outboundCommand.outboundId, agent.takeOutboundIdentity(result.request, FAILURE_TEXT)?.outboundId)
    assert.equal(result.outboundCommand.text.split(YEYE_REPLY_SIGNATURE).length - 1, 1)
    assert.equal(pendingCount(agent), 1)
  })
  assert.deepEqual(calls, { final: 1, structured: 0, planner: 1, search: 0 })
  const failureEvents = lines.filter((line) => line.includes('[AGENT_REQUEST_FAILURE_FEEDBACK]'))
  assert.equal(failureEvents.length, 1)
  assert.match(failureEvents[0]!, /conversationType=GROUP fallbackStaged=true pendingAlreadyExists=false result=FALLBACK_STAGED reason=FOREGROUND_EXCEPTION phase=FINAL_ANSWER msgIdToken=[A-Fa-f0-9]{6}/u)
  assert(lines.some((line) => line.includes('[AGENT_REQUEST_DEADLINE]') && line.includes('result=FAILURE_FALLBACK')))
  for (const secret of [PRIVATE_ERROR_TEXT, ROOM, BASE_REQUEST.requesterId, REQUEST_ID, rawMessage().content]) {
    assert.equal(failureEvents.join('\n').includes(secret), false)
  }
}

async function testFailureFeedbackSentAck(): Promise<void> {
  const { agent, ambient, requesterLocal, calls } = failureFixture()
  assert.equal(await agent.complete(BASE_REQUEST), FAILURE_TEXT)
  assertNoAssistant(ambient)
  assertNoAssistantLocal(requesterLocal)
  const identity = agent.takeOutboundIdentity(BASE_REQUEST, FAILURE_TEXT)
  assert(identity)
  assert.equal(agent.observeOutboundDelivery({ ...identity, contentSha256: sha256Utf8('wrong'), status: 'SENT', errorCode: '' }).reason, 'CONTENT_HASH_MISMATCH')
  assert.equal(pendingCount(agent), 1)
  const ack = { ...identity, status: 'SENT' as const, errorCode: '' }
  assert.equal(agent.observeOutboundDelivery(ack).reason, 'SENT_COMMITTED')
  assert.equal(pendingCount(agent), 0)
  assert.equal(agent.observeOutboundDelivery(ack).reason, 'DUPLICATE_ACK')
  const local = requesterLocal.select(ROOM, BASE_REQUEST.requesterId).messages.filter((line) => line.senderId === 'ASSISTANT')
  assert.equal(local.length, 1)
  assert.equal(local[0]?.text, FAILURE_TEXT)
  assert.equal(requesterLocal.select(ROOM, 'other-requester').messages.length, 0)
  const ambientLines = ambient.entries(ROOM).filter((line) => line.speakerType === 'ASSISTANT')
  assert.equal(ambientLines.length, 1)
  assert.equal(ambientLines[0]?.text, FAILURE_TEXT)
  assert.equal(ambientLines[0]?.assistantOrigin, 'GROUP_REPLY')
  assert.equal(ambientLines[0]?.replyToSpeakerId, BASE_REQUEST.requesterId)
  assert.deepEqual(calls, { final: 1, structured: 0, planner: 1, search: 0 })
}

async function testFailureFeedbackFailedAck(): Promise<void> {
  const { agent, ambient, requesterLocal, calls } = failureFixture()
  await agent.complete(BASE_REQUEST)
  const identity = agent.takeOutboundIdentity(BASE_REQUEST, FAILURE_TEXT)
  assert(identity)
  const ack = { ...identity, status: 'FAILED' as const, errorCode: 'SYNTHETIC_SEND_FAILURE' }
  assert.equal(agent.observeOutboundDelivery(ack).reason, 'FAILED_DISCARDED')
  assert.equal(pendingCount(agent), 0)
  assert.equal(agent.observeOutboundDelivery(ack).reason, 'DUPLICATE_ACK')
  assertNoAssistant(ambient)
  assertNoAssistantLocal(requesterLocal)
  assert.equal(agent.pollProactiveOutbound(), null)
  assert.deepEqual(calls, { final: 1, structured: 0, planner: 1, search: 0 })
}

async function testFailureFeedbackPreservesDeadline(): Promise<void> {
  const { agent, chat } = failureFixture()
  chat.reply = async () => { throw new RequestDeadlineExceededError('FINAL_ANSWER') }
  const lines = await captureDiagnostics(async () => {
    const answer = await agent.complete(BASE_REQUEST)
    assert.equal(answer, `${REQUEST_DEADLINE_FALLBACK_REPLY}${YEYE_REPLY_SIGNATURE}`)
    assert.notEqual(answer, FAILURE_TEXT)
    assert(agent.takeOutboundIdentity(BASE_REQUEST, answer))
    assert.equal(pendingCount(agent), 1)
  })
  assert(lines.some((line) => line.includes('[AGENT_REQUEST_DEADLINE]') && line.includes('result=DEADLINE_FALLBACK')))
  assert.equal(lines.some((line) => line.includes('[AGENT_REQUEST_FAILURE_FEEDBACK]')), false)
}

async function testFailureAfterStagingDoesNotDoubleStage(): Promise<void> {
  const { agent } = createAgent('successful body')
  const store = pendingStore(agent)
  const stage = store.stage.bind(store)
  let stages = 0
  store.stage = (input) => {
    stages += 1
    stage(input)
    throw new Error(PRIVATE_ERROR_TEXT)
  }
  const lines = await captureDiagnostics(async () => {
    await assert.rejects(agent.complete(BASE_REQUEST), { message: PRIVATE_ERROR_TEXT })
    assert.equal(pendingCount(agent), 1)
    assert(store.getIdentityFor(REQUEST_ID, `successful body${YEYE_REPLY_SIGNATURE}`))
    assert.equal(store.getIdentityFor(REQUEST_ID, FAILURE_TEXT), null)
  })
  assert.equal(stages, 1)
  assert(lines.some((line) => line.includes('result=FALLBACK_SUPPRESSED reason=PENDING_EXISTS')))
  assert(lines.some((line) => line.includes('[AGENT_REQUEST_DEADLINE]') && line.includes('result=FAILED')))
}

async function testExistingPendingSuppressesFailureFeedback(): Promise<void> {
  const { agent } = failureFixture()
  pendingStore(agent).stage({
    requestMessageId: REQUEST_ID, conversationId: ROOM, conversationType: 'GROUP', text: 'existing reply', timestamp: BASE_REQUEST.timestamp,
  })
  const lines = await captureDiagnostics(async () => {
    const result = await runRawAgentPipeline(rawMessage(), agent)
    assert.equal(result.status, 'AGENT_RESULT')
    if (result.status !== 'AGENT_RESULT') throw new Error('expected admitted request')
    assert.equal(result.agentResult.kind, 'ERROR')
    assert.equal(result.outboundCommand, null)
    assert.equal(pendingCount(agent), 1)
    assert.equal(agent.takeOutboundIdentity(BASE_REQUEST, FAILURE_TEXT), null)
  })
  assert(lines.some((line) => line.includes('pendingAlreadyExists=true result=FALLBACK_SUPPRESSED reason=PENDING_EXISTS')))
}

async function testFailureFeedbackStagingErrorFailsClosed(): Promise<void> {
  const { agent } = failureFixture()
  let stages = 0
  pendingStore(agent).stage = () => { stages += 1; throw new Error('synthetic staging failure') }
  const lines = await captureDiagnostics(async () => {
    const result = await runRawAgentPipeline(rawMessage(), agent)
    assert.equal(result.status, 'AGENT_RESULT')
    if (result.status !== 'AGENT_RESULT') throw new Error('expected admitted request')
    assert.equal(result.agentResult.kind, 'ERROR')
    assert.equal(result.outboundCommand, null)
    assert.equal(pendingCount(agent), 0)
  })
  assert.equal(stages, 1)
  assertNoFailureFeedback(lines)
  assert(lines.some((line) => line.includes('[AGENT_REQUEST_DEADLINE]') && line.includes('result=FAILED')))
}

async function testDirectOwnerExceptionHasNoFailureFeedback(): Promise<void> {
  const queue = new ProactiveGroupQueue()
  queue.enqueue = () => { throw new Error(PRIVATE_ERROR_TEXT) }
  const { agent, calls } = failureFixture({
    proactiveQueue: queue,
    ownerPrivateDispatchPlanner: {
      async plan() { return { result: 'PASS', decision: { action: 'DISPATCH', message: '大家好。' } } },
    },
  })
  const direct = {
    ...rawMessage(), from: 'direct-owner', signature: '', conversationType: 'DIRECT' as const,
    conversationId: 'direct-command-context', senderId: 'direct-owner', requesterId: 'direct-owner',
    requesterSource: DIRECT_OWNER_FIELD_VERIFIED,
    privateDispatchTargetConversationId: ROOM,
  }
  const lines = await captureDiagnostics(async () => {
    const result = await runRawAgentPipeline(direct, agent)
    assert.equal(result.status, 'AGENT_RESULT')
    if (result.status !== 'AGENT_RESULT') throw new Error('expected admitted owner command')
    assert.equal(result.policy.status, 'PROCESS_PRIVATE_OWNER')
    assert.equal(result.agentResult.kind, 'ERROR')
    assert.equal(result.outboundCommand, null)
    assert.equal(pendingCount(agent), 0)
    assert.equal(agent.pollProactiveOutbound(), null)
  })
  assertNoFailureFeedback(lines)
  assert(lines.some((line) => line.includes('reason=UNSUPPORTED_PATH')))
  assert.equal(calls.final, 0)
}

async function testUnmentionedExceptionHasNoFailureFeedback(): Promise<void> {
  const { agent } = failureFixture()
  const lines = await captureDiagnostics(async () => {
    // "Unmentioned" under the unified address contract means BOTH the native
    // verdict and the unified verdict are negative: overriding only `mentionState`
    // would leave `explicitlyAddressed: true` behind, i.e. an addressed turn.
    await assert.rejects(
      agent.complete({ ...BASE_REQUEST, mentionState: 'NOT_MENTIONED', explicitlyAddressed: false, activationSource: 'NONE' }),
      { message: PRIVATE_ERROR_TEXT },
    )
    assert.equal(pendingCount(agent), 0)
  })
  assertNoFailureFeedback(lines)
  assert(lines.some((line) => line.includes('reason=UNSUPPORTED_PATH')))
}

async function testOwnerDispatchNoReplyIsPreserved(): Promise<void> {
  const { agent, calls } = failureFixture({
    ownerDispatchPlanner: {
      async plan() { return { result: 'PASS', decision: { action: 'DISPATCH_NOW', message: '大家晚上好。' } } },
    },
  })
  const lines = await captureDiagnostics(async () => {
    const commandText = '帮我问大家今晚谁有空'
    const result = await runRawAgentPipeline({
      ...rawMessage(REQUEST_ID, `@椰椰\u2005${commandText}`),
      userContentSpan: { start: 0, length: commandText.length + 4 },
    }, agent)
    assert.equal(result.status, 'AGENT_RESULT')
    if (result.status !== 'AGENT_RESULT') throw new Error('expected admitted owner dispatch')
    assert.equal(result.agentResult.kind, 'NO_REPLY')
    assert.equal(result.outboundCommand, null)
    assert.equal(pendingCount(agent), 0)
    const proactive = agent.pollProactiveOutbound()
    assert.equal(proactive?.text, '大家晚上好。')
    assert.notEqual(proactive?.text, FAILURE_TEXT)
    assert.equal(agent.pollProactiveOutbound(), null)
  })
  assertNoFailureFeedback(lines)
  assert.equal(calls.final, 0)
  assert.equal(calls.planner, 0)
}

async function testUnexpectedMemoryExceptionGetsFailureFeedback(): Promise<void> {
  const memory = {
    tryHandleSelfAddressPreference() { throw new Error(PRIVATE_ERROR_TEXT) },
  } as unknown as MemoryService
  const { agent, calls } = failureFixture({ memory })
  assert.equal(await agent.complete(BASE_REQUEST), FAILURE_TEXT)
  assert.equal(pendingCount(agent), 1)
  assert.deepEqual(calls, { final: 0, structured: 0, planner: 0, search: 0 })
}

async function testAliasWakeFailureHasNoFailureFeedback(): Promise<void> {
  const { agent } = failureFixture()
  const lines = await captureDiagnostics(async () => {
    await agent.handleOwnerAliasWake({
      conversationKey: BASE_REQUEST.conversationKey, messageId: REQUEST_ID, conversationType: 'GROUP',
      conversationId: ROOM, senderId: BASE_REQUEST.senderId, requesterId: BASE_REQUEST.requesterId,
      publicDisplayName: null, text: '椰椰你好', timestamp: BASE_REQUEST.timestamp, matchedAliasClass: 'ALIAS_1',
    })
    assert.equal(pendingCount(agent), 0)
    assert.equal(agent.pollProactiveOutbound(), null)
  })
  assertNoFailureFeedback(lines)
  assert.equal(lines.some((line) => line.includes('[AGENT_REQUEST_FAILURE_FEEDBACK]')), false)
}

async function testProactivePollFailureHasNoFailureFeedback(): Promise<void> {
  const queue = new ProactiveGroupQueue()
  queue.enqueue({ conversationType: 'GROUP', conversationId: ROOM, text: 'queued message', intent: 'PROACTIVE_MESSAGE' })
  const { agent, calls } = failureFixture({ proactiveQueue: queue })
  pendingStore(agent).stage = () => { throw new Error(PRIVATE_ERROR_TEXT) }
  const lines = await captureDiagnostics(async () => {
    assert.equal(agent.pollProactiveOutbound(), null)
    assert.equal(agent.pollProactiveOutbound(), null)
    assert.equal(pendingCount(agent), 0)
  })
  assertNoFailureFeedback(lines)
  assert.deepEqual(calls, { final: 0, structured: 0, planner: 0, search: 0 })
}

async function testEmptyReplyHasNoFailureFeedback(): Promise<void> {
  const { agent } = createAgent('')
  const lines = await captureDiagnostics(async () => {
    const result = await runRawAgentPipeline(rawMessage(), agent)
    assert.equal(result.status, 'AGENT_RESULT')
    if (result.status !== 'AGENT_RESULT') throw new Error('expected admitted request')
    assert.equal(result.agentResult.kind, 'NO_REPLY')
    assert.equal(result.outboundCommand, null)
    assert.equal(pendingCount(agent), 0)
  })
  assertNoFailureFeedback(lines)
}

async function testNormalSuccessStillStagesOnce(): Promise<void> {
  const { agent } = createAgent('正常回复')
  const lines = await captureDiagnostics(async () => {
    const result = await runRawAgentPipeline(rawMessage(), agent)
    assert.equal(result.status, 'AGENT_RESULT')
    if (result.status !== 'AGENT_RESULT') throw new Error('expected admitted request')
    assert.equal(result.agentResult.kind, 'SUCCESS_TEXT')
    assert.equal(result.outboundCommand?.text, `正常回复${YEYE_REPLY_SIGNATURE}`)
    assert.equal(pendingCount(agent), 1)
  })
  assertNoFailureFeedback(lines)
}

async function testDeterministicReplyDeliveryThroughAdapter(): Promise<void> {
  const cases = [
    { text: '查看我的记忆', memory: true, expected: /持久个人记忆/u },
    { text: '查看我的记忆 第2页', memory: true, expected: /第2页/u },
    { text: '以后叫我小林', memory: true, expected: /好，以后叫你小林/u },
    { text: '以后回答简短一点', memory: true, expected: /好，以后我尽量简短一点/u },
    { text: '恢复默认回答长度', memory: true, expected: /没有保存这个偏好/u },
    { text: '取消我的称呼', memory: true, expected: /没有保存自定义称呼/u },
    { text: '查看我的记忆', memory: false, expected: /记忆功能现在不可用/u },
    { text: '以后回答简短一点', memory: false, expected: /记忆功能现在不可用/u },
    { text: '记住本群的规则', memory: false, expected: /这个我现在处理不了/u },
  ]
  for (const [index, entry] of cases.entries()) {
    for (const status of ['SENT', 'FAILED'] as const) {
      const directory = mkdtempSync(join(tmpdir(), 'wechat-deterministic-ack-'))
      const filePath = join(directory, 'memory.json')
      writeFileSync(filePath, JSON.stringify({ version: 1, records: [] }))
      let backgroundCalls = 0
      const memory = new MemoryService({
        store: new MemoryStore({ filePath, log: () => {} }), enableTimer: false, log: () => {},
        extractor: new MemoryExtractor(async () => { backgroundCalls += 1; return '[]' }),
        mutate: async () => { backgroundCalls += 1; return '{"operation":"NONE"}' },
      })
      const continuation = new ContinuationSessionStore()
      const restart = new RestartContinuityStore({ filePath: join(directory, 'restart.json') })
      let restartStages = 0
      restart.stage = () => { restartStages += 1; return false }
      const { agent, calls, ambient, requesterLocal } = failureFixture({
        memory: entry.memory ? memory : null,
        continuationSessionStore: continuation, restartContinuityStore: restart,
      })
      const store = pendingStore(agent)
      const stage = store.stage.bind(store)
      let stages = 0
      store.stage = (input) => { stages += 1; return stage(input) }
      try {
        const content = `@椰椰\u2005${entry.text}`
        const result = await runRawAgentPipeline({
          ...rawMessage(`deterministic-${index}-${status}`, content),
          requesterRole: 'MEMBER', userContentSpan: { start: 0, length: content.length },
        }, agent)
        assert.equal(result.status, 'AGENT_RESULT')
        if (result.status !== 'AGENT_RESULT') throw new Error('expected admitted deterministic request')
        const command = result.outboundCommand
        assert(command)
        assert.match(command.text, entry.expected)
        assert.equal(command.contentSha256, sha256Utf8(command.text))
        assert.equal(agent.takeOutboundIdentity(result.request, command.text)?.outboundId, command.outboundId,
          'adapter must use the registered pending identity')
        assert.equal(stages, 1)
        assert.equal(pendingCount(agent), 1)
        assertNoAssistant(ambient)
        assertNoAssistantLocal(requesterLocal)
        const savedMemory = readFileSync(filePath, 'utf8')
        const ack: OutboundDeliveryAck = { ...command, status, errorCode: '' }
        if (status === 'SENT') {
          assert.equal(agent.observeOutboundDelivery({ ...ack, requestMessageId: 'wrong-request' }).reason, 'REQUEST_ID_MISMATCH')
          assert.equal(agent.observeOutboundDelivery({ ...ack, contentSha256: sha256Utf8('wrong text') }).reason, 'CONTENT_HASH_MISMATCH')
          assert.equal(pendingCount(agent), 1)
          assertNoAssistant(ambient)
          assertNoAssistantLocal(requesterLocal)
        }
        assert.deepEqual(agent.observeOutboundDelivery(ack), {
          accepted: true, reason: status === 'SENT' ? 'SENT_COMMITTED' : 'FAILED_DISCARDED',
        })
        assert.equal(agent.observeOutboundDelivery(ack).reason, 'DUPLICATE_ACK')
        assert.equal(pendingCount(agent), 0)
        const assistants = ambient.entries(ROOM).filter((line) => line.speakerType === 'ASSISTANT')
        const localAssistants = requesterLocal.entries(ROOM, BASE_REQUEST.requesterId).filter((line) => line.senderId === 'ASSISTANT')
        assert.equal(assistants.length, status === 'SENT' ? 1 : 0)
        assert.equal(localAssistants.length, status === 'SENT' ? 1 : 0)
        if (status === 'SENT') {
          assert.equal(assistants[0]?.text, command.text)
          assert.equal(localAssistants[0]?.text, command.text)
          assert.equal(assistants[0]?.assistantOrigin, 'GROUP_REPLY')
        }
        assert.equal(requesterLocal.entries(ROOM, 'other-requester').length, 0)
        assert.equal(requesterLocal.entries('other-room@chatroom', BASE_REQUEST.requesterId).length, 0)
        assert.equal(readFileSync(filePath, 'utf8'), savedMemory, 'ACK must not mutate or roll back memory')
        assert.equal(restartStages, 0)
        assert.equal(continuation.getActive({ groupConversationId: ROOM, requesterId: BASE_REQUEST.requesterId }), null)
        assert.equal(backgroundCalls, 0)
        assert.deepEqual(calls, { final: 0, structured: 0, planner: 0, search: 0 })
      } finally {
        memory.close()
        rmSync(directory, { recursive: true, force: true })
      }
    }
  }
}

async function testDeterministicReplyPendingConflictFailsClosed(): Promise<void> {
  const { agent, calls } = failureFixture()
  pendingStore(agent).stage({ requestMessageId: REQUEST_ID, conversationId: ROOM,
    conversationType: 'GROUP', text: 'existing reply', timestamp: BASE_REQUEST.timestamp })
  const content = '@椰椰\u2005查看我的记忆'
  const result = await runRawAgentPipeline({ ...rawMessage(REQUEST_ID, content),
    userContentSpan: { start: 0, length: content.length } }, agent)
  assert.equal(result.status, 'AGENT_RESULT')
  if (result.status !== 'AGENT_RESULT') throw new Error('expected admitted request')
  assert.equal(result.agentResult.kind, 'ERROR')
  assert.equal(result.outboundCommand, null)
  assert.equal(pendingCount(agent), 1)
  assert.deepEqual(calls, { final: 0, structured: 0, planner: 0, search: 0 })
}

async function testDeterministicReplyStagingFailureFailsClosed(): Promise<void> {
  const { agent, calls } = failureFixture()
  const store = pendingStore(agent)
  const stage = store.stage.bind(store)
  let stages = 0
  store.stage = (input) => { stages += 1; stage(input); throw new Error('synthetic staged-then-failed') }
  const content = '@椰椰\u2005查看我的记忆'
  const result = await runRawAgentPipeline({ ...rawMessage(REQUEST_ID, content),
    userContentSpan: { start: 0, length: content.length } }, agent)
  assert.equal(result.status, 'AGENT_RESULT')
  if (result.status !== 'AGENT_RESULT') throw new Error('expected admitted request')
  assert.equal(result.agentResult.kind, 'ERROR')
  assert.equal(result.outboundCommand, null)
  assert.equal(stages, 1)
  assert.equal(pendingCount(agent), 1)
  assert(store.getIdentityFor(REQUEST_ID, `记忆功能现在不可用，暂时没法查看。${YEYE_REPLY_SIGNATURE}`))
  assert.deepEqual(calls, { final: 0, structured: 0, planner: 0, search: 0 })
}

async function testDeterministicReplyExpiredAck(): Promise<void> {
  const { agent, calls, ambient, requesterLocal } = failureFixture()
  const content = '@椰椰\u2005查看我的记忆'
  const result = await runRawAgentPipeline({ ...rawMessage(REQUEST_ID, content),
    userContentSpan: { start: 0, length: content.length } }, agent)
  assert.equal(result.status, 'AGENT_RESULT')
  if (result.status !== 'AGENT_RESULT' || !result.outboundCommand) throw new Error('expected deterministic outbound')
  assert.equal(result.outboundCommand.text, `记忆功能现在不可用，暂时没法查看。${YEYE_REPLY_SIGNATURE}`)
  // Advance only this store's clock, without sleeping or changing process time.
  ;(pendingStore(agent) as unknown as { clock: () => number }).clock = () => Date.now() + 10 * 60_000
  assert.equal(agent.observeOutboundDelivery({ ...result.outboundCommand, status: 'SENT', errorCode: '' }).reason, 'PENDING_EXPIRED')
  assertNoAssistant(ambient)
  assertNoAssistantLocal(requesterLocal)
  assert.deepEqual(calls, { final: 0, structured: 0, planner: 0, search: 0 })
}

run()
