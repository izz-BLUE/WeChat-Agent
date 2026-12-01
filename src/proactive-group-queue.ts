import { randomUUID } from 'node:crypto'
import { isGroupImageGrantId } from './message-contract.js'

export const DEFAULT_PROACTIVE_QUEUE_MAX_ENTRIES = 64
export const DEFAULT_PROACTIVE_QUEUE_TTL_MS = 60_000

/**
 * Why one polled outbound exists. The C# runtime resolves the send budget
 * from the declaration and, for a group image request, the original grant.
 *
 *  - AMBIENT_NAME_TRIGGERED_REPLY: a real GROUP message was present and the
 *    deterministic name trigger (`detectOwnerAliasWake`) matched it.
 *  - OWNER_COMMANDED_DISPATCH: the current Owner command directly caused a
 *    cross-conversation or dispatched send.
 *  - PROACTIVE_MESSAGE: no current user message directly triggered the send —
 *    genuinely autonomous speech. No producer exists today; the value is
 *    reserved.
 */
export const PROACTIVE_OUTBOUND_INTENTS = [
  'AMBIENT_NAME_TRIGGERED_REPLY',
  'OWNER_COMMANDED_DISPATCH',
  'GROUP_IMAGE_GENERATION',
  'PROACTIVE_MESSAGE',
] as const

export type ProactiveOutboundIntent = (typeof PROACTIVE_OUTBOUND_INTENTS)[number]

export const AMBIENT_NAME_TRIGGERED_REPLY: ProactiveOutboundIntent = 'AMBIENT_NAME_TRIGGERED_REPLY'
export const OWNER_COMMANDED_DISPATCH: ProactiveOutboundIntent = 'OWNER_COMMANDED_DISPATCH'
export const GROUP_IMAGE_GENERATION: ProactiveOutboundIntent = 'GROUP_IMAGE_GENERATION'
export const PROACTIVE_MESSAGE: ProactiveOutboundIntent = 'PROACTIVE_MESSAGE'

export function isNativeGroupImageRecipient(conversationId: string): boolean {
  return conversationId.length <= 255 && /^[A-Za-z0-9_-]+@chatroom$/u.test(conversationId)
}

export function isNativeLocalImagePath(imagePath: string): boolean {
  return imagePath.length <= 2046 && /^[A-Za-z]:[\\/][^\u0000-\u001f<>:"|?*]+\.(?:jpe?g|png)$/iu.test(imagePath)
}

export interface ProactiveGroupQueueItem {
  taskId: string
  conversationType: 'GROUP'
  conversationId: string
  text: string
  imagePath?: string
  groupImageGrantId?: string
  createdAt: number
  /** Declared send intent; stamped by the producer, never by the model. */
  intent: ProactiveOutboundIntent
}

export type ProactiveQueueEnqueueResult =
  | { accepted: true; item: ProactiveGroupQueueItem }
  | { accepted: false; reason: 'QUEUE_FULL' | 'INVALID_TASK' }

export interface ProactiveGroupQueueOptions {
  maxEntries?: number
  ttlMs?: number
  now?: () => number
  idFactory?: () => string
}

interface StoredItem extends ProactiveGroupQueueItem {
  status: 'READY' | 'CLAIMED'
}

/** Process-local V1 queue. Claim removes readiness before any transport response. */
export class ProactiveGroupQueue {
  private readonly items = new Map<string, StoredItem>()
  private readonly ready: string[] = []
  private readonly maxEntries: number
  private readonly ttlMs: number
  private readonly clock: () => number
  private readonly idFactory: () => string

  public constructor(options: ProactiveGroupQueueOptions = {}) {
    this.maxEntries = positiveBound(options.maxEntries ?? DEFAULT_PROACTIVE_QUEUE_MAX_ENTRIES, 'maxEntries')
    this.ttlMs = positiveBound(options.ttlMs ?? DEFAULT_PROACTIVE_QUEUE_TTL_MS, 'ttlMs')
    this.clock = options.now ?? (() => Date.now())
    this.idFactory = options.idFactory ?? randomUUID
  }

  public get size(): number {
    this.pruneExpired()
    return this.items.size
  }

  public pruneExpired(): number {
    const now = this.clock()
    let expired = 0
    for (const [taskId, item] of this.items) {
      if (item.status === 'READY' && now - item.createdAt >= this.ttlMs) {
        this.items.delete(taskId)
        expired += 1
      }
    }
    return expired
  }

  public enqueue(input: Omit<ProactiveGroupQueueItem, 'taskId' | 'createdAt'> & Partial<Pick<ProactiveGroupQueueItem, 'createdAt'>>): ProactiveQueueEnqueueResult {
    this.pruneExpired()
    const groupImage = input.intent === GROUP_IMAGE_GENERATION
    if (groupImage ? !isGroupImageGrantId(input.groupImageGrantId) : input.groupImageGrantId !== undefined) {
      return { accepted: false, reason: 'INVALID_TASK' }
    }
    const validPayload = input.imagePath === undefined
      ? input.text.trim().length > 0
      : (groupImage || input.intent === OWNER_COMMANDED_DISPATCH) && input.text === '' && input.imagePath.trim().length > 0
    if (input.conversationType !== 'GROUP' || !input.conversationId.trim() || !validPayload) {
      return { accepted: false, reason: 'INVALID_TASK' }
    }
    if (!PROACTIVE_OUTBOUND_INTENTS.includes(input.intent)) {
      return { accepted: false, reason: 'INVALID_TASK' }
    }
    if (this.items.size >= this.maxEntries) {
      return { accepted: false, reason: 'QUEUE_FULL' }
    }

    let taskId = this.idFactory().trim()
    while (this.items.has(taskId) || !taskId) taskId = this.idFactory().trim()
    const item: ProactiveGroupQueueItem = {
      taskId,
      conversationType: 'GROUP',
      conversationId: input.conversationId,
      text: input.text,
      ...(input.imagePath === undefined ? {} : { imagePath: input.imagePath }),
      ...(input.groupImageGrantId === undefined ? {} : { groupImageGrantId: input.groupImageGrantId }),
      createdAt: input.createdAt ?? this.clock(),
      intent: input.intent,
    }
    this.items.set(taskId, { ...item, status: 'READY' })
    this.ready.push(taskId)
    return { accepted: true, item }
  }

  /** The first poll changes READY to CLAIMED; a later poll cannot see it. */
  public claimReady(supportsImages = false): ProactiveGroupQueueItem | null {
    this.pruneExpired()
    for (let index = 0; index < this.ready.length;) {
      const item = this.items.get(this.ready[index]!)
      if (item?.status === 'READY' && item.imagePath !== undefined && !supportsImages) {
        index += 1
        continue
      }
      this.ready.splice(index, 1)
      if (!item || item.status !== 'READY') continue
      item.status = 'CLAIMED'
      return { ...item }
    }
    return null
  }

  /** FINALIZED is terminal: remove it so it cannot ever be claimed again. */
  public finalize(taskId: string): boolean {
    const item = this.items.get(taskId)
    if (!item || item.status !== 'CLAIMED') return false
    this.items.delete(taskId)
    return true
  }
}

function positiveBound(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`)
  return value
}
