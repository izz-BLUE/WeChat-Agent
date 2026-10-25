import { createHmac, randomBytes } from 'node:crypto'
import { appendFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { AgentRequest } from './agent-adapter.js'
import type { OutboundIdentity } from './outbound-delivery.js'
import { isGroupConversationId, SUPPORTED_QUOTED_TEXT_MESSAGE_TYPE, SUPPORTED_TEXT_MESSAGE_TYPE } from './message-contract.js'
import type { DiagnosticFields } from './persistent-runtime-log.js'

export interface InteractionCorpusRecordV1 {
  schema_version: 1
  interaction_id: string
  scope_id: string
  timestamp: string
  trigger: 'mention'
  user_message: string
  assistant_reply: string | null
  generation_status: 'success' | 'failed'
  delivery_status: 'ack' | 'failed' | 'unknown'
  quality_eligible: boolean
  model: string | null
  web_search_used: boolean | null
  memory_used: boolean | null
  latency_ms: number
  message_id_hash: string
  error_code: string | null
}

export interface CorpusTurn {
  groupId: string
  requesterId: string
  messageId: string
  timestamp: number
  userMessage: string
  startedAt: number
  model: string | null
  webSearchUsed: boolean | null
  memoryUsed: boolean | null
}

export function resolveInteractionCorpusDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.WECHAT_INTERACTION_CORPUS_DIR?.trim()
    ? resolve(env.WECHAT_INTERACTION_CORPUS_DIR.trim())
    : process.platform === 'win32'
      ? join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'WeChat-Agent', 'interaction-corpus')
      : join(homedir(), '.wechat-agent', 'interaction-corpus')
}

/** Lightweight credential redaction; ordinary names and numbers remain intact. */
export function redactCorpusSecrets(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu, '[REDACTED_SECRET]')
    .replace(/\b(?:authorization|cookie|set-cookie)\s*:[^\r\n]*/giu, '[REDACTED_SECRET]')
    .replace(/\bBearer\s+[^\s,;"'<>]+/giu, '[REDACTED_SECRET]')
    .replace(/\bsk-[A-Za-z0-9_-]+/gu, '[REDACTED_SECRET]')
    .replace(/\b(?:api[_-]?key|password|passwd|access[_-]?token|refresh[_-]?token)\b["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&}]+)/giu, '[REDACTED_SECRET]')
}

export class InteractionCorpusCollector {
  private readonly salt: Promise<Buffer>
  private readonly queues = new Map<string, Promise<void>>()
  private readonly seen = new Map<string, Set<string>>()
  private readonly blocked = new Set<string>()
  private readonly pending = new Map<string, { turn: CorpusTurn; reply: string; expiresAt: number }>()

  public constructor(private readonly options: {
    root: string
    log?: (fields: DiagnosticFields) => void
    /** Temporary-directory tests may inject append failures without touching production data. */
    append?: typeof appendFile
  }) {
    this.salt = this.loadSalt()
    void this.salt.catch(() => this.log({ write: 'FAIL', errorCode: 'CORPUS_INIT_FAILED' }))
    this.log({ enabled: true })
  }

  public begin(request: AgentRequest, userMessage: string): CorpusTurn | undefined {
    // Only the production factory installs this collector. Identity is never inferred from text.
    if (request.conversationType !== 'GROUP' || request.mentionState !== 'MENTIONED' ||
        request.requesterSource !== 'Signature' ||
        ![SUPPORTED_TEXT_MESSAGE_TYPE, SUPPORTED_QUOTED_TEXT_MESSAGE_TYPE].includes(request.metadata.rawMessageType) ||
        !isGroupConversationId(request.conversationId) || request.senderId !== request.requesterId ||
        request.requesterId === request.conversationId ||
        !request.messageId.trim() || !request.requesterId.trim() || !request.conversationId.trim() ||
        !Number.isFinite(request.timestamp)) return undefined
    return {
      groupId: request.conversationId, requesterId: request.requesterId,
      messageId: request.messageId, timestamp: request.timestamp, userMessage,
      startedAt: Date.now(), model: null, webSearchUsed: null, memoryUsed: null,
    }
  }

  public generated(turn: CorpusTurn, reply: string, identity: OutboundIdentity): void {
    const now = Date.now()
    for (const [id, pending] of this.pending) {
      if (pending.expiresAt <= now) this.pending.delete(id)
    }
    while (this.pending.size >= 256) this.pending.delete(this.pending.keys().next().value!)
    this.pending.set(identity.outboundId, { turn, reply, expiresAt: now + 5 * 60_000 })
  }

  /** Called only AFTER PendingOutboundReplyStore has accepted the terminal ACK. */
  public delivered(outboundId: string, status: 'SENT' | 'FAILED'): void {
    const pending = this.pending.get(outboundId)
    if (!pending) return
    this.pending.delete(outboundId)
    this.submit(pending.turn, pending.reply, status === 'SENT' ? 'ack' : 'failed',
      status === 'SENT' ? null : 'OUTBOUND_FAILED')
  }

  public failed(turn: CorpusTurn): void {
    this.submit(turn, null, 'unknown', 'GENERATION_FAILED')
  }

  /** Offline verification/shutdown seam; foreground chat and ACK never await disk. */
  public async flush(): Promise<void> {
    await this.salt.catch(() => {})
    while (this.queues.size) await Promise.all(this.queues.values())
  }

  private submit(turn: CorpusTurn, reply: string | null,
    delivery: InteractionCorpusRecordV1['delivery_status'], errorCode: string | null): void {
    // Queue by the exact identity tuple in memory; only HMACs are used on disk.
    const key = JSON.stringify([turn.groupId, turn.requesterId])
    const latencyMs = Math.max(0, Date.now() - turn.startedAt)
    const task = (this.queues.get(key) ?? Promise.resolve()).then(async () => {
      const salt = await this.salt
      const hmac = (value: string): string => createHmac('sha256', salt).update(value, 'utf8').digest('hex')
      const scope = hmac(`${turn.groupId}\0${turn.requesterId}`)
      if (this.blocked.has(scope)) return
      const id = hmac(`interaction\0${scope}\0${turn.messageId}`)
      const directory = join(this.options.root, 'v1', scope)
      let seen = this.seen.get(scope)
      if (!seen) {
        seen = new Set<string>()
        await mkdir(directory, { recursive: true, mode: 0o700 })
        for (const file of await readdir(directory)) {
          if (!/^\d{4}-\d{2}\.jsonl$/u.test(file)) continue
          const data = await readFile(join(directory, file), 'utf8')
          // Fail closed on torn/invalid data; never append into a partial line.
          if (data && !data.endsWith('\n')) throw new Error('INVALID_CORPUS')
          for (const line of data.split('\n').filter(Boolean)) {
            const record = JSON.parse(line) as InteractionCorpusRecordV1
            if (!isCorpusRecord(record) || record.scope_id !== scope) throw new Error('INVALID_CORPUS')
            seen.add(record.interaction_id)
          }
        }
        this.seen.set(scope, seen)
      }
      if (seen.has(id)) return
      const redact = (text: string): string => {
        let value = text
        for (const raw of [turn.groupId, turn.requesterId].sort((a, b) => b.length - a.length)) {
          value = value.split(raw).join('[REDACTED_ID]')
        }
        return redactCorpusSecrets(value)
      }
      const timestamp = new Date(turn.timestamp).toISOString()
      const record: InteractionCorpusRecordV1 = {
        schema_version: 1, interaction_id: id, scope_id: scope, timestamp, trigger: 'mention',
        user_message: redact(turn.userMessage), assistant_reply: reply === null ? null : redact(reply),
        generation_status: reply === null ? 'failed' : 'success', delivery_status: delivery,
        quality_eligible: reply !== null && delivery === 'ack',
        model: turn.model === null ? null : redact(turn.model),
        web_search_used: turn.webSearchUsed, memory_used: turn.memoryUsed,
        latency_ms: latencyMs,
        message_id_hash: hmac(`message\0${turn.messageId}`), error_code: errorCode,
      }
      try {
        await (this.options.append ?? appendFile)(join(directory, `${timestamp.slice(0, 7)}.jsonl`),
          `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 })
      } catch {
        this.blocked.add(scope)
        throw new Error('APPEND_FAILED')
      }
      seen.add(id)
      this.log({ write: 'PASS', scope: scope.slice(0, 8), status: delivery.toUpperCase() })
    }).catch(() => this.log({ write: 'FAIL', errorCode: 'CORPUS_IO_FAILED' }))
    this.queues.set(key, task)
    void task.then(() => { if (this.queues.get(key) === task) this.queues.delete(key) })
  }

  private async loadSalt(): Promise<Buffer> {
    await mkdir(this.options.root, { recursive: true, mode: 0o700 })
    const path = join(this.options.root, '.identity-salt')
    try {
      await writeFile(path, randomBytes(32), { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const salt = await readFile(path)
    if (salt.length !== 32) throw new Error('INVALID_SALT')
    return salt
  }

  private log(fields: DiagnosticFields): void {
    try { this.options.log?.(fields) } catch { /* Diagnostics cannot break chat. */ }
  }
}

export function isCorpusRecord(value: unknown): value is InteractionCorpusRecordV1 {
  if (!value || typeof value !== 'object') return false
  const r = value as InteractionCorpusRecordV1
  return r.schema_version === 1 && /^[a-f0-9]{64}$/u.test(r.interaction_id) &&
    /^[a-f0-9]{64}$/u.test(r.scope_id) && typeof r.timestamp === 'string' &&
    Number.isFinite(Date.parse(r.timestamp)) && r.trigger === 'mention' &&
    typeof r.user_message === 'string' &&
    (r.generation_status === 'success' ? typeof r.assistant_reply === 'string' :
      r.generation_status === 'failed' && r.assistant_reply === null) &&
    ['ack', 'failed', 'unknown'].includes(r.delivery_status) &&
    r.quality_eligible === (r.generation_status === 'success' && r.delivery_status === 'ack')
}
