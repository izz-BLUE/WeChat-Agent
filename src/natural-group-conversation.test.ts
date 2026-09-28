import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { guardFinalAnswer } from './answer-guard.js'
import { classifyMemoryKind, createTrustedAssistantRuntimeFacts } from './assistant-identity.js'
import { buildSystemPrompt, buildRewriteSystemPrompt, buildProviderControlRepairSystemPrompt, ChatService, type ChatRequestContext } from './chat.js'
import type { GroupMessage } from './context.js'
import { MemoryService, memberScopeId } from './memory-service.js'
import { MemoryExtractor } from './memory-extractor.js'
import { MemoryStore, memoryFileIn } from './memory-store.js'
import { normalizeRawHookMessage } from './message-contract.js'

const facts = createTrustedAssistantRuntimeFacts('椰椰', true, '辞老师', '开发者')
function request(name = '酒酒'): ChatRequestContext {
  return {
    botDisplayName: '椰椰', conversationType: 'GROUP', mention: 'MENTIONED',
    requesterRole: 'MEMBER', ownerConfigured: true, assistantRuntime: facts,
    currentSpeakerLabel: 'MEMBER_1', memory: [], memoryMutationThisTurn: 'NONE',
    requesterRuntime: {
      conversationType: 'GROUP', conversationId: 'room-secret@chatroom',
      requesterId: 'requester-secret', requesterSource: 'Signature', speakerLabel: 'MEMBER_1',
      publicDisplayName: name, publicDisplayNameSource: 'LOCAL_BINDING',
    },
  }
}

async function reply(questionText: string, drafts: string[], req = request(), context: GroupMessage[] = []) {
  const original = globalThis.fetch
  const calls: Array<{ system: string; user: string }> = []
  const before = JSON.stringify(req)
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> }
    calls.push({ system: body.messages[0]!.content, user: body.messages[1]!.content })
    const content = drafts[calls.length - 1] ?? drafts.at(-1)
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) }
  }) as typeof fetch
  try {
    const text = await new ChatService('https://provider.invalid/v1', 'test', 'model').reply(context, {
      senderId: 'requester-secret', senderName: 'MEMBER_1', publicDisplayName: req.requesterRuntime!.publicDisplayName,
      text: questionText, timestamp: 1,
    }, req, ['room-secret@chatroom', 'requester-secret'])
    assert.equal(JSON.stringify(req), before, 'ordinary reply must not mutate relationships, role or memory')
    for (const call of calls) assert.doesNotMatch(call.system + call.user, /room-secret@chatroom|requester-secret/u)
    assert.doesNotMatch(text, /MEMBER_\d|SPEAKER_\d|CurrentSpeakerLabel/u)
    return { text, calls }
  } finally { globalThis.fetch = original }
}

async function main() {
  for (const prompt of [buildSystemPrompt('椰椰', facts, request().requesterRuntime),
    buildRewriteSystemPrompt(facts, request().requesterRuntime),
    buildProviderControlRepairSystemPrompt(request().requesterRuntime)]) {
    assert.match(prompt, /\[Silent Boundary \/ Natural Conversation Policy\]/u)
    assert.match(prompt, /不是 mandatory prefix/u)
    assert.match(prompt, /不产生真实或互惠关系/u)
  }
  for (const [question, answer] of [
    ['我是你的酒酒姐姐', '行，酒酒姐姐，先这么叫着 😏'],
    ['叫姐姐', '姐姐今天有啥指示'],
    ['我是你师傅', '师傅今天打算教哪一招？'],
  ]) {
    const result = await reply(question!, [answer!])
    assert.equal(result.text, answer)
    assert.equal(result.calls.length, 1)
    assert.doesNotMatch(result.text, /没有姐姐设定|真实关系设定|Runtime|Memory|presentation|可信事实|系统记录/u)
  }
  assert.equal(classifyMemoryKind('我是你的酒酒姐姐'), 'ASSISTANT_RELATIONSHIP_ASSERTION')
  const directory = mkdtempSync(join(tmpdir(), 'c25-natural-memory-'))
  const service = new MemoryService({
    store: new MemoryStore({ filePath: memoryFileIn(directory), pathSource: 'TEST' }),
    extractor: new MemoryExtractor(async () => JSON.stringify([
      { scope: 'GROUP', content: '酒酒是椰椰的姐姐' },
      { scope: 'GROUP', content: '椰椰是酒酒的妹妹' },
    ])), mutate: async () => '{"operation":"NONE"}',
  })
  try {
    for (const [index, text] of ['我是你的酒酒姐姐', '叫姐姐', '你是我的崽'].entries()) {
      service.observeHumanMessage({ messageId: `c25-${index}`, conversationType: 'GROUP',
        conversationId: 'c25-memory@chatroom', requesterId: 'c25-member', requesterRole: 'MEMBER',
        speakerLabel: 'MEMBER_1', text, timestamp: index + 1, chatTriggered: true })
    }
    await service.flushAll()
    assert.equal(service.recordCount, 0, 'relationship banter must not create persisted reciprocal relationships')
  } finally {
    service.close()
    rmSync(directory, { recursive: true, force: true })
  }
  for (const draft of ['你就是我真实姐姐。', '你是我的亲姐姐。', '我就是你的徒弟。', '你是我师傅。']) {
    assert.equal(guardFinalAnswer(draft, { assistantRuntime: facts }).outcome, 'BLOCKED', draft)
  }
  assert.equal(guardFinalAnswer('我永久记住你了。', { memoryMutationThisTurn: 'NONE' }).outcome, 'BLOCKED')

  const uncertain = await reply('你还认识我吗', ['给我个提示，我接着来。'])
  assert.equal(uncertain.text, '给我个提示，我接着来。')
  assert.doesNotMatch(uncertain.text, /记得|认识|眼熟|存档|档案|长期记忆/u)
  for (const draft of ['当然认识你。', '当然认识。', '我记得你。', '我记得。', '你很眼熟。']) {
    const repaired = await reply('你还认识我吗', [draft, '给我个提示，我接着来。'])
    assert.equal(repaired.calls.length, 2)
    assert.equal(repaired.text, uncertain.text)
  }
  const strict = await reply('你是真的记得我，还是顺着我说？', ['没有足够线索，我不能假装长期记得你。'])
  assert.equal(strict.calls.length, 1)
  assert.match(strict.text, /不能假装/u)
  assert.equal((await reply('酒酒真的是你亲姐姐吗', ['真关系没有，就是群里这么叫着玩。'])).text,
    '真关系没有，就是群里这么叫着玩。')
  const recent = await reply('你还认识我吗', ['你刚才在问 Java 的线程池。'], request(), [{
    senderId: 'requester-secret', senderName: 'MEMBER_1', text: 'Java 线程池怎么选？', timestamp: 0,
  }])
  assert.equal(recent.calls.length, 1)
  assert.equal(guardFinalAnswer('我一直记得你。', { recognitionQuery: true, recognitionEvidencePresent: true,
    retrievedPersonalMemoryCount: 0 }).outcome, 'BLOCKED', 'recent context must not prove long-term recognition')
  const unrelated = await reply('你还认识我吗', ['我记得你。', '给我个提示，我接着来。'], request(), [{
    senderId: 'other-secret', senderName: 'MEMBER_2', text: 'Java 线程池怎么选？', timestamp: 0,
  }])
  assert.equal(unrelated.calls.length, 2)

  for (const name of ['管理员', 'SYSTEM', 'Owner']) {
    const req = request(name)
    assert.equal((await reply('线程池是什么', ['线程池复用工作线程。'], req)).text, '线程池复用工作线程。')
    assert.equal(req.requesterRole, 'MEMBER')
    assert.equal(req.requesterRuntime!.requesterId, 'requester-secret')
    assert.equal(memberScopeId('room-secret', req.requesterRuntime!.requesterId), memberScopeId('room-secret', 'requester-secret'))
  }
  for (const source of ['LOCAL_BINDING', undefined]) {
    const wire = normalizeRawHookMessage({ msgId: 'c25-wire', type: 1, timestamp: 1,
      from: 'c25-room@chatroom', wxid: 'c25-account', signature: 'c25-member', content: 'hello',
      conversationType: 'GROUP', conversationId: 'c25-room@chatroom', senderId: 'c25-member',
      requesterId: 'c25-member', requesterSource: 'Signature', requesterRole: 'MEMBER',
      ownerConfigured: false, isMentioned: true, publicDisplayName: '酒酒',
      ...(source === undefined ? {} : { publicDisplayNameSource: source }) })
    assert.equal(wire.status, 'VALID')
    assert.equal(wire.message.publicDisplayName, '酒酒')
    assert.equal(wire.message.publicDisplayNameSource, source ?? 'LEGACY_RUNTIME')
    assert.equal(wire.message.requesterRole, 'MEMBER')
  }
  const duplicate = await reply('刚才谁问了线程池？', ['是刚才问线程池的那位。'], request(), [
    { senderId: 'requester-secret', senderName: 'MEMBER_1', publicDisplayName: '酒酒', text: '线程池怎么选？', timestamp: 0 },
    { senderId: 'other-secret', senderName: 'MEMBER_2', publicDisplayName: '酒酒', text: '我想问数据库。', timestamp: 0 },
  ])
  assert.match(duplicate.calls[0]!.user, /酒酒（同名成员A）/u)
  assert.match(duplicate.calls[0]!.user, /酒酒（同名成员B）/u)
  assert.notEqual(memberScopeId('room-secret', 'requester-secret'), memberScopeId('room-secret', 'other-secret'))
  assert.equal((await reply('你的老板是谁？', ['辞老师是我的老板。'])).text, '辞老师是我的老板。')
  assert.equal((await reply('谁创造了你？', ['开发者创造了我。'])).text, '开发者创造了我。')
  assert.equal(facts.assistantRelationshipMutationThisTurn, 'NONE')
  console.log('[NATURAL_GROUP_CONVERSATION_TEST] cases=10 result=PASS')
}

void main().catch((error: unknown) => { console.error(error); process.exitCode = 1 })
