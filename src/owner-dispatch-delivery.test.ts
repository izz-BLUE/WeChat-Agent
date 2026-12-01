import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { ChatService } from './chat.js'
import { ProductionChatAgent } from './production-agent-receiver.js'
import { OWNER_CHAT_CONVERSATION_ID, OWNER_CHAT_REQUEST_KIND, type OwnerChatRequest } from './owner-chat-contract.js'
import { OwnerChatGroupDispatchPlanner } from './owner-chat-group-dispatch-planner.js'
import { createConnection, type Socket } from 'node:net'
import { OwnerDispatchDeliveryTracker, ownerDispatchDeliveryText } from './owner-dispatch-delivery.js'
import { PendingOutboundReplyStore, sha256Utf8, type OutboundDeliveryAck } from './outbound-delivery.js'
import { ProactiveGroupQueue } from './proactive-group-queue.js'
import { ProductionAgentTransportServer } from './production-agent-transport.js'
import { GroupAmbientContext } from './group-ambient-context.js'
import { OwnerChatHandler } from './owner-chat-handler.js'
import type { MemoryService } from './memory-service.js'

const group = { groupToken: 'A31F00000001', conversationId: 'private-room@chatroom', displayName: '测试群', lastSeenAt: 100 }
const request = (): OwnerChatRequest => ({
  kind: OWNER_CHAT_REQUEST_KIND, requestId: randomUUID(), conversationId: OWNER_CHAT_CONVERSATION_ID,
  timestamp: Date.now(), text: '去「测试群」发条消息', recentContext: [], observedGroups: [group],
  authority: { source: 'LOCAL_UI_OWNER_CONFIGURATION', requesterRole: 'OWNER', ownerConfigured: true,
    scope: 'OWNER_CHAT', ownerDisplayName: null, creatorDisplayName: null },
})

class RecordingChat extends ChatService {
  public normalCalls = 0
  public recentContext: Parameters<ChatService['replyOwnerChat']>[1] = []
  public override async replyOwnerChat(_text: string, context: Parameters<ChatService['replyOwnerChat']>[1]): Promise<string> {
    this.normalCalls++
    this.recentContext = context
    return '普通聊天回复'
  }
}

function fixture() {
  const chat = new RecordingChat('', '', '')
  let plannerCalls = 0
  let memoryAccesses = 0
  const queue = new ProactiveGroupQueue()
  const ambient = new GroupAmbientContext()
  const agent = new ProductionChatAgent(chat, {
    proactiveQueue: queue,
    ambientContext: ambient,
    memory: new Proxy({} as MemoryService, { get: () => {
      memoryAccesses++
      throw new Error('delivery must not access Memory')
    } }),
    ownerChatGroupDispatchPlanner: new OwnerChatGroupDispatchPlanner(async () => {
      plannerCalls++
      return `ACTION=DISPATCH_NOW\nTARGET_TOKEN=${group.groupToken}\nMESSAGE=大家好。`
    }),
  })
  return { agent, chat, queue, ambient, tracker: Reflect.get(agent, 'ownerDispatchDelivery') as OwnerDispatchDeliveryTracker,
    plannerCalls: () => plannerCalls, memoryAccesses: () => memoryAccesses }
}
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

async function testTerminalResults(): Promise<void> {
  for (const [status, errorCode, reason] of [
    ['SENT', '', '已发送到「测试群」。'],
    ['FAILED', 'SEND_RATE_LIMITED', '未发送到「测试群」：发送过于频繁，请约 49 秒后再试。'],
    ['FAILED', 'SEND_DISABLED', '未发送到「测试群」：发送已停用。'],
    ['FAILED', 'SEND_CIRCUIT_OPEN', '未发送到「测试群」：发送保护已触发，请稍后再试。'],
    ['FAILED', 'NATIVE_TIMEOUT', '未发送到「测试群」：发送失败。'],
    ['FAILED', 'SEND_BOUNDARY_ERROR', '未发送到「测试群」：发送失败。'],
    ['FAILED', 'future-code-private-exception', '未发送到「测试群」：发送失败。'],
  ] as const) {
    const { agent, tracker, plannerCalls, chat, ambient, memoryAccesses } = fixture()
    const answer = agent.ownerChatHandler.handle(request())
    await turn()
    assert.equal(tracker.size, 1)
    const command = agent.pollProactiveOutbound()!
    assert.ok(command)
    const ack = { ...command, status, errorCode, ...(errorCode === 'SEND_RATE_LIMITED' ? { retryAfterSeconds: 49 } : {}) }
    assert.equal(agent.observeOutboundDelivery(ack).accepted, true)
    assert.equal(await answer, reason)
    assert.equal(tracker.size, 0)
    assert.equal(agent.observeOutboundDelivery(ack).reason, 'DUPLICATE_ACK')
    assert.equal(agent.pollProactiveOutbound(), null, 'NO_AUTO_RETRY')
    assert.equal(ambient.entries(group.conversationId).filter((entry) => entry.speakerType === 'ASSISTANT').length,
      status === 'SENT' ? 1 : 0)
    assert.equal(plannerCalls(), 1, 'delivery performs no model call')
    assert.equal(chat.normalCalls, 0)
    assert.equal(memoryAccesses(), 0)
    for (const secret of [group.conversationId, command.outboundId, command.requestMessageId, command.contentSha256, errorCode]) {
      if (secret) assert.equal(reason.includes(secret), false)
    }
  }
  assert.equal(ownerDispatchDeliveryText('测试群', { status: 'FAILED', errorCode: 'SEND_RATE_LIMITED' }),
    '未发送到「测试群」：发送过于频繁，请稍后再试。')
}

async function testExactConcurrentCorrelation(): Promise<void> {
  const { agent, tracker, plannerCalls } = fixture()
  let firstDone = false
  const first = agent.ownerChatHandler.handle(request()).then((value) => { firstDone = true; return value })
  const second = agent.ownerChatHandler.handle(request())
  await turn()
  const a = agent.pollProactiveOutbound()!
  const b = agent.pollProactiveOutbound()!
  assert.notEqual(a.requestMessageId, b.requestMessageId)
  assert.equal(a.conversationId, b.conversationId)
  assert.equal(a.text, b.text)
  assert.equal(tracker.size, 2)
  const bAck: OutboundDeliveryAck = { ...b, status: 'FAILED', errorCode: 'SEND_RATE_LIMITED', retryAfterSeconds: 49 }
  assert.equal(agent.observeOutboundDelivery(bAck).accepted, true)
  assert.match(await second, /未发送.*49 秒/u)
  assert.equal(firstDone, false)
  assert.equal(agent.observeOutboundDelivery(bAck).reason, 'DUPLICATE_ACK')
  assert.equal(tracker.size, 1)
  assert.equal(agent.observeOutboundDelivery({ ...a, status: 'SENT', errorCode: '', requestMessageId: b.requestMessageId }).reason,
    'REQUEST_ID_MISMATCH')
  assert.equal(agent.observeOutboundDelivery({ ...a, status: 'SENT', errorCode: '', contentSha256: '0'.repeat(64) }).reason,
    'CONTENT_HASH_MISMATCH')
  assert.equal(firstDone, false)
  assert.equal(agent.observeOutboundDelivery({ ...a, status: 'SENT', errorCode: '' }).accepted, true)
  assert.equal(await first, '已发送到「测试群」。')
  assert.equal(tracker.size, 0)
  assert.equal(plannerCalls(), 2)
}

async function testUnrelatedAckAndCancellation(): Promise<void> {
  const { agent, tracker, queue } = fixture()
  const controller = new AbortController()
  const answer = agent.ownerChatHandler.handle(request(), controller.signal)
  await turn()
  const owner = agent.pollProactiveOutbound()!
  for (const intent of ['AMBIENT_NAME_TRIGGERED_REPLY', 'PROACTIVE_MESSAGE'] as const) {
    queue.enqueue({ conversationType: 'GROUP', conversationId: group.conversationId, text: '大家好。', intent })
    const unrelated = agent.pollProactiveOutbound()!
    assert.equal(agent.observeOutboundDelivery({ ...unrelated, status: 'SENT', errorCode: '' }).accepted, true)
    assert.equal(tracker.size, 1)
  }
  // Even a synthetic GROUP record with the same request identity cannot settle
  // the Owner waiter: the store's trusted staged origin is checked as well.
  const pending = Reflect.get(agent, 'pendingOutbound') as PendingOutboundReplyStore
  const reply = pending.stage({ conversationType: 'GROUP', conversationId: group.conversationId,
    requestMessageId: owner.requestMessageId, text: '大家好。', timestamp: Date.now(), assistantOrigin: 'GROUP_REPLY' })
  assert.equal(agent.observeOutboundDelivery({ ...reply, status: 'SENT', errorCode: '' }).accepted, true)
  assert.equal(tracker.size, 1)
  for (const retryAfterSeconds of [0, -1, 3601, 1.5, NaN, Infinity]) {
    assert.equal(agent.observeOutboundDelivery({ ...owner, status: 'FAILED', errorCode: 'SEND_RATE_LIMITED', retryAfterSeconds }).reason,
      'INVALID_ACK')
    assert.equal(tracker.size, 1)
  }
  controller.abort()
  assert.equal(await answer, '已加入「测试群」发送队列，但暂未确认最终发送结果。')
  assert.equal(tracker.size, 0)
  assert.equal(agent.observeOutboundDelivery({ ...owner, status: 'FAILED', errorCode: 'SEND_FAILED' }).accepted, true)
  assert.equal(tracker.size, 0, 'late ACK cannot recreate a waiter')
  const preCancelled = new AbortController()
  preCancelled.abort()
  const cancelled = fixture()
  await cancelled.agent.ownerChatHandler.handle(request(), preCancelled.signal)
  assert.equal(cancelled.queue.size, 0)
}

async function testTrackerBounds(): Promise<void> {
  const tracker = new OwnerDispatchDeliveryTracker(15, 2)
  const a = tracker.wait('a')
  const b = tracker.wait('b')
  assert.equal(tracker.size, 2)
  assert.deepEqual(await tracker.wait('c'), { status: 'UNKNOWN' })
  assert.deepEqual(await tracker.wait('a'), { status: 'UNKNOWN' }, 'duplicate registration leaves original intact')
  assert.equal(new OwnerDispatchDeliveryTracker().size, 0, 'restart has no persisted waiter')
  assert.deepEqual(await a, { status: 'UNKNOWN' })
  assert.deepEqual(await b, { status: 'UNKNOWN' })
  assert.equal(tracker.size, 0)
  assert.throws(() => new OwnerDispatchDeliveryTracker(10001))
  assert.throws(() => new OwnerDispatchDeliveryTracker(8000, 65))
  const controller = new AbortController()
  const cancelled = tracker.wait('cancelled', controller.signal)
  controller.abort()
  assert.deepEqual(await cancelled, { status: 'UNKNOWN' })
  assert.equal(tracker.size, 0)
}

async function testHandlerTimeoutAndOrdinaryChat(): Promise<void> {
  const tracker = new OwnerDispatchDeliveryTracker(15)
  const queue = new ProactiveGroupQueue()
  const chat = new RecordingChat('', '', '')
  let plannerCalls = 0
  const handler = new OwnerChatHandler(chat, '椰椰', {
    queue, deliveryTracker: tracker,
    planner: new OwnerChatGroupDispatchPlanner(async () => {
      plannerCalls++
      return `ACTION=DISPATCH_NOW\nTARGET_TOKEN=${group.groupToken}\nMESSAGE=大家好。`
    }),
  })
  assert.equal(await handler.handle({ ...request(), text: '你好' }), '普通聊天回复')
  assert.equal(tracker.size, 0)
  assert.equal(plannerCalls, 0)
  assert.equal(await handler.handle(request()), '已加入「测试群」发送队列，但暂未确认最终发送结果。')
  assert.equal(tracker.size, 0)
  assert.equal(queue.size, 1)
  assert.equal(plannerCalls, 1)
  assert.equal(chat.normalCalls, 1)
}

async function connect(endpoint: string): Promise<Socket> {
  const socket = createConnection(endpoint)
  socket.setEncoding('utf8')
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
  return socket
}

function readResponse(socket: Socket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let buffer = ''
    const onData = (chunk: string): void => {
      buffer += chunk
      if (buffer.includes('\n')) {
        socket.removeListener('data', onData)
        socket.removeListener('error', reject)
        resolve(JSON.parse(buffer.slice(0, buffer.indexOf('\n'))) as Record<string, unknown>)
      }
    }
    socket.on('data', onData)
    socket.once('error', reject)
  })
}

async function testDedicatedOwnerPipeDoesNotBlockRuntime(): Promise<void> {
  const { agent, tracker, plannerCalls, chat, queue } = fixture()
  const completion = () => {
    let resolve!: () => void
    const done = new Promise<void>((finish) => { resolve = finish })
    return { done, resolve }
  }
  let admitted = completion()
  const cancelled = completion()
  const enqueue = queue.enqueue.bind(queue)
  queue.enqueue = (input) => { const result = enqueue(input); admitted.resolve(); return result }
  const server = new ProductionAgentTransportServer({ pipeName: `owner-delivery-${randomUUID()}`, agent,
    ownerChatHandler: { handle: (ownerRequest, signal) => {
      signal?.addEventListener('abort', cancelled.resolve, { once: true })
      return agent.ownerChatHandler.handle(ownerRequest, signal)
    } } })
  await server.start()
  const owner = await connect(server.endpoint)
  const runtime = await connect(server.endpoint)
  try {
    const ownerRequest = request()
    const final = readResponse(owner)
    owner.write(JSON.stringify(ownerRequest) + '\n')
    // Independent control traffic can run while the Owner connection waits.
    await admitted.done
    assert.equal(tracker.size, 1)
    let response = readResponse(runtime)
    runtime.write(JSON.stringify({ kind: 'PROACTIVE_OUTBOUND_POLL', pollId: randomUUID() }) + '\n')
    const command = await response
    assert.equal(command.kind, 'PROACTIVE_OUTBOUND_COMMAND')
    response = readResponse(runtime)
    runtime.write(JSON.stringify({ kind: 'OUTBOUND_DELIVERY_ACK', payload: {
      outboundId: command.outboundId, requestMessageId: command.requestMessageId, contentSha256: command.contentSha256,
      status: 'FAILED', errorCode: 'SEND_RATE_LIMITED', retryAfterSeconds: 0,
    } }) + '\n')
    assert.equal((await response).code, 'INVALID_INBOUND')
    assert.equal(tracker.size, 1)
    response = readResponse(runtime)
    runtime.write(JSON.stringify({ kind: 'OUTBOUND_DELIVERY_ACK', payload: {
      outboundId: command.outboundId, requestMessageId: command.requestMessageId, contentSha256: command.contentSha256,
      status: 'FAILED', errorCode: 'SEND_RATE_LIMITED', retryAfterSeconds: 49,
    } }) + '\n')
    assert.equal((await response).kind, 'DELIVERY_ACK_ACCEPTED')
    const visible = await final
    assert.deepEqual(visible, { kind: 'OWNER_CHAT_RESPONSE', requestId: ownerRequest.requestId,
      status: 'OK', text: '未发送到「测试群」：发送过于频繁，请约 49 秒后再试。' })
    assert.equal(plannerCalls(), 1)
    assert.equal(chat.normalCalls, 0)
    // Disconnect/deactivation cleans the exact in-flight wait.
    admitted = completion()
    owner.write(JSON.stringify(request()) + '\n')
    await admitted.done
    assert.equal(tracker.size, 1)
    owner.destroy()
    await cancelled.done
    assert.equal(tracker.size, 0)
  } finally {
    owner.destroy()
    runtime.destroy()
    await server.stop()
  }
}

async function testImageDispatch(): Promise<void> {
  const { agent, ambient, chat, plannerCalls, queue } = fixture()
  const path = 'C:\\测试目录\\群图片.png'
  const imageRequest = { ...request(), text: `/发图 ${group.groupToken} | ${path}` }
  const reply = agent.ownerChatHandler.handle(imageRequest)
  assert.equal(agent.pollProactiveOutbound(), null, 'legacy poll must leave the image queued')
  assert.equal(queue.enqueue({
    conversationType: 'GROUP', conversationId: group.conversationId, text: '普通群消息', intent: 'PROACTIVE_MESSAGE',
  }).accepted, true)
  const text = agent.pollProactiveOutbound()!
  const image = agent.pollProactiveOutbound(true)!
  assert.equal(text.text, '普通群消息')
  assert.equal(image.imagePath, path)
  assert.equal(image.text, '')
  assert.equal(image.conversationId, group.conversationId)
  assert.equal(image.contentSha256, sha256Utf8(path))
  assert.equal(image.outboundIntent, 'OWNER_COMMANDED_DISPATCH')
  assert.equal(agent.observeOutboundDelivery({ ...text, status: 'DISPATCHED', errorCode: '' }).reason, 'INVALID_ACK')
  assert.equal(agent.observeOutboundDelivery({ ...image, status: 'SENT', errorCode: '' }).reason, 'INVALID_ACK')
  assert.equal(agent.observeOutboundDelivery({
    ...image, status: 'DISPATCHED', errorCode: '', contentSha256: sha256Utf8('different path'),
  }).reason, 'CONTENT_HASH_MISMATCH')
  const dispatch = { ...image, status: 'DISPATCHED', errorCode: '' } as const
  assert.equal(agent.observeOutboundDelivery(dispatch).reason, 'DISPATCH_CONFIRMED')
  assert.match(await reply, /派发.*尚未确认.*收到/u)
  assert.equal(agent.observeOutboundDelivery(dispatch).reason, 'DUPLICATE_ACK')
  assert.equal(ambient.entries(group.conversationId).length, 0)
  assert.equal(agent.pollProactiveOutbound(true), null)
  for (const invalid of [
    { ...imageRequest, text: `/发图 ${group.conversationId} | ${path}` },
    { ...imageRequest, observedGroups: [{ ...group, conversationId: group.groupToken }] },
    { ...imageRequest, text: '/发图 测试群 | 相对路径.png' },
    { ...imageRequest, text: '/发图 测试群 | \\\\server\\share\\图片.png' },
  ]) {
    assert.ok(await agent.ownerChatHandler.handle(invalid))
    assert.equal(agent.pollProactiveOutbound(true), null)
  }
  assert.equal(plannerCalls(), 0)
  assert.equal(chat.normalCalls, 0)
  assert.equal(await agent.ownerChatHandler.handle({
    ...request(), text: '你好', recentContext: [{ role: 'user', text: imageRequest.text }],
  }), '普通聊天回复')
  assert.deepEqual(chat.recentContext, [])
}

async function testImageRuntimePipe(testHost: string): Promise<void> {
  const { agent, ambient, plannerCalls } = fixture()
  const pipeName = `image-outbound-e2e-${randomUUID()}`
  const directory = await mkdtemp(join(tmpdir(), 'agent-image-outbound-'))
  const path = join(directory, '群图片.png')
  // Minimal PNG dimensions fixture. The Runtime endpoint is synthetic.
  await writeFile(path, Buffer.from('89504e470d0a1a0a0000000d4948445200000008000000080806', 'hex'))
  const server = new ProductionAgentTransportServer({ pipeName, agent, ownerChatHandler: agent.ownerChatHandler })
  await server.start()
  const owner = await connect(server.endpoint)
  try {
    for (const [mode, expected] of [
      ['accepted', '图片已交给微信派发，尚未确认「测试群」收到。'],
      ['rejected', '未发送到「测试群」：发送失败。'],
      ['blocked', '未发送到「测试群」：发送已停用。'],
    ] as const) {
      const ownerRequest = { ...request(), text: `/发图 测试群 | ${path}` }
      const reply = readResponse(owner)
      owner.write(JSON.stringify(ownerRequest) + '\n')
      const result = await promisify(execFile)(
        testHost, ['--image-outbound-agent-e2e', pipeName, mode], { timeout: 15_000 },
      )
      assert.match(result.stdout, /AGENT_IMAGE_OUTBOUND_E2E=PASS/u)
      assert.deepEqual(await reply, {
        kind: 'OWNER_CHAT_RESPONSE', requestId: ownerRequest.requestId, status: 'OK', text: expected,
      })
      assert.equal(ambient.entries(group.conversationId).length, 0)
    }
    assert.equal(plannerCalls(), 0)
  } finally {
    owner.destroy()
    await server.stop()
    await unlink(path)
    await rmdir(directory)
  }
}

await testTerminalResults()
await testExactConcurrentCorrelation()
await testUnrelatedAckAndCancellation()
await testTrackerBounds()
await testHandlerTimeoutAndOrdinaryChat()
await testDedicatedOwnerPipeDoesNotBlockRuntime()
await testImageDispatch()
if (process.argv[2]) await testImageRuntimePipe(process.argv[2])
console.log('owner dispatch delivery tests passed')
