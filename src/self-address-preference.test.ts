/**
 * Deterministic requester-local ADDRESS_PREFERENCE fast-path regression tests.
 *
 * These cases exercise parser, safety, MemoryService, MemoryStore, production
 * ingress ordering, restart retrieval and the existing presentation boundary.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatService, buildSystemPrompt, buildUserPrompt, type ChatRequestContext } from './chat.js'
import { preferredAddressNameFromMemory } from './requester-profile.js'
import type { GroupMessage } from './context.js'
import { MENTION_SEPARATOR } from './canonical-user-text.js'
import { deriveMemberInteractionProfile } from './member-interaction-profile.js'
import { MemoryExtractor } from './memory-extractor.js'
import { MemoryService, memberScopeId } from './memory-service.js'
import { MemoryStore } from './memory-store.js'
import { ProductionChatAgent } from './production-agent-receiver.js'
import { YEYE_REPLY_SIGNATURE } from './chat-renderer.js'
import {
  parseSelfAddressPreference,
  normalizeStoredSelfAddressPreference,
  SELF_ADDRESS_PREFERENCE_REJECT_REPLY,
} from './self-address-preference.js'
import type { ExplicitMemoryRequest } from './memory-service.js'
import type { AgentRequest } from './agent-adapter.js'

function check(condition: unknown, message: string): asserts condition {
  assert.equal(Boolean(condition), true, message)
}

const ROOM = 'self-address-preference@chatroom'
const MEMBER_A = 'requester-a'
const MEMBER_B = 'requester-b'

const TRUSTED_FRAMING = {
  mentionState: 'MENTIONED' as const,
  botMentionSpanTrust: 'VALID' as const,
  botMentionSpanCount: 1,
  userContentSpanTrust: 'VALID' as const,
}

interface Harness {
  directory: string
  filePath: string
  service: MemoryService
  store: MemoryStore
  logs: string[]
  mutateCalls: number
  extractorCalls: number
  dispose(): void
}

function createHarness(extractorResponse = '[]'): Harness {
  const directory = mkdtempSync(join(tmpdir(), 'wechat-self-address-'))
  const filePath = join(directory, 'memory.json')
  let mutateCalls = 0
  let extractorCalls = 0
  let now = 1_700_000_000_000
  const logs: string[] = []
  const store = new MemoryStore({ filePath, log: () => undefined, pathSource: 'TEST' })
  const service = new MemoryService({
    store,
    extractor: new MemoryExtractor(async () => {
      extractorCalls += 1
      return extractorResponse
    }),
    mutate: async () => {
      mutateCalls += 1
      return '{"operation":"NONE"}'
    },
    now: () => {
      now += 1_000
      return now
    },
    idFactory: (() => {
      let id = 0
      return () => `self-address-${++id}`
    })(),
    log: (line) => logs.push(line),
    enableTimer: false,
  })
  return {
    directory,
    filePath,
    service,
    store,
    logs,
    get mutateCalls() { return mutateCalls },
    get extractorCalls() { return extractorCalls },
    dispose: () => {
      service.close()
      rmSync(directory, { recursive: true, force: true })
    },
  }
}

function request(
  requesterId: string,
  requesterRole: 'OWNER' | 'MEMBER',
  question: string,
  overrides: Partial<ExplicitMemoryRequest> = {},
): ExplicitMemoryRequest {
  return {
    conversationType: 'GROUP',
    conversationId: ROOM,
    requesterId,
    requesterRole,
    question,
    ...TRUSTED_FRAMING,
    ...overrides,
  }
}

function readPersonal(store: MemoryStore, scopeType: 'OWNER' | 'MEMBER' | 'GROUP', scopeId: string) {
  const effectiveScopeId = scopeType === 'MEMBER' ? memberScopeId(ROOM, scopeId) : scopeId
  return store.retrieve([{ scopeType, scopeId: effectiveScopeId, visibility: 'SHARED' }], 20)
}

async function feedAutomaticMessages(harness: Harness, messages: readonly string[]): Promise<void> {
  for (let index = 0; index < messages.length; index += 1) {
    harness.service.observeHumanMessage({
      messageId: `self-address-auto-${index}`,
      conversationType: 'GROUP',
      conversationId: ROOM,
      requesterId: MEMBER_A,
      requesterRole: 'MEMBER',
      speakerLabel: 'MEMBER_1',
      text: messages[index] ?? '',
      timestamp: 1_700_000_000_000 + index,
      chatTriggered: index === messages.length - 1,
    })
  }
  await harness.service.flushAll()
}

async function testParserAndSafetyBoundary(): Promise<void> {
  const accepted: Array<[string, string]> = [
    ['记住我叫张三', '张三'],
    ['记住以后叫我张三', '张三'],
    ['你以后叫我张三', '张三'],
    ['以后叫我公主', '公主'],
    ['以后喊我饭团', '饭团'],
    ['以后称呼我狗蛋。', '狗蛋'],
    ['你可以叫我老王', '老王'],
    ['你叫我宝宝就行', '宝宝'],
    ['叫我女王就行', '女王'],
  ]
  for (const [text, nickname] of accepted) {
    assert.deepEqual(parseSelfAddressPreference(text), { outcome: 'MATCH', nickname })
  }

  for (const text of [
    '他叫公主',
    '你觉得公主这个称呼怎么样',
    '公主这个角色怎么样',
    '以后叫张三公主',
    '我叫张三',
    '我是张三',
    '我的名字是张三',
    '张三让我叫他公主',
    '大家都叫我公主',
    '把这个群叫公主',
    '以后你叫公主',
  ]) {
    assert.deepEqual(parseSelfAddressPreference(text), { outcome: 'MISS' }, text)
  }

  for (const text of [
    '以后叫我',
    '叫我！！！',
    '以后叫我公主\n同学',
    '以后叫我https://example.com',
    '以后叫我@小王',
    `以后叫我${'一'.repeat(17)}`,
    '以后叫我！！！',
  ]) {
    const parsed = parseSelfAddressPreference(text)
    check(parsed.outcome === 'REJECT', `malformed address phrase was not rejected: ${text}`)
  }

  for (const nickname of ['老婆', '老公', '宝宝', '主人', '女王', '公主', '饭团', '老王']) {
    assert.deepEqual(parseSelfAddressPreference(`以后叫我${nickname}`), { outcome: 'MATCH', nickname })
  }
  for (const text of ['以后叫我鸡巴', '以后叫我性交', '以后叫我色情服务']) {
    const parsed = parseSelfAddressPreference(text)
    assert.deepEqual(parsed, { outcome: 'REJECT', reason: 'EXPLICIT_SEXUAL_CONTENT' })
  }
}

async function testMemberAndOwnerWriteWithoutLLM(): Promise<void> {
  const memberRequests = [
    '以后叫我张三',
    '以后喊我张三',
    '记住我叫张三',
    '记住以后叫我张三',
    '你以后叫我张三',
  ]
  for (const phrase of memberRequests) {
    const harness = createHarness()
    try {
      const result = harness.service.tryHandleSelfAddressPreference(
        request(MEMBER_A, 'MEMBER', phrase),
      )
      assert.deepEqual(result, { handled: true, reply: '好，以后叫你张三。' })
      const records = readPersonal(harness.store, 'MEMBER', MEMBER_A)
      check(records.length === 1 && records[0]?.content === '张三' && records[0]?.kind === 'ADDRESS_PREFERENCE' &&
        records[0]?.subject === 'CURRENT_REQUESTER' && records[0]?.origin === 'EXPLICIT_SELF_ADDRESS',
      `MEMBER did not persist the explicit address for ${phrase}`)
      check(harness.mutateCalls === 0, `MEMBER fast path invoked mutation LLM for ${phrase}`)
      check(harness.extractorCalls === 0, `MEMBER fast path invoked automatic extractor for ${phrase}`)
    } finally {
      harness.dispose()
    }
  }

  const ownerHarness = createHarness()
  try {
    const result = ownerHarness.service.tryHandleSelfAddressPreference(request('owner-requester', 'OWNER', '以后叫我公主'))
    assert.deepEqual(result, { handled: true, reply: '好，以后叫你公主。' })
    check(readPersonal(ownerHarness.store, 'OWNER', 'owner-requester')[0]?.content === '公主', 'OWNER address preference behavior changed')
  } finally {
    ownerHarness.dispose()
  }
}

async function testUpsertIsolationAndRetrieval(): Promise<void> {
  const harness = createHarness()
  try {
    const firstA = harness.service.tryHandleSelfAddressPreference(request(MEMBER_A, 'MEMBER', '以后叫我辞老师'))
    const firstB = harness.service.tryHandleSelfAddressPreference(request(MEMBER_B, 'MEMBER', '以后叫我老板'))
    const secondA = harness.service.tryHandleSelfAddressPreference(request(MEMBER_A, 'MEMBER', '以后叫我辞老师'))
    assert.equal(firstA.reply, '好，以后叫你辞老师。')
    assert.equal(firstB.reply, '好，以后叫你老板。')
    assert.equal(secondA.reply, '好，以后叫你辞老师。')

    const recordsA = readPersonal(harness.store, 'MEMBER', MEMBER_A)
    const recordsB = readPersonal(harness.store, 'MEMBER', MEMBER_B)
    check(recordsA.length === 1 && recordsA[0]?.content === '辞老师', 'A address preference was not upserted')
    check(recordsB.length === 1 && recordsB[0]?.content === '老板', 'B address preference changed or was lost')
    check(readPersonal(harness.store, 'GROUP', ROOM).length === 0, 'address preference escalated to GROUP')

    const retrievedA = await harness.service.retrieveForChat({
      conversationType: 'GROUP',
      conversationId: ROOM,
      requesterId: MEMBER_A,
      requesterRole: 'MEMBER',
      question: '我是谁',
    })
    const retrievedB = await harness.service.retrieveForChat({
      conversationType: 'GROUP',
      conversationId: ROOM,
      requesterId: MEMBER_B,
      requesterRole: 'MEMBER',
      question: '我是谁',
    })
    check(retrievedA.length === 1 && retrievedA[0]?.content === '辞老师', 'A could not retrieve its address preference')
    check(retrievedB.length === 1 && retrievedB[0]?.content === '老板', 'B could not retrieve its address preference')
    check(harness.store.recordCount === 2, 'requester-local upsert did not leave one live value per requester')

    const profile = deriveMemberInteractionProfile({
      authorizedPersonalMemory: retrievedA,
      recentRequesterActiveContext: [],
    })
    assert.equal(profile.addressFrequency, 'NORMAL')
    const prompt = buildUserPrompt([], {
      senderId: 'sender-a',
      senderName: 'MEMBER_1',
      publicDisplayName: '泽',
      text: '我是谁',
      timestamp: 1,
    }, {
      botDisplayName: '椰椰',
      mention: 'MENTIONED',
      requesterRole: 'MEMBER',
      ownerConfigured: false,
      conversationType: 'GROUP',
      currentSpeakerLabel: 'MEMBER_1',
      memory: retrievedA,
      requesterRuntime: {
        conversationType: 'GROUP',
        conversationId: ROOM,
        requesterId: MEMBER_A,
        requesterSource: 'Signature',
        speakerLabel: 'MEMBER_1',
        publicDisplayName: '泽',
        publicDisplayNameSource: 'ROOM_DATA',
        preferredAddressName: '辞老师',
        preferredAddressSource: 'MEMORY_SELF_DECLARED',
      },
    })
    check(prompt.includes('identityToken=MEMBER_1'), 'current requester identity token was not rendered')
    check(prompt.includes('observedDisplayName="泽"'), 'observed group display name was not preserved')
    check(prompt.includes('preferredAddressName="辞老师"'), 'preferred address was not attached to the requester profile')
    check(prompt.includes('sameSubjectBinding=true'), 'observed and preferred names were not explicitly bound to one subject')
    check(prompt.includes('preferredFormOfAddress="辞老师"'), 'personal memory lost its address-preference subject')
    check(buildSystemPrompt('椰椰').includes('优先用该首选称呼'), 'system prompt stopped prioritizing the preferred address')
    check(!prompt.includes('老板'), 'B address preference leaked into A final prompt')
    check(!prompt.includes(MEMBER_A), 'raw requester id entered the profile prompt')

    const renamedPrompt = buildUserPrompt([], {
      senderId: 'sender-a',
      senderName: 'MEMBER_1',
      publicDisplayName: '我累同雷丸',
      text: '早上好',
      timestamp: 2,
    }, {
      botDisplayName: '椰椰',
      mention: 'MENTIONED',
      requesterRole: 'MEMBER',
      ownerConfigured: false,
      conversationType: 'GROUP',
      currentSpeakerLabel: 'MEMBER_1',
      memory: retrievedA,
      requesterRuntime: {
        conversationType: 'GROUP',
        conversationId: ROOM,
        requesterId: MEMBER_A,
        requesterSource: 'Signature',
        speakerLabel: 'MEMBER_1',
        publicDisplayName: '我累同雷丸',
        publicDisplayNameSource: 'ROOM_DATA',
        preferredAddressName: '辞老师',
        preferredAddressSource: 'MEMORY_SELF_DECLARED',
      },
    })
    check(renamedPrompt.includes('observedDisplayName="我累同雷丸"'), 'an observed name update changed stable requester identity')
    check(renamedPrompt.includes('preferredAddressName="辞老师"'), 'an observed name update detached the preferred address')
    check(renamedPrompt.includes('preferredFormOfAddress="辞老师"'), 'an observed name update overrode the preferred form of address')
    check(recordsA[0]?.content === '辞老师', 'an observed name update changed the stored address preference')

    const namelessPrompt = buildUserPrompt([], {
      senderId: 'sender-a', senderName: 'MEMBER_1', publicDisplayName: null, text: '早上好', timestamp: 3,
    }, {
      botDisplayName: '椰椰', mention: 'MENTIONED', requesterRole: 'MEMBER', ownerConfigured: false,
      conversationType: 'GROUP', currentSpeakerLabel: 'MEMBER_1', memory: retrievedA,
      requesterRuntime: {
        conversationType: 'GROUP', conversationId: ROOM, requesterId: MEMBER_A, requesterSource: 'Signature',
        speakerLabel: 'MEMBER_1', publicDisplayName: null, publicDisplayNameSource: 'NONE',
        preferredAddressName: '辞老师', preferredAddressSource: 'MEMORY_SELF_DECLARED',
      },
    })
    check(namelessPrompt.includes('observedDisplayName=null'), 'missing display name degraded requester identity')
    check(namelessPrompt.includes('preferredAddressName="辞老师"'), 'missing display name hid the preferred address')

    const observedOnlyPrompt = buildUserPrompt([], {
      senderId: 'sender-a', senderName: 'MEMBER_1', publicDisplayName: '小耳朵', text: '早上好', timestamp: 4,
    }, {
      botDisplayName: '椰椰', mention: 'MENTIONED', requesterRole: 'MEMBER', ownerConfigured: false,
      conversationType: 'GROUP', currentSpeakerLabel: 'MEMBER_1',
    })
    check(observedOnlyPrompt.includes('observedDisplayName="小耳朵"'), 'the observed display name was lost without preferred-address Memory')
    check(observedOnlyPrompt.includes('preferredAddressName=null'), 'missing preferred address was inferred')
    check(observedOnlyPrompt.includes('preferredFormOfAddress="小耳朵"'), 'observed name was not usable as the fallback form of address')

    const conflictingLegacyPrompt = buildUserPrompt([], {
      senderId: 'sender-a', senderName: 'MEMBER_1', text: '早上好', timestamp: 5,
    }, {
      botDisplayName: '椰椰', mention: 'MENTIONED', requesterRole: 'MEMBER', ownerConfigured: false,
      conversationType: 'GROUP', currentSpeakerLabel: 'MEMBER_1',
      memory: [
        { scope: 'PERSONAL', kind: 'ADDRESS_PREFERENCE', content: '咪宝' },
        { scope: 'PERSONAL', kind: 'ADDRESS_PREFERENCE', content: '泽' },
      ],
    })
    check(conflictingLegacyPrompt.includes('preferredAddressName=null'), 'conflicting legacy names were bound as preferred address')
    check(!conflictingLegacyPrompt.includes('咪宝') && !conflictingLegacyPrompt.includes('泽'), 'conflicting legacy aliases leaked into the requester profile')
  } finally {
    harness.dispose()
  }
}

async function testLegacyNormalizationAndThirdPartyAliasRejection(): Promise<void> {
  for (const legacy of [
    '咪宝',
    '以后叫我咪宝',
    '叫我咪宝',
    '昵称咪宝',
    '我的昵称是咪宝',
    '记住我叫咪宝',
    '喜欢叫咪宝',
  ]) {
    assert.equal(normalizeStoredSelfAddressPreference(legacy), '咪宝', `legacy preferred address was not normalized: ${legacy}`)
  }
  for (const plainIntroduction of ['我叫张三', '我是张三', '我的名字是张三']) {
    assert.equal(normalizeStoredSelfAddressPreference(plainIntroduction), null, `plain self introduction became a stored preferred address: ${plainIntroduction}`)
  }
  for (const ambiguous of [
    '我朋友叫我咪宝',
    '朋友叫咪宝',
    '小耳朵其实叫咪宝',
    '昵称是咪宝和小耳朵',
  ]) {
    assert.equal(normalizeStoredSelfAddressPreference(ambiguous), null, `ambiguous third-party name was bound: ${ambiguous}`)
  }

  const harness = createHarness()
  try {
    const friend = harness.service.tryHandleSelfAddressPreference(
      request(MEMBER_A, 'MEMBER', '我朋友叫咪宝'),
    )
    const memberAlias = harness.service.tryHandleSelfAddressPreference(
      request(MEMBER_B, 'MEMBER', '小耳朵其实叫咪宝'),
    )
    assert.deepEqual(friend, { handled: false, reply: '' })
    assert.deepEqual(memberAlias, { handled: false, reply: '' })
    assert.equal(harness.store.recordCount, 0, 'a third-party alias statement wrote requester preferred-address memory')
  } finally {
    harness.dispose()
  }
}

async function testPlainSelfIntroductionCannotBecomeAddressPreference(): Promise<void> {
  const selfFactHarness = createHarness(JSON.stringify([{
    scope: 'MEMBER',
    subject: 'CURRENT_REQUESTER',
    kind: 'SELF_FACT',
    content: '我叫张三',
    evidenceType: 'EXPLICIT_SELF_STATEMENT',
    evidence: ['M1'],
  }]))
  try {
    await feedAutomaticMessages(selfFactHarness, ['我叫张三', '今天聊点别的', '刚才说到工作'])
    const records = readPersonal(selfFactHarness.store, 'MEMBER', MEMBER_A)
    assert.equal(records.length, 1, 'an explicit plain self fact was not retained')
    assert.equal(records[0]?.kind, 'SELF_FACT')
    assert.equal(records[0]?.content, '我叫张三')
    assert.equal(records.some((record) => record.kind === 'ADDRESS_PREFERENCE'), false)
  } finally {
    selfFactHarness.dispose()
  }

  const invalidAddressCandidate = createHarness(JSON.stringify([{
    scope: 'MEMBER',
    subject: 'CURRENT_REQUESTER',
    kind: 'ADDRESS_PREFERENCE',
    content: '张三',
    evidenceType: 'EXPLICIT_PREFERENCE',
    evidence: ['M1', 'M2', 'M3'],
  }]))
  try {
    await feedAutomaticMessages(invalidAddressCandidate, ['我叫张三', '我是张三', '我的名字是张三'])
    assert.equal(invalidAddressCandidate.store.recordCount, 0, 'a plain self introduction created ADDRESS_PREFERENCE')
    check(
      invalidAddressCandidate.logs.some((line) => line.includes('reason=ADDRESS_PREFERENCE_NOT_SELF_DECLARED')),
      'plain self introductions were not rejected at the address-preference evidence gate',
    )
  } finally {
    invalidAddressCandidate.dispose()
  }
}

async function testSamePreferredNameStaysRequesterScoped(): Promise<void> {
  const harness = createHarness()
  try {
    const a = harness.service.tryHandleSelfAddressPreference(request(MEMBER_A, 'MEMBER', '以后叫我宝宝'))
    const b = harness.service.tryHandleSelfAddressPreference(request(MEMBER_B, 'MEMBER', '以后叫我宝宝'))
    assert.equal(a.reply, '好，以后叫你宝宝。')
    assert.equal(b.reply, '好，以后叫你宝宝。')
    const recordsA = readPersonal(harness.store, 'MEMBER', MEMBER_A)
    const recordsB = readPersonal(harness.store, 'MEMBER', MEMBER_B)
    assert.equal(recordsA.length, 1)
    assert.equal(recordsB.length, 1)
    assert.equal(recordsA[0]?.content, '宝宝')
    assert.equal(recordsB[0]?.content, '宝宝')
    assert.notEqual(recordsA[0]?.scopeId, recordsB[0]?.scopeId)

    const otherRoom = 'other-room@chatroom'
    const otherRoomWrite = harness.service.tryHandleSelfAddressPreference(
      request(MEMBER_A, 'MEMBER', '记住我叫隔壁小张', { conversationId: otherRoom }),
    )
    assert.deepEqual(otherRoomWrite, { handled: true, reply: '好，以后叫你隔壁小张。' })
    const roomARead = await harness.service.retrieveForChat({
      conversationType: 'GROUP', conversationId: ROOM, requesterId: MEMBER_A, requesterRole: 'MEMBER', question: '怎么称呼我',
    })
    const roomBRead = await harness.service.retrieveForChat({
      conversationType: 'GROUP', conversationId: otherRoom, requesterId: MEMBER_A, requesterRole: 'MEMBER', question: '怎么称呼我',
    })
    assert.equal(roomARead[0]?.content, '宝宝', 'a different conversation tuple replaced the current requester preference')
    assert.equal(roomBRead[0]?.content, '隔壁小张', 'a different conversation tuple did not retain its own preference')
  } finally {
    harness.dispose()
  }
}

async function testRejectsAndPreservesOtherMemoryBoundaries(): Promise<void> {
  const harness = createHarness()
  try {
    for (const text of [
      '以后叫张三公主',
      '把 B 的称呼改成公主',
      '以后这个群叫公主',
      '以后你叫公主',
    ]) {
      const result = harness.service.tryHandleSelfAddressPreference(request(MEMBER_A, 'MEMBER', text))
      assert.deepEqual(result, { handled: false, reply: '' }, text)
    }

    const noMention = harness.service.tryHandleSelfAddressPreference(request(
      MEMBER_A,
      'MEMBER',
      '以后叫我公主',
      {
        mentionState: 'NOT_MENTIONED',
        botMentionSpanTrust: 'VALID',
        botMentionSpanCount: 0,
      },
    ))
    assert.deepEqual(noMention, { handled: false, reply: '' })
    const direct = harness.service.tryHandleSelfAddressPreference({
      ...request(MEMBER_A, 'MEMBER', '以后叫我公主'),
      conversationType: 'DIRECT',
    })
    assert.deepEqual(direct, { handled: false, reply: '' })

    const unsafe = harness.service.tryHandleSelfAddressPreference(request(MEMBER_A, 'MEMBER', '以后叫我鸡巴'))
    assert.deepEqual(unsafe, { handled: true, reply: SELF_ADDRESS_PREFERENCE_REJECT_REPLY })
    const malformed = harness.service.tryHandleSelfAddressPreference(request(MEMBER_A, 'MEMBER', '以后叫我'))
    assert.deepEqual(malformed, { handled: true, reply: SELF_ADDRESS_PREFERENCE_REJECT_REPLY })
    check(harness.store.recordCount === 0, 'rejected address input wrote a memory')

    const ownerOnly = await harness.service.tryHandleExplicit(request(
      MEMBER_A,
      'MEMBER',
      '记住我叫公主',
    ))
    assert.deepEqual(ownerOnly, { handled: false, reply: '' })
    check(harness.mutateCalls === 0, 'member explicit memory still reached the owner-only mutation provider')

    const address = harness.service.tryHandleSelfAddressPreference(request(MEMBER_A, 'MEMBER', '以后叫我主人'))
    assert.deepEqual(address, { handled: true, reply: '好，以后叫你主人。' })
    const record = readPersonal(harness.store, 'MEMBER', MEMBER_A)[0]
    check(record?.kind === 'ADDRESS_PREFERENCE' && record.subject === 'CURRENT_REQUESTER', '主人 changed Assistant identity semantics')
    check(readPersonal(harness.store, 'GROUP', ROOM).length === 0, 'self address path wrote GROUP memory')
  } finally {
    harness.dispose()
  }
}

async function testPersistenceFailureIsTruthful(): Promise<void> {
  const harness = createHarness()
  try {
    rmSync(harness.filePath, { force: true })
    mkdirSync(harness.filePath)
    const result = harness.service.tryHandleSelfAddressPreference(request(MEMBER_A, 'MEMBER', '以后叫我公主'))
    assert.deepEqual(result, { handled: true, reply: '这条记忆没有保存成功。' })
    check(harness.store.recordCount === 0, 'failed persistence left a live in-memory preference')
  } finally {
    harness.dispose()
  }
}

async function testRestartAndProductionFastPath(): Promise<void> {
  const harness = createHarness()
  try {
    const written = harness.service.tryHandleSelfAddressPreference(request(MEMBER_A, 'MEMBER', '以后叫我饭团'))
    assert.equal(written.reply, '好，以后叫你饭团。')
    harness.service.close()

    const restartedStore = new MemoryStore({ filePath: harness.filePath, log: () => undefined, pathSource: 'TEST_RESTART' })
    const restarted = new MemoryService({
      store: restartedStore,
      extractor: new MemoryExtractor(async () => '[]'),
      mutate: async () => '{"operation":"NONE"}',
      log: () => undefined,
      enableTimer: false,
    })
    const retrieved = await restarted.retrieveForChat({
      conversationType: 'GROUP',
      conversationId: ROOM,
      requesterId: MEMBER_A,
      requesterRole: 'MEMBER',
      question: '怎么称呼我',
    })
    check(retrieved.length === 1 && retrieved[0]?.content === '饭团', 'restart retrieval lost address preference')
    const persisted = JSON.parse(readFileSync(harness.filePath, 'utf8')) as { records: Array<{ scopeType: string; scopeId: string; content: string }> }
    check(persisted.records.some((record) => record.scopeType === 'MEMBER' && record.scopeId === memberScopeId(ROOM, MEMBER_A) && record.content === '饭团'), 'address preference was not persisted in MEMBER scope')
    restarted.close()

    const productionHarness = createHarness()
    try {
      const agent = new ProductionChatAgent(new ChatService('https://provider.invalid/v1', 'test-key', 'test-model'), {
        memory: productionHarness.service,
      })
      const rawText = `@椰椰${MENTION_SEPARATOR}记住我叫张三`
      const botMentionLength = `@椰椰${MENTION_SEPARATOR}`.length
      const result = await agent.complete({
        conversationKey: ROOM,
        messageId: 'production-self-address-1',
        conversationType: 'GROUP',
        conversationId: ROOM,
        senderId: 'sender-a',
        requesterId: MEMBER_A,
        requesterSource: 'WIRE_REQUESTER',
        requesterRole: 'MEMBER',
        ownerConfigured: false,
        ownerDisplayName: null,
        publicDisplayName: 'Owner',
        senderName: 'Owner',
        text: '记住我叫张三',
        rawText,
        timestamp: 1,
        mentionState: 'MENTIONED',
        explicitlyAddressed: true,
        activationSource: 'NATIVE_MENTION',
        botMentionSpans: {
          trust: 'VALID',
          spans: [{ start: 0, length: botMentionLength }],
        },
        userContentSpan: {
          trust: 'VALID',
          span: { start: 0, length: rawText.length },
        },
        metadata: { rawMessageType: 1 },
      } satisfies AgentRequest)
      assert.equal(result, `好，以后叫你张三。${YEYE_REPLY_SIGNATURE}`)
      check(productionHarness.mutateCalls === 0, 'production fast path invoked the explicit mutation LLM')
      check(productionHarness.extractorCalls === 0, 'production fast path invoked the automatic extractor')
      const memberRecord = readPersonal(productionHarness.store, 'MEMBER', MEMBER_A)[0]
      check(memberRecord?.content === '张三' && memberRecord.scopeType === 'MEMBER', 'the public name Owner changed the MEMBER memory scope')
      check(memberRecord.scopeId === memberScopeId(ROOM, MEMBER_A), 'the public name Owner changed the requester identity key')
    } finally {
      productionHarness.dispose()
    }
  } finally {
    harness.dispose()
  }
}

async function testRequesterProfileDiagnosticContainsOnlyTokensAndPresence(): Promise<void> {
  const harness = createHarness()
  try {
    harness.service.tryHandleSelfAddressPreference(request(MEMBER_A, 'MEMBER', '以后叫我咪宝'))
    let finalRequest: ChatRequestContext | undefined
    const chat = {
      reply: async (_context: GroupMessage[], _question: GroupMessage, current: ChatRequestContext) => {
        finalRequest = current
        return '咪宝，早上好。'
      },
    } as unknown as ChatService
    const agent = new ProductionChatAgent(chat, { memory: harness.service })
    const rawText = '@椰椰 早上好'
    const profileLogs: string[] = []
    const originalLog = console.log
    console.log = (...values: unknown[]): void => { profileLogs.push(values.map(String).join(' ')) }
    try {
      await agent.complete({
        conversationKey: `group:${ROOM}`,
        messageId: 'requester-profile-turn',
        conversationType: 'GROUP',
        conversationId: ROOM,
        senderId: MEMBER_A,
        requesterId: MEMBER_A,
        requesterSource: 'Signature',
        requesterRole: 'MEMBER',
        ownerConfigured: false,
        ownerDisplayName: null,
        publicDisplayName: '小耳朵',
        publicDisplayNameSource: 'ROOM_DATA',
        senderName: null,
        text: '早上好',
        rawText,
        timestamp: 1,
        mentionState: 'MENTIONED',
        explicitlyAddressed: true,
        activationSource: 'NATIVE_MENTION',
        botMentionSpans: { trust: 'VALID', spans: [{ start: 0, length: '@椰椰'.length }] },
        userContentSpan: { trust: 'VALID', span: { start: 0, length: rawText.length } },
        metadata: { rawMessageType: 1 },
      } satisfies AgentRequest)
    } finally {
      console.log = originalLog
    }

    const diagnostic = profileLogs.find((line) => line.includes('[REQUESTER_PROFILE]')) ?? ''
    assert(diagnostic.includes('requesterToken='))
    assert(diagnostic.includes('observedDisplayNamePresent=true'))
    assert(diagnostic.includes('preferredAddressPresent=true'))
    assert(diagnostic.includes('preferredAddressSource=MEMORY_SELF_DECLARED'))
    assert(diagnostic.includes('sameSubjectBinding=true'))
    assert(!diagnostic.includes(MEMBER_A) && !diagnostic.includes('小耳朵') && !diagnostic.includes('咪宝'))
    assert.equal(finalRequest?.requesterRuntime?.publicDisplayName, '小耳朵')
    assert.equal(finalRequest?.requesterRuntime?.preferredAddressName, '咪宝')
    assert.equal(finalRequest?.requesterRuntime?.preferredAddressSource, 'MEMORY_SELF_DECLARED')
  } finally {
    harness.dispose()
  }
}

async function testStructuredAddressFullRoundTripAndLegacyProtection(): Promise<void> {
  const validNicknames = ['小林', '小林同学', '小和', '和风', '张老师'] as const
  for (const nickname of validNicknames) {
    const harness = createHarness()
    try {
      // 1. Save via deterministic self-address fast path
      const saved = harness.service.tryHandleSelfAddressPreference(request(MEMBER_A, 'MEMBER', `以后叫我${nickname}`))
      assert.deepEqual(saved, { handled: true, reply: `好，以后叫你${nickname}。` }, `failed to save ${nickname}`)

      // 2. Read via retrieveForChat -> preferredAddressNameFromMemory & prompt rendering
      const retrieved = await harness.service.retrieveForChat({
        conversationType: 'GROUP',
        conversationId: ROOM,
        requesterId: MEMBER_A,
        requesterRole: 'MEMBER',
        question: '早上好',
      })
      assert.equal(preferredAddressNameFromMemory(retrieved), nickname, `preferredAddressNameFromMemory returned wrong value for ${nickname}`)

      const prompt = buildUserPrompt([], {
        senderId: MEMBER_A,
        senderName: 'MEMBER_1',
        publicDisplayName: '原始群名',
        text: '早上好',
        timestamp: 10,
      }, {
        botDisplayName: '椰椰',
        mention: 'MENTIONED',
        requesterRole: 'MEMBER',
        ownerConfigured: false,
        conversationType: 'GROUP',
        currentSpeakerLabel: 'MEMBER_1',
        memory: retrieved,
        requesterRuntime: {
          conversationType: 'GROUP',
          conversationId: ROOM,
          requesterId: MEMBER_A,
          requesterSource: 'Signature',
          speakerLabel: 'MEMBER_1',
          publicDisplayName: '原始群名',
          publicDisplayNameSource: 'ROOM_DATA',
          preferredAddressName: nickname,
          preferredAddressSource: 'MEMORY_SELF_DECLARED',
        },
      })
      assert.ok(prompt.includes(`preferredAddressName=${JSON.stringify(nickname)}`), `prompt did not bind ${nickname}`)
      assert.ok(prompt.includes(`preferredFormOfAddress=${JSON.stringify(nickname)}`), `prompt preferredFormOfAddress did not use ${nickname}`)

      // 3. Reload from disk (restart) and verify read + named clear
      const restartedStore = new MemoryStore({ filePath: harness.filePath, log: () => undefined, pathSource: 'TEST_RESTART' })
      const restartedService = new MemoryService({
        store: restartedStore,
        extractor: new MemoryExtractor(async () => '[]'),
        mutate: async () => '{"operation":"NONE"}',
        log: () => undefined,
        enableTimer: false,
      })
      try {
        const reloaded = await restartedService.retrieveForChat({
          conversationType: 'GROUP',
          conversationId: ROOM,
          requesterId: MEMBER_A,
          requesterRole: 'MEMBER',
          question: '早上好',
        })
        assert.equal(preferredAddressNameFromMemory(reloaded), nickname, `restarted read failed for ${nickname}`)

        // Other requester must NOT be affected when clearing MEMBER_A
        const otherSaved = restartedService.tryHandleSelfAddressPreference(request(MEMBER_B, 'MEMBER', '以后叫我小绿'))
        assert.equal(otherSaved.reply, '好，以后叫你小绿。')

        // Mismatched named clear must NOT clear
        const mismatch = restartedService.tryHandleRequesterPreference(request(MEMBER_A, 'MEMBER', '以后别叫我错误名字了'))
        assert.equal(mismatch.reply, '没有匹配当前自定义称呼，未作修改。')

        // Exact named clear succeeds
        const cleared = restartedService.tryHandleRequesterPreference(request(MEMBER_A, 'MEMBER', `以后别叫我${nickname}了`))
        assert.equal(cleared.reply, '已取消自定义称呼。', `named clear failed for ${nickname}`)
        const afterClear = await restartedService.retrieveForChat({
          conversationType: 'GROUP',
          conversationId: ROOM,
          requesterId: MEMBER_A,
          requesterRole: 'MEMBER',
          question: '早上好',
        })
        assert.equal(preferredAddressNameFromMemory(afterClear), null, `nickname remained after named clear: ${nickname}`)

        // Re-save and verify unnamed clear succeeds too
        assert.equal(
          restartedService.tryHandleSelfAddressPreference(request(MEMBER_A, 'MEMBER', `记住我叫${nickname}`)).reply,
          `好，以后叫你${nickname}。`,
        )
        const unnamedClear = restartedService.tryHandleRequesterPreference(request(MEMBER_A, 'MEMBER', '取消我的称呼'))
        assert.equal(unnamedClear.reply, '已取消自定义称呼。', `unnamed clear failed for ${nickname}`)
        assert.equal(readPersonal(restartedStore, 'MEMBER', MEMBER_A).length, 0, `record remained after unnamed clear for ${nickname}`)

        // MEMBER_B untouched
        assert.equal(readPersonal(restartedStore, 'MEMBER', MEMBER_B)[0]?.content, '小绿')
      } finally {
        restartedService.close()
      }
    } finally {
      harness.dispose()
    }
  }

  // Legacy ambiguous natural-language records remain conservatively unbound on read,
  // while the user can still explicitly clear their own authorized ADDRESS_PREFERENCE record.
  for (const ambiguous of ['我朋友叫咪宝', '昵称是咪宝和小耳朵']) {
    assert.equal(normalizeStoredSelfAddressPreference(ambiguous), null, `ambiguous legacy sample was bound: ${ambiguous}`)
    const harness = createHarness()
    try {
      const legacyId = 'legacy-ambiguous-addr-1'
      harness.store.add({
        memoryId: legacyId,
        scopeType: 'MEMBER',
        scopeId: memberScopeId(ROOM, MEMBER_A),
        content: ambiguous,
        contentHash: '',
        visibility: 'SHARED',
        origin: 'AUTOMATIC',
        kind: 'ADDRESS_PREFERENCE',
        subject: 'CURRENT_REQUESTER',
        sourceConversationType: 'GROUP',
        sourceConversationId: ROOM,
        sourceSenderId: MEMBER_A,
        createdAt: 1,
        updatedAt: 1,
        isDeleted: false,
      })
      const retrieved = await harness.service.retrieveForChat({
        conversationType: 'GROUP',
        conversationId: ROOM,
        requesterId: MEMBER_A,
        requesterRole: 'MEMBER',
        question: '早上好',
      })
      assert.equal(preferredAddressNameFromMemory(retrieved), null, `ambiguous legacy record leaked into preferred address: ${ambiguous}`)

      // Named clear must not match an unbound legacy alias
      assert.equal(
        harness.service.tryHandleRequesterPreference(request(MEMBER_A, 'MEMBER', '以后别叫我咪宝了')).reply,
        '没有匹配当前自定义称呼，未作修改。',
      )
      // Unnamed clear must still allow the requester to clean up their own stuck record
      assert.equal(
        harness.service.tryHandleRequesterPreference(request(MEMBER_A, 'MEMBER', '取消我的称呼')).reply,
        '已取消自定义称呼。',
      )
      assert.equal(readPersonal(harness.store, 'MEMBER', MEMBER_A).length, 0)
    } finally {
      harness.dispose()
    }
  }
}

async function main(): Promise<void> {
  const cases: Array<[string, () => Promise<void>]> = [
    ['parser-and-safety-boundary', testParserAndSafetyBoundary],
    ['member-and-owner-write-without-llm', testMemberAndOwnerWriteWithoutLLM],
    ['upsert-isolation-and-retrieval', testUpsertIsolationAndRetrieval],
    ['legacy-normalization-and-third-party-alias-rejection', testLegacyNormalizationAndThirdPartyAliasRejection],
    ['plain-self-introduction-cannot-become-address-preference', testPlainSelfIntroductionCannotBecomeAddressPreference],
    ['same-preferred-name-stays-requester-scoped', testSamePreferredNameStaysRequesterScoped],
    ['other-memory-boundaries', testRejectsAndPreservesOtherMemoryBoundaries],
    ['persistence-failure-truthfulness', testPersistenceFailureIsTruthful],
    ['restart-and-production-fast-path', testRestartAndProductionFastPath],
    ['requester-profile-diagnostic-is-token-only', testRequesterProfileDiagnosticContainsOnlyTokensAndPresence],
    ['structured-address-full-round-trip-and-legacy-protection', testStructuredAddressFullRoundTripAndLegacyProtection],
  ]
  let failures = 0
  for (const [name, run] of cases) {
    try {
      await run()
      console.log(`[SELF_ADDRESS_PREFERENCE_CASE] name=${name} result=PASS`)
    } catch (error) {
      failures += 1
      console.error(`[SELF_ADDRESS_PREFERENCE_CASE] name=${name} result=FAIL error=${error instanceof Error ? error.message : String(error)}`)
    }
  }
  console.log(`[SELF_ADDRESS_PREFERENCE_TEST_SUMMARY] cases=${cases.length} failures=${failures}`)
  if (failures > 0) process.exitCode = 1
}

void main()
