import type { OutboundDeliveryAck } from './outbound-delivery.js'

export const OWNER_DELIVERY_WAIT_MS = 8000
export const OWNER_DELIVERY_MAX_PENDING = 64

export type OwnerDispatchDelivery =
  | { status: 'UNKNOWN' }
  | { status: 'SENT' }
  | { status: 'DISPATCHED' }
  | { status: 'FAILED'; errorCode: 'SEND_RATE_LIMITED' | 'SEND_DISABLED' | 'SEND_CIRCUIT_OPEN' | 'SEND_FAILED'; retryAfterSeconds?: number }

/** Process-local completion for Owner dispatch and authorized group image tasks.
 * Registration follows enqueue in the same JS turn.
 * Only validated outbound-store settlements may complete a waiter; no ACK cache,
 * polling, persistence, provider work or resend is performed here.
 */
export class OwnerDispatchDeliveryTracker {
  private readonly pending = new Map<string, (result: OwnerDispatchDelivery) => void>()

  public constructor(
    private readonly timeoutMs = OWNER_DELIVERY_WAIT_MS,
    private readonly capacity = OWNER_DELIVERY_MAX_PENDING,
  ) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10_000 ||
        !Number.isInteger(capacity) || capacity < 1 || capacity > OWNER_DELIVERY_MAX_PENDING) {
      throw new Error('invalid Owner delivery bounds')
    }
  }

  public get size(): number { return this.pending.size }

  public wait(taskId: string, signal?: AbortSignal): Promise<OwnerDispatchDelivery> {
    if (!taskId || this.pending.has(taskId) || this.pending.size >= this.capacity || signal?.aborted) {
      return Promise.resolve({ status: 'UNKNOWN' })
    }
    return new Promise((resolve) => {
      const finish = (result: OwnerDispatchDelivery): void => {
        this.pending.delete(taskId)
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        resolve(result)
      }
      const cancel = (): void => finish({ status: 'UNKNOWN' })
      const timer = setTimeout(cancel, this.timeoutMs)
      this.pending.set(taskId, finish)
      signal?.addEventListener('abort', cancel, { once: true })
    })
  }

  /** Caller must first validate the ACK and the staged dispatch provenance. */
  public settle(ack: OutboundDeliveryAck, image = false): OwnerDispatchDelivery | undefined {
    if (!ack.requestMessageId.startsWith('proactive:')) return
    const finish = this.pending.get(ack.requestMessageId.slice('proactive:'.length))
    let delivery: OwnerDispatchDelivery
    if (ack.status !== 'FAILED') {
      delivery = { status: ack.status }
    } else if (image && ack.errorCode === 'NATIVE_TIMEOUT') {
      delivery = { status: 'UNKNOWN' }
    } else {
      const errorCode = ack.errorCode === 'SEND_RATE_LIMITED' || ack.errorCode === 'SEND_DISABLED' ||
        ack.errorCode === 'SEND_CIRCUIT_OPEN' ? ack.errorCode : 'SEND_FAILED'
      delivery = { status: 'FAILED', errorCode,
        ...(errorCode === 'SEND_RATE_LIMITED' && isSafeRetryAfterSeconds(ack.retryAfterSeconds)
          ? { retryAfterSeconds: ack.retryAfterSeconds } : {}),
      }
    }
    finish?.(delivery)
    return delivery
  }
}

export function isSafeRetryAfterSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 3600
}

export function ownerDispatchDeliveryText(groupName: string, delivery: OwnerDispatchDelivery, image = false): string {
  if (delivery.status === 'DISPATCHED') return `图片已交给微信派发，尚未确认「${groupName}」收到。`
  if (image && delivery.status === 'UNKNOWN') return `图片已加入「${groupName}」发送队列，派发结果暂未确认。`
  if (delivery.status === 'SENT') return `已发送到「${groupName}」。`
  if (delivery.status === 'UNKNOWN') return `已加入「${groupName}」发送队列，但暂未确认最终发送结果。`
  const reason = delivery.errorCode === 'SEND_RATE_LIMITED'
    ? isSafeRetryAfterSeconds(delivery.retryAfterSeconds)
      ? `发送过于频繁，请约 ${delivery.retryAfterSeconds} 秒后再试。` : '发送过于频繁，请稍后再试。'
    : delivery.errorCode === 'SEND_DISABLED' ? '发送已停用。'
      : delivery.errorCode === 'SEND_CIRCUIT_OPEN' ? '发送保护已触发，请稍后再试。' : '发送失败。'
  return `未发送到「${groupName}」：${reason}`
}
