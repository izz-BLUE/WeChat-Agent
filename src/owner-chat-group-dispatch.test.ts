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
  isExplicitOwnerChatGroupOperation,
  isOwnerChatGroupDispatchCandidate,
  parseOwnerChatGroupDispatchProtocol,
  type OwnerChatGroupDispatchPlan,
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

// Pins the deterministic terminal dispatch replies; intentionally duplicated
// from the handler so a silent string change fails the contract.
const TERMINAL_ERRORS = {
  TARGET_CATALOG_UNAVAILABLE: '当前没有可用的群目录，无法执行这次群发送。',
  TARGET_NOT_FOUND: '没有在当前群目录里找到这个群，无法执行这次群发送。',
  TARGET_AMBIGUOUS: '这个群名对应多个群，无法确定发送目标。',
  CONTEXT_FAILURE: '群消息上下文暂时无法读取，已取消这次群发送。',
  PLANNER_CHAT_REJECTED: '这个群发送请求没有生成有效的群消息，已取消。',
  PLANNER_INVALID: '这个群发送请求没有生成有效的群消息，已取消。',
  PLANNER_FAILURE: '群消息生成暂时失败，已取消这次群发送。',
  DUPLICATE_REPAIR_FAILED: '生成的群消息与近期消息重复，为避免重复刷屏已取消发送。',
  QUEUE_REJECTED: '这条消息暂时没能加入发送队列。',
} as const

const dispatchError = (outcome: keyof typeof TERMINAL_ERRORS): string => TERMINAL_ERRORS[outcome]

function fakePlanner(plan: OwnerChatGroupDispatchPlan): OwnerChatGroupDispatchPlannerLike {
  return { plan: async () => plan }
}

function failingPlanner(): OwnerChatGroupDispatchPlannerLike {
  return {
    plan: async () => {
      throw new Error('planner infrastructure down')
    },
  }
}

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
  })), dispatchError('PLANNER_INVALID'))
  assert.equal(mismatchCalls.count, 1)
  assert.equal(mismatchChat.calls, 0)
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
    assert.equal(await handler.handle(request({ observedGroups: [A] })), dispatchError('PLANNER_INVALID'))
    assert.equal(queue.size, 0)
    assert.equal(normal.calls, 0)
  }
}

async function testDuplicateNamesAndMultipleGroups(): Promise<void> {
  const duplicate = { ...B, displayName: A.displayName }
  const normal = chat()
  const calls = { count: 0 }
  const queue = new ProactiveGroupQueue()
  const handler = new OwnerChatHandler(normal, '椰椰', { planner: planner(dispatch(), calls), queue })
  assert.equal(await handler.handle(request({ observedGroups: [A, duplicate] })),
    dispatchError('TARGET_AMBIGUOUS'))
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
  assert.equal(await chatHandler.handle(request({ observedGroups: [A] })), dispatchError('PLANNER_CHAT_REJECTED'))
  assert.equal(chatCalls.count, 1)
  assert.equal(fallback.calls, 0)
}

async function testExplicitOperationAdmissionRules(): Promise<void> {
  assert.equal(isExplicitOwnerChatGroupOperation('去【爱蜗窝】接一下当前话题'), true)
  assert.equal(isExplicitOwnerChatGroupOperation('去【爱蜗窝】活跃下气氛'), true)
  assert.equal(isExplicitOwnerChatGroupOperation('发到【爱蜗窝】：大家晚上好'), true)
  assert.equal(isExplicitOwnerChatGroupOperation('发送到【爱蜗窝】'), true)
  assert.equal(isExplicitOwnerChatGroupOperation('发给【爱蜗窝】'), true)
  assert.equal(isExplicitOwnerChatGroupOperation('椰椰去「摸鱼群」聊两句'), true)
  assert.equal(isExplicitOwnerChatGroupOperation('帮我写一句适合发到【爱蜗窝】的话'), false)
  assert.equal(isExplicitOwnerChatGroupOperation('评价一下【爱蜗窝】'), false)
  assert.equal(isExplicitOwnerChatGroupOperation('你觉得我该不该去【爱蜗窝】发消息'), false)
  assert.equal(isExplicitOwnerChatGroupOperation('介绍一下【爱蜗窝】'), false)
  assert.equal(isExplicitOwnerChatGroupOperation('把【会议纪要】发给大家'), false)
  assert.equal(isExplicitOwnerChatGroupOperation('我昨天去了【爱蜗窝】看看'), false)
  // Catalog-based admission also rejects consultation phrasing.
  assert.equal(isOwnerChatGroupDispatchCandidate('你觉得我该不该去摸鱼群发消息', [A]), false)
}

async function testExplicitOperationIsTerminalDispatch(): Promise<void> {
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const normal = chat()
  const calls = { count: 0 }
  const queue = new ProactiveGroupQueue()
  const handler = new OwnerChatHandler(normal, '椰椰', {
    planner: planner(dispatch(), calls), queue,
    diagnose: (event, fields) => events.push({ event, fields }),
  })
  const ack = await handler.handle(request({ text: '去【摸鱼群】接一下当前话题', observedGroups: [A] }))
  assert.equal(ack, '已加入「摸鱼群」发送队列，但暂未确认最终发送结果。')
  assert.equal(queue.size, 1)
  assert.equal(normal.calls, 0)
  assert.equal(calls.count, 1)
  const decision = events.find(({ event }) => event === 'OWNER_CHAT_GROUP_DISPATCH_DECISION')
  assert.equal(decision?.fields.admission, 'EXPLICIT_TERMINAL')
  assert.equal(decision?.fields.outcome, 'DELIVERY_STATUS_UNKNOWN')

  assert.match(await handler.handle(request({ text: '去【摸鱼群】活跃下气氛', observedGroups: [A] })),
    /已加入「摸鱼群」发送队列，但暂未确认最终发送结果。/u)
  assert.equal(normal.calls, 0)

  // The identical explicit request re-enters the handler independently and
  // must still be terminal dispatch: never ordinary chat.
  const repeat = await handler.handle(request({ text: '去【摸鱼群】接一下当前话题', observedGroups: [A] }))
  assert.equal(repeat, '已加入「摸鱼群」发送队列，但暂未确认最终发送结果。')
  assert.equal(normal.calls, 0)
  const outcomes = events.filter(({ event }) => event === 'OWNER_CHAT_GROUP_DISPATCH_DECISION')
  assert.equal(outcomes.length, 3)
  assert.equal(outcomes.every(({ fields }) => fields.admission === 'EXPLICIT_TERMINAL'), true)
  assert.equal(outcomes.every(({ fields }) => fields.outcome === 'DELIVERY_STATUS_UNKNOWN'), true)
}

async function testTerminalPlannerFailuresNeverFallBack(): Promise<void> {
  const chatNormal = chat()
  const chatHandler = new OwnerChatHandler(chatNormal, '椰椰', {
    planner: new OwnerChatGroupDispatchPlanner(async () => 'ACTION=CHAT\nTARGET_TOKEN=\nMESSAGE='),
    queue: new ProactiveGroupQueue(),
  })
  assert.equal(await chatHandler.handle(request({
    text: '去【摸鱼群】接一下当前话题', observedGroups: [A],
  })), dispatchError('PLANNER_CHAT_REJECTED'))
  assert.equal(chatNormal.calls, 0)

  const throwNormal = chat()
  const throwHandler = new OwnerChatHandler(throwNormal, '椰椰', {
    planner: failingPlanner(),
    queue: new ProactiveGroupQueue(),
  })
  assert.equal(await throwHandler.handle(request({
    text: '去【摸鱼群】接一下当前话题', observedGroups: [A],
  })), dispatchError('PLANNER_FAILURE'))
  assert.equal(throwNormal.calls, 0)

  const invalidNormal = chat()
  const invalidHandler = new OwnerChatHandler(invalidNormal, '椰椰', {
    planner: new OwnerChatGroupDispatchPlanner(async () => '不如我们聊点别的吧'),
    queue: new ProactiveGroupQueue(),
  })
  assert.equal(await invalidHandler.handle(request({
    text: '去【摸鱼群】接一下当前话题', observedGroups: [A],
  })), dispatchError('PLANNER_INVALID'))
  assert.equal(invalidNormal.calls, 0)

  const duplicateNormal = chat()
  const duplicateHandler = new OwnerChatHandler(duplicateNormal, '椰椰', {
    planner: fakePlanner({
      result: 'FAIL',
      decision: { action: 'CHAT', targetToken: null, message: null },
      failureReason: 'DUPLICATE_RECENT_ASSISTANT',
    }),
    queue: new ProactiveGroupQueue(),
  })
  assert.equal(await duplicateHandler.handle(request({
    text: '去【摸鱼群】接一下当前话题', observedGroups: [A],
  })), dispatchError('DUPLICATE_REPAIR_FAILED'))
  assert.equal(duplicateNormal.calls, 0)
}

async function testTerminalTargetResolutionNeverFallsBack(): Promise<void> {
  const catalogNormal = chat()
  let plannerCalls = 0
  const catalogHandler = new OwnerChatHandler(catalogNormal, '椰椰', {
    planner: new OwnerChatGroupDispatchPlanner(async () => {
      plannerCalls += 1
      return dispatch()
    }),
    queue: new ProactiveGroupQueue(),
  })
  assert.equal(await catalogHandler.handle(request({
    text: '去【爱蜗窝】接一下当前话题', observedGroups: undefined,
  })), dispatchError('TARGET_CATALOG_UNAVAILABLE'))
  assert.equal(await catalogHandler.handle(request({
    text: '去【爱蜗窝】接一下当前话题', observedGroups: [],
  })), dispatchError('TARGET_CATALOG_UNAVAILABLE'))
  assert.equal(plannerCalls, 0)
  assert.equal(catalogNormal.calls, 0)

  const unknownNormal = chat()
  const unknownHandler = new OwnerChatHandler(unknownNormal, '椰椰', {
    planner: new OwnerChatGroupDispatchPlanner(async () => dispatch()),
    queue: new ProactiveGroupQueue(),
  })
  assert.equal(await unknownHandler.handle(request({
    text: '去【不存在的群】活跃一下气氛', observedGroups: [A],
  })), dispatchError('TARGET_NOT_FOUND'))
  assert.equal(unknownNormal.calls, 0)

  const ambiguousNormal = chat()
  const ambiguousHandler = new OwnerChatHandler(ambiguousNormal, '椰椰', {
    planner: new OwnerChatGroupDispatchPlanner(async () => dispatch()),
    queue: new ProactiveGroupQueue(),
  })
  const duplicateName = { ...B, displayName: A.displayName }
  assert.equal(await ambiguousHandler.handle(request({
    text: '去【摸鱼群】活跃一下气氛', observedGroups: [A, duplicateName],
  })), dispatchError('TARGET_AMBIGUOUS'))
  assert.equal(ambiguousNormal.calls, 0)

  const contextNormal = chat()
  const contextHandler = new OwnerChatHandler(contextNormal, '椰椰', {
    planner: new OwnerChatGroupDispatchPlanner(async () => dispatch()),
    queue: new ProactiveGroupQueue(),
    getTargetGroupParticipationContext: () => {
      throw new Error('context store down')
    },
  })
  assert.equal(await contextHandler.handle(request({
    text: '去【摸鱼群】活跃一下气氛', observedGroups: [A],
  })), dispatchError('CONTEXT_FAILURE'))
  assert.equal(contextNormal.calls, 0)
}

async function testTerminalQueueFailureNeverFallsBack(): Promise<void> {
  const full = new ProactiveGroupQueue({ maxEntries: 1 })
  full.enqueue({ conversationType: 'GROUP', conversationId: 'existing', text: 'existing', intent: OWNER_COMMANDED_DISPATCH })
  const normal = chat()
  const handler = new OwnerChatHandler(normal, '椰椰', {
    planner: new OwnerChatGroupDispatchPlanner(async () => dispatch()),
    queue: full,
  })
  assert.equal(await handler.handle(request({
    text: '去【摸鱼群】活跃一下气氛', observedGroups: [A],
  })), dispatchError('QUEUE_REJECTED'))
  assert.equal(normal.calls, 0)
  assert.equal(full.size, 1)
}

async function testGroupMentionsWithoutOperationStayChat(): Promise<void> {
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const normal = chat()
  let plannerCalls = 0
  const queue = new ProactiveGroupQueue()
  const handler = new OwnerChatHandler(normal, '椰椰', {
    planner: new OwnerChatGroupDispatchPlanner(async () => {
      plannerCalls += 1
      return dispatch()
    }),
    queue,
    diagnose: (event, fields) => events.push({ event, fields }),
  })
  for (const text of [
    '帮我写一句适合发到【摸鱼群】的话',
    '评价一下【摸鱼群】',
    '介绍一下【摸鱼群】',
    '你觉得我该不该去【摸鱼群】发消息',
  ]) {
    assert.equal(await handler.handle(request({ text, observedGroups: [A] })), '普通聊天回复', text)
  }
  assert.equal(normal.calls, 4)
  assert.equal(plannerCalls, 0)
  assert.equal(queue.size, 0)
  const outcomes = events.filter(({ event }) => event === 'OWNER_CHAT_GROUP_DISPATCH_DECISION')
  assert.equal(outcomes.length, 4)
  assert.equal(outcomes.every(({ fields }) => fields.admission === 'NOT_DISPATCH'), true)
  assert.equal(outcomes.every(({ fields }) => fields.outcome === 'NOT_RUN'), true)
}

async function testProductionUsesSameQueue(): Promise<void> {
  const queue = new ProactiveGroupQueue()
  const normal = chat()
  const planCalls = { count: 0 }
  const agent = new ProductionChatAgent(normal, {
    proactiveQueue: queue,
    ownerChatGroupDispatchPlanner: planner(dispatch(), planCalls),
  })
  const answer = agent.ownerChatHandler.handle(request({ observedGroups: [A] }))
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(planCalls.count, 1)
  assert.equal(normal.calls, 0)
  assert.equal(queue.size, 1)
  const command = agent.pollProactiveOutbound()
  assert.equal(command?.conversationId, SECRET)
  assert.equal(command?.outboundIntent, OWNER_COMMANDED_DISPATCH)
  assert.ok(command)
  assert.equal(agent.observeOutboundDelivery({ ...command, status: 'SENT', errorCode: '' }).accepted, true)
  assert.equal(await answer, '已发送到「摸鱼群」。')
  assert.equal(agent.pollProactiveOutbound(), null)
}

await testOldRequestAndStrictCatalog()
await testPrivacyAndDispatch()
await testCatalogIdentityNeverEntersProvider()
await testOrdinaryAndWritingStayChat()
await testExplicitSendToNamedGroupPhrases()
await testExplicitOperationAdmissionRules()
await testExplicitOperationIsTerminalDispatch()
await testTerminalPlannerFailuresNeverFallBack()
await testTerminalTargetResolutionNeverFallsBack()
await testTerminalQueueFailureNeverFallsBack()
await testGroupMentionsWithoutOperationStayChat()
await testSingleGroupRequiresOwnerTargetReference()
await testProtocolFailClosed()
await testDuplicateNamesAndMultipleGroups()
await testQueueFailureAndChatPlannerCosts()
await testProductionUsesSameQueue()
console.log('owner chat group dispatch tests passed')
