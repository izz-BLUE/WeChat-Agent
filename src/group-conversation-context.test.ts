import { strict as assert } from 'node:assert'
import {
  buildProviderControlRepairSystemPrompt,
  buildRewriteSystemPrompt,
  buildSystemPrompt,
  buildUserPrompt,
  type ChatRequestContext,
} from './chat.js'
import type { GroupMessage } from './context.js'
import { GroupAmbientContext } from './group-ambient-context.js'
import { GroupConversationContextAssembler, type GroupConversationContext } from './group-conversation-context.js'
import { buildWebSearchPlannerUserPrompt } from './web-search-planner.js'
import { createRuntimeTimeFacts } from './runtime-time.js'
import { runRawPassiveContextPipeline } from './agent-adapter.js'
import { ProductionChatAgent } from './production-agent-receiver.js'
import { RequesterLocalContext } from './requester-local-context.js'
import { createTrustedAssistantRuntimeFacts } from './assistant-identity.js'
import type { ChatService } from './chat.js'
import type { RawHookMessage } from './message-contract.js'

const GROUP_A = 'mixed-a@chatroom'
const GROUP_B = 'mixed-b@chatroom'
const REQUESTER_A = 'requester-a'
const REQUESTER_B = 'requester-b'
const NOW = 1_000

let cases = 0
let failures = 0

function check(name: string, body: () => void | Promise<void>): Promise<void> {
  cases += 1
  return Promise.resolve().then(body).then(
    () => console.log(`[MIXED_GROUP_CONTEXT_CASE] name=${name} result=PASS`),
    (error) => {
      failures += 1
      console.log(`[MIXED_GROUP_CONTEXT_CASE] name=${name} result=FAIL detail=${error instanceof Error ? error.message : String(error)}`)
    },
  )
}

function message(
  messageId: string,
  senderId: string,
  text: string,
  timestamp = NOW,
  senderName = senderId,
  publicDisplayName: string | null = null,
): GroupMessage {
  return { messageId, senderId, senderName, publicDisplayName, text, timestamp }
}

function baseRequest(overrides: Partial<ChatRequestContext> = {}): ChatRequestContext {
  return {
    botDisplayName: '椰椰',
    mention: 'MENTIONED',
    requesterRole: 'MEMBER',
    ownerConfigured: false,
    conversationType: 'GROUP',
    currentSpeakerLabel: 'MEMBER_1',
    ...overrides,
  }
}

function stores(options: { localMaxChars?: number; ambientMaxChars?: number } = {}) {
  const local = new RequesterLocalContext({
    now: () => NOW,
    maxEntries: 20,
    maxChars: options.localMaxChars ?? 2_000,
  })
  const ambient = new GroupAmbientContext({
    now: () => NOW,
    maxEntries: 20,
    maxChars: options.ambientMaxChars ?? 2_000,
  })
  return { local, ambient, assembler: new GroupConversationContextAssembler(local, ambient, {
    requesterLocalMaxChars: options.localMaxChars,
    groupAmbientMaxChars: options.ambientMaxChars,
  }) }
}

function appendBoth(
  storesValue: ReturnType<typeof stores>,
  group: string,
  requester: string,
  item: GroupMessage,
): void {
  storesValue.local.append(group, requester, item)
  storesValue.ambient.append(group, {
    messageId: item.messageId!,
    speakerId: item.senderId,
    speakerType: 'MEMBER',
    text: item.text,
    timestamp: item.timestamp,
  })
}

function assemble(
  storesValue: ReturnType<typeof stores>,
  group: string,
  requester: string,
  current: GroupMessage,
  currentSpeakerLabel = 'MEMBER_1',
) {
  return storesValue.assembler.assemble({
    groupConversationId: group,
    requesterIdentity: requester,
    currentEventId: current.messageId!,
    currentTurn: current,
    currentSpeakerLabel,
  })
}

async function main(): Promise<void> {
  const current = message('current', REQUESTER_A, '结合刚才条件安排一下', NOW, 'MEMBER_1')
  const renderers = {
    Chat: (mixed: GroupConversationContext) => buildUserPrompt([], current, baseRequest({ groupConversationContext: mixed })),
    Planner: (mixed: GroupConversationContext) => buildWebSearchPlannerUserPrompt({
      question: current.text,
      recentContext: [],
      ambient: mixed.recentGroupAmbient,
      authorizedMemory: [],
      runtimeTime: createRuntimeTimeFacts({ now: () => new Date(NOW) }, 'UTC'),
      groupConversationContext: mixed,
    }),
  }
  for (const [provider, render] of Object.entries(renderers)) {
    await check(`${provider} renders a passive local/ambient event once without changing either view`, () => {
      const s = stores()
      appendBoth(s, GROUP_A, REQUESTER_A, message('M1', REQUESTER_A, '周六自驾杭州，三人，预算两千。'))
      appendBoth(s, GROUP_A, REQUESTER_B, message('M2', REQUESTER_B, '建议早点出发。'))
      appendBoth(s, GROUP_A, 'requester-c', message('M3', 'requester-c', '记得提前订房。'))
      const mixed = assemble(s, GROUP_A, REQUESTER_A, current)
      const before = JSON.stringify(mixed)
      const prompt = render(mixed)
      const occurrences = prompt.split('周六自驾杭州，三人，预算两千。').length - 1
      console.log(`[TOP2_PROMPT] provider=${provider} eventOccurrences=${occurrences} chars=${prompt.length}`)
      assert.equal(JSON.stringify(mixed), before)
      assert(s.local.entries(GROUP_A, REQUESTER_A).some((item) => item.messageId === 'M1'))
      assert(s.ambient.select(GROUP_A, {}).lines.some((item) => item.messageId === 'M1'))
      assert(mixed.requesterLocalContext.some((item) => item.messageId === 'M1'))
      assert(mixed.recentGroupAmbient.some((item) => item.messageId === 'M1'))
      assert.equal(prompt.split('建议早点出发。').length - 1, 1)
      assert.equal(prompt.split('记得提前订房。').length - 1, 1)
      assert.equal(occurrences, 1)
    })

    await check(`${provider} keeps identical text with different event IDs`, () => {
      const s = stores()
      s.local.append(GROUP_A, REQUESTER_A, message('M1', REQUESTER_A, '可以'))
      appendBoth(s, GROUP_A, REQUESTER_B, message('M2', REQUESTER_B, '可以'))
      const mixed = assemble(s, GROUP_A, REQUESTER_A, current)
      assert.equal(render(mixed).split('可以').length - 1, 2)
    })

    await check(`${provider} keeps events with missing or blank IDs without guessing`, () => {
      const empty = assemble(stores(), GROUP_A, REQUESTER_A, current)
      for (const senderName of ['MEMBER_1', 'ASSISTANT']) {
        for (const messageId of [undefined, '', '   ']) {
          const mixed: GroupConversationContext = {
            ...empty,
            requesterLocalContext: [{ senderName, text: '无有效ID的原文', timestamp: NOW, messageId }],
            recentGroupAmbient: [{ label: senderName, text: '无有效ID的原文', messageId }],
          }
          assert.equal(render(mixed).split('无有效ID的原文').length - 1, 2, `${senderName} id=${JSON.stringify(messageId)}`)
        }
      }
    })

    await check(`${provider} preserves assistant overlap exclusion and unrelated assistant events`, () => {
      const empty = assemble(stores(), GROUP_A, REQUESTER_A, current)
      const mixed: GroupConversationContext = {
        ...empty,
        requesterLocalContext: [{ senderName: 'ASSISTANT', text: '本地助手回复', timestamp: NOW, messageId: 'assistant-1' }],
        recentGroupAmbient: [
          { label: 'ASSISTANT', text: '本地助手回复', messageId: 'assistant-1', replyTarget: 'CURRENT_REQUESTER' },
          { label: 'ASSISTANT', text: '其他成员助手回复', messageId: 'assistant-2', replyTarget: 'OTHER_MEMBER' },
        ],
      }
      const prompt = render(mixed)
      assert.equal(prompt.split('本地助手回复').length - 1, 1)
      assert.equal(prompt.split('其他成员助手回复').length - 1, 1)
      assert(prompt.includes('ASSISTANT_REPLY_TARGET=OTHER_MEMBER'))
    })

    await check(`${provider} leaves nonoverlapping prompt content unchanged`, () => {
      const s = stores()
      s.local.append(GROUP_A, REQUESTER_A, message('M1', REQUESTER_A, '请求者独有条件'))
      appendBoth(s, GROUP_A, REQUESTER_B, message('M2', REQUESTER_B, '其他成员独有建议'))
      const mixed = assemble(s, GROUP_A, REQUESTER_A, current)
      const prompt = render(mixed)
      // Event IDs are correlation metadata only; distinct IDs must not affect rendering.
      assert.equal(prompt, render({
        ...mixed,
        requesterLocalContext: mixed.requesterLocalContext.map((item) => ({ ...item, messageId: undefined })),
        recentGroupAmbient: mixed.recentGroupAmbient.map((item) => ({ ...item, messageId: undefined })),
      }))
      assert.equal(prompt.split('请求者独有条件').length - 1, 1)
      assert.equal(prompt.split('其他成员独有建议').length - 1, 1)
    })
  }

  await check('same requester local and public ambient are both assembled', () => {
    const s = stores()
    appendBoth(s, GROUP_A, REQUESTER_A, message('a1', REQUESTER_A, 'A1'))
    appendBoth(s, GROUP_A, REQUESTER_A, message('a2', REQUESTER_A, 'A2'))
    appendBoth(s, GROUP_A, REQUESTER_B, message('b1', REQUESTER_B, 'B1'))
    const current = message('a3', REQUESTER_A, 'A3')
    appendBoth(s, GROUP_A, REQUESTER_A, current)
    const result = assemble(s, GROUP_A, REQUESTER_A, current)
    assert.deepEqual(result.requesterLocalContext.map((item) => item.text), ['A1', 'A2'])
    assert.deepEqual(result.recentGroupAmbient.map((item) => item.text), ['A1', 'A2', 'B1'])
    assert.equal(result.currentTurn.text, 'A3')
  })

  await check('other member is ambient only for current requester', () => {
    const s = stores()
    appendBoth(s, GROUP_A, REQUESTER_A, message('a1', REQUESTER_A, 'A1'))
    appendBoth(s, GROUP_A, REQUESTER_B, message('b1', REQUESTER_B, 'B1'))
    const result = assemble(s, GROUP_A, REQUESTER_A, message('a2', REQUESTER_A, 'A2'))
    assert.deepEqual(result.requesterLocalContext.map((item) => item.text), ['A1'])
    assert(result.recentGroupAmbient.some((item) => item.text === 'B1'))
    assert(!result.requesterLocalContext.some((item) => item.text === 'B1'))
  })

  await check('requester B never reads requester A local context', () => {
    const s = stores()
    appendBoth(s, GROUP_A, REQUESTER_A, message('a1', REQUESTER_A, 'A private continuation'))
    appendBoth(s, GROUP_A, REQUESTER_B, message('b1', REQUESTER_B, 'B continuation'))
    const result = assemble(s, GROUP_A, REQUESTER_B, message('b2', REQUESTER_B, 'B current'))
    assert.deepEqual(result.requesterLocalContext.map((item) => item.text), ['B continuation'])
    assert(!JSON.stringify(result.requesterLocalContext).includes('A private continuation'))
  })

  await check('same requester is isolated across groups', () => {
    const s = stores()
    appendBoth(s, GROUP_A, REQUESTER_A, message('a1', REQUESTER_A, 'group A local'))
    appendBoth(s, GROUP_B, REQUESTER_A, message('b1', REQUESTER_A, 'group B local'))
    const result = assemble(s, GROUP_B, REQUESTER_A, message('b2', REQUESTER_A, 'B current'))
    assert.deepEqual(result.requesterLocalContext.map((item) => item.text), ['group B local'])
    assert(!result.requesterLocalContext.some((item) => item.text === 'group A local'))
  })

  await check('current event is deduplicated from ambient and local', () => {
    const s = stores()
    const current = message('current', REQUESTER_A, 'only once')
    appendBoth(s, GROUP_A, REQUESTER_A, current)
    const result = assemble(s, GROUP_A, REQUESTER_A, current)
    assert.equal(result.requesterLocalContext.length, 0)
    assert.equal(result.recentGroupAmbient.length, 0)
    assert.equal(result.diagnostics.currentEventDroppedFromAmbient, true)
    assert.equal(result.currentTurn.text, 'only once')
  })

  await check('default local continuity survives 32 minutes with bounded isolated history', () => {
    let now = NOW
    const local = new RequesterLocalContext({ now: () => now })
    const ambient = new GroupAmbientContext({ now: () => now })
    const assembler = new GroupConversationContextAssembler(local, ambient)
    local.append(GROUP_A, REQUESTER_A, message('prior', REQUESTER_A, '合成场景：正在准备换工作'))
    local.append(GROUP_A, REQUESTER_B, message('other-user', REQUESTER_B, '其他人的经历'))
    local.append(GROUP_B, REQUESTER_A, message('other-group', REQUESTER_A, '另一个群的话题'))
    now += 32 * 60_000
    const input = { groupConversationId: GROUP_A, requesterIdentity: REQUESTER_A,
      currentEventId: 'follow-up', currentSpeakerLabel: 'MEMBER_1',
      currentTurn: message('follow-up', REQUESTER_A, '接着聊刚才的事', now) }
    assert.deepEqual(assembler.assemble(input).requesterLocalContext.map((item) => item.messageId), ['prior'])
    for (let index = 0; index < 60; index += 1) {
      local.append(GROUP_A, REQUESTER_A, message(`bounded-${index}`, REQUESTER_A, '合成预算内容'.repeat(20), now))
    }
    assert.equal(local.count(GROUP_A, REQUESTER_A), 50)
    const bounded = assembler.assemble(input)
    assert(bounded.requesterLocalContext.length <= 50)
    assert(bounded.requesterLocalContext.reduce((sum, item) => sum + item.senderName.length + item.text.length + 3, 0) <= 8000)
    assert.equal(bounded.requesterLocalContext.at(-1)?.messageId, 'bounded-59')
    assert(bounded.requesterLocalContext.every((item) => item.messageId?.startsWith('bounded-')))
    now += 120 * 60_000 + 1
    assert.equal(assembler.assemble(input).requesterLocalContext.length, 0)
  })

  await check('explicit 30 minute TTL remains supported', () => {
    let now = NOW
    const local = new RequesterLocalContext({ now: () => now, ttlMs: 30 * 60_000 })
    local.append(GROUP_A, REQUESTER_A, message('prior', REQUESTER_A, '合成内容'))
    now += 32 * 60_000
    assert.equal(local.select(GROUP_A, REQUESTER_A).selectedCount, 0)
  })

  await check('local budget keeps newest events and restores chronological order', () => {
    const s = stores({ localMaxChars: 10 })
    appendBoth(s, GROUP_A, REQUESTER_A, message('a1', REQUESTER_A, 'one', 1_001))
    appendBoth(s, GROUP_A, REQUESTER_A, message('a2', REQUESTER_A, 'two', 1_002))
    appendBoth(s, GROUP_A, REQUESTER_A, message('a3', REQUESTER_A, 'three', 1_003))
    const result = assemble(s, GROUP_A, REQUESTER_A, message('a4', REQUESTER_A, 'four', 1_004))
    assert.deepEqual(result.requesterLocalContext.map((item) => item.text), ['three'])
    assert.equal(result.diagnostics.budgetTruncated, true)
  })

  await check('ambient budget is independent from requester local budget', () => {
    const s = stores({ localMaxChars: 100, ambientMaxChars: 10 })
    appendBoth(s, GROUP_A, REQUESTER_A, message('a1', REQUESTER_A, 'A long line', 1_001))
    appendBoth(s, GROUP_A, REQUESTER_A, message('a2', REQUESTER_A, 'A2', 1_002))
    appendBoth(s, GROUP_A, REQUESTER_B, message('b1', REQUESTER_B, 'B1', 1_003))
    appendBoth(s, GROUP_A, REQUESTER_B, message('b2', REQUESTER_B, 'B2', 1_004))
    const result = assemble(s, GROUP_A, REQUESTER_A, message('a3', REQUESTER_A, 'A3', 1_003))
    assert.deepEqual(result.requesterLocalContext.map((item) => item.text), ['A long line', 'A2'])
    assert(result.recentGroupAmbient.length < 2)
    assert.equal(result.diagnostics.budgetTruncated, true)
  })

  await check('cross requester and cross group drops are diagnostic-only', () => {
    const s = stores()
    appendBoth(s, GROUP_A, REQUESTER_A, message('a1', REQUESTER_A, 'A'))
    appendBoth(s, GROUP_A, REQUESTER_B, message('b1', REQUESTER_B, 'B'))
    appendBoth(s, GROUP_B, REQUESTER_A, message('a2', REQUESTER_A, 'other group'))
    const result = assemble(s, GROUP_A, REQUESTER_A, message('a3', REQUESTER_A, 'current'))
    assert.equal(result.diagnostics.crossRequesterLocalDropped, 1)
    assert.equal(result.diagnostics.crossGroupDropped, 1)
    assert(!result.requesterLocalContext.some((item) => item.text !== 'A'))
  })

  await check('topic context is reserved but always empty', () => {
    const s = stores()
    const result = assemble(s, GROUP_A, REQUESTER_A, message('current', REQUESTER_A, 'question'))
    assert.deepEqual(result.topicContext, [])
    assert.equal(result.diagnostics.topicCapsuleSelected, 0)
  })

  await check('mixed prompt has explicit boundaries and current appears once', () => {
    const s = stores()
    const current = message('current', REQUESTER_A, '当前问题')
    appendBoth(s, GROUP_A, REQUESTER_A, message('a1', REQUESTER_A, '请求者前文'))
    appendBoth(s, GROUP_A, REQUESTER_B, message('b1', REQUESTER_B, '其他成员公开话'))
    const mixed = assemble(s, GROUP_A, REQUESTER_A, current)
    const prompt = buildUserPrompt([], current, baseRequest({
      groupConversationContext: mixed,
      ambient: mixed.recentGroupAmbient,
    }))
    assert(prompt.includes('[CURRENT_REQUEST]'))
    assert(prompt.includes('[REQUESTER_LOCAL_CONTEXT]'))
    assert(prompt.includes('[GROUP_RECENT_CONTEXT]'))
    assert(prompt.includes('[GROUP_TOPIC_CONTEXT]'))
    assert(prompt.includes('[Current Requester]'))
    assert(prompt.includes('[Current Requester Recent Context]'))
    assert(prompt.includes('speakerToken=MEMBER_1 isCurrentRequester=true'))
    assert.equal(prompt.split('当前问题').length - 1, 1)
    assert(prompt.includes('请求者前文'))
    assert(prompt.includes('其他成员公开话'))
  })

  await check('speaker tokens keep first person facts with their requester while shared ambient remains visible', () => {
    const s = stores()
    appendBoth(s, GROUP_A, REQUESTER_A, message('a-london', REQUESTER_A, '我在伦敦', NOW, 'MEMBER_1', '小耳朵'))
    appendBoth(s, GROUP_A, REQUESTER_B, message('b-mars', REQUESTER_B, '我在火星', NOW + 1, 'MEMBER_2', '梨子'))
    appendBoth(s, GROUP_A, REQUESTER_A, message('a-time', REQUESTER_A, '伦敦现在七点', NOW + 2, 'MEMBER_1', '小耳朵'))
    const current = message('b-current', REQUESTER_B, '我在哪', NOW + 3, 'MEMBER_2', '梨子')
    const mixed = assemble(s, GROUP_A, REQUESTER_B, current, 'MEMBER_2')
    const prompt = buildUserPrompt([], current, baseRequest({
      currentSpeakerLabel: 'MEMBER_2',
      groupConversationContext: mixed,
      ambient: mixed.recentGroupAmbient,
    }))

    assert(prompt.includes('speakerToken=AMBIENT_SPEAKER_1 isCurrentRequester=false'))
    assert(prompt.includes('speakerToken=MEMBER_2 isCurrentRequester=true'))
    assert(prompt.includes('text="我在伦敦"'))
    assert(prompt.includes('text="我在火星"'))
    assert(prompt.includes('text="伦敦现在七点"'))
    assert(prompt.includes('speakerToken=MEMBER_2 isCurrentRequester=true text="我在哪"'))

    const rewriteRules = buildRewriteSystemPrompt(createTrustedAssistantRuntimeFacts('椰椰'))
    const providerRepairRules = buildProviderControlRepairSystemPrompt()
    assert(rewriteRules.includes('[Group Context Speaker Attribution]'))
    assert(providerRepairRules.includes('[Group Context Speaker Attribution]'))
    assert(buildSystemPrompt('椰椰').includes('[Group Context Speaker Attribution]'))
  })

  await check('same public display names do not merge distinct requester tokens', () => {
    const s = stores()
    appendBoth(s, GROUP_A, REQUESTER_A, message('same-a', REQUESTER_A, '我不吃香菜', NOW, 'MEMBER_1', '小耳朵'))
    appendBoth(s, GROUP_A, REQUESTER_B, message('same-b', REQUESTER_B, '我今天上班', NOW + 1, 'MEMBER_2', '小耳朵'))
    const current = message('same-current', REQUESTER_B, '推荐我吃什么', NOW + 2, 'MEMBER_2', '小耳朵')
    const mixed = assemble(s, GROUP_A, REQUESTER_B, current, 'MEMBER_2')
    const prompt = buildUserPrompt([], current, baseRequest({
      currentSpeakerLabel: 'MEMBER_2',
      groupConversationContext: mixed,
      ambient: mixed.recentGroupAmbient,
    }))
    assert(prompt.includes('speakerToken=AMBIENT_SPEAKER_1 isCurrentRequester=false'))
    assert(prompt.includes('speakerToken=MEMBER_2 isCurrentRequester=true'))
    assert(prompt.includes('text="我不吃香菜"'))
    assert(prompt.includes('text="我今天上班"'))
    assert(!prompt.includes(REQUESTER_A))
    assert(!prompt.includes(REQUESTER_B))
  })

  await check('missing display names keep requester identity and attribution tokens', () => {
    const s = stores()
    appendBoth(s, GROUP_A, REQUESTER_A, message('nameless-a', REQUESTER_A, '我今天请假', NOW, 'MEMBER_1'))
    appendBoth(s, GROUP_A, REQUESTER_B, message('nameless-b', REQUESTER_B, '我今天上班', NOW + 1, 'MEMBER_2'))
    const current = message('nameless-current', REQUESTER_B, '我现在干嘛呢', NOW + 2, 'MEMBER_2')
    const mixed = assemble(s, GROUP_A, REQUESTER_B, current, 'MEMBER_2')
    const prompt = buildUserPrompt([], current, baseRequest({
      currentSpeakerLabel: 'MEMBER_2',
      groupConversationContext: mixed,
      ambient: mixed.recentGroupAmbient,
    }))
    assert(prompt.includes('observedDisplayName=null'))
    assert(prompt.includes('speakerToken=AMBIENT_SPEAKER_1 isCurrentRequester=false'))
    assert(prompt.includes('speakerToken=MEMBER_2 isCurrentRequester=true'))
    assert(prompt.includes('text="我今天请假"'))
    assert(prompt.includes('text="我今天上班"'))
  })

  await check('ambient identity or preference text is not requester-local', () => {
    const s = stores()
    const b = message('b1', REQUESTER_B, '以后叫 A 老板')
    appendBoth(s, GROUP_A, REQUESTER_B, b)
    const result = assemble(s, GROUP_A, REQUESTER_A, message('a1', REQUESTER_A, '我是谁'))
    assert(result.recentGroupAmbient.some((item) => item.text === b.text))
    assert(!result.requesterLocalContext.some((item) => item.text === b.text))
  })

  await check('raw runtime identities do not enter the assembled prompt', () => {
    const s = stores()
    const rawGroup = 'wx-group-secret'
    const rawRequester = 'wx-requester-secret'
    const rawSignature = 'signature-secret'
    const current = message('current', rawRequester, '安全问题')
    appendBoth(s, rawGroup, rawRequester, message('history', rawRequester, '安全历史'))
    const mixed = assemble(s, rawGroup, rawRequester, current)
    const prompt = buildUserPrompt([], current, baseRequest({
      groupConversationContext: mixed,
      ambient: mixed.recentGroupAmbient,
    }))
    assert(!prompt.includes(rawGroup))
    assert(!prompt.includes(rawRequester))
    assert(!prompt.includes(rawSignature))
  })

  await check('passive GROUP capture has no provider call and writes both short-term views', async () => {
    let calls = 0
    const chat = { reply: async () => { calls += 1; return '不应调用' } } as unknown as ChatService
    const local = new RequesterLocalContext({ now: () => NOW })
    const ambient = new GroupAmbientContext({ now: () => NOW })
    const agent = new ProductionChatAgent(chat, { requesterLocalContext: local, ambientContext: ambient })
    const raw: RawHookMessage = {
      msgId: 'passive', type: 1, timestamp: NOW, from: GROUP_A, wxid: 'bot', content: '普通发言', signature: REQUESTER_A,
      isMentioned: false, conversationType: 'GROUP', conversationId: GROUP_A, senderId: REQUESTER_A,
      requesterId: REQUESTER_A, requesterSource: 'Signature', userContentSpan: { start: 0, length: 4 },
    }
    const result = await runRawPassiveContextPipeline(raw, agent)
    assert.equal(result.status, 'PASSIVE_CONTEXT')
    assert.equal(calls, 0)
    assert.equal(local.count(GROUP_A, REQUESTER_A), 1)
    assert.equal(ambient.count(GROUP_A), 1)
  })

  await check('group context render diagnostics are token-only and fail closed on missing speaker attribution', async () => {
    const ambient = new GroupAmbientContext({ now: () => NOW })
    const local = new RequesterLocalContext({ now: () => NOW })
    let providerCalls = 0
    const chat = { reply: async () => { providerCalls += 1; return '回复' } } as unknown as ChatService
    const agent = new ProductionChatAgent(chat, { ambientContext: ambient, requesterLocalContext: local })
    agent.observePassiveContext({
      conversationKey: `group:${GROUP_A}`,
      messageId: 'diag-a',
      conversationType: 'GROUP',
      conversationId: GROUP_A,
      senderId: REQUESTER_A,
      requesterId: REQUESTER_A,
      publicDisplayName: '小耳朵',
      text: '我在伦敦',
      timestamp: NOW,
    })
    agent.observePassiveContext({
      conversationKey: `group:${GROUP_A}`,
      messageId: 'diag-b',
      conversationType: 'GROUP',
      conversationId: GROUP_A,
      senderId: REQUESTER_B,
      requesterId: REQUESTER_B,
      publicDisplayName: '梨子',
      text: '我在火星',
      timestamp: NOW + 1,
    })

    const logs: string[] = []
    const originalLog = console.log
    console.log = (...values: unknown[]): void => { logs.push(values.map(String).join(' ')) }
    try {
      await agent.complete(activeRequest('diag-current', REQUESTER_B, GROUP_A))
    } finally {
      console.log = originalLog
    }

    const diagnostic = logs.find((line) => line.includes('[GROUP_CONTEXT_RENDER]')) ?? ''
    assert(diagnostic.includes('currentRequesterToken='))
    assert(diagnostic.includes('currentRequesterRecentCount=1'))
    assert(diagnostic.includes('ambientCount=2'))
    assert(diagnostic.includes('distinctSpeakerCount=2'))
    assert(diagnostic.includes('speakerAttributionComplete=true result=PASS'))
    assert(!diagnostic.includes(REQUESTER_A) && !diagnostic.includes(REQUESTER_B))
    assert.equal(providerCalls, 1)

    const brokenAmbient = new GroupAmbientContext({ now: () => NOW })
    brokenAmbient.select = (() => ({
      lines: [{ label: '', text: 'unattributed line' }],
      availableCount: 1,
      selectedCount: 1,
      expiredDropped: 0,
      crossContextDropped: 0,
      currentEventDropped: 0,
      compactedDropped: 0,
      highSelected: 0,
      normalSelected: 1,
      lowSelected: 0,
      adjacencyAdded: 0,
      duplicateDropped: 0,
    })) as GroupAmbientContext['select']
    let blockedProviderCalls = 0
    const blockedChat = { reply: async () => { blockedProviderCalls += 1; return '不应生成' } } as unknown as ChatService
    const blockedAgent = new ProductionChatAgent(blockedChat, { ambientContext: brokenAmbient })
    const blockedLogs: string[] = []
    const restoreLog = console.log
    console.log = (...values: unknown[]): void => { blockedLogs.push(values.map(String).join(' ')) }
    let blockedAnswer = ''
    try {
      blockedAnswer = await blockedAgent.complete(activeRequest('diag-blocked', REQUESTER_B, GROUP_A))
    } finally {
      console.log = restoreLog
    }
    const blockedDiagnostic = blockedLogs.find((line) => line.includes('[GROUP_CONTEXT_RENDER]')) ?? ''
    assert.equal(blockedAnswer, '')
    assert.equal(blockedProviderCalls, 0)
    assert(blockedDiagnostic.includes('speakerAttributionComplete=false result=FAIL_CLOSED'))
    assert(!blockedDiagnostic.includes('unattributed line'))
    assert(!blockedDiagnostic.includes(REQUESTER_B))
  })

  await check('successful SENT ACK adds assistant only to target requester local', async () => {
    const chat = { reply: async () => '已成功发送' } as unknown as ChatService
    const local = new RequesterLocalContext({ now: () => NOW })
    const agent = new ProductionChatAgent(chat, { requesterLocalContext: local })
    const request = activeRequest('success', REQUESTER_A, GROUP_A)
    const answer = await agent.complete(request)
    const identity = agent.takeOutboundIdentity(request, answer)
    assert(identity)
    const ack = agent.observeOutboundDelivery({ ...identity, status: 'SENT', errorCode: '' })
    assert.equal(ack.reason, 'SENT_COMMITTED')
    assert(local.entries(GROUP_A, REQUESTER_A).some((item) => item.senderName === 'ASSISTANT' && item.text.includes('已成功发送')))
    assert.equal(local.count(GROUP_A, REQUESTER_B), 0)
  })

  await check('FAILED ACK does not add a fake assistant local response', async () => {
    const chat = { reply: async () => '发送失败的草稿' } as unknown as ChatService
    const local = new RequesterLocalContext({ now: () => NOW })
    const agent = new ProductionChatAgent(chat, { requesterLocalContext: local })
    const request = activeRequest('failed', REQUESTER_A, GROUP_A)
    const answer = await agent.complete(request)
    const identity = agent.takeOutboundIdentity(request, answer)
    assert(identity)
    const ack = agent.observeOutboundDelivery({ ...identity, status: 'FAILED', errorCode: 'SEND_FAILED' })
    assert.equal(ack.reason, 'FAILED_DISCARDED')
    assert(!local.entries(GROUP_A, REQUESTER_A).some((item) => item.senderName === 'ASSISTANT'))
  })

  await check('DIRECT keeps the legacy prompt path and does not create mixed context', async () => {
    const calls: ChatRequestContext[] = []
    const chat = {
      reply: async (_context: GroupMessage[], _question: GroupMessage, request: ChatRequestContext) => {
        calls.push(request)
        return 'DIRECT reply'
      },
    } as unknown as ChatService
    const agent = new ProductionChatAgent(chat)
    const request = activeRequest('direct', REQUESTER_A, 'peer-account', 'DIRECT')
    await agent.complete(request)
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.groupConversationContext, undefined)
    assert.equal(calls[0]?.conversationType, 'DIRECT')
  })

  await check('ACK path does not call provider a second time', async () => {
    let calls = 0
    const chat = { reply: async () => { calls += 1; return '一次' } } as unknown as ChatService
    const agent = new ProductionChatAgent(chat)
    const request = activeRequest('one-call', REQUESTER_A, GROUP_A)
    const answer = await agent.complete(request)
    const identity = agent.takeOutboundIdentity(request, answer)
    assert(identity)
    agent.observeOutboundDelivery({ ...identity, status: 'SENT', errorCode: '' })
    assert.equal(calls, 1)
  })

  await check('assembler is deterministic and does not invoke an LLM', () => {
    const s = stores()
    const resultOne = assemble(s, GROUP_A, REQUESTER_A, message('current', REQUESTER_A, 'same'))
    const resultTwo = assemble(s, GROUP_A, REQUESTER_A, message('current', REQUESTER_A, 'same'))
    assert.deepEqual(resultOne, resultTwo)
    assert.deepEqual(resultOne.topicContext, [])
  })

  await check('requester local is session data, not Memory data', () => {
    const s = stores()
    appendBoth(s, GROUP_A, REQUESTER_A, message('a1', REQUESTER_A, '短期连续性'))
    assert.equal(s.local.entries(GROUP_A, REQUESTER_A)[0]?.text, '短期连续性')
    // The store exposes no persistent-memory scope or mutation API by design.
    assert(!('writeMemory' in s.local))
  })
}

function activeRequest(
  messageId: string,
  requesterId: string,
  conversationId: string,
  conversationType: 'GROUP' | 'DIRECT' = 'GROUP',
) {
  return {
    conversationKey: `${conversationType.toLowerCase()}:${conversationId}`,
    messageId,
    conversationType,
    conversationId,
    senderId: requesterId,
    requesterId,
    requesterSource: 'Signature',
    requesterRole: 'MEMBER' as const,
    ownerConfigured: false,
    ownerDisplayName: null,
    senderName: null,
    text: '当前请求',
    rawText: '当前请求',
    timestamp: NOW,
    mentionState: 'MENTIONED' as const,
    explicitlyAddressed: true,
    activationSource: 'NATIVE_MENTION' as const,
    metadata: { rawMessageType: 1 },
  }
}

await main()
console.log(`[MIXED_GROUP_CONTEXT_TEST_SUMMARY] cases=${cases} failures=${failures}`)
if (failures > 0) process.exitCode = 1
