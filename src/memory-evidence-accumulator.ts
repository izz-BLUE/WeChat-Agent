/**
 * MEMORY EVIDENCE FOUNDATION P1 — cross-batch evidence accumulator.
 *
 * Phase 1 could only count REPEATED_BEHAVIOR evidence inside one extractor
 * batch, so a preference a user restates across separate requests never reached
 * the two-item threshold and was lost with every flush. This module is the
 * short-term evidence pool between the extractor and the admission gate:
 *
 *   MemoryCandidate → EvidenceAccumulator (this file, in memory only)
 *                   → Evidence Admission Gate → MemoryRecord
 *
 * Hard contracts:
 *  - NEVER persisted. The pool lives in a Map inside the running process, has
 *    no save/load path, and disappears on restart. Losing unadmitted evidence
 *    across a restart is accepted design. memory.json and MemoryRecord stay
 *    untouched.
 *  - NO raw message IDs. Entries hold a deterministic candidate key, source
 *    message digests and timestamps; only counts and times reach durable memory.
 *  - REPEATED_BEHAVIOR only. Any other evidence class is rejected; inference
 *    stays non-durable (phase-1 rule).
 *  - Runtime-owned counts. Each source message contributes at most once to
 *    a candidate within its lifetime in the pool.
 *  - Sliding TTL with an opportunistic sweep. New evidence refreshes
 *    `lastSeenAt`; replays do not. Expiry discards the source digests.
 */
import { MemoryText } from './memory-models.js'
import type { MemoryEvidenceType } from './memory-evidence.js'

/** Entries idle longer than this are purged (sliding TTL, refreshed per contribution). */
export const REPEATED_EVIDENCE_TTL_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Deterministic candidate-key normalization for phase 1: whitespace collapse,
 * lowercase, punctuation strip, then a CLOSED set of pronoun/degree/particle
 * fillers (longest first) so "我喜欢猫" and "我挺喜欢猫的" share one key.
 * Negations (不/没/别) are fillers-never and stay, so "我不喜欢猫" never
 * merges with "我喜欢猫". If the filler pass strips everything, the
 * punctuation-stripped form is kept so a key component can never be empty.
 * This is deliberately lexical, not semantic — a paraphrase outside the closed
 * filler set simply counts as separate evidence.
 */
const KEY_FILLER_TOKENS: readonly string[] = [
  '我们', '咱们', '你们', '他们', '她们', '它们',
  '非常', '特别', '比较', '相当', '真的', '确实', '好像', '似乎', '感觉', '觉得', '平时', '一直', '一般',
  '我', '你', '他', '她', '它', '挺', '很', '蛮', '超', '太',
  '的', '了', '呢', '吧', '啊', '呀', '哦', '嘛', '啦', '哟',
]

export function normalizeEvidenceKeyContent(content: string): string {
  const stripped = MemoryText.normalize(content).toLowerCase().replace(/[\p{P}\p{S}\p{C}]/gu, '')
  let normalized = stripped
  for (const token of KEY_FILLER_TOKENS) {
    normalized = normalized.replaceAll(token, '')
  }
  return normalized.length === 0 ? stripped : normalized
}

export interface EvidenceSourceReference {
  /** Anonymous stable HMAC ref (or null when unavailable). Never a raw messageId. */
  ref: string | null
  /** ISO-8601 UTC timestamp of the supporting message (or null when unavailable). */
  occurredAt: string | null
}

export interface EvidenceAccumulatorEntry {
  candidateKey: string
  evidenceType: MemoryEvidenceType
  evidenceCount: number
  sourceMessageKeys: ReadonlySet<string>
  /** Runtime-maintained map from sourceMessageKey to anonymous provenance ref + timestamp. */
  sourceProvenanceEntries: ReadonlyMap<string, EvidenceSourceReference>
  firstSeenAt: number
  lastSeenAt: number
  scopeId: string
}

export interface EvidenceAccumulatorContribution {
  candidateKey: string
  evidenceType: MemoryEvidenceType
  sourceMessageKeys: readonly string[]
  /** Optional parallel array matching `sourceMessageKeys` for cross-batch provenance carry-over. */
  sourceReferences?: readonly EvidenceSourceReference[]
  scopeId: string
}

export type AddEvidenceResult =
  | { outcome: 'ACCEPTED'; expiredPrior: boolean; newMessageCount: number; entry: EvidenceAccumulatorEntry }
  | { outcome: 'REJECTED'; reason: 'EVIDENCE_TYPE_NOT_ALLOWED' | 'EVIDENCE_REFS_INVALID' }

const SOURCE_MESSAGE_KEY_PATTERN = /^[A-F0-9]{64}$/u

export interface MemoryEvidenceAccumulatorOptions {
  now?: () => number
  ttlMs?: number
}

export class MemoryEvidenceAccumulator {
  private readonly entries = new Map<string, EvidenceAccumulatorEntry>()
  private readonly now: () => number
  private readonly ttlMs: number

  public constructor(options: MemoryEvidenceAccumulatorOptions = {}) {
    this.now = options.now ?? (() => Date.now())
    this.ttlMs = options.ttlMs ?? REPEATED_EVIDENCE_TTL_MS
    if (!Number.isFinite(this.ttlMs) || this.ttlMs <= 0) {
      throw new Error('Evidence accumulator TTL must be a positive number')
    }
  }

  public get size(): number {
    return this.entries.size
  }

  /**
   * Adds runtime-resolved source identities to the candidate's evidence pool.
   * The admission gate validates provider reference labels before resolution.
   */
  public addEvidence(contribution: EvidenceAccumulatorContribution): AddEvidenceResult {
    if (contribution.evidenceType !== 'REPEATED_BEHAVIOR') {
      return { outcome: 'REJECTED', reason: 'EVIDENCE_TYPE_NOT_ALLOWED' }
    }
    const keys = contribution.sourceMessageKeys
    if (keys.length === 0 || keys.some((key) => !SOURCE_MESSAGE_KEY_PATTERN.test(key))) {
      return { outcome: 'REJECTED', reason: 'EVIDENCE_REFS_INVALID' }
    }

    const now = this.now()
    const prior = this.entries.get(contribution.candidateKey)
    const expiredPrior = prior !== undefined && now - prior.lastSeenAt > this.ttlMs
    // Opportunistic sweep keeps the pool bounded. The current key's staleness
    // was decided above, so an expired prior still reports EXPIRED even though
    // this sweep removes it.
    for (const [key, entry] of this.entries) {
      if (now - entry.lastSeenAt > this.ttlMs) {
        this.entries.delete(key)
      }
    }
    const previous = expiredPrior ? undefined : prior
    const sourceMessageKeys = new Set(previous?.sourceMessageKeys)
    const sourceProvenanceEntries = new Map<string, EvidenceSourceReference>(previous?.sourceProvenanceEntries)
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index]!
      sourceMessageKeys.add(key)
      const incoming = contribution.sourceReferences?.[index]
      const existing = sourceProvenanceEntries.get(key)
      if (existing === undefined) {
        sourceProvenanceEntries.set(key, incoming ?? { ref: null, occurredAt: null })
      } else if (existing.ref === null && incoming && incoming.ref !== null) {
        sourceProvenanceEntries.set(key, incoming)
      }
    }
    const newMessageCount = sourceMessageKeys.size - (previous?.evidenceCount ?? 0)
    if (previous && newMessageCount === 0) {
      return { outcome: 'ACCEPTED', expiredPrior, newMessageCount, entry: previous }
    }
    const entry: EvidenceAccumulatorEntry = {
      candidateKey: contribution.candidateKey,
      evidenceType: 'REPEATED_BEHAVIOR',
      evidenceCount: sourceMessageKeys.size,
      sourceMessageKeys,
      sourceProvenanceEntries,
      firstSeenAt: previous?.firstSeenAt ?? now,
      lastSeenAt: now,
      scopeId: contribution.scopeId,
    }
    this.entries.set(contribution.candidateKey, entry)
    return { outcome: 'ACCEPTED', expiredPrior, newMessageCount, entry }
  }

  /** Read-only view of one candidate's accumulated entry (undefined when absent). */
  public getAccumulatedEvidence(
    candidate: Pick<EvidenceAccumulatorContribution, 'candidateKey'>,
  ): EvidenceAccumulatorEntry | undefined {
    return this.entries.get(candidate.candidateKey)
  }

  /** Purges every entry idle beyond the TTL; returns the number purged. */
  public clearExpired(): number {
    const now = this.now()
    let purged = 0
    for (const [key, entry] of this.entries) {
      if (now - entry.lastSeenAt > this.ttlMs) {
        this.entries.delete(key)
        purged += 1
      }
    }
    return purged
  }

  /** Drops the whole pool (in-memory only — there is nothing to persist). */
  public reset(): void {
    this.entries.clear()
  }
}
