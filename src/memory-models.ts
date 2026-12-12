/**
 * Memory domain model.
 *
 * Migrated from the historical v02 implementation
 * (`WeixinHookCs-v02/WeixinHookCs/src/WeixinHook.UI/MemoryModels.cs`), which is
 * the only accepted semantic source for this round. The shapes below keep the
 * historical fields; the identity fields are re-typed to the current trusted
 * contract (`requesterId` / `conversationId`), never to wxid or a re-derived
 * signature.
 *
 * HISTORICAL_SEMANTIC (v02):
 *  - ScopeType: Owner | Member | Group.
 *  - Visibility: Private | Shared.
 *  - Origin: Automatic | ExplicitOwner | ExplicitSelfAddress.
 *  - WriteStatus: Written | Skipped | Failed | Disabled | Invalid.
 *  - MemoryRecord carries scope + scope id + content + visibility + origin +
 *    source conversation/sender + created/updated timestamps + soft delete.
 *  - MemoryText.Normalize collapses whitespace; Hash is SHA-256 hex over the
 *    normalized content; ForModel masks raw identity markers for the model.
 */
import { createHash } from 'node:crypto'
import type { ConversationType } from './message-contract.js'
import type { MemoryKind, MemorySubject } from './assistant-identity.js'
import type { MemoryEvidenceType } from './memory-evidence.js'

/** Personal scope of the owner requester. */
export const MEMORY_SCOPE_OWNER = 'OWNER'
/** Personal scope of a non-owner requester. */
export const MEMORY_SCOPE_MEMBER = 'MEMBER'
/** Shared scope of one conversation. */
export const MEMORY_SCOPE_GROUP = 'GROUP'

export type MemoryScopeType =
  | typeof MEMORY_SCOPE_OWNER
  | typeof MEMORY_SCOPE_MEMBER
  | typeof MEMORY_SCOPE_GROUP

export type MemoryVisibility = 'PRIVATE' | 'SHARED'

export type MemoryOrigin = 'AUTOMATIC' | 'EXPLICIT_OWNER' | 'EXPLICIT_SELF_ADDRESS' | 'EXPLICIT_SELF_PREFERENCE'

export type MemoryWriteStatus = 'WRITTEN' | 'SKIPPED' | 'FAILED' | 'DISABLED' | 'INVALID'

/** Runtime-owned closed set of mutable current-value memory slots. */
export const MEMORY_SLOTS = [
  'CURRENT_PRIMARY_RESIDENCE',
  'DEFAULT_RESPONSE_DETAIL',
  'DEFAULT_RESPONSE_TONE',
  'DEFAULT_EMOJI_USAGE',
] as const

export type MemorySlot = typeof MEMORY_SLOTS[number]

export function isMemorySlot(value: unknown): value is MemorySlot {
  return typeof value === 'string' && MEMORY_SLOTS.includes(value as MemorySlot)
}

export const MEMORY_PROVENANCE_VERSION = 1 as const
/** Bounded by the existing pending-buffer cap so provenance stays compact. */
export const MEMORY_PROVENANCE_MAX_REFS = 32
export const MEMORY_PROVENANCE_REF_PATTERN = /^[A-F0-9]{16,64}$/u

export type MemoryProvenanceStatus = 'VERIFIED' | 'PARTIAL' | 'UNKNOWN'

export interface MemoryProvenanceSourceRef {
  /** Stable domain-separated HMAC reference (>= 16 uppercase hex chars). Never a raw messageId. */
  ref: string
  /** ISO-8601 UTC timestamp of the supporting source message. */
  occurredAt: string
}

export interface MemoryRecordProvenance {
  version: typeof MEMORY_PROVENANCE_VERSION
  status: MemoryProvenanceStatus
  sourceMessageRefs: MemoryProvenanceSourceRef[]
  sourceMessageCount: number
  truncated: boolean
}

export interface MemoryProvenanceInputEntry {
  ref: string | null | undefined
  occurredAt?: number | string | null
}

/**
 * Legacy records without provenance report UNKNOWN; never guesses provenance
 * from timestamps or content similarity.
 */
export function provenanceStatusOf(record: Pick<MemoryRecord, 'provenance'>): MemoryProvenanceStatus {
  return record.provenance?.status ?? 'UNKNOWN'
}

function normalizeProvenanceIso(value: number | string | null | undefined): string | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? new Date(value).toISOString() : null
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null
  }
  return null
}

/**
 * Builds bounded, deduplicated, privacy-safe provenance metadata from
 * server-validated supporting source message entries.
 */
export function buildMemoryProvenance(
  entries: readonly MemoryProvenanceInputEntry[],
  maxRefs: number = MEMORY_PROVENANCE_MAX_REFS,
): MemoryRecordProvenance {
  const safeMax = Number.isSafeInteger(maxRefs) && maxRefs > 0 ? maxRefs : MEMORY_PROVENANCE_MAX_REFS
  const byRef = new Map<string, string>()
  let missingCount = 0

  for (const entry of entries) {
    const ref = typeof entry.ref === 'string' ? entry.ref.trim().toUpperCase() : ''
    const occurredAt = normalizeProvenanceIso(entry.occurredAt)
    if (!MEMORY_PROVENANCE_REF_PATTERN.test(ref) || occurredAt === null) {
      missingCount += 1
      continue
    }
    const existing = byRef.get(ref)
    if (existing === undefined || occurredAt < existing) {
      byRef.set(ref, occurredAt)
    }
  }

  const deduped: MemoryProvenanceSourceRef[] = [...byRef.entries()]
    .map(([ref, occurredAt]) => ({ ref, occurredAt }))
    .sort((left, right) =>
      (left.occurredAt < right.occurredAt ? -1 : left.occurredAt > right.occurredAt ? 1 : 0) ||
      (left.ref < right.ref ? -1 : left.ref > right.ref ? 1 : 0),
    )

  const sourceMessageCount = deduped.length + missingCount
  const truncated = deduped.length > safeMax
  const sourceMessageRefs = truncated ? deduped.slice(0, safeMax) : deduped
  const status: MemoryProvenanceStatus =
    sourceMessageRefs.length === 0
      ? 'UNKNOWN'
      : missingCount > 0
        ? 'PARTIAL'
        : 'VERIFIED'

  return {
    version: MEMORY_PROVENANCE_VERSION,
    status,
    sourceMessageRefs,
    sourceMessageCount,
    truncated,
  }
}

export interface MemoryRecord {
  memoryId: string
  scopeType: MemoryScopeType
  /** Semantic subject/kind for the memory policy; absent only on legacy records. */
  kind?: MemoryKind
  /** Semantic subject for the memory policy; absent only on legacy records. */
  subject?: MemorySubject
  /** Optional runtime-closed current-value key; absent on legacy records. */
  memorySlot?: MemorySlot
  /** OWNER/MEMBER: canonical requester id. GROUP: conversation id. */
  scopeId: string
  content: string
  contentHash: string
  visibility: MemoryVisibility
  origin: MemoryOrigin
  sourceConversationType: ConversationType | null
  sourceConversationId: string | null
  /** Local storage index only. Never logged and never sent to a provider. */
  sourceSenderId: string | null
  createdAt: number
  updatedAt: number
  /**
   * Optional trusted source-message timestamp (epoch ms) of the supporting
   * runtime evidence for this fact, separate from extraction/persistence times.
   * Never derived from LLM-generated time text; absent on legacy records.
   */
  factOccurredAt?: number
  isDeleted: boolean
  /**
   * EVIDENCE / CONFIDENCE FOUNDATION (optional backward-compatible extension,
   * file schema stays version 1). Absent on legacy records, which read as
   * LEGACY_UNKNOWN; the fields are audit/write metadata only and never affect
   * retrieval semantics. `confidence` is always runtime-derived (see
   * `memory-evidence.ts`), never provider-supplied.
   */
  evidenceType?: MemoryEvidenceType
  confidence?: number
  evidenceCount?: number
  firstEvidenceAt?: number
  lastEvidenceAt?: number
  /**
   * Optional backward-compatible source provenance (file schema stays version 1).
   * Absent on legacy records, which read as `UNKNOWN` via `provenanceStatusOf`.
   * Holds only anonymous HMAC source message refs and timestamps — never raw
   * message IDs, request IDs, or requester identities.
   */
  provenance?: MemoryRecordProvenance
}

export interface MemoryAccessRule {
  scopeType: MemoryScopeType
  scopeId: string
  visibility: MemoryVisibility
}

/**
 * Provider-safe memory item. The historical model carried a display name and a
 * role; both are dropped here because the provider may only receive the content
 * and a safe scope class (see §8 of the migration contract).
 */
export interface MemoryContextItem {
  scope: 'PERSONAL' | 'GROUP'
  content: string
  kind?: MemoryKind
  /** True only for trusted structured `EXPLICIT_SELF_ADDRESS` records; never rendered to providers. */
  structuredAddress?: boolean
}

/** One buffered message feeding the automatic extractor. */
export interface MemoryInputMessage {
  /** Privacy-safe pseudonymous speaker label, never a raw identity. */
  speakerLabel: string
  role: 'OWNER' | 'MEMBER'
  content: string
}

/** Extractor output candidate, before scope/identity validation. */
export interface MemoryCandidate {
  scopeType: MemoryScopeType
  subject: MemorySubject
  kind: MemoryKind
  content: string
  /** Optional runtime-closed current-value key from the automatic extractor. */
  memorySlot?: MemorySlot
  /**
   * The extractor's declared evidence class (automatic subset only). The
   * runtime validates it against the closed set — a provider declaring a
   * runtime-owned class is rejected, never trusted.
   */
  evidenceType?: MemoryEvidenceType
  /**
   * The extractor's declared batch references, exactly as parsed (raw values).
   * Batch-local transport only: never persisted, never rendered — the runtime
   * converts them to an evidence count or rejects the candidate.
   */
  evidenceRefs?: readonly unknown[]
}

/** Rejected candidate reason, used for `[MEMORY_WRITE]` diagnostics. */
export type MemoryCandidateRejection =
  | 'EMPTY_FACT'
  | 'CONTENT_TOO_LONG'
  | 'RAW_IDENTITY_IN_CONTENT'
  | 'SCOPE_NOT_ALLOWED_FOR_ROLE'
  | 'SCOPE_IDENTITY_MISSING'
  | 'AUTOMATIC_GROUP_SCOPE_NOT_WRITABLE'
  | 'ASSISTANT_IDENTITY_NOT_WRITABLE'
  | 'ASSISTANT_RELATIONSHIP_NOT_WRITABLE'
  | 'ASSISTANT_RULE_NOT_WRITABLE'
  | 'THIRD_PARTY_ASSERTION_NOT_WRITABLE'
  | 'EPHEMERAL_CONVENTION_NOT_WRITABLE'
  | 'ADDRESS_PREFERENCE_NOT_SELF_DECLARED'
  | 'EVIDENCE_TYPE_NOT_ALLOWED'
  | 'EVIDENCE_MISSING'
  | 'EVIDENCE_INVALID'
  | 'INSUFFICIENT_EVIDENCE'
  | 'INFERRED_PATTERN_NOT_DURABLE'

export const MEMORY_TEXT_MARKER = 'wxid_'
export const MEMORY_MAX_CONTENT_CHARS = 500
export const MEMORY_NORMALIZE_MAX_CHARS = 512
const RAW_IDENTITY_MARKERS = [
  MEMORY_TEXT_MARKER,
  'wxid=',
  'Wxid=',
  'Signature=',
  'signature=',
  'senderId=',
  'SenderId=',
  'sourceSenderId=',
  'requesterId=',
  'RequesterId=',
  'conversationId=',
  'ConversationId=',
] as const

export const MemoryText = {
  /** Historical `MemoryText.Normalize`: trim + collapse whitespace. */
  normalize(content: string): string {
    return content.split(/\s+/u).filter((part) => part.length > 0).join(' ')
  },

  /** Historical content hash: SHA-256 hex of the normalized content. */
  hash(normalizedContent: string): string {
    return createHash('sha256').update(normalizedContent, 'utf8').digest('hex').toUpperCase()
  },

  /**
   * Historical `MemoryText.ForModel`: strips identity markers that must never
   * be shown to a provider. Kept as the single renderer for memory content.
   */
  forModel(content: string): string {
    let text = content
      .replaceAll('@chatroom', '群聊')
      .replaceAll('Signature=', '')
      .replaceAll('senderId=', '')

    let result = ''
    let start = 0
    for (;;) {
      const index = text.indexOf(MEMORY_TEXT_MARKER, start)
      if (index < 0) {
        result += text.slice(start)
        break
      }

      result += text.slice(start, index)
      let end = index + MEMORY_TEXT_MARKER.length
      while (end < text.length && /[A-Za-z0-9_-]/u.test(text[end] as string)) {
        end += 1
      }
      result += '群成员'
      start = end
    }

    return result
  },
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^\${}()|[\]\\]/gu, '\\$&')
}

/**
 * Converts only a current requester's exact identity-led self fact into a
 * provider/storage-safe first-person form. Other text is returned unchanged so
 * the write guard can reject it instead of guessing what it means.
 */
export function normalizeCurrentRequesterSelfReference(content: string, requesterId: string): string {
  const normalized = MemoryText.normalize(content)
  const identity = requesterId.trim()
  if (normalized.length === 0 || identity.length === 0) {
    return normalized
  }

  const identityPrefix = '(?:(?:wxid|Signature|senderId|requesterId|conversationId|ConversationId)=)?'
  const pattern = new RegExp(
    '^' + identityPrefix + escapeRegExp(identity) +
      '(?:\\s*的)?(?:代号|名字|姓名|昵称|称呼)?\\s*(?:是|叫|为)\\s*(.+)$',
    'u',
  )
  const match = pattern.exec(normalized)
  if (!match) {
    return normalized
  }

  const fact = MemoryText.normalize(match[1] ?? '')
  return fact.length > 0 ? '我叫' + fact : normalized
}

/** True when the text carries a raw identity marker that must not be persisted. */
export function containsRawIdentityMarker(content: string): boolean {
  return RAW_IDENTITY_MARKERS.some((marker) => content.includes(marker))
}
