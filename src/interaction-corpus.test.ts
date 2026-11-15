import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHmac } from 'node:crypto'
import { InteractionCorpusCollector, redactCorpusSecrets, resolveInteractionCorpusDir,
  type CorpusTurn, type InteractionCorpusRecordV1 } from './interaction-corpus.js'
import { interactionCorpusStats } from './interaction-corpus-stats.js'
import { ProductionChatAgent, createProductionAgent } from './production-agent-receiver.js'
import { runRawAgentPipeline, type AgentRequest } from './agent-adapter.js'
import { ChatService } from './chat.js'
import type { RawHookMessage } from './message-contract.js'
import { sha256Utf8 } from './outbound-delivery.js'
import { GroupAmbientContext } from './group-ambient-context.js'
import { RequesterLocalContext } from './requester-local-context.js'
import { config } from './config.js'

const timestamp = Date.parse('2026-10-26T01:00:00Z')
const temporary = await mkdtemp(join(tmpdir(), 'interaction-corpus-test-'))
let assertions = 0

function request(id = 'fictional-message-1', group = 'fictional-room-a@chatroom', person = 'fictional-person-a'): AgentRequest {
  return { conversationKey: `group:${group}`, conversationType: 'GROUP', conversationId: group,
    messageId: id, senderId: person, requesterId: person, requesterSource: 'Signature',
    requesterRole: 'MEMBER', ownerConfigured: false, ownerDisplayName: null, senderName: null,
    text: '你好', rawText: '你好', timestamp, mentionState: 'MENTIONED',
    explicitlyAddressed: true, activationSource: 'NATIVE_MENTION',
    metadata: { rawMessageType: 1 },
    userContentSpan: { trust: 'VALID', span: { start: 0, length: 2 } },
    botMentionSpans: { trust: 'VALID', spans: [] } }
}

function turn(collector: InteractionCorpusCollector, value = request()): CorpusTurn {
  const result = collector.begin(value, value.text)
  assert(result)
  return result
}

function deliver(collector: InteractionCorpusCollector, value = request(), status: 'SENT' | 'FAILED' = 'SENT'): void {
  const identity = { outboundId: `fictional-outbound-${value.messageId}`, requestMessageId: value.messageId,
    contentSha256: sha256Utf8('虚构回答') }
  collector.generated(turn(collector, value), '虚构回答', identity)
  collector.delivered(identity.outboundId, status)
}

async function records(root: string): Promise<InteractionCorpusRecordV1[]> {
  const result: InteractionCorpusRecordV1[] = []
  let scopes: string[]
  try { scopes = await readdir(join(root, 'v1')) } catch { return result }
  for (const scope of scopes) {
    assert.match(scope, /^[a-f0-9]{64}$/u)
    for (const name of await readdir(join(root, 'v1', scope))) {
      assert.match(name, /^\d{4}-\d{2}\.jsonl$/u)
      const text = await readFile(join(root, 'v1', scope, name), 'utf8')
      assert(text.endsWith('\n'))
      result.push(...text.trimEnd().split('\n').map((line) => JSON.parse(line) as InteractionCorpusRecordV1))
    }
  }
  return result
}

function raw(id: string, body = '你好'): RawHookMessage {
  const r = request(id)
  const prefix = 'FICTIONAL_TRANSPORT_FRAME\n'
  return { msgId: id, type: 1, from: r.conversationId, wxid: 'fictional-bot-account',
    conversationType: 'GROUP', conversationId: r.conversationId, signature: r.requesterId,
    senderId: r.senderId, requesterId: r.requesterId, requesterSource: r.requesterSource,
    requesterRole: 'MEMBER', ownerConfigured: false, timestamp,
    content: `${prefix}@虚构椰椰\u2005${body}`, isMentioned: true,
    botMentionSpans: [{ start: prefix.length, length: 6 }],
    userContentSpan: { start: prefix.length, length: 6 + body.length } }
}

async function isolationAndRestart(): Promise<void> {
  const root = join(temporary, 'isolation')
  const c = new InteractionCorpusCollector({ root })
  deliver(c)
  deliver(c, request('fictional-message-2'))
  deliver(c, request('fictional-message-3', undefined, 'fictional-person-b'))
  deliver(c, request('fictional-message-4', 'fictional-room-b@chatroom'))
  await c.flush()
  const first = await records(root)
  assert.equal(first.length, 4)
  assert.equal(first[0].scope_id.length, 64)
  assert.equal(new Set(first.map((r) => r.scope_id)).size, 3)
  const salt = await readFile(join(root, '.identity-salt'))
  assert.equal(salt.length, 32)
  const expected = createHmac('sha256', salt).update('fictional-room-a@chatroom\0fictional-person-a').digest('hex')
  assert.equal(first.filter((r) => r.scope_id === expected).length, 2)
  const restarted = new InteractionCorpusCollector({ root })
  deliver(restarted) // replay after process restart
  deliver(restarted, request('fictional-message-5'))
  await restarted.flush()
  const all = await records(root)
  assert.equal(all.length, 5)
  assert.equal(all.filter((r) => r.scope_id === expected).length, 3)
  assert.deepEqual(await readFile(join(root, '.identity-salt')), salt)
  const serialized = JSON.stringify(all)
  for (const rawId of ['fictional-room-a', 'fictional-person-a', 'fictional-message-1']) assert(!serialized.includes(rawId))
  assertions++
}

async function productionPipeline(): Promise<void> {
  const root = join(temporary, 'pipeline')
  const c = new InteractionCorpusCollector({ root })
  const chat = new ChatService('https://fictional.invalid/v1', 'fictional-test-key', 'fictional-test-model')
  let fail = false
  const ambient = new GroupAmbientContext({ now: () => timestamp })
  ambient.append(request().conversationId, { messageId: 'fictional-ambient', speakerId: 'fictional-person-b',
    speakerType: 'MEMBER', text: 'AMBIENT_PRIVATE_SENTINEL', timestamp })
  const local = new RequesterLocalContext({ now: () => timestamp })
  local.append(request().conversationId, request().requesterId, { senderId: request().requesterId,
    senderName: 'MEMBER_1', text: 'REQUESTER_PRIVATE_SENTINEL', timestamp, messageId: 'fictional-history' })
  chat.reply = async (_context, question, _prompt, _ids, _sink, _msg, _deadline, outcome) => {
    assert.equal(question.text, '你好')
    if (fail) throw new Error('FICTIONAL_PROVIDER_SECRET_MUST_NOT_BE_SAVED')
    outcome?.({ text: '虚构最终回答', model: 'fictional-test-model', webSearchUsed: true,
      normalActiveGroupChat: true, continuationCandidate: false, naturalLanguageBounded: false, boundaryType: 'NONE' })
    return '虚构最终回答'
  }
  const agent = new ProductionChatAgent(chat, { interactionCorpus: c, ambientContext: ambient, requesterLocalContext: local })
  const ignored = await runRawAgentPipeline({ ...raw('fictional-ignored'), isMentioned: false }, agent)
  assert.equal(ignored.status, 'IGNORED')
  const invalid = await runRawAgentPipeline({ ...raw('fictional-rejected'), requesterId: '' }, agent)
  assert.equal(invalid.status, 'INVALID')
  const unsupported = await runRawAgentPipeline({ ...raw('fictional-event'), type: 10000 }, agent)
  assert.equal(unsupported.status, 'UNSUPPORTED')
  await c.flush()
  assert.equal((await records(root)).length, 0)
  const result = await runRawAgentPipeline(raw('fictional-success'), agent)
  assert.equal(result.status, 'AGENT_RESULT')
  assert(result.status === 'AGENT_RESULT' && result.outboundCommand)
  const command = result.outboundCommand
  await c.flush()
  assert.equal((await records(root)).length, 0, 'generation alone must not append')
  assert.equal(agent.observeOutboundDelivery({ ...command, status: 'SENT', errorCode: '', contentSha256: '0'.repeat(64) }).accepted, false)
  assert.equal(agent.observeOutboundDelivery({ ...command, status: 'SENT', errorCode: '', requestMessageId: 'fictional-wrong' }).accepted, false)
  await c.flush()
  assert.equal((await records(root)).length, 0)
  assert.equal(agent.observeOutboundDelivery({ ...command, status: 'SENT', errorCode: '' }).accepted, true)
  assert.equal(agent.observeOutboundDelivery({ ...command, status: 'SENT', errorCode: '' }).accepted, false)
  await c.flush()
  const [record] = await records(root)
  assert.equal(record.user_message, '你好')
  assert.equal(record.assistant_reply, command.text)
  assert.equal(record.quality_eligible, true)
  assert.equal(record.model, 'fictional-test-model')
  assert.equal(record.web_search_used, true)
  assert.equal(record.memory_used, false)
  const serialized = JSON.stringify(record)
  for (const value of ['AMBIENT_PRIVATE_SENTINEL', 'REQUESTER_PRIVATE_SENTINEL', 'PERSONA_CONTRACT',
    'SYSTEM_PROMPT', 'Restart Continuity', 'fictional-person-a', 'fictional-room-a']) assert(!serialized.includes(value))
  const failedDelivery = await runRawAgentPipeline(raw('fictional-delivery-fail'), agent)
  assert(failedDelivery.status === 'AGENT_RESULT' && failedDelivery.outboundCommand)
  agent.observeOutboundDelivery({ ...failedDelivery.outboundCommand, status: 'FAILED', errorCode: 'FICTIONAL_SECRET_ERROR' })
  fail = true
  const generationFailed = await runRawAgentPipeline(raw('fictional-generation-fail'), agent)
  assert(generationFailed.status === 'AGENT_RESULT' && generationFailed.outboundCommand)
  // A successfully delivered failure fallback must not turn a failed generation into a quality sample.
  agent.observeOutboundDelivery({ ...generationFailed.outboundCommand, status: 'SENT', errorCode: '' })
  await c.flush()
  const all = await records(root)
  assert.equal(all.length, 3)
  assert.equal(all[1].generation_status, 'success')
  assert.equal(all[1].delivery_status, 'failed')
  assert.equal(all[1].quality_eligible, false)
  assert.equal(all[2].generation_status, 'failed')
  assert.equal(all[2].delivery_status, 'unknown')
  assert.equal(all[2].assistant_reply, null)
  assert.equal(all[2].quality_eligible, false)
  assert(!JSON.stringify(all).includes('FICTIONAL_SECRET'))
  assertions++
}

async function concurrencyAndStats(): Promise<void> {
  const root = join(temporary, 'concurrent')
  const c = new InteractionCorpusCollector({ root })
  await Promise.all(Array.from({ length: 299 }, async (_, index) => deliver(c, request(`fictional-concurrent-${index}`))))
  await c.flush()
  assert.equal((await records(root)).length, 299)
  assert.equal((await interactionCorpusStats(root)).READY_FOR_ANALYSIS, 'NO')
  deliver(c, request('fictional-concurrent-299'))
  deliver(c, request('fictional-concurrent-299'))
  await c.flush()
  const stats = await interactionCorpusStats(root)
  assert.equal(stats.TOTAL_INTERACTIONS, 300)
  assert.equal(stats.QUALITY_ELIGIBLE, 300)
  assert.equal(stats.READY_FOR_ANALYSIS, 'YES')
  assert.equal(stats.INVALID_RECORDS, 0)
  assert.equal(stats.SCOPES, 1)
  const missing = join(temporary, 'missing-stats')
  assert.equal((await interactionCorpusStats(missing)).TOTAL_INTERACTIONS, 0)
  await assert.rejects(readFile(join(missing, '.identity-salt')))
  assertions++
}

async function redactionAndFailures(): Promise<void> {
  const root = join(temporary, 'redaction')
  const logs: string[] = []
  const c = new InteractionCorpusCollector({ root, log: (fields) => logs.push(JSON.stringify(fields)) })
  const secrets = ['Bearer fictional-bearer-token', 'Authorization: Bearer fictional-auth-token',
    'sk-fictional-api-secret', 'api_key=fictional-key', 'apikey=fictional-key-two',
    'password="fictional password with spaces"', 'Cookie: session=fictional-cookie',
    'access_token=fictional-access', 'refresh_token=fictional-refresh',
    '-----BEGIN RSA PRIVATE KEY-----\nfictional-private-material\n-----END RSA PRIVATE KEY-----']
  const r = request('fictional-redaction')
  r.text = `普通数字 123456 张三\n${secrets.join('\n')}\n${r.conversationId}\n${r.requesterId}`
  const identity = { outboundId: 'fictional-redact-outbound', requestMessageId: r.messageId, contentSha256: sha256Utf8('reply') }
  c.generated(turn(c, r), r.text, identity)
  c.delivered(identity.outboundId, 'SENT')
  await c.flush()
  const [record] = await records(root)
  for (const value of ['fictional-bearer-token', 'fictional-auth-token', 'fictional-api-secret', 'fictional-key',
    'fictional password', 'fictional-cookie', 'fictional-private-material', 'fictional-access', 'fictional-refresh', r.conversationId, r.requesterId]) {
    assert(!JSON.stringify(record).includes(value))
    assert(!logs.join('\n').includes(value))
  }
  assert(record.user_message.includes('普通数字 123456 张三'))
  assert(record.user_message.includes('[REDACTED_SECRET]'))
  assert.equal(redactCorpusSecrets('价格 100 手机 13800000000'), '价格 100 手机 13800000000')
  const badSaltRoot = join(temporary, 'bad-salt')
  await mkdir(badSaltRoot)
  await writeFile(join(badSaltRoot, '.identity-salt'), 'fictional-invalid-salt')
  const badSalt = new InteractionCorpusCollector({ root: badSaltRoot, log: () => { throw new Error('fictional-logger-failure') } })
  deliver(badSalt)
  await badSalt.flush()
  assert.equal((await records(badSaltRoot)).length, 0)
  assert.equal(await readFile(join(badSaltRoot, '.identity-salt'), 'utf8'), 'fictional-invalid-salt')
  const fileRoot = join(temporary, 'root-is-file')
  await writeFile(fileRoot, 'fictional-file')
  const badRoot = new InteractionCorpusCollector({ root: fileRoot })
  deliver(badRoot)
  await badRoot.flush()
  assertions++
}

async function collectorCannotBlockChat(): Promise<void> {
  let release: (() => void) | undefined
  let appendStarted: (() => void) | undefined
  const started = new Promise<void>((resolve) => { appendStarted = resolve })
  const c = new InteractionCorpusCollector({ root: join(temporary, 'append-failure'),
    append: async () => {
      appendStarted!()
      await new Promise<void>((resolve) => { release = resolve })
      throw new Error('fictional-sensitive-filesystem-error')
    } })
  const chat = new ChatService('https://fictional.invalid/v1', 'fictional-test-key', 'fictional-model')
  chat.reply = async () => '正常虚构回答'
  const agent = new ProductionChatAgent(chat, { interactionCorpus: c })
  const result = await runRawAgentPipeline(raw('fictional-blocked-disk'), agent)
  assert(result.status === 'AGENT_RESULT' && result.outboundCommand)
  assert.equal(agent.observeOutboundDelivery({ ...result.outboundCommand, status: 'SENT', errorCode: '' }).accepted, true)
  await started
  // ACK and final answer have completed while the append is still unresolved.
  assert(release)
  release()
  await c.flush()
  assert.equal((await records(join(temporary, 'append-failure'))).length, 0)
  assertions++
}

async function scopeGatesAndMonths(): Promise<void> {
  const root = join(temporary, 'scope-gates')
  const c = new InteractionCorpusCollector({ root })
  for (const change of [{ mentionState: 'NOT_MENTIONED' }, { conversationType: 'DIRECT' },
    { requesterSource: 'synthetic' }, { requesterSource: 'UNKNOWN' }, { metadata: { rawMessageType: 10000 } },
    { senderId: 'fictional-other-person' }]) {
    assert.equal(c.begin({ ...request(), ...change } as AgentRequest, 'fictional'), undefined)
  }
  // Real quote mentions use the same admitted chat path; quoted contents are not copied.
  const quote = { ...raw('fictional-quote'), type: 49, quotedContext: { text: 'FICTIONAL_QUOTE_RAW_PRIVATE', speakerRelation: 'OTHER_MEMBER' } }
  const chat = new ChatService('https://fictional.invalid/v1', 'fictional-test-key', 'fictional-model')
  chat.reply = async () => '虚构引用回复'
  const agent = new ProductionChatAgent(chat, { interactionCorpus: c })
  const result = await runRawAgentPipeline(quote, agent)
  assert(result.status === 'AGENT_RESULT' && result.outboundCommand)
  agent.observeOutboundDelivery({ ...result.outboundCommand, status: 'SENT', errorCode: '' })
  deliver(c, { ...request('fictional-next-month'), timestamp: Date.parse('2026-11-01T01:00:00Z') })
  await c.flush()
  assert.equal((await records(root)).length, 2)
  assert(!JSON.stringify(await records(root)).includes('FICTIONAL_QUOTE_RAW_PRIVATE'))
  const [scope] = await readdir(join(root, 'v1'))
  assert.deepEqual((await readdir(join(root, 'v1', scope))).sort(), ['2026-10.jsonl', '2026-11.jsonl'])
  assert.equal(new ProductionChatAgent(chat)['corpus'], undefined)
  assert(createProductionAgent({ mode: 'fake', pipeName: 'fictional-test-pipe' }))
  assert.equal(resolveInteractionCorpusDir({ WECHAT_INTERACTION_CORPUS_DIR: temporary }), temporary)
  assertions++
}

async function realChatOutcomeMetadata(): Promise<void> {
  const savedFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return new Response(JSON.stringify({ choices: [{ message: { content: '你好呀。' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  try {
    const root = join(temporary, 'real-chat-outcome')
    const collector = new InteractionCorpusCollector({ root })
    const agent = new ProductionChatAgent(new ChatService('https://fictional.invalid/v1', 'fictional-test-key', 'fictional-actual-model'),
      { interactionCorpus: collector })
    const result = await runRawAgentPipeline(raw('fictional-real-chat'), agent)
    assert(result.status === 'AGENT_RESULT' && result.outboundCommand)
    agent.observeOutboundDelivery({ ...result.outboundCommand, status: 'SENT', errorCode: '' })
    await collector.flush()
    const [record] = await records(root)
    assert.equal(record.model, 'fictional-actual-model')
    assert.equal(record.web_search_used, false)
    assert.equal(record.quality_eligible, true)
    assert(calls > 0)
    assertions++
  } finally { globalThis.fetch = savedFetch }
}

async function productionFactoryAndOwnerDispatch(): Promise<void> {
  const snapshot = { ...config }
  try {
    Object.assign(config, { interactionCorpusEnabled: true, interactionCorpusDir: join(temporary, 'factory'),
      openAiApiBase: 'https://fictional.invalid/v1', openAiApiKey: 'fictional-test-key', openAiModel: 'fictional-model',
      memoryEnabled: false, restartContinuityFilePath: join(temporary, 'factory-continuity.json') })
    for (const options of [
      { mode: 'fake' as const, pipeName: 'WeChat-Agent-Production' },
      { mode: 'real' as const, pipeName: 'fictional-candidate-pipe' },
      { mode: 'real' as const, pipeName: 'WeChat-Agent-Production', maxMessages: 1 },
      { mode: 'real' as const, pipeName: 'WeChat-Agent-Production', invalidOutboundMessageId: 'fictional-invalid' },
    ]) {
      assert.equal((createProductionAgent(options) as ProductionChatAgent)['corpus'], undefined)
    }
    const production = createProductionAgent({ mode: 'real', pipeName: 'WeChat-Agent-Production' }) as ProductionChatAgent
    assert(production['corpus'])
    await production['corpus'].flush()
    assert.equal((await readFile(join(temporary, 'factory', '.identity-salt'))).length, 32)
    assert.equal((await records(join(temporary, 'factory'))).length, 0)
    config.interactionCorpusEnabled = false
    assert.equal((createProductionAgent({ mode: 'real', pipeName: 'WeChat-Agent-Production' }) as ProductionChatAgent)['corpus'], undefined)
  } finally { Object.assign(config, snapshot) }

  const root = join(temporary, 'owner-dispatch')
  const collector = new InteractionCorpusCollector({ root })
  const chat = new ChatService('https://fictional.invalid/v1', 'fictional-test-key', 'fictional-model')
  chat.reply = async () => { throw new Error('ordinary chat must not run for dispatch') }
  const agent = new ProductionChatAgent(chat, { interactionCorpus: collector, ownerDispatchPlanner: {
    plan: async () => ({ result: 'PASS', decision: { action: 'DISPATCH_NOW', message: '虚构群通知' }, attempts: 1 }),
  } })
  const result = await runRawAgentPipeline({ ...raw('fictional-owner-dispatch', '帮我跟大家说一下今晚十点开会，别迟到'),
    requesterRole: 'OWNER', ownerConfigured: true }, agent)
  await collector.flush()
  assert(result.status === 'AGENT_RESULT' && result.agentResult.kind === 'NO_REPLY')
  const command = agent.pollProactiveOutbound()
  assert(command)
  agent.observeOutboundDelivery({ ...command, status: 'SENT', errorCode: '' })
  await collector.flush()
  assert.equal((await records(root)).length, 0)
  assertions++
}

try {
  await isolationAndRestart()
  await productionPipeline()
  await concurrencyAndStats()
  await redactionAndFailures()
  await collectorCannotBlockChat()
  await scopeGatesAndMonths()
  await realChatOutcomeMetadata()
  await productionFactoryAndOwnerDispatch()
  console.log(`interaction corpus tests: PASS (${assertions} scenario groups; all data in OS temp)`)
} finally {
  assert(temporary.startsWith(join(tmpdir(), 'interaction-corpus-test-')))
  await rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
}
