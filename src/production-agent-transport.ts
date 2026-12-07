import { createServer, type Server, type Socket } from 'node:net'
import { config } from './config.js'
import { RequestDeadline, withRequestDeadline } from './request-deadline.js'
import { IMAGE_INTENT_REQUEST, IMAGE_INTENT_DECISION, parseImageIntentRequest, parseImageIntentDecision,
  type ImageIntentHandler, type ImageIntentRequest, type ImageIntentResponse } from './image-intent-planner.js'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  runRawAgentPipeline,
  runRawMediaAgentPipeline,
  runRawPassiveContextPipeline,
  type AgentExecutor,
  type AgentPipelineResult,
  type OwnerAliasWakeContext,
  type OutboundCommand,
  type PassivePipelineResult,
} from './agent-adapter.js'
import {
  OUTBOUND_DELIVERY_ACK_KIND,
  sha256Utf8,
  type OutboundDeliveryAck,
  type DeliveryAckResult,
  type DeliveryAckRejectReason,
} from './outbound-delivery.js'
import { PASSIVE_CONTEXT_KIND, type RawHookMessage } from './message-contract.js'
import { MEDIA_INBOUND_KIND, MAX_INBOUND_FRAME_BYTES } from './agent-image-input.js'
import {
  OWNER_CHAT_REQUEST_KIND,
  OWNER_CHAT_RESPONSE_KIND,
  parseOwnerChatEnvelope,
  type OwnerChatResponse,
  type ParsedOwnerChatEnvelope,
} from './owner-chat-contract.js'
import { detectOwnerAliasWake } from './owner-alias-wake.js'
import {
  identityToken,
  logRequesterIdentity,
  messageIdToken,
  observeRawInbound,
  type RequesterIdentityFields,
} from './identity-observer.js'
import {
  PersistentRuntimeLog,
  PersistentRuntimeLogSink,
  emitDiagnostic,
} from './persistent-runtime-log.js'

/**
 * Retention mode of the in-process transport summary.
 *
 * `FULL` keeps one entry per processed active or passive event, which is what an
 * offline assertion run and an explicit `summaryPath` export need. `DISABLED`
 * keeps nothing: a long-lived transport with no reader must not retain a history
 * that grows with every event.
 */
export type ProductionTransportSummaryCollection = 'FULL' | 'DISABLED'

export interface ProductionAgentTransportOptions {
  pipeName: string
  agent: AgentExecutor
  imageIntentHandler?: ImageIntentHandler
  ownerChatHandler?: NonNullable<AgentExecutor['ownerChatHandler']>
  summaryPath?: string
  maxMessages?: number
  invalidOutboundMessageId?: string
  /** Persistent runtime log mirror. Defaults to a no-op sink when absent. */
  persistentLog?: PersistentRuntimeLog
  /**
   * Summary retention for this transport. Defaults to `FULL`, which preserves the
   * behaviour of direct construction in tests and of an explicit summary export.
   * A long-lived production receiver sets `DISABLED` when it has neither a
   * summary output nor a bounded run.
   */
  summaryCollection?: ProductionTransportSummaryCollection
}

export interface ProductionTransportSummaryEntry {
  messageId: string
  status: AgentPipelineResult['status'] | PassivePipelineResult['status']
  agentCalled: boolean
  outboundGenerated: boolean
  conversationType?: OutboundCommand['conversationType']
  conversationId?: string
  text?: string
  /** True for a passive ambient event. Such an entry never carries an outbound. */
  passiveContext?: boolean
}

/**
 * Two envelope kinds, two authorities.
 *
 * `INBOUND_MESSAGE` is the active request the runtime admitted. The additive
 * `PASSIVE_CONTEXT_ONLY` kind is group ambience: it never enters active
 * admission or returns a direct reply. A deterministic alias may schedule a
 * separate group-level proactive wake after capture; an older Agent that does
 * not know the kind rejects it instead of treating group chatter as requested.
 */
type InboundEnvelope =
  | ImageIntentRequest
  | ParsedOwnerChatEnvelope
  | { kind: 'INBOUND_MESSAGE'; message: RawHookMessage }
  | { kind: typeof MEDIA_INBOUND_KIND; message: RawHookMessage; media: unknown }
  | { kind: typeof PASSIVE_CONTEXT_KIND; message: RawHookMessage }
  | { kind: typeof PROACTIVE_OUTBOUND_POLL_KIND; pollId: string; supportsImages: boolean }
  | { kind: typeof OUTBOUND_DELIVERY_ACK_KIND; payload: OutboundDeliveryAck }

type AgentResponse =
  | ImageIntentResponse
  | { kind: 'NO_REPLY'; reason?: string }
  | { kind: 'ERROR'; code: string; message?: string }
  | { kind: 'CONTEXT_ACCEPTED' }
  | { kind: 'CONTEXT_NOT_ACCEPTED'; reason?: string }
  | { kind: 'NO_PROACTIVE_OUTBOUND' }
  | ({ kind: 'PROACTIVE_OUTBOUND_COMMAND' } & OutboundCommand)
  | { kind: 'DELIVERY_ACK_ACCEPTED'; reason: 'SENT_COMMITTED' | 'FAILED_DISCARDED' | 'DISPATCH_CONFIRMED' }
  | { kind: 'DELIVERY_ACK_REJECTED'; reason: DeliveryAckRejectReason }
  | OwnerChatResponse
  | ({ kind: 'OUTBOUND_COMMAND' } & OutboundCommand)

/**
 * Production Agent transport. It owns only the named-pipe protocol and
 * delegates normalization, mention policy, conversation keys, and Agent
 * execution to the existing adapter pipeline.
 */
export class ProductionAgentTransportServer {
  private readonly pipePath: string
  private readonly options: ProductionAgentTransportOptions
  private readonly sockets = new Set<Socket>()
  private readonly summary: ProductionTransportSummaryEntry[] = []
  /** False when no reader exists: the two collection points below then retain nothing. */
  private readonly collectsSummary: boolean
  private readonly persistentLog: PersistentRuntimeLog | null
  private readonly persistentSink: PersistentRuntimeLogSink | null
  private server: Server | undefined
  private stopTask: Promise<void> | undefined
  private messageCount = 0
  private stopping = false

  public constructor(options: ProductionAgentTransportOptions) {
    if (!options.pipeName.trim()) {
      throw new Error('pipeName is required')
    }
    if (options.maxMessages !== undefined && (!Number.isInteger(options.maxMessages) || options.maxMessages <= 0)) {
      throw new Error('maxMessages must be a positive integer')
    }
    const summaryCollection = options.summaryCollection ?? 'FULL'
    if (summaryCollection !== 'FULL' && summaryCollection !== 'DISABLED') {
      throw new Error('summaryCollection must be FULL or DISABLED')
    }
    if (summaryCollection === 'DISABLED' && options.summaryPath !== undefined) {
      // A summary export with nothing collected would write an empty file, so the
      // contradictory pair is refused instead of silently producing one.
      throw new Error('summaryPath requires summaryCollection FULL')
    }
    this.collectsSummary = summaryCollection === 'FULL'

    this.options = options
    this.persistentLog = options.persistentLog ?? null
    this.persistentSink = this.persistentLog
      ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-transport')
      : null
    this.pipePath = `\\\\.\\pipe\\${options.pipeName.trim()}`
  }

  public get endpoint(): string {
    return this.pipePath
  }

  public get isRunning(): boolean {
    return this.server !== undefined
  }

  /**
   * The retained summary. Empty for the whole lifetime of a transport constructed
   * with `summaryCollection: 'DISABLED'`; the array itself stays as the single
   * reader-facing view so `entries` needs no second shape.
   */
  public get entries(): readonly ProductionTransportSummaryEntry[] {
    return this.summary
  }

  public async start(): Promise<void> {
    if (this.server) {
      return
    }

    this.stopping = false
    this.stopTask = undefined
    const server = createServer((socket) => this.accept(socket))
    server.on('error', (error) => {
      console.error(`[PRODUCTION_AGENT_TRANSPORT_ERROR] ${error.message}`)
    })
    this.server = server

    await new Promise<void>((resolve, reject) => {
      const onListening = (): void => {
        server.off('error', onError)
        resolve()
      }
      const onError = (error: Error): void => {
        server.off('listening', onListening)
        reject(error)
      }
      server.once('listening', onListening)
      server.once('error', onError)
      server.listen(this.pipePath)
    })

    console.log(`[PRODUCTION_AGENT_TRANSPORT] lifecycle=STARTED endpoint=${this.pipePath}`)
    this.persistentSink?.writeStructured(
      'TRANSPORT_LIFECYCLE',
      { result: 'STARTED', phase: 'listen' },
      `endpoint=${this.pipePath}`,
    )
    this.persistentSink?.writeStructured(
      'TRANSPORT_SUMMARY_COLLECTION',
      {
        result: this.collectsSummary ? 'FULL' : 'DISABLED',
        bounded: this.options.maxMessages !== undefined,
      },
      `phase=listen summaryPath=${this.options.summaryPath !== undefined ? 'CONFIGURED' : 'ABSENT'}`,
    )
  }

  public async stop(): Promise<void> {
    if (this.stopping) {
      await this.stopTask
      return
    }
    this.stopping = true
    this.stopTask = this.stopCore()
    await this.stopTask
  }

  public async waitForStop(): Promise<void> {
    if (this.stopTask) {
      await this.stopTask
    }
  }

  private async stopCore(): Promise<void> {

    for (const socket of this.sockets) {
      socket.end()
    }

    const server = this.server
    this.server = undefined
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    }

    await this.writeSummary()
    this.persistentSink?.writeStructured(
      'TRANSPORT_LIFECYCLE',
      { result: 'STOPPED', phase: 'shutdown' },
      `endpoint=${this.pipePath} messageCount=${this.messageCount}`,
    )
    this.persistentLog?.flush()
    console.log('[PRODUCTION_AGENT_TRANSPORT] lifecycle=STOPPED')
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket)
    console.log('[PRODUCTION_AGENT_TRANSPORT] client=CONNECTED')
    this.persistentSink?.writeStructured(
      'TRANSPORT_CLIENT',
      { result: 'CONNECTED', phase: 'accept' },
    )
    let buffer = ''
    let bufferBytes = 0
    let queuedBytes = 0
    let rejected = false
    let processing = Promise.resolve()

    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      if (rejected) return
      let offset = 0
      while (offset < chunk.length) {
        const newline = chunk.indexOf('\n', offset)
        const end = newline === -1 ? chunk.length : newline
        const part = chunk.slice(offset, end)
        const bytes = Buffer.byteLength(part, 'utf8')
        if (bufferBytes + bytes > MAX_INBOUND_FRAME_BYTES || queuedBytes + bufferBytes + bytes > MAX_INBOUND_FRAME_BYTES) {
          rejected = true
          buffer = ''
          bufferBytes = 0
          console.log('[AGENT_MEDIA_FRAME] result=REJECTED reason=FRAME_LIMIT')
          socket.destroy()
          return
        }
        buffer += part
        bufferBytes += bytes
        offset = end + 1
        if (newline === -1) break
        const line = buffer
        const frameBytes = bufferBytes
        buffer = ''
        bufferBytes = 0
        const trimmed = line.trim()
        if (!trimmed) {
          continue
        }
        queuedBytes += frameBytes
        processing = processing
          .then(() => rejected || socket.destroyed ? undefined : this.processLine(socket, trimmed))
          .catch(() => {
            const message = 'PROCESS_LINE_FAILED'
            console.error(`[PRODUCTION_AGENT_TRANSPORT_ERROR] ${message}`)
            this.persistentSink?.writeStructured(
              'TRANSPORT_ERROR',
              { result: 'PROCESS_LINE_FAILED', phase: 'process-line', errorCode: 'PROCESS_LINE_FAILED' },
              message,
            )
          })
          .finally(() => { queuedBytes -= frameBytes })
      }
    })
    socket.on('close', () => {
      rejected = true
      buffer = ''
      bufferBytes = 0
      this.sockets.delete(socket)
      console.log('[PRODUCTION_AGENT_TRANSPORT] client=DISCONNECTED')
      this.persistentSink?.writeStructured(
        'TRANSPORT_CLIENT',
        { result: 'DISCONNECTED', phase: 'accept' },
      )
    })
    socket.on('error', (error) => {
      console.error(`[PRODUCTION_AGENT_SOCKET_ERROR] ${error.message}`)
      this.persistentSink?.writeStructured(
        'TRANSPORT_ERROR',
        { result: 'SOCKET_ERROR', phase: 'accept', errorCode: 'SOCKET_ERROR' },
        error.message,
      )
    })
  }

  private async processLine(socket: Socket, line: string): Promise<void> {
    let envelope: InboundEnvelope
    try {
      envelope = parseInboundEnvelope(JSON.parse(line) as unknown)
    } catch (error) {
      const message = 'Invalid inbound envelope'
      await this.writeResponse(socket, { kind: 'ERROR', code: 'INVALID_INBOUND', message }, 'NONE')
      this.persistentSink?.writeStructured(
        'INBOUND_INVALID',
        { result: 'INVALID_INBOUND', phase: 'parse', errorCode: 'INVALID_INBOUND' },
        message,
      )
      return
    }

    if (envelope.kind === IMAGE_INTENT_REQUEST) {
      const allowGeneration = envelope.allowGeneration === true && config.googleFlowImageEnabled
      const canView = config.imageSemanticAdmissionEnabled && config.imageAdmissionEnabled && !!config.openAiImageModel
      if ((!allowGeneration && (!canView || envelope.summary.observationCount === 0)) || !this.options.imageIntentHandler) {
        await this.writeResponse(socket, { kind: 'ERROR', code: 'IMAGE_INTENT_UNSUPPORTED' }, 'NONE')
        return
      }
      const controller = new AbortController()
      const cancel = () => controller.abort()
      socket.once('close', cancel)
      try {
        const budget = Math.min(config.imageIntentTimeoutMs, envelope.deadlineAtMs - Date.now())
        if (socket.destroyed || budget <= 0) throw new Error('IMAGE_INTENT_EXPIRED')
        const deadline = new RequestDeadline(budget)
        const request = {
          ...envelope,
          allowGeneration: allowGeneration ? true as const : undefined,
          summary: canView ? envelope.summary : {
            observationCount: 0, availableCount: 0, currentRequesterCount: 0, otherMemberCount: 0, uncertain: false,
          },
        }
        const decision = parseImageIntentDecision(await withRequestDeadline(deadline,
          () => this.options.imageIntentHandler!(request, controller.signal), controller.signal), allowGeneration)
        if (decision.action === 'REQUEST_IMAGE' && request.summary.observationCount === 0) throw new Error('NO_IMAGE_SNAPSHOT')
        if (!controller.signal.aborted) await this.writeResponse(socket, { kind: IMAGE_INTENT_DECISION,
          requestId: envelope.requestId, snapshotToken: envelope.snapshotToken, ...decision }, 'NONE')
      } catch {
        if (!controller.signal.aborted) await this.writeResponse(socket, { kind: 'ERROR', code: 'IMAGE_INTENT_FAILED' }, 'NONE')
      } finally {
        controller.abort()
        socket.removeListener('close', cancel)
      }
      return
    }

    if (envelope.kind === OWNER_CHAT_REQUEST_KIND) {
      await this.processOwnerChat(socket, envelope)
      return
    }

    if (envelope.kind === OUTBOUND_DELIVERY_ACK_KIND) {
      await this.processDeliveryAck(socket, envelope.payload)
      return
    }

    if (envelope.kind === PROACTIVE_OUTBOUND_POLL_KIND) {
      await this.processProactivePoll(socket, envelope.supportsImages)
      return
    }

    emitDiagnostic(
      console.log,
      this.persistentSink ?? undefined,
      'AGENT_DISPLAY_NAME',
      {
        stage: 'INGRESS',
        msgIdShort: this.messageIdToken(envelope.message.msgId),
        publicDisplayNamePresent:
          envelope.message.publicDisplayName !== undefined &&
          envelope.message.publicDisplayName !== null,
      },
    )

    this.messageCount += 1
    observeRawInbound(envelope.message)
    const identity = requesterIdentityFields(envelope.message)
    // Formal identity diagnostic: reports the wire decision (tokens only) before
    // the pipeline consumes it, so a fail-closed normalization is still visible.
    // Its return value is deliberately discarded — the observer stays a pure
    // observation and never feeds the pipeline.
    logRequesterIdentity(identity)

    if (envelope.kind === PASSIVE_CONTEXT_KIND) {
      await this.processPassiveContext(socket, envelope.message, identity)
      if (this.options.maxMessages !== undefined && this.messageCount >= this.options.maxMessages) {
        socket.end()
        await this.stop()
      }
      return
    }

    let result: AgentPipelineResult
    try {
      result = envelope.kind === MEDIA_INBOUND_KIND
        ? await runRawMediaAgentPipeline(envelope.message, envelope.media, this.options.agent)
        : await runRawAgentPipeline(envelope.message, this.options.agent)
    } catch {
      await this.writeResponse(socket, { kind: 'ERROR', code: 'INVALID_MEDIA', message: 'Media request rejected' }, this.messageIdToken(envelope.message.msgId))
      console.log('[AGENT_MEDIA] validation=REJECTED')
      return
    }
    if (this.collectsSummary) {
      this.summary.push(toSummaryEntry(envelope.message, result))
    }

    let response: AgentResponse
    if (this.options.invalidOutboundMessageId === envelope.message.msgId.toString()) {
      response = {
        kind: 'OUTBOUND_COMMAND',
        outboundId: `invalid-${envelope.message.msgId.toString()}`,
        requestMessageId: envelope.message.msgId.toString(),
        contentSha256: sha256Utf8(''),
        conversationType: 'DIRECT',
        conversationId: envelope.message.from,
        text: '',
      }
    } else {
      response = toAgentResponse(result)
    }

    // Cross-process correlation envelope. The conversation and requester tokens
    // are derived with `identityToken`, the same single tokenization rule the
    // observer and the C# UI use (senderToken is intentionally omitted: it is
    // identical to requesterToken for an admitted GROUP message and would only
    // duplicate a field). With a shared WECHAT_LOG_TOKEN_SALT the UI writes the
    // same values for the same inbound, which is what lets an operator follow
    // one message across Receive, RuntimePolicy, AgentBridge, Agent, Provider
    // and Outbound.
    this.persistentSink?.writeStructured(
      'INBOUND_DISPATCHED',
      {
        result: response.kind,
        phase: 'pipeline',
        conversationType: identity.conversationType,
        msgIdToken: this.messageIdToken(envelope.message.msgId),
        conversationToken: identityToken(identity.conversationId),
        requesterToken: identityToken(identity.requesterId),
      },
      `status=${result.status}`,
    )
    await this.writeResponse(socket, response, this.messageIdToken(envelope.message.msgId))
    if (this.options.maxMessages !== undefined && this.messageCount >= this.options.maxMessages) {
      socket.end()
      await this.stop()
    }
  }

  private async processOwnerChat(socket: Socket, envelope: ParsedOwnerChatEnvelope): Promise<void> {
    const controller = new AbortController()
    const cancel = (): void => controller.abort()
    socket.once('close', cancel)
    if (socket.destroyed) cancel()
    try {
      let response: OwnerChatResponse
      if ('errorCode' in envelope) {
        response = {
          kind: OWNER_CHAT_RESPONSE_KIND,
          requestId: envelope.requestId,
          status: 'ERROR',
          errorCode: envelope.errorCode,
        }
      } else if (!this.options.ownerChatHandler) {
        response = {
          kind: OWNER_CHAT_RESPONSE_KIND,
          requestId: envelope.requestId,
          status: 'ERROR',
          errorCode: 'UNAVAILABLE',
        }
      } else {
        try {
          const text = await this.options.ownerChatHandler.handle(envelope.request, controller.signal)
          if (typeof text !== 'string' || text.trim().length === 0) {
            throw new Error('Owner Chat returned an empty answer')
          }
          response = {
            kind: OWNER_CHAT_RESPONSE_KIND,
            requestId: envelope.requestId,
            status: 'OK',
            text,
          }
        } catch {
          response = {
            kind: OWNER_CHAT_RESPONSE_KIND,
            requestId: envelope.requestId,
            status: 'ERROR',
            errorCode: 'PROVIDER_ERROR',
          }
        }
      }
      if (!controller.signal.aborted) {
        await this.writeResponse(socket, response, this.messageIdToken(envelope.requestId || 'invalid-owner-chat-request'))
      }
    } finally {
      socket.removeListener('close', cancel)
    }
  }

  private async processDeliveryAck(socket: Socket, ack: OutboundDeliveryAck): Promise<void> {
    let result: DeliveryAckResult
    if (!this.options.agent.observeOutboundDelivery) {
      result = { accepted: false, reason: 'UNKNOWN_OUTBOUND' }
    } else {
      try {
        result = await this.options.agent.observeOutboundDelivery(ack)
      } catch {
        result = { accepted: false, reason: 'INVALID_ACK' }
      }
    }

    const response: AgentResponse = result.accepted
      ? { kind: 'DELIVERY_ACK_ACCEPTED', reason: result.reason }
      : { kind: 'DELIVERY_ACK_REJECTED', reason: result.reason }
    this.persistentSink?.writeStructured(
      'OUTBOUND_DELIVERY_ACK',
      {
        result: response.kind,
        status: ack.status,
        reason: result.accepted ? '' : result.reason,
      },
      `outboundToken=${this.persistentLog?.shortIdFor(ack.outboundId) ?? 'NONE'}`,
    )
    await this.writeResponse(socket, response, this.messageIdToken(ack.requestMessageId))
  }

  private async processProactivePoll(socket: Socket, supportsImages: boolean): Promise<void> {
    let command: OutboundCommand | null = null
    try {
      command = this.options.agent.pollProactiveOutbound?.(supportsImages) ?? null
    } catch {
      command = null
    }
    if (command === null) {
      await this.writeResponse(socket, { kind: 'NO_PROACTIVE_OUTBOUND' }, 'NONE')
      return
    }
    this.persistentSink?.writeStructured(
      'PROACTIVE_POLL',
      { result: 'COMMAND' },
      `outboundToken=${this.persistentLog?.shortIdFor(command.outboundId) ?? 'NONE'}`,
    )
    await this.writeResponse(socket, { kind: 'PROACTIVE_OUTBOUND_COMMAND', ...command }, this.messageIdToken(command.requestMessageId))
  }

  /**
 * One passive ambient event. Most remain ambience-only; a deterministic Owner
 * alias match is promoted after capture into one conversational wake.
   *
   * Structurally separate from the active path: it never consults
   * `invalidOutboundMessageId`. A non-alias event never reaches
   * `toAgentResponse` and has no response shape that carries an outbound
   * command. Alias promotion is explicit and still begins with the ambience
   * capture, so delivery and model invocation remain separable facts.
   */
  private async processPassiveContext(
    socket: Socket,
    raw: RawHookMessage,
    identity: RequesterIdentityFields,
  ): Promise<void> {
    const result = await runRawPassiveContextPipeline(raw, this.options.agent)
    if (result.status === 'PASSIVE_CONTEXT') {
      const match = detectOwnerAliasWake(result.context.text)
      if (match !== null && this.options.agent.handleOwnerAliasWake !== undefined) {
        const wakeContext: OwnerAliasWakeContext = {
          ...result.context,
          matchedAliasClass: match.matchedAliasClass,
        }
        try {
          // The C# passive response deadline is 30s while the Node request
          // deadline is 50s, so generation is detached from this
          // CONTEXT_ACCEPTED response. Attach the catch immediately so a
          // provider rejection cannot become an unhandled rejection.
          void Promise.resolve(this.options.agent.handleOwnerAliasWake(wakeContext)).catch(() => {
            this.logPassiveAliasWakeFailure(match.matchedAliasClass)
          })
        } catch {
          this.logPassiveAliasWakeFailure(match.matchedAliasClass)
        }
      }
    }
    if (this.collectsSummary) {
      const entry: ProductionTransportSummaryEntry = {
        messageId: raw.msgId.toString(),
        status: result.status,
        agentCalled: false,
        outboundGenerated: false,
        passiveContext: true,
      }
      this.summary.push(entry)
    }

    const response: AgentResponse = result.status === 'PASSIVE_CONTEXT'
      ? { kind: 'CONTEXT_ACCEPTED' }
      : { kind: 'CONTEXT_NOT_ACCEPTED', reason: passiveDropReason(result) }

    this.persistentSink?.writeStructured(
      'INBOUND_DISPATCHED',
      {
        result: response.kind,
        phase: 'passive-context',
        conversationType: identity.conversationType,
        msgIdToken: this.messageIdToken(raw.msgId),
        conversationToken: identityToken(identity.conversationId),
        requesterToken: identityToken(identity.requesterId),
      },
      `status=${result.status} agentInvoked=false outbound=false`,
    )
    await this.writeResponse(socket, response, this.messageIdToken(raw.msgId))
  }

  private logPassiveAliasWakeFailure(matchedAliasClass: OwnerAliasWakeContext['matchedAliasClass']): void {
    this.persistentSink?.writeStructured(
      'GROUP_WAKE',
      {
        reason: 'GENERATION_FAILED',
        matchedAliasClass,
        conversationType: 'GROUP',
        cooldownAllowed: true,
        providerInvoked: true,
        result: 'FAIL',
      },
      'phase=background-scheduling',
    )
    console.log(
      `[GROUP_WAKE] reason=GENERATION_FAILED matchedAliasClass=${matchedAliasClass} ` +
      'conversationType=GROUP cooldownAllowed=true providerInvoked=true result=FAIL',
    )
  }

  private async writeSummary(): Promise<void> {
    if (!this.options.summaryPath) {
      return
    }

    const path = this.options.summaryPath
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, `${JSON.stringify({ endpoint: this.pipePath, entries: this.summary }, null, 2)}\n`, 'utf8')
  }

  private messageIdToken(messageId: string | number): string {
    return this.persistentLog?.messageIdTokenFor(messageId) ?? messageIdToken(messageId)
  }

  private async writeResponse(socket: Socket, response: AgentResponse, msgIdToken: string): Promise<void> {
    const startedAt = Date.now()
    try {
      await new Promise<void>((resolve, reject) => {
        socket.write(`${JSON.stringify(response)}\n`, 'utf8', (error?: Error | null) => {
          if (error) reject(error)
          else resolve()
        })
      })
      const fields = {
        result: 'PASS',
        reason: 'NONE',
        responseKind: response.kind,
        latencyMs: Date.now() - startedAt,
        msgIdToken,
      }
      this.persistentSink?.writeStructured('TRANSPORT_RESPONSE_WRITE', fields)
      console.log(
        `[TRANSPORT_RESPONSE_WRITE] result=${fields.result} reason=${fields.reason} ` +
        `responseKind=${fields.responseKind} latencyMs=${fields.latencyMs} msgIdToken=${fields.msgIdToken}`,
      )
    } catch (error) {
      const reason = socket.destroyed || socket.writableEnded
        ? 'SOCKET_ENDED'
        : error instanceof Error
          ? 'SOCKET_ERROR'
          : 'UNKNOWN'
      const fields = {
        result: 'FAIL',
        reason,
        responseKind: response.kind,
        latencyMs: Date.now() - startedAt,
        msgIdToken,
      }
      this.persistentSink?.writeStructured('TRANSPORT_RESPONSE_WRITE', fields)
      console.log(
        `[TRANSPORT_RESPONSE_WRITE] result=${fields.result} reason=${fields.reason} ` +
        `responseKind=${fields.responseKind} latencyMs=${fields.latencyMs} msgIdToken=${fields.msgIdToken}`,
      )
      const detail = error instanceof Error ? error.message : String(error)
      console.error(`[PRODUCTION_AGENT_TRANSPORT_ERROR] response write failed: ${detail}`)
    }
  }
}

function parseInboundEnvelope(value: unknown): InboundEnvelope {
  if (!isRecord(value)) {
    throw new Error('Inbound kind is invalid')
  }
  const kind = value.kind
  if (kind === IMAGE_INTENT_REQUEST) return parseImageIntentRequest(value)
  if (kind !== MEDIA_INBOUND_KIND && ('media' in value || (isRecord(value.message) && 'media' in value.message))) {
    throw new Error('Media requires its own envelope')
  }
  if (kind === OWNER_CHAT_REQUEST_KIND) {
    return parseOwnerChatEnvelope(value)
  }
  if (kind === PROACTIVE_OUTBOUND_POLL_KIND) {
    if (typeof value.pollId !== 'string' || value.pollId.trim().length === 0 || value.pollId.length > 128) {
      throw new Error('Proactive poll id is invalid')
    }
    return { kind, pollId: value.pollId, supportsImages: value.supportsImages === true }
  }
  if (kind === OUTBOUND_DELIVERY_ACK_KIND) {
    if (!isRecord(value.payload)) {
      throw new Error('Delivery ACK payload is missing')
    }
    const payload = value.payload
    if (typeof payload.outboundId !== 'string' || payload.outboundId.trim().length === 0 ||
        typeof payload.requestMessageId !== 'string' || payload.requestMessageId.trim().length === 0 ||
        (payload.status !== 'SENT' && payload.status !== 'FAILED' && payload.status !== 'DISPATCHED') ||
        typeof payload.contentSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(payload.contentSha256) ||
        typeof payload.errorCode !== 'string' || payload.errorCode.length > 128 ||
        (payload.retryAfterSeconds !== undefined && (typeof payload.retryAfterSeconds !== 'number' ||
          !Number.isInteger(payload.retryAfterSeconds) || payload.retryAfterSeconds < 1 || payload.retryAfterSeconds > 3600))) {
      throw new Error('Delivery ACK fields are invalid')
    }
    return {
      kind,
      payload: {
        outboundId: payload.outboundId,
        requestMessageId: payload.requestMessageId,
        status: payload.status,
        contentSha256: payload.contentSha256,
        errorCode: payload.errorCode,
        ...(payload.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: payload.retryAfterSeconds as number }),
      },
    }
  }
  if (kind !== 'INBOUND_MESSAGE' && kind !== PASSIVE_CONTEXT_KIND && kind !== MEDIA_INBOUND_KIND) {
    throw new Error('Inbound kind is invalid')
  }
  if (!isRecord(value.message)) {
    throw new Error('Inbound message is missing')
  }

  const raw = value.message
  if (!isStringOrNumber(raw.msgId) || typeof raw.type !== 'number' || !Number.isFinite(raw.type) ||
      typeof raw.timestamp !== 'number' || !Number.isFinite(raw.timestamp) ||
      typeof raw.from !== 'string' || typeof raw.wxid !== 'string' ||
      typeof raw.content !== 'string' || typeof raw.signature !== 'string') {
    throw new Error('Inbound message fields are invalid')
  }
  if (raw.senderName !== undefined && raw.senderName !== null && typeof raw.senderName !== 'string') {
    throw new Error('Inbound senderName is invalid')
  }
  if (raw.publicDisplayName !== undefined && raw.publicDisplayName !== null && typeof raw.publicDisplayName !== 'string') {
    throw new Error('Inbound publicDisplayName is invalid')
  }
  if (raw.isMentioned !== undefined && raw.isMentioned !== null && typeof raw.isMentioned !== 'boolean') {
    throw new Error('Inbound isMentioned is invalid')
  }
  for (const name of WIRE_IDENTITY_FIELDS) {
    const field = raw[name]
    if (field !== undefined && field !== null && typeof field !== 'string') {
      throw new Error(`Inbound ${name} is invalid`)
    }
  }
  if (raw.ownerConfigured !== undefined && raw.ownerConfigured !== null && typeof raw.ownerConfigured !== 'boolean') {
    throw new Error('Inbound ownerConfigured is invalid')
  }

  if (kind === MEDIA_INBOUND_KIND) {
    if (!('media' in value) || 'media' in raw || Object.keys(value).some((key) => !['kind', 'message', 'media'].includes(key))) {
      throw new Error('Invalid media envelope')
    }
    return { kind, message: raw as unknown as RawHookMessage, media: value.media }
  }
  return { kind, message: raw as unknown as RawHookMessage }
}

/**
 * Why a passive event was not captured. A closed set of enum-like codes: the
 * operator needs to know that ambience was lost, and the reason must never be the
 * message body, a conversation id or a sender id.
 */
function passiveDropReason(result: PassivePipelineResult): string {
  switch (result.status) {
    case 'INVALID':
    case 'UNSUPPORTED':
      return result.normalization.reason
    case 'PASSIVE_CONTEXT_UNSUPPORTED':
      return 'PASSIVE_CONTEXT_SINK_UNSUPPORTED'
    case 'PASSIVE_CONTEXT_ERROR':
      return 'PASSIVE_CONTEXT_APPEND_FAILED'
    default:
      return 'PASSIVE_CONTEXT_NOT_CAPTURED'
  }
}

/** Runtime identity decision fields carried by the C# wire contract. */
const WIRE_IDENTITY_FIELDS = [
  'conversationType',
  'conversationId',
  'senderId',
  'requesterId',
  'requesterSource',
  'requesterRole',
  'ownerDisplayName',
  'privateDispatchTargetConversationId',
] as const

const PROACTIVE_OUTBOUND_POLL_KIND = 'PROACTIVE_OUTBOUND_POLL' as const

function requesterIdentityFields(raw: RawHookMessage): RequesterIdentityFields {
  const conversationId = (raw.conversationId ?? '').trim() || raw.from.trim()
  const wireType = (raw.conversationType ?? '').trim().toUpperCase()

  return {
    conversationType: wireType === 'GROUP' || wireType === 'DIRECT'
      ? wireType
      : conversationId.endsWith('@chatroom') ? 'GROUP' : 'DIRECT',
    source: (raw.requesterSource ?? '').trim(),
    senderId: (raw.senderId ?? '').trim(),
    requesterId: (raw.requesterId ?? '').trim(),
    conversationId,
  }
}

function toAgentResponse(result: AgentPipelineResult): AgentResponse {
  if (result.status !== 'AGENT_RESULT') {
    return result.status === 'IGNORED'
      ? { kind: 'NO_REPLY', reason: result.policy.reason }
      : { kind: 'NO_REPLY', reason: result.normalization.reason }
  }
  if (result.agentResult.kind === 'ERROR') {
    return { kind: 'ERROR', code: 'AGENT_ERROR', message: 'Agent execution failed' }
  }
  if (result.outboundCommand) {
    return { kind: 'OUTBOUND_COMMAND', ...result.outboundCommand }
  }
  return { kind: 'NO_REPLY' }
}

function toSummaryEntry(raw: RawHookMessage, result: AgentPipelineResult): ProductionTransportSummaryEntry {
  const agentResult = result.status === 'AGENT_RESULT' ? result : undefined
  const entry: ProductionTransportSummaryEntry = {
    messageId: raw.msgId.toString(),
    status: result.status,
    agentCalled: agentResult !== undefined,
    outboundGenerated: agentResult?.outboundCommand !== null && agentResult?.outboundCommand !== undefined,
  }
  if (agentResult?.outboundCommand) {
    entry.conversationType = agentResult.outboundCommand.conversationType
    entry.conversationId = agentResult.outboundCommand.conversationId
    entry.text = agentResult.outboundCommand.text
  }
  return entry
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null
}

function isStringOrNumber(value: unknown): value is string | number {
  return (typeof value === 'string' && value.length > 0) ||
    (typeof value === 'number' && Number.isFinite(value))
}
