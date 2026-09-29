import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildProviderControlRepairSystemPrompt,
  buildRewriteSystemPrompt,
  buildSystemPrompt,
  ChatService,
  WEB_SEARCH_FAILURE_DISCLOSURE,
  WEB_SEARCH_GROUNDING_FAILURE_REPLY,
  type ChatRequestContext,
} from './chat.js'
import { GROUP_SOCIAL_OUTPUT_BUDGETS, GROUP_REPLY_SIGNATURE_RESERVE_CHARS } from './chat-renderer.js'
import { applyGroupRequesterAddress, resolveGroupRequesterAddress } from './group-requester-addressing.js'
import { createTrustedAssistantRuntimeFacts } from './assistant-identity.js'
import { MemoryExtractor } from './memory-extractor.js'
import { MemoryService, memberScopeId } from './memory-service.js'
import { MemoryStore } from './memory-store.js'
import { normalizeRawHookMessage } from './message-contract.js'
import { formatRequesterRuntimeFacts, type RequesterRuntimeContext } from './requester-runtime.js'

function raw(overrides: Record<string, unknown> = {}) {
  return {
    msgId: 'requester-runtime-1',
    type: 1,
    timestamp: 1_757_000_000_000,
    from: 'room-a@chatroom',
    wxid: 'shared-account',
    content: 'BODY_NAME_SHOULD_NOT_BE_USED',
    signature: 'member-x',
    conversationType: 'GROUP',
    conversationId: 'room-a@chatroom',
    senderId: 'member-x',
    requesterId: 'member-x',
    requesterSource: 'Signature',
    requesterRole: 'MEMBER',
    ownerConfigured: false,
    isMentioned: true,
    ...overrides,
  }
}

function runtime(overrides: Partial<RequesterRuntimeContext> = {}): RequesterRuntimeContext {
  return {
    conversationType: 'GROUP',
    conversationId: 'room-a@chatroom',
    requesterId: 'member-x',
    requesterSource: 'Signature',
    speakerLabel: 'MEMBER_1',
    publicDisplayName: 'DISPLAY_A',
    publicDisplayNameSource: 'ROOM_DATA',
    ...overrides,
  }
}

function testRuntimeSourceAndSpoofBoundary(): void {
  const normalized = normalizeRawHookMessage(raw({
    publicDisplayName: 'DISPLAY_A',
    publicDisplayNameSource: 'ROOM_DATA',
  }))
  assert.equal(normalized.status, 'VALID')
  assert.equal(normalized.message.requesterId, 'member-x')
  assert.equal(normalized.message.publicDisplayName, 'DISPLAY_A')
  assert.equal(normalized.message.publicDisplayNameSource, 'ROOM_DATA')

  const facts = formatRequesterRuntimeFacts(runtime())
  assert.match(facts, /CURRENT_GROUP_DISPLAY_NAME=DISPLAY_A/u)
  assert.match(facts, /CURRENT_GROUP_DISPLAY_NAME_SOURCE=ROOM_DATA/u)
  assert.match(facts, /CURRENT_DISPLAY_NAME_PRECEDENCE=ROOM_DATA>LOCAL_BINDING>LEGACY_RUNTIME>NONE/u)
  assert.match(facts, /DISPLAY_NAME_IS_NOT_AUTHORIZATION=true/u)
  assert.match(facts, /DISPLAY_NAME_IS_NOT_MEMORY_SCOPE_KEY=true/u)
  assert.doesNotMatch(facts, /BODY_NAME_SHOULD_NOT_BE_USED/u)
}

function testPromptAndRewriteKeepTheSameTrustedFacts(): void {
  const requester = runtime({
    requesterId: 'member-same-name',
    publicDisplayName: '小耳朵',
    preferredAddressName: '咪宝',
    preferredAddressSource: 'MEMORY_SELF_DECLARED',
  })
  const initial = buildSystemPrompt('椰椰', undefined, requester)
  const rewrite = buildRewriteSystemPrompt(createTrustedAssistantRuntimeFacts('椰椰'), requester)
  const providerRepair = buildProviderControlRepairSystemPrompt(requester)

  for (const prompt of [initial, rewrite, providerRepair]) {
    assert.match(prompt, /CURRENT_GROUP_DISPLAY_NAME=小耳朵/u)
    assert.match(prompt, /CURRENT_GROUP_DISPLAY_NAME_SOURCE=ROOM_DATA/u)
    assert.match(prompt, /DISPLAY_NAME_IS_NOT_AUTHORIZATION=true/u)
    assert.match(prompt, /PREFERRED_ADDRESS_NAME=咪宝/u)
    assert.match(prompt, /REQUESTER_NAMES_REFER_TO_SAME_SUBJECT=true/u)
  }
}

function testPreferredAddressSurvivesWithoutObservedDisplayName(): void {
  const facts = formatRequesterRuntimeFacts(runtime({
    publicDisplayName: null,
    publicDisplayNameSource: 'NONE',
    preferredAddressName: '咪宝',
    preferredAddressSource: 'MEMORY_SELF_DECLARED',
  }))
  assert.match(facts, /CURRENT_GROUP_DISPLAY_NAME=NONE/u)
  assert.match(facts, /PREFERRED_ADDRESS_NAME=咪宝/u)
  assert.match(facts, /PREFERRED_FORM_OF_ADDRESS=咪宝/u)
  assert.match(facts, /REQUESTER_NAMES_REFER_TO_SAME_SUBJECT=true/u)
  assert.doesNotMatch(facts, /member-x/u)
}

function makeRecord(scopeId: string, memoryId: string, content: string) {
  return {
    memoryId,
    scopeType: 'MEMBER' as const,
    scopeId,
    content,
    contentHash: '',
    visibility: 'SHARED' as const,
    origin: 'EXPLICIT_SELF_ADDRESS' as const,
    sourceConversationType: 'GROUP' as const,
    sourceConversationId: scopeId,
    sourceSenderId: null,
    createdAt: 1,
    updatedAt: 1,
    isDeleted: false,
  }
}

async function testMemberMemoryIsRoomAndRequesterScoped(): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'wechat-agent-requester-runtime-'))
  const store = new MemoryStore({ filePath: join(directory, 'memory.json'), pathSource: 'TEST', log: () => undefined })
  const service = new MemoryService({
    store,
    extractor: new MemoryExtractor(async () => '[]'),
    mutate: async () => '{"operation":"NONE"}',
    enableTimer: false,
    log: () => undefined,
  })
  try {
    assert.equal(store.add(makeRecord(memberScopeId('room-a', 'member-x'), 'a', 'room A / member X')), 'WRITTEN')
    assert.equal(store.add(makeRecord(memberScopeId('room-a', 'member-y'), 'b', 'room A / member Y')), 'WRITTEN')
    assert.equal(store.add(makeRecord(memberScopeId('room-b', 'member-x'), 'c', 'room B / member X')), 'WRITTEN')

    const roomAX = await service.retrieveForChat({
      conversationType: 'GROUP',
      conversationId: 'room-a',
      requesterId: 'member-x',
      requesterRole: 'MEMBER',
      question: '我之前说过什么',
    })
    assert.deepEqual(roomAX.map((item) => item.content), ['room A / member X'])

    const roomBX = await service.retrieveForChat({
      conversationType: 'GROUP',
      conversationId: 'room-b',
      requesterId: 'member-x',
      requesterRole: 'MEMBER',
      question: '我之前说过什么',
    })
    assert.deepEqual(roomBX.map((item) => item.content), ['room B / member X'])
  } finally {
    service.close()
    rmSync(directory, { recursive: true, force: true })
  }
}

function testNoDisplayFailsClosed(): void {
  const normalized = normalizeRawHookMessage(raw({
    publicDisplayName: null,
    publicDisplayNameSource: 'ROOM_DATA',
    content: 'BODY_NAME_SHOULD_NOT_BE_USED',
  }))
  assert.equal(normalized.status, 'VALID')
  assert.equal(normalized.message.publicDisplayName, null)
  assert.equal(normalized.message.publicDisplayNameSource, 'NONE')
  const facts = formatRequesterRuntimeFacts(runtime({ publicDisplayName: null, publicDisplayNameSource: 'NONE' }))
  assert.equal(facts, '')
  assert.doesNotMatch(facts, /BODY_NAME_SHOULD_NOT_BE_USED/u)
}

function chatRequest(overrides: Partial<ChatRequestContext> = {}): ChatRequestContext {
  return {
    botDisplayName: '椰椰',
    conversationType: 'GROUP',
    mention: 'MENTIONED',
    requesterRole: 'MEMBER',
    ownerConfigured: false,
    requesterRuntime: runtime({ publicDisplayName: '泽' }),
    ...overrides,
  }
}

async function replyWithProvider(
  answers: readonly string[],
  request: ChatRequestContext = chatRequest(),
): Promise<{ answer: string; calls: Array<{ system: string; user: string }> }> {
  const calls: Array<{ system: string; user: string }> = []
  const original = globalThis.fetch
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ content: string }> }
    calls.push({ system: body.messages[0]?.content ?? '', user: body.messages[1]?.content ?? '' })
    const content = answers[Math.min(calls.length - 1, answers.length - 1)]
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) }
  }) as unknown as typeof fetch
  try {
    const answer = await new ChatService('https://provider.invalid/v1', 'key', 'model').reply(
      [],
      { senderId: 'sender-secret', senderName: 'MEMBER_1', text: '@椰椰 椰椰在干嘛', timestamp: 1 },
      request,
      ['sender-secret', 'requester-secret', 'signature-secret'],
    )
    return { answer, calls }
  } finally {
    globalThis.fetch = original
  }
}

async function testGroupRequesterAddressing(): Promise<void> {
  const initial = await replyWithProvider(['我在群里待机。'])
  assert.equal(initial.answer, '我在群里待机。')
  assert.equal(initial.calls.length, 1)
  assert.match(initial.calls[0]!.system, /\[Current Group Requester Addressing\]/u)
  assert.match(initial.calls[0]!.system, /CURRENT_GROUP_DISPLAY_NAME=泽/u)
  assert.match(initial.calls[0]!.user, /CurrentBotMentioned=true/u)

  for (const natural of ['泽，我在群里待机。', '泽：我在群里待机。', '泽！我在群里待机。']) {
    assert.equal((await replyWithProvider([natural])).answer, natural)
  }
  assert.equal((await replyWithProvider(['@泽，我在群里待机。'])).answer, '泽，我在群里待机。')
  assert.equal((await replyWithProvider(['@泽 我在群里待机。'])).answer, '泽，我在群里待机。')
  assert.equal((await replyWithProvider(['我看泽也在群里。'])).answer, '我看泽也在群里。')
  assert.equal((await replyWithProvider(['我在群里待机。'], chatRequest({
    requesterRuntime: runtime({ publicDisplayName: null, publicDisplayNameSource: 'NONE' }),
  }))).answer, '我在群里待机。')
  assert.equal((await replyWithProvider(['我在群里待机。'], chatRequest({ mention: 'NOT_MENTIONED' }))).answer, '我在群里待机。')
  assert.equal((await replyWithProvider(['我在群里待机。'], chatRequest({ mention: 'NOT_MENTIONED', ownerAliasWake: true }))).answer, '我在群里待机。')
  const mentionedAliasWake = chatRequest({ mention: 'MENTIONED', ownerAliasWake: true })
  assert.equal(resolveGroupRequesterAddress(mentionedAliasWake), null)
  assert.equal((await replyWithProvider(['我在群里待机。'], mentionedAliasWake)).answer, '我在群里待机。')
  assert.equal((await replyWithProvider(['我在群里待机。'], chatRequest({ conversationType: 'DIRECT' }))).answer, '我在群里待机。')
  assert.equal((await replyWithProvider(['我在群里待机。'], chatRequest({ surface: 'OWNER_CHAT' }))).answer, '我在群里待机。')

  const request = chatRequest({ requesterRuntime: runtime({ requesterId: 'requester-secret', publicDisplayName: '泽' }) })
  assert.equal(resolveGroupRequesterAddress(request), '泽')
  assert.equal(request.requesterRole, 'MEMBER')
  assert.equal(request.requesterRuntime?.requesterId, 'requester-secret')
  assert.equal(memberScopeId('room-a', request.requesterRuntime!.requesterId), memberScopeId('room-a', 'requester-secret'))
  assert.equal(resolveGroupRequesterAddress(chatRequest({ requesterRuntime: runtime({ publicDisplayName: null }) })), null)
  assert.equal(applyGroupRequesterAddress('正文出现泽。', null).text, '正文出现泽。')
  for (const forbidden of ['MEMBER_1', 'CurrentSpeakerLabel', 'requester-secret', 'sender-secret', 'signature-secret']) {
    assert.doesNotMatch(initial.answer, new RegExp(forbidden, 'u'))
  }
  assert.doesNotMatch(initial.answer, /^@/u)
}

async function testRepairPathsKeepAddressing(): Promise<void> {
  const guard = await replyWithProvider(['你就是 MEMBER_1。', '我在群里待机。'])
  assert.equal(guard.answer, '我在群里待机。')
  assert.equal(guard.calls.length, 2)
  assert.match(guard.calls[1]!.system, /\[Current Group Requester Addressing\]/u)

  const provider = await replyWithProvider(['<|minimax|><tool_call>blocked</tool_call>', '我在群里待机。'])
  assert.equal(provider.answer, '我在群里待机。')
  assert.equal(provider.calls.length, 2)
  assert.match(provider.calls[1]!.system, /\[Current Group Requester Addressing\]/u)

  const result = { sourceId: 'S1', title: '资料', url: 'https://example.com/source', snippet: '摘要' }
  const repaired = await replyWithProvider(['查到资料了。', '资料显示可以这样做。[S1]'], chatRequest({
    webSearch: { used: true, status: 'PASS', results: [result] },
  }))
  assert.ok(repaired.answer.startsWith('资料显示可以这样做。'))
  assert.equal(repaired.calls.length, 2)
  assert.match(repaired.calls[1]!.system, /\[Current Group Requester Addressing\]/u)
  assert.doesNotMatch(repaired.answer, /\[S1\]|https:\/\/example.com\/source/u)

  const failClosed = await replyWithProvider(['查到资料了。', '仍然没有引用。'], chatRequest({
    webSearch: { used: true, status: 'PASS', results: [result] },
  }))
  assert.equal(failClosed.answer, WEB_SEARCH_GROUNDING_FAILURE_REPLY)
  const failed = await replyWithProvider(['我在群里待机。'], chatRequest({
    webSearch: { used: true, status: 'FAILED', results: [] },
  }))
  assert.ok(failed.answer.startsWith('我在群里待机。'))
  assert.ok(failed.answer.endsWith(WEB_SEARCH_FAILURE_DISCLOSURE))
  assert.equal(failed.calls.length, 1)
  const recentFailed = await replyWithProvider(['我在群里待机。'], chatRequest({
    webSearch: { used: true, status: 'FAILED', mode: 'NEWS_RECENT', results: [] },
  }))
  assert.match(recentFailed.answer, /^当前没有查到足够近期信息/u)

  const adaptive = await replyWithProvider(['先查一下。', '资料说了这件事。[S1]'], chatRequest({
    adaptiveSearchRecovery: {
      recover: async () => ({ used: true, status: 'PASS', results: [result] }),
    },
  }))
  assert.ok(adaptive.answer.startsWith('资料说了这件事。'))
  assert.equal(adaptive.calls.length, 2)
  assert.match(adaptive.calls[1]!.system, /\[Current Group Requester Addressing\]/u)
}

async function testSocialCapIncludesAddress(): Promise<void> {
  const long = await replyWithProvider(['长句。'.repeat(400)])
  assert.doesNotMatch(long.answer, /^泽，/u)
  assert.ok(long.answer.length + GROUP_REPLY_SIGNATURE_RESERVE_CHARS <= GROUP_SOCIAL_OUTPUT_BUDGETS.NORMAL.hardChars)
  const structured = await replyWithProvider([`<svg>\n${'<path d="x" />\n'.repeat(150)}</svg>`])
  assert.doesNotMatch(structured.answer, /^泽，/u)
  assert.ok(structured.answer.length + GROUP_REPLY_SIGNATURE_RESERVE_CHARS <= GROUP_SOCIAL_OUTPUT_BUDGETS.NORMAL.hardChars)
  const failedSearch = await replyWithProvider(['长句。'.repeat(400)], chatRequest({
    webSearch: { used: true, status: 'FAILED', results: [] },
  }))
  assert.doesNotMatch(failedSearch.answer, /^泽，/u)
  assert.ok(failedSearch.answer.endsWith(WEB_SEARCH_FAILURE_DISCLOSURE))
  assert.ok(failedSearch.answer.length + GROUP_REPLY_SIGNATURE_RESERVE_CHARS <= GROUP_SOCIAL_OUTPUT_BUDGETS.NORMAL.hardChars)
}

async function main(): Promise<void> {
  testRuntimeSourceAndSpoofBoundary()
  testPromptAndRewriteKeepTheSameTrustedFacts()
  testPreferredAddressSurvivesWithoutObservedDisplayName()
  testNoDisplayFailsClosed()
  await testMemberMemoryIsRoomAndRequesterScoped()
  await testGroupRequesterAddressing()
  await testRepairPathsKeepAddressing()
  await testSocialCapIncludesAddress()
  console.log('[REQUESTER_RUNTIME_TEST] cases=8 result=PASS')
}

void main().catch((error: unknown) => {
  console.error('[REQUESTER_RUNTIME_TEST] result=FAIL', error)
  process.exitCode = 1
})
