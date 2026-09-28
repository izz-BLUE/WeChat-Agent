/**
 * GROUP_AMBIENT_CONTEXT: the passive, group-scoped ambient transcript.
 *
 * A group member who does not @ the bot still writes the sentence the next real
 * mention depends on. "你觉得是什么原因？" is unanswerable on its own; the two
 * ordinary messages before it are what make it answerable. This store is the only
 * place those messages go.
 *
 * It is deliberately NOT:
 *  - persistent memory. Nothing here is extracted, summarised, written to the
 *    memory file or restored on boot: the store is process memory and a restart
 *    empties it. Ambient chatter must never cross the long-term memory boundary;
 *  - requester context. A non-mentioned message never enters the requester
 *    conversation, so ambient chatter can never be attributed to whoever asks
 *    next;
 *  - an authorization input. The rendered speaker labels carry no authority and
 *    are never compared against operator configuration.
 *
 * Scope is one group (the conversation id). Two groups never share entries,
 * counters or speaker numbering.
 *
 * One event, one render: an @-message is captured here too (the next member to
 * ask needs to see that the question was already asked), so the same inbound
 * event is held by both this store and the recent-conversation transcript. The
 * renderer therefore accepts the event ids another view is rendering and drops
 * them, by id, never by text (see `AmbientRenderRequest.excludeEventIds`).
 *
 * Hard bounds — both apply, neither replaces the other:
 *  - `maxEntries`: the newest N entries survive per group;
 *  - `ttlMs`: an entry older than the TTL is dropped at the next touch.
 * A final render budget keeps 30 long messages from blowing up the prompt;
 * informative recent lines win, with bounded neighborhood support and LOW-value
 * lines used only when budget remains.
 *
 * Privacy: entries keep the trusted runtime identity in memory purely to tell
 * two speakers apart. It is never rendered, never logged and never stored. Logs
 * carry enums and counts only.
 */
import { formatDiagnosticLine, type PersistentRuntimeLogSink } from './persistent-runtime-log.js'
import { isAssistantMessageOrigin, type AssistantMessageOrigin } from './assistant-message-origin.js'
import { sanitizePublicDisplayName } from './public-display-name.js'
import { topicSourceEventId, type GroupTopicCompactionEvent } from './group-topic-capsule.js'

/** Scope token used in every ambient diagnostic. */
export const AMBIENT_SCOPE = 'GROUP_AMBIENT'

/** Prefix of a group-local pseudonym for a member who is not the current requester. */
export const AMBIENT_SPEAKER_PREFIX = 'AMBIENT_SPEAKER_'

/**
 * Label of the requester whose message triggered the current turn. It is
 * resolved per render, not per append, so the same member is the current
 * requester in one turn and an ambient speaker in the next.
 */
export const CURRENT_REQUESTER_LABEL = 'CURRENT_REQUESTER'

/** Label of the bot's own group replies inside the ambient transcript. */
export const ASSISTANT_LABEL = 'ASSISTANT'

export type AmbientSpeakerType = 'MEMBER' | 'ASSISTANT'

/** Small, explainable quality class used only while selecting ambient context. */
export type AmbientInformationQuality = 'HIGH' | 'NORMAL' | 'LOW'

/** Provider-safe relation between an assistant line and the current turn. */
export type AmbientReplyTarget = 'CURRENT_REQUESTER' | 'OTHER_MEMBER' | 'UNKNOWN' | 'NONE'

/** One ambient entry as captured. `speakerId` is trusted and in-memory only. */
export interface AmbientEntryInput {
  messageId: string
  speakerId: string
  speakerType: AmbientSpeakerType
  /** Local public display metadata; never used as a correlation key. */
  publicDisplayName?: string | null
  /**
   * Trusted requester identity for an assistant reply. This is process-local
   * correlation state only: it is never rendered, logged or persisted.
   */
  replyToSpeakerId?: string
  /** Runtime provenance for assistant speech; MEMBER entries must not carry it. */
  assistantOrigin?: AssistantMessageOrigin
  text: string
  timestamp: number
}

interface AmbientStoredEntry extends AmbientEntryInput {
  /** Process-local arrival time; the wire timestamp remains event ordering data. */
  storedAt: number
}

/** One rendered transcript line. Never carries a raw identity. */
export interface AmbientLine {
  label: string
  /** Provider-facing display metadata; `label` remains the internal correlation label. */
  publicDisplayName?: string | null
  text: string
  /** Short-term event identity, never rendered into a provider prompt. */
  messageId?: string
  /** Provider-safe assistant ownership relation; never a raw identity. */
  replyTarget?: AmbientReplyTarget
  /** Provider-safe runtime provenance; never inferred from text. */
  assistantOrigin?: AssistantMessageOrigin
}

export interface AmbientRenderRequest {
  /** Current time in epoch milliseconds; defaults to the store clock. */
  now?: number
  /** Trusted requester identity of the turn being rendered, if any. */
  currentRequesterId?: string
  /** Message being answered right now; it must not appear twice in one prompt. */
  excludeMessageId?: string
  /**
   * Event ids another context view is rendering in this same prompt.
   *
   * An @-message is group history, so it is captured here as well as in the
   * recent-conversation transcript. That is two stores holding one event, and the
   * prompt must not present it twice: the transcript is the "actually entered the
   * Agent" view and wins, so those event ids are dropped from this render and the
   * ambient section becomes the complement of the transcript — the ordinary
   * chatter that never reached the Agent.
   *
   * Identity is the delivery id, never the text: two members saying "好的" are two
   * events with two ids, and only the one already rendered elsewhere is dropped.
   */
  excludeEventIds?: readonly string[]
  /** Hashed source ids already represented by a Topic Capsule. */
  excludeCompactedEventIds?: readonly string[]
  /** Optional per-render entry cap; defaults to the store cap. */
  limit?: number
  /** Optional per-render character budget; defaults to the store budget. */
  maxChars?: number
}

/** Provider-independent raw recent text used by deterministic Topic stale checks. */
export interface AmbientRecentEvent {
  text: string
  timestamp: number
}

export interface AmbientSelection {
  lines: readonly AmbientLine[]
  /** Entries that survived the TTL and every exclusion for this render. */
  availableCount: number
  /** Entries actually rendered after the entry and character budgets. */
  selectedCount: number
  /** Entries removed by the TTL during this read. */
  expiredDropped: number
  /** Entries dropped because another context view already rendered the event. */
  crossContextDropped: number
  /** Number of stored entries removed because they are the current turn. */
  currentEventDropped: number
  /** Entries omitted because a Topic Capsule already covers them. */
  compactedDropped: number
  /** Selected informative events, split by the deterministic quality class. */
  highSelected: number
  normalSelected: number
  lowSelected: number
  /** Selected lines added only to keep a small preceding neighborhood. */
  adjacencyAdded: number
  /** Short LOW-value consecutive duplicates omitted by selection; the store is unchanged. */
  duplicateDropped: number
}

export interface AmbientCompactionSelection {
  events: readonly GroupTopicCompactionEvent[]
  availableCount: number
  eligibleChars: number
  coveredDropped: number
  recentRawCount: number
  expiredDropped: number
}

export type AmbientAppendResult = 'PASS' | 'DUPLICATE' | 'REJECTED'

export interface AmbientAppendOutcome {
  result: AmbientAppendResult
  /** Entries held for this group after the append (and after trimming). */
  messageCount: number
  /** Entries removed by the TTL during this append. */
  expiredDropped: number
}

export interface GroupAmbientContextOptions {
  /** Entries retained per group. */
  maxEntries?: number
  /** Entry lifetime in milliseconds. */
  ttlMs?: number
  /** Default character budget for one render. */
  maxChars?: number
  /** Durable diagnostic sink. Absent means stdout-only diagnostics. */
  sink?: PersistentRuntimeLogSink
  /** Injectable clock so TTL behaviour is deterministic in tests. */
  now?: () => number
}

export const DEFAULT_AMBIENT_MAX_ENTRIES = 30
export const DEFAULT_AMBIENT_TTL_MS = 30 * 60 * 1000
export const DEFAULT_AMBIENT_MAX_CHARS = 4000
export const DEFAULT_AMBIENT_ADJACENCY_LOOKBACK = 2

/**
 * Per-group ambient transcript. Every mutating path prunes first, so a reader can
 * never observe an entry that already outlived its TTL.
 */
export class GroupAmbientContext {
  private readonly entriesByGroup = new Map<string, AmbientStoredEntry[]>()
  private readonly labelsByGroup = new Map<string, Map<string, string>>()
  private readonly maxEntries: number
  private readonly ttlMs: number
  private readonly maxChars: number
  private readonly sink?: PersistentRuntimeLogSink
  private readonly clock: () => number

  public constructor(options: GroupAmbientContextOptions = {}) {
    this.maxEntries = options.maxEntries ?? DEFAULT_AMBIENT_MAX_ENTRIES
    this.ttlMs = options.ttlMs ?? DEFAULT_AMBIENT_TTL_MS
    this.maxChars = options.maxChars ?? DEFAULT_AMBIENT_MAX_CHARS
    this.sink = options.sink
    this.clock = options.now ?? (() => Date.now())
  }

  /**
   * Append one ambient entry.
   *
   * A missing field, an empty body or a non-finite timestamp is refused instead
   * of being repaired: a half-known line in the transcript is worse than a gap.
   * A repeated message id is a duplicate delivery, not a second utterance, so the
   * stored transcript keeps exactly one copy of it.
   */
  public append(groupKey: string, entry: AmbientEntryInput): AmbientAppendOutcome {
    const now = this.clock()
    if (!isUsableGroup(groupKey) || !isUsableEntry(entry)) {
      const outcome: AmbientAppendOutcome = {
        result: 'REJECTED',
        messageCount: this.entriesByGroup.get(groupKey)?.length ?? 0,
        expiredDropped: 0,
      }
      this.diagnose('CONTEXT_APPEND', entry.speakerType, outcome)
      return outcome
    }

    const expiredDropped = this.prune(groupKey, now)
    const entries = this.entriesByGroup.get(groupKey) ?? []
    if (entries.some((existing) => existing.messageId === entry.messageId)) {
      const outcome: AmbientAppendOutcome = {
        result: 'DUPLICATE',
        messageCount: entries.length,
        expiredDropped,
      }
      this.diagnose('CONTEXT_APPEND', entry.speakerType, outcome)
      return outcome
    }

    if (entry.speakerType === 'MEMBER') {
      // Numbering is assigned once per (group, speaker) and never reused, so a
      // member keeps the same label for the whole Agent lifetime.
      this.labelFor(groupKey, entry.speakerId)
    }
    entries.push({
      ...entry,
      publicDisplayName: sanitizePublicDisplayName(entry.publicDisplayName),
      text: entry.text.trim(),
      storedAt: now,
    })
    if (entries.length > this.maxEntries) {
      entries.splice(0, entries.length - this.maxEntries)
    }

    this.entriesByGroup.set(groupKey, entries)
    const outcome: AmbientAppendOutcome = {
      result: 'PASS',
      messageCount: entries.length,
      expiredDropped,
    }
    this.diagnose('CONTEXT_APPEND', entry.speakerType, outcome)
    return outcome
  }

  /**
   * Render the ambient transcript that may be handed to the provider.
   *
   * Two exclusions apply, both by event identity:
   *  - the message currently being answered is excluded by id: it is the active
   *    request, and repeating it here as well would make the model read one
   *    utterance as two;
   *  - events another context view is rendering in this same prompt are excluded
   *    by id, so the ambient section complements the recent-conversation
   *    transcript instead of duplicating it.
   */
  public select(groupKey: string, request: AmbientRenderRequest): AmbientSelection {
    const expiredDropped = this.prune(groupKey, request.now ?? this.clock())
    const entries = this.entriesByGroup.get(groupKey) ?? []
    const renderedElsewhere =
      request.excludeEventIds === undefined ? undefined : new Set(request.excludeEventIds)
    const compacted = request.excludeCompactedEventIds === undefined
      ? undefined
      : new Set(request.excludeCompactedEventIds)

    const indexedEntries = entries.map((entry, sourceIndex) => ({ entry, sourceIndex }))
    const withoutActive = indexedEntries.filter(
      ({ entry }) => request.excludeMessageId === undefined || entry.messageId !== request.excludeMessageId,
    )
    const currentEventDropped = entries.length - withoutActive.length
    const withoutCompacted = compacted === undefined
      ? withoutActive
      : withoutActive.filter(({ entry }) => !compacted.has(topicSourceEventId(groupKey, entry.messageId)))
    const compactedDropped = withoutActive.length - withoutCompacted.length
    const eligible = renderedElsewhere === undefined
      ? withoutCompacted
      : withoutCompacted.filter(({ entry }) => !renderedElsewhere.has(entry.messageId))
    const crossContextDropped = withoutCompacted.length - eligible.length

    const limit = Math.max(0, Math.min(request.limit ?? this.maxEntries, this.maxEntries))
    const maxChars = Math.max(0, Math.min(request.maxChars ?? this.maxChars, this.maxChars))
    const candidates = eligible.map(({ entry, sourceIndex }, index) => ({
      entry,
      index,
      sourceIndex,
      quality: classifyAmbientInformationQuality(entry.text),
    }))
    const duplicateIndexes = findConsecutiveShortDuplicateIndexes(candidates)
    const selectedIndexes = new Set<number>()
    const adjacencyIndexes = new Set<number>()
    let chars = 0

    const trySelect = (index: number, adjacency = false): boolean => {
      if (selectedIndexes.has(index) || duplicateIndexes.has(index) || selectedIndexes.size >= limit) return false
      const candidate = candidates[index]
      if (!candidate) return false
      const renderedLabel = this.renderLabel(groupKey, candidate.entry, request.currentRequesterId)
      const lineChars = (candidate.entry.publicDisplayName ?? renderedLabel).length + candidate.entry.text.length + 2
      // The budget always keeps the most recent selected line, even when that
      // single line is longer than the whole budget: an empty section is worse.
      if (selectedIndexes.size > 0 && chars + lineChars > maxChars) return false
      selectedIndexes.add(index)
      if (adjacency) adjacencyIndexes.add(index)
      chars += lineChars
      return true
    }

    // Recent informative events are the primary ambient evidence. LOW events
    // are considered only after that evidence and its neighborhood.
    for (let index = candidates.length - 1; index >= 0; index -= 1) {
      const candidate = candidates[index]
      if (candidate !== undefined && candidate.quality !== 'LOW') trySelect(index)
    }

    // Preserve a small selection neighborhood for already selected evidence.
    const primaryIndexes = [...selectedIndexes]
    for (const selectedIndex of primaryIndexes) {
      for (let offset = 1; offset <= DEFAULT_AMBIENT_ADJACENCY_LOOKBACK; offset += 1) {
        const supportIndex = selectedIndex - offset
        if (supportIndex < 0) break
        trySelect(supportIndex, true)
      }
    }

    // LOW is de-prioritized, not deleted. It can fill remaining entry/character
    // budget after informative events and adjacency support.
    for (let index = candidates.length - 1; index >= 0; index -= 1) {
      const candidate = candidates[index]
      if (candidate !== undefined && candidate.quality === 'LOW') trySelect(index)
    }

    const lines = [...selectedIndexes].sort((left, right) => left - right).map((index) => {
      const entry = candidates[index]?.entry
      if (!entry) throw new Error('ambient selection index out of range')
      const label = this.renderLabel(groupKey, entry, request.currentRequesterId)
      return {
        label,
        publicDisplayName: entry.publicDisplayName,
        text: entry.text,
        messageId: entry.messageId,
        ...(entry.speakerType === 'ASSISTANT'
          ? {
              ...(entry.assistantOrigin === undefined ? {} : { assistantOrigin: entry.assistantOrigin }),
              replyTarget: resolveReplyTarget(entry.replyToSpeakerId, request.currentRequesterId, entry.assistantOrigin),
            }
          : {}),
      }
    })
    const selectedCandidates = [...selectedIndexes].map((index) => candidates[index]).filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== undefined)
    const highSelected = selectedCandidates.filter((candidate) => candidate.quality === 'HIGH').length
    const normalSelected = selectedCandidates.filter((candidate) => candidate.quality === 'NORMAL').length
    const lowSelected = selectedCandidates.filter((candidate) => candidate.quality === 'LOW').length

    const selection: AmbientSelection = {
      lines,
      availableCount: eligible.length,
      selectedCount: selectedIndexes.size,
      expiredDropped,
      crossContextDropped,
      currentEventDropped,
      compactedDropped,
      highSelected,
      normalSelected,
      lowSelected,
      adjacencyAdded: adjacencyIndexes.size,
      duplicateDropped: duplicateIndexes.size,
    }
    this.diagnoseRead(selection)
    return selection
  }

  /** Entries currently held for one group, after a TTL prune. */
  public count(groupKey: string): number {
    this.prune(groupKey, this.clock())
    return this.entriesByGroup.get(groupKey)?.length ?? 0
  }

  /** Stored transcript for one group, oldest first. Test and diagnostic surface. */
  public entries(groupKey: string): readonly AmbientEntryInput[] {
    this.prune(groupKey, this.clock())
    return (this.entriesByGroup.get(groupKey) ?? []).map(({ storedAt: _storedAt, ...entry }) => ({ ...entry }))
  }

  /** Raw, bounded recent text for deterministic consumers such as stale checks. */
  public recentEvents(groupKey: string): readonly AmbientRecentEvent[] {
    this.prune(groupKey, this.clock())
    return (this.entriesByGroup.get(groupKey) ?? []).map((entry) => ({
      text: entry.text,
      timestamp: entry.timestamp,
    }))
  }

  /**
   * Returns old, not-yet-covered public ambient events for one compaction batch.
   * The returned shape has stable aliases and hashed source ids only.
   */
  public selectForCompaction(
    groupKey: string,
    request: {
      coveredSourceEventIds?: readonly string[]
      recentRawEntries: number
      recentRawMaxChars: number
      now?: number
    },
  ): AmbientCompactionSelection {
    const expiredDropped = this.prune(groupKey, request.now ?? this.clock())
    const entries = this.entriesByGroup.get(groupKey) ?? []
    const covered = new Set(request.coveredSourceEventIds ?? [])
    const recent = new Set<string>()
    let recentChars = 0
    for (let index = entries.length - 1; index >= 0 && recent.size < request.recentRawEntries; index -= 1) {
      const entry = entries[index] as AmbientStoredEntry
      const lineChars = entry.text.length + 3
      if (recent.size > 0 && recentChars + lineChars > request.recentRawMaxChars) break
      recent.add(entry.messageId)
      recentChars += lineChars
    }

    let coveredDropped = 0
    const events: GroupTopicCompactionEvent[] = []
    for (const entry of entries) {
      if (recent.has(entry.messageId)) continue
      const sourceEventId = topicSourceEventId(groupKey, entry.messageId)
      if (covered.has(sourceEventId)) {
        coveredDropped += 1
        continue
      }
      events.push({
        sourceEventId,
        speakerLabel: entry.speakerType === 'ASSISTANT' ? ASSISTANT_LABEL : this.labelFor(groupKey, entry.speakerId),
        speakerType: entry.speakerType,
        text: redactCompactionText(entry.text, [groupKey, entry.speakerId, entry.replyToSpeakerId]),
        timestamp: entry.timestamp,
      })
    }
    return {
      events,
      availableCount: events.length,
      eligibleChars: events.reduce((total, event) => total + event.text.length, 0),
      coveredDropped,
      recentRawCount: recent.size,
      expiredDropped,
    }
  }

  private renderLabel(groupKey: string, entry: AmbientEntryInput, currentRequesterId?: string): string {
    if (entry.speakerType === 'ASSISTANT') {
      return ASSISTANT_LABEL
    }
    if (currentRequesterId !== undefined && currentRequesterId === entry.speakerId) {
      return CURRENT_REQUESTER_LABEL
    }
    return this.labelFor(groupKey, entry.speakerId)
  }

  private labelFor(groupKey: string, speakerId: string): string {
    let labels = this.labelsByGroup.get(groupKey)
    if (!labels) {
      labels = new Map<string, string>()
      this.labelsByGroup.set(groupKey, labels)
    }

    const existing = labels.get(speakerId)
    if (existing !== undefined) {
      return existing
    }

    const label = `${AMBIENT_SPEAKER_PREFIX}${labels.size + 1}`
    labels.set(speakerId, label)
    return label
  }

  /** Drops entries that outlived the TTL and reports how many were removed. */
  private prune(groupKey: string, now: number): number {
    const entries = this.entriesByGroup.get(groupKey)
    if (!entries || entries.length === 0) {
      return 0
    }

    const kept = entries.filter((entry) => now - entry.storedAt <= this.ttlMs)
    const dropped = entries.length - kept.length
    if (dropped > 0) {
      this.entriesByGroup.set(groupKey, kept)
    }
    return dropped
  }

  private diagnose(event: string, speakerType: AmbientSpeakerType, outcome: AmbientAppendOutcome): void {
    emitAmbientDiagnostic(this.sink, event, {
      scope: AMBIENT_SCOPE,
      speakerType,
      messageCount: outcome.messageCount,
      expiredDropped: outcome.expiredDropped,
      result: outcome.result,
    })
  }

  private diagnoseRead(selection: AmbientSelection): void {
    emitAmbientDiagnostic(this.sink, 'CONTEXT_READ', {
      scope: AMBIENT_SCOPE,
      availableCount: selection.availableCount,
      selectedCount: selection.selectedCount,
      expiredDropped: selection.expiredDropped,
      crossContextDropped: selection.crossContextDropped,
      compactedDropped: selection.compactedDropped,
      result: 'PASS',
    })
  }
}

/**
 * One diagnostic renderer for both channels: the same fields reach stdout and the
 * durable log, and both carry enums and counts only.
 */
function emitAmbientDiagnostic(
  sink: PersistentRuntimeLogSink | undefined,
  event: string,
  fields: Record<string, string | number>,
): void {
  console.log(formatDiagnosticLine(event, fields))
  try {
    sink?.writeStructured(event, fields)
  } catch {
    /* fail-open: a broken sink must never break chat, memory or the policy path */
  }
}

function isUsableGroup(groupKey: string): boolean {
  return typeof groupKey === 'string' && groupKey.trim().length > 0
}

function isUsableEntry(entry: AmbientEntryInput): boolean {
  return (
    typeof entry.messageId === 'string' &&
    entry.messageId.trim().length > 0 &&
    typeof entry.speakerId === 'string' &&
    entry.speakerId.trim().length > 0 &&
    typeof entry.text === 'string' &&
    entry.text.trim().length > 0 &&
    Number.isFinite(entry.timestamp) &&
    entry.timestamp > 0 &&
    (entry.replyToSpeakerId === undefined || (
      typeof entry.replyToSpeakerId === 'string' && entry.replyToSpeakerId.trim().length > 0
    )) &&
    (entry.assistantOrigin === undefined || isAssistantMessageOrigin(entry.assistantOrigin)) &&
    !(entry.speakerType === 'MEMBER' && entry.assistantOrigin !== undefined)
  )
}

function resolveReplyTarget(
  replyToSpeakerId: string | undefined,
  currentRequesterId: string | undefined,
  assistantOrigin?: AssistantMessageOrigin,
): AmbientReplyTarget {
  if (assistantOrigin !== undefined && assistantOrigin !== 'GROUP_REPLY') return 'NONE'
  if (replyToSpeakerId === undefined || replyToSpeakerId.trim().length === 0) {
    return 'UNKNOWN'
  }
  if (currentRequesterId === undefined || currentRequesterId.trim().length === 0) {
    return 'UNKNOWN'
  }
  if (replyToSpeakerId === currentRequesterId) {
    return 'CURRENT_REQUESTER'
  }
  return 'OTHER_MEMBER'
}

/**
 * Conservative classifier: short does not imply LOW. The explicit allow-list
 * and structural checks intentionally leave ordinary short statements alone.
 */
export function classifyAmbientInformationQuality(text: string): AmbientInformationQuality {
  const normalized = normalizeAmbientText(text)
  if (normalized.length === 0) return 'LOW'
  if (/^[\p{P}\p{S}]+$/u.test(normalized) || /^(?:\p{Extended_Pictographic})+$/u.test(normalized)) return 'LOW'
  if (/^(?:好|行|嗯|ok|1|\+1|确实|牛|[?？])$/iu.test(normalized)) return 'LOW'
  const characters = [...normalized]
  if (characters.length >= 2 && characters.every((character) => character === characters[0])) return 'LOW'
  if (/^(?:哈{2,}|呵{2,}|嘿{2,}|(?:ha){2,}|lol+)$/iu.test(normalized)) return 'LOW'
  if (characters.length >= 24) return 'HIGH'
  return 'NORMAL'
}

function normalizeAmbientText(text: string): string {
  return text.replace(/\s+/gu, '').trim().toLocaleLowerCase()
}

function findConsecutiveShortDuplicateIndexes(
  candidates: readonly { entry: AmbientStoredEntry; index: number; sourceIndex: number; quality: AmbientInformationQuality }[],
): Set<number> {
  const duplicateIndexes = new Set<number>()
  for (let index = candidates.length - 1; index > 0; index -= 1) {
    const current = candidates[index]
    const previous = candidates[index - 1]
    if (!current || !previous) continue
    const currentText = normalizeAmbientText(current.entry.text)
    const previousText = normalizeAmbientText(previous.entry.text)
    if (current.sourceIndex !== previous.sourceIndex + 1 || current.quality !== 'LOW' || previous.quality !== 'LOW' || currentText.length > 32 || previousText.length > 32 || currentText.length === 0 || currentText !== previousText) continue
    // Walk backward through a run while retaining only its newest occurrence.
    duplicateIndexes.add(previous.index)
  }
  return duplicateIndexes
}


function redactCompactionText(text: string, rawValues: readonly (string | undefined)[]): string {
  let safe = text
  for (const rawValue of rawValues) {
    const value = rawValue?.trim() ?? ''
    if (value.length === 0) continue
    safe = safe.replace(new RegExp(escapeRegExp(value), 'gu'), '群成员')
  }
  return safe
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/** True when a rendered label is an ambient-transcript pseudonym. */
export function isAmbientSpeakerLabel(label: string): boolean {
  return new RegExp(`^${AMBIENT_SPEAKER_PREFIX}\\d+$`, 'u').test(label)
}
