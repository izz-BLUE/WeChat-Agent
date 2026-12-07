/**
 * EXPLICIT_ADDRESS — the unified "the user explicitly addressed the bot" contract.
 *
 * The reported requirement: a hand-written `@椰椰` must wake the bot exactly like
 * the WeChat @ picker does, and the two must not become two reply paths.
 *
 * The structure this suite pins:
 *
 *   微信原生 @        -> NATIVE_MENTION ┐
 *                                       ├-> EXPLICITLY_ADDRESSED
 *   手工文本 @椰椰     -> TEXT_MENTION   ┘
 *                     -> mention policy -> dispatch -> context / suppression /
 *                        continuity / owner-dispatch -> LLM -> outbound -> ACK
 *
 * Three properties are the contract, and each is tested against the REAL chain
 * rather than a regex:
 *
 *   1. `isMentioned` keeps its exact native meaning. A hand-written `@` never
 *      becomes a native mention: `isMentioned` stays false and no native token
 *      span is invented for it.
 *   2. `explicitlyAddressed` is the ONE admission fact. Both sources drive the
 *      same policy, the same dispatch and the same outbound; `activationSource`
 *      is provenance for logs and tests only and no decision reads it.
 *   3. The Agent performs NO text mention parsing of its own. The verdict is the
 *      runtime's; a body that merely contains `@椰椰` without a wire verdict must
 *      stay ignored, and a quoted history's `@椰椰` can never supply one.
 *
 * Every case drives:
 *
 *   RawHookMessage
 *     -> normalizeRawHookMessage            (contract + unified verdict)
 *     -> applyMentionPolicy                 (verdict -> trigger)
 *     -> toAgentRequest
 *     -> ProductionChatAgent.complete       (context / suppression / continuity / LLM)
 *     -> toOutboundCommand                  (outbound)
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  runRawAgentPipeline,
  runRawPassiveContextPipeline,
  type AgentPipelineResult,
} from './agent-adapter.js'
import { MENTION_SEPARATOR, type BotMentionSpan } from './canonical-user-text.js'
import { ChatService } from './chat.js'
import { ContinuationSessionStore } from './continuation-session.js'
import type {
  ContinuationBoundaryType,
  ContinuationRequest,
  ContinuationScope,
} from './continuation-session.js'
import { GroupAmbientContext } from './group-ambient-context.js'
import { MemoryExtractor } from './memory-extractor.js'
import { MemoryService } from './memory-service.js'
import { MemoryStore, memoryFileIn } from './memory-store.js'
import {
  normalizePassiveContextMessage,
  type InboundMessage,
  type RawHookMessage,
} from './message-contract.js'
import { ProductionChatAgent } from './production-agent-receiver.js'
import { RequesterLocalContext } from './requester-local-context.js'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message)
  }
}

/**
 * The true process-level collaborators, captured once at module load.
 *
 * The convergence cases run two harnesses, so a harness must never restore to
 * "whatever it happened to see at construction": the survivor would keep the
 * torn-down harness's stub, silently routing later turns — and later console
 * output — into a dead array. Restoring to the true original is order-proof.
 */
const realConsoleLog = console.log.bind(console)
const realFetch = globalThis.fetch

// --------------------------------------------------------------- fixtures

const BOT_NAME = '椰椰'
const BOT_TOKEN = `@${BOT_NAME}${MENTION_SEPARATOR}`
const ROOM = 'room-explicit-address@chatroom'
const REQUESTER = 'requester-explicit-address'
const NOW = 1_757_000_000_000

const temporaryDirectories: string[] = []

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'wechat-agent-explicit-address-'))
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

/** Exactly what the runtime publishes for a native token: its offsets only. */
function botSpansFor(text: string): BotMentionSpan[] {
  const spans: BotMentionSpan[] = []
  let index = text.indexOf(BOT_TOKEN)
  while (index >= 0) {
    spans.push({ start: index, length: BOT_TOKEN.length })
    index = text.indexOf(BOT_TOKEN, index + BOT_TOKEN.length)
  }
  return spans
}

function completion(content: string): unknown {
  return {
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }),
  }
}

/**
 * Records the continuation/suppression stage's decisions.
 *
 * The store's own diagnostics only fire on session transitions, so the first,
 * non-cue request of a topic is invisible in them — and after the turn its scope
 * is released, leaving `counts()` at zero. Recording the calls is therefore the
 * only way to show that the stage was actually entered, with which input, and
 * with which verdict. Identity tokens are deliberately not recorded: they are
 * per-message facts, not decisions.
 */
class RecordingContinuationStore extends ContinuationSessionStore {
  public readonly calls: string[] = []

  public override beginRequest(
    scope: ContinuationScope,
    requestMessageId: string,
    questionText: string,
  ): ContinuationRequest {
    const turn = super.beginRequest(scope, requestMessageId, questionText)
    this.calls.push(`beginRequest text=${JSON.stringify(questionText)} kind=${turn.kind}`)
    return turn
  }

  public override releaseRequest(requestMessageId: string, discardPending = false): void {
    this.calls.push(`releaseRequest discardPending=${discardPending}`)
    super.releaseRequest(requestMessageId, discardPending)
  }

  public override stageStart(
    turn: ContinuationRequest,
    anchorRequestText: string,
    boundaryType: ContinuationBoundaryType,
    outboundId: string,
  ): boolean {
    const started = super.stageStart(turn, anchorRequestText, boundaryType, outboundId)
    this.calls.push(`stageStart kind=${turn.kind} boundary=${boundaryType} started=${started}`)
    return started
  }

  public override stageAdvance(turn: ContinuationRequest, outboundId: string): boolean {
    const advanced = super.stageAdvance(turn, outboundId)
    this.calls.push(`stageAdvance kind=${turn.kind} advanced=${advanced}`)
    return advanced
  }
}

interface Harness {
  agent: ProductionChatAgent
  /** The user turn the provider finally saw. */
  finalCalls: string[]
  /** Every diagnostic line the production pipeline emitted. */
  logs: string[]
  /** Real, observable collaborator state — the "same stage was reached" facts. */
  continuation: RecordingContinuationStore
  requesterLocal: RequesterLocalContext
  /** This harness's stand-ins, installed around each turn by `deliver`. */
  stub: typeof fetch
  logSink: (message?: unknown) => void
  restore(): void
}

function createHarness(): Harness {
  const finalCalls: string[] = []
  const logs: string[] = []
  const logSink = (message?: unknown): void => {
    logs.push(typeof message === 'string' ? message : String(message))
  }
  const stub = (async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages?: Array<{ role: string; content: string }>
    }
    const messages = body.messages ?? []
    const system = messages[0]?.content ?? ''
    if (system.includes('记忆变更解析器')) {
      return completion('{"operation":"NONE","target":null,"content":null,"scope":null}')
    }
    finalCalls.push(messages[1]?.content ?? '')
    return completion('收到。')
  }) as unknown as typeof fetch

  const continuation = new RecordingContinuationStore()
  const requesterLocal = new RequesterLocalContext({ now: () => NOW })
  const store = new MemoryStore({
    filePath: memoryFileIn(tempDir()),
    log: (m) => logs.push(m),
    pathSource: 'TEST',
  })
  const service = new MemoryService({
    store,
    extractor: new MemoryExtractor(async () => '[]'),
    mutate: (system, user) =>
      new ChatService('https://provider.invalid/v1', 'k', 'm').completeStructured(system, user),
    log: (m) => logs.push(m),
  })
  const agent = new ProductionChatAgent(new ChatService('https://provider.invalid/v1', 'k', 'm'), {
    memory: service,
    ambientContext: new GroupAmbientContext({ sink: undefined, now: () => NOW }),
    continuationSessionStore: continuation,
    requesterLocalContext: requesterLocal,
  })
  return {
    agent,
    finalCalls,
    logs,
    continuation,
    requesterLocal,
    stub,
    logSink,
    restore: () => {
      globalThis.fetch = realFetch
      console.log = realConsoleLog
    },
  }
}

/**
 * One GROUP turn as the runtime publishes it. `explicitlyAddressed` and
 * `activationSource` are optional here on purpose: omitting them is the older
 * wire shape, and the contract must still work.
 */
interface Turn {
  content: string
  msgId: string
  isMentioned: boolean
  explicitlyAddressed?: boolean | null
  activationSource?: string | null
  /** The runtime's native span claim; `undefined` = derive, `null` = omit. */
  spans?: BotMentionSpan[] | null
  userContent?: boolean
  /** TYPE=49 quote payload; never a trigger input on its own. */
  quoted?: { text: string; speakerRelation: string }
  rawMessageType?: number
}

function wireFor(turn: Turn): RawHookMessage {
  const spans = turn.spans === undefined
    ? botSpansFor(turn.content)
    : turn.spans === null ? undefined : turn.spans
  return {
    msgId: turn.msgId,
    type: turn.rawMessageType ?? 1,
    timestamp: NOW,
    from: ROOM,
    wxid: 'shared-account-synthetic',
    content: turn.content,
    signature: REQUESTER,
    senderName: 'Synthetic Sender',
    isMentioned: turn.isMentioned,
    conversationType: 'GROUP',
    conversationId: ROOM,
    senderId: REQUESTER,
    requesterId: REQUESTER,
    requesterSource: 'Signature',
    requesterRole: 'OWNER',
    ownerConfigured: true,
    ...(turn.explicitlyAddressed === undefined ? {} : { explicitlyAddressed: turn.explicitlyAddressed }),
    ...(turn.activationSource === undefined ? {} : { activationSource: turn.activationSource }),
    ...(turn.quoted === undefined ? {} : { quotedContext: turn.quoted }),
    botMentionSpans: spans,
    userContentSpan: turn.userContent === false
      ? undefined
      : { start: 0, length: turn.content.length },
  }
}

/**
 * One turn, with this harness's fakes installed for exactly its duration.
 *
 * Installing per-turn (rather than per-harness) is what makes the two-harness
 * convergence cases honest: the native turn runs against the native harness even
 * though both were constructed before it.
 */
async function deliver(harness: Harness, turn: Turn): Promise<AgentPipelineResult> {
  const previousFetch = globalThis.fetch
  const previousLog = console.log
  globalThis.fetch = harness.stub
  console.log = harness.logSink
  try {
    return await runRawAgentPipeline(wireFor(turn), harness.agent)
  } finally {
    globalThis.fetch = previousFetch
    console.log = previousLog
  }
}

const realLog = realConsoleLog

function describeOutcome(label: string, result: AgentPipelineResult): string {
  const status = result.status
  const policy = 'policy' in result ? result.policy.status : 'NONE'
  const reason = 'policy' in result && result.policy.status === 'IGNORED' ? result.policy.reason : 'NONE'
  const source = 'normalization' in result && result.normalization.status === 'VALID'
    ? `${result.normalization.message.isMentioned}/${result.normalization.message.activationSource}`
    : 'NONE'
  const outbound = 'outboundCommand' in result && result.outboundCommand !== null ? 'YES' : 'NO'
  return `[EXPLICIT_ADDRESS] case=${label} status=${status} policy=${policy} reason=${reason} isMentioned/activationSource=${source} outbound=${outbound}`
}

type Admitted = Extract<AgentPipelineResult, { status: 'AGENT_RESULT' }>

function admitted(
  result: AgentPipelineResult,
  label: string,
): Admitted & { outboundCommand: NonNullable<Admitted['outboundCommand']> } {
  if (result.status !== 'AGENT_RESULT') {
    throw new Error(`${label}: not admitted (status=${result.status})`)
  }
  if (result.outboundCommand === null) {
    throw new Error(`${label}: admitted but produced no outbound command`)
  }
  return result as Admitted & { outboundCommand: NonNullable<Admitted['outboundCommand']> }
}

/** The normalized contract message behind a run that produced a VALID envelope. */
function normalizedMessage(result: AgentPipelineResult): InboundMessage {
  const normalization = result.normalization
  if (normalization.status !== 'VALID') {
    throw new Error(`expected a valid normalization, got ${normalization.status}`)
  }
  return normalization.message
}

/** The three wire-verdict fields, read straight off the normalized contract message. */
function sourceFacts(result: AgentPipelineResult): {
  isMentioned: boolean | null
  explicitlyAddressed: boolean
  activationSource: string
} {
  const message = normalizedMessage(result)
  return {
    isMentioned: message.isMentioned,
    explicitlyAddressed: message.explicitlyAddressed,
    activationSource: message.activationSource,
  }
}

function explicitlyAddressedOf(result: AgentPipelineResult): boolean | undefined {
  const normalization = result.normalization
  return normalization.status === 'VALID' ? normalization.message.explicitlyAddressed : undefined
}

// -------------------------------------------------- the path-convergence probe

/**
 * Enum-valued fields that report WHERE an address came from. They are the one
 * thing a native turn and a hand-written turn are ALLOWED to differ in, so they
 * are excluded from the decision ledger and checked separately as provenance.
 */
const SOURCE_PROVENANCE_FIELDS: ReadonlySet<string> = new Set([
  'mentionState',
  'isMentioned',
  'explicitlyAddressed',
  'activationSource',
])

/** A provenance field as it appears inside a rendered log line. */
const PROVENANCE_IN_LINE = /(?:mentionState|isMentioned|explicitlyAddressed|activationSource)=/u

interface LedgerEntry {
  event: string
  /** Every enum-valued field the stage reported, sorted by name. */
  enums: Array<[string, string]>
}

/**
 * The production stage ledger, as structured entries: the ordered EVENT SEQUENCE
 * plus every enum-valued field each stage reported, with identity tokens, numbers
 * and free text removed.
 *
 * It is what makes "the same production path" checkable instead of asserted: two
 * turns whose ledgers are equal reached the same stages in the same order and
 * made the same enum decisions at each of them.
 */
function ledgerEntries(logs: readonly string[]): LedgerEntry[] {
  return logs
    .filter((line) => line.startsWith('['))
    .map((line) => {
      const event = /^\[([A-Z0-9_]+)\]/u.exec(line)?.[1] ?? 'UNKNOWN'
      const enums = [...line.matchAll(/([A-Za-z_][A-Za-z0-9_]*)=([A-Z][A-Z0-9_]*)\b/gu)]
        // Identity, label tokens, and per-message HMAC source refs are per-message facts, not stage decisions.
        .filter((match) => !(match[1] ?? '').endsWith('Token') && match[1] !== 'sourceMessageRef')
        .map((match): [string, string] => [match[1] ?? '', match[2] ?? ''])
        .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
      return { event, enums }
    })
}

function renderEntry(entry: LedgerEntry, keep: (field: string) => boolean): string {
  const enums = entry.enums.filter(([field]) => keep(field)).map(([field, value]) => `${field}=${value}`)
  return `${entry.event} ${enums.join(' ')}`
}

/** Decisions only: the source provenance is stripped out. Must be EQUAL. */
function decisionLedger(logs: readonly string[]): string[] {
  return ledgerEntries(logs).map((entry) => renderEntry(entry, (f) => !SOURCE_PROVENANCE_FIELDS.has(f)))
}

/** The full ledger, provenance included — used only to locate the differences. */
function rawLedger(logs: readonly string[]): string[] {
  return ledgerEntries(logs).map((entry) => renderEntry(entry, () => true))
}

/**
 * The prompt carries the live runtime clock, which is deliberately real rather
 * than injectable, so two turns started milliseconds apart differ there. That is
 * not a source branch — it is removed before the byte comparison.
 */
function withoutRuntimeClock(prompt: string): string {
  return prompt.replace(/[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z/gu, '<RUNTIME_CLOCK>')
}

function eventSequence(logs: readonly string[]): string[] {
  return ledgerEntries(logs).map((entry) => entry.event)
}

/** Stage markers that prove the interesting stages really ran for a turn. */
const REQUIRED_STAGES = ['AGENT_REQUEST_DEADLINE', 'GROUP_CONTEXT_RENDER'] as const

function requireStages(logs: readonly string[], label: string): void {
  const events = new Set(eventSequence(logs))
  for (const stage of REQUIRED_STAGES) {
    assert(events.has(stage), `${label}: stage ${stage} never ran`)
  }
}

// ------------------------------------------------------------------ the cases

/** The WeChat picker's own token: the native source, unchanged. */
async function caseNativeMention(): Promise<void> {
  const harness = createHarness()
  try {
    const content = `${BOT_TOKEN}在吗`
    const result = await deliver(harness, {
      content,
      msgId: 'ea-native',
      isMentioned: true,
      explicitlyAddressed: true,
      activationSource: 'NATIVE_MENTION',
    })
    realLog(describeOutcome('native-mention', result))

    assert(result.status === 'AGENT_RESULT', `native was not admitted: ${result.status}`)
    assert(result.policy.status === 'PROCESS', `native policy=${result.policy.status}`)
    assert(harness.finalCalls.length === 1, `native reached the LLM ${harness.finalCalls.length} times`)
    assert(result.outboundCommand !== null, 'native produced no outbound command')
    const facts = sourceFacts(result)
    assert(facts.isMentioned === true, `native isMentioned=${facts.isMentioned}`)
    assert(facts.activationSource === 'NATIVE_MENTION', `native activationSource=${facts.activationSource}`)
    assert(explicitlyAddressedOf(result) === true, 'native was not explicitly addressed')
    // The native token is still removed from the prompt, exactly as before.
    assert(!harness.finalCalls[0]!.includes(MENTION_SEPARATOR), 'native leaked the mention separator')
  } finally {
    harness.restore()
  }
}

/**
 * The same four positions a hand-written `@bot` can take. The Agent reads the
 * verdict, so the position cannot matter — and none of them may become a native
 * mention.
 */
async function caseTextMentionPositions(): Promise<void> {
  const bodies: Array<[string, string]> = [
    ['head', '@椰椰 在吗'],
    ['tail', '在吗 @椰椰'],
    ['middle', '帮 @椰椰 看看'],
    ['glued-tail', '那帮我吆喝两声@椰椰'],
  ]

  const harness = createHarness()
  try {
    let index = 0
    for (const [position, content] of bodies) {
      const result = await deliver(harness, {
        content,
        msgId: `ea-text-${position}`,
        isMentioned: false,
        explicitlyAddressed: true,
        activationSource: 'TEXT_MENTION',
        spans: [],
      })
      realLog(describeOutcome(`text-mention/${position}`, result))

      assert(result.status === 'AGENT_RESULT', `${position} was not admitted: ${result.status}`)
      assert(result.policy.status === 'PROCESS', `${position} policy=${result.policy.status}`)
      assert(result.outboundCommand !== null, `${position} produced no outbound command`)
      const facts = sourceFacts(result)
      // The native verdict is NOT faked: no token, no span, isMentioned false.
      assert(facts.isMentioned === false, `${position} isMentioned=${facts.isMentioned}`)
      assert(facts.activationSource === 'TEXT_MENTION', `${position} activationSource=${facts.activationSource}`)
      assert(explicitlyAddressedOf(result) === true, `${position} was not explicitly addressed`)
      index += 1
    }
    assert(index === bodies.length, 'not every position was exercised')
    assert(harness.finalCalls.length === bodies.length, `positions reached the LLM ${harness.finalCalls.length} times`)
    // No native span exists for a hand-written name, so nothing may be stripped.
    for (const call of harness.finalCalls) {
      assert(call.includes('@椰椰'), 'a hand-written mention was silently stripped from the prompt')
    }
  } finally {
    harness.restore()
  }
}

/** Ordinary mentions of the name: no `@`, no verdict, no reply. */
async function caseOrdinaryMentionStaysIgnored(): Promise<void> {
  const harness = createHarness()
  try {
    for (const [label, content] of [['bare-name', '椰椰在吗'], ['about-the-bot', '刚才椰椰说了什么']] as const) {
      const result = await deliver(harness, {
        content,
        msgId: `ea-ordinary-${label}`,
        isMentioned: false,
        explicitlyAddressed: false,
        activationSource: 'NONE',
      })
      realLog(describeOutcome(`ordinary/${label}`, result))

      assert(result.status === 'IGNORED', `${label} was not ignored: ${result.status}`)
      assert(result.policy.reason === 'GROUP_MENTION_REQUIRED', `${label} reason=${result.policy.reason}`)
      assert(explicitlyAddressedOf(result) === false, `${label} was explicitly addressed`)
    }
    assert(harness.finalCalls.length === 0, 'an ordinary mention reached the LLM')
    assert(harness.continuation.counts().scopes === 0, 'an ordinary mention opened a continuation session')
  } finally {
    harness.restore()
  }
}

/**
 * The Agent does not parse the body. A `@椰椰` that the runtime never declared is
 * still group chatter — which is exactly what keeps a member quoting the bot's
 * name from waking it, and what keeps quoted history inert.
 */
async function caseAgentPerformsNoTextParsing(): Promise<void> {
  const harness = createHarness()
  try {
    // The wire carries NO verdict at all, yet the body holds exactly the
    // hand-written shape the Hook would flag.
    const result = await deliver(harness, {
      content: '他刚才说 @椰椰 那句话',
      msgId: 'ea-no-verdict',
      isMentioned: false,
      spans: [],
    })
    realLog(describeOutcome('agent/text-is-not-a-trigger', result))

    assert(result.status === 'IGNORED', `text alone was admitted: ${result.status}`)
    assert(explicitlyAddressedOf(result) === false, 'text alone produced an explicit address')
    assert(harness.finalCalls.length === 0, 'text alone reached the LLM')
  } finally {
    harness.restore()
  }
}

/**
 * TYPE=49 quote protection. The quoted history carries a hand-written `@椰椰`;
 * the current body says nothing to the bot. The verdict is false, so the turn
 * stays ignored — and when the current body DOES address the bot, the same quote
 * is admitted.
 */
async function caseQuotedHistoryCannotTrigger(): Promise<void> {
  const quoted = { text: '@椰椰 之前说过这句话', speakerRelation: 'OTHER_MEMBER' }

  const harness = createHarness()
  try {
    const idle = await deliver(harness, {
      content: '确实',
      msgId: 'ea-quote-idle',
      isMentioned: false,
      explicitlyAddressed: false,
      activationSource: 'NONE',
      spans: [],
      quoted,
      rawMessageType: 49,
    })
    realLog(describeOutcome('quote/history-only', idle))
    assert(idle.status === 'IGNORED', `quoted history triggered: ${idle.status}`)
    assert(explicitlyAddressedOf(idle) === false, 'quoted history produced an explicit address')

    const addressed = await deliver(harness, {
      content: '确实 @椰椰',
      msgId: 'ea-quote-current',
      isMentioned: false,
      explicitlyAddressed: true,
      activationSource: 'TEXT_MENTION',
      spans: [],
      quoted,
      rawMessageType: 49,
    })
    realLog(describeOutcome('quote/current-body-addressed', addressed))
    assert(addressed.status === 'AGENT_RESULT', `an addressed quote body was dropped: ${addressed.status}`)
    assert(addressed.policy.status === 'PROCESS', `addressed quote policy=${addressed.policy.status}`)
    assert(addressed.outboundCommand !== null, 'an addressed quote produced no outbound command')
    assert(harness.finalCalls.length === 1, `the quote run reached the LLM ${harness.finalCalls.length} times`)
  } finally {
    harness.restore()
  }
}

/**
 * Compatibility. An older runtime publishes only `isMentioned`; the verdict is
 * then derived from the existing convention, so no native mention is ever lost to
 * the upgrade — and a contradictory `explicitlyAddressed: false` cannot revoke
 * one, because the native claim is the stronger fact.
 */
async function caseBackwardCompatibility(): Promise<void> {
  const harness = createHarness()
  try {
    const legacy = await deliver(harness, {
      content: `${BOT_TOKEN}在吗`,
      msgId: 'ea-legacy-wire',
      isMentioned: true,
    })
    realLog(describeOutcome('compat/legacy-wire-native', legacy))
    assert(legacy.status === 'AGENT_RESULT', `a legacy native mention was lost: ${legacy.status}`)
    const facts = sourceFacts(legacy)
    assert(facts.explicitlyAddressed ?? false, 'legacy native mention lost the unified verdict')
    assert(facts.activationSource === 'NATIVE_MENTION', `legacy activationSource=${facts.activationSource}`)

    const contradictory = await deliver(harness, {
      content: `${BOT_TOKEN}在吗`,
      msgId: 'ea-contradictory',
      isMentioned: true,
      explicitlyAddressed: false,
      activationSource: 'NONE',
    })
    realLog(describeOutcome('compat/contradictory-native-wins', contradictory))
    assert(contradictory.status === 'AGENT_RESULT', `a native mention was revoked: ${contradictory.status}`)
    assert(explicitlyAddressedOf(contradictory) === true, 'a native mention was revoked by the text field')
    assert(sourceFacts(contradictory).activationSource === 'NATIVE_MENTION',
      'the native source label was not preserved')
  } finally {
    harness.restore()
  }
}

/**
 * The passive ambience envelope is not an address channel. A producer that routes
 * an addressed turn into it is defective, and honouring it would let a message
 * the user addressed travel as context with no reply.
 */
async function casePassiveEnvelopeRejectsAnAddress(): Promise<void> {
  const harness = createHarness()
  try {
    // An addressed turn routed into the ambience envelope: the passive
    // normalizer must fail closed rather than let it travel as context.
    const passive = normalizePassiveContextMessage({
      ...wireFor({ content: '在吗 @椰椰', msgId: 'ea-passive-conflict', isMentioned: false, spans: [] }),
      explicitlyAddressed: true,
      activationSource: 'TEXT_MENTION',
    })
    realLog(`[EXPLICIT_ADDRESS] case=passive-conflict result=${passive.status === 'INVALID' ? passive.reason : passive.status}`)
    assert(passive.status === 'INVALID', 'an addressed turn was accepted as ambient context')
    assert(passive.reason === 'PASSIVE_CONTEXT_EXPLICIT_ADDRESS_CONFLICT',
      `passive conflict reason=${passive.reason}`)

    // The unaddressed shape is unaffected: ambience still works.
    const ambient = normalizePassiveContextMessage({
      ...wireFor({ content: '今天菜价怎么样', msgId: 'ea-passive-ambient', isMentioned: false, spans: [] }),
      explicitlyAddressed: false,
      activationSource: 'NONE',
    })
    assert(ambient.status === 'VALID', `the ordinary ambient shape was refused: ${ambient.status}`)
  } finally {
    harness.restore()
  }
}

/**
 * PATH CONVERGENCE, the strong form.
 *
 * The two turns differ ONLY in the source fields (`isMentioned`,
 * `activationSource`) — the same body, the same span claim, the same
 * user-content span — so if any downstream stage branched on the source, the
 * ledgers would differ.
 *
 * The ledgers must be EQUAL: same stages, same order, same enum decisions at each
 * stage. Plus the observable collaborator state: one LLM call each, the same
 * continuation scope opened, the same outbound command.
 */
async function caseSourceOnlyDifferenceConverges(): Promise<void> {
  const nativeHarness = createHarness()
  const textHarness = createHarness()
  try {
    const body = '在吗'
    const native = await deliver(nativeHarness, {
      content: body,
      msgId: 'ea-converge-native',
      isMentioned: true,
      explicitlyAddressed: true,
      activationSource: 'NATIVE_MENTION',
      spans: [],
    })
    const text = await deliver(textHarness, {
      content: body,
      msgId: 'ea-converge-text',
      isMentioned: false,
      explicitlyAddressed: true,
      activationSource: 'TEXT_MENTION',
      spans: [],
    })
    realLog(describeOutcome('converge/native', native))
    realLog(describeOutcome('converge/text', text))

    requireStages(nativeHarness.logs, 'native')
    requireStages(textHarness.logs, 'text')

    // 1. Same verdict from the same production call.
    assert(native.status === 'AGENT_RESULT' && text.status === 'AGENT_RESULT',
      `convergence: status ${native.status} vs ${text.status}`)
    assert(native.policy.status === text.policy.status, 'convergence: different policy status')

    // 2. The WHOLE pipeline is byte-identical once the source provenance is
    //    removed: same stages, same order, same enum decisions at each of them.
    //    A single stage that branched on `isMentioned` / `activationSource` would
    //    show up here as a diverging entry.
    const nativeDecisions = decisionLedger(nativeHarness.logs)
    const textDecisions = decisionLedger(textHarness.logs)
    assert(nativeDecisions.length === textDecisions.length,
      `convergence: ${nativeDecisions.length} vs ${textDecisions.length} stages`)
    const divergence = nativeDecisions
      .map((entry, index) => (entry === textDecisions[index] ? null : `native=[${entry}] text=[${textDecisions[index]}]`))
      .filter((entry): entry is string => entry !== null)
    assert(divergence.length === 0,
      `convergence: ${divergence.length} stage decision(s) branched on the source -> ${divergence.join(' ;; ')}`)

    // 2b. ...and the difference really was there, and really was confined to the
    //     provenance fields. Without this the equality above could pass on two
    //     identical fixtures and prove nothing.
    const nativeRaw = rawLedger(nativeHarness.logs)
    const textRaw = rawLedger(textHarness.logs)
    const provenanceDiffs = nativeRaw
      .map((entry, index) => (entry === textRaw[index] ? null : { native: entry, text: textRaw[index] ?? '' }))
      .filter((entry): entry is { native: string; text: string } => entry !== null)
    assert(provenanceDiffs.length > 0,
      'convergence: the native and hand-written fixtures produced identical logs, so nothing was compared')
    assert(
      provenanceDiffs.every(({ native: line, text: other }) => {
        const stripped = (entry: string): string =>
          entry.split(' ').filter((word) => !PROVENANCE_IN_LINE.test(word)).join(' ')
        return stripped(line) === stripped(other)
      }),
      `convergence: a stage diverged for a non-source reason -> ${provenanceDiffs
        .map(({ native: line, text: other }) => `[${line}] vs [${other}]`)
        .join(' ;; ')}`,
    )
    assert(provenanceDiffs.some(({ native: line }) => /mentionState=MENTIONED/u.test(line)),
      'convergence: the native fixture never reported its native verdict')
    assert(provenanceDiffs.some(({ text: line }) => /mentionState=NOT_MENTIONED/u.test(line)),
      'convergence: the hand-written fixture never reported a non-native verdict')

    // 3. Same collaborator state: the LLM, the continuation scope and the
    //    requester-local transcript all advanced identically.
    assert(nativeHarness.finalCalls.length === 1 && textHarness.finalCalls.length === 1,
      'convergence: not exactly one LLM call each')
    const nativePrompt = withoutRuntimeClock(nativeHarness.finalCalls[0] ?? '')
    const textPrompt = withoutRuntimeClock(textHarness.finalCalls[0] ?? '')
    assert(nativePrompt === textPrompt,
      `convergence: the model prompt differed\n  native=${JSON.stringify(nativePrompt)}\n  text=${JSON.stringify(textPrompt)}`)
    assert(nativeHarness.continuation.counts().scopes === textHarness.continuation.counts().scopes,
      'convergence: different continuation scope counts')
    // The continuation/suppression stage is entered only through the unified
    // address gate, and its own state is released by the end of the turn — so the
    // recorded CALL SEQUENCE is the evidence that the stage ran and decided the
    // same way for both sources.
    const nativeContinuation = nativeHarness.continuation.calls
    const textContinuation = textHarness.continuation.calls
    realLog(`[EXPLICIT_ADDRESS] case=converge/continuation native=[${nativeContinuation.join(' | ')}] text=[${textContinuation.join(' | ')}]`)
    assert(nativeContinuation.length > 0 && textContinuation.length > 0,
      'convergence: the continuation/suppression stage never ran')
    assert(nativeContinuation.join(' | ') === textContinuation.join(' | '),
      `convergence: the continuation stage differed -> native=[${nativeContinuation.join(' | ')}] text=[${textContinuation.join(' | ')}]`)
    const nativeCounts = nativeHarness.continuation.counts()
    const textCounts = textHarness.continuation.counts()
    assert(JSON.stringify(nativeCounts) === JSON.stringify(textCounts),
      `convergence: continuation state differed -> ${JSON.stringify(nativeCounts)} vs ${JSON.stringify(textCounts)}`)
    const nativeActive = nativeHarness.continuation.getActive({ groupConversationId: ROOM, requesterId: REQUESTER })
    const textActive = textHarness.continuation.getActive({ groupConversationId: ROOM, requesterId: REQUESTER })
    assert(JSON.stringify(nativeActive) === JSON.stringify(textActive),
      'convergence: the active continuation session differed')
    assert(
      nativeHarness.requesterLocal.count(ROOM, REQUESTER) === textHarness.requesterLocal.count(ROOM, REQUESTER),
      'convergence: different requester-local transcript lengths',
    )
    assert(nativeHarness.requesterLocal.count(ROOM, REQUESTER) === 1,
      'convergence: the requester-local transcript stage did not run')

    // 4. Same outbound, down to the destination and the text.
    const nativeOutbound = admitted(native, 'converge/native').outboundCommand
    const textOutbound = admitted(text, 'converge/text').outboundCommand
    assert(nativeOutbound.conversationType === textOutbound.conversationType, 'convergence: outbound type differs')
    assert(nativeOutbound.conversationId === textOutbound.conversationId, 'convergence: outbound target differs')
    assert(nativeOutbound.text === textOutbound.text, 'convergence: outbound text differs')

    // 5. Only the source facts differ — nothing else.
    const nativeFacts = sourceFacts(native)
    const textFacts = sourceFacts(text)
    assert(nativeFacts.isMentioned === true && textFacts.isMentioned === false,
      'convergence: the fixtures did not differ in the native verdict')
    assert(nativeFacts.activationSource === 'NATIVE_MENTION' && textFacts.activationSource === 'TEXT_MENTION',
      'convergence: the fixtures did not differ in the source label')
  } finally {
    nativeHarness.restore()
    textHarness.restore()
  }
}

/**
 * PATH CONVERGENCE, the realistic form: a real native token body versus a real
 * hand-written body. Their canonical texts legitimately differ (a native token is
 * removed, a hand-written one is the user's own text), so the comparison is the
 * STAGE SEQUENCE: no stage may be added, removed or reordered by the source.
 */
async function caseRealisticBodiesShareTheStageSequence(): Promise<void> {
  const nativeHarness = createHarness()
  const textHarness = createHarness()
  try {
    const native = await deliver(nativeHarness, {
      content: `${BOT_TOKEN}在吗`,
      msgId: 'ea-real-native',
      isMentioned: true,
      explicitlyAddressed: true,
      activationSource: 'NATIVE_MENTION',
    })
    const text = await deliver(textHarness, {
      content: '在吗 @椰椰',
      msgId: 'ea-real-text',
      isMentioned: false,
      explicitlyAddressed: true,
      activationSource: 'TEXT_MENTION',
      spans: [],
    })
    requireStages(nativeHarness.logs, 'native')
    requireStages(textHarness.logs, 'text')

    const nativeEvents = eventSequence(nativeHarness.logs)
    const textEvents = eventSequence(textHarness.logs)
    realLog(`[EXPLICIT_ADDRESS] case=converge/realistic stages=${nativeEvents.length}`)
    assert(nativeEvents.length > 0, 'no stages were recorded')
    assert(nativeEvents.join('>') === textEvents.join('>'),
      `convergence: stage sequences differ\n  native=${nativeEvents.join('>')}\n  text=${textEvents.join('>')}`)

    assert(native.status === 'AGENT_RESULT' && text.status === 'AGENT_RESULT',
      'convergence: one of the realistic turns was not admitted')
    assert(native.outboundCommand !== null && text.outboundCommand !== null,
      'convergence: one of the realistic turns produced no outbound command')
    assert(native.outboundCommand.conversationId === text.outboundCommand.conversationId,
      'convergence: realistic outbound targets differ')
    assert(nativeHarness.finalCalls.length === 1 && textHarness.finalCalls.length === 1,
      'convergence: realistic turns did not each reach the LLM exactly once')
  } finally {
    nativeHarness.restore()
    textHarness.restore()
  }
}

// ------------------------------------------------------------------ execution

const CASES: Array<[string, () => Promise<void>]> = [
  ['native-mention-admitted-and-labelled', caseNativeMention],
  ['text-mention-admitted-at-every-position', caseTextMentionPositions],
  ['ordinary-mention-stays-ignored', caseOrdinaryMentionStaysIgnored],
  ['agent-performs-no-text-parsing', caseAgentPerformsNoTextParsing],
  ['quoted-history-cannot-trigger', caseQuotedHistoryCannotTrigger],
  ['backward-compatible-native-mention', caseBackwardCompatibility],
  ['passive-envelope-rejects-an-address', casePassiveEnvelopeRejectsAnAddress],
  ['source-only-difference-converges', caseSourceOnlyDifferenceConverges],
  ['realistic-bodies-share-the-stage-sequence', caseRealisticBodiesShareTheStageSequence],
]

let failures = 0
for (const [name, run] of CASES) {
  try {
    await run()
    console.log(`[EXPLICIT_ADDRESS_CASE] name=${name} result=PASS`)
  } catch (error) {
    failures += 1
    console.log(
      `[EXPLICIT_ADDRESS_CASE] name=${name} result=FAIL message=${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

cleanup()
console.log(`[EXPLICIT_ADDRESS_SUMMARY] cases=${CASES.length} failures=${failures}`)
if (failures > 0) {
  console.log('[EXPLICIT_ADDRESS] result=BLOCKED')
  process.exitCode = 1
} else {
  console.log('[EXPLICIT_ADDRESS] result=PASS')
}
