import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, fstatSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { resolveRestartContinuityFilePath } from './config.js'
import { DEFAULT_PENDING_OUTBOUND_MAX, DEFAULT_PENDING_OUTBOUND_TTL_MS,
  type OutboundIdentity, type PendingOutboundReply } from './outbound-delivery.js'
import { formatDiagnosticLine, type PersistentRuntimeLogSink } from './persistent-runtime-log.js'

export const RESTART_CONTINUITY_TTL_MS = 2 * 60 * 60 * 1000
export const RESTART_CONTINUITY_MAX_SCOPES = 64
export const RESTART_CONTINUITY_MAX_TURNS_PER_SCOPE = 2
export const RESTART_CONTINUITY_MAX_REQUEST_CHARS = 2000
export const RESTART_CONTINUITY_MAX_ASSISTANT_CHARS = 1200
export const RESTART_CONTINUITY_SCHEMA_VERSION = 1
// JSON can expand one UTF-16 character to six bytes (e.g. "\\u0000").
// 64 * 2 * 3200 * 6 plus schema/hash metadata fits within 3 MiB.
const MAX_FILE_BYTES = 3 * 1024 * 1024

export interface RestartContinuityTurn {
  requestText: string
  assistantText: string
  sentAt: number
}
export interface RestoredContinuityTurn extends RestartContinuityTurn {
  /** Synthetic provider event namespace, never a real WeChat message id. */
  eventId: string
}
export interface RestartContinuityScope {
  groupConversationId: string
  requesterId: string
}
export interface RestartContinuityOptions {
  filePath?: string
  now?: () => number
  sink?: PersistentRuntimeLogSink
}
interface Document {
  schemaVersion: number
  updatedAt: number
  scopes: Array<{ scopeKey: string; turns: RestartContinuityTurn[] }>
}
interface Capture {
  scopeKey: string
  requestText: string
  identity: OutboundIdentity
  stagedAt: number
}

/** Full SHA-256 with explicit UTF-8 byte-length framing (including Unicode ids). */
export function restartContinuityScopeKey(scope: RestartContinuityScope): string {
  const hash = createHash('sha256').update('restart-continuity:v1;')
  for (const value of [scope.groupConversationId, scope.requesterId]) {
    const bytes = Buffer.from(value, 'utf8')
    hash.update(`${bytes.length}:`).update(bytes)
  }
  return hash.digest('hex')
}

/**
 * ACK-committed short-lived pairs. Raw scope identities and outbound identities
 * are never serialized. Only the startup snapshot is exposed by select(): new
 * pairs already belong to live requester-local context. This process boundary
 * supplies deterministic de-duplication without comparing conversation text.
 */
export class RestartContinuityStore {
  private readonly filePath: string
  private readonly clock: () => number
  private readonly pending = new Map<string, Capture>()
  private readonly committed = new Map<string, RestartContinuityTurn[]>()
  private readonly restored = new Map<string, RestoredContinuityTurn[]>()
  private disabled = false

  public constructor(private readonly options: RestartContinuityOptions = {}) {
    this.filePath = options.filePath ?? resolveRestartContinuityFilePath()
    this.clock = options.now ?? (() => Date.now())
    this.load()
  }

  public stage(scope: RestartContinuityScope, requestText: string, identity: OutboundIdentity): boolean {
    this.prune()
    if (this.disabled || !scope.groupConversationId.trim() || !scope.requesterId.trim() ||
        !validText(requestText, RESTART_CONTINUITY_MAX_REQUEST_CHARS) ||
        !identity.requestMessageId.trim() || !identity.outboundId.trim() ||
        !/^[0-9a-f]{64}$/u.test(identity.contentSha256) || this.pending.has(identity.outboundId)) {
      this.diagnose('STAGE', this.disabled ? 'FAIL' : 'SKIP', 'UNAVAILABLE_OR_INELIGIBLE')
      return false
    }
    while (this.pending.size >= DEFAULT_PENDING_OUTBOUND_MAX) {
      this.pending.delete(this.pending.keys().next().value!)
    }
    this.pending.set(identity.outboundId, { scopeKey: restartContinuityScopeKey(scope), requestText,
      identity: { ...identity }, stagedAt: this.clock() })
    this.diagnose('STAGE', 'PASS', 'PENDING')
    return true
  }

  /** Called ONLY inside PendingOutboundReplyStore's accepted SENT callback. */
  public commitSent(outbound: PendingOutboundReply): boolean {
    this.prune()
    const capture = this.pending.get(outbound.outboundId)
    if (this.disabled || !capture || capture.identity.requestMessageId !== outbound.requestMessageId ||
        capture.identity.contentSha256 !== outbound.contentSha256 || outbound.conversationType !== 'GROUP' ||
        outbound.replyToSpeakerId === undefined || capture.scopeKey !== restartContinuityScopeKey({
          groupConversationId: outbound.conversationId, requesterId: outbound.replyToSpeakerId,
        })) {
      this.diagnose('COMMIT', this.disabled ? 'FAIL' : 'SKIP', 'NO_MATCHING_CAPTURE')
      return false
    }
    this.pending.delete(outbound.outboundId)
    if (!validText(outbound.text, RESTART_CONTINUITY_MAX_ASSISTANT_CHARS)) {
      this.diagnose('COMMIT', 'SKIP', 'ASSISTANT_TEXT_BOUND')
      return false
    }
    const turns = this.committed.get(capture.scopeKey) ?? []
    turns.push({ requestText: capture.requestText, assistantText: outbound.text, sentAt: this.clock() })
    this.committed.set(capture.scopeKey, turns.slice(-RESTART_CONTINUITY_MAX_TURNS_PER_SCOPE))
    this.prune()
    // COMMIT describes memory state; SAVE separately describes disk durability.
    this.diagnose('COMMIT', 'PASS', 'SENT', { turnCount: this.committed.get(capture.scopeKey)?.length ?? 0 })
    return this.save()
  }

  public discardFailed(requestMessageId: string, outboundId: string): void {
    const capture = this.pending.get(outboundId)
    if (capture?.identity.requestMessageId !== requestMessageId) return
    this.pending.delete(outboundId)
    this.diagnose('DISCARD', 'PASS', 'FAILED')
  }

  /** A foreground fallback must invalidate any capture staged before it threw. */
  public discardRequest(requestMessageId: string): void {
    for (const [id, capture] of this.pending) {
      if (capture.identity.requestMessageId === requestMessageId) this.pending.delete(id)
    }
  }

  public select(groupConversationId: string, requesterId: string): readonly RestoredContinuityTurn[] {
    this.prune()
    const turns = this.disabled || !groupConversationId.trim() || !requesterId.trim() ? []
      : this.restored.get(restartContinuityScopeKey({ groupConversationId, requesterId })) ?? []
    this.diagnose('SELECT', this.disabled ? 'FAIL' : turns.length > 0 ? 'PASS' : 'SKIP',
      this.disabled ? 'UNAVAILABLE' : 'LOOKUP', { scopePresent: turns.length > 0, restoredTurnCount: turns.length })
    return turns.map((turn) => ({ ...turn }))
  }

  private load(): void {
    try {
      const handle = openSync(this.filePath, 'r')
      let raw: string
      try {
        if (fstatSync(handle).size > MAX_FILE_BYTES) throw new Error('FILE_BOUND')
        raw = readFileSync(handle, 'utf8')
      } finally { closeSync(handle) }
      const document: unknown = JSON.parse(raw)
      if (!validDocument(document)) throw new Error('INVALID_DOCUMENT')
      for (const scope of document.scopes) {
        this.committed.set(scope.scopeKey, scope.turns.map((turn) => ({ ...turn })))
        this.restored.set(scope.scopeKey, scope.turns.map((turn, index) => ({ ...turn,
          eventId: `restart:${scope.scopeKey.slice(0, 12)}:${index}` })))
      }
      this.prune()
      this.diagnose('LOAD', 'PASS', 'LOADED')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.diagnose('LOAD', 'SKIP', 'NO_FILE')
      } else {
        this.disabled = true
        this.committed.clear()
        this.restored.clear()
        this.diagnose('LOAD', 'FAIL', 'INVALID_OR_UNREADABLE_FILE')
      }
    }
  }

  private prune(): void {
    const now = this.clock()
    let expiredDropped = 0
    let capacityDropped = 0
    for (const scopes of [this.committed, this.restored]) {
      for (const [key, turns] of scopes) {
        // Exactly 2h is still valid; future timestamps fail closed for selection.
        const kept = turns.filter((turn) => turn.sentAt <= now && now - turn.sentAt <= RESTART_CONTINUITY_TTL_MS)
        expiredDropped += turns.length - kept.length
        if (kept.length === 0) scopes.delete(key)
        else scopes.set(key, kept as RestoredContinuityTurn[])
      }
      const ordered = [...scopes].sort(([ka, a], [kb, b]) =>
        a[a.length - 1]!.sentAt - b[b.length - 1]!.sentAt || ka.localeCompare(kb))
      for (const [key] of ordered.slice(0, Math.max(0, scopes.size - RESTART_CONTINUITY_MAX_SCOPES))) {
        scopes.delete(key)
        capacityDropped += 1
      }
    }
    for (const [id, capture] of this.pending) {
      if (now - capture.stagedAt >= DEFAULT_PENDING_OUTBOUND_TTL_MS) this.pending.delete(id)
    }
    // Capacity eviction of a persisted scope also removes its startup view.
    for (const key of this.restored.keys()) {
      if (!this.committed.has(key)) this.restored.delete(key)
    }
    if (expiredDropped > 0 || capacityDropped > 0) {
      this.diagnose('PRUNE', 'PASS', 'BOUNDS', { expiredDropped, capacityDropped })
    }
  }

  private save(): boolean {
    const temporaryPath = `${this.filePath}.tmp-${randomUUID()}`
    try {
      this.prune()
      mkdirSync(dirname(this.filePath), { recursive: true })
      const document: Document = { schemaVersion: RESTART_CONTINUITY_SCHEMA_VERSION,
        updatedAt: this.clock(), scopes: [...this.committed].map(([scopeKey, turns]) => ({ scopeKey, turns })) }
      const handle = openSync(temporaryPath, 'wx', 0o600)
      try {
        writeFileSync(handle, `${JSON.stringify(document)}\n`, 'utf8')
        fsyncSync(handle)
      } finally { closeSync(handle) }
      renameSync(temporaryPath, this.filePath)
      this.diagnose('SAVE', 'PASS', 'ATOMIC_REPLACEMENT')
      return true
    } catch {
      try { rmSync(temporaryPath, { force: true }) } catch { /* Best-effort temp cleanup only. */ }
      this.diagnose('SAVE', 'FAIL', 'IO_FAILURE')
      return false
    }
  }

  private diagnose(operation: string, result: string, reason: string,
    fields: Record<string, string | number | boolean> = {}): void {
    const safe = { operation, result, reason, schemaVersion: RESTART_CONTINUITY_SCHEMA_VERSION, ...fields }
    try { console.log(formatDiagnosticLine('RESTART_CONTINUITY_STORE', safe)) } catch { /* Fail soft. */ }
    try { this.options.sink?.writeStructured('RESTART_CONTINUITY_STORE', safe) } catch { /* Fail soft. */ }
  }
}

function validText(text: unknown, limit: number): text is string {
  return typeof text === 'string' && text.trim().length > 0 && text.length <= limit
}
function exactKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}
function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}
function validDocument(value: unknown): value is Document {
  if (!exactKeys(value, ['schemaVersion', 'updatedAt', 'scopes']) ||
      value.schemaVersion !== RESTART_CONTINUITY_SCHEMA_VERSION || !timestamp(value.updatedAt) ||
      !Array.isArray(value.scopes) || value.scopes.length > RESTART_CONTINUITY_MAX_SCOPES) return false
  const keys = new Set<string>()
  for (const scope of value.scopes) {
    if (!exactKeys(scope, ['scopeKey', 'turns']) || typeof scope.scopeKey !== 'string' ||
        !/^[0-9a-f]{64}$/u.test(scope.scopeKey) || keys.has(scope.scopeKey) ||
        !Array.isArray(scope.turns) || scope.turns.length === 0 ||
        scope.turns.length > RESTART_CONTINUITY_MAX_TURNS_PER_SCOPE) return false
    keys.add(scope.scopeKey)
    let previous = 0
    for (const turn of scope.turns) {
      if (!exactKeys(turn, ['requestText', 'assistantText', 'sentAt']) ||
          !validText(turn.requestText, RESTART_CONTINUITY_MAX_REQUEST_CHARS) ||
          !validText(turn.assistantText, RESTART_CONTINUITY_MAX_ASSISTANT_CHARS) ||
          !timestamp(turn.sentAt) || turn.sentAt < previous || turn.sentAt > value.updatedAt) return false
      previous = turn.sentAt
    }
  }
  return true
}
