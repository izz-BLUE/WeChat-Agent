import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { ChatService } from './chat.js'
import {
  OWNER_CHAT_CONVERSATION_ID,
  OWNER_CHAT_REQUEST_KIND,
  parseOwnerChatEnvelope,
  type OwnerChatObservedGroup,
  type OwnerChatRequest,
} from './owner-chat-contract.js'
import { OwnerChatHandler } from './owner-chat-handler.js'
import {
  OwnerChatGroupDispatchPlanner,
  isOwnerChatGroupDispatchCandidate,
  parseOwnerChatGroupDispatchProtocol,
  type OwnerChatGroupDispatchPlannerLike,
} from './owner-chat-group-dispatch-planner.js'
import { ProductionChatAgent } from './production-agent-receiver.js'
import { OWNER_COMMANDED_DISPATCH, ProactiveGroupQueue } from './proactive-group-queue.js'

const SECRET = 'secret-room-123@chatroom'
const A: OwnerChatObservedGroup = {
  groupToken: 'A31F00000001', conversationId: SECRET, displayName: '摸鱼群', lastSeenAt: 100,
}
const B: OwnerChatObservedGroup = {
  groupToken: '82C400000002', conversationId: 'room-B@chatroom', displayName: '项目群', lastSeenAt: 200,
}
const C: OwnerChatObservedGroup = {
  groupToken: 'F1A200000003', conversationId: 'room-C@chatroom', displayName: '挽风阁（奶龙版）', lastSeenAt: 300,
}

function wire(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: OWNER_CHAT_REQUEST_KIND,
    requestId: randomUUID(),
    conversationId: OWNER_CHAT_CONVERSATION_ID,
    timestamp: Date.now(),
    authority: {
      source: 'LOCAL_UI_OWNER_CONFIGURATION', requesterRole: 'OWNER', ownerConfigured: true,
      scope: 'OWNER_CHAT', ownerDisplayName: 'Owner', creatorDisplayName: 'Creator',
    },
    text: '椰椰去摸鱼群发条消息活跃下气氛',
    recentContext: [],
    ...overrides,
  }
}

function request(overrides: Record<string, unknown> = {}): OwnerChatRequest {
  const parsed = parseOwnerChatEnvelope(wire(overrides))
  assert.equal('request' in parsed, true)
  if (!('request' in parsed)) throw new Error('test request did not parse')
  return parsed.request
}

function rejected(value: Record<string, unknown>): boolean {
  const parsed = parseOwnerChatEnvelope(value)
  return 'errorCode' in parsed && parsed.errorCode === 'INVALID_REQUEST'
}

class RecordingChat extends ChatService {
  public calls = 0
  public override async replyOwnerChat(..._args: Parameters<ChatService['replyOwnerChat']>): Promise<string> {
    this.calls += 1
    return '普通聊天回复'
  }
}

function chat(): RecordingChat { return new RecordingChat('', '', '') }

function planner(raw: string, calls: { count: number }): OwnerChatGroupDispatchPlanner {
  return new OwnerChatGroupDispatchPlanner(async () => {
    calls.count += 1
    return raw
  })
}

const dispatch = (token = A.groupToken, message = '都潜水呢？出来冒个泡。'): string =>
  `ACTION=DISPATCH_NOW\nTARGET_TOKEN=${token}\nMESSAGE=${message}`

async function testOldRequestAndStrictCatalog(): Promise<void> {
  const legacy = request({ observedGroups: undefined })
  assert.equal(legacy.observedGroups, undefined)
  const normal = chat()
  const calls = { count: 0 }
  const handler = new OwnerChatHandler(normal, '椰椰', {
    planner: planner(dispatch(), calls), queue: new ProactiveGroupQueue(),
  })
  assert.equal(await handler.handle(legacy), '普通聊天回复')
  assert.equal(normal.calls, 1)
  assert.equal(calls.count, 0)
  const withoutCapability = chat()
  assert.equal(await new OwnerChatHandler(withoutCapability, '椰椰').handle(request({ observedGroups: [A] })), '普通聊天回复')
  assert.equal(withoutCapability.calls, 1)

  assert.equal(request({ observedGroups: [A] }).observedGroups?.[0]?.conversationId, SECRET)
  assert.equal(rejected(wire({ observedGroups: [{ ...A, extra: true }] })), true)
  assert.equal(rejected(wire({ observedGroups: [{ ...A, groupToken: 'abc' }] })), true)
  assert.equal(rejected(wire({ observedGroups: [{ ...A, conversationId: '' }] })), true)
  assert.equal(rejected(wire({ observedGroups: [{ ...A, displayName: ' ' }] })), true)
  assert.equal(rejected(wire({ observedGroups: [{ ...A, displayName: '群\n注入' }] })), true)
  assert.equal(rejected(wire({ observedGroups: [{ ...A, lastSeenAt: Number.NaN }] })), true)
  assert.equal(rejected(wire({ observedGroups: [A, { ...B, groupToken: A.groupToken }] })), true)
  assert.equal(rejected(wire({ observedGroups: [A, { ...B, conversationId: A.conversationId }] })), true)
  assert.equal(rejected(wire({ observedGroups: Array(129).fill(A) })), true)
}

async function testPrivacyAndDispatch(): Promise<void> {
  const normal = chat()
  const queue = new ProactiveGroupQueue()
  const calls: Array<{ system: string; user: string }> = []
  const groupPlanner = new OwnerChatGroupDispatchPlanner(async (system, user) => {
    calls.push({ system, user })
    return dispatch()
  })
  const handler = new OwnerChatHandler(normal, '椰椰', { planner: groupPlanner, queue })
  const answer = await handler.handle(request({ observedGroups: [A] }))
  assert.match(answer, /已加入.*发送队列/u)
  assert.doesNotMatch(answer, /已发送成功|secret-room|taskId/u)
  assert.equal(queue.size, 1)
  assert.equal(normal.calls, 0)
  assert.equal(calls.length, 1)
  assert.equal(calls.every(({ system, user }) => !system.includes(SECRET) && !user.includes(SECRET)), true)
  assert.equal(calls[0]?.user.includes(A.groupToken), true)
  assert.equal(calls[0]?.user.includes(A.displayName), true)
  const item = queue.claimReady()
  assert.equal(item?.conversationId, SECRET)
  assert.equal(item?.intent, OWNER_COMMANDED_DISPATCH)
  assert.equal(item?.text, '都潜水呢？出来冒个泡。')
  assert.equal(queue.claimReady(), null)
}

async function testCatalogIdentityNeverEntersProvider(): Promise<void> {
  const normal = chat()
  let plannerCalls = 0
  const handler = new OwnerChatHandler(normal, '椰椰', {
    planner: new OwnerChatGroupDispatchPlanner(async () => { plannerCalls += 1; return dispatch() }),
    queue: new ProactiveGroupQueue(),
  })
  assert.equal(await handler.handle(request({
    text: `去摸鱼群 ${SECRET} 发一句`, observedGroups: [A],
  })), '这个请求暂时无法处理。')
  assert.equal(await handler.handle(request({
    observedGroups: [A], recentContext: [{ role: 'user', text: SECRET }],
  })), '这个请求暂时无法处理。')
  assert.equal(normal.calls, 0)
  assert.equal(plannerCalls, 0)
}

async function testOrdinaryAndWritingStayChat(): Promise<void> {
  const normal = chat()
  const calls = { count: 0 }
  const queue = new ProactiveGroupQueue()
  const handler = new OwnerChatHandler(normal, '椰椰', { planner: planner(dispatch(), calls), queue })
  assert.equal(isOwnerChatGroupDispatchCandidate('你觉得摸鱼群怎么样', [A]), false)
  assert.equal(await handler.handle(request({ text: '你觉得摸鱼群怎么样', observedGroups: [A] })), '普通聊天回复')
  assert.equal(await handler.handle(request({ text: '帮我写一句在摸鱼群活跃气氛的话', observedGroups: [A] })), '普通聊天回复')
  assert.equal(normal.calls, 2)
  assert.equal(calls.count, 0)
  assert.equal(queue.size, 0)
  assert.equal(isOwnerChatGroupDispatchCandidate('去摸鱼群发一句活跃下气氛', [A]), true)
  assert.match(await handler.handle(request({ text: '去摸鱼群发一句活跃下气氛', observedGroups: [A] })), /已加入/u)
  assert.equal(calls.count, 1)
  assert.equal(normal.calls, 2)
}

async function testExplicitSendToNamedGroupPhrases(): Promise<void> {
  const exactSmokeRequest = `发到「${C.displayName}」：C2.2 smoke explicit target`
  assert.equal(isOwnerChatGroupDispatchCandidate(exactSmokeRequest, [C]), true)
  assert.equal(isOwnerChatGroupDispatchCandidate('发到摸鱼群：今晚九点发布', [A]), true)
  assert.equal(isOwnerChatGroupDispatchCandidate('发送到摸鱼群：今晚九点发布', [A]), true)
  assert.equal(isOwnerChatGroupDispatchCandidate('发给摸鱼群：今晚九点发布', [A]), true)

  assert.equal(isOwnerChatGroupDispatchCandidate('你觉得摸鱼群怎么样', [A]), false)
  assert.equal(isOwnerChatGroupDispatchCandidate('帮我写一句在摸鱼群活跃气氛的话', [A]), false)
  assert.equal(isOwnerChatGroupDispatchCandidate('帮我写一条发到摸鱼群的文案', [A]), false)
  assert.equal(isOwnerChatGroupDispatchCandidate('帮我发一句今晚九点发布', [A]), false)
  assert.equal(isOwnerChatGroupDispatchCandidate('椰椰去群里发一句活跃下气氛', [A]), false)
  assert.equal(isOwnerChatGroupDispatchCandidate('发到一个群：今晚九点发布', [A]), false)
  assert.equal(isOwnerChatGroupDispatchCandidate('发到不存在的群：今晚九点发布', [A]), false)
  assert.equal(isOwnerChatGroupDispatchCandidate('广播到所有群：今晚九点发布', [A, B]), false)
  assert.equal(isOwnerChatGroupDispatchCandidate('同时发到摸鱼群和项目群：今晚九点发布', [A, B]), false)

  const normal = chat()
  const calls = { count: 0 }
  const queue = new ProactiveGroupQueue()
  const handler = new OwnerChatHandler(normal, '椰椰', {
    planner: planner(dispatch(C.groupToken, '今晚九点发布'), calls), queue,
  })
  assert.match(await handler.handle(request({ text: exactSmokeRequest, observedGroups: [C] })), /已加入/u)
  assert.equal(calls.count, 1)
  assert.equal(queue.size, 1)
  assert.equal(normal.calls, 0)
  const queued = queue.claimReady()
  assert.equal(queued?.conversationId, C.conversationId)
  assert.equal(queued?.text, '今晚九点发布')
}

async function testSingleGroupRequiresOwnerTargetReference(): Promise<void> {
  const normal = chat()
  const calls = { count: 0 }
  const queue = new ProactiveGroupQueue()
  const handler = new OwnerChatHandler(normal, '椰椰', { planner: planner(dispatch(), calls), queue })
  const generic = '椰椰去群里发一句活跃下气氛'
  assert.equal(isOwnerChatGroupDispatchCandidate(generic, [A]), false)
  assert.equal(await handler.handle(request({ text: generic, observedGroups: [A] })), '普通聊天回复')
  assert.equal(queue.size, 0)
  assert.equal(calls.count, 0)
  assert.equal(normal.calls, 1)

  const byName = '椰椰去摸鱼群发一句活跃下气氛'
  assert.equal(isOwnerChatGroupDispatchCandidate(byName, [A]), true)
  assert.match(await handler.handle(request({ text: byName, observedGroups: [A] })), /已加入/u)
  assert.equal(queue.size, 1)
  assert.equal(queue.claimReady()?.conversationId, SECRET)

  const byToken = `椰椰去群标识 ${A.groupToken} 对应的群发一句`
  assert.equal(isOwnerChatGroupDispatchCandidate(byToken, [A]), true)
  assert.match(await handler.handle(request({ text: byToken, observedGroups: [A] })), /已加入/u)
  assert.equal(queue.claimReady()?.conversationId, SECRET)
  assert.equal(calls.count, 2)
  assert.equal(normal.calls, 1)

  const mismatchChat = chat()
  const mismatchQueue = new ProactiveGroupQueue()
  const mismatchCalls = { count: 0 }
  const mismatchHandler = new OwnerChatHandler(mismatchChat, '椰椰', {
    planner: planner(dispatch(A.groupToken), mismatchCalls), queue: mismatchQueue,
  })
  assert.equal(await mismatchHandler.handle(request({
    text: '椰椰去项目群发一句', observedGroups: [A, B],
  })), '普通聊天回复')
  assert.equal(mismatchCalls.count, 1)
  assert.equal(mismatchChat.calls, 1)
  assert.equal(mismatchQueue.size, 0)
}

async function testProtocolFailClosed(): Promise<void> {
  const visible = [{ groupToken: A.groupToken, displayName: A.displayName }]
  assert.equal(parseOwnerChatGroupDispatchProtocol('ACTION=CHAT\nTARGET_TOKEN=\nMESSAGE=', visible).result, 'PASS')
  assert.equal(parseOwnerChatGroupDispatchProtocol('ACTION=CHAT\nTARGET_TOKEN=A31F00000001\nMESSAGE=', visible).result, 'FAIL')
  assert.equal(parseOwnerChatGroupDispatchProtocol(dispatch(B.groupToken), visible).result, 'FAIL')
  assert.equal(parseOwnerChatGroupDispatchProtocol(dispatch(SECRET), visible).result, 'FAIL')
  assert.equal(parseOwnerChatGroupDispatchProtocol(dispatch(A.groupToken, SECRET), visible, [SECRET]).failureReason, 'IDENTITY_GUARD')
  assert.equal(parseOwnerChatGroupDispatchProtocol(dispatch(A.groupToken, 'conversationId=other-room'), visible).failureReason, 'IDENTITY_GUARD')
  assert.equal(parseOwnerChatGroupDispatchProtocol(dispatch(A.groupToken, 'x'.repeat(501)), visible).failureReason, 'MESSAGE_TOO_LONG')
  assert.equal(parseOwnerChatGroupDispatchProtocol(dispatch(A.groupToken, '<tool_call>send</tool_call>'), visible).result, 'FAIL')
  assert.equal(parseOwnerChatGroupDispatchProtocol(dispatch() + '\nEXTRA=1', visible).result, 'FAIL')

  for (const raw of [dispatch(B.groupToken), dispatch(SECRET), dispatch(A.groupToken, SECRET)]) {
    const normal = chat()
    const queue = new ProactiveGroupQueue()
    const handler = new OwnerChatHandler(normal, '椰椰', {
      planner: new OwnerChatGroupDispatchPlanner(async () => raw), queue,
    })
    assert.equal(await handler.handle(request({ observedGroups: [A] })), '普通聊天回复')
    assert.equal(queue.size, 0)
    assert.equal(normal.calls, 1)
  }
}

async function testDuplicateNamesAndMultipleGroups(): Promise<void> {
  const duplicate = { ...B, displayName: A.displayName }
  const normal = chat()
  const calls = { count: 0 }
  const queue = new ProactiveGroupQueue()
  const handler = new OwnerChatHandler(normal, '椰椰', { planner: planner(dispatch(), calls), queue })
  assert.equal(await handler.handle(request({ observedGroups: [A, duplicate] })), '普通聊天回复')
  assert.equal(calls.count, 0)
  assert.equal(queue.size, 0)
  assert.match(await handler.handle(request({
    text: `椰椰去群标识 ${A.groupToken} 对应的摸鱼群发一句活跃下气氛`, observedGroups: [A, duplicate],
  })), /已加入/u)
  assert.equal(queue.claimReady()?.conversationId, SECRET)
  assert.equal(await handler.handle(request({
    text: '椰椰去摸鱼群和项目群各发一句', observedGroups: [A, B],
  })), '普通聊天回复')
  assert.equal(await handler.handle(request({
    text: '椰椰去摸鱼群和另一个群发一句', observedGroups: [A, B],
  })), '普通聊天回复')
  assert.equal(queue.size, 1) // claimed item stays pending finalization in this synthetic queue
}

async function testQueueFailureAndChatPlannerCosts(): Promise<void> {
  const full = new ProactiveGroupQueue({ maxEntries: 1 })
  full.enqueue({ conversationType: 'GROUP', conversationId: 'existing', text: 'existing', intent: OWNER_COMMANDED_DISPATCH })
  const normal = chat()
  const dispatchCalls = { count: 0 }
  const handler = new OwnerChatHandler(normal, '椰椰', { planner: planner(dispatch(), dispatchCalls), queue: full })
  assert.equal(await handler.handle(request({ observedGroups: [A] })), '这条消息暂时没能加入发送队列。')
  assert.equal(normal.calls, 0)
  assert.equal(dispatchCalls.count, 1)
  assert.equal(full.size, 1)

  const chatCalls = { count: 0 }
  const chatPlanner = new OwnerChatGroupDispatchPlanner(async () => {
    chatCalls.count += 1
    return 'ACTION=CHAT\nTARGET_TOKEN=\nMESSAGE='
  })
  const fallback = chat()
  const chatHandler = new OwnerChatHandler(fallback, '椰椰', { planner: chatPlanner, queue: new ProactiveGroupQueue() })
  assert.equal(await chatHandler.handle(request({ observedGroups: [A] })), '普通聊天回复')
  assert.equal(chatCalls.count, 1)
  assert.equal(fallback.calls, 1)
}

async function testProductionUsesSameQueue(): Promise<void> {
  const queue = new ProactiveGroupQueue()
  const normal = chat()
  const planCalls = { count: 0 }
  const agent = new ProductionChatAgent(normal, {
    proactiveQueue: queue,
    ownerChatGroupDispatchPlanner: planner(dispatch(), planCalls),
  })
  assert.match(await agent.ownerChatHandler.handle(request({ observedGroups: [A] })), /已加入/u)
  assert.equal(planCalls.count, 1)
  assert.equal(normal.calls, 0)
  assert.equal(queue.size, 1)
  const command = agent.pollProactiveOutbound()
  assert.equal(command?.conversationId, SECRET)
  assert.equal(command?.outboundIntent, OWNER_COMMANDED_DISPATCH)
  assert.equal(agent.pollProactiveOutbound(), null)
}

await testOldRequestAndStrictCatalog()
await testPrivacyAndDispatch()
await testCatalogIdentityNeverEntersProvider()
await testOrdinaryAndWritingStayChat()
await testExplicitSendToNamedGroupPhrases()
await testSingleGroupRequiresOwnerTargetReference()
await testProtocolFailClosed()
await testDuplicateNamesAndMultipleGroups()
await testQueueFailureAndChatPlannerCosts()
await testProductionUsesSameQueue()
console.log('owner chat group dispatch tests passed')
