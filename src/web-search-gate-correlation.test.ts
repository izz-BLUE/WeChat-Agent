/**
 * YEYE_READ_V2_FINAL — search-gate request correlation regression.
 *
 * The three remaining structured provider calls inside the search executor
 * (adaptive recovery gate, round-1 retrieval quality gate, same-day news review)
 * must join the same request id the memory read used.
 *
 * Every case here wires the REAL gates (`AdaptiveSearchRecoveryGate`,
 * `RetrievalQualityGate`) over a REAL `ChatService`; only the HTTP endpoint is
 * stubbed. A stub gate would prove nothing about the wiring this suite exists to
 * protect.
 */
import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatService } from './chat.js'
import { GroupAmbientContext } from './group-ambient-context.js'
import { MENTION_SEPARATOR } from './canonical-user-text.js'
import { setProcessSaltOverride, TOKEN_SALT_ENV } from './identity-observer.js'
import { MemoryExtractor } from './memory-extractor.js'
import { MemoryService, memberScopeId } from './memory-service.js'
import { MemoryStore, memoryFileIn } from './memory-store.js'
import { PersistentRuntimeLog, PersistentRuntimeLogSink } from './persistent-runtime-log.js'
import { ProductionChatAgent } from './production-agent-receiver.js'
import { RequestDeadline } from './request-deadline.js'
import { WebSearchExecutor, type WebSearchExecutionRequest } from './web-search-executor.js'
import { WebSearchPlanner } from './web-search-planner.js'
import type { WebSearchResult } from './web-search.js'
import type { AgentRequest } from './agent-adapter.js'
import type { MemoryKind, MemorySubject } from './assistant-identity.js'
import type { MemoryOrigin, MemoryRecord, MemoryScopeType, MemoryVisibility } from './memory-models.js'
import type { RuntimeTimeFacts } from './runtime-time.js'

const TEST_SALT = 'yeye-gate-correlation-stable-salt-32b!!'
const FIXED_NOW = 1_767_000_000_000
const ROOM = 'room-gate-corr@chatroom'
const MEMBER = 'sig_gate_corr_member'
const REQUEST_ID = 'req_9f3c1a7b4d2e8065a1b3c5d7e9f0a2b4'
const MSG_ID = 'gate-corr-message-0001'

const RUNTIME_TIME: RuntimeTimeFacts = {
  utcIso: '2026-12-07T02:00:00.000Z',
  localDate: '2026-12-07',
  localDateTime: '2026-12-07T10:00:00',
  timeZone: 'Asia/Shanghai',
}

const ADAPTIVE_GATE_SEARCH = 'ACTION=SEARCH_RECOVERY\nREASON=EXTERNALLY_RESOLVABLE_KNOWLEDGE_GAP\nQUERY=合成检索词\nSEARCH_MODE=GENERAL\nRECENCY_WINDOW=NONE'
const QUALITY_GATE_ANSWERABLE = 'DECISION=ANSWERABLE\nREASON=SUFFICIENT_PUBLIC_EVIDENCE\nMISSING_EVIDENCE=\nRETRY_QUERY=\nRETRY_ALT_QUERY=\nSEARCH_MODE=GENERAL\nRECENCY_WINDOW=NONE'
const PLANNER_DIRECT = 'ACTION=DIRECT\nREASON=DIRECT_SUFFICIENT\nQUERY=\nSEARCH_MODE=GENERAL\nRECENCY_WINDOW=NONE'

const temporaryDirectories: string[] = []
function tempDir(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), `yeye-gate-${prefix}-`))
  temporaryDirectories.push(directory)
  return directory
}
function cleanup(): void {
  for (const directory of temporaryDirectories) {
    try {
      rmSync(directory, { recursive: true, force: true })
    } catch {
      // temp cleanup must never fail the suite
    }
  }
}

interface ParsedLogLine {
  event: string
  fields: Map<string, string>
  raw: string
}

function parseDurableLines(directory: string, baseName: string): ParsedLogLine[] {
  const files = readdirSync(directory).filter((name) => name.startsWith(`${baseName}-`) && name.endsWith('.log')).sort()
  const lines: ParsedLogLine[] = []
  for (const name of files) {
    const content = readFileSync(join(directory, name), 'utf8')
    for (const raw of content.split(/\r?\n/u)) {
      if (!raw) continue
      const parts = raw.split('|')
      if (parts.length < 5) continue
      const fields = new Map<string, string>()
      for (const token of parts.slice(4)) {
        const eq = token.indexOf('=')
        if (eq > 0) fields.set(token.slice(0, eq), token.slice(eq + 1))
      }
      lines.push({ event: parts[3] ?? '', fields, raw })
    }
  }
  return lines
}

function ofPhase(lines: readonly ParsedLogLine[], event: string, phase: string): ParsedLogLine[] {
  return lines.filter((line) => line.event === event && line.fields.get('phase') === phase)
}

function field(line: ParsedLogLine, name: string): string {
  return line.fields.get(name) ?? ''
}

/** Real ChatService over a stubbed endpoint; the gate prompts are answered by protocol. */
function createProvider(options: { adaptive?: string; quality?: string; planner?: string } = {}) {
  const logDir = tempDir('log')
  const log = new PersistentRuntimeLog({ fileBaseName: 'gatecorr', directory: logDir, tokenSalt: TEST_SALT })
  const sink = new PersistentRuntimeLogSink(log, 'agent-chat')
  const calls: Array<{ system: string; user: string }> = []
  const originalFetch = globalThis.fetch
  const originalLog = console.log
  const stdout: string[] = []
  console.log = (message?: unknown) => { stdout.push(typeof message === 'string' ? message : String(message)) }
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content?: unknown }> }
    const system = typeof body.messages?.[0]?.content === 'string' ? body.messages[0].content : ''
    const user = typeof body.messages?.[1]?.content === 'string' ? body.messages[1].content : ''
    let content = '收到。'
    if (system.includes('你是 Adaptive Search Recovery Gate')) {
      calls.push({ system, user })
      content = options.adaptive ?? ADAPTIVE_GATE_SEARCH
    } else if (system.includes('你是 Retrieval Quality Gate')) {
      calls.push({ system, user })
      content = options.quality ?? QUALITY_GATE_ANSWERABLE
    } else if (system.includes('你是 Web Search Planner')) {
      calls.push({ system, user })
      content = options.planner ?? PLANNER_DIRECT
    }
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) }
  }) as unknown as typeof fetch
  const chat = new ChatService('https://provider.invalid/v1', 'test-key', 'test-model', sink)
  return {
    chat,
    calls,
    stdout,
    durable: () => { log.flush(); return parseDurableLines(logDir, 'gatecorr') },
    restore: () => { globalThis.fetch = originalFetch; console.log = originalLog; log.dispose() },
  }
}

const SEARCH_RESULTS: readonly WebSearchResult[] = [
  { sourceId: 'S1', title: '合成排名资料', url: 'https://example.org/a', snippet: '合成摘要一', publishedAt: '2026-12-07T01:00:00.000Z' },
  { sourceId: 'S2', title: '合成对比资料', url: 'https://example.net/b', snippet: '合成摘要二', publishedAt: null },
]

function searchRequest(overrides: Partial<WebSearchExecutionRequest> = {}): WebSearchExecutionRequest {
  return {
    question: '这个型号的全球销量排名第几？',
    recentContext: [],
    ambient: [],
    authorizedMemory: [{ scope: 'PERSONAL', content: '我叫辞老师' }],
    activeContext: { currentRequester: [], otherMembers: [] },
    conversationType: 'GROUP',
    quotedContext: null,
    runtimeTime: RUNTIME_TIME,
    deadline: new RequestDeadline(30_000),
    msgIdToken: 'ABC123',
    forbiddenValues: [MEMBER, ROOM],
    requestId: REQUEST_ID,
    ...overrides,
  }
}

function searchProviderFor(results: readonly WebSearchResult[]) {
  return {
    name: 'stub-search',
    search: async () => ({
      results: results.map((result) => ({
        title: result.title,
        url: result.url,
        snippet: result.snippet,
        source: 'stub',
        provider: 'stub',
        publishedAt: result.publishedAt ?? null,
      })),
      metadata: { provider: 'stub-search', resultCount: results.length },
    }),
  }
}

let passed = 0
let failed = 0
async function runCase(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    passed += 1
    console.log(`[GATE_CORR_CASE] name=${name} result=PASS`)
  } catch (error) {
    failed += 1
    console.error(`[GATE_CORR_CASE] name=${name} result=FAIL detail=${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

const savedSaltEnv = process.env[TOKEN_SALT_ENV]
process.env[TOKEN_SALT_ENV] = TEST_SALT
setProcessSaltOverride(null)

try {
  // ---------------------------------------------------------------------------
  // 1. Round-1 retrieval quality gate
  // ---------------------------------------------------------------------------
  await runCase('j1-retrieval-quality-gate-joins-the-request', async () => {
    const provider = createProvider()
    try {
      const executor = new WebSearchExecutor({
        planner: null,
        completeStructured: (system, user, deadline, token, phase, _signal, requestId) =>
          provider.chat.completeStructured(system, user, deadline, token, phase, undefined, requestId),
        searchProvider: searchProviderFor(SEARCH_RESULTS),
      })
      const resolution = await executor.execute(searchRequest({
        forcedDecision: {
          action: 'SEARCH', query: '合成检索词', alternateQuery: null,
          reasonCode: 'EXTERNAL_VERIFICATION', mode: 'GENERAL', recencyWindow: 'NONE',
        },
      }))
      assert.equal(resolution.plannerAction, 'SEARCH', 'the forced search did not run')

      const lines = provider.durable()
      const qualityCalls = ofPhase(lines, 'PROVIDER_CACHE_USAGE', 'RETRIEVAL_QUALITY_GATE')
      assert.equal(qualityCalls.length, 1, 'the round-1 retrieval-quality gate did not call the provider')
      const qualityEvents = ofPhase(lines, 'PROVIDER_CALL', 'RETRIEVAL_QUALITY_GATE')
      assert.ok(qualityEvents.length > 0, 'the gate produced no provider-call event')
      for (const line of [...qualityCalls, ...qualityEvents]) {
        assert.equal(field(line, 'requestId'), REQUEST_ID, 'a retrieval-quality provider event is not joined to the request')
        assert.equal(field(line, 'msgIdToken'), 'ABC123', 'the gate lost msgIdToken')
      }
      assert.equal(provider.calls.length, 1, 'expected exactly one gate completion')
      console.log('RETRIEVAL_QUALITY_REQUEST_CORRELATION=PASS')
    } finally {
      provider.restore()
    }
  })

  // ---------------------------------------------------------------------------
  // 2. Adaptive search recovery gate
  // ---------------------------------------------------------------------------
  await runCase('j2-adaptive-recovery-gate-joins-the-request', async () => {
    const provider = createProvider()
    try {
      const executor = new WebSearchExecutor({
        planner: null,
        completeStructured: (system, user, deadline, token, phase, _signal, requestId) =>
          provider.chat.completeStructured(system, user, deadline, token, phase, undefined, requestId),
        searchProvider: searchProviderFor(SEARCH_RESULTS),
      })
      const recovered = await executor.recover(searchRequest(), '这个具体数据我不确定，可能没法准确回答。')
      assert.equal(recovered?.status, 'PASS', 'the adaptive recovery did not deliver search results')

      const lines = provider.durable()
      const gateUsage = ofPhase(lines, 'PROVIDER_CACHE_USAGE', 'ADAPTIVE_SEARCH_GATE')
      const gateCalls = ofPhase(lines, 'PROVIDER_CALL', 'ADAPTIVE_SEARCH_GATE')
      assert.equal(gateUsage.length, 1, 'the adaptive gate did not call the provider')
      assert.ok(gateCalls.length > 0, 'the adaptive gate produced no provider-call event')
      for (const line of [...gateUsage, ...gateCalls]) {
        assert.equal(field(line, 'requestId'), REQUEST_ID, 'an adaptive-gate provider event is not joined to the request')
        assert.equal(field(line, 'msgIdToken'), 'ABC123', 'the adaptive gate lost msgIdToken')
      }
      // The recovery search then runs the same quality gate under the same id.
      for (const line of ofPhase(lines, 'PROVIDER_CACHE_USAGE', 'RETRIEVAL_QUALITY_GATE')) {
        assert.equal(field(line, 'requestId'), REQUEST_ID, 'the recovery quality gate invented a new request id')
      }
      console.log('ADAPTIVE_SEARCH_REQUEST_CORRELATION=PASS')
    } finally {
      provider.restore()
    }
  })

  // ---------------------------------------------------------------------------
  // 3. Same-day news review (deferred closure must keep the original id)
  // ---------------------------------------------------------------------------
  await runCase('j3-same-day-news-review-keeps-the-captured-request-id', async () => {
    const provider = createProvider()
    try {
      const executor = new WebSearchExecutor({
        planner: null,
        completeStructured: (system, user, deadline, token, phase, _signal, requestId) =>
          provider.chat.completeStructured(system, user, deadline, token, phase, undefined, requestId),
        searchProvider: searchProviderFor(SEARCH_RESULTS),
      })
      const resolution = await executor.execute(searchRequest({
        question: '今天的合成新闻动态是什么？',
        forcedDecision: {
          action: 'SEARCH', query: '合成新闻', alternateQuery: null,
          reasonCode: 'FRESH_INFORMATION', mode: 'NEWS_RECENT', recencyWindow: 'DAY_1',
        },
      }))
      assert.equal(resolution.plannerAction, 'SEARCH', 'the forced search did not run')
      assert.ok(resolution.context?.reviewSameDayAnswer, 'the same-day review closure was not created')

      const before = provider.durable().length
      // Deferred call, long after the search stage returned.
      const approved = await resolution.context!.reviewSameDayAnswer!(
        '今天发布的合成消息显示活动延期。', resolution.context!.results,
      )
      assert.equal(approved, true, 'the same-day review did not approve a supported claim')

      const lines = provider.durable().slice(before)
      const reviewUsage = ofPhase(lines, 'PROVIDER_CACHE_USAGE', 'RETRIEVAL_QUALITY_GATE')
      const reviewCalls = ofPhase(lines, 'PROVIDER_CALL', 'RETRIEVAL_QUALITY_GATE')
      assert.equal(reviewUsage.length, 1, 'the same-day review did not call the provider')
      assert.ok(reviewCalls.length > 0, 'the same-day review produced no provider-call event')
      for (const line of [...reviewUsage, ...reviewCalls]) {
        assert.equal(field(line, 'requestId'), REQUEST_ID, 'the same-day review lost the original request id')
        assert.equal(field(line, 'msgIdToken'), 'ABC123', 'the same-day review lost msgIdToken')
      }
      console.log('SAME_DAY_NEWS_REQUEST_CORRELATION=PASS')
    } finally {
      provider.restore()
    }
  })

  // ---------------------------------------------------------------------------
  // 4. Legacy callers keep the pre-V2 output
  // ---------------------------------------------------------------------------
  await runCase('j4-gates-without-a-request-id-stay-compatible', async () => {
    const provider = createProvider()
    try {
      const executor = new WebSearchExecutor({
        planner: null,
        completeStructured: (system, user, deadline, token, phase, _signal, requestId) =>
          provider.chat.completeStructured(system, user, deadline, token, phase, undefined, requestId),
        searchProvider: searchProviderFor(SEARCH_RESULTS),
      })
      const legacy = searchRequest({ requestId: undefined })
      const resolution = await executor.execute({
        ...legacy,
        forcedDecision: {
          action: 'SEARCH', query: '合成检索词', alternateQuery: null,
          reasonCode: 'EXTERNAL_VERIFICATION', mode: 'GENERAL', recencyWindow: 'NONE',
        },
      })
      assert.equal(resolution.plannerAction, 'SEARCH')
      const recovered = await executor.recover(legacy, '这个具体数据我不确定，可能没法准确回答。')
      assert.equal(recovered?.status, 'PASS', 'the legacy recovery path changed behaviour')

      for (const event of ['PROVIDER_CACHE_USAGE', 'PROVIDER_CALL'] as const) {
        for (const line of lines_For(provider.durable(), event)) {
          if (['ADAPTIVE_SEARCH_GATE', 'RETRIEVAL_QUALITY_GATE'].includes(field(line, 'phase'))) {
            assert.equal(line.fields.has('requestId'), false, `${event} invented a request id for a legacy caller`)
          }
        }
      }
      console.log('GATE_LEGACY_CALLERS_COMPATIBLE=PASS')
    } finally {
      provider.restore()
    }
  })

  // ---------------------------------------------------------------------------
  // 5. Receiver: the real end-to-end adaptive recovery turn
  // ---------------------------------------------------------------------------
  await runCase('j5-receiver-passes-the-request-id-into-recovery', async () => {
    const storeDir = tempDir('store')
    const logDir = tempDir('receiver-log')
    const log = new PersistentRuntimeLog({ fileBaseName: 'gatecorr', directory: logDir, tokenSalt: TEST_SALT })
    const store = new MemoryStore({
      filePath: memoryFileIn(storeDir), log: () => undefined,
      sink: new PersistentRuntimeLogSink(log, 'agent-memory'), pathSource: 'TEST',
    })
    const service = new MemoryService({
      store,
      extractor: new MemoryExtractor(async () => { throw new Error('extractor must not run') }),
      mutate: async () => '{"operation":"NONE","target":null,"content":null,"scope":null}',
      now: () => FIXED_NOW,
      log: () => undefined,
      sink: new PersistentRuntimeLogSink(log, 'agent-memory'),
    })
    seedMemory(store)

    const answers = [
      '这个具体数据我不确定，可能没法准确回答。',
      '根据资料 [S1]，合成结论。',
    ]
    let answerIndex = 0
    const originalFetch = globalThis.fetch
    const originalLog = console.log
    console.log = () => undefined
    globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content?: unknown }> }
      const system = typeof body.messages?.[0]?.content === 'string' ? body.messages[0].content : ''
      const user = typeof body.messages?.[1]?.content === 'string' ? body.messages[1].content : ''
      let content = '收到。'
      if (system.includes('记忆变更解析器')) {
        content = '{"operation":"NONE","target":null,"content":null,"scope":null}'
      } else if (system.includes('长期记忆提取器')) {
        throw new Error('extractor must not run')
      } else if (system.includes('你是 Web Search Planner')) {
        content = PLANNER_DIRECT
      } else if (system.includes('你是 Adaptive Search Recovery Gate')) {
        content = ADAPTIVE_GATE_SEARCH
      } else if (system.includes('你是 Retrieval Quality Gate')) {
        content = QUALITY_GATE_ANSWERABLE
      } else {
        const next = answers[Math.min(answerIndex, answers.length - 1)] ?? '收到。'
        answerIndex += 1
        content = next
      }
      void user
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) }
    }) as unknown as typeof fetch

    const ambient = new GroupAmbientContext({ sink: undefined, now: () => FIXED_NOW })
    const chat = new ChatService('https://provider.invalid/v1', 'test-key', 'test-model',
      new PersistentRuntimeLogSink(log, 'agent-chat'))
    const agent = new ProductionChatAgent(chat, {
      memory: service,
      ambientContext: ambient,
      persistentLog: log,
      webSearchPlanner: new WebSearchPlanner((system, user, deadline, token, phase, _signal, requestId) =>
        chat.completeStructured(system, user, deadline, token, phase, undefined, requestId)),
      searchProvider: searchProviderFor(SEARCH_RESULTS),
    })
    try {
      await agent.complete(groupRequest())
      const lines = lines_For(parseDurableLines(logDir, 'gatecorr'), 'MEMORY_READ')
      const read = lines.pop()
      assert.ok(read, 'no MEMORY_READ event')
      const requestId = field(read, 'requestId')
      assert.match(requestId, /^req_[0-9a-f]{32}$/u, `unexpected request id shape: ${requestId}`)

      const durable = parseDurableLines(logDir, 'gatecorr')
      const gateUsage = ofPhase(durable, 'PROVIDER_CACHE_USAGE', 'ADAPTIVE_SEARCH_GATE')
      assert.equal(gateUsage.length, 1, 'the receiver turn did not run the adaptive gate')
      for (const line of [...gateUsage, ...ofPhase(durable, 'PROVIDER_CALL', 'ADAPTIVE_SEARCH_GATE'),
        ...ofPhase(durable, 'PROVIDER_CACHE_USAGE', 'RETRIEVAL_QUALITY_GATE')]) {
        assert.equal(field(line, 'requestId'), requestId, 'a recovery-stage provider event left the request behind')
      }
      const finalAnswer = ofPhase(durable, 'PROVIDER_CALL', 'ADAPTIVE_SEARCH_FINAL_ANSWER')
      assert.ok(finalAnswer.length > 0, 'the recovered answer call is missing')
      for (const line of finalAnswer) {
        assert.equal(field(line, 'requestId'), requestId, 'the recovered answer call left the request behind')
      }
      console.log('RECEIVER_RECOVERY_CORRELATION=PASS')
    } finally {
      globalThis.fetch = originalFetch
      console.log = originalLog
      log.dispose()
    }
  })
} finally {
  cleanup()
  if (savedSaltEnv === undefined) delete process.env[TOKEN_SALT_ENV]
  else process.env[TOKEN_SALT_ENV] = savedSaltEnv
  setProcessSaltOverride(null)
}

function lines_For(lines: readonly ParsedLogLine[], event: string): ParsedLogLine[] {
  return lines.filter((line) => line.event === event)
}

function seedMemory(store: MemoryStore): void {
  const record: MemoryRecord = {
    memoryId: 'gate-corr-p-0001',
    scopeType: 'MEMBER' as MemoryScopeType,
    scopeId: memberScopeId(ROOM, MEMBER),
    content: '我叫辞老师',
    contentHash: '',
    visibility: 'SHARED' as MemoryVisibility,
    origin: 'AUTOMATIC' as MemoryOrigin,
    sourceConversationType: 'GROUP',
    sourceConversationId: ROOM,
    sourceSenderId: MEMBER,
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
    isDeleted: false,
    kind: 'SELF_FACT' as MemoryKind,
    subject: 'CURRENT_REQUESTER' as MemorySubject,
  }
  const status = store.add(record)
  assert.equal(status, 'WRITTEN', `seed write failed: ${status}`)
}

function groupRequest(): AgentRequest {
  const body = `@测试助手${MENTION_SEPARATOR}这个型号的全球销量排名第几？`
  return {
    conversationKey: `group:${ROOM}`,
    messageId: MSG_ID,
    conversationType: 'GROUP',
    conversationId: ROOM,
    senderId: MEMBER,
    requesterId: MEMBER,
    requesterSource: 'Signature',
    requesterRole: 'MEMBER',
    ownerConfigured: false,
    ownerDisplayName: null,
    senderName: null,
    text: body,
    rawText: body,
    timestamp: FIXED_NOW,
    mentionState: 'MENTIONED',
    explicitlyAddressed: true,
    activationSource: 'NATIVE_MENTION',
    botMentionSpans: { trust: 'VALID', spans: [{ start: 0, length: `@测试助手${MENTION_SEPARATOR}`.length }] },
    userContentSpan: { trust: 'VALID', span: { start: 0, length: body.length } },
    metadata: { rawMessageType: 1 },
  }
}

console.log(`[GATE_CORR_SUMMARY] passed=${passed} failed=${failed}`)
if (failed > 0) process.exitCode = 1
