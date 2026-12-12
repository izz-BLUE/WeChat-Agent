/**
 * Persistent memory store.
 *
 * HISTORICAL_SEMANTIC (v02 `MemoryStore.cs`): one table `memories` keyed by
 * `(scope_type, scope_id, content_hash)` with a partial unique index over
 * non-deleted rows, soft delete, `ORDER BY updated_at DESC`, a single write
 * gate, and an explicit init failure mode (`IsEnabled=false`) so a broken store
 * degrades instead of breaking chat.
 *
 * CURRENT_MIGRATION_DECISION: the storage medium is a single JSON document with
 * atomic temp-file + rename replacement instead of SQLite. Rationale:
 *  - no new dependency and no native module, so the Agent candidate stays pure
 *    JS (the historical C# used Microsoft.Data.Sqlite; the TS runtime has none),
 *  - Node's builtin `node:sqlite` is still an experimental API surface,
 *  - every historical semantic above (unique key, soft delete, updated_at
 *    ordering, write gate, explicit failure) is preserved one-to-one, so a later
 *    swap to SQLite is a storage change behind this same interface.
 *
 * The store never treats corruption as "normal": an unreadable or malformed file
 * disables the store, is reported as `result=FAIL`, and is left untouched on
 * disk so the data can be inspected instead of silently overwritten.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  emitDiagnostic,
  type DiagnosticFields,
  type PersistentRuntimeLogSink,
} from './persistent-runtime-log.js'
import {
  MEMORY_KINDS,
  MEMORY_SUBJECTS,
  type MemoryKind,
  type MemorySubject,
} from './assistant-identity.js'
import {
  isMemorySlot,
  MEMORY_PROVENANCE_REF_PATTERN,
  MEMORY_PROVENANCE_VERSION,
  MemoryText,
  type MemoryAccessRule,
  type MemoryProvenanceSourceRef,
  type MemoryProvenanceStatus,
  type MemoryRecord,
  type MemoryRecordProvenance,
  type MemoryScopeType,
  type MemorySlot,
  type MemoryVisibility,
  type MemoryWriteStatus,
} from './memory-models.js'
import { isMemoryEvidenceType, type MemoryEvidenceMetadata } from './memory-evidence.js'
import { PRESENTATION_STYLE_SLOTS, type PresentationPreference } from './requester-preference-management.js'

export const MEMORY_STORE_SCHEMA_VERSION = 1

interface MemoryStoreDocument {
  version: number
  records: MemoryRecord[]
}

export interface MemoryStoreOptions {
  /** Explicit runtime data file. Release artifact roots are rejected. */
  filePath: string
  log?: (message: string) => void
  /**
   * Durable sink for the same `MEMORY_STORE` diagnostics. When present every
   * line is also written to the persistent runtime log, so a store decision
   * survives the process; when absent the store stays stdout-only.
   */
  sink?: PersistentRuntimeLogSink
  /** Diagnostics only: where the path came from. */
  pathSource?: string
}

export interface MemoryStoreSaveContext {
  requestId?: string
  batchId?: string
  candidateId?: string
  memoryId?: string
  mutationOperation?: 'ADD' | 'UPDATE' | 'SUPERSEDE' | 'DELETE' | 'UPSERT_ADDRESS' | 'RETIRE_PREFERENCE'
}

export type MemoryStoreSaveResult = 'PASS' | 'FAIL' | 'NOT_ATTEMPTED'

export interface MemoryStoreWriteResult {
  status: MemoryWriteStatus
  operation: 'ADD' | 'UPDATE' | 'SUPERSEDE' | 'DELETE' | 'SKIP'
  memoryId?: string
  matchedMemoryId?: string
  supersededMemoryIds?: readonly string[]
  saveResult: MemoryStoreSaveResult
  failureCategory?: string
}

export interface CurrentSlotWriteResult {
  status: MemoryWriteStatus
  /** The operation attempted, including a failed persistence attempt. */
  action: 'INSERT' | 'SUPERSEDE' | 'SKIP'
  /** Number of old live records retired by a successful write. */
  replacedCount: number
}

/**
 * READ PATH V2 — retrieval projection with the bound made explicit.
 *
 * `records` is exactly what `retrieve` returns. The three counts exist so a
 * caller can distinguish "the store had nothing" from "the store had more than
 * `maxCount` and the bound removed the rest".
 */
export interface MemoryRetrieveResult {
  records: MemoryRecord[]
  /** Authorized, non-deleted matches BEFORE the `maxCount` slice. */
  matchedCount: number
  /** `records.length`. */
  returnedCount: number
  /** `matchedCount - returnedCount`; greater than zero proves real truncation. */
  truncatedCount: number
}

export interface CurrentSlotDetailedWriteResult extends CurrentSlotWriteResult {
  /** Newly written record ID (or matched existing ID when skipped). */
  memoryId?: string
  /** Matched existing record ID when skipped due to identical or newer content. */
  matchedMemoryId?: string
  /** Why a slot write was skipped (absent or DUPLICATE_CONTENT for identical value). */
  skipReason?: 'DUPLICATE_CONTENT' | 'STALE_FACT_TIME' | 'MISSING_FACT_TIME'
  /** Retired record IDs when action is SUPERSEDE. */
  supersededMemoryIds?: readonly string[]
  /** Explicit disk persistence outcome, separate from business decision. */
  saveResult: MemoryStoreSaveResult
  failureCategory?: string
}

const RESERVED_SEGMENTS = ['artifacts', 'freeze', 'manifest', 'candidate']

/** Runtime memory data must never live inside a candidate / freeze artifact. */
export function isReleaseArtifactPath(filePath: string): boolean {
  const segments = filePath.split(/[\\/]+/u).filter((segment) => segment.length > 0)
  return segments.some((segment) => {
    const lower = segment.toLowerCase()
    return lower.startsWith('p0-') || RESERVED_SEGMENTS.some((reserved) => lower.includes(reserved))
  })
}

export class MemoryStore {
  public readonly filePath: string
  private readonly log: (message: string) => void
  private readonly sink: PersistentRuntimeLogSink | undefined
  private records: MemoryRecord[] = []
  private enabled = false
  private reason = 'NOT_INITIALIZED'

  public constructor(options: MemoryStoreOptions) {
    this.filePath = options.filePath
    this.log = options.log ?? ((message: string) => console.log(message))
    this.sink = options.sink
    this.initialize(options.pathSource ?? 'EXPLICIT')
  }

  /**
   * One store diagnostic: the stdout line the operator already knows plus the
   * same fields as a durable `MEMORY_STORE` event. Fields are enums, counts and
   * result/reason codes only — never a raw path, scope id or memory content.
   */
  private emit(fields: DiagnosticFields): void {
    emitDiagnostic(this.log, this.sink, 'MEMORY_STORE', fields)
  }

  public get isEnabled(): boolean {
    return this.enabled
  }

  public get disabledReason(): string {
    return this.reason
  }

  public get recordCount(): number {
    return this.records.length
  }

  /** Live (non-deleted) record count, for diagnostics only. */
  public get liveRecordCount(): number {
    return this.records.filter((record) => !record.isDeleted).length
  }

  public add(record: MemoryRecord): MemoryWriteStatus {
    return this.addDetailed(record).status
  }

  public addDetailed(record: MemoryRecord, saveContext?: MemoryStoreSaveContext): MemoryStoreWriteResult {
    if (!this.enabled) {
      return { status: 'DISABLED', operation: 'SKIP', saveResult: 'NOT_ATTEMPTED' }
    }

    const content = MemoryText.normalize(record.content)
    if (content.length === 0) {
      return { status: 'INVALID', operation: 'SKIP', saveResult: 'NOT_ATTEMPTED' }
    }

    const hash = MemoryText.hash(content)
    const duplicate = this.records.find(
      (existing) =>
        !existing.isDeleted &&
        existing.scopeType === record.scopeType &&
        existing.scopeId === record.scopeId &&
        existing.contentHash === hash,
    )
    if (duplicate !== undefined) {
      return {
        status: 'SKIPPED',
        operation: 'SKIP',
        memoryId: duplicate.memoryId,
        matchedMemoryId: duplicate.memoryId,
        saveResult: 'NOT_ATTEMPTED',
      }
    }

    const stored: MemoryRecord = { ...record, content, contentHash: hash }
    this.records.push(stored)
    const saved = this.save({
      ...saveContext,
      memoryId: saveContext?.memoryId ?? stored.memoryId,
      mutationOperation: saveContext?.mutationOperation ?? 'ADD',
    })
    if (!saved.ok) {
      this.records.pop()
      return {
        status: 'FAILED',
        operation: 'ADD',
        memoryId: stored.memoryId,
        saveResult: 'FAIL',
        failureCategory: saved.failureCategory,
      }
    }
    return {
      status: 'WRITTEN',
      operation: 'ADD',
      memoryId: stored.memoryId,
      saveResult: 'PASS',
    }
  }

  /** Atomically replace the active record(s) for one admitted personal slot. */
  public upsertCurrentSlot(
    record: MemoryRecord,
    authorizedPrevious: readonly MemoryRecord[] = [],
  ): CurrentSlotWriteResult {
    const detailed = this.upsertCurrentSlotDetailed(record, authorizedPrevious)
    return {
      status: detailed.status,
      action: detailed.action,
      replacedCount: detailed.replacedCount,
    }
  }

  public upsertCurrentSlotDetailed(
    record: MemoryRecord,
    authorizedPrevious: readonly MemoryRecord[] = [],
    saveContext?: MemoryStoreSaveContext,
  ): CurrentSlotDetailedWriteResult {
    if (!this.enabled) {
      return { status: 'DISABLED', action: 'SKIP', replacedCount: 0, saveResult: 'NOT_ATTEMPTED' }
    }
    if ((record.scopeType !== 'OWNER' && record.scopeType !== 'MEMBER') ||
        record.scopeId.trim().length === 0 ||
        record.subject !== 'CURRENT_REQUESTER' ||
        (record.origin !== 'AUTOMATIC' && record.origin !== 'EXPLICIT_SELF_PREFERENCE') ||
        (record.origin === 'EXPLICIT_SELF_PREFERENCE' &&
          (record.visibility !== 'SHARED' || record.kind !== 'SOFT_STYLE_PREFERENCE' ||
            !Object.values(PRESENTATION_STYLE_SLOTS).includes(record.memorySlot as typeof PRESENTATION_STYLE_SLOTS.DETAIL) ||
            record.evidenceType !== 'EXPLICIT_PREFERENCE')) ||
        record.kind === 'ADDRESS_PREFERENCE' ||
        record.isDeleted ||
        !isMemorySlot(record.memorySlot) ||
        (record.evidenceType !== 'EXPLICIT_SELF_STATEMENT' && record.evidenceType !== 'EXPLICIT_PREFERENCE')) {
      return { status: 'INVALID', action: 'SKIP', replacedCount: 0, saveResult: 'NOT_ATTEMPTED' }
    }

    const content = MemoryText.normalize(record.content)
    if (content.length === 0) {
      return { status: 'INVALID', action: 'SKIP', replacedCount: 0, saveResult: 'NOT_ATTEMPTED' }
    }

    const hash = MemoryText.hash(content)
    const matches = this.records
      .map((existing, index) => ({ existing, index }))
      .filter(({ existing }) =>
        !existing.isDeleted &&
        existing.scopeType === record.scopeType &&
        (record.origin === 'AUTOMATIC' ? existing.scopeId === record.scopeId :
          authorizedPrevious.some((prior) => prior.memoryId === existing.memoryId &&
            prior.scopeType === existing.scopeType && prior.scopeId === existing.scopeId)) &&
        (record.origin !== 'EXPLICIT_SELF_PREFERENCE' || (existing.visibility === 'SHARED' && existing.kind !== 'ADDRESS_PREFERENCE')) &&
        existing.subject === 'CURRENT_REQUESTER' &&
        existing.memorySlot === record.memorySlot,
      )

    if (matches.length === 1 && matches[0]?.existing.contentHash === hash &&
        matches[0].existing.scopeId === record.scopeId &&
        (record.origin !== 'EXPLICIT_SELF_PREFERENCE' || matches[0].existing.origin === 'EXPLICIT_SELF_PREFERENCE')) {
      return {
        status: 'SKIPPED',
        action: 'SKIP',
        replacedCount: 0,
        memoryId: matches[0].existing.memoryId,
        matchedMemoryId: matches[0].existing.memoryId,
        skipReason: 'DUPLICATE_CONTENT',
        saveResult: 'NOT_ATTEMPTED',
      }
    }

    if (record.origin === 'AUTOMATIC' && matches.length > 0) {
      const timedMatches = matches
        .map(({ existing }) => ({ existing, factTime: factOccurredAtOf(existing) }))
        .filter((item): item is { existing: MemoryRecord; factTime: number } => item.factTime !== null)
        .sort((left, right) => right.factTime - left.factTime)
      const newestExisting = timedMatches[0]
      if (newestExisting !== undefined) {
        const incomingFactTime = factOccurredAtOf(record)
        if (incomingFactTime === null) {
          return {
            status: 'SKIPPED',
            action: 'SKIP',
            replacedCount: 0,
            memoryId: newestExisting.existing.memoryId,
            matchedMemoryId: newestExisting.existing.memoryId,
            skipReason: 'MISSING_FACT_TIME',
            saveResult: 'NOT_ATTEMPTED',
          }
        }
        if (incomingFactTime < newestExisting.factTime) {
          return {
            status: 'SKIPPED',
            action: 'SKIP',
            replacedCount: 0,
            memoryId: newestExisting.existing.memoryId,
            matchedMemoryId: newestExisting.existing.memoryId,
            skipReason: 'STALE_FACT_TIME',
            saveResult: 'NOT_ATTEMPTED',
          }
        }
      }
    }

    const action = matches.length === 0 ? 'INSERT' : 'SUPERSEDE'
    const supersededMemoryIds = matches.map(({ existing }) => existing.memoryId)
    const previous = this.records
    const matchingIndexes = new Set(matches.map(({ index }) => index))
    const retired = this.records.map((existing, index) => matchingIndexes.has(index)
      ? { ...existing, isDeleted: true, updatedAt: record.updatedAt }
      : existing)
    const stored: MemoryRecord = { ...record, content, contentHash: hash }
    this.records = [...retired, stored]

    const saved = this.save({
      ...saveContext,
      memoryId: saveContext?.memoryId ?? stored.memoryId,
      mutationOperation: saveContext?.mutationOperation ?? (action === 'INSERT' ? 'ADD' : 'SUPERSEDE'),
    })
    if (!saved.ok) {
      this.records = previous
      return {
        status: 'FAILED',
        action,
        replacedCount: 0,
        memoryId: stored.memoryId,
        supersededMemoryIds,
        saveResult: 'FAIL',
        failureCategory: saved.failureCategory,
      }
    }
    return {
      status: 'WRITTEN',
      action,
      replacedCount: matches.length,
      memoryId: stored.memoryId,
      supersededMemoryIds,
      saveResult: 'PASS',
    }
  }

  /** Atomic retirement of already-authorized, exact current personal preferences. */
  public retireCurrentPreference(authorized: readonly MemoryRecord[], preference: PresentationPreference, updatedAt: number): MemoryWriteStatus {
    return this.retireCurrentPreferenceDetailed(authorized, preference, updatedAt).status
  }

  public retireCurrentPreferenceDetailed(
    authorized: readonly MemoryRecord[],
    preference: PresentationPreference,
    updatedAt: number,
    saveContext?: MemoryStoreSaveContext,
  ): MemoryStoreWriteResult {
    if (!this.enabled) return { status: 'DISABLED', operation: 'SKIP', saveResult: 'NOT_ATTEMPTED' }
    const targets = new Map(authorized.map((record) => [record.memoryId, record]))
    const previous = this.records
    const retiredIds: string[] = []
    this.records = this.records.map((record) => {
      const target = targets.get(record.memoryId)
      const matches = target !== undefined && target.scopeType === record.scopeType && target.scopeId === record.scopeId &&
        (record.scopeType === 'OWNER' || record.scopeType === 'MEMBER') && record.visibility === 'SHARED' &&
        !record.isDeleted && record.subject === 'CURRENT_REQUESTER' &&
        (preference === 'ADDRESS' ? record.kind === 'ADDRESS_PREFERENCE' :
          record.kind !== 'ADDRESS_PREFERENCE' && record.memorySlot === PRESENTATION_STYLE_SLOTS[preference])
      if (!matches) return record
      retiredIds.push(record.memoryId)
      return { ...record, isDeleted: true, updatedAt }
    })
    if (retiredIds.length === 0) {
      this.records = previous
      return { status: 'SKIPPED', operation: 'SKIP', saveResult: 'NOT_ATTEMPTED' }
    }
    const saved = this.save({
      ...saveContext,
      memoryId: saveContext?.memoryId ?? retiredIds[0],
      mutationOperation: saveContext?.mutationOperation ?? 'RETIRE_PREFERENCE',
    })
    if (!saved.ok) {
      this.records = previous
      return {
        status: 'FAILED',
        operation: 'DELETE',
        memoryId: retiredIds[0],
        supersededMemoryIds: retiredIds,
        saveResult: 'FAIL',
        failureCategory: saved.failureCategory,
      }
    }
    return {
      status: 'WRITTEN',
      operation: 'DELETE',
      memoryId: retiredIds[0],
      supersededMemoryIds: retiredIds,
      saveResult: 'PASS',
    }
  }

  /**
   * Keep one live CURRENT_REQUESTER ADDRESS_PREFERENCE per personal scope.
   * The service is responsible for authorizing the scope; the store only
   * performs the atomic single-value replacement.
   */
  public upsertAddressPreference(record: MemoryRecord): MemoryWriteStatus {
    return this.upsertAddressPreferenceDetailed(record).status
  }

  public upsertAddressPreferenceDetailed(
    record: MemoryRecord,
    saveContext?: MemoryStoreSaveContext,
  ): MemoryStoreWriteResult {
    if (!this.enabled) {
      return { status: 'DISABLED', operation: 'SKIP', saveResult: 'NOT_ATTEMPTED' }
    }
    if ((record.scopeType !== 'OWNER' && record.scopeType !== 'MEMBER') ||
        record.scopeId.trim().length === 0 ||
        record.visibility !== 'SHARED' ||
        record.kind !== 'ADDRESS_PREFERENCE' || record.subject !== 'CURRENT_REQUESTER') {
      return { status: 'INVALID', operation: 'SKIP', saveResult: 'NOT_ATTEMPTED' }
    }

    const content = MemoryText.normalize(record.content)
    if (content.length === 0) {
      return { status: 'INVALID', operation: 'SKIP', saveResult: 'NOT_ATTEMPTED' }
    }
    const hash = MemoryText.hash(content)
    const matches = this.records
      .map((existing, index) => ({ existing, index }))
      .filter(({ existing }) =>
        !existing.isDeleted &&
        existing.scopeType === record.scopeType &&
        existing.scopeId === record.scopeId &&
        existing.kind === 'ADDRESS_PREFERENCE' &&
        existing.subject === 'CURRENT_REQUESTER',
      )
      .sort((left, right) =>
        right.existing.updatedAt - left.existing.updatedAt ||
        (left.existing.memoryId < right.existing.memoryId ? -1 : left.existing.memoryId > right.existing.memoryId ? 1 : 0),
      )

    if (matches.length === 1 && matches[0]?.existing.contentHash === hash) {
      return {
        status: 'SKIPPED',
        operation: 'SKIP',
        memoryId: matches[0].existing.memoryId,
        matchedMemoryId: matches[0].existing.memoryId,
        saveResult: 'NOT_ATTEMPTED',
      }
    }

    const previous = this.records
    let targetMemoryId = record.memoryId
    let operation: 'ADD' | 'UPDATE' = 'ADD'
    let supersededMemoryIds: string[] = []
    if (matches.length === 0) {
      this.records = [...this.records, { ...record, content, contentHash: hash }]
    } else {
      operation = 'UPDATE'
      const primaryIndex = matches[0]!.index
      targetMemoryId = matches[0]!.existing.memoryId
      supersededMemoryIds = matches.slice(1).map(({ existing }) => existing.memoryId)
      const matchingIndexes = new Set(matches.map(({ index }) => index))
      this.records = this.records.map((existing, index) => {
        if (index === primaryIndex) {
          // Strip stale provenance from the overwritten record so prior sources
          // never masquerade as evidence for the updated address preference.
          const { provenance: _staleProvenance, ...withoutProvenance } = existing
          return {
            ...withoutProvenance,
            content,
            contentHash: hash,
            updatedAt: record.updatedAt,
            origin: record.origin,
            kind: 'ADDRESS_PREFERENCE',
            subject: 'CURRENT_REQUESTER',
            // The service builds authoritative explicit evidence for the
            // replacement; legacy records without evidence keep their absence.
            ...(record.evidenceType === undefined ? {} : {
              evidenceType: record.evidenceType,
              confidence: record.confidence,
              evidenceCount: record.evidenceCount,
              firstEvidenceAt: record.firstEvidenceAt,
              lastEvidenceAt: record.lastEvidenceAt,
            }),
            ...(record.provenance === undefined ? {} : { provenance: record.provenance }),
          }
        }
        return matchingIndexes.has(index)
          ? { ...existing, isDeleted: true, updatedAt: record.updatedAt }
          : existing
      })
    }

    const saved = this.save({
      ...saveContext,
      memoryId: targetMemoryId,
      mutationOperation: saveContext?.mutationOperation ?? 'UPSERT_ADDRESS',
    })
    if (!saved.ok) {
      this.records = previous
      return {
        status: 'FAILED',
        operation,
        memoryId: targetMemoryId,
        supersededMemoryIds,
        saveResult: 'FAIL',
        failureCategory: saved.failureCategory,
      }
    }
    return {
      status: 'WRITTEN',
      operation,
      memoryId: targetMemoryId,
      supersededMemoryIds,
      saveResult: 'PASS',
    }
  }

  public update(
    memoryId: string,
    content: string,
    updatedAt: number,
    kind?: MemoryKind,
    subject?: MemorySubject,
    evidence?: MemoryEvidenceMetadata,
    provenance?: MemoryRecordProvenance,
  ): boolean {
    return this.updateDetailed(memoryId, content, updatedAt, kind, subject, evidence, provenance).status === 'WRITTEN'
  }

  public updateDetailed(
    memoryId: string,
    content: string,
    updatedAt: number,
    kind?: MemoryKind,
    subject?: MemorySubject,
    evidence?: MemoryEvidenceMetadata,
    provenance?: MemoryRecordProvenance,
    saveContext?: MemoryStoreSaveContext,
  ): MemoryStoreWriteResult {
    if (!this.enabled) {
      return { status: 'DISABLED', operation: 'UPDATE', memoryId, saveResult: 'NOT_ATTEMPTED' }
    }

    const normalized = MemoryText.normalize(content)
    if (normalized.length === 0) {
      return { status: 'INVALID', operation: 'UPDATE', memoryId, saveResult: 'NOT_ATTEMPTED' }
    }

    const index = this.records.findIndex((record) => record.memoryId === memoryId && !record.isDeleted)
    if (index < 0) {
      return { status: 'FAILED', operation: 'UPDATE', memoryId, saveResult: 'NOT_ATTEMPTED' }
    }

    const previous = this.records[index] as MemoryRecord
    // In-place UPDATE replaces content; never retain stale provenance from the
    // superseded fact so old sources cannot falsely back the new content.
    const { provenance: _staleProvenance, ...withoutProvenance } = previous
    this.records[index] = {
      ...withoutProvenance,
      content: normalized,
      contentHash: MemoryText.hash(normalized),
      updatedAt,
      ...(kind === undefined ? {} : { kind }),
      ...(subject === undefined ? {} : { subject }),
      ...(evidence === undefined ? {} : {
        evidenceType: evidence.evidenceType,
        confidence: evidence.confidence,
        evidenceCount: evidence.evidenceCount,
        firstEvidenceAt: evidence.firstEvidenceAt,
        lastEvidenceAt: evidence.lastEvidenceAt,
      }),
      ...(provenance === undefined ? {} : { provenance }),
    }
    const saved = this.save({
      ...saveContext,
      memoryId,
      mutationOperation: saveContext?.mutationOperation ?? 'UPDATE',
    })
    if (!saved.ok) {
      this.records[index] = previous
      return {
        status: 'FAILED',
        operation: 'UPDATE',
        memoryId,
        saveResult: 'FAIL',
        failureCategory: saved.failureCategory,
      }
    }
    return { status: 'WRITTEN', operation: 'UPDATE', memoryId, saveResult: 'PASS' }
  }

  public delete(memoryId: string, updatedAt: number): boolean {
    return this.deleteDetailed(memoryId, updatedAt).status === 'WRITTEN'
  }

  public deleteDetailed(
    memoryId: string,
    updatedAt: number,
    saveContext?: MemoryStoreSaveContext,
  ): MemoryStoreWriteResult {
    if (!this.enabled) {
      return { status: 'DISABLED', operation: 'DELETE', memoryId, saveResult: 'NOT_ATTEMPTED' }
    }

    const index = this.records.findIndex((record) => record.memoryId === memoryId && !record.isDeleted)
    if (index < 0) {
      return { status: 'FAILED', operation: 'DELETE', memoryId, saveResult: 'NOT_ATTEMPTED' }
    }

    const previous = this.records[index] as MemoryRecord
    // Soft-delete preserves original fact provenance untouched (the delete
    // command is logged diagnostically and never becomes evidence for the fact).
    this.records[index] = { ...previous, isDeleted: true, updatedAt }
    const saved = this.save({
      ...saveContext,
      memoryId,
      mutationOperation: saveContext?.mutationOperation ?? 'DELETE',
    })
    if (!saved.ok) {
      this.records[index] = previous
      return {
        status: 'FAILED',
        operation: 'DELETE',
        memoryId,
        saveResult: 'FAIL',
        failureCategory: saved.failureCategory,
      }
    }
    return { status: 'WRITTEN', operation: 'DELETE', memoryId, saveResult: 'PASS' }
  }

  /** Historical `RetrieveAsync`: rule match, newest first, bounded count. */
  public retrieve(rules: readonly MemoryAccessRule[], maxCount: number): MemoryRecord[] {
    return this.retrieveDetailed(rules, maxCount).records
  }

  /**
   * READ PATH V2 — the same retrieval as `retrieve`, plus the counts that make
   * the bound visible.
   *
   * `retrieve` silently truncates at `maxCount`, so a record that exists in the
   * store and is authorized can be absent from every downstream stage with no
   * evidence anywhere. `matchedCount` is the authorized, non-deleted set BEFORE
   * the slice; `truncatedCount` is what the bound removed. Nothing else changes:
   * the same rules, the same dedup, the same ordering, the same projection.
   *
   * Counts only. No scope id, no memory id, no content leaves this method
   * through the diagnostic path.
   */
  public retrieveDetailed(rules: readonly MemoryAccessRule[], maxCount: number): MemoryRetrieveResult {
    if (!this.enabled || maxCount <= 0 || rules.length === 0) {
      return { records: [], matchedCount: 0, returnedCount: 0, truncatedCount: 0 }
    }

    const distinct = rules.filter(
      (rule, index) =>
        rules.findIndex(
          (candidate) =>
            candidate.scopeType === rule.scopeType &&
            candidate.scopeId === rule.scopeId &&
            candidate.visibility === rule.visibility,
        ) === index,
    )

    const matched = this.records
      .filter((record) => !record.isDeleted)
      .filter((record) =>
        distinct.some(
          (rule) =>
            rule.scopeType === record.scopeType &&
            rule.scopeId === record.scopeId &&
            rule.visibility === record.visibility,
        ),
      )
      .sort((left, right) => right.updatedAt - left.updatedAt || (left.memoryId < right.memoryId ? -1 : left.memoryId > right.memoryId ? 1 : 0))
    const records = matched.slice(0, maxCount)
    return {
      records,
      matchedCount: matched.length,
      returnedCount: records.length,
      truncatedCount: matched.length - records.length,
    }
  }

  private initialize(pathSource: string): void {
    if (isReleaseArtifactPath(this.filePath)) {
      this.reason = 'RESERVED_RELEASE_PATH'
      this.emit({ operation: 'INIT', result: 'FAIL', reason: 'RESERVED_RELEASE_PATH', source: pathSource, enabled: false })
      return
    }

    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
    } catch {
      this.reason = 'DATA_DIRECTORY_UNAVAILABLE'
      this.emit({ operation: 'INIT', result: 'FAIL', reason: 'DATA_DIRECTORY_UNAVAILABLE', source: pathSource, enabled: false })
      return
    }

    const loaded = this.load()
    if (!loaded) {
      // The failure is already reported by `load`; this makes the resulting
      // DISABLED decision explicit on both channels instead of being inferable
      // only from the absence of an INIT pass.
      this.emit({ operation: 'INIT', result: 'FAIL', reason: this.reason, source: pathSource, enabled: false })
      return
    }

    this.enabled = true
    this.emit({ operation: 'INIT', result: 'PASS', source: pathSource, recordCount: this.liveRecordCount, enabled: true })
  }

  private load(): boolean {
    if (!existsSync(this.filePath)) {
      this.records = []
      this.emit({ operation: 'LOAD', result: 'PASS', reason: 'CREATED', recordCount: 0 })
      return true
    }

    let raw: string
    try {
      raw = readFileSync(this.filePath, 'utf8')
    } catch {
      this.reason = 'UNREADABLE'
      this.emit({ operation: 'LOAD', result: 'FAIL', reason: 'UNREADABLE', recordCount: 0 })
      return false
    }

    let document: unknown
    try {
      document = JSON.parse(raw) as unknown
    } catch {
      this.reason = 'CORRUPT'
      this.emit({ operation: 'LOAD', result: 'FAIL', reason: 'CORRUPT', recordCount: 0 })
      return false
    }

    const parsed = parseDocument(document)
    if (parsed === null) {
      this.reason = 'CORRUPT'
      this.emit({ operation: 'LOAD', result: 'FAIL', reason: 'CORRUPT', recordCount: 0 })
      return false
    }

    this.records = parsed
    this.emit({ operation: 'LOAD', result: 'PASS', recordCount: this.liveRecordCount })
    return true
  }

  /** Atomic replacement: write a sibling temp file, fsync, then rename over. */
  private save(saveContext?: MemoryStoreSaveContext): { ok: boolean; failureCategory?: string } {
    const document: MemoryStoreDocument = { version: MEMORY_STORE_SCHEMA_VERSION, records: this.records }
    const temporaryPath = `${this.filePath}.tmp-${process.pid}`
    const correlationFields: DiagnosticFields = {
      ...(saveContext?.requestId ? { requestId: saveContext.requestId } : {}),
      ...(saveContext?.batchId ? { batchId: saveContext.batchId } : {}),
      ...(saveContext?.candidateId ? { candidateId: saveContext.candidateId } : {}),
      ...(saveContext?.memoryId ? { memoryId: saveContext.memoryId } : {}),
      ...(saveContext?.mutationOperation ? { mutationOp: saveContext.mutationOperation } : {}),
    }
    try {
      const payload = Buffer.from(`${JSON.stringify(document)}\n`, 'utf8')
      const handle = openSync(temporaryPath, 'w')
      try {
        writeSync(handle, payload, 0, payload.length, 0)
        fsyncSync(handle)
      } finally {
        closeSync(handle)
      }
      renameSync(temporaryPath, this.filePath)
    } catch (error) {
      try {
        rmSync(temporaryPath, { force: true })
      } catch {
        // A leftover temp file is harmless; the real failure is reported below.
      }
      const failureCategory = error instanceof Error ? error.name : 'UNKNOWN'
      this.emit({
        operation: 'SAVE',
        result: 'FAIL',
        reason: failureCategory,
        failureCategory,
        recordCount: this.liveRecordCount,
        ...correlationFields,
      })
      return { ok: false, failureCategory }
    }

    this.emit({
      operation: 'SAVE',
      result: 'PASS',
      recordCount: this.liveRecordCount,
      ...correlationFields,
    })
    return { ok: true }
  }
}

function parseDocument(value: unknown): MemoryRecord[] | null {
  if (typeof value !== 'object' || value === null) {
    return null
  }
  const document = value as Partial<MemoryStoreDocument>
  if (document.version !== MEMORY_STORE_SCHEMA_VERSION || !Array.isArray(document.records)) {
    return null
  }

  const records: MemoryRecord[] = []
  for (const entry of document.records) {
    const record = parseRecord(entry)
    if (record === null) {
      return null
    }
    records.push(record)
  }
  return records
}

const SCOPE_TYPES: readonly MemoryScopeType[] = ['OWNER', 'MEMBER', 'GROUP']
const VISIBILITIES: readonly MemoryVisibility[] = ['PRIVATE', 'SHARED']

const EVIDENCE_FIELD_KEYS = [
  'evidenceType',
  'confidence',
  'evidenceCount',
  'firstEvidenceAt',
  'lastEvidenceAt',
] as const

/**
 * Backward-compatible evidence extension (file schema stays version 1).
 * A record without any evidence field is a legacy record and is accepted as
 * always. A record with evidence fields must carry the complete, valid set —
 * the writer always stores all five together, so a partial or out-of-range set
 * is corruption, same as any other invalid field.
 */
function parseEvidenceFields(record: Record<string, unknown>): MemoryEvidenceMetadata | undefined | null {
  const present = EVIDENCE_FIELD_KEYS.filter((key) => record[key] !== undefined)
  if (present.length === 0) {
    return undefined
  }
  if (present.length !== EVIDENCE_FIELD_KEYS.length) {
    return null
  }
  if (!isMemoryEvidenceType(record.evidenceType)) {
    return null
  }
  const confidence = record.confidence
  if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    return null
  }
  const evidenceCount = record.evidenceCount
  if (typeof evidenceCount !== 'number' || !Number.isSafeInteger(evidenceCount) || evidenceCount < 1) {
    return null
  }
  const firstEvidenceAt = record.firstEvidenceAt
  const lastEvidenceAt = record.lastEvidenceAt
  if (!Number.isFinite(firstEvidenceAt) || !Number.isFinite(lastEvidenceAt)) {
    return null
  }
  if ((firstEvidenceAt as number) > (lastEvidenceAt as number)) {
    return null
  }
  return {
    evidenceType: record.evidenceType,
    confidence,
    evidenceCount,
    firstEvidenceAt: firstEvidenceAt as number,
    lastEvidenceAt: lastEvidenceAt as number,
  }
}

const PROVENANCE_STATUSES: readonly MemoryProvenanceStatus[] = ['VERIFIED', 'PARTIAL', 'UNKNOWN']

/**
 * Backward-compatible provenance extension (file schema stays version 1).
 * Legacy records without `provenance` remain valid and are never migrated
 * implicitly; present provenance must conform strictly to the v1 contract.
 */
function parseProvenance(value: unknown): MemoryRecordProvenance | undefined | null {
  if (value === undefined) {
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null
  }
  const provenance = value as Record<string, unknown>
  if (provenance.version !== MEMORY_PROVENANCE_VERSION) {
    return null
  }
  if (typeof provenance.status !== 'string' || !PROVENANCE_STATUSES.includes(provenance.status as MemoryProvenanceStatus)) {
    return null
  }
  if (!Array.isArray(provenance.sourceMessageRefs)) {
    return null
  }
  if (typeof provenance.sourceMessageCount !== 'number' ||
      !Number.isSafeInteger(provenance.sourceMessageCount) ||
      provenance.sourceMessageCount < provenance.sourceMessageRefs.length) {
    return null
  }
  if (typeof provenance.truncated !== 'boolean') {
    return null
  }
  const refs: MemoryProvenanceSourceRef[] = []
  for (const item of provenance.sourceMessageRefs) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return null
    }
    const entry = item as Record<string, unknown>
    if (typeof entry.ref !== 'string' || !MEMORY_PROVENANCE_REF_PATTERN.test(entry.ref)) {
      return null
    }
    if (typeof entry.occurredAt !== 'string' || !Number.isFinite(Date.parse(entry.occurredAt))) {
      return null
    }
    refs.push({ ref: entry.ref, occurredAt: entry.occurredAt })
  }
  return {
    version: MEMORY_PROVENANCE_VERSION,
    status: provenance.status as MemoryProvenanceStatus,
    sourceMessageRefs: refs,
    sourceMessageCount: provenance.sourceMessageCount,
    truncated: provenance.truncated,
  }
}

function parseRecord(value: unknown): MemoryRecord | null {
  if (typeof value !== 'object' || value === null) {
    return null
  }
  const record = value as Record<string, unknown>
  const scopeType = record.scopeType
  const visibility = record.visibility

  if (typeof record.memoryId !== 'string' || record.memoryId.length === 0) return null
  if (typeof scopeType !== 'string' || !SCOPE_TYPES.includes(scopeType as MemoryScopeType)) return null
  if (typeof record.scopeId !== 'string' || record.scopeId.length === 0) return null
  if (typeof record.content !== 'string' || record.content.length === 0) return null
  if (typeof record.contentHash !== 'string' || record.contentHash.length === 0) return null
  if (typeof visibility !== 'string' || !VISIBILITIES.includes(visibility as MemoryVisibility)) return null
  if (record.origin !== 'AUTOMATIC' && record.origin !== 'EXPLICIT_OWNER' && record.origin !== 'EXPLICIT_SELF_ADDRESS' && record.origin !== 'EXPLICIT_SELF_PREFERENCE') return null
  if (record.kind !== undefined &&
      (typeof record.kind !== 'string' || !MEMORY_KINDS.includes(record.kind as MemoryKind))) return null
  if (record.subject !== undefined &&
      (typeof record.subject !== 'string' || !MEMORY_SUBJECTS.includes(record.subject as MemorySubject))) return null
  if (record.memorySlot !== undefined && !isMemorySlot(record.memorySlot)) return null
  if (record.sourceConversationType !== null && record.sourceConversationType !== 'GROUP' && record.sourceConversationType !== 'DIRECT') return null
  if (record.sourceConversationId !== null && typeof record.sourceConversationId !== 'string') return null
  if (record.sourceSenderId !== null && typeof record.sourceSenderId !== 'string') return null
  if (!Number.isFinite(record.createdAt) || !Number.isFinite(record.updatedAt)) return null
  if (record.factOccurredAt !== undefined &&
      (typeof record.factOccurredAt !== 'number' || !Number.isFinite(record.factOccurredAt))) return null
  if (typeof record.isDeleted !== 'boolean') return null

  const evidence = parseEvidenceFields(record)
  if (evidence === null) {
    return null
  }
  const provenance = parseProvenance(record.provenance)
  if (provenance === null) {
    return null
  }

  return {
    memoryId: record.memoryId,
    scopeType: scopeType as MemoryScopeType,
    kind: record.kind as MemoryKind | undefined,
    subject: record.subject as MemorySubject | undefined,
    ...(record.memorySlot === undefined ? {} : { memorySlot: record.memorySlot as MemorySlot }),
    scopeId: record.scopeId,
    content: record.content,
    contentHash: record.contentHash,
    visibility: visibility as MemoryVisibility,
    origin: record.origin,
    sourceConversationType: record.sourceConversationType as MemoryRecord['sourceConversationType'],
    sourceConversationId: record.sourceConversationId,
    sourceSenderId: record.sourceSenderId,
    createdAt: record.createdAt as number,
    updatedAt: record.updatedAt as number,
    ...(record.factOccurredAt === undefined ? {} : { factOccurredAt: record.factOccurredAt }),
    isDeleted: record.isDeleted,
    ...(evidence === undefined ? {} : evidence),
    ...(provenance === undefined ? {} : { provenance }),
  }
}

/** Trusted runtime source-message time for current-slot ordering; never inferred from LLM prose. */
function factOccurredAtOf(record: MemoryRecord): number | null {
  if (typeof record.factOccurredAt === 'number' && Number.isFinite(record.factOccurredAt)) {
    return record.factOccurredAt
  }
  const refs = record.provenance?.sourceMessageRefs
  if (refs === undefined || refs.length === 0) {
    return null
  }
  let latest: number | null = null
  for (const item of refs) {
    const parsed = Date.parse(item.occurredAt)
    if (Number.isFinite(parsed) && (latest === null || parsed > latest)) {
      latest = parsed
    }
  }
  return latest
}

/** Default runtime data file: `<dir>/memory.json`. */
export function memoryFileIn(directory: string): string {
  return join(directory, 'memory.json')
}
