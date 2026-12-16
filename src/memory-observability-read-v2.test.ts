/**
 * YEYE_MEMORY_OBSERVABILITY_READ_PATH_V2 — regression suite.
 *
 * The property under test is a single one: ONE user request must be traceable
 * through the whole read path by ONE correlation id.
 *
 *   message -> MemoryStore retrieval -> scope/readable filters -> eligible quota
 *           -> authorized working set -> prompt render -> provider request
 *
 * Cases:
 *   A. requestId correlation (same id across MEMORY_READ / MEMORY_RETRIEVAL /
 *      MEMORY_WORKING_SET / GROUP_CONTEXT_ASSEMBLY / MEMORY_PROMPT_INJECTION /
 *      PROVIDER_CALL / PROVIDER_CACHE_USAGE / AGENT_FINAL_ANSWER), no
 *      re-generation on a second provider phase, and legacy callers without an
 *      id staying byte-compatible.
 *   B. Store truncation: matched / returned / truncated counts, with the exact
 *      cases that prove `returnedCount === 30` is NOT evidence of truncation.
 *   C. Readable filter counts: four independent rules, first-hit-only counting,
 *      unchanged output order and content, MEMBER and OWNER both.
 *   D. Eligible quota: 30/30 -> 20/10, and the remaining-budget rule when
 *      personal is short.
 *   E. Prompt injection: selected vs rendered, ADDRESS_PREFERENCE routed to the
 *      requester profile (proved against the real prompt), empty working set,
 *      multiple prompt builds across two provider phases.
 *   F. Privacy: the new events never carry a raw message/requester/conversation/
 *      scope/memory id, memory content, or the prompt itself.
 *
 * Everything below runs the production classes: the receiver, ChatService, the
 * memory service and the JSON store. Only the provider endpoint is stubbed, so
 * the prompt under test is the request body the provider actually received.
 */
import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatService, MEMORY_PROMPT_INJECTION_EVENT } from './chat.js'
import { GroupAmbientContext } from './group-ambient-context.js'
import { MENTION_SEPARATOR } from './canonical-user-text.js'
import { identityToken, messageIdToken, setProcessSaltOverride, TOKEN_SALT_ENV } from './identity-observer.js'
import { MemoryExtractor } from './memory-extractor.js'
import type { MemoryKind, MemorySubject } from './assistant-identity.js'
import type { MemoryOrigin, MemoryAccessRule, MemoryRecord, MemoryScopeType, MemoryVisibility } from './memory-models.js'
import {
  MEMORY_ELIGIBLE_LIMIT,
  MEMORY_RETRIEVAL_EVENT,
  MemoryService,
  memberScopeId,
} from './memory-service.js'
import { MemoryStore, memoryFileIn, type MemoryRetrieveResult } from './memory-store.js'
import { MEMORY_WORKING_SET_EVENT } from './authorized-memory-working-set.js'
import { PersistentRuntimeLog, PersistentRuntimeLogSink } from './persistent-runtime-log.js'
import { ProductionChatAgent } from './production-agent-receiver.js'
import type { AgentRequest } from './agent-adapter.js'
import { WebSearchPlanner } from './web-search-planner.js'
import { GeneratedGroupImageStore } from './generated-group-images.js'
import { sha256Utf8 } from './outbound-delivery.js'
import type { RetrievalQualityGateLike } from './retrieval-quality.js'
import type { WebSearchResult } from './web-search.js'
import { OWNER_CHAT_CONVERSATION_ID, OWNER_CHAT_REQUEST_KIND, parseOwnerChatEnvelope } from './owner-chat-contract.js'
import { config } from './config.js'

/** Fixed salt: this suite must never depend on a random HMAC salt. */
const TEST_SALT = 'yeye-observability-read-v2-stable-salt-32b!'
const FIXED_NOW = 1_767_000_000_000

const ROOM_A = 'room-read-v2-a@chatroom'
const MEMBER_A = 'sig_read_v2_member_alpha'
const MEMBER_B = 'sig_read_v2_member_beta'
const OWNER_ID = 'sig_read_v2_owner'
/** Raw identifiers that must never appear in a new diagnostic. */
const RAW_MESSAGE_ID = 'wxmsg_readv2_001_RAWSEKRET77'
const RAW_MESSAGE_SUFFIX = RAW_MESSAGE_ID.slice(-6)

const NAME_MEMORY = '我叫辞老师'
const GROUP_FACT_MEMORY = '服务器部署在广州'
const ADDRESS_MEMORY = '叫我小明'

const BOT_TOKEN = `@测试助手${MENTION_SEPARATOR}`

const temporaryDirectories: string[] = []

function tempDir(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), `yeye-readv2-${prefix}-`))
  temporaryDirectories.push(directory)
  return directory
}

function cleanup(): void {
  for (const directory of temporaryDirectories) {
    try {
      rmSync(directory, { recursive: true, force: true })
    } catch {
      // Temp cleanup must never fail the suite.
    }
  }
}

// ------------------------------------------------------------------ durable log

interface ParsedLogLine {
  component: string
  event: string
  fields: Map<string, string>
  raw: string
}

function parseDurableLines(directory: string, baseName: string): ParsedLogLine[] {
  const files = readdirSync(directory)
    .filter((name) => name.startsWith(`${baseName}-`) && name.endsWith('.log'))
    .sort()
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
      lines.push({ component: parts[2] ?? '', event: parts[3] ?? '', fields, raw })
    }
  }
  return lines
}

function ofEvent(lines: readonly ParsedLogLine[], event: string): ParsedLogLine[] {
  return lines.filter((line) => line.event === event)
}

function fieldOf(line: ParsedLogLine, name: string): string {
  return line.fields.get(name) ?? ''
}

function numberField(line: ParsedLogLine, name: string): number {
  const raw = fieldOf(line, name)
  assert.ok(raw.length > 0, `missing field ${name} in ${line.event}`)
  const value = Number(raw)
  assert.ok(Number.isFinite(value), `field ${name} is not numeric: ${raw}`)
  return value
}

// --------------------------------------------------------------------- harness

interface ProviderCall {
  system: string
  user: string
  /** True when the provider body carried image parts instead of plain text. */
  multimodal: boolean
}

interface Harness {
  agent: ProductionChatAgent
  store: MemoryStore
  service: MemoryService
  log: PersistentRuntimeLog
  logDir: string
  calls: ProviderCall[]
  logs: string[]
  /** Content returned by the next non-structured provider calls, in order. */
  answers: string[]
  mutateCalls: number
  extractorCalls: number
  durable(): ParsedLogLine[]
  restore(): void
}

interface HarnessOptions {
  /**
   * Give the harness ChatService its own durable sink, exactly as production
   * does. Only tests that must observe Chat-internal durable events enable it:
   * the default keeps the historical stdout-only structured noise out of the
   * correlation assertions.
   */
  chatSink?: boolean
  /** Protocol the stubbed planner completion answers with, when a planner is wired. */
  plannerProtocol?: string
  /** Bounded search results returned by the stubbed provider. */
  searchResults?: readonly WebSearchResult[]
  /** One already-dispatched generated image, so the picture-follow-up branch is reachable. */
  generatedImage?: { originalPrompt: string }
}

function completion(content: string): unknown {
  return {
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }),
  }
}

/**
 * The 1x1 PNG the Flow fixtures already use. Small enough to be an inline
 * `GENERATED_IMAGE`, real enough for the mime/signature checks.
 */
const SYNTHETIC_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==',
  'base64',
)

/**
 * Seed a dispatched generated-image record through the real store contract.
 *
 * `GeneratedGroupImageStore.recordGenerated` is async and its path layout is
 * validated (`<dir>/<sha256(conversationId\\nmessageId)>/image.png`), so the index
 * file is written synchronously here and the store restores it exactly as a
 * restarted production process would.
 */
function seedGeneratedImage(directory: string, conversationId: string, messageId: string, prompt: string): string {
  const root = realpathSync(directory)
  const taskDirectory = join(root, sha256Utf8(`${conversationId}\n${messageId}`))
  mkdirSync(taskDirectory, { recursive: true })
  const imagePath = join(taskDirectory, 'image.png')
  writeFileSync(imagePath, SYNTHETIC_PNG)
  const now = Date.now()
  writeFileSync(join(root, 'generated-group-images.json'), JSON.stringify([{
    conversationId,
    messageId,
    requesterId: MEMBER_A,
    originalPrompt: prompt,
    finalPrompt: prompt,
    imagePath,
    canonicalImagePath: imagePath,
    generationStatus: 'GENERATED',
    generatedAt: now,
    dispatchStatus: 'DISPATCHED',
    dispatchObservedAt: now,
  }]))
  return join(root, 'generated-group-images.json')
}

function answerableRetrievalQualityGate(): RetrievalQualityGateLike {
  return {
    decide: async () => ({
      result: 'PASS' as const,
      decision: {
        decision: 'ANSWERABLE' as const,
        reason: 'TEST_FIXTURE_ANSWERABLE',
        missingEvidence: '',
        retryQuery: null,
        retryAlternateQuery: null,
        mode: 'GENERAL' as const,
        window: 'GENERAL' as const,
      },
    }),
  }
}

function createHarness(seed?: (store: MemoryStore) => void): Harness {
  return createHarnessWithAnswers(['收到。'], seed)
}

function createHarnessWithAnswers(
  answers: readonly string[],
  seed?: (store: MemoryStore) => void,
  options: HarnessOptions = {},
): Harness {
  const calls: ProviderCall[] = []
  const logs: string[] = []
  const remainingAnswers = [...answers]
  let mutateCalls = 0
  let extractorCalls = 0

  const originalLog = console.log
  console.log = (message?: unknown) => {
    logs.push(typeof message === 'string' ? message : String(message))
  }
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages?: Array<{ role: string; content: unknown }>
    }
    const messages = body.messages ?? []
    if (messages.length !== 2) {
      throw new Error(`unexpected structured completion with ${messages.length} messages`)
    }
    const system = typeof messages[0]?.content === 'string' ? messages[0].content : ''
    const rawUser = messages[1]?.content
    const multimodal = Array.isArray(rawUser)
    const user = typeof rawUser === 'string'
      ? rawUser
      : multimodal
        ? (rawUser as Array<{ type: string; text?: string }>)
          .map((part) => part.type === 'text' ? part.text ?? '' : `[${part.type}]`)
          .join('\n')
        : ''
    if (system.includes('记忆变更解析器')) {
      mutateCalls += 1
      return completion('{"operation":"NONE","target":null,"content":null,"scope":null}')
    }
    if (system.includes('长期记忆提取器')) {
      extractorCalls += 1
      throw new Error('the memory extractor must not run: no case fills the pending buffer')
    }
    if (system.includes('你是 Web Search Planner')) {
      if (options.plannerProtocol === undefined) throw new Error('a planner completion arrived without a wired planner')
      return completion(options.plannerProtocol)
    }
    calls.push({ system, user, multimodal })
    const next = remainingAnswers.length > 1 ? remainingAnswers.shift() : remainingAnswers[0]
    return completion(next ?? '收到。')
  }) as unknown as typeof fetch

  const logDir = tempDir('log')
  const storeDir = tempDir('store')
  const log = new PersistentRuntimeLog({ fileBaseName: 'readv2', directory: logDir, tokenSalt: TEST_SALT })
  const sink = new PersistentRuntimeLogSink(log, 'agent-memory')
  const store = new MemoryStore({
    filePath: memoryFileIn(storeDir),
    log: (message) => logs.push(message),
    sink,
    pathSource: 'TEST',
  })
  const service = new MemoryService({
    store,
    extractor: new MemoryExtractor(async () => {
      extractorCalls += 1
      throw new Error('the extractor must not run in a read-path case')
    }),
    mutate: async () => {
      mutateCalls += 1
      return '{"operation":"NONE","target":null,"content":null,"scope":null}'
    },
    now: () => FIXED_NOW,
    log: (message) => logs.push(message),
    sink,
  })
  seed?.(store)

  const ambient = new GroupAmbientContext({ sink: undefined, now: () => FIXED_NOW })
  const chat = options.chatSink === true
    ? new ChatService('https://provider.invalid/v1', 'test-key', 'test-model',
      new PersistentRuntimeLogSink(log, 'agent-chat'))
    : new ChatService('https://provider.invalid/v1', 'test-key', 'test-model')
  const agent = new ProductionChatAgent(chat, {
    memory: service,
    ambientContext: ambient,
    persistentLog: log,
    ...(options.plannerProtocol === undefined ? {} : {
      webSearchPlanner: new WebSearchPlanner((system, user, deadline, msgIdToken, phase, _signal, requestId) =>
        chat.completeStructured(system, user, deadline, msgIdToken, phase, undefined, requestId)),
      webSearchProvider: { search: async () => ({ results: options.searchResults ?? [] }) },
      retrievalQualityGate: answerableRetrievalQualityGate(),
    }),
    ...(options.generatedImage === undefined ? {} : {
      generatedGroupImageStore: new GeneratedGroupImageStore(
        seedGeneratedImage(tempDir('images'), ROOM_A, 'generated-message-0001', options.generatedImage.originalPrompt),
      ),
    }),
  })

  return {
    agent,
    store,
    service,
    log,
    logDir,
    calls,
    logs,
    answers: [...answers],
    get mutateCalls() {
      return mutateCalls
    },
    get extractorCalls() {
      return extractorCalls
    },
    durable: () => {
      log.flush()
      return parseDurableLines(logDir, 'readv2')
    },
    restore: () => {
      globalThis.fetch = originalFetch
      console.log = originalLog
      log.dispose()
    },
  }
}

interface SeedOptions {
  memoryId: string
  scopeType: MemoryScopeType
  scopeId: string
  content: string
  kind?: MemoryKind
  subject?: MemorySubject
  visibility?: MemoryVisibility
  origin?: MemoryOrigin
  updatedAt?: number
  isDeleted?: boolean
  sourceConversationId?: string
}

function seedRecord(store: MemoryStore, options: SeedOptions): void {
  const at = options.updatedAt ?? FIXED_NOW
  const record: MemoryRecord = {
    memoryId: options.memoryId,
    scopeType: options.scopeType,
    scopeId: options.scopeId,
    content: options.content,
    contentHash: '',
    visibility: options.visibility ?? 'SHARED',
    origin: options.origin ?? (options.scopeType === 'GROUP' ? 'EXPLICIT_OWNER' : 'AUTOMATIC'),
    sourceConversationType: 'GROUP',
    sourceConversationId: options.sourceConversationId ?? ROOM_A,
    sourceSenderId: options.scopeId,
    createdAt: at,
    updatedAt: at,
    isDeleted: options.isDeleted ?? false,
    ...(options.kind === undefined ? {} : { kind: options.kind }),
    ...(options.subject === undefined ? {} : { subject: options.subject }),
  }
  const status = store.add(record)
  assert.equal(status, 'WRITTEN', `seed write failed for ${options.memoryId}: ${status}`)
}

interface TurnOptions {
  messageId?: string
  text?: string
  requesterId?: string
  requesterRole?: 'OWNER' | 'MEMBER'
}

function agentRequest(options: TurnOptions): AgentRequest {
  const requesterId = options.requesterId ?? MEMBER_A
  const body = `${BOT_TOKEN}${options.text ?? '你还记得我吗？'}`
  return {
    conversationKey: `group:${ROOM_A}`,
    messageId: options.messageId ?? RAW_MESSAGE_ID,
    conversationType: 'GROUP',
    conversationId: ROOM_A,
    senderId: requesterId,
    requesterId,
    requesterSource: 'Signature',
    requesterRole: options.requesterRole ?? 'MEMBER',
    ownerConfigured: options.requesterRole === 'OWNER',
    ownerDisplayName: options.requesterRole === 'OWNER' ? 'BOSS' : null,
    senderName: null,
    text: body,
    rawText: body,
    timestamp: FIXED_NOW,
    mentionState: 'MENTIONED',
    explicitlyAddressed: true,
    activationSource: 'NATIVE_MENTION',
    botMentionSpans: { trust: 'VALID', spans: [{ start: 0, length: BOT_TOKEN.length }] },
    userContentSpan: { trust: 'VALID', span: { start: 0, length: body.length } },
    metadata: { rawMessageType: 1 },
  }
}

async function ask(harness: Harness, options: TurnOptions = {}): Promise<string> {
  const request = agentRequest(options)
  const answer = await harness.agent.complete(request)
  const identity = harness.agent.takeOutboundIdentity?.(request, answer)
  if (identity) {
    harness.agent.observeOutboundDelivery?.({
      outboundId: identity.outboundId,
      requestMessageId: identity.requestMessageId,
      contentSha256: identity.contentSha256,
      status: 'SENT',
      errorCode: '',
    })
  }
  return answer
}

/** The stdout channel line for one event, last occurrence. */
function stdoutLine(harness: Harness, event: string): string {
  return harness.logs.filter((line) => line.startsWith(`[${event}]`)).pop() ?? ''
}

function stdoutField(line: string, name: string): string {
  return new RegExp(`${name}=([^\\s]+)`, 'u').exec(line)?.[1] ?? ''
}

function assertRequestIdShape(value: string): void {
  assert.match(value, /^req_[0-9a-f]{32}$/u, `requestId is not the receiver-generated shape: ${value}`)
}

/** The narrow retrieval surface the store assertions are written against. */
interface RetrieveContract {
  retrieveDetailed(rules: readonly MemoryAccessRule[], maxCount: number): MemoryRetrieveResult
}

/**
 * Isolated fault injection for the store assertions.
 *
 * It re-implements the retrieval projection with exactly one defect and nothing
 * else changed, so a passing regression test can be shown to have teeth: the
 * same assertions must reject the faulty reader. Production code is untouched —
 * this is a test double, not a patch to the store.
 */
class FaultyReader implements RetrieveContract {
  public constructor(
    private readonly fault: 'IGNORE_SOFT_DELETE' | 'REVERSE_ORDER',
    private readonly records: readonly MemoryRecord[],
  ) {}

  public retrieveDetailed(rules: readonly MemoryAccessRule[], maxCount: number): MemoryRetrieveResult {
    if (maxCount <= 0 || rules.length === 0) {
      return { records: [], matchedCount: 0, returnedCount: 0, truncatedCount: 0 }
    }
    const matched = this.records
      .filter((record) => this.fault === 'IGNORE_SOFT_DELETE' ? true : !record.isDeleted)
      .filter((record) => rules.some((rule) =>
        rule.scopeType === record.scopeType &&
        rule.scopeId === record.scopeId &&
        rule.visibility === record.visibility))
      .sort((left, right) => this.fault === 'REVERSE_ORDER'
        ? left.updatedAt - right.updatedAt || (right.memoryId < left.memoryId ? -1 : right.memoryId > left.memoryId ? 1 : 0)
        : right.updatedAt - left.updatedAt || (left.memoryId < right.memoryId ? -1 : left.memoryId > right.memoryId ? 1 : 0))
    const records = matched.slice(0, maxCount)
    return {
      records,
      matchedCount: matched.length,
      returnedCount: records.length,
      truncatedCount: matched.length - records.length,
    }
  }
}

let passed = 0
let failed = 0

async function runCase(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    passed += 1
    console.log(`[MEMORY_OBS_READ_V2_CASE] name=${name} result=PASS`)
  } catch (error) {
    failed += 1
    const detail = error instanceof Error ? error.stack ?? error.message : String(error)
    console.error(`[MEMORY_OBS_READ_V2_CASE] name=${name} result=FAIL detail=${detail}`)
  }
}

// Pin a stable salt; the process-wide override is cleared so the env var is the
// single source, exactly as a restarted production process would see it.
const savedSaltEnv = process.env[TOKEN_SALT_ENV]
process.env[TOKEN_SALT_ENV] = TEST_SALT
setProcessSaltOverride(null)

const ALL_NEW_EVENTS = [
  'MEMORY_READ',
  'MEMORY_RETRIEVAL',
  'MEMORY_WORKING_SET',
  'GROUP_CONTEXT_ASSEMBLY',
  'MEMORY_PROMPT_INJECTION',
  'PROVIDER_CALL',
  'PROVIDER_CACHE_USAGE',
] as const

/** The stdout channel lines for one event, all occurrences. */
function stdoutLines(harness: Harness, event: string): string[] {
  return harness.logs.filter((line) => line.startsWith(`[${event}]`))
}

// =============================================================================
// G. Owner Chat: the UI's own request UUID never becomes a log field
// =============================================================================
const OWNER_CHAT_UI_UUID = 'c735eaa9-0853-45c7-8fef-a4be7f38abc1'

try {
  await runCase('g1-owner-chat-raw-ui-request-id-never-reaches-a-log', async () => {
    const harness = createHarnessWithAnswers(['收到。'], undefined, { chatSink: true })
    try {
      const parsed = parseOwnerChatEnvelope({
        kind: OWNER_CHAT_REQUEST_KIND,
        requestId: OWNER_CHAT_UI_UUID,
        conversationId: OWNER_CHAT_CONVERSATION_ID,
        timestamp: FIXED_NOW,
        authority: {
          source: 'LOCAL_UI_OWNER_CONFIGURATION',
          requesterRole: 'OWNER',
          ownerConfigured: true,
          scope: 'OWNER_CHAT',
          ownerDisplayName: '老板',
          creatorDisplayName: '辞老师',
        },
        text: '你好',
        recentContext: [],
      })
      assert.ok('request' in parsed, `the owner chat envelope was rejected: ${'errorCode' in parsed ? parsed.errorCode : ''}`)
      const answer = await harness.agent.ownerChatHandler.handle(parsed.request)
      assert.ok(answer.includes('收到'), 'the owner chat turn did not answer')

      const lines = harness.durable()
      const durableText = lines.map((line) => line.raw).join('\n')
      const stdoutText = harness.logs.join('\n')

      // (1) Neither channel carries the raw UI request id, in either spelling.
      for (const value of [OWNER_CHAT_UI_UUID, OWNER_CHAT_UI_UUID.replaceAll('-', '')]) {
        assert.equal(stdoutText.includes(value), false, `stdout carried the raw Owner Chat request id: ${value}`)
        assert.equal(durableText.includes(value), false, `the persistent log carried the raw Owner Chat request id: ${value}`)
      }

      // (2) Every event of this one request still joins on ONE internal id, and
      // that id is not the business message id.
      const events = [...ofEvent(lines, 'PROVIDER_CALL'), ...ofEvent(lines, 'PROVIDER_CACHE_USAGE')]
      assert.ok(events.length >= 3, 'the owner chat provider events are missing')
      const ids = new Set(events.map((line) => fieldOf(line, 'requestId')))
      assert.equal(ids.size, 1, 'the owner chat events do not share one correlation id')
      const correlationId = [...ids][0] as string
      assert.match(correlationId, /^oc_[0-9a-f]{16}$/u, `unexpected owner chat correlation id: ${correlationId}`)
      assert.equal(correlationId, `oc_${messageIdToken(OWNER_CHAT_UI_UUID).toLowerCase()}`,
        'the correlation id is not the domain-separated token of the UI request id')
      assert.equal(events.some((line) => fieldOf(line, 'result') === 'CLEAN'), true,
        'the clean/cleanup provider event is missing')

      // (3) The final-answer diagnostic joins the same request.
      const finalAnswer = stdoutLine(harness, 'AGENT_FINAL_ANSWER')
      assert.ok(finalAnswer.length > 0, 'no AGENT_FINAL_ANSWER line')
      assert.equal(stdoutField(finalAnswer, 'requestId'), correlationId,
        'the final-answer line lost the internal correlation id')
      assert.equal(finalAnswer.includes(OWNER_CHAT_UI_UUID), false, 'the final-answer line carried the raw id')

      // (4) The business message association uses the unified 16-hex
      // domain-separated messageIdToken contract across all ChatService events.
      for (const line of events) {
        assert.equal(fieldOf(line, 'msgIdToken'), messageIdToken(OWNER_CHAT_UI_UUID),
          'the raw UI id must drive the unified 16-hex messageIdToken')
      }
      for (const boundaryEvent of ['MEMORY_TRUTHFULNESS_BOUNDARY', 'ASSISTANT_IDENTITY_BOUNDARY', 'ANSWER_GUARD', 'CHAT_RENDERER'] as const) {
        const matched = ofEvent(lines, boundaryEvent)
        assert.ok(matched.length > 0, `expected ${boundaryEvent} for owner chat turn`)
        for (const line of matched) {
          assert.equal(fieldOf(line, 'requestId'), correlationId, `${boundaryEvent} missing requestId`)
          assert.equal(fieldOf(line, 'msgIdToken'), messageIdToken(OWNER_CHAT_UI_UUID),
            `${boundaryEvent} must use the unified 16-hex messageIdToken`)
        }
      }
      console.log('OWNER_CHAT_UUID_PRIVACY=PASS')
    } finally {
      harness.restore()
    }
  })

  // ===========================================================================
  // H. Provider-call correlation for the remaining structured/vision entries
  // ===========================================================================
  await runCase('h1-search-planner-provider-calls-join-the-request', async () => {
    const harness = createHarnessWithAnswers(['收到。'], undefined, {
      chatSink: true,
      plannerProtocol: 'ACTION=DIRECT\nREASON=DIRECT_SUFFICIENT\nQUERY=\nSEARCH_MODE=GENERAL\nRECENCY_WINDOW=NONE',
    })
    try {
      await ask(harness)
      const lines = harness.durable()
      const read = ofEvent(lines, 'MEMORY_READ').pop()
      assert.ok(read, 'no durable MEMORY_READ')
      const requestId = fieldOf(read, 'requestId')
      assertRequestIdShape(requestId)

      const ofPhase = (event: string, phase: string): ParsedLogLine[] =>
        ofEvent(lines, event).filter((line) => fieldOf(line, 'phase') === phase)

      const plannerUsage = ofPhase('PROVIDER_CACHE_USAGE', 'WEB_SEARCH_PLANNER')
      assert.equal(plannerUsage.length, 1, 'the planner did not produce exactly one provider call')
      assert.equal(fieldOf(plannerUsage[0] as ParsedLogLine, 'requestId'), requestId,
        'the planner cache-usage event is not joined to the request')

      const plannerCalls = ofPhase('PROVIDER_CALL', 'WEB_SEARCH_PLANNER')
      assert.ok(plannerCalls.length > 0, 'the planner produced no provider-call event')
      for (const line of plannerCalls) {
        assert.equal(fieldOf(line, 'requestId'), requestId, 'a planner provider event is not joined to the request')
      }

      // msgIdToken is preserved and is still not the correlation id.
      for (const line of [...plannerUsage, ...plannerCalls]) {
        assert.ok(fieldOf(line, 'msgIdToken').length > 0, 'the planner events lost msgIdToken')
        assert.notEqual(fieldOf(line, 'msgIdToken'), requestId, 'msgIdToken was replaced by the request id')
      }

      // The answer call of the same turn joins the same request.
      const finalUsage = ofPhase('PROVIDER_CACHE_USAGE', 'FINAL_ANSWER')
      assert.ok(finalUsage.length >= 1, 'the final answer did not produce a provider event')
      assert.equal(fieldOf(finalUsage[0] as ParsedLogLine, 'requestId'), requestId,
        'the final answer left the planner request behind')

      // The stdout channel carries the same id.
      const plannerStdout = stdoutLines(harness, 'PROVIDER_CACHE_USAGE')
        .filter((line) => line.includes('phase=WEB_SEARCH_PLANNER'))
      assert.equal(plannerStdout.length, 1, 'the planner stdout line is missing')
      assert.equal(stdoutField(plannerStdout[0] as string, 'requestId'), requestId,
        'the planner stdout line is not joined to the request')
      console.log('SEARCH_PLANNER_REQUEST_CORRELATION=PASS')
    } finally {
      harness.restore()
    }
  })

  await runCase('h2-picture-follow-up-joins-the-request', async () => {
    const originalVisionModel = config.openAiImageModel
    config.openAiImageModel = 'synthetic-vision'
    const harness = createHarnessWithAnswers(['图上是一只橘猫，表情很放松。'], undefined, {
      generatedImage: { originalPrompt: '一只橘猫，坐在窗台上' },
    })
    try {
      const answer = await ask(harness, { text: '你刚才画的猫是什么表情？' })
      assert.ok(answer.includes('橘猫'), 'the picture follow-up did not answer from the image')

      // Exactly one provider call, and it carried the image.
      assert.equal(harness.calls.length, 1, 'the picture follow-up did not make exactly one provider call')
      assert.equal(harness.calls[0]?.multimodal, true, 'the vision call was sent without image parts')

      const assembly = ofEvent(harness.durable(), 'GROUP_CONTEXT_ASSEMBLY').pop()
      assert.ok(assembly, 'no GROUP_CONTEXT_ASSEMBLY event')
      const requestId = fieldOf(assembly, 'requestId')
      assertRequestIdShape(requestId)

      // The branch writes through stdout only (no chat sink), so the correlation
      // is asserted on the channel it actually uses.
      const usage = stdoutLines(harness, 'PROVIDER_CACHE_USAGE').filter((line) => line.includes('phase=FINAL_ANSWER'))
      assert.equal(usage.length, 1, 'the vision cache-usage line is missing')
      assert.equal(stdoutField(usage[0] as string, 'requestId'), requestId,
        'the vision provider call is not joined to the request')

      const injection = stdoutLines(harness, MEMORY_PROMPT_INJECTION_EVENT)
        .filter((line) => line.includes('phase=FINAL_ANSWER'))
      assert.equal(injection.length, 1, 'the vision prompt-injection line is missing')
      assert.equal(stdoutField(injection[0] as string, 'requestId'), requestId,
        'the vision prompt-injection event is not joined to the request')

      const calls = stdoutLines(harness, 'PROVIDER_CALL').filter((line) => line.includes('result=CLEAN'))
      assert.equal(calls.length, 1, 'the vision provider-call line is missing')
      assert.equal(stdoutField(calls[0] as string, 'requestId'), requestId,
        'the vision provider-call event is not joined to the request')
      console.log('VISION_REQUEST_CORRELATION=PASS')
    } finally {
      harness.restore()
      config.openAiImageModel = originalVisionModel
    }
  })

  await runCase('h3-grounding-repair-reports-memory-derived-requester-context', async () => {
    const harness = createHarnessWithAnswers(
      ['广州今天天气不错，适合出门。', '根据资料 [S1]，广州今天是多云。'],
      (store) => {
        seedRecord(store, {
          memoryId: 'mem-p-addr', scopeType: 'MEMBER', scopeId: memberScopeId(ROOM_A, MEMBER_A), content: ADDRESS_MEMORY,
        })
      },
      {
        plannerProtocol: 'ACTION=SEARCH\nREASON=EXPLICIT_SEARCH_REQUEST\nQUERY=广州今天天气\nSEARCH_MODE=GENERAL\nRECENCY_WINDOW=NONE',
        searchResults: [{ sourceId: 'S1', title: '广州天气', url: 'https://example.com/weather', snippet: '广州今天多云。' }],
      },
    )
    try {
      await ask(harness, { text: '广州今天天气怎么样？' })
      const lines = harness.durable()
      const read = ofEvent(lines, 'MEMORY_READ').pop()
      assert.ok(read, 'no durable MEMORY_READ')
      const requestId = fieldOf(read, 'requestId')

      // The repair really happened: one answer, one repair call.
      assert.equal(harness.calls.length, 2, 'the zero-citation answer did not trigger exactly one repair')
      assert.ok(harness.calls[1]?.system.includes('Web Search Grounding Repair'), 'the repair contract was not used')

      const injections = ofEvent(lines, MEMORY_PROMPT_INJECTION_EVENT)
      assert.equal(injections.length, 2, 'both prompt phases must report their memory surface')
      const byPhase = new Map(injections.map((line) => [fieldOf(line, 'phase'), line]))
      const finalInjection = byPhase.get('FINAL_ANSWER')
      const repairInjection = byPhase.get('GROUNDING_REPAIR')
      assert.ok(finalInjection, 'no FINAL_ANSWER injection event')
      assert.ok(repairInjection, 'no GROUNDING_REPAIR injection event')
      for (const line of [finalInjection, repairInjection]) {
        assert.equal(fieldOf(line, 'requestId'), requestId, 'an injection event is not joined to the request')
      }

      // FINAL_ANSWER: the full authorized surface.
      assert.equal(fieldOf(finalInjection, 'memorySurface'), 'AUTHORIZED_MEMORY_SECTIONS')
      assert.equal(numberField(finalInjection, 'personalSelectedCount'), 1)
      assert.equal(numberField(finalInjection, 'personalRenderedCount'), 0)
      assert.equal(numberField(finalInjection, 'addressPreferenceRoutedToProfileCount'), 1)

      // GROUNDING_REPAIR: no authorized memory list at all, but the memory-derived
      // requester context IS carried, and it is reported as that, not as a list.
      assert.equal(fieldOf(repairInjection, 'memorySurface'), 'REQUESTER_CONTEXT_ONLY')
      assert.equal(numberField(repairInjection, 'personalSelectedCount'), 0, 'the repair prompt must report no memory list')
      assert.equal(numberField(repairInjection, 'groupSelectedCount'), 0)
      assert.equal(numberField(repairInjection, 'personalRenderedCount'), 0)
      assert.equal(numberField(repairInjection, 'groupRenderedCount'), 0)
      assert.equal(numberField(repairInjection, 'addressPreferenceRoutedToProfileCount'), 1,
        'the memory-derived address carried by the repair prompt was not reported')
      assert.equal(numberField(repairInjection, 'addressPreferenceExcludedFromMemorySectionCount'), 0,
        'no memory section exists in this prompt, so nothing can be excluded from one')

      // Verified against the prompts the provider actually received.
      const initialPrompt = harness.calls[0]?.user ?? ''
      const repairPrompt = harness.calls[1]?.user ?? ''
      assert.ok(initialPrompt.includes(`[Authorized Personal Memory]\n（无）`),
        'the address preference must not also be a memory-section line')
      assert.ok(initialPrompt.includes('preferredAddressName="小明"'), 'the initial prompt lost the requester address')
      assert.ok(repairPrompt.includes('preferredAddressName="小明"'),
        'the repair prompt did not carry the memory-derived requester address')
      assert.equal(repairPrompt.includes('[Authorized Personal Memory]'), false,
        'the repair prompt must not carry the authorized memory list')
      assert.equal(repairPrompt.includes(`- ${ADDRESS_MEMORY}`), false,
        'the repair prompt rendered the memory entry itself instead of the requester field')
      console.log('GROUNDING_REPAIR_INJECTION_OBSERVABILITY=PASS')
    } finally {
      harness.restore()
    }
  })

  // ===========================================================================
  // A. requestId correlation through one real Agent request
  // ===========================================================================
  await runCase('a1-single-request-joins-every-read-and-provider-event', async () => {
    const harness = createHarness((store) => {
      seedRecord(store, {
        memoryId: 'mem-p-0001', scopeType: 'MEMBER', scopeId: memberScopeId(ROOM_A, MEMBER_A), content: NAME_MEMORY,
      })
      seedRecord(store, { memoryId: 'mem-g-0001', scopeType: 'GROUP', scopeId: ROOM_A, content: GROUP_FACT_MEMORY })
    })
    try {
      await ask(harness)
      const lines = harness.durable()

      const read = ofEvent(lines, 'MEMORY_READ').pop()
      assert.ok(read, 'no durable MEMORY_READ')
      const requestId = fieldOf(read, 'requestId')
      assert.ok(requestId.length > 0, 'MEMORY_READ carries no requestId')
      assertRequestIdShape(requestId)

      // Every read-path event of this request joins on the same id.
      for (const event of ['MEMORY_READ', 'MEMORY_RETRIEVAL', 'MEMORY_WORKING_SET', 'GROUP_CONTEXT_ASSEMBLY',
        'MEMORY_PROMPT_INJECTION', 'PROVIDER_CALL', 'PROVIDER_CACHE_USAGE'] as const) {
        const matched = ofEvent(lines, event)
        assert.ok(matched.length > 0, `${event} was never emitted for this request`)
        for (const line of matched) {
          assert.equal(fieldOf(line, 'requestId'), requestId, `${event} carries a different requestId`)
        }
      }

      // One aggregated retrieval event, not one per record.
      assert.equal(ofEvent(lines, 'MEMORY_RETRIEVAL').length, 1, 'expected exactly one MEMORY_RETRIEVAL')
      assert.equal(ofEvent(lines, 'MEMORY_WORKING_SET').length, 1, 'expected exactly one MEMORY_WORKING_SET')
      const injections = ofEvent(lines, 'MEMORY_PROMPT_INJECTION')
      assert.equal(injections.length, 1, 'expected one prompt-injection event for a single FINAL_ANSWER build')
      assert.equal(fieldOf(injections[0] as ParsedLogLine, 'phase'), 'FINAL_ANSWER')

      // AGENT_FINAL_ANSWER is stdout-only in the existing design; it must still join.
      const finalAnswer = stdoutLine(harness, 'AGENT_FINAL_ANSWER')
      assert.ok(finalAnswer.length > 0, 'no AGENT_FINAL_ANSWER line')
      assert.equal(stdoutField(finalAnswer, 'requestId'), requestId)

      // Every ChatService boundary event joins the same requestId and unified 16-hex msgIdToken.
      const expectedMsgToken = messageIdToken(RAW_MESSAGE_ID)
      for (const boundaryEvent of [
        'HUMAN_STYLE', 'MEMORY_TRUTHFULNESS_BOUNDARY', 'ASSISTANT_IDENTITY_BOUNDARY', 'ANSWER_GUARD',
        'GROUP_CONVERSATIONAL_RESTRAINT', 'GROUP_REPLY_LENGTH', 'CHAT_RENDERER',
        'GROUP_REQUESTER_ADDRESSING', 'GROUP_SOCIAL_OUTPUT_BOUNDARY',
      ] as const) {
        const matched = ofEvent(lines, boundaryEvent)
        assert.ok(matched.length > 0, `${boundaryEvent} was never emitted for this request`)
        for (const line of matched) {
          assert.equal(fieldOf(line, 'requestId'), requestId, `${boundaryEvent} carries a different requestId`)
          assert.equal(fieldOf(line, 'msgIdToken'), expectedMsgToken, `${boundaryEvent} msgIdToken diverged from unified messageIdToken`)
        }
      }

      // msgIdToken is preserved and is NOT a substitute for requestId.
      for (const line of [...ofEvent(lines, 'PROVIDER_CALL'), ...ofEvent(lines, 'PROVIDER_CACHE_USAGE')]) {
        const token = fieldOf(line, 'msgIdToken')
        assert.ok(token.length > 0, 'msgIdToken disappeared from a provider event')
        assert.equal(token, expectedMsgToken, 'provider event msgIdToken diverged from unified 16-hex messageIdToken')
        assert.notEqual(token, requestId, 'msgIdToken must not be reused as requestId')
        assert.ok(token.length < requestId.length, 'msgIdToken must stay shorter than requestId')
      }
      console.log('REQUEST_ID_CORRELATION=PASS')
    } finally {
      harness.restore()
    }
  })

  await runCase('a2-second-provider-phase-reuses-the-same-requestId', async () => {
    // The first answer carries provider control markup, so the same turn takes
    // the PROVIDER_CONTROL_REPAIR path: a second prompt build and a second
    // provider call inside ONE request.
    const harness = createHarnessWithAnswers(['<|minimax|>bad', '好的。'], (store) => {
      seedRecord(store, {
        memoryId: 'mem-p-0001', scopeType: 'MEMBER', scopeId: memberScopeId(ROOM_A, MEMBER_A), content: NAME_MEMORY,
      })
    })
    try {
      await ask(harness)
      const lines = harness.durable()
      const read = ofEvent(lines, 'MEMORY_READ').pop()
      assert.ok(read, 'no durable MEMORY_READ')
      const requestId = fieldOf(read, 'requestId')
      assertRequestIdShape(requestId)

      const injections = ofEvent(lines, 'MEMORY_PROMPT_INJECTION')
      assert.equal(injections.length, 2, 'expected two prompt builds for one FINAL + one repair phase')
      const phases = injections.map((line) => fieldOf(line, 'phase')).sort()
      assert.deepEqual(phases, ['FINAL_ANSWER', 'PROVIDER_CONTROL_REPAIR'])
      for (const line of injections) {
        assert.equal(fieldOf(line, 'requestId'), requestId, 'a later prompt build invented a new requestId')
      }

      const cacheUsage = ofEvent(lines, 'PROVIDER_CACHE_USAGE')
      assert.equal(cacheUsage.length, 2, 'expected two provider calls')
      for (const line of cacheUsage) {
        assert.equal(fieldOf(line, 'requestId'), requestId, 'a later provider call invented a new requestId')
      }
      console.log('SECOND_PHASE_REQUEST_ID_REUSED=PASS')
    } finally {
      harness.restore()
    }
  })

  await runCase('a3-legacy-callers-without-request-id-stay-compatible', async () => {
    const harness = createHarness((store) => {
      seedRecord(store, {
        memoryId: 'mem-p-0001', scopeType: 'MEMBER', scopeId: memberScopeId(ROOM_A, MEMBER_A), content: NAME_MEMORY,
      })
    })
    try {
      // (1) Service called directly, exactly as a pre-V2 caller would.
      const items = await harness.service.retrieveForChat({
        conversationType: 'GROUP',
        conversationId: ROOM_A,
        requesterId: MEMBER_A,
        requesterRole: 'MEMBER',
        question: '你还记得我吗？',
      })
      assert.equal(items.length, 1, 'the read path itself must be unchanged')

      const lines = harness.durable()
      for (const event of ['MEMORY_READ', 'MEMORY_RETRIEVAL', 'MEMORY_WORKING_SET']) {
        const matched = ofEvent(lines, event).pop()
        assert.ok(matched, `${event} missing`)
        assert.equal(matched.fields.has('requestId'), false, `${event} invented a correlation id`)
      }

      // (2) ChatService called without the new trailing argument.
      const chat = new ChatService('https://provider.invalid/v1', 'test-key', 'test-model')
      const answer = await chat.reply([], {
        senderId: MEMBER_A, senderName: 'MEMBER_1', text: '你好', timestamp: FIXED_NOW, messageId: RAW_MESSAGE_ID,
      }, {
        botDisplayName: '测试助手',
        mention: 'MENTIONED',
        requesterRole: 'MEMBER',
        ownerConfigured: false,
        conversationType: 'GROUP',
        memory: items,
        persistentMemoryAvailable: true,
      }, [], new PersistentRuntimeLogSink(harness.log, 'agent-chat'), RAW_MESSAGE_ID)
      assert.ok(answer.length > 0, 'the legacy reply path must still answer')

      const after = harness.durable()
      for (const event of ['PROVIDER_CALL', 'PROVIDER_CACHE_USAGE']) {
        for (const line of ofEvent(after, event)) {
          assert.equal(line.fields.has('requestId'), false, `${event} invented a correlation id for a legacy call`)
        }
      }
      console.log('LEGACY_CALLERS_COMPATIBLE=PASS')
    } finally {
      harness.restore()
    }
  })

  // ===========================================================================
  // B. Store truncation — matched / returned / truncated
  // ===========================================================================
  await runCase('b1-truncation-is-proven-by-matched-not-by-returned-30', () => {
    const storeDir = tempDir('store-only')
    const store = new MemoryStore({ filePath: memoryFileIn(storeDir), log: () => undefined, pathSource: 'TEST' })
    const rules = [{ scopeType: 'MEMBER' as const, scopeId: memberScopeId(ROOM_A, MEMBER_A), visibility: 'SHARED' as const }]

    const seedCount = (count: number, prefix: string): void => {
      for (let index = 0; index < count; index += 1) {
        seedRecord(store, {
          memoryId: `${prefix}-${String(index).padStart(4, '0')}`,
          scopeType: 'MEMBER',
          scopeId: memberScopeId(ROOM_A, MEMBER_A),
          content: `${prefix} 事实编号 ${String(index).padStart(4, '0')}`,
          updatedAt: FIXED_NOW + index,
        })
      }
    }

    // 15 < limit: nothing is truncated.
    seedCount(15, 'p15')
    const fifteen = store.retrieveDetailed(rules, MEMORY_ELIGIBLE_LIMIT)
    assert.equal(fifteen.matchedCount, 15)
    assert.equal(fifteen.returnedCount, 15)
    assert.equal(fifteen.truncatedCount, 0)

    // Exactly at the limit: returnedCount is 30 and NOTHING was truncated. This
    // is the case a `returned === 30` heuristic would misreport.
    seedCount(15, 'p30')
    const atLimit = store.retrieveDetailed(rules, MEMORY_ELIGIBLE_LIMIT)
    assert.equal(atLimit.matchedCount, 30)
    assert.equal(atLimit.returnedCount, 30)
    assert.equal(atLimit.truncatedCount, 0)

    // Over the limit: matched is the real evidence.
    seedCount(50, 'p80')
    const over = store.retrieveDetailed(rules, MEMORY_ELIGIBLE_LIMIT)
    assert.equal(over.matchedCount, 80)
    assert.equal(over.returnedCount, 30)
    assert.equal(over.truncatedCount, 50)

    // Legacy retrieve() keeps its exact contract: same records, same order.
    assert.deepEqual(store.retrieve(rules, MEMORY_ELIGIBLE_LIMIT), over.records)

    // Soft-deleted records never enter matchedCount. The fixture needs its own
    // identity AND its own content: `add` skips a record whose live scope+content
    // hash already exists, so a copy of a live record would never enter the store
    // (see case b3 for the full proof).
    const doomedId = 'soft-deleted-0001'
    seedRecord(store, {
      memoryId: doomedId,
      scopeType: 'MEMBER',
      scopeId: memberScopeId(ROOM_A, MEMBER_A),
      content: '这条记录的唯一内容是软删除夹具',
      updatedAt: FIXED_NOW + 9_000,
    })
    assert.equal(store.delete(doomedId, FIXED_NOW + 9_001), true, 'the soft-delete fixture was not retired')
    const afterDelete = store.retrieveDetailed(rules, MEMORY_ELIGIBLE_LIMIT)
    assert.equal(afterDelete.matchedCount, 80, 'a soft-deleted record must not be matched')

    // Unauthorized scopes never enter matchedCount either.
    const foreign = store.retrieveDetailed(
      [{ scopeType: 'MEMBER', scopeId: memberScopeId(ROOM_A, MEMBER_B), visibility: 'SHARED' }],
      MEMORY_ELIGIBLE_LIMIT,
    )
    assert.equal(foreign.matchedCount, 0, 'another requester scope must not be counted')
    assert.equal(foreign.truncatedCount, 0)

    // The guard path is unchanged: a non-positive bound returns nothing.
    const zero = store.retrieveDetailed(rules, 0)
    assert.deepEqual(zero, { records: [], matchedCount: 0, returnedCount: 0, truncatedCount: 0 })
    assert.deepEqual(store.retrieve(rules, 0), [])
    console.log('STORE_TRUNCATION_COUNTS=PASS')
  })

  await runCase('b2-retrieval-event-carries-store-counts', async () => {
    const harness = createHarness((store) => {
      for (let index = 0; index < 35; index += 1) {
        seedRecord(store, {
          memoryId: `bd-${String(index).padStart(4, '0')}`,
          scopeType: 'MEMBER',
          scopeId: memberScopeId(ROOM_A, MEMBER_A),
          content: `个人事实编号 ${String(index).padStart(4, '0')}`,
          updatedAt: FIXED_NOW + index,
        })
      }
    })
    try {
      await ask(harness)
      const event = ofEvent(harness.durable(), MEMORY_RETRIEVAL_EVENT).pop()
      assert.ok(event, 'no MEMORY_RETRIEVAL event')
      assert.equal(numberField(event, 'personalStoreMatchedCount'), 35)
      assert.equal(numberField(event, 'personalStoreReturnedCount'), 30)
      assert.equal(numberField(event, 'personalStoreTruncatedCount'), 5)
      assert.equal(numberField(event, 'groupStoreMatchedCount'), 0)
      assert.equal(numberField(event, 'groupStoreTruncatedCount'), 0)
      console.log('RETRIEVAL_EVENT_STORE_COUNTS=PASS')
    } finally {
      harness.restore()
    }
  })

  // ===========================================================================
  // B3/B4. Store soft-delete and ordering, verified against independent
  // expectations and against two deliberately faulty readers.
  // ===========================================================================
  const RETRIEVAL_SCOPE = memberScopeId(ROOM_A, MEMBER_A)
  const RETRIEVAL_RULES: readonly MemoryAccessRule[] = [
    { scopeType: 'MEMBER', scopeId: RETRIEVAL_SCOPE, visibility: 'SHARED' },
  ]
  /** Expected order written out by hand: updatedAt desc, then memoryId asc. */
  const EXPECTED_ORDER = ['ord-newest', 'ord-a', 'ord-b', 'ord-oldest'] as const

  const retrievalRecord = (memoryId: string, content: string, updatedAt: number, isDeleted = false): MemoryRecord => ({
    memoryId,
    scopeType: 'MEMBER',
    scopeId: RETRIEVAL_SCOPE,
    content,
    contentHash: '',
    visibility: 'SHARED',
    origin: 'AUTOMATIC',
    sourceConversationType: 'GROUP',
    sourceConversationId: ROOM_A,
    sourceSenderId: MEMBER_A,
    createdAt: updatedAt,
    updatedAt,
    isDeleted,
  })

  /** Orders newest-first with a memoryId tie-break; nothing else is asserted here. */
  function assertRetrievalOrder(reader: RetrieveContract, expected: readonly string[]): void {
    const result = reader.retrieveDetailed(RETRIEVAL_RULES, 20)
    assert.deepEqual(
      result.records.map((record) => record.memoryId),
      [...expected],
      'retrieval order does not match updatedAt desc / memoryId asc',
    )
  }

  function assertSoftDeletedExcluded(reader: RetrieveContract, deletedId: string, expectedLive: readonly string[]): void {
    const result = reader.retrieveDetailed(RETRIEVAL_RULES, 20)
    assert.equal(
      result.records.some((record) => record.memoryId === deletedId),
      false,
      'a soft-deleted record was returned by retrieval',
    )
    assert.deepEqual(result.records.map((record) => record.memoryId), [...expectedLive],
      'the live result set changed')
    assert.equal(result.matchedCount, expectedLive.length, 'a soft-deleted record was counted as matched')
  }

  await runCase('b3-soft-delete-and-order-match-independent-expectations', () => {
    const storeDir = tempDir('store-order')
    const store = new MemoryStore({ filePath: memoryFileIn(storeDir), log: () => undefined, pathSource: 'TEST' })
    seedRecord(store, { memoryId: 'ord-oldest', scopeType: 'MEMBER', scopeId: RETRIEVAL_SCOPE,
      content: '排序夹具最旧的内容', updatedAt: FIXED_NOW + 1 })
    seedRecord(store, { memoryId: 'ord-b', scopeType: 'MEMBER', scopeId: RETRIEVAL_SCOPE,
      content: '排序夹具同一时间戳乙', updatedAt: FIXED_NOW + 5 })
    seedRecord(store, { memoryId: 'ord-a', scopeType: 'MEMBER', scopeId: RETRIEVAL_SCOPE,
      content: '排序夹具同一时间戳甲', updatedAt: FIXED_NOW + 5 })
    seedRecord(store, { memoryId: 'ord-newest', scopeType: 'MEMBER', scopeId: RETRIEVAL_SCOPE,
      content: '排序夹具最新的内容', updatedAt: FIXED_NOW + 9 })
    assertRetrievalOrder(store, EXPECTED_ORDER)

    // A real soft delete: unique identity, unique content (so the store's
    // scope+content-hash dedup cannot skip it), and the store's own return value.
    seedRecord(store, { memoryId: 'ord-doomed', scopeType: 'MEMBER', scopeId: RETRIEVAL_SCOPE,
      content: '排序夹具待软删除的唯一内容', updatedAt: FIXED_NOW + 7 })
    assert.equal(store.recordCount, 5, 'the soft-delete fixture was never stored')
    assert.equal(store.liveRecordCount, 5, 'the soft-delete fixture is not live before the delete')
    assertRetrievalOrder(store, ['ord-newest', 'ord-doomed', 'ord-a', 'ord-b', 'ord-oldest'])

    assert.equal(store.delete('ord-doomed', FIXED_NOW + 100), true, 'the store refused to soft-delete the fixture')
    // The record still exists in the store, with a deleted state: only the live
    // projection drops it. That is what makes the next assertion meaningful.
    assert.equal(store.recordCount, 5, 'a soft delete must keep the record on disk and in memory')
    assert.equal(store.liveRecordCount, 4, 'a soft delete must remove the record from the live set')

    assertSoftDeletedExcluded(store, 'ord-doomed', EXPECTED_ORDER)
    assertRetrievalOrder(store, EXPECTED_ORDER)

    // The same statement through the legacy entry point: a compatibility check,
    // not evidence of ordering (it delegates to the same implementation).
    assert.deepEqual(store.retrieve(RETRIEVAL_RULES, 20).map((record) => record.memoryId), [...EXPECTED_ORDER])
    console.log('STORE_SOFT_DELETE_AND_ORDER=PASS')
  })

  await runCase('b4-faulty-readers-are-caught-by-the-same-assertions', () => {
    const liveRecords = [
      retrievalRecord('ord-oldest', '排序夹具最旧的内容', FIXED_NOW + 1),
      retrievalRecord('ord-b', '排序夹具同一时间戳乙', FIXED_NOW + 5),
      retrievalRecord('ord-a', '排序夹具同一时间戳甲', FIXED_NOW + 5),
      retrievalRecord('ord-newest', '排序夹具最新的内容', FIXED_NOW + 9),
      // The exact state a real soft delete leaves behind.
      retrievalRecord('ord-doomed', '排序夹具待软删除的唯一内容', FIXED_NOW + 7, true),
    ]

    const ignoring = new FaultyReader('IGNORE_SOFT_DELETE', liveRecords)
    assert.throws(
      () => assertSoftDeletedExcluded(ignoring, 'ord-doomed', EXPECTED_ORDER),
      /soft-deleted record was returned|a soft-deleted record was counted/u,
      'a reader that ignores the soft-delete flag was not caught',
    )

    const reversed = new FaultyReader('REVERSE_ORDER', liveRecords)
    assert.throws(
      () => assertRetrievalOrder(reversed, EXPECTED_ORDER),
      /retrieval order does not match/u,
      'a reader that reverses the order was not caught',
    )

    // Control: the two faults are independent, so each mutant still satisfies
    // the other property. This proves each failing assertion is the intended one
    // and not an artefact of a broken double.
    assertRetrievalOrder(ignoring, ['ord-newest', 'ord-doomed', 'ord-a', 'ord-b', 'ord-oldest'])
    const reverseResult = reversed.retrieveDetailed(RETRIEVAL_RULES, 20)
    assert.equal(reverseResult.records.length, 4, 'the reversed reader also dropped a live record')
    assert.equal(reverseResult.records.some((record) => record.memoryId === 'ord-doomed'), false,
      'the reversed reader returned the soft-deleted record')
    console.log('STORE_FAULTY_READERS_CAUGHT=PASS')
  })

  // ===========================================================================
  // C. Readable / requester-scope filter counts
  // ===========================================================================
  await runCase('c1-each-filter-counts-once-and-output-is-unchanged', async () => {
    const harness = createHarness((store) => {
      const memberScope = memberScopeId(ROOM_A, MEMBER_A)
      // personal: one readable record, plus one LEGACY-form record of the same
      // requester that belongs to another room. The store's scope rule matches
      // the legacy form (scopeId = raw requester id); the requester-scope filter
      // is what rejects it, which is exactly the stage this case measures.
      seedRecord(store, { memoryId: 'mem-p-ok', scopeType: 'MEMBER', scopeId: memberScope, content: '我不吃香菜' })
      seedRecord(store, {
        memoryId: 'mem-p-other',
        scopeType: 'MEMBER',
        scopeId: MEMBER_A,
        content: '我喜欢打篮球',
        sourceConversationId: 'room-read-v2-elsewhere@chatroom',
      })
      // group: four excluded records (one of them by two rules) and one readable.
      seedRecord(store, {
        memoryId: 'mem-g-hist', scopeType: 'GROUP', scopeId: ROOM_A, content: '群里聊到周末聚会', origin: 'AUTOMATIC',
      })
      seedRecord(store, {
        memoryId: 'mem-g-kind', scopeType: 'GROUP', scopeId: ROOM_A, content: '群内不许发链接',
        kind: 'ASSISTANT_RULE', subject: 'ASSISTANT', origin: 'EXPLICIT_OWNER',
      })
      seedRecord(store, {
        memoryId: 'mem-g-dirty', scopeType: 'GROUP', scopeId: ROOM_A, content: '我不喜欢太正式的称呼',
        kind: 'CONTENT_PREFERENCE', subject: 'CURRENT_REQUESTER', origin: 'EXPLICIT_OWNER',
      })
      // Two rules apply (historical + dirty preference); counted once, by the
      // first rule that rejects it.
      seedRecord(store, {
        memoryId: 'mem-g-both', scopeType: 'GROUP', scopeId: ROOM_A, content: '我也不吃辣',
        kind: 'CONTENT_PREFERENCE', subject: 'CURRENT_REQUESTER', origin: 'AUTOMATIC',
      })
      seedRecord(store, { memoryId: 'mem-g-ok', scopeType: 'GROUP', scopeId: ROOM_A, content: GROUP_FACT_MEMORY })
    })
    try {
      const items = await harness.service.retrieveForChat({
        conversationType: 'GROUP', conversationId: ROOM_A, requesterId: MEMBER_A, requesterRole: 'MEMBER',
        question: '你还记得我吗？', requestId: 'req_00000000000000000000000000000001',
      })
      const event = ofEvent(harness.durable(), MEMORY_RETRIEVAL_EVENT).pop()
      assert.ok(event, 'no MEMORY_RETRIEVAL event')

      assert.equal(numberField(event, 'personalStoreMatchedCount'), 2)
      assert.equal(numberField(event, 'personalReadableCount'), 1, 'the other requester record must be excluded')
      assert.equal(numberField(event, 'personalDroppedRequesterScopeCount'), 1)
      assert.equal(numberField(event, 'personalDroppedHistoricalAutomaticGroupCount'), 0)
      assert.equal(numberField(event, 'personalDroppedUnreadableKindCount'), 0)
      assert.equal(numberField(event, 'personalDroppedDirtyRequesterLocalPreferenceCount'), 0)

      assert.equal(numberField(event, 'groupStoreMatchedCount'), 5)
      assert.equal(numberField(event, 'groupReadableCount'), 1)
      assert.equal(numberField(event, 'groupDroppedHistoricalAutomaticGroupCount'), 2, 'the two-rule record must count once, as historical')
      assert.equal(numberField(event, 'groupDroppedUnreadableKindCount'), 1)
      assert.equal(numberField(event, 'groupDroppedDirtyRequesterLocalPreferenceCount'), 1)

      // Sum of per-rule drops equals the real reduction: no double counting.
      const groupDropped = numberField(event, 'groupDroppedHistoricalAutomaticGroupCount') +
        numberField(event, 'groupDroppedUnreadableKindCount') +
        numberField(event, 'groupDroppedDirtyRequesterLocalPreferenceCount')
      assert.equal(numberField(event, 'groupStoreMatchedCount') - numberField(event, 'groupReadableCount'), groupDropped)

      // The surviving content and its order are the pre-V2 result.
      assert.deepEqual(items.map((item) => item.content), ['我不吃香菜', GROUP_FACT_MEMORY])
      assert.deepEqual(items.map((item) => item.scope), ['PERSONAL', 'GROUP'])
      console.log('READABLE_FILTER_COUNTS=PASS')
    } finally {
      harness.restore()
    }
  })

  await runCase('c2-owner-read-path-keeps-its-behaviour', async () => {
    const harness = createHarness((store) => {
      seedRecord(store, { memoryId: 'mem-o-ok', scopeType: 'OWNER', scopeId: OWNER_ID, content: NAME_MEMORY })
      seedRecord(store, {
        memoryId: 'mem-g-hist', scopeType: 'GROUP', scopeId: ROOM_A, content: '群里聊到周末聚会', origin: 'AUTOMATIC',
      })
      seedRecord(store, { memoryId: 'mem-g-ok', scopeType: 'GROUP', scopeId: ROOM_A, content: GROUP_FACT_MEMORY })
    })
    try {
      const items = await harness.service.retrieveForChat({
        conversationType: 'GROUP', conversationId: ROOM_A, requesterId: OWNER_ID, requesterRole: 'OWNER',
        question: '你还记得我吗？', requestId: 'req_00000000000000000000000000000002',
      })
      const event = ofEvent(harness.durable(), MEMORY_RETRIEVAL_EVENT).pop()
      assert.ok(event, 'no MEMORY_RETRIEVAL event')
      assert.equal(fieldOf(event, 'scope'), 'OWNER')
      // The requester-scope filter only runs for GROUP + MEMBER; OWNER reports 0.
      assert.equal(numberField(event, 'personalDroppedRequesterScopeCount'), 0)
      assert.equal(numberField(event, 'personalReadableCount'), 1)
      assert.equal(numberField(event, 'groupDroppedHistoricalAutomaticGroupCount'), 1)
      assert.equal(numberField(event, 'groupReadableCount'), 1)
      assert.deepEqual(items.map((item) => item.content), [NAME_MEMORY, GROUP_FACT_MEMORY])
      console.log('OWNER_BEHAVIOUR_UNCHANGED=PASS')
    } finally {
      harness.restore()
    }
  })

  // ===========================================================================
  // D. Eligible quota
  // ===========================================================================
  const quotaCase = async (personalCount: number, groupCount: number) => {
    const harness = createHarness((store) => {
      for (let index = 0; index < personalCount; index += 1) {
        seedRecord(store, {
          memoryId: `qp-${String(index).padStart(4, '0')}`,
          scopeType: 'MEMBER',
          scopeId: memberScopeId(ROOM_A, MEMBER_A),
          content: `个人事项编号 ${String(index).padStart(4, '0')}`,
          updatedAt: FIXED_NOW + index,
        })
      }
      for (let index = 0; index < groupCount; index += 1) {
        seedRecord(store, {
          memoryId: `qg-${String(index).padStart(4, '0')}`,
          scopeType: 'GROUP',
          scopeId: ROOM_A,
          content: `群事项编号 ${String(index).padStart(4, '0')}`,
          origin: 'EXPLICIT_OWNER',
          updatedAt: FIXED_NOW + index,
        })
      }
    })
    try {
      await harness.service.retrieveForChat({
        conversationType: 'GROUP', conversationId: ROOM_A, requesterId: MEMBER_A, requesterRole: 'MEMBER',
        question: '你还记得我吗？', requestId: 'req_00000000000000000000000000000003',
      })
      const event = ofEvent(harness.durable(), MEMORY_RETRIEVAL_EVENT).pop()
      assert.ok(event, 'no MEMORY_RETRIEVAL event')
      return event
    } finally {
      harness.restore()
    }
  }

  await runCase('d1-thirty-plus-thirty-becomes-twenty-plus-ten', async () => {
    const event = await quotaCase(30, 30)
    assert.equal(numberField(event, 'personalReadableCount'), 30)
    assert.equal(numberField(event, 'groupReadableCount'), 30)
    assert.equal(numberField(event, 'personalEligibleCount'), 20)
    assert.equal(numberField(event, 'groupEligibleCount'), 10)
    assert.equal(numberField(event, 'personalQuotaDroppedCount'), 10)
    assert.equal(numberField(event, 'groupQuotaDroppedCount'), 20)
    console.log('QUOTA_30_30_TO_20_10=PASS')
  })

  await runCase('d2-short-personal-lends-its-reserve-to-group', async () => {
    const event = await quotaCase(5, 30)
    assert.equal(numberField(event, 'personalReadableCount'), 5)
    assert.equal(numberField(event, 'personalEligibleCount'), 5)
    assert.equal(numberField(event, 'personalQuotaDroppedCount'), 0)
    // 30 - 5 personal - 10 base group = 15 spare, all of it to group.
    assert.equal(numberField(event, 'groupEligibleCount'), 25)
    assert.equal(numberField(event, 'groupQuotaDroppedCount'), 5)
    console.log('QUOTA_REMAINING_BUDGET_RULE=PASS')
  })

  // ===========================================================================
  // E. Prompt injection: selected vs rendered
  // ===========================================================================
  await runCase('e1-personal-and-group-render-counts', async () => {
    const harness = createHarness((store) => {
      seedRecord(store, {
        memoryId: 'mem-p-0001', scopeType: 'MEMBER', scopeId: memberScopeId(ROOM_A, MEMBER_A), content: NAME_MEMORY,
      })
      seedRecord(store, { memoryId: 'mem-g-0001', scopeType: 'GROUP', scopeId: ROOM_A, content: GROUP_FACT_MEMORY })
    })
    try {
      await ask(harness)
      const event = ofEvent(harness.durable(), MEMORY_PROMPT_INJECTION_EVENT).pop()
      assert.ok(event, 'no MEMORY_PROMPT_INJECTION event')
      assert.equal(numberField(event, 'personalSelectedCount'), 1)
      assert.equal(numberField(event, 'groupSelectedCount'), 1)
      assert.equal(numberField(event, 'personalRenderedCount'), 1)
      assert.equal(numberField(event, 'groupRenderedCount'), 1)
      assert.equal(numberField(event, 'addressPreferenceRoutedToProfileCount'), 0)
      assert.equal(numberField(event, 'addressPreferenceExcludedFromMemorySectionCount'), 0)
      assert.equal(fieldOf(event, 'result'), 'PASS')

      // The counts must equal what the provider request actually contains.
      const prompt = harness.calls[0]?.user ?? ''
      assert.ok(prompt.includes(`[Authorized Personal Memory]\n- ${NAME_MEMORY}`), 'personal memory line missing')
      assert.ok(prompt.includes(`[Authorized Group Memory]\n- ${GROUP_FACT_MEMORY}`), 'group memory line missing')
      console.log('PROMPT_INJECTION_COUNTS=PASS')
    } finally {
      harness.restore()
    }
  })

  await runCase('e2-address-preference-is-proved-routed-to-the-profile', async () => {
    const harness = createHarness((store) => {
      seedRecord(store, {
        memoryId: 'mem-p-addr', scopeType: 'MEMBER', scopeId: memberScopeId(ROOM_A, MEMBER_A), content: ADDRESS_MEMORY,
      })
      seedRecord(store, { memoryId: 'mem-g-0001', scopeType: 'GROUP', scopeId: ROOM_A, content: GROUP_FACT_MEMORY })
    })
    try {
      await ask(harness)
      const event = ofEvent(harness.durable(), MEMORY_PROMPT_INJECTION_EVENT).pop()
      assert.ok(event, 'no MEMORY_PROMPT_INJECTION event')
      assert.equal(numberField(event, 'personalSelectedCount'), 1)
      assert.equal(numberField(event, 'personalRenderedCount'), 0, 'an address preference is not a memory-section line')
      assert.equal(numberField(event, 'addressPreferenceRoutedToProfileCount'), 1)
      assert.equal(numberField(event, 'addressPreferenceExcludedFromMemorySectionCount'), 0)

      // The claim is verified against the real prompt, not asserted.
      const prompt = harness.calls[0]?.user ?? ''
      assert.ok(prompt.includes('preferredAddressName="小明"'), 'the profile did not carry the address')
      assert.equal(prompt.includes(`[Authorized Personal Memory]\n- ${ADDRESS_MEMORY}`), false,
        'the address preference must not also be a memory-section line')
      console.log('ADDRESS_PREFERENCE_ROUTED_TO_PROFILE=PASS')
    } finally {
      harness.restore()
    }
  })

  await runCase('e3-address-preference-is-reported-excluded-when-not-carried', async () => {
    // A runtime-supplied address that did NOT come from memory takes precedence
    // in the profile, so the memory preference is genuinely not carried. The
    // diagnostic must say "excluded", not "routed".
    const harness = createHarness((store) => {
      seedRecord(store, {
        memoryId: 'mem-p-addr', scopeType: 'MEMBER', scopeId: memberScopeId(ROOM_A, MEMBER_A), content: ADDRESS_MEMORY,
      })
    })
    try {
      const items = await harness.service.retrieveForChat({
        conversationType: 'GROUP', conversationId: ROOM_A, requesterId: MEMBER_A, requesterRole: 'MEMBER',
        question: '你还记得我吗？',
      })
      const chat = new ChatService('https://provider.invalid/v1', 'test-key', 'test-model')
      await chat.reply([], {
        senderId: MEMBER_A, senderName: 'MEMBER_1', text: '你好', timestamp: FIXED_NOW, messageId: RAW_MESSAGE_ID,
      }, {
        botDisplayName: '测试助手',
        mention: 'MENTIONED',
        requesterRole: 'MEMBER',
        ownerConfigured: false,
        conversationType: 'GROUP',
        memory: items,
        persistentMemoryAvailable: true,
        requesterRuntime: {
          conversationType: 'GROUP',
          conversationId: ROOM_A,
          requesterId: MEMBER_A,
          requesterSource: 'Signature',
          speakerLabel: 'R1',
          publicDisplayName: '群里的甲',
          publicDisplayNameSource: 'ROOM_DATA',
          preferredAddressName: '老王',
          preferredAddressSource: 'NONE',
        },
      }, [], new PersistentRuntimeLogSink(harness.log, 'agent-chat'), RAW_MESSAGE_ID)

      const event = ofEvent(harness.durable(), MEMORY_PROMPT_INJECTION_EVENT).pop()
      assert.ok(event, 'no MEMORY_PROMPT_INJECTION event')
      assert.equal(numberField(event, 'personalSelectedCount'), 1)
      assert.equal(numberField(event, 'personalRenderedCount'), 0)
      assert.equal(numberField(event, 'addressPreferenceRoutedToProfileCount'), 0)
      assert.equal(numberField(event, 'addressPreferenceExcludedFromMemorySectionCount'), 1)
      console.log('ADDRESS_PREFERENCE_EXCLUSION_REPORTED=PASS')
    } finally {
      harness.restore()
    }
  })

  await runCase('e4-empty-working-set-still-emits-and-reports-zero', async () => {
    const harness = createHarness()
    try {
      await ask(harness)
      const event = ofEvent(harness.durable(), MEMORY_PROMPT_INJECTION_EVENT).pop()
      assert.ok(event, 'the event must exist even with no memory')
      for (const field of ['personalSelectedCount', 'groupSelectedCount', 'personalRenderedCount',
        'groupRenderedCount', 'addressPreferenceRoutedToProfileCount',
        'addressPreferenceExcludedFromMemorySectionCount']) {
        assert.equal(numberField(event, field), 0, `${field} must be 0 for an empty working set`)
      }
      const prompt = harness.calls[0]?.user ?? ''
      assert.ok(prompt.includes('[Authorized Personal Memory]\n（无）'))
      assert.ok(prompt.includes('[Authorized Group Memory]\n（无）'))
      console.log('EMPTY_WORKING_SET_REPORTED=PASS')
    } finally {
      harness.restore()
    }
  })

  // ===========================================================================
  // F. Privacy regression over every new event
  // ===========================================================================
  await runCase('f1-new-events-carry-no-raw-identifier-or-content', async () => {
    const harness = createHarness((store) => {
      seedRecord(store, {
        memoryId: 'mem-p-secret', scopeType: 'MEMBER', scopeId: memberScopeId(ROOM_A, MEMBER_A), content: NAME_MEMORY,
      })
      seedRecord(store, { memoryId: 'mem-g-secret', scopeType: 'GROUP', scopeId: ROOM_A, content: GROUP_FACT_MEMORY })
    })
    try {
      await ask(harness)
      const lines = harness.durable().filter((line) => (ALL_NEW_EVENTS as readonly string[]).includes(line.event))
      assert.ok(lines.length >= 6, 'the read-path events are missing')

      const forbidden = [
        RAW_MESSAGE_ID,
        RAW_MESSAGE_SUFFIX,
        MEMBER_A,
        MEMBER_B,
        ROOM_A,
        memberScopeId(ROOM_A, MEMBER_A),
        'mem-p-secret',
        'mem-g-secret',
        NAME_MEMORY,
        GROUP_FACT_MEMORY,
        '[Authorized Personal Memory]',
        '[Authorized Group Memory]',
        '你还记得我吗',
      ]
      const joined = lines.map((line) => line.raw).join('\n')
      for (const value of forbidden) {
        assert.equal(joined.includes(value), false, `new event leaked a raw value: ${value}`)
      }

      // The correlation id itself must not be a disguised identifier.
      const requestId = fieldOf(ofEvent(lines, 'MEMORY_READ')[0] as ParsedLogLine, 'requestId')
      assert.equal(joined.includes(identityToken(RAW_MESSAGE_ID)), false, 'the full identity token must not leak')
      assert.notEqual(requestId, RAW_MESSAGE_ID)
      assert.notEqual(requestId, identityToken(RAW_MESSAGE_ID))
      console.log('PRIVACY_REGRESSION=PASS')
    } finally {
      harness.restore()
    }
  })
} finally {
  cleanup()
  if (savedSaltEnv === undefined) delete process.env[TOKEN_SALT_ENV]
  else process.env[TOKEN_SALT_ENV] = savedSaltEnv
  setProcessSaltOverride(null)
}

console.log(`[MEMORY_OBS_READ_V2_SUMMARY] passed=${passed} failed=${failed}`)
if (failed > 0) {
  process.exitCode = 1
}
