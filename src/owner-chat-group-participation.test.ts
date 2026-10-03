import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { GroupAmbientContext } from './group-ambient-context.js'
import type { AssistantMessageOrigin } from './assistant-message-origin.js'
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
  resolveExplicitOwnerChatGroupTarget,
  type OwnerChatGroupDispatchPlan,
} from './owner-chat-group-dispatch-planner.js'
import {
  getOwnerGroupParticipationContext,
  ownerGroupParticipationAmbientChars,
  OWNER_GROUP_PARTICIPATION_MAX_CHARS,
  OWNER_GROUP_PARTICIPATION_MAX_ENTRIES,
  OWNER_GROUP_PARTICIPATION_MAX_ASSISTANT_CHARS,
  OWNER_GROUP_PARTICIPATION_MAX_ASSISTANT_ENTRIES,
} from './owner-chat-group-participation-context.js'
import { observeGroupStyle } from './group-style.js'
import { ChatService } from './chat.js'
import { OWNER_COMMANDED_DISPATCH, ProactiveGroupQueue } from './proactive-group-queue.js'
import { ProductionChatAgent } from './production-agent-receiver.js'

const NOW = 1_800_000_000_000
const RAW_A = 'private-room-a@chatroom'
const RAW_B = 'private-room-b@chatroom'
const A: OwnerChatObservedGroup = {
  groupToken: 'A31F00000001', conversationId: RAW_A, displayName: '摸鱼群', lastSeenAt: NOW,
}
const B: OwnerChatObservedGroup = {
  groupToken: '82C400000002', conversationId: RAW_B, displayName: '项目群', lastSeenAt: NOW,
}

function request(text: string, observedGroups: OwnerChatObservedGroup[] = [A]): OwnerChatRequest {
  const parsed = parseOwnerChatEnvelope({
    kind: OWNER_CHAT_REQUEST_KIND,
    requestId: randomUUID(),
    conversationId: OWNER_CHAT_CONVERSATION_ID,
    timestamp: NOW,
    authority: {
      source: 'LOCAL_UI_OWNER_CONFIGURATION', requesterRole: 'OWNER', ownerConfigured: true,
      scope: 'OWNER_CHAT', ownerDisplayName: 'Owner', creatorDisplayName: 'Creator',
    },
    text,
    recentContext: [],
    observedGroups,
  })
  assert.equal('request' in parsed, true)
  if (!('request' in parsed)) throw new Error('test request did not parse')
  return parsed.request
}

class RecordingChat extends ChatService {
  public calls = 0
  public override async replyOwnerChat(..._args: Parameters<ChatService['replyOwnerChat']>): Promise<string> {
    this.calls += 1
    return '普通聊天回复'
  }
}

function ambient(): GroupAmbientContext {
  return new GroupAmbientContext({ sink: undefined, now: () => NOW, maxEntries: 30, maxChars: 4000 })
}

function append(
  store: GroupAmbientContext,
  group: OwnerChatObservedGroup,
  messageId: string,
  speakerId: string,
  speakerType: 'MEMBER' | 'ASSISTANT',
  text: string,
  publicDisplayName?: string,
  assistantOrigin?: AssistantMessageOrigin,
): void {
  store.append(group.conversationId, {
    messageId,
    speakerId,
    speakerType,
    text,
    timestamp: NOW - 100 + Number(messageId.replace(/\D/gu, '') || 0),
    ...(publicDisplayName === undefined ? {} : { publicDisplayName }),
    ...(speakerType === 'ASSISTANT' && assistantOrigin !== undefined ? { assistantOrigin } : {}),
  })
}

const dispatch = (token = A.groupToken, message = '火锅+1，夜宵局已经有画面了'): string =>
  `ACTION=DISPATCH_NOW\nTARGET_TOKEN=${token}\nMESSAGE=${message}`

function ownerHandler(
  store: GroupAmbientContext,
  completion: (system: string, user: string, phase?: string) => Promise<string>,
  options: {
    groups?: OwnerChatObservedGroup[]
    chat?: RecordingChat
    queue?: ProactiveGroupQueue
    events?: Array<{ event: string; fields: Record<string, unknown> }>
  } = {},
): { handler: OwnerChatHandler; chat: RecordingChat; queue: ProactiveGroupQueue } {
  const chat = options.chat ?? new RecordingChat('', '', '')
  const queue = options.queue ?? new ProactiveGroupQueue()
  const events = options.events
  const planner = new OwnerChatGroupDispatchPlanner(async (system, user, _deadline, _token, phase) =>
    completion(system, user, phase))
  const handler = new OwnerChatHandler(chat, '椰椰', {
    planner,
    queue,
    getTargetGroupParticipationContext: (conversationId, forbiddenConversationIds) =>
      getOwnerGroupParticipationContext(store, conversationId, forbiddenConversationIds),
    diagnose: (event, fields) => events?.push({ event, fields }),
  })
  return { handler, chat, queue }
}

async function testTargetContextInjectedBeforeProviderAndGroupIsolated(): Promise<void> {
  const store = ambient()
  append(store, A, 'a1', 'member-a1', 'MEMBER', '今晚吃啥', '甲')
  append(store, A, 'a2', 'member-a2', 'MEMBER', '火锅？', '乙')
  append(store, B, 'b1', 'member-b1', 'MEMBER', 'TOP_SECRET_GROUP_B_TEXT', '丙')
  const order: string[] = []
  let providerPrompt = ''
  let providerSystem = ''
  const chat = new RecordingChat('', '', '')
  const queue = new ProactiveGroupQueue()
  const handler = new OwnerChatHandler(chat, '椰椰', {
    planner: new OwnerChatGroupDispatchPlanner(async (system, user) => {
      order.push('provider')
      providerSystem = system
      providerPrompt = user
      return dispatch()
    }),
    queue,
    getTargetGroupParticipationContext: (conversationId, forbiddenConversationIds) => {
      order.push('context')
      assert.equal(conversationId, RAW_A)
      return getOwnerGroupParticipationContext(store, conversationId, forbiddenConversationIds)
    },
  })

  const result = await handler.handle(request('去「摸鱼群」活跃一下气氛', [A, B]))
  assert.match(result, /已加入/u)
  assert.deepEqual(order, ['context', 'provider'])
  assert.match(providerPrompt, /今晚吃啥/u)
  assert.match(providerPrompt, /火锅？/u)
  assert.doesNotMatch(providerPrompt, /TOP_SECRET_GROUP_B_TEXT/u)
  for (const forbidden of ['conversationId', 'requesterId', 'senderId', 'wxid', 'Signature', '@chatroom']) {
    assert.equal(`${providerSystem}\n${providerPrompt}`.includes(forbidden), false)
  }
  assert.doesNotMatch(providerPrompt, new RegExp(RAW_A.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'))
  assert.equal(queue.size, 1)
  assert.equal(queue.claimReady()?.conversationId, RAW_A)
}

async function testAssistantHistoryAndMemberOnlyStyle(): Promise<void> {
  const store = ambient()
  store.append(RAW_A, {
    messageId: 'assistant-origin-owner-dispatch',
    speakerId: 'ASSISTANT',
    speakerType: 'ASSISTANT',
    assistantOrigin: 'OWNER_COMMANDED_DISPATCH',
    text: 'owner-dispatched-history',
    timestamp: NOW,
  })
  append(store, A, 'm1', 'member-a1', 'MEMBER', '吃啥呀', '甲')
  append(store, A, 'm2', 'member-a2', 'MEMBER', '火锅', '乙')
  append(store, A, 'a1', 'ASSISTANT', 'ASSISTANT', '大家还在吗？😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀')
  const context = getOwnerGroupParticipationContext(store, RAW_A)
  const expectedStyle = observeGroupStyle({
    recentGroupContext: [],
    groupAmbientContext: store.entries(RAW_A).map((entry) => ({
      text: entry.text,
      speakerType: entry.speakerType,
      eventId: entry.messageId,
    })),
  })
  const prompts: string[] = []
  let plannerSystem = ''
  const { handler, queue } = ownerHandler(store, async (system, user) => {
    plannerSystem = system
    prompts.push(user)
    return dispatch(A.groupToken, '火锅+1')
  })

  assert.match(await handler.handle(request('去「摸鱼群」接一下现在的话题')), /已加入/u)
  assert.equal(context.contextMode, 'CONTEXTUAL')
  assert.equal(context.recentAmbient.at(-1)?.speakerType, 'ASSISTANT')
  assert.equal(context.recentAmbient.find((line) => line.text === 'owner-dispatched-history')?.assistantOrigin, 'OWNER_COMMANDED_DISPATCH')
  assert.equal(context.recentAmbient.filter((line) => line.speakerType === 'MEMBER').every((line) => line.assistantOrigin === undefined), true)
  assert.match(prompts[0] ?? '', /ASSISTANT/u)
  assert.match(prompts[0] ?? '', /"assistantOrigin":"OWNER_COMMANDED_DISPATCH"/u)
  assert.match(prompts[0] ?? '', /assistantOrigin is trusted Runtime provenance/u)
  assert.match(plannerSystem, /ASSISTANT_ORIGIN is stamped by Runtime only after a real SENT ACK/u)
  assert.match(prompts[0] ?? '', /大家还在吗/u)
  assert.match(prompts[0] ?? '', new RegExp(`SAMPLE_COUNT=${expectedStyle.sampleCount}`))
  assert.match(prompts[0] ?? '', new RegExp(`MESSAGE_LENGTH=${expectedStyle.messageLength}`))
  assert.match(prompts[0] ?? '', new RegExp(`EMOJI_DENSITY=${expectedStyle.emojiDensity}`))
  assert.equal(expectedStyle.sampleCount, 2)
  assert.equal(expectedStyle.messageLength, 'VERY_SHORT')
  assert.equal(expectedStyle.emojiDensity, 'NONE')
  assert.equal(queue.size, 1)
}

async function testBoundedContextAndPrivacyProjection(): Promise<void> {
  const store = ambient()
  const privateSender = 'raw-sender-identity-7654321'
  append(store, A, 'assistant-old', 'ASSISTANT', 'ASSISTANT', '椰椰刚刚已 SENT 的上一句话')
  for (let index = 0; index < 16; index += 1) {
    append(store, A, `m${index}`, index === 0 ? privateSender : `member-${index}`, 'MEMBER',
      index === 15
        ? `最近的话题 ${RAW_A} ${RAW_B} ${privateSender} requesterId=redacted wxid_abcdef Signature=private @chatroom`
        : `普通群消息${index}`)
  }
  const context = getOwnerGroupParticipationContext(store, RAW_A, [RAW_B])
  const payload = JSON.stringify(context)
  assert.ok(context.selectedCount <= OWNER_GROUP_PARTICIPATION_MAX_ENTRIES)
  assert.ok(context.recentAmbient.length <= OWNER_GROUP_PARTICIPATION_MAX_ENTRIES)
  assert.ok(context.recentAmbient.reduce((count, line) => count + line.speakerLabel.length + line.text.length + 2, 0)
    <= OWNER_GROUP_PARTICIPATION_MAX_CHARS)
  assert.equal(context.recentAmbient.some((line) => line.text.includes('最近的话题')), false)
  assert.equal(context.recentAmbient.some((line) => line.speakerType === 'ASSISTANT' && line.text.includes('已 SENT')), true)
  assert.equal(context.recentAmbient.some((line) => line.alias && line.speakerLabel.startsWith('AMBIENT_SPEAKER_')), true)
  for (const forbidden of [RAW_A, privateSender, 'requesterId', 'senderId', 'conversationId', 'wxid', 'Signature', '@chatroom']) {
    assert.equal(payload.includes(forbidden), false, `safe context exposed ${forbidden}`)
  }
  assert.equal(payload.includes('messageId'), false)
  assert.equal(payload.includes('speakerId'), false)
}

async function testFinalProjectionEnforcesEntryBoundForMixedSpeakers(): Promise<void> {
  const oneAssistantStore = ambient()
  append(oneAssistantStore, A, 'assistant-one', 'ASSISTANT', 'ASSISTANT', '椰椰之前说过的话')
  for (let index = 0; index < 12; index += 1) {
    append(oneAssistantStore, A, `member-one-${index}`, `member-${index}`, 'MEMBER', `短话题${index}`, `成员${index}`)
  }
  const oneAssistant = getOwnerGroupParticipationContext(oneAssistantStore, RAW_A)
  assert.ok(oneAssistant.selectedCount <= OWNER_GROUP_PARTICIPATION_MAX_ENTRIES)
  assert.ok(oneAssistant.recentAmbient.length <= OWNER_GROUP_PARTICIPATION_MAX_ENTRIES)
  assert.ok(ownerGroupParticipationAmbientChars(oneAssistant) <= OWNER_GROUP_PARTICIPATION_MAX_CHARS)
  assert.equal(oneAssistant.recentAmbient.filter((line) => line.speakerType === 'ASSISTANT').length, 1)

  const fourAssistantStore = ambient()
  for (let index = 0; index < 4; index += 1) {
    append(fourAssistantStore, A, `assistant-four-${index}`, 'ASSISTANT', 'ASSISTANT', `椰椰历史${index}`)
  }
  for (let index = 0; index < 12; index += 1) {
    append(fourAssistantStore, A, `member-four-${index}`, `member-${index}`, 'MEMBER', `话题${index}`, `成员${index}`)
  }
  const fourAssistants = getOwnerGroupParticipationContext(fourAssistantStore, RAW_A)
  const assistantLines = fourAssistants.recentAmbient.filter((line) => line.speakerType === 'ASSISTANT')
  assert.ok(fourAssistants.selectedCount <= OWNER_GROUP_PARTICIPATION_MAX_ENTRIES)
  assert.ok(fourAssistants.recentAmbient.length <= OWNER_GROUP_PARTICIPATION_MAX_ENTRIES)
  assert.ok(ownerGroupParticipationAmbientChars(fourAssistants) <= OWNER_GROUP_PARTICIPATION_MAX_CHARS)
  assert.ok(assistantLines.length <= OWNER_GROUP_PARTICIPATION_MAX_ASSISTANT_ENTRIES)
  assert.ok(assistantLines.length > 0)
}

async function testLongAssistantHistoryCannotCrowdOutMemberTopic(): Promise<void> {
  const store = ambient()
  const assistantSource = new Set<string>()
  for (let index = 0; index < 4; index += 1) {
    const text = `${'历史'.repeat(240)}${index}`
    assistantSource.add(text)
    append(store, A, `assistant-long-${index}`, 'ASSISTANT', 'ASSISTANT', text)
  }
  for (let index = 0; index < 12; index += 1) {
    append(store, A, `member-topic-${index}`, `member-${index}`, 'MEMBER', `群里短话题${index}`, `成员${index}`)
  }

  const context = getOwnerGroupParticipationContext(store, RAW_A)
  const assistants = context.recentAmbient.filter((line) => line.speakerType === 'ASSISTANT')
  const members = context.recentAmbient.filter((line) => line.speakerType === 'MEMBER')
  const chars = ownerGroupParticipationAmbientChars(context)
  assert.ok(members.some((line) => line.text === '群里短话题11'))
  assert.ok(assistants.length > 0)
  assert.ok(assistants.length <= OWNER_GROUP_PARTICIPATION_MAX_ASSISTANT_ENTRIES)
  assert.ok(assistants.reduce((total, line) => total + line.speakerLabel.length + line.text.length + 2, 0)
    <= OWNER_GROUP_PARTICIPATION_MAX_ASSISTANT_CHARS)
  assert.ok(context.recentAmbient.length <= OWNER_GROUP_PARTICIPATION_MAX_ENTRIES)
  assert.ok(context.selectedCount <= OWNER_GROUP_PARTICIPATION_MAX_ENTRIES)
  assert.ok(chars <= OWNER_GROUP_PARTICIPATION_MAX_CHARS)
  assert.ok(assistantSource.has(assistants[0]!.text), 'assistant history must remain whole, not truncated')
  assert.ok(context.recentAmbient.findIndex((line) => line.speakerType === 'ASSISTANT')
    < context.recentAmbient.findIndex((line) => line.text === '群里短话题11'),
  'the final projection must restore source chronological order')
}

async function testPlannerSystemPromptNamesChatAndTopicContinuation(): Promise<void> {
  let systemPrompt = ''
  const planner = new OwnerChatGroupDispatchPlanner(async (system) => {
    systemPrompt = system
    return 'ACTION=CHAT\nTARGET_TOKEN=\nMESSAGE='
  })
  const catalog = [{ groupToken: A.groupToken, displayName: A.displayName }]
  await planner.plan('去「摸鱼群」聊两句', catalog)
  assert.match(systemPrompt, /聊两句/u)
  assert.match(systemPrompt, /接一下当前话题/u)
  assert.match(systemPrompt, /“帮我写一句\/一条”但没有要求发送，仍然选择 CHAT/u)
}

async function testContextFreeDispatchStillWorks(): Promise<void> {
  const store = ambient()
  let prompt = ''
  const { handler, queue } = ownerHandler(store, async (_system, user) => {
    prompt = user
    return dispatch()
  })
  assert.match(await handler.handle(request('去「摸鱼群」聊两句')), /已加入/u)
  assert.match(prompt, /CONTEXT_MODE=CONTEXT_FREE/u)
  assert.equal(queue.size, 1)
}

async function testOneBoundedDuplicateRepairAndFailClosed(): Promise<void> {
  const store = ambient()
  append(store, A, 'assistant1', 'ASSISTANT', 'ASSISTANT', '  大家　还在吗？  ')
  const phases: Array<string | undefined> = []
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const repaired = ownerHandler(store, async (_system, _user, phase) => {
    phases.push(phase)
    return phases.length === 1 ? dispatch(A.groupToken, '大家 还在吗？') : dispatch(A.groupToken, '火锅+1')
  }, { events })
  assert.match(await repaired.handler.handle(request('去「摸鱼群」活跃一下气氛')), /已加入/u)
  assert.deepEqual(phases, ['OWNER_CHAT_GROUP_DISPATCH_PLANNER', 'OWNER_CHAT_GROUP_DISPATCH_REPAIR'])
  assert.equal(repaired.queue.size, 1)
  assert.equal(repaired.chat.calls, 0)
  const contextEvent = events.find((event) => event.event === 'OWNER_CHAT_GROUP_CONTEXT')
  assert.equal(contextEvent?.fields.assistantRecentCount, 1)
  const decisionEvent = events.find((event) => event.event === 'OWNER_CHAT_GROUP_DISPATCH_DECISION')
  assert.equal(decisionEvent?.fields.plannerInvoked, true)
  assert.equal(decisionEvent?.fields.targetRecheck, 'PASS')
  assert.equal(decisionEvent?.fields.enqueueResult, 'ACCEPTED')

  const duplicatePhases: Array<string | undefined> = []
  const rejected = ownerHandler(store, async (_system, _user, phase) => {
    duplicatePhases.push(phase)
    return dispatch(A.groupToken, '大家 还在吗？')
  })
  assert.equal(await rejected.handler.handle(request('去「摸鱼群」活跃一下气氛')),
    '生成的群消息与近期消息重复，为避免重复刷屏已取消发送。')
  assert.deepEqual(duplicatePhases, ['OWNER_CHAT_GROUP_DISPATCH_PLANNER', 'OWNER_CHAT_GROUP_DISPATCH_REPAIR'])
  assert.equal(rejected.queue.size, 0)
  assert.equal(rejected.chat.calls, 0)
}

async function testTargetIsAuthoritativelyRecheckedAndAliasesStayInternal(): Promise<void> {
  const store = ambient()
  const chat = new RecordingChat('', '', '')
  const queue = new ProactiveGroupQueue()
  const fakePlanner = {
    async plan(): Promise<OwnerChatGroupDispatchPlan> {
      return {
        result: 'PASS',
        decision: { action: 'DISPATCH_NOW', targetToken: B.groupToken, message: '不应发送' },
      }
    },
  }
  const mismatch = new OwnerChatHandler(chat, '椰椰', {
    planner: fakePlanner,
    queue,
    getTargetGroupParticipationContext: (conversationId, forbiddenConversationIds) =>
      getOwnerGroupParticipationContext(store, conversationId, forbiddenConversationIds),
  })
  assert.equal(await mismatch.handle(request('去「摸鱼群」活跃一下气氛', [A, B])),
    '这个群发送请求没有生成有效的群消息，已取消。')
  assert.equal(queue.size, 0)

  const aliasHandler = ownerHandler(store, async () => dispatch(A.groupToken, '联系 AMBIENT_SPEAKER_1'))
  assert.equal(await aliasHandler.handler.handle(request('去「摸鱼群」活跃一下气氛')),
    '这个群发送请求没有生成有效的群消息，已取消。')
  assert.equal(aliasHandler.queue.size, 0)
  assert.equal(aliasHandler.chat.calls, 0)
}

async function testOwnerDispatchDeliveryAckControlsAmbientCommit(): Promise<void> {
  const sentAmbient = ambient()
  const sentQueue = new ProactiveGroupQueue()
  const sentAgent = new ProductionChatAgent(new RecordingChat('', '', ''), {
    ambientContext: sentAmbient,
    proactiveQueue: sentQueue,
    ownerChatGroupDispatchPlanner: new OwnerChatGroupDispatchPlanner(async () => dispatch(A.groupToken, '火锅+1')),
  })
  const sentAnswer = sentAgent.ownerChatHandler.handle(request('去「摸鱼群」聊两句'))
  await new Promise<void>((resolve) => setImmediate(resolve))
  const sentCommand = sentAgent.pollProactiveOutbound()
  assert.ok(sentCommand)
  assert.equal(sentCommand.outboundIntent, OWNER_COMMANDED_DISPATCH)
  const sentAck = sentAgent.observeOutboundDelivery({
    outboundId: sentCommand.outboundId,
    requestMessageId: sentCommand.requestMessageId,
    status: 'SENT',
    contentSha256: sentCommand.contentSha256,
    errorCode: '',
  })
  assert.equal(sentAck.reason, 'SENT_COMMITTED')
  assert.equal(await sentAnswer, '已发送到「摸鱼群」。')
  assert.equal(sentAmbient.entries(RAW_A).at(-1)?.speakerType, 'ASSISTANT')
  assert.equal(sentAmbient.entries(RAW_A).at(-1)?.assistantOrigin, 'OWNER_COMMANDED_DISPATCH')
  assert.equal(sentAmbient.select(RAW_A, {}).lines.at(-1)?.replyTarget, 'NONE')
  assert.equal(sentAmbient.entries(RAW_A).at(-1)?.text, '火锅+1')

  const failedAmbient = ambient()
  const failedQueue = new ProactiveGroupQueue()
  const failedAgent = new ProductionChatAgent(new RecordingChat('', '', ''), {
    ambientContext: failedAmbient,
    proactiveQueue: failedQueue,
    ownerChatGroupDispatchPlanner: new OwnerChatGroupDispatchPlanner(async () => dispatch(A.groupToken, '不应留在 Ambient')),
  })
  const failedAnswer = failedAgent.ownerChatHandler.handle(request('去「摸鱼群」聊两句'))
  await new Promise<void>((resolve) => setImmediate(resolve))
  const failedCommand = failedAgent.pollProactiveOutbound()
  assert.ok(failedCommand)
  const failedAck = failedAgent.observeOutboundDelivery({
    outboundId: failedCommand.outboundId,
    requestMessageId: failedCommand.requestMessageId,
    status: 'FAILED',
    contentSha256: failedCommand.contentSha256,
    errorCode: 'SEND_FAILED',
  })
  assert.equal(failedAck.reason, 'FAILED_DISCARDED')
  assert.equal(await failedAnswer, '未发送到「摸鱼群」：发送失败。')
  assert.equal(failedAmbient.entries(RAW_A).some((entry) => entry.speakerType === 'ASSISTANT'), false)
}

async function testExplicitTargetResolutionNegativeCases(): Promise<void> {
  assert.equal(resolveExplicitOwnerChatGroupTarget('去「摸鱼群」活跃一下气氛', [A])?.groupToken, A.groupToken)
  assert.equal(resolveExplicitOwnerChatGroupTarget('帮我发一句今晚九点发布', [A]), null)
  assert.equal(resolveExplicitOwnerChatGroupTarget('去不存在的群活跃一下气氛', [A]), null)
  assert.equal(resolveExplicitOwnerChatGroupTarget('同时去摸鱼群和项目群各发一句', [A, B]), null)
  const duplicateName = { ...B, displayName: A.displayName }
  assert.equal(resolveExplicitOwnerChatGroupTarget('去摸鱼群活跃一下气氛', [A, duplicateName]), null)
  assert.equal(resolveExplicitOwnerChatGroupTarget(`去摸鱼群 ${A.groupToken} 活跃一下气氛`, [A, duplicateName])?.groupToken, A.groupToken)
  assert.equal(resolveExplicitOwnerChatGroupTarget(`去摸鱼群 ${A.groupToken} ${B.groupToken} 活跃一下气氛`, [A, B]), null)

  const store = ambient()
  const normal = new RecordingChat('', '', '')
  const queue = new ProactiveGroupQueue()
  let plannerCalls = 0
  const handler = new OwnerChatHandler(normal, '椰椰', {
    planner: new OwnerChatGroupDispatchPlanner(async () => { plannerCalls += 1; return dispatch() }),
    queue,
    getTargetGroupParticipationContext: (conversationId, forbiddenConversationIds) =>
      getOwnerGroupParticipationContext(store, conversationId, forbiddenConversationIds),
  })
  for (const text of [
    '你觉得摸鱼群怎么样',
    '帮我写一句在摸鱼群活跃气氛的话',
    '帮我发一句今晚九点发布',
    '去不存在的群活跃一下气氛',
    '同时去摸鱼群和项目群各发一句',
    '广播到所有群发一句',
  ]) {
    assert.equal(await handler.handle(request(text, [A, B])), '普通聊天回复', text)
  }
  assert.equal(plannerCalls, 0)
  assert.equal(queue.size, 0)
}

async function testDiagnosticsAreTokenAndEnumOnly(): Promise<void> {
  const store = ambient()
  append(store, A, 'm1', 'raw-sender-secret', 'MEMBER', '今晚吃啥')
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const { handler } = ownerHandler(store, async () => dispatch(A.groupToken, '火锅+1'), { events })
  await handler.handle(request('去「摸鱼群」接一下现在的话题'))
  const serialized = JSON.stringify(events)
  for (const forbidden of [RAW_A, RAW_B, 'raw-sender-secret', '今晚吃啥', 'conversationId', 'requesterId', 'senderId', 'wxid', 'Signature']) {
    assert.equal(serialized.includes(forbidden), false, `diagnostics exposed ${forbidden}`)
  }
  const context = events.find((event) => event.event === 'OWNER_CHAT_GROUP_CONTEXT')
  assert.equal(context?.fields.targetToken, A.groupToken)
  assert.equal(context?.fields.contextMode, 'CONTEXTUAL')
  const decision = events.find((event) => event.event === 'OWNER_CHAT_GROUP_DISPATCH_DECISION')
  assert.equal(typeof decision?.fields.requestToken, 'string')
  assert.equal(decision?.fields.targetToken, A.groupToken)
}

assert.equal(getOwnerGroupParticipationContext(ambient(), RAW_A).contextMode, 'CONTEXT_FREE')
await testTargetContextInjectedBeforeProviderAndGroupIsolated()
await testAssistantHistoryAndMemberOnlyStyle()
await testBoundedContextAndPrivacyProjection()
await testFinalProjectionEnforcesEntryBoundForMixedSpeakers()
await testLongAssistantHistoryCannotCrowdOutMemberTopic()
await testPlannerSystemPromptNamesChatAndTopicContinuation()
await testContextFreeDispatchStillWorks()
await testOneBoundedDuplicateRepairAndFailClosed()
await testTargetIsAuthoritativelyRecheckedAndAliasesStayInternal()
await testOwnerDispatchDeliveryAckControlsAmbientCommit()
await testExplicitTargetResolutionNegativeCases()
await testDiagnosticsAreTokenAndEnumOnly()
console.log('owner chat group participation tests passed')
