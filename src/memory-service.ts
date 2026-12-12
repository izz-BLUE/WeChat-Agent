/**
 * Memory service: trigger policy, scope selection, retrieval and writes.
 *
 * HISTORICAL_SEMANTIC (v02 `MemoryService.cs`), migrated one-to-one unless
 * marked CURRENT_MIGRATION_DECISION:
 *  - auto batch threshold 8, chat-triggered threshold 3, 5-minute timer that
 *    flushes buffers with at least 3 pending messages;
 *  - pending buffer capped at 32 messages, restored when a flush fails;
 *  - GROUP retrieval = conversation GROUP/SHARED + the current requester's
 *    personal scope (OWNER/SHARED for an owner, MEMBER/SHARED otherwise);
 *    PRIVATE is never read in GROUP;
 *  - GROUP writes are always SHARED; personal writes go to the requester's own
 *    scope id; a candidate whose scope contradicts the requester role is dropped;
 *  - explicit "记住" is OWNER-only, resolved through the trusted role fact;
 *  - eligibility 30 records, final injection 4 records, lexical relevance;
 *  - duplicate content inside one scope is skipped, write failures are explicit.
 *
 * CURRENT_MIGRATION_DECISION:
 *  - memory is enabled for GROUP only. DIRECT identity is still UNVERIFIED, so
 *    DIRECT reads and writes are skipped instead of keying personal memory on an
 *    unverified id;
 *  - the pending buffer is keyed by (conversation, requester) instead of
 *    conversation, so a batch can never attribute one requester's facts to
 *    another (historical buffers used the last speaker for the whole batch);
 *  - each admitted message is consumed at most once (duplicate MsgId is skipped);
 *  - write validation also rejects over-long content and raw identity markers;
 *  - EVIDENCE FOUNDATION P1: a REPEATED_BEHAVIOR candidate joins an in-memory
 *    cross-batch accumulator (`memory-evidence-accumulator.ts`, sliding 7-day
 *    TTL, never persisted) whose runtime-maintained distinct count decides
 *    admission; every other class keeps the direct per-batch gate decision;
 *  - GROUP retrieval returns the authorize-then-budget WORKING SET
 *    (`authorized-memory-working-set.ts`). The lexical rule is no longer a
 *    visibility gate: `MEMORY_FINAL_LIMIT` bounds the historical explicit
 *    candidate list, while the provider budget is
 *    `MAX_WORKING_MEMORIES` / `MAX_WORKING_MEMORY_CHARS`.
 */
import { randomUUID } from 'node:crypto'
import { sanitizeFinalAnswer } from './final-answer.js'
import { sourceMessageRef } from './identity-observer.js'
import {
  classifyMemoryKind,
  classifyMemorySubject,
  MEMORY_KINDS,
  MEMORY_SUBJECTS,
  isReadableMemoryKind,
  memoryKindWriteRejection,
  type MemoryKind,
  type MemorySubject,
} from './assistant-identity.js'
import {
  buildMemoryProvenance,
  containsRawIdentityMarker,
  MEMORY_MAX_CONTENT_CHARS,
  MEMORY_SCOPE_GROUP,
  MEMORY_SCOPE_MEMBER,
  MEMORY_SCOPE_OWNER,
  MemoryText,
  normalizeCurrentRequesterSelfReference,
  type MemoryAccessRule,
  type MemoryCandidate,
  type MemoryCandidateRejection,
  type MemoryContextItem,
  type MemoryInputMessage,
  type MemoryProvenanceInputEntry,
  type MemoryProvenanceStatus,
  type MemoryRecord,
  type MemoryScopeType,
  type MemorySlot,
  type MemoryWriteStatus,
} from './memory-models.js'
import { isCurrentRequesterPersonalMemory, isCurrentSelfIdentityQuery } from './memory-relevance.js'
import {
  admitAutomaticEvidence,
  deriveMemoryEvidenceConfidence,
  accumulatedRepeatedEvidenceMetadata,
  memoryConfidenceBand,
  REPEATED_EVIDENCE_ADMISSION_THRESHOLD,
  upgradedExplicitEvidence,
  type MemoryEvidenceMetadata,
} from './memory-evidence.js'
import {
  MemoryEvidenceAccumulator,
  normalizeEvidenceKeyContent,
  type EvidenceSourceReference,
} from './memory-evidence-accumulator.js'
import type { BotMentionSpanTrust, UserContentSpanTrust, UserTextShape } from './canonical-user-text.js'
import type { MentionState } from './agent-adapter.js'
import {
  buildAuthorizedMemoryWorkingSet,
  emitMemoryWorkingSet,
  orderForBudget,
  type AuthorizedMemoryWorkingSet,
} from './authorized-memory-working-set.js'
import { MemoryExtractor, type StructuredCompletion } from './memory-extractor.js'
import type { MemoryStore } from './memory-store.js'
import {
  MEMORY_INSPECTION_PAGE_SIZE,
  MEMORY_INSPECTION_MAX_PAGE,
  MEMORY_INSPECTION_MAX_SCAN,
  MEMORY_INSPECTION_ITEM_CHARS,
  memoryInspectionSourceClass,
  projectMemoryInspectionContent,
  type MemoryInspectionResult,
} from './memory-inspection.js'
import type { ConversationType, RequesterRole } from './message-contract.js'
import {
  AddressPreferenceSafetyPolicy,
  isExplicitSelfAddressEvidence,
  parseSelfAddressPreference,
  SELF_ADDRESS_PREFERENCE_REJECT_REPLY,
  normalizeStoredSelfAddressPreference,
} from './self-address-preference.js'
import {
  parseRequesterPreferenceIntent, PRESENTATION_STYLE_SLOTS,
  requesterPreferenceSetting, requesterPreferenceClearReply,
  type PresentationPreference,
} from './requester-preference-management.js'
import {
  isRequestDeadlineExceeded,
  RequestDeadline,
} from './request-deadline.js'
import {
  emitDiagnostic,
  type DiagnosticFields,
  type PersistentRuntimeLogSink,
} from './persistent-runtime-log.js'

export const MEMORY_AUTO_FLUSH_BATCH_SIZE = 8
export const MEMORY_CHAT_FLUSH_MINIMUM = 3
export const MEMORY_ELIGIBLE_LIMIT = 30
export const MEMORY_PERSONAL_ELIGIBLE_RESERVE = 20
export const MEMORY_GROUP_ELIGIBLE_RESERVE = 10
export const MEMORY_FINAL_LIMIT = 4
export const MEMORY_MAX_PENDING_MESSAGES = 32
export const MEMORY_TIMER_INTERVAL_MS = 5 * 60 * 1000
export const MEMORY_SEEN_MESSAGE_LIMIT = 512
export const MEMORY_BACKGROUND_TIMEOUT_MS = 8_000
export const MEMORY_MAX_PERSISTENCE_RETRY_ATTEMPTS = 3
export const MEMORY_MAX_PENDING_PERSISTENCE_RETRIES = 32

/**
 * Admission diagnostic. It is the one line that answers "did this message enter
 * the persistent-memory write entry, and if not, why" — the question the field
 * could not answer when a real `@bot 记住…` message silently became ordinary chat.
 */
export const MEMORY_ADMISSION_EVENT = 'MEMORY_ADMISSION'

/**
 * EVIDENCE FOUNDATION diagnostic. One line per evidence decision: either the
 * gate admitted a candidate's evidence (and the metadata reached a durable
 * record) or it skipped the candidate with a closed-set reason. Fields are the
 * origin, the evidence class, the evidence count and the confidence band —
 * never the memory content, a source message, a scope id or a requester id.
 */
export const MEMORY_EVIDENCE_EVENT = 'MEMORY_EVIDENCE'

/**
 * EVIDENCE FOUNDATION P1 diagnostic for the cross-batch accumulator. One line
 * per REPEATED_BEHAVIOR contribution: PASS (threshold reached), WAITING
 * (pooling), EXPIRED (prior pooled evidence aged out), REJECTED (invalid
 * contribution). Fields are the evidence class, the runtime-maintained count
 * and closed-set results — never the memory content, a scope id, a requester
 * id or a conversation id.
 */
export const MEMORY_EVIDENCE_ACCUMULATOR_EVENT = 'MEMORY_EVIDENCE_ACCUMULATOR'

/**
 * READ PATH V2 — the one aggregated retrieval diagnostic.
 *
 * Answers, per request, which of the silent stages removed an authorized record:
 * the store bound (`*StoreTruncatedCount > 0`), a readability rule
 * (`*Dropped*Count`), the requester-scope filter, or the personal/group quota
 * (`*QuotaDroppedCount`). Counts and enums only; there is deliberately no
 * per-record candidate/filter event.
 */
export const MEMORY_RETRIEVAL_EVENT = 'MEMORY_RETRIEVAL'

/** Structured flush-lifecycle diagnostic for automatic memory extraction. */
export const MEMORY_FLUSH_EVENT = 'MEMORY_FLUSH'

/** Structured per-candidate decision diagnostic for automatic memory extraction. */
export const MEMORY_CANDIDATE_EVENT = 'MEMORY_CANDIDATE'

/**
 * Why an explicit-memory entry ended the way it did.
 *
 * Every one of these used to be reported as the same line — `explicitCommand=false
 * reason=NOT_AN_EXPLICIT_COMMAND result=CHAT` — so "the runtime never confirmed a
 * bot mention", "the sentence is not a command", and "there is another line in
 * front of the command" were indistinguishable in the field. They have completely
 * different owners and fixes:
 *
 *  - `ROLE_NOT_OWNER` — authorization, nothing to do with the text;
 *  - `BOT_MENTION_SPAN_UNTRUSTED` — the runtime's mention verdict is missing or
 *    invalid; the side effect is refused on purpose;
 *  - `BODY_PREFIX_PRESENT` — the command is not the first line of the canonical
 *    body, so something precedes it. The blocker name says "a line precedes the
 *    command"; whether that line is runtime transport framing or genuine user
 *    content (a quoted message, a line the user typed) is NOT decided here, and the
 *    shape facts in the same log line are what settles it;
 *  - `GRAMMAR_MISS` — a single-line body that is simply not a memory command shape;
 *  - `SHAPE_UNKNOWN` — the caller supplied no structural facts, so no finer answer
 *    is claimed.
 */
export type MemoryAdmissionBlocker =
  | 'NONE'
  | 'ROLE_NOT_OWNER'
  | 'USER_CONTENT_SPAN_UNTRUSTED'
  | 'BOT_MENTION_SPAN_UNTRUSTED'
  | 'BODY_PREFIX_PRESENT'
  | 'GRAMMAR_MISS'
  | 'SHAPE_UNKNOWN'

/**
 * EXPLICIT MEMORY ADMISSION — a high-precision side-effect gate.
 *
 * Persistent memory writes, updates and deletes are side effects, and admission
 * to them is the only thing this grammar decides. It is NOT conversation
 * understanding: nothing here decides what a sentence means, and a sentence that
 * fails the gate is not "not a memory command" — it is simply handled as ordinary
 * chat, where the contextual working set already gives the final model what it
 * needs.
 *
 * The asymmetry is deliberate: a missed command becomes a normal chat turn,
 * while a false admission swallows a normal chat turn into a memory write that
 * then fails closed ("这条记忆没有保存成功。"). So the gate requires a verb in
 * COMMAND POSITION and, for DELETE / FORGET / UPDATE, an explicit memory object.
 *
 * What each pattern rejects, and why it matters:
 *  - `我忘记带钥匙了` / `我忘记密码了` / `他忘掉带文件了`: the verb is not in command
 *    position, so a statement about one's own forgetfulness never becomes a
 *    memory delete;
 *  - `这个文件删掉了吗`: same, and a yes/no question never becomes a delete;
 *  - `把按钮改成蓝色` / `把接口改成 POST` / `这个字段改成 varchar`: no first-person
 *    memory attribute is being changed, so ordinary edit requests stay chat;
 *  - `记住了吗` / `记住吧`: a verb followed by a perfective or modal particle is a
 *    statement or a recall question, not an imperative.
 *
 * TRANSPORT FRAMING IS NOT THIS LAYER'S BUSINESS. The body arrives here as the
 * CANONICAL USER TEXT (`canonical-user-text.ts`): the mention envelope has
 * already been removed at the Agent ingress, by the contract's own token rule.
 * This gate therefore anchors on the first character of real user content and
 * never re-parses `@name`, separators or line structure. The previous revision
 * did strip an envelope here, and assuming the envelope was at the start of the
 * raw body is exactly how a real "@bot 记住…" message silently failed admission
 * in the field.
 *
 * Kept out on purpose (each would be a step toward a natural-language rule
 * library): any-position keyword matching, fuzzy "sounds like a command" forms,
 * `把…删掉` verb-final phrasing, tolerating an arbitrary prefix, and synonyms
 * beyond the closed sets below. If the verb or object lists start growing, the
 * answer is to let the sentence fall through to chat, not to add words.
 */

/** Optional politeness marker; the command verb still has to follow it. */
const POLITE_PREFIX = '(?:请|麻烦|帮我|替我|给我)'
/** A trailing particle turns an imperative into a statement or a question. */
const NOT_STATEMENT_OR_QUESTION = '(?!了|吗|没|不|吧|呢|？|\\?|$)'
/**
 * The closed set of first-person attributes the runtime can actually store. It is
 * what keeps `把我的代号改成…` (a memory update) apart from `把我的头像改成…`
 * (a client-side edit) without any sentence parsing.
 */
const MEMORY_NAME_ATTRIBUTE = '(?:名字|姓名)'
const MEMORY_ATTRIBUTE_OBJECT = `(?:记忆|代号|${MEMORY_NAME_ATTRIBUTE}|称呼|昵称|资料)`
const UPDATE_VERB = '(?:改成|改为|换成|更新成|更新为)'
/**
 * Closed DELETE / FORGET object grammar. A free target is allowed only after a
 * phrase that already names something previously stored; a bare delete verb
 * never admits whatever arbitrary text happens to follow it.
 */
const MEMORY_DELETE_OBJECT = [
  '(?:记忆|这条记忆|那条记忆)',
  `我的${MEMORY_ATTRIBUTE_OBJECT}(?:是|叫|为)[^，,。！!？?\\s]{1,32}`,
  `我(?:之前|上次|以前)(?:让你记住|说过要记住)的(?:那条|内容|记忆|[^，,。！!？?\\s]{1,32})`,
  `我(?:之前|上次|以前)说的${MEMORY_ATTRIBUTE_OBJECT}`,
  `(?:刚才|之前|上次|以前)(?:记|记住|保存)的(?:那条|内容|记忆|[^，,。！!？?\\s]{1,32})`,
].join('|')
const MEMORY_DELETE_OBJECT_PATTERN = `(?:${MEMORY_DELETE_OBJECT})`
const MEMORY_DELETE_OBJECT_BOUNDARY = '(?=$|[，,。！!\\s])'

const EXPLICIT_MEMORY_ADD = new RegExp(`^${POLITE_PREFIX}?(?:记住|记一下|记下来|记着)${NOT_STATEMENT_OR_QUESTION}`, 'u')
const MEMORY_DELETE_VERB = `^${POLITE_PREFIX}?(?:忘记|忘掉|删掉|删除)\\s*`
const EXPLICIT_MEMORY_DELETE = new RegExp(`${MEMORY_DELETE_VERB}${MEMORY_DELETE_OBJECT_PATTERN}${MEMORY_DELETE_OBJECT_BOUNDARY}`, 'u')

const EXPLICIT_MEMORY_COMMAND_PATTERNS: readonly RegExp[] = [
  EXPLICIT_MEMORY_ADD,
  EXPLICIT_MEMORY_DELETE,
  // UPDATE of the memory itself.
  new RegExp(`^${POLITE_PREFIX}?(?:修改|更新|改一下)(?:一下)?记忆`, 'u'),
  // UPDATE of a first-person attribute, in the 把-construction.
  new RegExp(`^把(?:我|咱)(?:的)?${MEMORY_ATTRIBUTE_OBJECT}${UPDATE_VERB}`, 'u'),
  // UPDATE of something explicitly remembered earlier; the object noun is free
  // because `之前记的` already names a stored item.
  new RegExp(`^把(?:之前|上次|原来|以前|刚刚)(?:记|说|存|提)(?:的|过)[^，,。！!？?\\s]{0,16}${UPDATE_VERB}`, 'u'),
]

/**
 * True when the text is an explicit, unambiguous memory side-effect command.
 *
 * Anchored, deterministic and cheap: no provider call, no state, no scoring. It
 * runs before the mutation structured completion and is the only thing that can
 * let a message reach it. The input is the canonical user text, so the command
 * must open the sentence.
 */
export function isExplicitMemoryCommand(text: string): boolean {
  const command = text.trim()
  if (command.length === 0) {
    return false
  }
  return EXPLICIT_MEMORY_COMMAND_PATTERNS.some((pattern) => pattern.test(command))
}

/** Historical GROUP keywords that route an explicit add to the group scope. */
export const GROUP_SCOPE_KEYWORDS = ['这个群', '本群', '群里', '以后这个群'] as const

const EXPLICIT_GROUP_ADD = new RegExp(
  `^${POLITE_PREFIX}?(?:记住|记一下|记下来|记着)[\\s，,:：]*(?:以后)?(?:(本群|这个群)[里内中]?|(群里))[\\s，,:：]*`,
  'u',
)
const PERSONAL_GROUP_STATEMENT = /^(?:我(?!们)|咱(?!们))/u
const EXPLICIT_GROUP_AGREEMENT = /^(?:的)?(?:共同约定|共同规则|群规|约定|规则|公告)/u
const PERSONAL_ONLY_ADD = /(?:只|仅)(?:记|记录|保存|存)(?:在|到|入)?我的(?:个人)?(?:资料|档案|记忆)(?:里|中)?/u

const REQUESTER_LOCAL_PREFERENCE_KINDS: readonly MemoryKind[] = [
  'ADDRESS_PREFERENCE',
  'CONTENT_PREFERENCE',
  'SOFT_STYLE_PREFERENCE',
]

export interface MemoryObservation {
  messageId: string
  /** Active Agent request correlation ID (never derived from raw messageId). */
  requestId?: string
  conversationType: ConversationType
  conversationId: string
  requesterId: string
  requesterRole: RequesterRole
  /** Runtime pseudonymous speaker label; never a raw identity. */
  speakerLabel: string
  text: string
  timestamp: number
  /** True when this message triggered a chat turn (historical `chatTriggered`). */
  chatTriggered: boolean
}

export interface MemoryReadRequest {
  conversationType: ConversationType
  conversationId: string
  requesterId: string
  requesterRole: RequesterRole
  question: string
  /**
   * READ PATH V2 — the Agent request correlation ID, generated once by the
   * receiver and never re-derived here.
   *
   * Optional so every historical caller keeps working unchanged. When absent the
   * memory events carry no correlation field at all; when present the same value
   * ties MEMORY_READ / MEMORY_RETRIEVAL / MEMORY_WORKING_SET /
   * GROUP_CONTEXT_ASSEMBLY / MEMORY_PROMPT_INJECTION / PROVIDER_* together for
   * one user request. It is an opaque `req_<uuid>` label: no identity, no raw
   * message id.
   */
  requestId?: string
  /**
   * Structural facts about the canonical user text, when the caller produced one.
   *
   * Counts and booleans only. They exist so the admission decision is answerable
   * from one log line: "the framing was still attached" and "the requester was not
   * the owner" are different bugs with the same field symptom (an explicit memory
   * command that silently became ordinary chat), and the previous silence could
   * not tell them apart.
   */
  textShape?: UserTextShape
  /**
   * The runtime's own mention verdict for this message.
   *
   * A persistent memory side effect may only be admitted when the message really
   * carries a trusted bot mention token: the runtime decides that, the Agent may not
   * infer it. Absent or invalid facts refuse the side effect (the turn continues as
   * ordinary chat), which is the difference between "a command I could not parse"
   * and "a sentence that was never addressed to me at all".
   */
  mentionState?: MentionState
  botMentionSpanTrust?: BotMentionSpanTrust
  botMentionSpanCount?: number
  userContentSpanTrust?: UserContentSpanTrust
}

export interface ExplicitMemoryRequest extends MemoryReadRequest {
  requestDeadline?: RequestDeadline
  msgIdToken?: string
  /** Active Agent request correlation ID (never derived from raw messageId). */
  requestId?: string
  /** Raw source message ID used only to derive anonymous HMAC provenance; never logged or persisted raw. */
  sourceMessageId?: string
  /** Epoch ms timestamp of the supporting explicit command message. */
  sourceOccurredAt?: number
}

export interface ExplicitMemoryResult {
  handled: boolean
  reply: string
}

export interface MemoryMutation {
  operation: 'ADD' | 'UPDATE' | 'DELETE' | 'NONE'
  target: string | null
  content: string | null
  scope: string | null
  kind: MemoryKind | null
  subject: MemorySubject | null
}

export type MutationParseResult =
  | 'EMPTY_RESPONSE'
  | 'INVALID_JSON'
  | 'SCHEMA_INVALID'
  | 'MODEL_NONE'
  | 'PARSED'

export interface MemoryMutationParseDiagnostics {
  mutation: MemoryMutation
  mutationParseResult: MutationParseResult
  schemaValid: boolean
  contentPresent: boolean
  contentChars: number
}

export interface MemoryServiceOptions {
  store: MemoryStore
  extractor: MemoryExtractor
  /** Structured completion used by the explicit "记住" mutation parser. */
  mutate: StructuredCompletion
  now?: () => number
  idFactory?: () => string
  log?: (message: string) => void
  /**
   * Durable sink for the same diagnostics. When present every
   * `MEMORY_TRIGGER` / `MEMORY_READ` / `MEMORY_WRITE` line is also written to
   * the persistent runtime log, so the memory decisions survive the process;
   * when absent the service stays stdout-only.
   */
  sink?: PersistentRuntimeLogSink
  /** The historical 5-minute timer. Tests disable it and drive flushes directly. */
  enableTimer?: boolean
  timerIntervalMs?: number
  /** Independent timeout for AUTO_CHAT_THRESHOLD, AUTO_BATCH and AUTO_TIMER flushes. */
  backgroundTimeoutMs?: number
  /**
   * P1 cross-batch REPEATED_BEHAVIOR evidence pool (in memory only, never
   * persisted). Defaults to a fresh private pool bound to this service's clock;
   * tests inject one to share or control it.
   */
  accumulator?: MemoryEvidenceAccumulator
}

type MemoryFlushTrigger = 'AUTO_BATCH' | 'AUTO_CHAT_THRESHOLD' | 'AUTO_TIMER'
type MemoryFlushTriggerKind = 'CHAT_TRIGGER' | 'TIMER' | 'OTHER'

function flushTriggerKind(trigger: MemoryFlushTrigger): MemoryFlushTriggerKind {
  if (trigger === 'AUTO_CHAT_THRESHOLD') return 'CHAT_TRIGGER'
  if (trigger === 'AUTO_TIMER') return 'TIMER'
  return 'OTHER'
}

/** Collision-safe persistent key for one member inside one group. */
export function memberScopeId(conversationId: string, requesterId: string): string {
  return `${conversationId.length}:${conversationId}${requesterId.length}:${requesterId}`
}

interface BufferedEntry {
  messageId: string
  requestId?: string
  occurredAt: number
  /** Trusted runtime message timestamp when provided, or null if absent/invalid. */
  sourceOccurredAt: number | null
  sourceMessageRef: string | null
  message: MemoryInputMessage
  preferenceRevisions: Record<PresentationPreference, number>
}

class PendingBuffer {
  private entries: BufferedEntry[] = []
  private flushing = false

  public add(entry: BufferedEntry): number {
    if (this.entries.length >= MEMORY_MAX_PENDING_MESSAGES) {
      this.entries.shift()
    }
    this.entries.push(entry)
    return this.entries.length
  }

  public get count(): number {
    return this.entries.length
  }

  public get isFlushing(): boolean {
    return this.flushing
  }

  public tryBeginFlush(minimum: number): BufferedEntry[] | null {
    if (this.flushing || this.entries.length < minimum) {
      return null
    }
    this.flushing = true
    const batch = this.entries
    this.entries = []
    return batch
  }

  public complete(entries: readonly BufferedEntry[], success: boolean): void {
    if (!success) {
      // Historical `PendingBuffer.Complete`: an unsuccessful flush restores the
      // messages so nothing is silently lost.
      this.entries = [...entries, ...this.entries].slice(-MEMORY_MAX_PENDING_MESSAGES)
    }
    this.flushing = false
  }
}

interface PendingPersistenceRetry {
  record: MemoryRecord
  temporalSlot: boolean
  preferences: readonly PresentationPreference[]
  evidencePreferenceRevisions: ReadonlyArray<Record<PresentationPreference, number>>
  batchId: string
  candidateId: string
  attempts: number
}

interface PendingSlot {
  preferenceRevisions: Record<PresentationPreference, number>
  buffer: PendingBuffer
  persistenceRetries: PendingPersistenceRetry[]
  conversationType: ConversationType
  conversationId: string
  requesterId: string
  requesterRole: RequesterRole
}

export class MemoryService {
  private readonly store: MemoryStore
  private readonly extractor: MemoryExtractor
  private readonly mutate: StructuredCompletion
  private readonly now: () => number
  private readonly idFactory: () => string
  private readonly log: (message: string) => void
  private readonly sink: PersistentRuntimeLogSink | undefined
  private readonly backgroundTimeoutMs: number
  private readonly accumulator: MemoryEvidenceAccumulator
  private readonly slots = new Map<string, PendingSlot>()
  private readonly pendingFlushes = new Set<Promise<void>>()
  private readonly seenMessageIds: string[] = []
  private readonly seen = new Set<string>()
  private timer: NodeJS.Timeout | undefined

  public constructor(options: MemoryServiceOptions) {
    this.store = options.store
    this.extractor = options.extractor
    this.mutate = options.mutate
    this.now = options.now ?? (() => Date.now())
    this.idFactory = options.idFactory ?? (() => randomUUID().replaceAll('-', ''))
    this.log = options.log ?? ((message: string) => console.log(message))
    this.sink = options.sink
    this.backgroundTimeoutMs = options.backgroundTimeoutMs ?? MEMORY_BACKGROUND_TIMEOUT_MS
    if (!Number.isSafeInteger(this.backgroundTimeoutMs) || this.backgroundTimeoutMs <= 0) {
      throw new Error('Memory background timeout must be a positive integer')
    }
    this.accumulator = options.accumulator ?? new MemoryEvidenceAccumulator({ now: this.now })

    if (options.enableTimer === true) {
      this.timer = setInterval(() => this.flushPendingBuffers(), options.timerIntervalMs ?? MEMORY_TIMER_INTERVAL_MS)
      this.timer.unref()
    }
  }

  /**
   * One memory diagnostic: the stdout line the operator already knows, plus the
   * same fields as a durable persistent-log event. Fields are enums, counts and
   * result/reason codes only — never a raw requester id, scope id, conversation
   * id or memory content.
   */
  private emit(event: 'MEMORY_TRIGGER' | 'MEMORY_READ' | 'MEMORY_WRITE', fields: DiagnosticFields): void {
    emitDiagnostic(this.log, this.sink, event, fields)
  }

  private emitTemporalUpdate(fields: {
    slot: MemorySlot
    action: 'INSERT' | 'SUPERSEDE' | 'SKIP'
    replacedCount: number
    result: 'PASS' | 'FAIL'
  }): void {
    emitDiagnostic(this.log, this.sink, 'MEMORY_TEMPORAL_UPDATE', fields)
  }

  /**
   * One `[MEMORY_EVIDENCE]` line per evidence decision. Fields are enums,
   * counts and the confidence BAND only — never a memory content, a source
   * message, a scope id, a requester id or an exact confidence decimal.
   */
  private emitMemoryEvidence(fields: DiagnosticFields): void {
    emitDiagnostic(this.log, this.sink, MEMORY_EVIDENCE_EVENT, fields)
  }

  /**
   * One `[MEMORY_EVIDENCE_ACCUMULATOR]` line per cross-batch contribution.
   * Same privacy contract: enums, counts and closed-set results only.
   */
  private emitMemoryEvidenceAccumulator(fields: DiagnosticFields): void {
    emitDiagnostic(this.log, this.sink, MEMORY_EVIDENCE_ACCUMULATOR_EVENT, fields)
  }

  private emitMemoryFlush(fields: DiagnosticFields): void {
    emitDiagnostic(this.log, this.sink, MEMORY_FLUSH_EVENT, fields)
  }

  private emitMemoryCandidate(fields: DiagnosticFields): void {
    emitDiagnostic(this.log, this.sink, MEMORY_CANDIDATE_EVENT, fields)
  }

  public get isEnabled(): boolean {
    return this.store.isEnabled
  }

  /** Live record count, for diagnostics and acceptance assertions. */
  public get recordCount(): number {
    return this.store.liveRecordCount
  }

  /**
   * Historical `MemoryService.IsExplicitMemoryIntent`, now a high-precision
   * side-effect gate: OWNER-only AND an anchored memory command (see
   * `isExplicitMemoryCommand`). A recall question, a statement about forgetting
   * something, or an ordinary "改成" request is not admitted and follows the
   * normal chat path.
   */
  public isExplicitMemoryIntent(role: RequesterRole, text: string): boolean {
    return role === 'OWNER' && isExplicitMemoryCommand(text)
  }

  /**
   * Whether the runtime proved that this message carries the bot's own native
   * mention token.
   *
   * All three facts are required, and the span count must be positive: a claim of
   * "mentioned, but here are zero tokens" is internally contradictory, so it is
   * treated exactly like a missing claim rather than as permission. This is a safety
   * boundary over a runtime fact, not a language rule — nothing here looks at the
   * text.
   *
   * DELIBERATELY a native-token PROOF gate, not an address gate: it consumes
   * `mentionState`, which keeps its exact native meaning. A hand-written `@bot` is a
   * real explicit address and drives the whole reply path
   * (`explicitlyAddressed`), but it does not fabricate the native token, so a
   * persistent memory mutation stays refused for it — the conservative,
   * fail-closed direction.
   */
  private hasTrustedBotMention(request: ExplicitMemoryRequest): boolean {
    return request.mentionState === 'MENTIONED' &&
      request.botMentionSpanTrust === 'VALID' &&
      (request.botMentionSpanCount ?? 0) > 0
  }

  private hasTrustedUserContentSpan(request: ExplicitMemoryRequest): boolean {
    return request.userContentSpanTrust === 'VALID'
  }

  /**
   * Why this entry did not admit a side effect, derived from structural facts only.
   *
   * No text is inspected beyond the anchored command test that already ran: this
   * classifies the SITUATION (role, runtime mention verdict, body shape) so the field
   * log names the owner of the problem. `BODY_PREFIX_PRESENT` deliberately claims
   * only that a line precedes the command — not that the line is transport framing.
   */
  private admissionBlocker(request: ExplicitMemoryRequest, admitted: boolean): MemoryAdmissionBlocker {
    if (admitted) {
      return 'NONE'
    }
    if (request.requesterRole !== 'OWNER') {
      return 'ROLE_NOT_OWNER'
    }
    if (!this.hasTrustedBotMention(request)) {
      return 'BOT_MENTION_SPAN_UNTRUSTED'
    }
    if (!this.hasTrustedUserContentSpan(request)) {
      return 'USER_CONTENT_SPAN_UNTRUSTED'
    }
    const canonicalLineCount = request.textShape?.canonicalLineCount
    if (canonicalLineCount === undefined) {
      return 'SHAPE_UNKNOWN'
    }
    // The gate is anchored at the start of the canonical text, so a first line that
    // opened a command would have matched; a multi-line body that did not match means
    // something else is in front of the command.
    return canonicalLineCount >= 2 ? 'BODY_PREFIX_PRESENT' : 'GRAMMAR_MISS'
  }

  /**
   * One admission decision per explicit-memory entry point.
   *
   * Fields are enums, counts and booleans only: the role fact, the conversation
   * class, the blocker, the shape of the canonical text (line counts, leading-line
   * class, trust of the runtime's span claim) and the verdict. Never the text, never
   * a mention name, never an id, never an exact offset.
   */
  private emitAdmission(
    request: ExplicitMemoryRequest,
    result: 'ADMITTED' | 'CHAT' | 'SKIPPED',
    reason: string,
  ): void {
    const admitted = result === 'ADMITTED'
    const fields: DiagnosticFields = {
      role: request.requesterRole,
      conversationType: request.conversationType,
      explicitCommand: admitted,
      blocker: this.admissionBlocker(request, admitted),
      result,
      reason,
    }
    if (request.textShape !== undefined) {
      fields.canonicalized = request.textShape.canonicalized
      fields.botMentionSpanCount = request.textShape.botMentionSpanCount
      fields.botMentionSpanValid = request.textShape.botMentionSpanValid
      fields.botMentionSpanAbsent = request.textShape.botMentionSpanAbsent
      fields.userContentSpanTrust = request.textShape.userContentSpanTrust
      fields.invisibleCharacterCount = request.textShape.invisibleCharacterCount
      fields.lineCount = request.textShape.lineCount
      fields.canonicalLineCount = request.textShape.canonicalLineCount
      fields.leadingLineClass = request.textShape.leadingLineClass
      fields.leadingLineLengthBucket = request.textShape.leadingLineLengthBucket
      fields.canonicalBodyPresent = request.textShape.canonicalBodyPresent
    }
    if (request.mentionState !== undefined) {
      fields.mentionState = request.mentionState
    }
    emitDiagnostic(this.log, this.sink, MEMORY_ADMISSION_EVENT, fields)
  }

  /** Admission + buffering. Never writes memory by itself. */
  public observeHumanMessage(
    observation: MemoryObservation,
    _requestDeadline?: RequestDeadline,
    msgIdToken?: string,
  ): void {
    const stableRef = sourceMessageRef(observation.messageId, { requireStableKey: true })
    const observationCorrelation: DiagnosticFields = {
      ...(observation.requestId ? { requestId: observation.requestId } : {}),
      ...(msgIdToken ? { msgIdToken } : {}),
      ...(stableRef ? { sourceMessageRef: stableRef } : {}),
    }
    if (!this.store.isEnabled) {
      this.emit('MEMORY_TRIGGER', { trigger: 'NONE', role: observation.requesterRole, result: 'SKIPPED', reason: 'STORE_UNAVAILABLE', ...observationCorrelation })
      return
    }
    if (observation.conversationType !== 'GROUP') {
      this.emit('MEMORY_TRIGGER', { trigger: 'NONE', role: observation.requesterRole, result: 'SKIPPED', reason: 'DIRECT_IDENTITY_UNVERIFIED', ...observationCorrelation })
      return
    }
    if (!observation.requesterId) {
      this.emit('MEMORY_TRIGGER', { trigger: 'NONE', role: observation.requesterRole, result: 'SKIPPED', reason: 'REQUESTER_IDENTITY_MISSING', ...observationCorrelation })
      return
    }

    const content = MemoryText.normalize(observation.text)
    if (content.length === 0) {
      this.emit('MEMORY_TRIGGER', { trigger: 'NONE', role: observation.requesterRole, result: 'SKIPPED', reason: 'EMPTY_TEXT', ...observationCorrelation })
      return
    }

    const normalizedMessageId = observation.messageId.trim()
    if (normalizedMessageId.length > 0) {
      if (this.seen.has(normalizedMessageId)) {
        this.emit('MEMORY_TRIGGER', { trigger: 'NONE', role: observation.requesterRole, result: 'SKIPPED', reason: 'DUPLICATE_MESSAGE', ...observationCorrelation })
        return
      }
      this.rememberMessage(normalizedMessageId)
    }

    const oppositeRole: RequesterRole = observation.requesterRole === 'OWNER' ? 'MEMBER' : 'OWNER'
    const oppositeKey = `${observation.conversationId}\u0000${observation.requesterId}\u0000${oppositeRole}`
    const oppositeSlot = this.slots.get(oppositeKey)
    if (oppositeSlot !== undefined && oppositeSlot.buffer.count === 0 && !oppositeSlot.buffer.isFlushing &&
        oppositeSlot.persistenceRetries.length === 0) {
      this.slots.delete(oppositeKey)
    }

    const key = `${observation.conversationId}\u0000${observation.requesterId}\u0000${observation.requesterRole}`
    const slot: PendingSlot = this.slots.get(key) ?? {
      buffer: new PendingBuffer(),
      persistenceRetries: [],
      preferenceRevisions: { ADDRESS: 0, DETAIL: 0, TONE: 0, EMOJI: 0 },
      conversationType: observation.conversationType,
      conversationId: observation.conversationId,
      requesterId: observation.requesterId,
      requesterRole: observation.requesterRole,
    }
    this.slots.set(key, slot)

    const sourceOccurredAt = typeof observation.timestamp === 'number' && Number.isFinite(observation.timestamp)
      ? observation.timestamp
      : null
    const occurredAt = sourceOccurredAt ?? this.now()
    const count = slot.buffer.add({
      messageId: normalizedMessageId,
      requestId: observation.requestId,
      occurredAt,
      sourceOccurredAt,
      sourceMessageRef: stableRef,
      preferenceRevisions: { ...slot.preferenceRevisions },
      message: {
        speakerLabel: observation.speakerLabel,
        role: observation.requesterRole,
        content,
      },
    })

    const minimum = count >= MEMORY_AUTO_FLUSH_BATCH_SIZE
      ? MEMORY_AUTO_FLUSH_BATCH_SIZE
      : observation.chatTriggered && count >= MEMORY_CHAT_FLUSH_MINIMUM
        ? MEMORY_CHAT_FLUSH_MINIMUM
        : Number.POSITIVE_INFINITY
    const batch = slot.buffer.tryBeginFlush(minimum)
    if (batch === null) {
      this.emit('MEMORY_TRIGGER', {
        trigger: 'BUFFERED',
        role: observation.requesterRole,
        result: 'PASS',
        pending: count,
        ...observationCorrelation,
      })
      return
    }

    const trigger: MemoryFlushTrigger =
      count >= MEMORY_AUTO_FLUSH_BATCH_SIZE ? 'AUTO_BATCH' : 'AUTO_CHAT_THRESHOLD'
    this.scheduleFlush(slot, batch, trigger, msgIdToken, observation.requestId)
  }

  /** Diagnostic-only fail-closed path for an untrusted GROUP body claim. */
  public reportUntrustedUserContentSpan(role: RequesterRole): void {
    this.emit('MEMORY_TRIGGER', {
      trigger: 'NONE',
      role,
      result: 'SKIPPED',
      reason: 'USER_CONTENT_SPAN_UNTRUSTED',
    })
  }

  /**
   * Deterministic requester-local address preference write. This is deliberately
   * separate from the OWNER-only structured "记住" mutation path: the current
   * requester may choose their own address, but cannot use this path to write
   * any other memory kind or scope.
   */
  public tryHandleSelfAddressPreference(request: ExplicitMemoryRequest): ExplicitMemoryResult {
    const parsed = parseSelfAddressPreference(request.question)
    if (parsed.outcome === 'MISS' || request.conversationType !== 'GROUP') {
      return { handled: false, reply: '' }
    }
    if (!this.hasTrustedBotMention(request) || !this.hasTrustedUserContentSpan(request)) {
      this.emit('MEMORY_TRIGGER', {
        trigger: 'SELF_ADDRESS_PREFERENCE_FAST_PATH',
        role: request.requesterRole,
        result: 'SKIPPED',
        reason: 'UNTRUSTED_FRAMING',
      })
      return { handled: false, reply: '' }
    }

    if (parsed.outcome === 'REJECT') {
      this.emit('MEMORY_WRITE', {
        scope: this.personalScope(request.requesterRole),
        visibility: 'SHARED',
        result: 'FAIL',
        reason: parsed.reason,
      })
      this.emit('MEMORY_TRIGGER', {
        trigger: 'SELF_ADDRESS_PREFERENCE_FAST_PATH',
        role: request.requesterRole,
        result: 'FAIL',
        reason: parsed.reason,
      })
      return { handled: true, reply: SELF_ADDRESS_PREFERENCE_REJECT_REPLY }
    }

    const scopeType = this.personalScope(request.requesterRole)
    const scopeId = this.personalScopeId(request)
    if (!this.store.isEnabled || request.requesterId.trim().length === 0) {
      this.emit('MEMORY_WRITE', {
        scope: scopeType,
        visibility: 'SHARED',
        result: 'FAIL',
        reason: !this.store.isEnabled ? 'STORE_UNAVAILABLE' : 'REQUESTER_IDENTITY_MISSING',
      })
      this.emit('MEMORY_TRIGGER', {
        trigger: 'SELF_ADDRESS_PREFERENCE_FAST_PATH',
        role: request.requesterRole,
        result: 'FAIL',
        reason: !this.store.isEnabled ? 'STORE_UNAVAILABLE' : 'REQUESTER_IDENTITY_MISSING',
      })
      return { handled: true, reply: MEMORY_WRITE_FAILURE_REPLY }
    }

    const rejection = validateContent(parsed.nickname, [request.requesterId, request.conversationId])
    if (rejection !== null) {
      this.emit('MEMORY_WRITE', { scope: scopeType, visibility: 'SHARED', result: 'FAIL', reason: rejection })
      this.emit('MEMORY_TRIGGER', {
        trigger: 'SELF_ADDRESS_PREFERENCE_FAST_PATH',
        role: request.requesterRole,
        result: 'FAIL',
        reason: rejection,
      })
      return { handled: true, reply: MEMORY_WRITE_FAILURE_REPLY }
    }

    const now = this.now()
    const sourceRef = sourceMessageRef(request.sourceMessageId, { requireStableKey: true })
    const provenance = request.sourceMessageId !== undefined
      ? buildMemoryProvenance([{ ref: sourceRef, occurredAt: request.sourceOccurredAt ?? now }])
      : undefined
    // The self-address choice is authoritative explicit evidence. An update of
    // an existing preference keeps the original first-evidence time and counts
    // the new statement; a repeat (store SKIPPED) changes nothing on disk, so
    // the existing record's evidence is never downgraded.
    const previousPreference = this.filterRequesterScopedRecords(
      this.store.retrieve(this.personalScopeRules(request), MEMORY_ELIGIBLE_LIMIT),
      request,
    )
      .find((record) => record.kind === 'ADDRESS_PREFERENCE' && record.subject === 'CURRENT_REQUESTER')
    const evidence = upgradedExplicitEvidence(previousPreference, 'EXPLICIT_SELF_ADDRESS', now)
    const memoryId = this.idFactory()
    const writeOutcome = this.store.upsertAddressPreferenceDetailed({
      memoryId,
      scopeType,
      scopeId,
      content: parsed.nickname,
      contentHash: '',
      visibility: 'SHARED',
      origin: 'EXPLICIT_SELF_ADDRESS',
      sourceConversationType: request.conversationType,
      sourceConversationId: request.conversationId,
      sourceSenderId: request.requesterId,
      createdAt: now,
      updatedAt: now,
      isDeleted: false,
      kind: 'ADDRESS_PREFERENCE',
      subject: 'CURRENT_REQUESTER',
      ...evidence,
      ...(provenance === undefined ? {} : { provenance }),
    }, {
      requestId: request.requestId,
      memoryId,
      mutationOperation: 'UPSERT_ADDRESS',
    })
    const status = writeOutcome.status
    this.emit('MEMORY_WRITE', {
      scope: scopeType,
      visibility: 'SHARED',
      result: status,
      operation: writeOutcome.operation,
      saveResult: writeOutcome.saveResult,
      ...(writeOutcome.memoryId ? { memoryId: writeOutcome.memoryId } : {}),
      ...(writeOutcome.supersededMemoryIds && writeOutcome.supersededMemoryIds.length > 0
        ? { supersededMemoryIds: writeOutcome.supersededMemoryIds.join(',') }
        : {}),
      ...(writeOutcome.failureCategory ? { failureCategory: writeOutcome.failureCategory } : {}),
      ...(request.requestId ? { requestId: request.requestId } : {}),
      ...(sourceRef ? { sourceMessageRef: sourceRef } : {}),
    })
    if (status === 'WRITTEN') {
      this.emitMemoryEvidence({
        origin: 'EXPLICIT_SELF_ADDRESS',
        evidenceType: evidence.evidenceType,
        evidenceCount: evidence.evidenceCount,
        confidenceBand: memoryConfidenceBand(evidence.confidence),
        result: 'ADMITTED',
        reason: 'EVIDENCE_ADMITTED',
      })
    }
    this.emit('MEMORY_TRIGGER', {
      trigger: 'SELF_ADDRESS_PREFERENCE_FAST_PATH',
      role: request.requesterRole,
      result: status === 'WRITTEN' || status === 'SKIPPED' ? 'PASS' : 'FAIL',
      reason: status,
    })
    return status === 'WRITTEN' || status === 'SKIPPED'
      ? { handled: true, reply: `好，以后叫你${parsed.nickname}。` }
      : { handled: true, reply: MEMORY_WRITE_FAILURE_REPLY }
  }

  /** Closed self-preference mutations; no general MEMBER memory write admission. */
  public tryHandleRequesterPreference(request: ExplicitMemoryRequest): ExplicitMemoryResult {
    const intent = parseRequesterPreferenceIntent(request.question)
    if (intent === null || request.conversationType !== 'GROUP') return { handled: false, reply: '' }
    const emit = (result: 'PASS' | 'NOOP' | 'FAIL', reason: 'NONE' | 'UNTRUSTED_FRAMING' | 'STORE_UNAVAILABLE' | 'IDENTITY_MISSING' | 'ADDRESS_MISMATCH' | 'PERSISTENCE_FAILED'): void => {
      emitDiagnostic(this.log, this.sink, 'REQUESTER_PREFERENCE_MUTATION', {
        operation: intent.operation, preference: intent.preference, value: intent.value,
        role: request.requesterRole, result, reason,
      })
    }
    if (!this.hasTrustedBotMention(request) || !this.hasTrustedUserContentSpan(request)) {
      emit('FAIL', 'UNTRUSTED_FRAMING')
      return { handled: false, reply: '' }
    }
    if (!request.requesterId.trim() || !request.conversationId.trim()) {
      emit('FAIL', 'IDENTITY_MISSING')
      return { handled: true, reply: '这个偏好暂时没法修改。' }
    }
    if (!this.store.isEnabled) {
      emit('FAIL', 'STORE_UNAVAILABLE')
      return { handled: true, reply: '记忆功能现在不可用，这个偏好暂时没法修改。' }
    }
    const authorized = this.filterRequesterScopedRecords(
      this.readableRecords(this.store.retrieve(this.personalScopeRules(request), this.store.recordCount)), request,
    ).filter((record) => record.subject === 'CURRENT_REQUESTER')
    if (intent.operation === 'CLEAR') {
      const readStoredAddress = (record: MemoryRecord | undefined): string | null =>
        record === undefined
          ? null
          : normalizeStoredSelfAddressPreference(record.content, {
              trustedStructured: record.origin === 'EXPLICIT_SELF_ADDRESS',
            })
      const targets = authorized.filter((record) => intent.preference === 'ADDRESS'
        ? record.kind === 'ADDRESS_PREFERENCE'
        : record.kind !== 'ADDRESS_PREFERENCE' && record.memorySlot === PRESENTATION_STYLE_SLOTS[intent.preference])
      if (intent.preference === 'ADDRESS' && intent.expectedAddress !== undefined &&
          readStoredAddress(targets[0]) !== intent.expectedAddress) {
        emit('NOOP', 'ADDRESS_MISMATCH')
        return { handled: true, reply: '没有匹配当前自定义称呼，未作修改。' }
      }
      const retired = this.store.retireCurrentPreferenceDetailed(targets, intent.preference, this.now(), {
        requestId: request.requestId,
        mutationOperation: 'RETIRE_PREFERENCE',
      })
      const status = retired.status
      const succeeded = status === 'WRITTEN' || status === 'SKIPPED'
      if (succeeded) this.invalidatePendingPreferenceEvidence(request, intent.preference)
      emit(status === 'WRITTEN' ? 'PASS' : status === 'SKIPPED' ? 'NOOP' : 'FAIL', succeeded ? 'NONE' : 'PERSISTENCE_FAILED')
      return { handled: true, reply: succeeded ? requesterPreferenceClearReply(intent.preference, status === 'WRITTEN') : '这个偏好没有保存成功。' }
    }
    const setting = requesterPreferenceSetting(intent)
    const now = this.now()
    const sourceRef = sourceMessageRef(request.sourceMessageId, { requireStableKey: true })
    const provenance = request.sourceMessageId !== undefined
      ? buildMemoryProvenance([{ ref: sourceRef, occurredAt: request.sourceOccurredAt ?? now }])
      : undefined
    const factOccurredAt = typeof request.sourceOccurredAt === 'number' && Number.isFinite(request.sourceOccurredAt)
      ? request.sourceOccurredAt
      : undefined
    const memoryId = this.idFactory()
    const status = this.store.upsertCurrentSlotDetailed({
      memoryId, scopeType: this.personalScope(request.requesterRole), scopeId: this.personalScopeId(request),
      content: setting.content, contentHash: '', visibility: 'SHARED', origin: 'EXPLICIT_SELF_PREFERENCE',
      sourceConversationType: 'GROUP', sourceConversationId: request.conversationId, sourceSenderId: request.requesterId,
      createdAt: now, updatedAt: now, ...(factOccurredAt === undefined ? {} : { factOccurredAt }), isDeleted: false, kind: 'SOFT_STYLE_PREFERENCE', subject: 'CURRENT_REQUESTER',
      memorySlot: PRESENTATION_STYLE_SLOTS[intent.preference], evidenceType: 'EXPLICIT_PREFERENCE',
      confidence: deriveMemoryEvidenceConfidence('EXPLICIT_PREFERENCE')!, evidenceCount: 1, firstEvidenceAt: now, lastEvidenceAt: now,
      ...(provenance === undefined ? {} : { provenance }),
    }, authorized, {
      requestId: request.requestId,
      memoryId,
    })
    const succeeded = status.status === 'WRITTEN' || status.status === 'SKIPPED'
    if (succeeded) this.invalidatePendingPreferenceEvidence(request, intent.preference)
    emit(status.status === 'WRITTEN' ? 'PASS' : status.status === 'SKIPPED' ? 'NOOP' : 'FAIL', succeeded ? 'NONE' : 'PERSISTENCE_FAILED')
    return { handled: true, reply: succeeded ? setting.reply : '这个偏好没有保存成功。' }
  }

  /** Old buffered or in-flight evidence cannot undo a later explicit command. */
  private invalidatePendingPreferenceEvidence(request: ExplicitMemoryRequest, preference: PresentationPreference): void {
    for (const slot of this.slots.values()) {
      if (this.personalScope(slot.requesterRole) === this.personalScope(request.requesterRole) &&
          this.personalScopeId(slot) === this.personalScopeId(request)) {
        slot.preferenceRevisions[preference] += 1
      }
    }
  }

  /**
   * Historical `RetrieveForChatAsync`, GROUP contract only, now returning the
   * CONTEXTUAL MEMORY WORKING SET.
   *
   * Order is the whole security argument and it never inverts:
   *  1. the store resolves which records this requester, this conversation and
   *     the visibility rules allow (`groupRetrievalRules` -> `MemoryStore.retrieve`).
   *     A record that is not authorized does not exist downstream;
   *  2. the budget only orders and bounds that authorized set. It does not decide
   *     relevance: there is no second model call and no lexical gate, so a memory
   *     a human would call obviously relevant cannot be filtered out by a rule;
   *  3. the final model receives ambient context, the recent conversation and this
   *     working set together, and decides which memories help answer.
   *
   * The deterministic lexical rule (`memory-relevance.ts`) is still the same rule
   * and still classifies these records for the budget ordering, but nothing in
   * this path uses it as a visibility gate any more.
   */
  public async retrieveForChat(request: MemoryReadRequest): Promise<MemoryContextItem[]> {
    // The personal scope the request would read (OWNER for an owner, MEMBER
    // otherwise); it is an enum so it is safe for both log channels.
    const scope = this.personalScope(request.requesterRole)
    const selfIdentityQuery = isCurrentSelfIdentityQuery(request.question)
    // READ PATH V2: never regenerated here. Absent stays absent.
    const requestId = request.requestId
    const correlation = requestId === undefined ? {} : { requestId }
    if (!this.store.isEnabled) {
      this.emit('MEMORY_READ', { ...correlation, scope, selfIdentityQuery, personalCount: 0, groupCount: 0, candidateCount: 0, selectedCount: 0, result: 'FAIL', reason: 'STORE_UNAVAILABLE' })
      return []
    }
    if (request.conversationType !== 'GROUP') {
      this.emit('MEMORY_READ', { ...correlation, scope, selfIdentityQuery, personalCount: 0, groupCount: 0, candidateCount: 0, selectedCount: 0, result: 'PASS', reason: 'DIRECT_MEMORY_DISABLED' })
      return []
    }

    const identityContext = {
      requesterId: request.requesterId,
      personalScopeType: scope,
      personalScopeId: this.personalScopeId(request),
      legacyMemberConversationId: request.requesterRole === 'MEMBER' ? request.conversationId : undefined,
    }
    // Step 1: deterministic authorization/scope/visibility filtering, retrieved
    // per scope so high-volume GROUP records cannot starve PERSONAL records (or
    // vice versa) before the working set sees them. Total eligible stays capped
    // at MEMORY_ELIGIBLE_LIMIT.
    //
    // READ PATH V2: every stage below keeps its original order and its original
    // verdict. What is new is that each silent stage also counts what it removed,
    // so one aggregated event can answer "the record was in the store but the
    // bound / a readability rule / the quota removed it" without a per-record log.
    const personalStore = this.store.retrieveDetailed(this.personalScopeRules(request), MEMORY_ELIGIBLE_LIMIT)
    const personalReadable = this.readableRecordsDetailed(personalStore.records)
    const personalScoped = this.filterRequesterScopedRecordsDetailed(personalReadable.records, request)
    const personalCandidates = orderForBudget(request.question, personalScoped.records, identityContext)

    const groupStore = this.store.retrieveDetailed([this.groupScopeRule(request)], MEMORY_ELIGIBLE_LIMIT)
    const groupReadable = this.readableRecordsDetailed(groupStore.records)
    const groupCandidates = orderForBudget(request.question, groupReadable.records, identityContext)

    const merged = mergeScopedEligibleDetailed(personalCandidates, groupCandidates, MEMORY_ELIGIBLE_LIMIT)
    const eligible = merged.records
    const personalCount = merged.personalKept
    const groupCount = merged.groupKept

    // The one aggregated retrieval diagnostic. Counts and closed-set reasons
    // only: no memory id, no content, no scope id, no requester id.
    emitDiagnostic(this.log, this.sink, MEMORY_RETRIEVAL_EVENT, {
      ...correlation,
      scope,
      personalStoreMatchedCount: personalStore.matchedCount,
      personalStoreReturnedCount: personalStore.returnedCount,
      personalStoreTruncatedCount: personalStore.truncatedCount,
      groupStoreMatchedCount: groupStore.matchedCount,
      groupStoreReturnedCount: groupStore.returnedCount,
      groupStoreTruncatedCount: groupStore.truncatedCount,
      personalReadableCount: personalScoped.records.length,
      groupReadableCount: groupReadable.records.length,
      personalDroppedHistoricalAutomaticGroupCount: personalReadable.droppedHistoricalAutomaticGroupCount,
      personalDroppedUnreadableKindCount: personalReadable.droppedUnreadableKindCount,
      personalDroppedDirtyRequesterLocalPreferenceCount: personalReadable.droppedDirtyRequesterLocalPreferenceCount,
      personalDroppedRequesterScopeCount: personalScoped.droppedRequesterScopeCount,
      groupDroppedHistoricalAutomaticGroupCount: groupReadable.droppedHistoricalAutomaticGroupCount,
      groupDroppedUnreadableKindCount: groupReadable.droppedUnreadableKindCount,
      groupDroppedDirtyRequesterLocalPreferenceCount: groupReadable.droppedDirtyRequesterLocalPreferenceCount,
      personalEligibleCount: personalCount,
      groupEligibleCount: groupCount,
      personalQuotaDroppedCount: personalCandidates.length - personalCount,
      groupQuotaDroppedCount: groupCandidates.length - groupCount,
      result: 'PASS',
    })

    // Step 2: the budget. Small stores provide everything authorized.
    const workingSet: AuthorizedMemoryWorkingSet = buildAuthorizedMemoryWorkingSet({
      query: request.question,
      eligible,
      identityContext,
    })
    emitMemoryWorkingSet(this.log, this.sink, workingSet, requestId)

    this.emit('MEMORY_READ', {
      ...correlation,
      scope,
      selfIdentityQuery,
      personalCount,
      groupCount,
      candidateCount: workingSet.eligibleCount,
      selectedCount: workingSet.includedCount,
      result: 'PASS',
    })
    return [...workingSet.items]
  }

  /** Read-only personal listing; never uses relevance ranking or chat budgets. */
  public inspectRequesterMemory(
    request: Pick<MemoryReadRequest, 'conversationType' | 'conversationId' | 'requesterId' | 'requesterRole'>,
    page = 1,
  ): MemoryInspectionResult {
    const finish = (result: MemoryInspectionResult): MemoryInspectionResult => {
      emitDiagnostic(this.log, this.sink, 'MEMORY_INSPECTION', {
        intent: 'SELF_LIST', role: request.requesterRole,
        page: result.page, pageSize: result.pageSize,
        returnedCount: result.items.length, hasMore: result.hasMore,
        truncated: result.truncated, result: result.result, reason: result.reason,
      })
      return result
    }
    const empty: MemoryInspectionResult = {
      items: [], page: Number.isSafeInteger(page) && page >= 1 && page <= MEMORY_INSPECTION_MAX_PAGE ? page : 1,
      pageSize: MEMORY_INSPECTION_PAGE_SIZE, hasMore: false, truncated: false,
      result: 'EMPTY', reason: 'NONE',
    }
    if (!Number.isSafeInteger(page) || page < 1 || page > MEMORY_INSPECTION_MAX_PAGE) {
      return finish({ ...empty, reason: 'OUT_OF_RANGE' })
    }
    if (request.conversationType !== 'GROUP') return finish({ ...empty, result: 'FAIL', reason: 'GROUP_REQUIRED' })
    if (!request.conversationId.trim() || !request.requesterId.trim()) {
      return finish({ ...empty, result: 'FAIL', reason: 'IDENTITY_MISSING' })
    }
    if (!this.store.isEnabled) return finish({ ...empty, result: 'FAIL', reason: 'STORE_UNAVAILABLE' })

    const candidates = this.store.retrieve(this.personalScopeRules(request), MEMORY_INSPECTION_MAX_SCAN)
    const readable = this.filterRequesterScopedRecords(this.readableRecords(candidates), request)
    // Historical text may mention another candidate's metadata as a bare value.
    // Keep the bounded metadata set inside the service, never in the view DTO.
    const protectedValues = [...new Set([
      request.requesterId, request.conversationId,
      ...candidates.flatMap((record) => [
        record.memoryId, record.scopeId, record.contentHash,
        record.sourceSenderId, record.sourceConversationId,
      ]),
    ].filter((value): value is string => value !== null && value.trim().length > 0))]
      .sort((left, right) => right.length - left.length)
    const projected = readable.map((record) => ({
      content: projectMemoryInspectionContent(record, protectedValues),
      kind: record.kind,
      sourceClass: memoryInspectionSourceClass(record),
    })).filter((item) => item.content.length > 0)
    const offset = (page - 1) * MEMORY_INSPECTION_PAGE_SIZE
    const selected = projected.slice(offset, offset + MEMORY_INSPECTION_PAGE_SIZE)
    const contentTruncated = selected.some((item) => item.content.length > MEMORY_INSPECTION_ITEM_CHARS)
    const items = selected.map((item) => ({
      ...item,
      content: item.content.length > MEMORY_INSPECTION_ITEM_CHARS
        ? item.content.slice(0, MEMORY_INSPECTION_ITEM_CHARS - 1).replace(/[\ud800-\udbff]$/u, '') + '…'
        : item.content,
    }))
    return finish({
      ...empty, items,
      hasMore: page < MEMORY_INSPECTION_MAX_PAGE && projected.length > offset + MEMORY_INSPECTION_PAGE_SIZE,
      truncated: contentTruncated || candidates.length === MEMORY_INSPECTION_MAX_SCAN ||
        projected.length > MEMORY_INSPECTION_MAX_PAGE * MEMORY_INSPECTION_PAGE_SIZE,
      result: items.length > 0 ? 'PASS' : 'EMPTY',
      reason: items.length === 0 && page > 1 ? 'OUT_OF_RANGE' : 'NONE',
    })
  }

  /** Historical `TryHandleExplicitAsync`, OWNER-only through the trusted role. */
  public async tryHandleExplicit(request: ExplicitMemoryRequest): Promise<ExplicitMemoryResult> {
    if (!this.store.isEnabled) {
      this.emitAdmission(request, 'SKIPPED', 'STORE_UNAVAILABLE')
      this.emit('MEMORY_TRIGGER', { trigger: 'EXPLICIT_REMEMBER', role: request.requesterRole, result: 'SKIPPED', reason: 'STORE_UNAVAILABLE' })
      return { handled: false, reply: '' }
    }
    if (request.conversationType !== 'GROUP') {
      this.emitAdmission(request, 'SKIPPED', 'DIRECT_IDENTITY_UNVERIFIED')
      this.emit('MEMORY_TRIGGER', { trigger: 'EXPLICIT_REMEMBER', role: request.requesterRole, result: 'SKIPPED', reason: 'DIRECT_IDENTITY_UNVERIFIED' })
      return { handled: false, reply: '' }
    }
    if (!this.isExplicitMemoryIntent(request.requesterRole, request.question)) {
      // The previously SILENT branch. A non-owner requester and a sentence that is
      // not a command both land here, and until now neither left a trace — which is
      // why "the explicit memory command became ordinary chat" could not be
      // diagnosed from the field log at all. It now states the role, the blocker and
      // the shape of the text it judged, without the text.
      this.emitAdmission(request, 'CHAT', 'NOT_AN_EXPLICIT_COMMAND')
      return { handled: false, reply: '' }
    }
    if (!this.hasTrustedBotMention(request)) {
      // A command-shaped sentence that the runtime did not confirm as a bot mention
      // is not a command. Without this check a sentence addressed to another member
      // could be read as one: the only reason "@张三 记住我不吃香菜" is not a
      // command is that its framing belongs to someone else, and the Agent cannot
      // know that on its own.
      this.emitAdmission(request, 'CHAT', 'UNTRUSTED_BOT_MENTION_SPAN')
      this.emit('MEMORY_TRIGGER', {
        trigger: 'EXPLICIT_REMEMBER',
        role: request.requesterRole,
        result: 'SKIPPED',
        reason: 'UNTRUSTED_BOT_MENTION_SPAN',
      })
      return { handled: false, reply: '' }
    }
    if (!this.hasTrustedUserContentSpan(request)) {
      this.emitAdmission(request, 'CHAT', 'UNTRUSTED_USER_CONTENT_SPAN')
      this.emit('MEMORY_TRIGGER', {
        trigger: 'EXPLICIT_REMEMBER',
        role: request.requesterRole,
        result: 'SKIPPED',
        reason: 'UNTRUSTED_USER_CONTENT_SPAN',
      })
      return { handled: false, reply: '' }
    }
    this.emitAdmission(request, 'ADMITTED', 'EXPLICIT_COMMAND')

    const question = request.question.trim()
    const operation = EXPLICIT_MEMORY_ADD.test(question) ? 'ADD' : EXPLICIT_MEMORY_DELETE.test(question) ? 'DELETE' : 'UPDATE'
    const candidateLimit = operation === 'ADD' ? MEMORY_FINAL_LIMIT : this.store.recordCount
    const authorized = this.explicitCandidates(request, candidateLimit)
    const candidates = operation === 'ADD' ? authorized : findExplicitMutationTargets(question, operation, authorized)
    if (operation !== 'ADD' && candidates.length > 1) {
      this.emit('MEMORY_TRIGGER', { trigger: 'EXPLICIT_REMEMBER', role: request.requesterRole, result: 'FAIL', reason: 'TARGET_AMBIGUOUS' })
      return { handled: true, reply: '匹配到不止一条记忆，请说得更具体一点。' }
    }
    let parsedMutation: MemoryMutationParseDiagnostics
    try {
      request.requestDeadline?.throwIfExpired()
      const rawMutation = await this.mutate(
        mutationSystemPrompt(),
        mutationUserPrompt(request.question, candidates),
        request.requestDeadline,
        request.msgIdToken,
        'MEMORY_MUTATION',
      )
      request.requestDeadline?.throwIfExpired()
      parsedMutation = parseMemoryMutationDetailed(rawMutation)
    } catch (error) {
      if (isRequestDeadlineExceeded(error)) {
        throw error
      }
      this.emit('MEMORY_TRIGGER', { trigger: 'EXPLICIT_REMEMBER', role: request.requesterRole, result: 'FAIL', reason: 'MUTATION_UNAVAILABLE' })
      return { handled: true, reply: MEMORY_WRITE_FAILURE_REPLY }
    }

    const mutation = parsedMutation.mutation
    if (mutation.operation === 'NONE') {
      this.emit('MEMORY_TRIGGER', {
        trigger: 'EXPLICIT_REMEMBER',
        role: request.requesterRole,
        result: 'FAIL',
        reason: 'MUTATION_NONE',
        mutationParseResult: parsedMutation.mutationParseResult,
        mutationType: mutation.operation,
        schemaValid: parsedMutation.schemaValid,
        contentPresent: parsedMutation.contentPresent,
        contentChars: parsedMutation.contentChars,
      })
      // A NONE that reached this line came from a message that DID look like a
      // write command, so "no memory change" means the command could not be
      // resolved: the fail-closed reply is the historical behaviour and it stays.
      //
      // There is deliberately no parse-time "was this really a command?" test
      // here. Admission (`EXPLICIT_MEMORY_COMMAND_PATTERNS`) is the boundary, and a
      // second pattern would be an untestable duplicate of the same list that can
      // only drift away from it — that is how "你记得不？" ended up paying for a
      // mutation call in the first place.
      return { handled: true, reply: MEMORY_WRITE_FAILURE_REPLY }
    }

    const now = this.now()
    if (mutation.operation !== operation) {
      this.emit('MEMORY_TRIGGER', { trigger: 'EXPLICIT_REMEMBER', role: request.requesterRole, result: 'FAIL', reason: 'OPERATION_MISMATCH' })
      return { handled: true, reply: MEMORY_WRITE_FAILURE_REPLY }
    }

    if (mutation.operation === 'ADD') {
      // Scope is derived from trusted role and explicit wording. A requester
      // subject stays personal even when the fact describes this group.
      const personalScope = this.personalScope(request.requesterRole)
      const groupPrefix = EXPLICIT_GROUP_ADD.exec(question)
      const groupStatement = groupPrefix === null ? '' : question.slice(groupPrefix[0].length)
      const groupScoped = groupPrefix !== null && groupStatement.length > 0 &&
        !PERSONAL_GROUP_STATEMENT.test(groupStatement) &&
        !PERSONAL_ONLY_ADD.test(question) &&
        mutation.subject !== 'CURRENT_REQUESTER' &&
        (groupPrefix[1] !== undefined || mutation.subject === 'GROUP' || EXPLICIT_GROUP_AGREEMENT.test(groupStatement))
      const scopeType = groupScoped ? MEMORY_SCOPE_GROUP : personalScope
      const content = normalizeContentForWrite(mutation.content ?? '', scopeType, request.requesterId)
      const kind = classifyMemoryKind(content, mutation.kind)
      const subject = classifyMemorySubject(scopeType, kind, mutation.subject === 'GROUP' && !groupScoped ? null : mutation.subject)
      const scopeId = scopeType === MEMORY_SCOPE_GROUP
        ? request.conversationId
        : this.personalScopeId(request)
      const policyRejection = memoryKindWriteRejection(kind, subject)
      if (policyRejection !== null) {
        this.emitCandidatePolicy(subject, kind, policyRejection)
        this.emit('MEMORY_WRITE', { scope: scopeType, visibility: 'SHARED', result: 'FAIL', reason: policyRejection })
        return { handled: true, reply: MEMORY_WRITE_FAILURE_REPLY }
      }
      const rejection = validateContent(content, [request.requesterId, request.conversationId])
      if (rejection !== null) {
        this.emit('MEMORY_WRITE', { scope: scopeType, visibility: 'SHARED', result: 'FAIL', reason: rejection })
        return { handled: true, reply: MEMORY_WRITE_FAILURE_REPLY }
      }

      // An owner command is authoritative evidence: a fresh ADD starts at
      // confidence 1 with a single evidence item stamped now.
      const evidence = upgradedExplicitEvidence(undefined, 'EXPLICIT_OWNER_COMMAND', now)
      const sourceRef = sourceMessageRef(request.sourceMessageId, { requireStableKey: true })
      const provenance = request.sourceMessageId !== undefined
        ? buildMemoryProvenance([{ ref: sourceRef, occurredAt: request.sourceOccurredAt ?? now }])
        : undefined
      const memoryId = this.idFactory()
      const addOutcome = this.store.addDetailed({
        memoryId,
        scopeType,
        subject,
        kind,
        scopeId,
        content,
        contentHash: '',
        visibility: 'SHARED',
        origin: 'EXPLICIT_OWNER',
        sourceConversationType: request.conversationType,
        sourceConversationId: request.conversationId,
        sourceSenderId: request.requesterId,
        createdAt: now,
        updatedAt: now,
        isDeleted: false,
        ...evidence,
        ...(provenance === undefined ? {} : { provenance }),
      }, {
        requestId: request.requestId,
        memoryId,
        mutationOperation: 'ADD',
      })
      const status = addOutcome.status
      this.emit('MEMORY_WRITE', {
        scope: scopeType,
        visibility: 'SHARED',
        result: status,
        operation: addOutcome.operation,
        saveResult: addOutcome.saveResult,
        ...(addOutcome.memoryId ? { memoryId: addOutcome.memoryId } : {}),
        ...(addOutcome.failureCategory ? { failureCategory: addOutcome.failureCategory } : {}),
        ...(request.requestId ? { requestId: request.requestId } : {}),
        ...(sourceRef ? { sourceMessageRef: sourceRef } : {}),
      })
      if (status === 'WRITTEN') {
        this.emitMemoryEvidence({
          origin: 'EXPLICIT_OWNER',
          evidenceType: evidence.evidenceType,
          evidenceCount: evidence.evidenceCount,
          confidenceBand: memoryConfidenceBand(evidence.confidence),
          result: 'ADMITTED',
          reason: 'EVIDENCE_ADMITTED',
        })
      }
      this.emit('MEMORY_TRIGGER', {
        trigger: 'EXPLICIT_REMEMBER',
        role: request.requesterRole,
        result: status === 'WRITTEN' || status === 'SKIPPED' ? 'PASS' : 'FAIL',
      })
      return { handled: true, reply: explicitAddReply(status) }
    }

    const candidate = resolveMutationTarget(mutation.target, candidates)
    // The parser awaited I/O; recheck that the same record still uniquely
    // matches and that a concurrent mutation did not replace its snapshot.
    const current = findExplicitMutationTargets(question, mutation.operation, this.explicitCandidates(request, this.store.recordCount))
    if (candidate === null || current.length !== 1 || current[0] !== candidate) {
      this.emit('MEMORY_TRIGGER', { trigger: 'EXPLICIT_REMEMBER', role: request.requesterRole, result: 'FAIL', reason: 'TARGET_NOT_FOUND' })
      return { handled: true, reply: '没找到你说的那条记忆。' }
    }

    if (mutation.operation === 'UPDATE') {
      const normalizedRaw = normalizeContentForWrite(mutation.content ?? '', candidate.scopeType, request.requesterId)
      let content = normalizedRaw
      let kind = classifyMemoryKind(content, mutation.kind ?? candidate.kind)
      let subject = classifyMemorySubject(candidate.scopeType, kind, mutation.subject ?? candidate.subject)
      // Enforce authoritative write policy BEFORE any ADDRESS_PREFERENCE
      // normalization so ASSISTANT_* / THIRD_PARTY_ASSERTION payloads can
      // never be coerced into an owner address update.
      const initialPolicyRejection = memoryKindWriteRejection(kind, subject)
      if (initialPolicyRejection !== null) {
        this.emitCandidatePolicy(subject, kind, initialPolicyRejection)
        this.emit('MEMORY_WRITE', { scope: candidate.scopeType, visibility: 'SHARED', result: 'FAIL', reason: initialPolicyRejection })
        return { handled: true, reply: MEMORY_WRITE_FAILURE_REPLY }
      }
      const updatesOwnerAddress = candidate.scopeType === MEMORY_SCOPE_OWNER &&
        (candidate.subject === undefined || candidate.subject === 'CURRENT_REQUESTER') &&
        subject === 'CURRENT_REQUESTER' &&
        (candidate.kind === 'ADDRESS_PREFERENCE' || kind === 'ADDRESS_PREFERENCE')
      if (updatesOwnerAddress) {
        const parsedAddress = parseUpdatedAddressPreference(normalizedRaw)
        if (parsedAddress.outcome !== 'MATCH') {
          const reason = parsedAddress.outcome === 'REJECT' ? parsedAddress.reason : 'EMPTY_FACT'
          this.emit('MEMORY_WRITE', { scope: candidate.scopeType, visibility: 'SHARED', result: 'FAIL', reason })
          return { handled: true, reply: MEMORY_WRITE_FAILURE_REPLY }
        }
        content = parsedAddress.nickname
        kind = classifyMemoryKind(content, 'ADDRESS_PREFERENCE')
        subject = classifyMemorySubject(candidate.scopeType, kind, 'CURRENT_REQUESTER')
        const postPolicyRejection = memoryKindWriteRejection(kind, subject)
        if (postPolicyRejection !== null) {
          this.emitCandidatePolicy(subject, kind, postPolicyRejection)
          this.emit('MEMORY_WRITE', { scope: candidate.scopeType, visibility: 'SHARED', result: 'FAIL', reason: postPolicyRejection })
          return { handled: true, reply: MEMORY_WRITE_FAILURE_REPLY }
        }
      }
      const rejection = validateContent(content, [request.requesterId, request.conversationId])
      if (rejection !== null) {
        this.emit('MEMORY_WRITE', { scope: candidate.scopeType, visibility: 'SHARED', result: 'FAIL', reason: rejection })
        return { handled: true, reply: MEMORY_WRITE_FAILURE_REPLY }
      }
      // An owner UPDATE upgrades the record to authoritative evidence: the
      // original first-evidence time is kept, the statement counts as one more
      // piece of evidence, and a legacy record without evidence starts fresh.
      // In-place UPDATE replaces provenance with the new statement's source.
      const evidence = upgradedExplicitEvidence(candidate, 'EXPLICIT_OWNER_COMMAND', now)
      const sourceRef = sourceMessageRef(request.sourceMessageId, { requireStableKey: true })
      const provenance = request.sourceMessageId !== undefined
        ? buildMemoryProvenance([{ ref: sourceRef, occurredAt: request.sourceOccurredAt ?? now }])
        : undefined
      const updateOutcome = this.store.updateDetailed(
        candidate.memoryId,
        content,
        now,
        kind,
        subject,
        evidence,
        provenance,
        {
          requestId: request.requestId,
          memoryId: candidate.memoryId,
          mutationOperation: 'UPDATE',
        },
      )
      const updated = updateOutcome.status === 'WRITTEN'
      this.emit('MEMORY_WRITE', {
        scope: candidate.scopeType,
        visibility: 'SHARED',
        result: updated ? 'WRITTEN' : 'FAILED',
        operation: 'UPDATE',
        memoryId: candidate.memoryId,
        saveResult: updateOutcome.saveResult,
        ...(updateOutcome.failureCategory ? { failureCategory: updateOutcome.failureCategory } : {}),
        ...(request.requestId ? { requestId: request.requestId } : {}),
        ...(sourceRef ? { sourceMessageRef: sourceRef } : {}),
      })
      if (updated) {
        if (candidate.kind === 'ADDRESS_PREFERENCE' || kind === 'ADDRESS_PREFERENCE') {
          this.invalidatePendingPreferenceEvidence(request, 'ADDRESS')
        }
        this.emitMemoryEvidence({
          origin: 'EXPLICIT_OWNER',
          evidenceType: evidence.evidenceType,
          evidenceCount: evidence.evidenceCount,
          confidenceBand: memoryConfidenceBand(evidence.confidence),
          result: 'ADMITTED',
          reason: 'EVIDENCE_ADMITTED',
        })
      }
      this.emit('MEMORY_TRIGGER', { trigger: 'EXPLICIT_REMEMBER', role: request.requesterRole, result: updated ? 'PASS' : 'FAIL' })
      return { handled: true, reply: updated ? '改好了。' : '这条记忆没有更新成功。' }
    }

    const sourceRef = sourceMessageRef(request.sourceMessageId, { requireStableKey: true })
    const deleteOutcome = this.store.deleteDetailed(candidate.memoryId, now, {
      requestId: request.requestId,
      memoryId: candidate.memoryId,
      mutationOperation: 'DELETE',
    })
    const deleted = deleteOutcome.status === 'WRITTEN'
    if (deleted && candidate.kind === 'ADDRESS_PREFERENCE') {
      this.invalidatePendingPreferenceEvidence(request, 'ADDRESS')
    }
    this.emit('MEMORY_WRITE', {
      scope: candidate.scopeType,
      visibility: 'SHARED',
      result: deleted ? 'WRITTEN' : 'FAILED',
      operation: 'DELETE',
      memoryId: candidate.memoryId,
      saveResult: deleteOutcome.saveResult,
      ...(deleteOutcome.failureCategory ? { failureCategory: deleteOutcome.failureCategory } : {}),
      ...(request.requestId ? { requestId: request.requestId } : {}),
      ...(sourceRef ? { sourceMessageRef: sourceRef } : {}),
    })
    this.emit('MEMORY_TRIGGER', { trigger: 'EXPLICIT_REMEMBER', role: request.requesterRole, result: deleted ? 'PASS' : 'FAIL' })
    return { handled: true, reply: deleted ? '忘掉了。' : '这条记忆没有删除成功。' }
  }

  /** Historical 5-minute timer body: flush every buffer with >= 3 messages and retry recoverable persistence failures. */
  public flushPendingBuffers(): void {
    for (const slot of this.slots.values()) {
      const batch = slot.buffer.tryBeginFlush(MEMORY_CHAT_FLUSH_MINIMUM)
      if (batch !== null) {
        this.scheduleFlush(slot, batch, 'AUTO_TIMER')
      } else if (!slot.buffer.isFlushing && slot.persistenceRetries.length > 0) {
        this.drainPersistenceRetries(slot)
      }
    }
  }

  /** Awaits every in-flight flush. It does not start a timer-style flush. */
  public async flushAll(): Promise<void> {
    while (this.pendingFlushes.size > 0) {
      await Promise.all([...this.pendingFlushes])
    }
  }

  public close(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  private scheduleFlush(
    slot: PendingSlot,
    batch: readonly BufferedEntry[],
    trigger: MemoryFlushTrigger,
    msgIdToken?: string,
    triggerRequestId?: string,
  ): void {
    const task: Promise<void> = this.flushAsync(slot, batch, trigger, msgIdToken, triggerRequestId)
    this.pendingFlushes.add(task)
    void task.finally(() => {
      this.pendingFlushes.delete(task)
    })
  }

  private async flushAsync(
    slot: PendingSlot,
    batch: readonly BufferedEntry[],
    trigger: MemoryFlushTrigger,
    msgIdToken?: string,
    triggerRequestId?: string,
  ): Promise<void> {
    const batchId = `batch_${randomUUID().replaceAll('-', '')}`
    const triggerKind = flushTriggerKind(trigger)
    // Timer flushes are background sweeps and must never borrow an unrelated foreground requestId.
    const requestId = trigger === 'AUTO_TIMER' ? undefined : triggerRequestId
    const startedAt = this.now()
    const batchSourceRefs = [...new Set(
      batch.map((entry) => entry.sourceMessageRef).filter((ref): ref is string => ref !== null),
    )]
    const distinctRequestCount = new Set(
      batch.map((entry) => entry.requestId).filter((id): id is string => typeof id === 'string' && id.length > 0),
    ).size

    this.emitMemoryFlush({
      stage: 'FLUSH_STARTED',
      batchId,
      trigger: triggerKind,
      flushTrigger: trigger,
      requestId: requestId ?? null,
      sourceMessageCount: batch.length,
      sourceMessageRefs: batchSourceRefs.length > 0 ? batchSourceRefs.join(',') : 'UNKNOWN',
      distinctRequestCount,
    })

    let extractorInvoked = false
    let backgroundDeadline: RequestDeadline | undefined
    try {
      this.emitMemoryFlush({
        stage: 'EXTRACTOR_INVOKED',
        batchId,
        trigger: triggerKind,
        requestId: requestId ?? null,
        sourceMessageCount: batch.length,
      })
      extractorInvoked = true
      backgroundDeadline = new RequestDeadline(this.backgroundTimeoutMs)
      const extraction = await this.extractor.extractDetailed(
        'GROUP',
        batch.map((entry) => entry.message),
        backgroundDeadline,
        msgIdToken,
      )
      backgroundDeadline.throwIfExpired()

      this.emitMemoryFlush({
        stage: 'EXTRACTOR_COMPLETED',
        batchId,
        requestId: requestId ?? null,
        extractorInvoked: true,
        extractorResult: 'PASS',
        durationMs: Math.max(0, this.now() - startedAt),
      })
      this.emitMemoryFlush({
        stage: 'CANDIDATES_PARSED',
        batchId,
        requestId: requestId ?? null,
        parseOutcome: extraction.outcome,
        rawCandidateCount: extraction.rawCandidateCount === null ? 'UNKNOWN' : extraction.rawCandidateCount,
        parsedCandidateCount: extraction.parsedCandidateCount,
        parseRejectedCount: extraction.parseRejectedCount,
        result: extraction.outcome === 'PARSED' ? 'PASS' : 'FAIL',
      })

      const candidates = extraction.candidates
      const newlyFailedRetries: PendingPersistenceRetry[] = []
      let acceptedCount = 0
      let rejectedCount = 0
      let written = 0
      let duplicateSkipped = 0
      let failedCount = 0
      let skipped = 0

      for (let index = 0; index < candidates.length; index += 1) {
        const candidate = candidates[index]!
        const candidateId = `${batchId}:c${index + 1}`
        const resolvedSources = resolveBatchEvidenceSources(candidate.evidenceRefs, batch)
        const built = this.buildAutomaticRecord(slot, candidate, batch)
        if ('rejection' in built) {
          const kind = classifyMemoryKind(candidate.content, candidate.kind)
          const subject = classifyMemorySubject(candidate.scopeType, kind, candidate.subject)
          const policyRejection = memoryKindWriteRejection(kind, subject)
          if (policyRejection !== null) {
            this.emitCandidatePolicy(subject, kind, policyRejection)
          }
          this.emit('MEMORY_WRITE', {
            scope: candidate.scopeType,
            visibility: 'SHARED',
            result: 'SKIPPED',
            reason: built.rejection,
            batchId,
            candidateId,
            operation: 'NONE',
            saveResult: 'NOT_ATTEMPTED',
          })
          this.emitMemoryCandidate({
            stage: 'CANDIDATE_DECIDED',
            batchId,
            candidateId,
            sourceMessageRefs: resolvedSources.sourceRefsField,
            sourceRefStatus: resolvedSources.status,
            kind,
            subjectType: subject,
            scopeType: candidate.scopeType,
            decision: built.rejectionStage === 'EVIDENCE' ? 'EVIDENCE_REJECTED' : 'POLICY_REJECTED',
            reason: built.rejection,
            memoryId: 'NONE',
            operation: 'NONE',
            result: 'REJECTED',
            saveResult: 'NOT_ATTEMPTED',
          })
          rejectedCount += 1
          skipped += 1
          continue
        }

        const candidateProvenance = built.record.provenance
        const candidateSourceRefsField =
          candidateProvenance && candidateProvenance.sourceMessageRefs.length > 0
            ? candidateProvenance.sourceMessageRefs.map((item) => item.ref).join(',')
            : 'UNKNOWN'
        const candidateSourceStatus: MemoryProvenanceStatus = candidateProvenance?.status ?? 'UNKNOWN'

        const stylePreferences = Object.keys(PRESENTATION_STYLE_SLOTS) as Array<Exclude<PresentationPreference, 'ADDRESS'>>
        const slottedPreference = stylePreferences.find((value) => PRESENTATION_STYLE_SLOTS[value] === built.record.memorySlot)
        // Old unslotted style candidates can also override the profile. Keep
        // existing stored legacy facts, but do not admit stale new candidates.
        const preferences: PresentationPreference[] = built.record.kind === 'ADDRESS_PREFERENCE' ? ['ADDRESS'] :
          slottedPreference !== undefined ? [slottedPreference] :
            built.record.kind === 'SOFT_STYLE_PREFERENCE' ? stylePreferences : []
        const stalePreference = (candidate.evidenceRefs ?? []).some((reference) => {
          if (typeof reference !== 'string') return false
          const match = /^M([1-9]\d*)$/u.exec(reference)
          const entry = match === null ? undefined : batch[Number(match[1]) - 1]
          return entry !== undefined && preferences.some((preference) => entry.preferenceRevisions[preference] !== slot.preferenceRevisions[preference])
        })
        if (stalePreference) {
          this.emit('MEMORY_WRITE', {
            scope: built.record.scopeType,
            visibility: 'SHARED',
            result: 'SKIPPED',
            reason: 'STALE_PRESENTATION_PREFERENCE_EVIDENCE',
            batchId,
            candidateId,
            operation: 'NONE',
            saveResult: 'NOT_ATTEMPTED',
          })
          this.emitMemoryCandidate({
            stage: 'CANDIDATE_DECIDED',
            batchId,
            candidateId,
            sourceMessageRefs: candidateSourceRefsField,
            sourceRefStatus: candidateSourceStatus,
            kind: built.record.kind ?? candidate.kind,
            subjectType: built.record.subject ?? candidate.subject,
            scopeType: built.record.scopeType,
            decision: 'POLICY_REJECTED',
            reason: 'STALE_PRESENTATION_PREFERENCE_EVIDENCE',
            memoryId: 'NONE',
            operation: 'NONE',
            result: 'REJECTED',
            saveResult: 'NOT_ATTEMPTED',
          })
          rejectedCount += 1
          skipped += 1
          continue
        }

        acceptedCount += 1
        const saveContext = {
          requestId,
          batchId,
          candidateId,
          memoryId: built.record.memoryId,
        }
        const temporalSlot = isEligibleCurrentSlotRecord(built.record)
        const slotWrite = temporalSlot
          ? this.store.upsertCurrentSlotDetailed(built.record, [], saveContext)
          : undefined
        const addWrite = slotWrite === undefined
          ? this.store.addDetailed(built.record, { ...saveContext, mutationOperation: 'ADD' })
          : undefined
        const status = slotWrite?.status ?? addWrite!.status
        const operation = slotWrite !== undefined
          ? (slotWrite.action === 'SUPERSEDE' ? 'SUPERSEDE' : slotWrite.action === 'INSERT' ? 'ADD' : 'SKIP')
          : addWrite!.operation
        const resolvedMemoryId = slotWrite?.memoryId ?? addWrite?.memoryId ?? built.record.memoryId
        const supersededMemoryIds = slotWrite?.supersededMemoryIds
        const saveResult = slotWrite?.saveResult ?? addWrite?.saveResult ?? (status === 'WRITTEN' ? 'PASS' : status === 'FAILED' ? 'FAIL' : 'NOT_ATTEMPTED')
        const failureCategory = slotWrite?.failureCategory ?? addWrite?.failureCategory

        if (slotWrite !== undefined) {
          this.emitTemporalUpdate({
            slot: built.record.memorySlot!,
            action: slotWrite.action,
            replacedCount: slotWrite.replacedCount,
            result: status === 'WRITTEN' || status === 'SKIPPED' ? 'PASS' : 'FAIL',
          })
        }
        this.emit('MEMORY_WRITE', {
          scope: built.record.scopeType,
          visibility: 'SHARED',
          result: status,
          batchId,
          candidateId,
          memoryId: resolvedMemoryId,
          operation,
          saveResult,
          ...(supersededMemoryIds && supersededMemoryIds.length > 0
            ? { supersededMemoryIds: supersededMemoryIds.join(',') }
            : {}),
          ...(failureCategory ? { failureCategory } : {}),
        })
        this.emitMemoryCandidate({
          stage: 'CANDIDATE_DECIDED',
          batchId,
          candidateId,
          sourceMessageRefs: candidateSourceRefsField,
          sourceRefStatus: candidateSourceStatus,
          kind: built.record.kind ?? candidate.kind,
          subjectType: built.record.subject ?? candidate.subject,
          scopeType: built.record.scopeType,
          decision: status === 'WRITTEN' ? 'ACCEPTED' : status === 'SKIPPED' ? 'SKIPPED' : 'FAILED',
          reason: status === 'WRITTEN'
            ? 'NONE'
            : status === 'SKIPPED'
              ? (slotWrite?.skipReason ?? 'DUPLICATE_CONTENT')
              : (failureCategory ?? 'STORE_SAVE_FAILED'),
          memoryId: resolvedMemoryId,
          ...(supersededMemoryIds && supersededMemoryIds.length > 0
            ? { supersededMemoryIds: supersededMemoryIds.join(',') }
            : {}),
          operation,
          result: status,
          saveResult,
        })
        if (status === 'WRITTEN') {
          // ADMITTED means the evidence metadata above reached a durable record.
          this.emitMemoryEvidence({
            origin: 'AUTOMATIC',
            evidenceType: built.record.evidenceType,
            evidenceCount: built.record.evidenceCount,
            confidenceBand: memoryConfidenceBand(built.record.confidence),
            result: 'ADMITTED',
            reason: 'EVIDENCE_ADMITTED',
          })
          written += 1
        } else if (status === 'SKIPPED') {
          duplicateSkipped += 1
          skipped += 1
        } else {
          failedCount += 1
          skipped += 1
          if (status === 'FAILED' && saveResult === 'FAIL' && MEMORY_MAX_PERSISTENCE_RETRY_ATTEMPTS > 1) {
            const evidencePreferenceRevisions: Array<Record<PresentationPreference, number>> = []
            for (const reference of candidate.evidenceRefs ?? []) {
              if (typeof reference !== 'string') continue
              const match = /^M([1-9]\d*)$/u.exec(reference)
              const entry = match === null ? undefined : batch[Number(match[1]) - 1]
              if (entry !== undefined) {
                evidencePreferenceRevisions.push({ ...entry.preferenceRevisions })
              }
            }
            newlyFailedRetries.push({
              record: built.record,
              temporalSlot,
              preferences,
              evidencePreferenceRevisions,
              batchId,
              candidateId,
              attempts: 1,
            })
          }
        }
      }

      this.drainPersistenceRetries(slot)
      if (newlyFailedRetries.length > 0) {
        slot.persistenceRetries = [...slot.persistenceRetries, ...newlyFailedRetries]
          .slice(-MEMORY_MAX_PENDING_PERSISTENCE_RETRIES)
      }

      slot.buffer.complete(batch, true)
      const durationMs = Math.max(0, this.now() - startedAt)
      const outcome =
        extraction.outcome !== 'PARSED'
          ? 'PARSE_FAILED'
          : candidates.length === 0
            ? 'NO_CANDIDATES'
            : written > 0
              ? 'WRITTEN'
              : failedCount > 0
                ? 'WRITE_FAILED'
                : duplicateSkipped > 0
                  ? 'ALL_SKIPPED'
                  : 'ALL_REJECTED'
      this.emitMemoryFlush({
        stage: 'FLUSH_COMPLETED',
        requestId: requestId ?? null,
        batchId,
        trigger: triggerKind,
        sourceMessageCount: batch.length,
        extractorInvoked: true,
        extractorResult: 'PASS',
        parseOutcome: extraction.outcome,
        rawCandidateCount: extraction.rawCandidateCount === null ? 'UNKNOWN' : extraction.rawCandidateCount,
        parsedCandidateCount: extraction.parsedCandidateCount,
        parseRejectedCount: extraction.parseRejectedCount,
        acceptedCount,
        rejectedCount,
        writtenCount: written,
        skippedCount: duplicateSkipped,
        failedCount,
        durationMs,
        outcome,
        result: extraction.outcome === 'PARSED' && failedCount === 0 ? 'PASS' : 'FAIL',
      })
      this.emit('MEMORY_TRIGGER', {
        trigger,
        role: slot.requesterRole,
        result: 'PASS',
        candidates: candidates.length,
        written,
        skipped,
        batchId,
        triggerKind,
        requestId: requestId ?? null,
        sourceMessageCount: batch.length,
        parseOutcome: extraction.outcome,
        rawCandidateCount: extraction.rawCandidateCount === null ? 'UNKNOWN' : extraction.rawCandidateCount,
        parsedCandidateCount: extraction.parsedCandidateCount,
        parseRejectedCount: extraction.parseRejectedCount,
        acceptedCount,
        rejectedCount,
        failedCount,
        durationMs,
      })
    } catch (error) {
      slot.buffer.complete(batch, false)
      const durationMs = Math.max(0, this.now() - startedAt)
      const timedOut = isRequestDeadlineExceeded(error) || backgroundDeadline?.expired() === true
      const extractorResult = timedOut ? 'TIMEOUT' : 'PROVIDER_ERROR'
      const failureCategory = timedOut
        ? 'MEMORY_BACKGROUND_TIMEOUT'
        : error instanceof Error
          ? error.name
          : 'UNKNOWN'
      if (timedOut) {
        emitDiagnostic(
          this.log,
          this.sink,
          'MEMORY_BACKGROUND_TIMEOUT',
          {
            trigger,
            role: slot.requesterRole,
            result: 'TIMEOUT',
            timeoutMs: this.backgroundTimeoutMs,
            errorCode: 'MEMORY_BACKGROUND_TIMEOUT',
            msgIdToken,
            batchId,
            requestId: requestId ?? null,
          },
        )
      }
      this.emitMemoryFlush({
        stage: 'EXTRACTOR_COMPLETED',
        batchId,
        requestId: requestId ?? null,
        extractorInvoked,
        extractorResult,
        failureCategory,
        durationMs,
      })
      this.emitMemoryFlush({
        stage: 'FLUSH_COMPLETED',
        requestId: requestId ?? null,
        batchId,
        trigger: triggerKind,
        sourceMessageCount: batch.length,
        extractorInvoked,
        extractorResult,
        parseOutcome: 'NOT_PARSED',
        rawCandidateCount: 'UNKNOWN',
        parsedCandidateCount: 0,
        parseRejectedCount: 0,
        acceptedCount: 0,
        rejectedCount: 0,
        writtenCount: 0,
        skippedCount: 0,
        failedCount: 0,
        durationMs,
        outcome: 'EXTRACTOR_FAILED',
        failureCategory,
        result: 'FAIL',
      })
      this.emit('MEMORY_TRIGGER', {
        trigger,
        role: slot.requesterRole,
        result: 'FAIL',
        reason: 'EXTRACTOR_FAILED',
        batchId,
        triggerKind,
        requestId: requestId ?? null,
        sourceMessageCount: batch.length,
        durationMs,
      })
    }
  }

  /**
   * Bounded retry of previously extracted candidates whose `MemoryStore.save()`
   * failed and rolled back. Never re-invokes the extractor LLM and never retries
   * duplicates, policy/evidence rejections, or non-recoverable store errors.
   */
  private drainPersistenceRetries(slot: PendingSlot): void {
    if (slot.persistenceRetries.length === 0 || !this.store.isEnabled) {
      return
    }
    const queued = slot.persistenceRetries
    slot.persistenceRetries = []
    const remaining: PendingPersistenceRetry[] = []

    for (const item of queued) {
      const stalePreference = item.preferences.length > 0 && item.evidencePreferenceRevisions.some((revisions) =>
        item.preferences.some((preference) => revisions[preference] !== slot.preferenceRevisions[preference]),
      )
      if (stalePreference) {
        this.emit('MEMORY_WRITE', {
          scope: item.record.scopeType,
          visibility: 'SHARED',
          result: 'SKIPPED',
          reason: 'STALE_PRESENTATION_PREFERENCE_EVIDENCE',
          batchId: item.batchId,
          candidateId: item.candidateId,
          operation: 'NONE',
          saveResult: 'NOT_ATTEMPTED',
          persistenceRetry: true,
        })
        continue
      }

      const retryRecord: MemoryRecord = {
        ...item.record,
        updatedAt: this.now(),
      }
      const saveContext = {
        batchId: item.batchId,
        candidateId: item.candidateId,
        memoryId: retryRecord.memoryId,
      }
      const slotWrite = item.temporalSlot
        ? this.store.upsertCurrentSlotDetailed(retryRecord, [], saveContext)
        : undefined
      const addWrite = slotWrite === undefined
        ? this.store.addDetailed(retryRecord, { ...saveContext, mutationOperation: 'ADD' })
        : undefined
      const status = slotWrite?.status ?? addWrite!.status
      const operation = slotWrite !== undefined
        ? (slotWrite.action === 'SUPERSEDE' ? 'SUPERSEDE' : slotWrite.action === 'INSERT' ? 'ADD' : 'SKIP')
        : addWrite!.operation
      const resolvedMemoryId = slotWrite?.memoryId ?? addWrite?.memoryId ?? retryRecord.memoryId
      const supersededMemoryIds = slotWrite?.supersededMemoryIds
      const saveResult = slotWrite?.saveResult ?? addWrite?.saveResult ?? (status === 'WRITTEN' ? 'PASS' : status === 'FAILED' ? 'FAIL' : 'NOT_ATTEMPTED')
      const failureCategory = slotWrite?.failureCategory ?? addWrite?.failureCategory
      const nextAttempts = item.attempts + 1
      const retryExhausted = status === 'FAILED' && saveResult === 'FAIL' && nextAttempts >= MEMORY_MAX_PERSISTENCE_RETRY_ATTEMPTS

      if (slotWrite !== undefined) {
        this.emitTemporalUpdate({
          slot: retryRecord.memorySlot!,
          action: slotWrite.action,
          replacedCount: slotWrite.replacedCount,
          result: status === 'WRITTEN' || status === 'SKIPPED' ? 'PASS' : 'FAIL',
        })
      }
      this.emit('MEMORY_WRITE', {
        scope: retryRecord.scopeType,
        visibility: 'SHARED',
        result: status,
        batchId: item.batchId,
        candidateId: item.candidateId,
        memoryId: resolvedMemoryId,
        operation,
        saveResult,
        persistenceRetry: true,
        retryAttempt: nextAttempts,
        ...(retryExhausted ? { retryExhausted: true } : {}),
        ...(supersededMemoryIds && supersededMemoryIds.length > 0
          ? { supersededMemoryIds: supersededMemoryIds.join(',') }
          : {}),
        ...(failureCategory ? { failureCategory } : {}),
      })
      if (status === 'WRITTEN') {
        this.emitMemoryEvidence({
          origin: 'AUTOMATIC',
          evidenceType: retryRecord.evidenceType,
          evidenceCount: retryRecord.evidenceCount,
          confidenceBand: memoryConfidenceBand(retryRecord.confidence),
          result: 'ADMITTED',
          reason: 'EVIDENCE_ADMITTED',
        })
      } else if (status === 'FAILED' && saveResult === 'FAIL' && !retryExhausted) {
        remaining.push({ ...item, attempts: nextAttempts })
      }
    }

    if (remaining.length > 0) {
      slot.persistenceRetries = [...remaining, ...slot.persistenceRetries]
        .slice(-MEMORY_MAX_PENDING_PERSISTENCE_RETRIES)
    }
  }

  private buildAutomaticRecord(
    slot: PendingSlot,
    candidate: MemoryCandidate,
    batch: readonly BufferedEntry[],
  ): { record: MemoryRecord } | { rejection: MemoryCandidateRejection; rejectionStage: 'POLICY' | 'EVIDENCE' } {
    const kind = classifyMemoryKind(candidate.content, candidate.kind)
    const subject = classifyMemorySubject(candidate.scopeType, kind, candidate.subject)
    const policyRejection = memoryKindWriteRejection(kind, subject)
    if (policyRejection !== null) {
      return { rejection: policyRejection, rejectionStage: 'POLICY' }
    }
    if (kind === 'ADDRESS_PREFERENCE' && subject === 'CURRENT_REQUESTER' &&
        !this.hasSelfDeclaredAddressPreferenceEvidence(candidate, batch)) {
      return { rejection: 'ADDRESS_PREFERENCE_NOT_SELF_DECLARED', rejectionStage: 'POLICY' }
    }

    let scopeType: MemoryScopeType
    if (candidate.scopeType === MEMORY_SCOPE_GROUP && !isRequesterLocalPreference(subject, kind)) {
      return { rejection: 'AUTOMATIC_GROUP_SCOPE_NOT_WRITABLE', rejectionStage: 'POLICY' }
    }
    if (isRequesterLocalPreference(subject, kind)) {
      // The semantic subject is authoritative for requester-local preferences:
      // a malformed extractor scope must not turn one person's preference into
      // a conversation-wide memory.
      scopeType = this.personalScope(slot.requesterRole)
    } else if (candidate.scopeType === MEMORY_SCOPE_GROUP) {
      scopeType = MEMORY_SCOPE_GROUP
    } else if (candidate.scopeType === MEMORY_SCOPE_OWNER && slot.requesterRole === 'OWNER') {
      scopeType = MEMORY_SCOPE_OWNER
    } else if (candidate.scopeType === MEMORY_SCOPE_MEMBER && slot.requesterRole === 'MEMBER') {
      scopeType = MEMORY_SCOPE_MEMBER
    } else {
      return { rejection: 'SCOPE_NOT_ALLOWED_FOR_ROLE', rejectionStage: 'POLICY' }
    }

    const scopeId = scopeType === MEMORY_SCOPE_GROUP
      ? slot.conversationId
      : this.personalScopeId(slot)
    if (scopeId.length === 0) {
      return { rejection: 'SCOPE_IDENTITY_MISSING', rejectionStage: 'POLICY' }
    }

    const content = normalizeContentForWrite(candidate.content, scopeType, slot.requesterId)
    const rejection = validateContent(content, [slot.requesterId, slot.conversationId])
    if (rejection !== null) {
      return { rejection, rejectionStage: 'POLICY' }
    }

    // EVIDENCE GATE — the last check before a durable write. The extractor
    // declared the class and the batch references; this runtime derives the
    // confidence, counts distinct valid references and rejects anything the
    // provider was not allowed to claim. Only server-validated anonymous HMAC
    // source refs survive as provenance — never M1/M2 labels or raw message IDs.
    const now = this.now()
    const gate = admitAutomaticEvidence({
      declaredEvidenceType: candidate.evidenceType,
      declaredEvidenceRefs: candidate.evidenceRefs,
      batchSize: batch.length,
      now,
    })

    const buildRecord = (
      metadata: MemoryEvidenceMetadata,
      provenanceEntries: readonly MemoryProvenanceInputEntry[],
      factOccurredAt?: number,
    ) => ({
      memoryId: this.idFactory(),
      scopeType,
      subject,
      kind,
      scopeId,
      content,
      contentHash: '',
      // Historical GROUP writes are always SHARED.
      visibility: 'SHARED' as const,
      origin: 'AUTOMATIC' as const,
      sourceConversationType: 'GROUP' as const,
      sourceConversationId: slot.conversationId,
      sourceSenderId: slot.requesterId,
      createdAt: now,
      updatedAt: now,
      ...(factOccurredAt === undefined ? {} : { factOccurredAt }),
      isDeleted: false,
      ...(candidate.memorySlot !== undefined &&
          isCurrentSlotKindCompatible(candidate.memorySlot, kind) &&
          subject === 'CURRENT_REQUESTER' &&
          (scopeType === MEMORY_SCOPE_OWNER || scopeType === MEMORY_SCOPE_MEMBER) &&
          kind !== 'ADDRESS_PREFERENCE' &&
          (metadata.evidenceType === 'EXPLICIT_SELF_STATEMENT' || metadata.evidenceType === 'EXPLICIT_PREFERENCE')
        ? { memorySlot: candidate.memorySlot }
        : {}),
      ...metadata,
      provenance: buildMemoryProvenance(provenanceEntries),
    })

    // EVIDENCE FOUNDATION P1: REPEATED_BEHAVIOR routes through the in-memory
    // cross-batch accumulator before admission; every other class keeps the
    // direct phase-1 gate decision, and every policy/scope/content rejection
    // above keeps its original reason.
    if (gate.outcome === 'ADMIT' && gate.metadata.evidenceType !== 'REPEATED_BEHAVIOR') {
      const supportingEntries: MemoryProvenanceInputEntry[] = []
      let factOccurredAt: number | undefined
      for (const reference of gate.validRefs) {
        const entry = batch[Number(reference.slice(1)) - 1]!
        supportingEntries.push({ ref: entry.sourceMessageRef, occurredAt: entry.occurredAt })
        if (entry.sourceOccurredAt !== null && (factOccurredAt === undefined || entry.sourceOccurredAt > factOccurredAt)) {
          factOccurredAt = entry.sourceOccurredAt
        }
      }
      return { record: buildRecord(gate.metadata, supportingEntries, factOccurredAt) }
    }

    if (gate.outcome === 'SKIP' && gate.reason !== 'INSUFFICIENT_EVIDENCE') {
      this.emitMemoryEvidence({
        origin: 'AUTOMATIC',
        evidenceType: gate.declaredEvidenceType,
        evidenceCount: gate.validReferenceCount,
        confidenceBand: 'LEGACY',
        result: 'SKIPPED',
        reason: gate.reason,
      })
      return { rejection: gate.reason, rejectionStage: 'EVIDENCE' }
    }

    // REPEATED_BEHAVIOR: this batch's contribution joins the runtime-maintained
    // pool, and the accumulated count — never any provider claim — decides
    // admission. The candidate key is deterministic (scope identity + subject +
    // kind + normalized content); no raw content enters the pool.
    const candidateKey = JSON.stringify([scopeType, scopeId, subject, kind, normalizeEvidenceKeyContent(content)])
    const sourceMessageKeys: string[] = []
    const sourceReferences: EvidenceSourceReference[] = []
    for (const reference of gate.validRefs) {
      const entry = batch[Number(reference.slice(1)) - 1]!
      sourceMessageKeys.push(MemoryText.hash(JSON.stringify([slot.conversationId, slot.requesterId, entry.messageId])))
      sourceReferences.push({
        ref: entry.sourceMessageRef,
        occurredAt: Number.isFinite(entry.occurredAt) ? new Date(entry.occurredAt).toISOString() : null,
      })
    }
    const added = this.accumulator.addEvidence({
      candidateKey,
      evidenceType: 'REPEATED_BEHAVIOR',
      sourceMessageKeys,
      sourceReferences,
      scopeId,
    })
    if (added.outcome === 'ACCEPTED') {
      const thresholdReached = added.entry.evidenceCount >= REPEATED_EVIDENCE_ADMISSION_THRESHOLD
      this.emitMemoryEvidenceAccumulator({
        evidenceType: 'REPEATED_BEHAVIOR',
        count: added.entry.evidenceCount,
        result: added.expiredPrior ? 'EXPIRED' : thresholdReached ? 'PASS' : 'WAITING',
        reason: added.expiredPrior ? 'TTL_EXPIRED' : thresholdReached ? 'EVIDENCE_ADMITTED' : 'INSUFFICIENT_EVIDENCE',
      })
    } else {
      this.emitMemoryEvidenceAccumulator({
        evidenceType: 'REPEATED_BEHAVIOR',
        count: 0,
        result: 'REJECTED',
        reason: added.reason,
      })
    }

    if (added.outcome === 'ACCEPTED' && added.newMessageCount > 0 &&
        added.entry.evidenceCount >= REPEATED_EVIDENCE_ADMISSION_THRESHOLD) {
      const accumulatedProvenance: MemoryProvenanceInputEntry[] = [
        ...added.entry.sourceProvenanceEntries.values(),
      ]
      return {
        record: buildRecord(accumulatedRepeatedEvidenceMetadata({
          evidenceCount: added.entry.evidenceCount,
          firstSeenAt: added.entry.firstSeenAt,
          now,
        }), accumulatedProvenance),
      }
    }
    this.emitMemoryEvidence({
      origin: 'AUTOMATIC',
      evidenceType: 'REPEATED_BEHAVIOR',
      evidenceCount: added.outcome === 'ACCEPTED' ? added.entry.evidenceCount : 0,
      confidenceBand: 'LEGACY',
      result: 'SKIPPED',
      reason: 'INSUFFICIENT_EVIDENCE',
    })
    return { rejection: 'INSUFFICIENT_EVIDENCE', rejectionStage: 'EVIDENCE' }
  }

  private groupScopeRule(request: Pick<MemoryReadRequest, 'conversationId'>): MemoryAccessRule {
    return { scopeType: MEMORY_SCOPE_GROUP, scopeId: request.conversationId, visibility: 'SHARED' }
  }

  private hasSelfDeclaredAddressPreferenceEvidence(
    candidate: MemoryCandidate,
    batch: readonly BufferedEntry[],
  ): boolean {
    for (const reference of candidate.evidenceRefs ?? []) {
      if (typeof reference !== 'string') continue
      const match = /^M([1-9]\d*)$/u.exec(reference)
      if (match === null) continue
      const source = batch[Number(match[1]) - 1]?.message.content
      if (source !== undefined && isExplicitSelfAddressEvidence(source)) return true
    }
    return false
  }

  private readableRecords(records: readonly MemoryRecord[]): MemoryRecord[] {
    return this.readableRecordsDetailed(records).records
  }

  /**
   * READ PATH V2 — the same three readability filters in the same order, with a
   * per-rule count of what each one removed.
   *
   * A record that meets several rejection conditions is counted once, under the
   * rule that rejected it first, because the original short-circuit order is the
   * execution order. `records` is byte-identical to the pre-V2 filter, so no
   * verdict changes; only the sum of the discarded sets becomes visible.
   */
  private readableRecordsDetailed(records: readonly MemoryRecord[]): MemoryReadableFilterResult {
    const kept: MemoryRecord[] = []
    let droppedHistoricalAutomaticGroupCount = 0
    let droppedUnreadableKindCount = 0
    let droppedDirtyRequesterLocalPreferenceCount = 0
    for (const record of records) {
      if (isHistoricalAutomaticGroupRecord(record)) {
        droppedHistoricalAutomaticGroupCount += 1
        continue
      }
      if (!isReadableMemoryKind(record.kind, record.content, record.subject)) {
        droppedUnreadableKindCount += 1
        continue
      }
      if (isDirtyRequesterLocalPreference(record)) {
        droppedDirtyRequesterLocalPreferenceCount += 1
        continue
      }
      kept.push(record)
    }
    return {
      records: kept,
      droppedHistoricalAutomaticGroupCount,
      droppedUnreadableKindCount,
      droppedDirtyRequesterLocalPreferenceCount,
    }
  }

  private emitCandidatePolicy(
    subject: MemorySubject,
    kind: MemoryKind,
    reason: Exclude<MemoryCandidateRejection, 'EMPTY_FACT' | 'CONTENT_TOO_LONG' | 'RAW_IDENTITY_IN_CONTENT' | 'SCOPE_NOT_ALLOWED_FOR_ROLE' | 'SCOPE_IDENTITY_MISSING'>,
  ): void {
    emitDiagnostic(this.log, this.sink, 'MEMORY_CANDIDATE_POLICY', {
      subject,
      kind,
      result: 'REJECT',
      reason,
    })
  }

  private explicitCandidates(request: ExplicitMemoryRequest, limit: number): MemoryRecord[] {
    const rules: MemoryAccessRule[] = [
      ...this.personalScopeRules(request),
      { scopeType: MEMORY_SCOPE_GROUP, scopeId: request.conversationId, visibility: 'SHARED' },
    ]
    return this.filterRequesterScopedRecords(this.readableRecords(this.store.retrieve(rules, limit)), request)
  }

  private personalScope(role: RequesterRole): typeof MEMORY_SCOPE_OWNER | typeof MEMORY_SCOPE_MEMBER {
    return role === 'OWNER' ? MEMORY_SCOPE_OWNER : MEMORY_SCOPE_MEMBER
  }

  private personalScopeId(request: Pick<MemoryReadRequest, 'conversationType' | 'conversationId' | 'requesterId' | 'requesterRole'>): string {
    return request.conversationType === 'GROUP' && request.requesterRole === 'MEMBER'
      ? memberScopeId(request.conversationId, request.requesterId)
      : request.requesterId
  }

  private personalScopeRules(request: Pick<MemoryReadRequest, 'conversationType' | 'conversationId' | 'requesterId' | 'requesterRole'>): MemoryAccessRule[] {
    const scopeType = this.personalScope(request.requesterRole)
    const currentScopeId = this.personalScopeId(request)
    const rules: MemoryAccessRule[] = [
      { scopeType, scopeId: currentScopeId, visibility: 'SHARED' },
    ]
    // Read old MEMBER records only when their recorded source conversation proves
    // the same room. They cannot be used as a cross-room fallback.
    if (scopeType === MEMORY_SCOPE_MEMBER && currentScopeId !== request.requesterId) {
      rules.push({ scopeType, scopeId: request.requesterId, visibility: 'SHARED' })
    }
    return rules
  }

  private filterRequesterScopedRecords<T extends MemoryRecord>(records: readonly T[], request: Pick<MemoryReadRequest, 'conversationType' | 'conversationId' | 'requesterId' | 'requesterRole'>): T[] {
    return this.filterRequesterScopedRecordsDetailed(records, request).records
  }

  /**
   * READ PATH V2 — same requester-scope filter (GROUP + MEMBER only), same
   * predicate, plus the count it removed. The non-GROUP / OWNER path is
   * untouched and reports zero because it never filters.
   */
  private filterRequesterScopedRecordsDetailed<T extends MemoryRecord>(
    records: readonly T[],
    request: Pick<MemoryReadRequest, 'conversationType' | 'conversationId' | 'requesterId' | 'requesterRole'>,
  ): MemoryRequesterScopeFilterResult<T> {
    const currentScopeId = this.personalScopeId(request)
    if (request.conversationType !== 'GROUP' || request.requesterRole !== 'MEMBER') {
      return { records: [...records], droppedRequesterScopeCount: 0 }
    }
    const kept = records.filter((record) =>
      record.scopeType !== MEMORY_SCOPE_MEMBER ||
      isCurrentRequesterPersonalMemory(record, {
        requesterId: request.requesterId,
        personalScopeType: MEMORY_SCOPE_MEMBER,
        personalScopeId: currentScopeId,
        legacyMemberConversationId: request.conversationId,
      }))
    return { records: kept, droppedRequesterScopeCount: records.length - kept.length }
  }

  private rememberMessage(messageId: string): void {
    this.seen.add(messageId)
    this.seenMessageIds.push(messageId)
    while (this.seenMessageIds.length > MEMORY_SEEN_MESSAGE_LIMIT) {
      const evicted = this.seenMessageIds.shift()
      if (evicted !== undefined) {
        this.seen.delete(evicted)
      }
    }
  }
}

/** Write-time validation shared by automatic and explicit writes. */
export function validateContent(content: string, protectedRawIdentities: readonly string[] = []): MemoryCandidateRejection | null {
  const normalized = MemoryText.normalize(content)
  if (normalized.length === 0) {
    return 'EMPTY_FACT'
  }
  if (normalized.length > MEMORY_MAX_CONTENT_CHARS) {
    return 'CONTENT_TOO_LONG'
  }
  if (
    containsRawIdentityMarker(normalized) ||
    protectedRawIdentities.some((identity) => {
      const normalizedIdentity = identity.trim()
      return normalizedIdentity.length > 0 && normalized.includes(normalizedIdentity)
    })
  ) {
    return 'RAW_IDENTITY_IN_CONTENT'
  }
  return null
}

const MEMORY_WRITE_FAILURE_REPLY = '这条记忆没有保存成功。'

/**
 * Resolves only server-validated batch references (`M1..M<batch.length>`) to
 * anonymous HMAC source refs. Model-invented IDs or out-of-range indices are
 * never trusted and degrade status to PARTIAL / UNKNOWN.
 */
function resolveBatchEvidenceSources(
  declaredRefs: readonly unknown[] | undefined,
  batch: readonly BufferedEntry[],
): { sourceRefsField: string; status: MemoryProvenanceStatus } {
  if (!Array.isArray(declaredRefs) || declaredRefs.length === 0) {
    return { sourceRefsField: 'UNKNOWN', status: 'UNKNOWN' }
  }
  const seenIndices = new Set<number>()
  const entries: MemoryProvenanceInputEntry[] = []
  let invalidCount = 0
  for (const ref of declaredRefs) {
    if (typeof ref !== 'string') {
      invalidCount += 1
      continue
    }
    const match = /^M([1-9]\d*)$/u.exec(ref)
    if (match === null) {
      invalidCount += 1
      continue
    }
    const index = Number(match[1])
    if (!Number.isInteger(index) || index < 1 || index > batch.length) {
      invalidCount += 1
      continue
    }
    if (seenIndices.has(index)) {
      continue
    }
    seenIndices.add(index)
    const item = batch[index - 1]!
    entries.push({ ref: item.sourceMessageRef, occurredAt: item.occurredAt })
  }
  if (invalidCount > 0) {
    entries.push({ ref: null, occurredAt: null })
  }
  const provenance = buildMemoryProvenance(entries)
  return {
    sourceRefsField: provenance.sourceMessageRefs.length > 0
      ? provenance.sourceMessageRefs.map((item) => item.ref).join(',')
      : 'UNKNOWN',
    status: provenance.status,
  }
}

function normalizeContentForWrite(content: string, scopeType: MemoryScopeType, requesterId: string): string {
  const normalized = MemoryText.normalize(content)
  return scopeType === MEMORY_SCOPE_GROUP
    ? normalized
    : normalizeCurrentRequesterSelfReference(normalized, requesterId)
}

function isRequesterLocalPreference(subject: MemorySubject, kind: MemoryKind): boolean {
  return subject === 'CURRENT_REQUESTER' && REQUESTER_LOCAL_PREFERENCE_KINDS.includes(kind)
}

function isDirtyRequesterLocalPreference(record: MemoryRecord): boolean {
  if (record.scopeType !== MEMORY_SCOPE_GROUP || record.subject !== 'CURRENT_REQUESTER') {
    return false
  }
  const kind = classifyMemoryKind(record.content, record.kind)
  return isRequesterLocalPreference(record.subject, kind)
}

function isHistoricalAutomaticGroupRecord(record: MemoryRecord): boolean {
  return record.origin === 'AUTOMATIC' && record.scopeType === MEMORY_SCOPE_GROUP
}

function isEligibleCurrentSlotRecord(record: MemoryRecord): boolean {
  return record.origin === 'AUTOMATIC' &&
    (record.scopeType === MEMORY_SCOPE_OWNER || record.scopeType === MEMORY_SCOPE_MEMBER) &&
    record.subject === 'CURRENT_REQUESTER' &&
    record.kind !== 'ADDRESS_PREFERENCE' &&
    record.memorySlot !== undefined &&
    (record.evidenceType === 'EXPLICIT_SELF_STATEMENT' || record.evidenceType === 'EXPLICIT_PREFERENCE')
}

function isCurrentSlotKindCompatible(slot: MemorySlot, kind: MemoryKind): boolean {
  if (slot === 'CURRENT_PRIMARY_RESIDENCE') {
    return kind === 'SELF_FACT'
  }
  return kind === 'CONTENT_PREFERENCE' || kind === 'SOFT_STYLE_PREFERENCE'
}

function explicitAddReply(status: MemoryWriteStatus): string {
  if (status === 'WRITTEN') {
    return '记住了。'
  }
  if (status === 'SKIPPED') {
    return '已经记得了。'
  }
  return MEMORY_WRITE_FAILURE_REPLY
}

export function mutationSystemPrompt(): string {
  return (
    '你是长期记忆变更解析器。只输出一个严格 JSON 对象，不要 Markdown，不要解释，不要输出思考过程。'
    + '格式必须是：{"operation":"ADD|UPDATE|DELETE|NONE","target":"M1","subject":"CURRENT_REQUESTER|OTHER_MEMBER|GROUP|ASSISTANT","content":"...","scope":"OWNER|GROUP","kind":"SELF_FACT|ADDRESS_PREFERENCE|CONTENT_PREFERENCE|SOFT_STYLE_PREFERENCE|THIRD_PARTY_ASSERTION|ASSISTANT_RULE|ASSISTANT_IDENTITY_ASSERTION|ASSISTANT_RELATIONSHIP_ASSERTION|EPHEMERAL_CONVENTION"}；target 可为 M1 或 null。'
    + '当 userRequest 明确要求记住一个当前请求者自己的事实时，operation 必须是 ADD，target 必须是 null；'
    + '“记住我叫某个名字”“记住我是某个名字”“记住我的代号是某个代号”都属于 ADD，'
    + '此时输出示例为 {"operation":"ADD","target":null,"content":"我叫某个名字","scope":"OWNER"}；'
    + 'content 只写无身份标识的自然事实，例如“我叫某个名字”，不要写 wxid、Signature、requesterId、senderId、conversationId 或其他内部 ID。'
    + '“叫我妈妈”只能是 subject=CURRENT_REQUESTER、kind=ADDRESS_PREFERENCE；任何关于 Assistant 是谁、叫什么、是谁的亲属/主人/宠物的断言都必须标为 subject=ASSISTANT 的对应 ASSISTANT_* 类型，运行时会拒绝保存。'
    + '当前请求者自己的称呼、内容或回答风格偏好必须 subject=CURRENT_REQUESTER；“这个群/本群”的整体偏好必须 subject=GROUP。scope 字段仅供解析，运行时会按共享意图、主体和可信 requester role 决定实际范围。'
    + '没有候选记忆不会阻止 ADD。只有无法确定是何种记忆变更时才输出 operation=NONE。'
  )
}

export function mutationUserPrompt(question: string, candidates: readonly MemoryRecord[]): string {
  const candidateText = candidates.length === 0
    ? '（无候选记忆）'
    : candidates
        .map(
          (candidate, index) =>
            `M${index + 1}: subject=${candidate.subject ?? 'CURRENT_REQUESTER'} scope=${candidate.scopeType} kind=${candidate.kind ?? 'SELF_FACT'} visibility=${candidate.visibility} content=${MemoryText.forModel(candidate.content)}`,
        )
        .join('\n')
  return `conversationType=GROUP\ntrigger=EXPLICIT_REMEMBER\ncandidates:\n${candidateText}\n\nuserRequest:\n${question}`
}

/** Historical `ParseMutation`: strict JSON object, with narrow provider-shape normalization. */
export function parseMemoryMutation(response: string): MemoryMutation {
  return parseMemoryMutationDetailed(response).mutation
}

/**
 * Parses only a JSON object (or one complete JSON markdown fence). Known
 * provider field aliases are normalized at this boundary; free-form prose and
 * reasoning are never interpreted as a mutation.
 */
export function parseMemoryMutationDetailed(response: string): MemoryMutationParseDiagnostics {
  const boundary = sanitizeMutationText(response)
  const contentPresent = boundary.length > 0
  const contentChars = boundary.length
  if (!contentPresent) {
    return {
      mutation: noneMutation(),
      mutationParseResult: 'EMPTY_RESPONSE',
      schemaValid: false,
      contentPresent,
      contentChars,
    }
  }

  let document: unknown
  try {
    document = JSON.parse(boundary) as unknown
  } catch {
    return {
      mutation: noneMutation(),
      mutationParseResult: 'INVALID_JSON',
      schemaValid: false,
      contentPresent,
      contentChars,
    }
  }

  if (typeof document !== 'object' || document === null || Array.isArray(document)) {
    return {
      mutation: noneMutation(),
      mutationParseResult: 'SCHEMA_INVALID',
      schemaValid: false,
      contentPresent,
      contentChars,
    }
  }

  const record = unwrapMutationDocument(document as Record<string, unknown>)
  if (record === null) {
    return {
      mutation: noneMutation(),
      mutationParseResult: 'SCHEMA_INVALID',
      schemaValid: false,
      contentPresent,
      contentChars,
    }
  }

  const operationValue = record.operation ?? record.type
  const operation = typeof operationValue === 'string' ? operationValue.trim().toUpperCase() : ''
  if (operation !== 'ADD' && operation !== 'UPDATE' && operation !== 'DELETE' && operation !== 'NONE') {
    return {
      mutation: noneMutation(),
      mutationParseResult: 'SCHEMA_INVALID',
      schemaValid: false,
      contentPresent,
      contentChars,
    }
  }

  if (!hasValidMutationFieldTypes(record) ||
      ((operation === 'ADD' || operation === 'UPDATE') && typeof record.content !== 'string') ||
      ((operation === 'UPDATE' || operation === 'DELETE') && typeof record.target !== 'string') ||
      (record.kind !== undefined && record.kind !== null &&
        (typeof record.kind !== 'string' ||
          !MEMORY_KINDS.includes(record.kind.trim().toUpperCase() as MemoryKind))) ||
      (record.subject !== undefined && record.subject !== null &&
        (typeof record.subject !== 'string' ||
          !MEMORY_SUBJECTS.includes(record.subject.trim().toUpperCase() as MemorySubject)))) {
    return {
      mutation: noneMutation(),
      mutationParseResult: 'SCHEMA_INVALID',
      schemaValid: false,
      contentPresent,
      contentChars,
    }
  }

  const mutation: MemoryMutation = {
    operation,
    target: typeof record.target === 'string' ? record.target : null,
    content: typeof record.content === 'string' ? record.content : null,
    scope: typeof record.scope === 'string' ? record.scope : null,
    kind: typeof record.kind === 'string' && MEMORY_KINDS.includes(record.kind.trim().toUpperCase() as MemoryKind)
      ? record.kind.trim().toUpperCase() as MemoryKind
      : null,
    subject: typeof record.subject === 'string' && MEMORY_SUBJECTS.includes(record.subject.trim().toUpperCase() as MemorySubject)
      ? record.subject.trim().toUpperCase() as MemorySubject
      : null,
  }
  return {
    mutation,
    mutationParseResult: operation === 'NONE' ? 'MODEL_NONE' : 'PARSED',
    schemaValid: true,
    contentPresent,
    contentChars,
  }
}

function sanitizeMutationText(response: string): string {
  // The FINAL_ANSWER boundary applies to memory mutation parsing too: provider
  // reasoning is stripped before anything is interpreted.
  const boundary = sanitizeFinalAnswer(response)
  if (boundary.unterminatedTag) {
    return ''
  }
  const text = boundary.text.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(text)
  return (fenced?.[1] ?? text).trim()
}

function noneMutation(): MemoryMutation {
  return { operation: 'NONE', target: null, content: null, scope: null, kind: null, subject: null }
}

function hasValidMutationFieldTypes(record: Record<string, unknown>): boolean {
  return ['target', 'content', 'scope', 'kind', 'subject'].every((field) => {
    if (!(field in record)) {
      return true
    }
    const value = record[field]
    return value === null || typeof value === 'string'
  })
}

/** Only a single documented wrapper is accepted; arbitrary prose is rejected. */
function unwrapMutationDocument(document: Record<string, unknown>): Record<string, unknown> | null {
  if ('operation' in document || 'type' in document) {
    return document
  }
  const nested = document.mutation
  return typeof nested === 'object' && nested !== null && !Array.isArray(nested)
    ? nested as Record<string, unknown>
    : null
}

const MUTATION_ATTRIBUTE_VALUE = new RegExp(`^(?:我|咱)的?(${MEMORY_ATTRIBUTE_OBJECT})(?:是|叫|为)(.+)$`, 'u')
const MUTATION_ATTRIBUTE_UPDATE = new RegExp(`^(?:把)?(?:我|咱)的?(${MEMORY_ATTRIBUTE_OBJECT})$`, 'u')
const MUTATION_PRIOR_ATTRIBUTE = new RegExp(`^我(?:之前|上次|以前)说的(${MEMORY_ATTRIBUTE_OBJECT})$`, 'u')
const MUTATION_DELETE_PREFIX = new RegExp(MEMORY_DELETE_VERB, 'u')
const MUTATION_UPDATE_PREFIX = new RegExp(`^${POLITE_PREFIX}?(?:修改|更新|改一下)(?:一下)?记忆[\\s：:，,]*`, 'u')
const MUTATION_UPDATE_VERB = new RegExp(UPDATE_VERB, 'u')
const SIMPLE_SELF_NAME = /^我叫\s*(.+)$/u
const MUTATION_NAME_ATTRIBUTE = new RegExp(`^${MEMORY_NAME_ATTRIBUTE}$`, 'u')
const MUTATION_ADDRESS_ATTRIBUTE = /^(?:称呼|昵称)$/u
const EXPLICIT_ADDRESS_UPDATE_PREFIX = /^(?:(?:请|麻烦|帮我)?(?:以后)?(?:叫|喊|称呼)我|我叫|我是|(?:我|咱)的?(?:名字|姓名|称呼|昵称)(?:是|叫|为))\s*/u
const MUTATION_PRIOR_TARGET = /^(?:把)?(?:我)?(?:之前|上次|原来|以前|刚刚|刚才)(?:让你记住|说过要记住|记住|保存|记|说|存|提)(?:的|过)(.+)$/u
const MUTATION_DEICTIC_TARGET = /^(?:把)?(?:(?:这条|那条)?记忆|(?:我)?(?:之前|刚才|上次|以前)(?:让你)?(?:记住|记|保存)的(?:这条|那条|内容|记忆))?$/u

/**
 * READ PATH V2 — output of the readability filter with per-rule exclusion
 * counts. A record excluded by several rules is counted under the first rule
 * that rejected it (the original short-circuit order), so the counts sum to
 * exactly `input - records.length` and never double-count.
 */
interface MemoryReadableFilterResult {
  records: MemoryRecord[]
  droppedHistoricalAutomaticGroupCount: number
  droppedUnreadableKindCount: number
  droppedDirtyRequesterLocalPreferenceCount: number
}

/** READ PATH V2 — requester-scope filter output with its exclusion count. */
interface MemoryRequesterScopeFilterResult<T extends MemoryRecord> {
  records: T[]
  droppedRequesterScopeCount: number
}

function mergeScopedEligible(
  personal: readonly MemoryRecord[],
  group: readonly MemoryRecord[],
  limit: number,
): MemoryRecord[] {
  return mergeScopedEligibleDetailed(personal, group, limit).records
}

/**
 * READ PATH V2 — the unchanged 20 / 10 / 30 allocation, returning how many
 * records each scope contributed so the quota drop becomes countable.
 *
 * The arithmetic below is the pre-V2 arithmetic, moved without modification:
 * personal keeps `min(personal, 20)`, group keeps `min(group, 10)`, and the
 * remaining budget goes to personal first, then group.
 */
function mergeScopedEligibleDetailed(
  personal: readonly MemoryRecord[],
  group: readonly MemoryRecord[],
  limit: number,
): { records: MemoryRecord[]; personalKept: number; groupKept: number } {
  const personalQuota = Math.min(personal.length, MEMORY_PERSONAL_ELIGIBLE_RESERVE)
  const groupQuota = Math.min(group.length, MEMORY_GROUP_ELIGIBLE_RESERVE)
  const remaining = Math.max(0, limit - personalQuota - groupQuota)
  const extraPersonal = Math.min(personal.length - personalQuota, remaining)
  const extraGroup = Math.min(group.length - groupQuota, remaining - extraPersonal)
  const personalKept = personal.slice(0, personalQuota + extraPersonal)
  const groupKept = group.slice(0, groupQuota + extraGroup)
  return {
    records: [...personalKept, ...groupKept],
    personalKept: personalKept.length,
    groupKept: groupKept.length,
  }
}

function parseUpdatedAddressPreference(content: string) {
  const trimmed = MemoryText.normalize(content)
  if (trimmed.length === 0) {
    return { outcome: 'MISS' as const }
  }
  const direct = parseSelfAddressPreference(trimmed)
  const parsed = direct.outcome !== 'MISS'
    ? direct
    : (() => {
        const stripped = trimmed.replace(EXPLICIT_ADDRESS_UPDATE_PREFIX, '').trim()
        return stripped.length === 0 ? { outcome: 'MISS' as const } : parseSelfAddressPreference(`叫我${stripped}`)
      })()
  if (parsed.outcome !== 'MATCH') {
    return parsed
  }
  // Hard round-trip contract: any nickname persisted via UPDATE must be
  // readable verbatim through the authoritative stored-address reader.
  const canonical = normalizeStoredSelfAddressPreference(parsed.nickname)
  if (canonical === null || canonical !== parsed.nickname) {
    return { outcome: 'REJECT' as const, reason: 'INVALID_NICKNAME' as const }
  }
  return { outcome: 'MATCH' as const, nickname: canonical }
}

function normalizeMutationTarget(text: string): string {
  return MemoryText.normalize(text).replace(/[。！!]+$/u, '').trim()
}

function findExplicitMutationTargets(
  question: string,
  operation: 'DELETE' | 'UPDATE',
  authorized: readonly MemoryRecord[],
): MemoryRecord[] {
  const target = normalizeMutationTarget(operation === 'DELETE'
    ? question.replace(MUTATION_DELETE_PREFIX, '')
    : question.replace(MUTATION_UPDATE_PREFIX, '').split(MUTATION_UPDATE_VERB, 1)[0]!)
  const specified = MUTATION_ATTRIBUTE_VALUE.exec(target)
  const attribute = specified?.[1] ?? (operation === 'UPDATE' ? MUTATION_ATTRIBUTE_UPDATE : MUTATION_PRIOR_ATTRIBUTE).exec(target)?.[1]
  if (attribute !== undefined) {
    const targetsName = MUTATION_NAME_ATTRIBUTE.test(attribute)
    const targetsAddress = MUTATION_ADDRESS_ATTRIBUTE.test(attribute)
    const attributeMatches = authorized.filter((record) => {
      if (record.scopeType !== MEMORY_SCOPE_OWNER || (record.subject !== undefined && record.subject !== 'CURRENT_REQUESTER')) return false
      const content = normalizeMutationTarget(record.content)
      const stored = MUTATION_ATTRIBUTE_VALUE.exec(content)
      const selfName = stored === null ? SIMPLE_SELF_NAME.exec(content) : null
      const matchesAttribute = stored?.[1] === attribute ||
        (targetsName && (selfName !== null || MUTATION_NAME_ATTRIBUTE.test(stored?.[1] ?? '')))
      const value = stored?.[2] ?? selfName?.[1]
      return matchesAttribute && (specified === null || value?.trim() === specified[2]?.trim())
    })
    if (!targetsName && !targetsAddress) {
      return attributeMatches
    }
    const addressMatches = authorized.filter((record) => {
      if (record.scopeType !== MEMORY_SCOPE_OWNER ||
          (record.subject !== undefined && record.subject !== 'CURRENT_REQUESTER') ||
          record.kind !== 'ADDRESS_PREFERENCE') {
        return false
      }
      const value = normalizeStoredSelfAddressPreference(record.content, {
        trustedStructured: record.origin === 'EXPLICIT_SELF_ADDRESS',
      })
      return value !== null && (specified === null || value === specified[2]?.trim())
    })
    if (targetsAddress) {
      const seenIds = new Set(attributeMatches.map((record) => record.memoryId))
      return [...attributeMatches, ...addressMatches.filter((record) => !seenIds.has(record.memoryId))]
    }
    return attributeMatches.length > 0 ? attributeMatches : addressMatches
  }

  if (MUTATION_DEICTIC_TARGET.test(target)) return [...authorized]
  const namedTarget = MUTATION_PRIOR_TARGET.exec(target)?.[1]?.trim()
  return authorized.filter((record) => {
    const content = normalizeMutationTarget(record.content)
    return content.length > 0 && (target === content ||
      (namedTarget !== undefined && namedTarget.length >= 2 && content.includes(namedTarget)))
  })
}

/** Historical `TryResolveCandidate`: only `M<n>` referring to a loaded candidate. */
export function resolveMutationTarget(
  target: string | null,
  candidates: readonly MemoryRecord[],
): MemoryRecord | null {
  if (!target || !/^M[1-9]\d*$/u.test(target)) {
    return null
  }
  const index = Number.parseInt(target.slice(1), 10)
  if (!Number.isInteger(index) || index < 1 || index > candidates.length) {
    return null
  }
  return candidates[index - 1] ?? null
}
