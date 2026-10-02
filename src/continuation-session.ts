import { randomUUID } from 'node:crypto'
import { DEFAULT_PENDING_OUTBOUND_TTL_MS } from './outbound-delivery.js'
import { isStatefulContinuationCue } from './group-conversational-restraint.js'

export const CONTINUATION_SESSION_TTL_MS = 15 * 60 * 1000
export const CONTINUATION_MAX_SESSIONS = 64
export const CONTINUATION_MAX_UNITS = 6
export const CONTINUATION_ANCHOR_MAX_CHARS = 2000
export const CONTINUATION_MAX_UNIT_REPLY = '这次长内容已经续到上限了，换个具体部分问我会更合适。'
export const CONTINUATION_BUSY_REPLY = '上一段还在处理，稍等再问我继续。'

export type ContinuationBoundaryType = 'PARAGRAPH' | 'SENTENCE' | 'CODE_POINT'
export interface ContinuationScope {
  groupConversationId: string
  requesterId: string
}
export interface ContinuationSession extends ContinuationScope {
  sessionId: string
  anchorRequestMessageId: string
  /** Canonical requester data, never a draft or a runtime instruction. */
  anchorRequestText: string
  committedUnit: number
  createdAt: number
  updatedAt: number
  sourceBoundaryType: ContinuationBoundaryType
}
export interface ContinuationPromptContext {
  unit: number
  anchorRequestText: string
}
export type ContinuationRequest = ContinuationScope & {
  requestMessageId: string
  token: string
} & (
  | { kind: 'NORMAL' | 'BUSY' | 'MAX_UNIT' }
  | { kind: 'CONTINUE'; sessionId: string; unit: number; anchorRequestText: string }
)
export interface ContinuationDiagnostic {
  operation: 'CANDIDATE' | 'STAGE_START' | 'COMMIT_START' | 'STAGE_ADVANCE' | 'COMMIT_ADVANCE' |
    'DISCARD' | 'CLEAR' | 'EXPIRE' | 'MAX_UNIT'
  scopeClass: 'GROUP_REQUESTER'
  unit: number
  active: boolean
  pending: boolean
  result: 'PASS' | 'SKIP'
  reason: 'BOUNDARY' | 'SENT' | 'FAILED' | 'NEW_TOPIC' | 'TTL' | 'CAPACITY' | 'MAX_UNITS' |
    'ANCHOR_TOO_LONG' | 'NO_TASK_ANCHOR'
  boundaryType: ContinuationBoundaryType | 'NONE'
}
interface PendingTransition {
  requestMessageId: string
  outboundId: string
  stagedAt: number
  session: ContinuationSession
  operation: 'START' | 'ADVANCE'
}
interface ScopeState {
  active?: ContinuationSession
  pending?: PendingTransition
  inFlight?: { requestMessageId: string; token: string; startedAt: number }
}

/** Fixed bounds include active sessions, pending starts and generation reservations. */
export class ContinuationSessionStore {
  private readonly scopes = new Map<string, ScopeState>()

  public constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly diagnose?: (event: ContinuationDiagnostic, requestMessageId?: string) => void,
  ) {}

  public getActive(scope: ContinuationScope): Readonly<ContinuationSession> | null {
    this.prune()
    const active = this.scopes.get(scopeKey(scope))?.active
    return active === undefined ? null : { ...active }
  }

  /** Invalidate a new topic before any deterministic handler or provider work. */
  public beginRequest(scope: ContinuationScope, requestMessageId: string, questionText: string): ContinuationRequest {
    this.prune()
    const base = { ...scope, requestMessageId, token: randomUUID() }
    const key = scopeKey(scope)
    const state = this.scopes.get(key)
    const active = state?.active
    // Preserve an uncommitted first unit (or its generation reservation). A cue
    // cannot replace it or advance until that exact outbound is acknowledged.
    if (isStatefulContinuationCue(questionText) && active === undefined &&
        (state?.pending?.operation === 'START' || state?.inFlight !== undefined)) {
      return { ...base, kind: 'BUSY' }
    }
    if (isStatefulContinuationCue(questionText) && active !== undefined) {
      if (active.committedUnit >= CONTINUATION_MAX_UNITS) {
        this.event('MAX_UNIT', state!, 'MAX_UNITS', requestMessageId)
        this.clear(scope)
        return { ...base, kind: 'MAX_UNIT' }
      }
      if (state?.inFlight !== undefined || state?.pending !== undefined) return { ...base, kind: 'BUSY' }
      state!.inFlight = { requestMessageId, token: base.token, startedAt: this.now() }
      return { ...base, kind: 'CONTINUE', sessionId: active.sessionId,
        unit: active.committedUnit + 1, anchorRequestText: active.anchorRequestText }
    }
    // A cue with no session or outstanding generation keeps the ordinary
    // semantic path. A non-cue invalidates the old task, including a pending START.
    this.clear(scope)
    this.makeRoom()
    this.scopes.set(key, { inFlight: { requestMessageId, token: base.token, startedAt: this.now() } })
    return { ...base, kind: 'NORMAL' }
  }

  public stageStart(
    turn: ContinuationRequest, anchorRequestText: string,
    boundaryType: ContinuationBoundaryType, outboundId: string,
  ): boolean {
    this.prune()
    const state = this.currentState(turn)
    if (turn.kind !== 'NORMAL' || state === undefined) return false
    this.event('CANDIDATE', state, 'BOUNDARY', turn.requestMessageId, boundaryType)
    // A bare cue still receives ordinary semantic Chat on MISS, but cannot seed
    // a new long task or reset MAX_UNITS without a new canonical task anchor.
    if (isStatefulContinuationCue(anchorRequestText)) {
      this.event('CANDIDATE', state, 'NO_TASK_ANCHOR', turn.requestMessageId, boundaryType)
      return false
    }
    if (anchorRequestText.length > CONTINUATION_ANCHOR_MAX_CHARS || anchorRequestText.trim().length === 0) {
      this.event('CANDIDATE', state, 'ANCHOR_TOO_LONG', turn.requestMessageId, boundaryType)
      return false
    }
    const now = this.now()
    const session: ContinuationSession = {
      groupConversationId: turn.groupConversationId, requesterId: turn.requesterId,
      sessionId: randomUUID(), anchorRequestMessageId: turn.requestMessageId,
      anchorRequestText, committedUnit: 1, createdAt: now, updatedAt: now,
      sourceBoundaryType: boundaryType,
    }
    state.pending = { requestMessageId: turn.requestMessageId, outboundId, stagedAt: now, session, operation: 'START' }
    this.event('STAGE_START', state, 'BOUNDARY', turn.requestMessageId, boundaryType)
    return true
  }

  public stageAdvance(turn: ContinuationRequest, outboundId: string): boolean {
    this.prune()
    const state = this.currentState(turn)
    if (turn.kind !== 'CONTINUE' || state?.active?.sessionId !== turn.sessionId ||
        state.active.committedUnit + 1 !== turn.unit || turn.unit > CONTINUATION_MAX_UNITS) return false
    state.pending = { requestMessageId: turn.requestMessageId, outboundId, stagedAt: this.now(),
      session: { ...state.active, committedUnit: turn.unit }, operation: 'ADVANCE' }
    this.event('STAGE_ADVANCE', state, 'BOUNDARY', turn.requestMessageId)
    return true
  }

  /** Called only after the outbound authority accepted this exact SENT ACK. */
  public commitSent(requestMessageId: string, outboundId: string): boolean {
    this.prune()
    for (const state of this.scopes.values()) {
      const pending = state.pending
      if (pending?.requestMessageId !== requestMessageId || pending.outboundId !== outboundId) continue
      const now = this.now()
      state.active = { ...pending.session, updatedAt: now,
        ...(pending.operation === 'START' ? { createdAt: now } : {}) }
      delete state.pending
      delete state.inFlight
      this.event(pending.operation === 'START' ? 'COMMIT_START' : 'COMMIT_ADVANCE', state, 'SENT', requestMessageId)
      return true
    }
    return false
  }

  public discardFailed(requestMessageId: string, outboundId: string): boolean {
    this.prune()
    for (const [key, state] of this.scopes) {
      if (state.pending?.requestMessageId !== requestMessageId || state.pending.outboundId !== outboundId) continue
      delete state.pending
      delete state.inFlight
      this.event('DISCARD', state, 'FAILED', requestMessageId)
      if (state.active === undefined) this.scopes.delete(key)
      return true
    }
    return false
  }

  /** Generation failures and deterministic paths release only their own reservation. */
  public releaseRequest(requestMessageId: string, discardPending = false): void {
    for (const [key, state] of this.scopes) {
      if (state.inFlight?.requestMessageId !== requestMessageId) continue
      if (state.pending !== undefined && !discardPending) continue
      if (discardPending) delete state.pending
      delete state.inFlight
      if (state.active === undefined) this.scopes.delete(key)
    }
  }

  public clear(scope: ContinuationScope): void {
    const key = scopeKey(scope)
    const state = this.scopes.get(key)
    if (state === undefined) return
    this.scopes.delete(key)
    this.event('CLEAR', state, 'NEW_TOPIC')
  }

  public prune(): void {
    const now = this.now()
    for (const [key, state] of this.scopes) {
      if (state.active !== undefined && now - state.active.updatedAt >= CONTINUATION_SESSION_TTL_MS) {
        this.scopes.delete(key)
        this.event('EXPIRE', state, 'TTL')
        continue
      }
      if ((state.pending !== undefined && now - state.pending.stagedAt >= DEFAULT_PENDING_OUTBOUND_TTL_MS) ||
          (state.pending === undefined && state.inFlight !== undefined &&
            now - state.inFlight.startedAt >= DEFAULT_PENDING_OUTBOUND_TTL_MS)) {
        delete state.pending
        delete state.inFlight
        this.event('EXPIRE', state, 'TTL')
      }
      if (state.active === undefined && state.pending === undefined && state.inFlight === undefined) this.scopes.delete(key)
    }
  }

  public counts(): { scopes: number; active: number; pending: number; inFlight: number } {
    this.prune()
    const states = [...this.scopes.values()]
    return { scopes: states.length, active: states.filter((s) => s.active !== undefined).length,
      pending: states.filter((s) => s.pending !== undefined).length,
      inFlight: states.filter((s) => s.inFlight !== undefined).length }
  }

  private currentState(turn: ContinuationRequest): ScopeState | undefined {
    const state = this.scopes.get(scopeKey(turn))
    return state?.inFlight?.requestMessageId === turn.requestMessageId && state.inFlight.token === turn.token &&
      state.pending === undefined ? state : undefined
  }

  private makeRoom(): void {
    if (this.scopes.size < CONTINUATION_MAX_SESSIONS) return
    const oldestKey = this.scopes.keys().next().value
    if (oldestKey === undefined) return
    const state = this.scopes.get(oldestKey)!
    this.scopes.delete(oldestKey)
    this.event('EXPIRE', state, 'CAPACITY')
  }

  private event(
    operation: ContinuationDiagnostic['operation'], state: ScopeState,
    reason: ContinuationDiagnostic['reason'], requestMessageId?: string,
    boundaryType?: ContinuationBoundaryType,
  ): void {
    try {
      this.diagnose?.({ operation, scopeClass: 'GROUP_REQUESTER',
        unit: state.pending?.session.committedUnit ?? state.active?.committedUnit ?? 0,
        active: state.active !== undefined, pending: state.pending !== undefined,
        result: reason === 'ANCHOR_TOO_LONG' || reason === 'NO_TASK_ANCHOR' ? 'SKIP' : 'PASS', reason,
        boundaryType: boundaryType ?? state.active?.sourceBoundaryType ?? 'NONE' }, requestMessageId)
    } catch {
      // Diagnostics must never alter delivery ACK acceptance or context commits.
    }
  }
}

function scopeKey(scope: ContinuationScope): string {
  return `${scope.groupConversationId.length}:${scope.groupConversationId}${scope.requesterId.length}:${scope.requesterId}`
}
