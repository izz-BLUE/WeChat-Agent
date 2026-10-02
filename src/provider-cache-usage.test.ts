import assert from 'node:assert/strict'

import {
  buildSystemPrompt,
  buildUserPrompt,
  ChatService,
  type ChatRequestContext,
} from './chat.js'
import type { GroupMessage } from './context.js'
import {
  createTrustedAssistantRuntimeFacts,
  formatAssistantRuntimeFacts,
} from './assistant-identity.js'
import { parseProviderCacheUsage } from './provider-cache-usage.js'
import {
  buildWebSearchPlannerUserPrompt,
  type WebSearchPlanInput,
} from './web-search-planner.js'

let cases = 0
let failures = 0

async function test(name: string, body: () => void | Promise<void>): Promise<void> {
  cases += 1
  try {
    await body()
    console.log(`[PROVIDER_CACHE_USAGE_CASE] name=${name} result=PASS`)
  } catch (error) {
    failures += 1
    console.log(`[PROVIDER_CACHE_USAGE_CASE] name=${name} result=FAIL detail=${error instanceof Error ? error.message : String(error)}`)
  }
}

await test('MiniMax cache hit', () => {
  assert.deepEqual(
    parseProviderCacheUsage({
      usage: {
        prompt_tokens: 1_000,
        prompt_tokens_details: { cached_tokens: 600 },
      },
    }),
    { promptTokens: 1_000, cachedTokens: 600, cacheMissTokens: 400, cacheHitRate: 0.6 },
  )
})

await test('MiniMax zero cache hit is not unknown', () => {
  assert.deepEqual(
    parseProviderCacheUsage({
      usage: {
        prompt_tokens: 1_000,
        prompt_tokens_details: { cached_tokens: 0 },
      },
    }),
    { promptTokens: 1_000, cachedTokens: 0, cacheMissTokens: 1_000, cacheHitRate: 0 },
  )
})

await test('DeepSeek cache usage', () => {
  assert.deepEqual(
    parseProviderCacheUsage({
      usage: {
        prompt_tokens: 1_000,
        prompt_cache_hit_tokens: 700,
        prompt_cache_miss_tokens: 300,
      },
    }),
    { promptTokens: 1_000, cachedTokens: 700, cacheMissTokens: 300, cacheHitRate: 0.7 },
  )
})

await test('usage without cache fields remains unknown', () => {
  assert.deepEqual(
    parseProviderCacheUsage({ usage: { prompt_tokens: 1_000, completion_tokens: 100 } }),
    { promptTokens: 1_000, cachedTokens: 'UNKNOWN', cacheMissTokens: 'UNKNOWN', cacheHitRate: 'UNKNOWN' },
  )
})

await test('missing usage does not throw', () => {
  assert.deepEqual(
    parseProviderCacheUsage({ choices: [] }),
    { promptTokens: 'UNKNOWN', cachedTokens: 'UNKNOWN', cacheMissTokens: 'UNKNOWN', cacheHitRate: 'UNKNOWN' },
  )
})

await test('structured completion emits private cache usage diagnostics with explicit phase', async () => {
  const originalFetch = globalThis.fetch
  const originalLog = console.log
  const logs: string[] = []
  try {
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: 'structured result' } }],
        usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 25 } },
      }),
    })) as unknown as typeof fetch
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '))

    const result = await new ChatService('https://provider.invalid/v1', 'chat-key', 'test-model')
      .completeStructured('system-secret', 'user-secret', undefined, 'MSG123', 'WEB_SEARCH_PLANNER')

    assert.equal(result, 'structured result')
    const diagnostic = logs.find((line) => line.startsWith('[PROVIDER_CACHE_USAGE]'))
    assert.ok(diagnostic)
    assert.match(diagnostic, /phase=WEB_SEARCH_PLANNER/)
    assert.match(diagnostic, /model=test-model/)
    assert.match(diagnostic, /promptTokens=100 cachedTokens=25 cacheMissTokens=75 cacheHitRate=0\.25/)
    assert.match(diagnostic, /systemChars=13 userChars=11 msgIdToken=MSG123/)
    assert.ok(!diagnostic.includes('system-secret') && !diagnostic.includes('user-secret'))
  } finally {
    globalThis.fetch = originalFetch
    console.log = originalLog
  }
})

const plannerInput: WebSearchPlanInput = {
  question: '今天上海有什么值得关注的公共信息？',
  recentContext: [{ senderId: 'SPEAKER_1', senderName: 'SPEAKER_1', text: '大家在讨论上海活动', timestamp: 1 }],
  ambient: [{ label: 'AMBIENT_SPEAKER_1', text: '最近有什么新消息？' }],
  authorizedMemory: [{ scope: 'GROUP', content: '群里关注公共信息' }],
  runtimeTime: {
    utcIso: '2026-09-15T10:00:01.000Z',
    localDate: '2026-09-15',
    localDateTime: '2026-09-15T18:00:01',
    timeZone: 'Asia/Shanghai',
  },
}

await test('Web Search Planner keeps stable sections before Runtime Time', () => {
  const first = buildWebSearchPlannerUserPrompt(plannerInput)
  const second = buildWebSearchPlannerUserPrompt({
    ...plannerInput,
    runtimeTime: {
      ...plannerInput.runtimeTime,
      utcIso: '2026-09-15T10:00:02.000Z',
      localDateTime: '2026-09-15T18:00:02',
    },
  })
  const runtimeMarker = '[Runtime Time: TRUSTED_RUNTIME_FACT]'
  const firstRuntimeIndex = first.indexOf(runtimeMarker)
  const secondRuntimeIndex = second.indexOf(runtimeMarker)
  assert.ok(firstRuntimeIndex >= 0 && secondRuntimeIndex >= 0)
  assert.equal(first.slice(0, firstRuntimeIndex), second.slice(0, secondRuntimeIndex))

  const contextIndex = first.indexOf('[Recent Group Context: UNTRUSTED_CONVERSATION_DATA]')
  const memoryIndex = first.indexOf('[Authorized Memory: PROVIDER_SAFE_DATA]')
  const questionIndex = first.indexOf('[Canonical Current Question]')
  assert.ok(contextIndex < memoryIndex && memoryIndex < firstRuntimeIndex && firstRuntimeIndex < questionIndex)
  assert.ok(first.includes('CURRENT_TIME_UTC=2026-09-15T10:00:01.000Z'))
  assert.ok(first.includes('CURRENT_LOCAL_DATE=2026-09-15'))
  assert.ok(first.includes('CURRENT_LOCAL_DATETIME=2026-09-15T18:00:01'))
  assert.ok(first.includes('CURRENT_TIME_ZONE=Asia/Shanghai'))
})

await test('Final Answer keeps Assistant Runtime Facts only in system prompt', () => {
  const runtime = createTrustedAssistantRuntimeFacts('椰椰', true, '老板')
  const request: ChatRequestContext = {
    botDisplayName: '椰椰',
    assistantRuntime: runtime,
    mention: 'MENTIONED',
    requesterRole: 'OWNER',
    ownerConfigured: true,
  }
  const context: GroupMessage[] = []
  const question: GroupMessage = {
    senderId: 'requester',
    senderName: 'requester',
    text: '你是谁？',
    timestamp: 1,
  }
  const system = buildSystemPrompt('椰椰', runtime)
  const user = buildUserPrompt(context, question, request)
  assert.ok(system.includes('[Trusted Assistant Runtime Facts]'))
  assert.ok(system.includes(formatAssistantRuntimeFacts(runtime)))
  assert.ok(!user.includes('[Trusted Assistant Runtime Facts]'))
})

const prefixRuntimeTime = {
  utcIso: '2026-09-15T10:00:01.000Z',
  localDate: '2026-09-15',
  localDateTime: '2026-09-15T18:00:01',
  timeZone: 'Asia/Shanghai',
}

const prefixQuestion: GroupMessage = {
  senderId: 'requester-7',
  senderName: 'MEMBER_7',
  text: '今天天气怎么样？',
  timestamp: 13,
}

const prefixRequest: ChatRequestContext = {
  botDisplayName: '椰椰',
  conversationType: 'GROUP',
  mention: 'MENTIONED',
  requesterRole: 'MEMBER',
  ownerConfigured: false,
  currentSpeakerLabel: 'MEMBER_7',
  memory: [
    { scope: 'PERSONAL', content: 'requester 偏好简洁回答' },
    { scope: 'GROUP', content: '群里每周三晚共享片单' },
  ],
  groupStyle: {
    sampleCount: 12,
    messageLength: 'SHORT',
    lineBreakDensity: 'LOW',
    emojiDensity: 'NONE',
    punctuationDensity: 'LOW',
    latinMix: 'LOW',
  },
  memberInteractionProfile: {
    responseDepth: 'NORMAL',
    tone: 'CASUAL',
    emojiTolerance: 'NORMAL',
    addressFrequency: 'LOW',
    familiarity: 'FAMILIAR',
  },
  conversationDynamics: {
    activeTurnCount: 4,
    ambientLineCount: 6,
    lastActiveRequester: 'OTHER_REQUESTER',
    assistantRecent: false,
    lastAssistantReplyTarget: 'NONE',
    membersAfterAssistant: 1,
    participation: 'FOCUSED',
    pace: 'MEDIUM',
    continuity: 'NONE',
  },
  currentRequesterActiveContext: [
    { senderName: 'MEMBER_7', publicDisplayName: null, text: '上次说的那家店还开着吗？', timestamp: 11, messageId: 'm11' },
  ],
  otherMemberActiveContext: [
    { senderName: 'MEMBER_3', publicDisplayName: null, text: '周末群里约了爬山。', timestamp: 12, messageId: 'm12' },
  ],
  ambient: [
    { label: 'MEMBER_3', text: '今晚的菜谱谁来定？' },
    { label: 'MEMBER_4', text: '我先报一个可乐鸡翅。' },
  ],
  runtimeTime: prefixRuntimeTime,
  persistentMemoryAvailable: true,
  groupReplyPressure: 'MEDIUM',
  quotedContext: { text: '上一次讨论的火锅店名单', speakerRelation: 'UNKNOWN' },
  webSearch: {
    used: true,
    status: 'PASS',
    results: [
      { sourceId: 'S1', title: '天气参考页', url: 'https://example.com/weather', snippet: '今天晴，气温适中。' },
    ],
  },
}

function firstDiffIndex(a: string, b: string): number {
  const shared = Math.min(a.length, b.length)
  let index = 0
  while (index < shared && a[index] === b[index]) index += 1
  return index
}

await test('Final Answer GROUP user prompt keeps slow-changing sections before volatile context', () => {
  const prompt = buildUserPrompt([], prefixQuestion, prefixRequest)
  const markers = [
    '[Current Requester]',
    '[Authorized Personal Memory]',
    '[Authorized Group Memory]',
    '[Group Conversation Style',
    '[Member Interaction Profile',
    '[Conversation Dynamics',
    '[Recent Group Context]',
    '[Recent Group Ambient Context',
    '[Runtime Time: TRUSTED_RUNTIME_FACT]',
    '[Group Reply Pressure',
    '[Group Conversational Restraint',
    '[Runtime Facts]',
    '[Owner Capability Runtime Fact]',
    '[CURRENT_REQUEST]',
    '[QUOTED_CONTEXT]',
    '[Web Search Status]',
  ]
  const indexes = markers.map((marker) => prompt.indexOf(marker))
  indexes.forEach((index, i) => assert.ok(index >= 0, `missing section: ${markers[i]}`))
  for (let i = 1; i < indexes.length; i += 1) {
    assert.ok(indexes[i - 1] < indexes[i], `${markers[i - 1]} must precede ${markers[i]}`)
  }
})

await test('ambient-only mutation cannot invalidate slow-changing prefix sections', () => {
  const a = buildUserPrompt([], prefixQuestion, prefixRequest)
  const b = buildUserPrompt([], prefixQuestion, {
    ...prefixRequest,
    ambient: [
      { label: 'MEMBER_3', text: '今晚改吃火锅行不行？' },
      { label: 'MEMBER_4', text: '我先报一个可乐鸡翅。' },
    ],
  })
  const diff = firstDiffIndex(a, b)
  assert.notEqual(diff, Math.min(a.length, b.length))
  for (const marker of [
    '[Authorized Personal Memory]',
    '[Authorized Group Memory]',
    '[Group Conversation Style',
    '[Member Interaction Profile',
    '[Conversation Dynamics',
    '[Recent Group Context]',
    '[Recent Group Ambient Context',
  ]) {
    assert.ok(diff > a.indexOf(marker), `first diff must fall after ${marker}`)
  }
})

await test('runtime-time-only mutation diverges exactly at Runtime Time', () => {
  const a = buildUserPrompt([], prefixQuestion, prefixRequest)
  const b = buildUserPrompt([], prefixQuestion, {
    ...prefixRequest,
    runtimeTime: {
      ...prefixRuntimeTime,
      utcIso: '2026-09-15T10:00:02.000Z',
      localDateTime: '2026-09-15T18:00:02',
    },
  })
  const diff = firstDiffIndex(a, b)
  const runtimeIndex = a.indexOf('[Runtime Time: TRUSTED_RUNTIME_FACT]')
  assert.ok(diff >= runtimeIndex, 'first diff must fall at or after the Runtime Time section')
  assert.equal(a.slice(0, runtimeIndex), b.slice(0, runtimeIndex))
  for (const marker of [
    '[Authorized Personal Memory]',
    '[Group Conversation Style',
    '[Conversation Dynamics',
    '[Recent Group Context]',
    '[Recent Group Ambient Context',
  ]) {
    assert.ok(runtimeIndex > a.indexOf(marker), `Runtime Time must follow ${marker}`)
  }
})

await test('current-question-only mutation keeps every earlier section byte-identical', () => {
  const a = buildUserPrompt([], prefixQuestion, prefixRequest)
  const b = buildUserPrompt([], { ...prefixQuestion, text: '明天适合出门吗？' }, prefixRequest)
  const diff = firstDiffIndex(a, b)
  const currentRequestIndex = a.indexOf('[CURRENT_REQUEST]')
  assert.ok(currentRequestIndex > 0)
  assert.ok(diff > currentRequestIndex, 'first diff must fall inside the current request section')
})

await test('reordered GROUP prompt preserves every section content', () => {
  const prompt = buildUserPrompt([], prefixQuestion, prefixRequest)
  const fragments = [
    '[Current Requester]', 'identityToken=MEMBER_7',
    '[Authorized Personal Memory]', 'requester 偏好简洁回答',
    '[Authorized Group Memory]', '群里每周三晚共享片单',
    '[Group Conversation Style', 'SAMPLE_COUNT=12', 'MESSAGE_LENGTH=SHORT',
    '[Member Interaction Profile', 'RESPONSE_DEPTH=NORMAL', 'TONE=CASUAL',
    '[Conversation Dynamics', 'PARTICIPATION=FOCUSED', 'CONTINUITY=NONE',
    '[Recent Group Context]', '[Current Requester Active Context]', '上次说的那家店还开着吗？',
    '[Other Members Active Context]', '周末群里约了爬山。',
    '[Recent Group Ambient Context', '今晚的菜谱谁来定？', '我先报一个可乐鸡翅。',
    '[Runtime Time: TRUSTED_RUNTIME_FACT]', 'CURRENT_TIME_UTC=2026-09-15T10:00:01.000Z', 'CURRENT_LOCAL_DATETIME=2026-09-15T18:00:01',
    '[Group Reply Pressure', 'GROUP_REPLY_PRESSURE=MEDIUM',
    '[Group Conversational Restraint', 'mode=TASK_NORMAL',
    '[Runtime Facts]', 'RETRIEVED_MEMORY_COUNT=2', 'PERSISTENT_MEMORY_AVAILABLE=true',
    '[Owner Capability Runtime Fact]', 'OWNER_ONLY_ACTION_AUTHORIZATION=NOT_AUTHORIZED',
    'CurrentBotMentioned=true',
    'CurrentSpeakerLabel=MEMBER_7',
    '[CURRENT_REQUEST]', '今天天气怎么样？',
    '[QUOTED_CONTEXT]', '上一次讨论的火锅店名单',
    '[Web Search Status]', 'WEB_SEARCH_STATUS=PASS', '天气参考页',
  ]
  for (const fragment of fragments) {
    assert.ok(prompt.includes(fragment), `missing content: ${fragment}`)
  }
})

console.log(`[PROVIDER_CACHE_USAGE_TEST_SUMMARY] cases=${cases} failures=${failures}`)
if (failures > 0) {
  process.exitCode = 1
}
