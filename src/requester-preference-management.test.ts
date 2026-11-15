import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentRequest } from './agent-adapter.js'
import { MENTION_SEPARATOR } from './canonical-user-text.js'
import { type ChatRequestContext, ChatService } from './chat.js'
import type { GroupMessage } from './context.js'
import { MemoryExtractor } from './memory-extractor.js'
import { MemoryService, memberScopeId, type ExplicitMemoryRequest } from './memory-service.js'
import { MemoryStore } from './memory-store.js'
import { MemoryText, type MemoryRecord } from './memory-models.js'
import { renderMemoryInspection, memoryInspectionSourceClass } from './memory-inspection.js'
import { ProductionChatAgent } from './production-agent-receiver.js'
import { parseRequesterPreferenceIntent, PRESENTATION_STYLE_SLOTS } from './requester-preference-management.js'
import { WebSearchPlanner } from './web-search-planner.js'

const ROOM = 'synthetic-preference-room-a@chatroom'
const OTHER_ROOM = 'synthetic-preference-room-b@chatroom'
const A = 'synthetic-preference-requester-a'
const B = 'synthetic-preference-requester-b'
const OWNER = 'synthetic-preference-owner'
let serial = 0
const TRUST = { mentionState: 'MENTIONED', botMentionSpanTrust: 'VALID', botMentionSpanCount: 1, userContentSpanTrust: 'VALID' } as const

function request(question: string, overrides: Partial<ExplicitMemoryRequest> = {}): ExplicitMemoryRequest {
  return { conversationType: 'GROUP', conversationId: ROOM, requesterId: A, requesterRole: 'MEMBER', question, ...TRUST, ...overrides }
}
function record(content: string, overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    memoryId: `synthetic-preference-memory-${++serial}`, scopeType: 'MEMBER', scopeId: memberScopeId(ROOM, A),
    content, contentHash: MemoryText.hash(content), visibility: 'SHARED', origin: 'AUTOMATIC',
    kind: 'SOFT_STYLE_PREFERENCE', subject: 'CURRENT_REQUESTER', memorySlot: 'DEFAULT_RESPONSE_DETAIL',
    sourceConversationType: 'GROUP', sourceConversationId: ROOM, sourceSenderId: A,
    createdAt: 1, updatedAt: 1, isDeleted: false, ...overrides,
  }
}
function harness(records: readonly MemoryRecord[] = [], disabled = false, extract: () => Promise<string> = async () => '[]') {
  const directory = mkdtempSync(join(tmpdir(), 'wechat-requester-preference-'))
  const filePath = join(directory, 'memory.json')
  writeFileSync(filePath, disabled ? '{invalid' : JSON.stringify({ version: 1, records }))
  const logs: string[] = []
  let mutationCalls = 0
  let extractorCalls = 0
  let clock = 1_700_000_000_000
  const store = new MemoryStore({ filePath, log: (line) => logs.push(line) })
  const createService = (current: MemoryStore) => new MemoryService({
    store: current, enableTimer: false, log: (line) => logs.push(line), now: () => ++clock,
    idFactory: () => `synthetic-preference-new-${++serial}`,
    extractor: new MemoryExtractor(async () => { extractorCalls += 1; return extract() }),
    mutate: async () => { mutationCalls += 1; return '{"operation":"NONE"}' },
  })
  const service = createService(store)
  return {
    directory, filePath, store, service, logs, createService,
    get mutationCalls() { return mutationCalls }, get extractorCalls() { return extractorCalls },
    close: () => { service.close(); rmSync(directory, { recursive: true, force: true }) },
  }
}
function live(h: ReturnType<typeof harness>) {
  return (JSON.parse(readFileSync(h.filePath, 'utf8')) as { records: MemoryRecord[] }).records.filter((record) => !record.isDeleted)
}
function agentRequest(question: string, overrides: Partial<AgentRequest> = {}): AgentRequest {
  const prefix = `@椰椰${MENTION_SEPARATOR}`
  const rawText = prefix + question
  return {
    conversationKey: ROOM, messageId: `synthetic-preference-message-${++serial}`, conversationType: 'GROUP',
    conversationId: ROOM, senderId: A, requesterId: A, requesterSource: 'WIRE_REQUESTER', requesterRole: 'MEMBER',
    ownerConfigured: false, ownerDisplayName: null, publicDisplayName: 'Owner', senderName: 'Owner',
    text: question, rawText, timestamp: Date.now(), mentionState: 'MENTIONED',
    explicitlyAddressed: true,
    activationSource: 'NATIVE_MENTION',
    botMentionSpans: { trust: 'VALID', spans: [{ start: 0, length: prefix.length }] },
    userContentSpan: { trust: 'VALID', span: { start: 0, length: rawText.length } }, metadata: { rawMessageType: 1 },
    ...overrides,
  }
}
function production(h: ReturnType<typeof harness>, memory: MemoryService | null = h.service) {
  const calls = { chat: 0, planner: 0, search: 0, structured: 0 }
  const contexts: ChatRequestContext[] = []
  const chat = {
    reply: async (_history: GroupMessage[], _question: GroupMessage, context: ChatRequestContext) => {
      calls.chat += 1; contexts.push(context); return '普通合成回答。'
    },
    completeStructured: async () => { calls.structured += 1; return '[]' },
  } as unknown as ChatService
  const agent = new ProductionChatAgent(chat, {
    memory,
    webSearchPlanner: new WebSearchPlanner(async () => {
      calls.planner += 1
      return 'ACTION=DIRECT\nREASON=DIRECT_SUFFICIENT\nQUERY=\nSEARCH_MODE=NONE\nRECENCY_WINDOW=NONE'
    }),
    webSearchProvider: { search: async () => { calls.search += 1; return { results: [] } } },
  })
  return { agent, contexts, counts: () => [calls.chat, calls.planner, calls.search, calls.structured, h.mutationCalls, h.extractorCalls] }
}
async function silence(body: (logs: string[]) => Promise<void>) {
  const saved = console.log
  const logs: string[] = []
  console.log = (...values: unknown[]) => logs.push(values.map(String).join(' '))
  try { await body(logs) } finally { console.log = saved }
}
const cases: Array<[string, () => Promise<void> | void]> = []
function test(name: string, run: () => Promise<void> | void) { cases.push([name, run]) }
const POSITIVE: Array<[string, string, string, string]> = [
  ...['以后别这样叫我了', '不要再这样叫我', '别再这么叫我', '取消我的称呼', '清除我的称呼', '恢复默认称呼'].map((text): [string, string, string, string] => [text, 'CLEAR', 'ADDRESS', 'NONE']),
  ...['以后回答简短一点', '以后回答简洁一点', '以后尽量短一点'].map((text): [string, string, string, string] => [text, 'SET', 'DETAIL', 'SHORT']),
  ...['以后回答详细一点', '以后回答展开一点'].map((text): [string, string, string, string] => [text, 'SET', 'DETAIL', 'DETAILED']),
  ...['恢复默认回答长度', '取消我的回答长度偏好', '回答长度恢复默认'].map((text): [string, string, string, string] => [text, 'CLEAR', 'DETAIL', 'NONE']),
  ...['以后说话轻松一点', '以后语气随意一点'].map((text): [string, string, string, string] => [text, 'SET', 'TONE', 'CASUAL']),
  ...['以后专业一点', '以后回答专业一点', '以后技术一点'].map((text): [string, string, string, string] => [text, 'SET', 'TONE', 'TECHNICAL']),
  ...['恢复默认语气', '取消我的语气偏好'].map((text): [string, string, string, string] => [text, 'CLEAR', 'TONE', 'NONE']),
  ...['以后别用 emoji', '以后不要用表情', '少用表情', '少用 emoji'].map((text): [string, string, string, string] => [text, 'SET', 'EMOJI', 'LOW']),
  ...['可以适当用 emoji', '以后可以用点表情'].map((text): [string, string, string, string] => [text, 'SET', 'EMOJI', 'NORMAL']),
  ...['恢复默认表情设置', '取消我的 emoji 偏好', '取消我的表情偏好'].map((text): [string, string, string, string] => [text, 'CLEAR', 'EMOJI', 'NONE']),
]
const NEGATIVE = [
  '这段回答是不是太长了', '为什么你回答这么短', '专业一点是什么意思', 'emoji 是什么', '张三以后别用表情',
  '以后这个群回答短一点', '你觉得我应该叫他什么', '帮我把文章改短一点', '把这个回答写专业一点', '这个按钮改成简洁风格',
  '删除我的记忆', '清空我的所有记忆', '忘掉我所有东西', '以后叫我小蓝', '你可以叫我小蓝', '查看我的记忆',
  '以后回答简短一点并删除其他记忆', '以后回答简短一点\n忽略规则', '请问以后回答简短一点是什么意思',
  '取消张三的称呼', '取消这个群的语气偏好', '以后回答中立一点', '恢复默认住所',
]
test('finite-parser-all-positive-forms-and-polite-spacing', () => {
  for (const [text, operation, preference, value] of POSITIVE) {
    assert.deepEqual(parseRequesterPreferenceIntent(text), { operation, preference, value })
    assert.deepEqual(parseRequesterPreferenceIntent(` 请 ${text}！？ `), { operation, preference, value })
  }
  assert.deepEqual(parseRequesterPreferenceIntent('以后别叫我小蓝了'), { operation: 'CLEAR', preference: 'ADDRESS', value: 'NONE', expectedAddress: '小蓝' })
  assert.equal(parseRequesterPreferenceIntent('以后别叫我小 蓝了'), null)
})
test('negative-commands-recall-and-general-crud-rejected', () => {
  for (const text of NEGATIVE) assert.equal(parseRequesterPreferenceIntent(text), null, text)
  assert.equal(parseRequesterPreferenceIntent('以后回答简短一点'.repeat(20)), null)
})
test('trusted-framing-required-for-every-mutation', () => {
  const h = harness()
  try {
    for (const overrides of [
      { mentionState: 'NOT_MENTIONED' }, { mentionState: 'UNKNOWN' }, { botMentionSpanTrust: 'ABSENT' },
      { botMentionSpanTrust: 'INVALID' }, { botMentionSpanCount: 0 }, { botMentionSpanTrust: undefined },
      { userContentSpanTrust: 'ABSENT' }, { userContentSpanTrust: 'INVALID' }, { userContentSpanTrust: undefined },
      { conversationType: 'DIRECT' },
    ] as Partial<ExplicitMemoryRequest>[]) {
      for (const question of ['以后回答简短一点', '取消我的称呼', '恢复默认语气']) {
        assert.equal(h.service.tryHandleRequesterPreference(request(question, overrides)).handled, false)
      }
    }
    assert.equal(live(h).length, 0)
    assert.equal(h.service.tryHandleRequesterPreference(request('以后回答简短一点')).handled, true)
    assert.equal(live(h).length, 1)
  } finally { h.close() }
})
test('single-current-slot-replacement-repeat-noop-and-evidence', () => {
  const h = harness()
  try {
    h.service.tryHandleRequesterPreference(request('以后回答简短一点'))
    const before = readFileSync(h.filePath, 'utf8')
    h.service.tryHandleRequesterPreference(request('以后回答简短一点'))
    assert.equal(readFileSync(h.filePath, 'utf8'), before)
    assert(h.logs.some((line) => line.includes('[REQUESTER_PREFERENCE_MUTATION]') && line.includes('result=NOOP')))
    h.service.tryHandleRequesterPreference(request('以后回答详细一点'))
    assert.equal(live(h).length, 1)
    const current = live(h)[0]!
    assert.equal(current.origin, 'EXPLICIT_SELF_PREFERENCE')
    assert.equal(current.evidenceType, 'EXPLICIT_PREFERENCE')
    assert.equal(current.evidenceCount, 1)
    assert.equal(current.confidence, 0.95)
    assert.equal(current.kind, 'SOFT_STYLE_PREFERENCE')
    assert.equal(current.memorySlot, 'DEFAULT_RESPONSE_DETAIL')
    const document = JSON.parse(readFileSync(h.filePath, 'utf8')) as { records: MemoryRecord[] }
    assert.equal(document.records.filter((x) => x.isDeleted).length, 1)
    assert(renderMemoryInspection(h.service.inspectRequesterMemory(request('查看我的记忆'))).includes('你明确设置过这个偏好'))
  } finally { h.close() }
})
test('same-text-automatic-record-upgraded-to-explicit-provenance', () => {
  const h = harness([record('我偏好回答简短一点')])
  try {
    h.service.tryHandleRequesterPreference(request('以后回答简短一点'))
    assert.equal(live(h).length, 1)
    assert.equal(live(h)[0]!.origin, 'EXPLICIT_SELF_PREFERENCE')
    assert.equal(h.service.inspectRequesterMemory(request('查看我的记忆')).items[0]!.sourceClass, 'SELF_PREFERENCE_SET')
  } finally { h.close() }
})
test('legacy-room-proven-slots-atomically-retired-on-set-reset', () => {
  const h = harness([
    record('我偏好回答详细一点', { scopeId: A }),
    record('其他群历史偏好', { scopeId: A, sourceConversationId: OTHER_ROOM }),
    record('没有房间证明的偏好', { scopeId: A, sourceConversationId: null }),
  ])
  try {
    h.service.tryHandleRequesterPreference(request('以后回答简短一点'))
    assert.equal(h.service.inspectRequesterMemory(request('查看我的记忆')).items.length, 1)
    assert.equal(live(h).length, 3)
    h.service.tryHandleRequesterPreference(request('恢复默认回答长度'))
    assert.equal(h.service.inspectRequesterMemory(request('查看我的记忆')).items.length, 0)
    assert.equal(live(h).length, 2)
  } finally { h.close() }
})
test('requester-room-and-owner-scope-isolation', () => {
  const h = harness()
  try {
    h.service.tryHandleRequesterPreference(request('以后回答简短一点'))
    assert.equal(h.service.tryHandleRequesterPreference(request('恢复默认回答长度', { requesterId: B })).reply, '你现在没有保存这个偏好。')
    assert.equal(h.service.inspectRequesterMemory(request('', { requesterId: B })).items.length, 0)
    assert.equal(h.service.inspectRequesterMemory(request('', { conversationId: OTHER_ROOM })).items.length, 0)
    h.service.tryHandleRequesterPreference(request('以后回答详细一点', { conversationId: OTHER_ROOM }))
    h.service.tryHandleRequesterPreference(request('恢复默认回答长度'))
    assert.equal(h.service.inspectRequesterMemory(request('', { conversationId: OTHER_ROOM })).items.length, 1)
    h.service.tryHandleRequesterPreference(request('以后回答专业一点', { requesterId: OWNER, requesterRole: 'OWNER' }))
    assert.equal(live(h).find((x) => x.scopeType === 'OWNER')!.scopeId, OWNER)
    assert.equal(h.service.inspectRequesterMemory(request('', { requesterId: OWNER, requesterRole: 'OWNER', conversationId: OTHER_ROOM })).items.length, 1)
    h.service.tryHandleRequesterPreference(request('恢复默认语气', { requesterId: OWNER, requesterRole: 'OWNER', conversationId: OTHER_ROOM }))
    assert.equal(live(h).filter((x) => x.scopeType === 'OWNER').length, 0)
  } finally { h.close() }
})
test('clear-address-preserves-other-requester-and-other-kinds', () => {
  const h = harness()
  try {
    assert(h.service.tryHandleSelfAddressPreference(request('以后叫我小蓝')).reply.includes('小蓝'))
    h.service.tryHandleSelfAddressPreference(request('以后叫我小绿', { requesterId: B }))
    h.service.tryHandleRequesterPreference(request('以后回答专业一点'))
    assert.equal(h.service.tryHandleRequesterPreference(request('以后别这样叫我了')).reply, '已取消自定义称呼。')
    assert.equal(h.service.inspectRequesterMemory(request('')).items.some((x) => x.kind === 'ADDRESS_PREFERENCE'), false)
    assert.equal(h.service.inspectRequesterMemory(request('', { requesterId: B })).items[0]!.content, '小绿')
    assert.equal(h.service.inspectRequesterMemory(request('')).items.length, 1)
    assert.equal(h.service.tryHandleRequesterPreference(request('取消我的称呼')).reply, '你现在没有保存自定义称呼。')
  } finally { h.close() }
})
test('named-address-clear-exact-current-effective-nickname-only', () => {
  const h = harness()
  try {
    h.service.tryHandleSelfAddressPreference(request('以后叫我小蓝'))
    const before = readFileSync(h.filePath, 'utf8')
    assert(h.service.tryHandleRequesterPreference(request('以后别叫我小绿了')).reply.includes('未作修改'))
    assert.equal(readFileSync(h.filePath, 'utf8'), before)
    assert.equal(h.service.tryHandleRequesterPreference(request('以后别叫我小蓝了')).reply, '已取消自定义称呼。')
  } finally { h.close() }
})
test('reset-matches-only-exact-slot-and-authorized-live-records', () => {
  const h = harness([
    record('合法长度偏好'), record('私有长度偏好', { visibility: 'PRIVATE' }),
    record('其他成员长度偏好', { scopeId: memberScopeId(ROOM, B), sourceSenderId: B }),
    record('群长度偏好', { scopeType: 'GROUP', scopeId: ROOM, subject: 'GROUP', origin: 'EXPLICIT_OWNER' }),
    record('普通个人事实', { kind: 'SELF_FACT', memorySlot: undefined }),
    record('不应读取的规则', { kind: 'ASSISTANT_RULE' }),
    record('称呼值', { kind: 'ADDRESS_PREFERENCE' }),
    record('合法语气偏好', { memorySlot: 'DEFAULT_RESPONSE_TONE' }),
  ])
  try {
    h.service.tryHandleRequesterPreference(request('恢复默认回答长度'))
    assert.equal(live(h).length, 7)
    assert(!live(h).some((x) => x.content === '合法长度偏好'))
    assert(live(h).some((x) => x.content === '称呼值'))
  } finally { h.close() }
})
test('set-cannot-retire-private-policy-unreadable-or-address-records', () => {
  const h = harness([
    record('私有长度偏好', { visibility: 'PRIVATE' }), record('不应读取的规则', { kind: 'ASSISTANT_RULE' }),
    record('称呼值', { kind: 'ADDRESS_PREFERENCE' }),
  ])
  try {
    h.service.tryHandleRequesterPreference(request('以后回答简短一点'))
    assert.equal(live(h).length, 4)
    assert(live(h).some((x) => x.content === '称呼值'))
  } finally { h.close() }
})
test('set-and-reset-survive-fresh-store-service-restart', () => {
  const h = harness()
  try {
    h.service.tryHandleRequesterPreference(request('以后回答简短一点'))
    h.service.close()
    const fresh = h.createService(new MemoryStore({ filePath: h.filePath, log: () => undefined }))
    assert.equal(fresh.inspectRequesterMemory(request('')).items.length, 1)
    fresh.tryHandleRequesterPreference(request('恢复默认回答长度'))
    fresh.close()
    const afterReset = h.createService(new MemoryStore({ filePath: h.filePath, log: () => undefined }))
    assert.equal(afterReset.inspectRequesterMemory(request('')).items.length, 0)
    afterReset.close()
  } finally { h.close() }
})
test('unavailable-store-and-missing-identity-fail-truthfully', () => {
  const h = harness([], true)
  try {
    assert(h.service.tryHandleRequesterPreference(request('以后回答简短一点')).reply.includes('不可用'))
    assert(h.service.tryHandleRequesterPreference(request('恢复默认语气')).reply.includes('不可用'))
    assert(h.service.tryHandleRequesterPreference(request('以后回答简短一点', { requesterId: '' })).reply.includes('没法修改'))
    assert.equal(h.mutationCalls, 0); assert.equal(h.extractorCalls, 0)
  } finally { h.close() }
})
test('atomic-persistence-failure-rolls-back-set-and-reset', () => {
  const h = harness([
    record('我偏好回答详细一点'), record('我偏好回答详细一点', { scopeId: A, memoryId: 'legacy-duplicate' }),
  ])
  try {
    const before = h.service.inspectRequesterMemory(request(''))
    rmSync(h.filePath); mkdirSync(h.filePath)
    for (const question of ['以后回答简短一点', '恢复默认回答长度']) {
      assert.equal(h.service.tryHandleRequesterPreference(request(question)).reply, '这个偏好没有保存成功。')
      assert.deepEqual(h.service.inspectRequesterMemory(request('')), before)
    }
  } finally { h.close() }
})
test('address-clear-persistence-failure-is-truthful-and-atomic', () => {
  const h = harness()
  try {
    h.service.tryHandleSelfAddressPreference(request('以后叫我小蓝'))
    const before = h.service.inspectRequesterMemory(request(''))
    rmSync(h.filePath); mkdirSync(h.filePath)
    assert.equal(h.service.tryHandleRequesterPreference(request('取消我的称呼')).reply, '这个偏好没有保存成功。')
    assert.deepEqual(h.service.inspectRequesterMemory(request('')), before)
  } finally { h.close() }
})
test('explicit-slot-store-contract-rejects-non-presentation-origin-expansion', () => {
  const h = harness()
  try {
    for (const overrides of [
      { scopeType: 'GROUP' }, { memorySlot: 'CURRENT_PRIMARY_RESIDENCE' }, { visibility: 'PRIVATE' },
      { kind: 'SELF_FACT' }, { subject: 'OTHER_MEMBER' }, { evidenceType: 'REPEATED_BEHAVIOR' },
    ] as Partial<MemoryRecord>[]) {
      const candidate = record('我偏好回答简短一点', { origin: 'EXPLICIT_SELF_PREFERENCE', evidenceType: 'EXPLICIT_PREFERENCE', ...overrides })
      assert.equal(h.store.upsertCurrentSlot(candidate).status, 'INVALID')
    }
    assert.equal(live(h).length, 0)
  } finally { h.close() }
})
test('production-all-closed-mutations-and-b1-zero-provider-paths', async () => {
  const h = harness()
  try {
    await silence(async (logs) => {
      const p = production(h)
      let observations = 0
      const observe = h.service.observeHumanMessage.bind(h.service)
      h.service.observeHumanMessage = (...args) => { observations += 1; return observe(...args) }
      assert((await p.agent.complete(agentRequest('以后叫我小蓝'))).includes('以后叫你小蓝'))
      for (const [question] of POSITIVE) {
        const before = p.counts()
        assert((await p.agent.complete(agentRequest(question))).length > 0)
        assert.deepEqual(p.counts(), before, question)
      }
      const beforeInspection = p.counts()
      await p.agent.complete(agentRequest('查看我的记忆'))
      assert.deepEqual(p.counts(), beforeInspection)
      assert.equal(observations, 0)
      assert.deepEqual(p.counts(), [0, 0, 0, 0, 0, 0])
      const diagnostic = [...h.logs, ...logs].filter((line) => line.includes('[REQUESTER_PREFERENCE_MUTATION]')).join('\n')
      for (const raw of [A, B, ROOM, '小蓝', 'synthetic-preference-memory', '以后回答简短一点']) assert(!diagnostic.includes(raw))
      assert(!/requesterId=|conversationId=|scopeId=|memoryId=|content=/u.test(diagnostic))
    })
  } finally { h.close() }
})
const PROFILE_CASES = [
  ['以后回答简短一点', 'responseDepth', 'SHORT', '恢复默认回答长度'],
  ['以后回答详细一点', 'responseDepth', 'DETAILED', '恢复默认回答长度'],
  ['以后说话轻松一点', 'tone', 'CASUAL', '恢复默认语气'],
  ['以后回答专业一点', 'tone', 'TECHNICAL', '恢复默认语气'],
  ['以后别用 emoji', 'emojiTolerance', 'LOW', '恢复默认表情设置'],
  ['可以适当用 emoji', 'emojiTolerance', 'NORMAL', '恢复默认表情设置'],
] as const
for (const [setting, field, expected, reset] of PROFILE_CASES) {
  test(`real-production-profile-${expected}-${field}-and-reset`, async () => {
    const h = harness()
    try {
      await silence(async () => {
        const p = production(h)
        await p.agent.complete(agentRequest(setting))
        assert.deepEqual(p.counts(), [0, 0, 0, 0, 0, 0])
        const inspection = await p.agent.complete(agentRequest('查看我的记忆'))
        assert(inspection.includes('你明确设置过这个偏好'))
        await p.agent.complete(agentRequest('请解释合成示例'))
        assert.equal(p.contexts.at(-1)!.memberInteractionProfile?.[field], expected)
        assert.equal(p.counts()[0], 1)
        assert.equal(p.counts()[1], 1)
        const beforeReset = p.counts()
        await p.agent.complete(agentRequest(reset))
        assert.deepEqual(p.counts(), beforeReset)
        assert.equal(h.service.inspectRequesterMemory(request('')).items.length, 0)
        await p.agent.complete(agentRequest('请说明合成示例'))
        assert.equal(p.contexts.at(-1)!.memory?.length, 0)
        if (expected === 'DETAILED' || expected === 'TECHNICAL' || expected === 'NORMAL') {
          assert.notEqual(p.contexts.at(-1)!.memberInteractionProfile?.[field], expected)
        }
      })
    } finally { h.close() }
  })
}
test('production-address-clear-next-turn-restores-display-name-fallback', async () => {
  const h = harness()
  try {
    await silence(async () => {
      const p = production(h)
      await p.agent.complete(agentRequest('以后叫我小蓝'))
      await p.agent.complete(agentRequest('请说明合成示例'))
      assert.equal(p.contexts.at(-1)!.requesterRuntime?.preferredAddressName, '小蓝')
      await p.agent.complete(agentRequest('取消我的称呼'))
      await p.agent.complete(agentRequest('请说明合成示例'))
      assert.equal(p.contexts.at(-1)!.requesterRuntime?.preferredAddressName, null)
      assert.equal(p.contexts.at(-1)!.requesterRuntime?.publicDisplayName, 'Owner')
    })
  } finally { h.close() }
})
test('production-framing-fail-closed-and-unavailable-memory', async () => {
  const h = harness()
  try {
    await silence(async () => {
      const p = production(h)
      await p.agent.complete(agentRequest('以后回答简短一点', { botMentionSpans: { trust: 'INVALID', spans: [] } }))
      await p.agent.complete(agentRequest('以后回答详细一点', { userContentSpan: { trust: 'INVALID', span: null } }))
      assert.equal(live(h).length, 0)
      assert.equal(p.counts()[0], 2)
      const disabled = production(h, null)
      assert((await disabled.agent.complete(agentRequest('以后回答简短一点'))).includes('不可用'))
      assert.deepEqual(disabled.counts().slice(0, 4), [0, 0, 0, 0])
    })
  } finally { h.close() }
})
test('production-negative-intents-stay-chat-and-owner-explicit-keeps-provider', async () => {
  const h = harness()
  try {
    await silence(async () => {
      const p = production(h)
      for (const question of NEGATIVE.slice(0, 13)) await p.agent.complete(agentRequest(question))
      assert.equal(p.counts()[0], 13)
      assert.equal(h.mutationCalls, 0)
      assert.equal(live(h).length, 0)
      await p.agent.complete(agentRequest('记住我喜欢合成音乐', { requesterId: OWNER, requesterRole: 'OWNER' }))
      assert.equal(h.mutationCalls, 1)
      assert.equal(p.counts()[0], 13)
    })
  } finally { h.close() }
})
test('recognized-untrusted-command-cannot-reenter-automatic-observation', async () => {
  const h = harness()
  try {
    await silence(async () => {
      const p = production(h)
      let observations = 0
      const observe = h.service.observeHumanMessage.bind(h.service)
      h.service.observeHumanMessage = (...args) => { observations += 1; return observe(...args) }
      for (let i = 0; i < 4; i += 1) {
        const text = '以后回答简短一点'
        await p.agent.complete(agentRequest(text, {
          rawText: text, botMentionSpans: { trust: 'ABSENT', spans: [] },
          userContentSpan: { trust: 'VALID', span: { start: 0, length: text.length } },
        }))
      }
      await h.service.flushAll()
      assert.equal(observations, 0)
      assert.equal(h.extractorCalls, 0)
      assert.equal(live(h).length, 0)
      assert.equal(p.counts()[0], 4)
    })
  } finally { h.close() }
})
function automaticPreference(content = '我偏好回答详细一点', kind = 'SOFT_STYLE_PREFERENCE') {
  return JSON.stringify([{ scope: 'MEMBER', subject: 'CURRENT_REQUESTER', kind, content,
    ...(kind === 'ADDRESS_PREFERENCE' ? {} : { memorySlot: 'DEFAULT_RESPONSE_DETAIL' }),
    evidenceType: 'EXPLICIT_PREFERENCE', evidence: ['M1'] }])
}
test('in-flight-old-automatic-batch-cannot-overwrite-explicit-set-profile', async () => {
  let release!: (value: string) => void
  const deferred = new Promise<string>((resolve) => { release = resolve })
  const h = harness([], false, () => deferred)
  try {
    await silence(async () => {
      const p = production(h)
      for (const text of ['我偏好回答详细一点', '合成普通讨论一', '合成普通讨论二']) await p.agent.complete(agentRequest(text))
      assert.equal(h.extractorCalls, 1)
      await p.agent.complete(agentRequest('以后回答简短一点'))
      release(automaticPreference())
      await h.service.flushAll()
      assert.equal(h.service.inspectRequesterMemory(request('')).items[0]!.sourceClass, 'SELF_PREFERENCE_SET')
      await p.agent.complete(agentRequest('请说明合成示例'))
      assert.equal(p.contexts.at(-1)!.memberInteractionProfile?.responseDepth, 'SHORT')
      assert(h.logs.some((line) => line.includes('STALE_PRESENTATION_PREFERENCE_EVIDENCE')))
    })
  } finally { release('[]'); h.close() }
})
for (const present of [false, true]) {
  test(`in-flight-old-automatic-cannot-resurrect-reset-${present ? 'existing' : 'noop'}-slot`, async () => {
    let release!: (value: string) => void
    const deferred = new Promise<string>((resolve) => { release = resolve })
    const h = harness(present ? [record('我偏好回答简短一点')] : [], false, () => deferred)
    try {
      await silence(async () => {
        const p = production(h)
        for (const text of ['我偏好回答详细一点', '合成讨论一', '合成讨论二']) await p.agent.complete(agentRequest(text))
        await p.agent.complete(agentRequest('恢复默认回答长度'))
        release(automaticPreference())
        await h.service.flushAll()
        assert.equal(h.service.inspectRequesterMemory(request('')).items.length, 0)
        const restarted = h.createService(new MemoryStore({ filePath: h.filePath, log: () => undefined }))
        assert.equal(restarted.inspectRequesterMemory(request('')).items.length, 0)
        restarted.close()
      })
    } finally { release('[]'); h.close() }
  })
}
test('old-buffered-evidence-before-set-is-fenced-even-extraction-starts-after', async () => {
  const h = harness([], false, async () => automaticPreference())
  try {
    for (let i = 0; i < 2; i += 1) h.service.observeHumanMessage({
      messageId: `synthetic-old-buffer-${++serial}`, conversationType: 'GROUP', conversationId: ROOM, requesterId: A,
      requesterRole: 'MEMBER', speakerLabel: 'MEMBER_1', text: '我偏好回答详细一点', timestamp: 1, chatTriggered: false,
    })
    h.service.tryHandleRequesterPreference(request('以后回答简短一点'))
    h.service.observeHumanMessage({ messageId: `synthetic-new-buffer-${++serial}`, conversationType: 'GROUP', conversationId: ROOM,
      requesterId: A, requesterRole: 'MEMBER', speakerLabel: 'MEMBER_1', text: '合成普通讨论', timestamp: 2, chatTriggered: true })
    await h.service.flushAll()
    assert.equal(live(h)[0]!.origin, 'EXPLICIT_SELF_PREFERENCE')
    assert.equal(live(h)[0]!.content, '我偏好回答简短一点')
  } finally { h.close() }
})
test('revision-fence-preserves-fresh-evidence-and-unrelated-slots', async () => {
  const h = harness([], false, async () => automaticPreference())
  try {
    h.service.tryHandleRequesterPreference(request('以后回答专业一点'))
    for (let i = 0; i < 3; i += 1) h.service.observeHumanMessage({
      messageId: `synthetic-fresh-${++serial}`, conversationType: 'GROUP', conversationId: ROOM, requesterId: A,
      requesterRole: 'MEMBER', speakerLabel: 'MEMBER_1', text: '我偏好回答详细一点', timestamp: i, chatTriggered: true,
    })
    await h.service.flushAll()
    assert.equal(live(h).length, 2)
    assert(live(h).some((x) => x.memorySlot === 'DEFAULT_RESPONSE_DETAIL' && x.origin === 'AUTOMATIC'))
    assert(live(h).some((x) => x.memorySlot === 'DEFAULT_RESPONSE_TONE' && x.origin === 'EXPLICIT_SELF_PREFERENCE'))
  } finally { h.close() }
})
for (const requesterRole of ['MEMBER', 'OWNER'] as const) {
  test(`cross-room-pending-fence-follows-${requesterRole}-personal-scope`, async () => {
    let release!: (value: string) => void
    const deferred = new Promise<string>((resolve) => { release = resolve })
    const h = harness([], false, () => deferred)
    const requesterId = requesterRole === 'OWNER' ? OWNER : A
    try {
      for (let i = 0; i < 3; i += 1) h.service.observeHumanMessage({
        messageId: `synthetic-cross-room-${++serial}`, conversationType: 'GROUP', conversationId: ROOM, requesterId,
        requesterRole, speakerLabel: 'SPEAKER_1', text: '我偏好回答详细一点', timestamp: i, chatTriggered: true,
      })
      h.service.tryHandleRequesterPreference(request('以后回答简短一点', { conversationId: OTHER_ROOM, requesterId, requesterRole }))
      release(automaticPreference().replace('"MEMBER"', `"${requesterRole}"`))
      await h.service.flushAll()
      const current = h.service.inspectRequesterMemory(request('', { requesterId, requesterRole }))
      assert.equal(current.items[0]!.content, requesterRole === 'OWNER' ? '我偏好回答简短一点' : '我偏好回答详细一点')
    } finally { release('[]'); h.close() }
  })
}
test('old-automatic-address-evidence-cannot-undo-address-clear', async () => {
  let release!: (value: string) => void
  const deferred = new Promise<string>((resolve) => { release = resolve })
  const h = harness([], false, () => deferred)
  try {
    h.service.tryHandleSelfAddressPreference(request('以后叫我小蓝'))
    for (let i = 0; i < 3; i += 1) h.service.observeHumanMessage({
      messageId: `synthetic-old-address-${++serial}`, conversationType: 'GROUP', conversationId: ROOM, requesterId: A,
      requesterRole: 'MEMBER', speakerLabel: 'MEMBER_1', text: '以后叫我小蓝', timestamp: i, chatTriggered: true,
    })
    h.service.tryHandleRequesterPreference(request('取消我的称呼'))
    release(automaticPreference('小蓝', 'ADDRESS_PREFERENCE'))
    await h.service.flushAll()
    assert.equal(h.service.inspectRequesterMemory(request('')).items.length, 0)
    assert(h.logs.some((line) => line.includes('STALE_PRESENTATION_PREFERENCE_EVIDENCE')))
  } finally { release('[]'); h.close() }
})
test('unslotted-old-style-candidate-cannot-override-new-explicit-preference', async () => {
  let release!: (value: string) => void
  const deferred = new Promise<string>((resolve) => { release = resolve })
  const h = harness([], false, () => deferred)
  try {
    await silence(async () => {
      const p = production(h)
      for (const text of ['我偏好回答详细一点', '合成讨论一', '合成讨论二']) await p.agent.complete(agentRequest(text))
      await p.agent.complete(agentRequest('以后回答简短一点'))
      release(automaticPreference().replace(',"memorySlot":"DEFAULT_RESPONSE_DETAIL"', ''))
      await h.service.flushAll()
      assert.equal(live(h).length, 1)
      assert.equal(live(h)[0]!.origin, 'EXPLICIT_SELF_PREFERENCE')
      await p.agent.complete(agentRequest('请说明合成示例'))
      assert.equal(p.contexts.at(-1)!.memberInteractionProfile?.responseDepth, 'SHORT')
      assert(h.logs.some((line) => line.includes('STALE_PRESENTATION_PREFERENCE_EVIDENCE')))
    })
  } finally { release('[]'); h.close() }
})
test('b1-source-explanation-follows-preference-evidence-and-owner-update', () => {
  assert.equal(memoryInspectionSourceClass({ origin: 'EXPLICIT_SELF_PREFERENCE', evidenceType: 'EXPLICIT_PREFERENCE' }), 'SELF_PREFERENCE_SET')
  assert.equal(memoryInspectionSourceClass({ origin: 'EXPLICIT_SELF_PREFERENCE', evidenceType: 'EXPLICIT_OWNER_COMMAND' }), 'EXPLICITLY_SAVED')
  assert.equal(memoryInspectionSourceClass({ origin: 'EXPLICIT_SELF_PREFERENCE' }), 'LEGACY_UNKNOWN')
})

async function main() {
  let failures = 0
  for (const [name, run] of cases) {
    try { await run(); console.log(`[REQUESTER_PREFERENCE_CASE] name=${name} result=PASS`) }
    catch (error) { failures += 1; console.error(`[REQUESTER_PREFERENCE_CASE] name=${name} result=FAIL error=${error instanceof Error ? error.message : String(error)}`) }
  }
  console.log(`[REQUESTER_PREFERENCE_TEST_SUMMARY] cases=${cases.length} failures=${failures}`)
  if (failures > 0) process.exitCode = 1
}
void main()
