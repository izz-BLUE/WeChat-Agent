import { randomUUID } from 'node:crypto'
import {
  ChatService,
  REQUEST_DEADLINE_FALLBACK_REPLY,
  type ChatMentionFact,
  type ChatPromptMessage,
  type ChatReplyOutcome,
} from './chat.js'
import { OwnerChatHandler } from './owner-chat-handler.js'
import { OwnerDispatchDeliveryTracker } from './owner-dispatch-delivery.js'
import { GoogleFlowImageGenerator, type FlowCliFailureDiagnostics, type FlowGenerationError } from './google-flow-image-generator.js'
import {
  GeneratedGroupImageStore, generatedGroupImageReferencePath, readGeneratedGroupImage, type GeneratedGroupImageInput,
} from './generated-group-images.js'
import {
  generatedImageEditId, generatedImageReference, IMAGE_EDIT_PROMPT_SUFFIX, latestGeneratedImageVersions,
  IMAGE_PROMPT_RESOLUTION_PHASE, REQUIRED_RESOLVE_BUDGET_MS,
  refineGroupImagePrompt, requiresGroupImageContext, resolveContextualGroupImagePrompt,
  selectGeneratedImage, selectGeneratedImageForEdit, yeyeAppearanceForImagePrompt, type ContextualImagePromptFailure,
} from './group-image-creation.js'
import {
  OwnerChatGroupDispatchPlanner,
  type OwnerChatGroupDispatchPlannerLike,
} from './owner-chat-group-dispatch-planner.js'
import type { RetrievalQualityGateLike } from './retrieval-quality.js'
import { sanitizeFinalAnswer } from './final-answer.js'
import { decorateYeyeReplySignatureWithDiagnostics } from './chat-renderer.js'
import {
  ABSENT_BOT_MENTION_SPANS,
  ABSENT_USER_CONTENT_SPAN,
  canonicalUserText,
  canonicalVoiceUserText,
  describeUserText,
} from './canonical-user-text.js'
import { GroupContext, type GroupMessage } from './context.js'
import { ASSISTANT_LABEL, CURRENT_REQUESTER_LABEL, GroupAmbientContext, type AmbientLine } from './group-ambient-context.js'
import { getOwnerGroupParticipationContext } from './owner-chat-group-participation-context.js'
import {
  GroupConversationContextAssembler,
  stabilizeActiveAmbientLabels,
  type GroupConversationContext,
} from './group-conversation-context.js'
import { RequesterLocalContext } from './requester-local-context.js'
import {
  ContinuationSessionStore, CONTINUATION_MAX_UNIT_REPLY, CONTINUATION_BUSY_REPLY,
} from './continuation-session.js'
import {
  GroupTopicCapsuleCompactor,
  GroupTopicCapsuleStore,
  type TopicCapsuleStructuredCompletion,
} from './group-topic-capsule.js'
import { config, validateChatConfig } from './config.js'
import { InteractionCorpusCollector, type CorpusTurn } from './interaction-corpus.js'
import type {
  AgentExecutor,
  AgentPassiveContext,
  AgentRequest,
  OwnerAliasWakeContext,
  OutboundCommand,
} from './agent-adapter.js'
import {
  PendingOutboundReplyStore,
  type OutboundDeliveryAck,
  type OutboundIdentity,
  type DeliveryAckResult,
  sha256Utf8,
} from './outbound-delivery.js'
import { doubaoTtsFromEnvironment, type DoubaoTtsClient } from './doubao-tts.js'
import { encodeVoiceSilk } from './voice-silk.js'
import {
  isSpeakableReply, replySentences, selectSpokenSentences, spokenReplyText,
  VOICE_REPLY_CUE, VOICE_REPLY_INTENT_PROMPT, VOICE_SHORTEN_PROMPT,
} from './voice-reply.js'
import { ProductionAgentTransportServer } from './production-agent-transport.js'
import { MemoryExtractor } from './memory-extractor.js'
import { GROUP_SCOPE_KEYWORDS, isExplicitMemoryCommand, MemoryService } from './memory-service.js'
import { parseMemoryInspectionIntent, renderMemoryInspection, MEMORY_INSPECTION_PAGE_SIZE } from './memory-inspection.js'
import { parseRequesterPreferenceIntent } from './requester-preference-management.js'
import { MemoryStore } from './memory-store.js'
import { RestartContinuityStore } from './restart-continuity.js'
import { isInternalSpeakerLabel, SpeakerLabelRegistry } from './speaker-labels.js'
import { sanitizePublicDisplayName } from './public-display-name.js'
import { preferredAddressNameFromMemory } from './requester-profile.js'
import {
  TavilyWebSearchProvider,
  type WebPageDnsLookup,
  type WebPageFetchImplementation,
  type WebSearchProvider,
} from './web-search.js'
import {
  adaptSearchProvider,
  type SearchProvider,
} from './search-provider.js'
import { DegoogSearchProvider } from './providers/degoog-provider.js'
import { SearXNGSearchProvider } from './providers/searxng-provider.js'
import {
  WebSearchPlanner,
  type WebSearchPlannerLike,
} from './web-search-planner.js'
import {
  emitDiagnostic,
  PersistentRuntimeLog,
  PersistentRuntimeLogSink,
  type TokenCorrelationState,
} from './persistent-runtime-log.js'
import type { WebSearchShadowInput } from './web-search-router.js'
import {
  WebSearchExecutor,
  type SearchActiveContext,
  type WebSearchExecutionRequest,
  type WebSearchResolution,
} from './web-search-executor.js'
import { createRuntimeTimeFacts, type RuntimeClock, type RuntimeTimeFacts } from './runtime-time.js'
import { observeGroupStyle } from './group-style.js'
import { deriveGroupReplyPressure, observeConversationDynamics } from './conversation-dynamics.js'
import { deriveMemberInteractionProfile } from './member-interaction-profile.js'
import {
  isOwnerDispatchCandidate,
  type OwnerDispatchPlannerLike,
  OwnerDispatchPlanner,
} from './owner-dispatch-planner.js'
import {
  OwnerPrivateDispatchPlanner,
  formatOwnerPrivateDispatchProtocol,
  parseOwnerPrivateDispatchProtocol,
  type OwnerPrivateDispatchPlannerLike,
} from './owner-private-dispatch-planner.js'
import { isGroupConversationId, isVerifiedOwnerDirect, SUPPORTED_TEXT_MESSAGE_TYPE } from './message-contract.js'
import { isRequestDeadlineExceeded, RequestDeadline, withRequestDeadline } from './request-deadline.js'
import { ImageIntentPlanner, type ImageIntentRequest, type ImageIntentDecision } from './image-intent-planner.js'
import { identityToken, messageIdToken } from './identity-observer.js'
import type { AgentImageInput } from './agent-image-input.js'
import { createTrustedAssistantRuntimeFacts } from './assistant-identity.js'
import type { AssistantMessageOrigin } from './assistant-message-origin.js'
import { renderOwnerEscalationHint } from './owner-escalation.js'
import {
  DEFAULT_OWNER_ALIAS_WAKE_COOLDOWN_MS,
  OwnerAliasWakeGate,
} from './owner-alias-wake.js'
import {
  AMBIENT_NAME_TRIGGERED_REPLY,
  DEFAULT_PROACTIVE_QUEUE_MAX_ENTRIES,
  DEFAULT_PROACTIVE_QUEUE_TTL_MS,
  GROUP_IMAGE_GENERATION,
  isNativeGroupImageRecipient,
  OWNER_COMMANDED_DISPATCH,
  ProactiveGroupQueue,
  type ProactiveOutboundIntent,
} from './proactive-group-queue.js'

function assistantOriginForIntent(intent: ProactiveOutboundIntent): AssistantMessageOrigin {
  switch (intent) {
    case AMBIENT_NAME_TRIGGERED_REPLY:
      return 'AMBIENT_NAME_TRIGGERED_REPLY'
    case OWNER_COMMANDED_DISPATCH:
      return 'OWNER_COMMANDED_DISPATCH'
    case GROUP_IMAGE_GENERATION:
      return 'GROUP_REPLY'
    case 'PROACTIVE_MESSAGE':
      return 'PROACTIVE_MESSAGE'
    default:
      throw new Error('unsupported proactive outbound intent')
  }
}

export const REQUEST_FAILURE_FALLBACK_REPLY = '这次没处理好，稍后再问我一次。'

function isAuthorizedOwnerGroupCommand(request: AgentRequest): boolean {
  return request.conversationType === 'GROUP' &&
    request.requesterRole === 'OWNER' &&
    request.mentionState === 'MENTIONED' &&
    request.botMentionSpans?.trust === 'VALID' &&
    request.botMentionSpans.spans.length > 0 &&
    request.userContentSpan?.trust === 'VALID'
}

const IMAGE_PROMPT_FAILURE_REPLIES: Record<ContextualImagePromptFailure['status'], string> = {
  TIMEOUT: '刚刚整理画图内容有点超时了，能再试一次吗？',
  INSUFFICIENT_CONTEXT: '想让我画谁或画什么？有想保留的细节也告诉我一下吧。',
  PROVIDER_ERROR: '刚刚没能整理好画图内容，稍后再试一下吧。',
}

function flowFailureReply(error: FlowGenerationError, edit: boolean, modelDisplayName = 'Nano Banana 3'): string {
  const action = edit ? '改图' : '生图'
  switch (error) {
    case 'PROFILE_BUSY': return `Flow 正在处理一张图，请稍后再发一条${action}请求。`
    case 'AUTH_REQUIRED': return `${action}失败，Google Flow 会话需要重新验证。`
    case 'MODEL_UNAVAILABLE': return `${action}失败，Google Flow 当前无法使用 ${modelDisplayName}。`
    case 'NETWORK_ERROR': return `${action}失败，连接 Google Flow 时出现网络错误。`
    case 'TIMEOUT': return `${action}超时，Flow 是否已生成尚未确认。`
    case 'GENERATION_RESULT_UNKNOWN':
      return `这次${action}请求已提交给 Google Flow，但返回了异常响应，目前无法确认最终生成结果。暂时不会自动重新提交，以免重复生成或产生额外计费。`
    case 'REFERENCE_UPLOAD_FAILED': return '参考图片上传到 Google Flow 失败，本次生成尚未开始。'
    case 'CONTENT_POLICY_REJECTED': return `Google Flow 明确拒绝了这次${action}请求，请检查请求内容是否符合生成规则。`
    case 'RATE_LIMITED': return `Google Flow 当前限制${action}请求频率，请稍后再试。`
    case 'INSUFFICIENT_CREDITS': return `Google Flow 返回可用积分不足，暂时无法继续${action}。`
    case 'INVALID_IMAGE': return `${action}失败，Google Flow 没有返回可发送的本地图片。`
    case 'CLI_UNAVAILABLE': return `${action}失败，无法启动本地 gflow。`
    case 'STORAGE_ERROR': return `${action}失败，无法写入本地图片目录。`
    case 'EDIT_UNSUPPORTED': return '改图失败，当前 gflow 或 Flow 会话无法执行本地图生图。'
    default: return `${action}失败，Google Flow 返回了错误。`
  }
}

function finalizeYeyeReply(
  answer: string,
  reportSignature = false,
  persistentSink?: PersistentRuntimeLogSink,
): string {
  const decorated = decorateYeyeReplySignatureWithDiagnostics(answer)
  if (reportSignature) {
    emitDiagnostic(
      (line: string) => console.log(line),
      persistentSink,
      'YEYE_REPLY_SIGNATURE',
      {
        beforeCount: decorated.beforeCount,
        afterCount: decorated.afterCount,
        placement: decorated.placement,
        result: decorated.afterCount <= 1 ? 'PASS' : 'FAIL',
      },
    )
  }
  return sanitizeFinalAnswer(decorated.text).text
}

/**
 * Safe presentation adapter for the shared conversational pipeline. These
 * values are constants because a passive wire event carries no authority facts.
 */
function toOwnerAliasPresentationRequest(context: OwnerAliasWakeContext): AgentRequest {
  return {
    conversationKey: `group:${context.conversationId}`,
    messageId: context.messageId,
    conversationType: 'GROUP',
    conversationId: context.conversationId,
    senderId: context.senderId,
    requesterId: context.requesterId,
    requesterSource: 'PASSIVE_CONTEXT_ONLY',
    requesterRole: 'MEMBER',
    ownerConfigured: false,
    ownerDisplayName: null,
    publicDisplayName: context.publicDisplayName ?? null,
    publicDisplayNameSource: context.publicDisplayNameSource,
    privateDispatchTargetConversationId: null,
    senderName: null,
    text: context.text,
    rawText: context.text,
    timestamp: context.timestamp,
    mentionState: 'NOT_MENTIONED',
    // An owner-alias wake is NOT an explicit address of the bot: it is a separate,
    // deterministic group-level trigger, and it keeps its own path.
    explicitlyAddressed: false,
    activationSource: 'NONE',
    botMentionSpans: ABSENT_BOT_MENTION_SPANS,
    userContentSpan: {
      trust: 'VALID',
      span: { start: 0, length: context.text.length },
    },
    metadata: { rawMessageType: SUPPORTED_TEXT_MESSAGE_TYPE },
  }
}

/**
 * The mention fact handed to the model.
 *
 * The premise is unchanged: a group message only reaches the Agent after the
 * runtime admitted it as addressed, so the model is told that fact instead of
 * re-reading the text to decide whether it was addressed.
 *
 * What changed with the unified address contract is WHICH fact answers the
 * question. The runtime admits two sources — the WeChat picker's structured
 * mention and a hand-typed `@bot` — and both mean the same thing to the model:
 * "the user addressed you". Reporting the narrower native verdict here would tell
 * the model "本条消息没有 @ 你" for a message it was summoned by, while the system
 * prompt simultaneously forbids it from re-reading the body to notice the `@`
 * (see `chat.ts`: `CurrentBotMentioned=true 时，正文中的「@椰椰」指的就是你自己`).
 * That contradiction is what `explicitlyAddressed` removes.
 *
 * This reads the unified verdict, not the wire field: `mentionState` and
 * `isMentioned` keep their exact native meaning on the contract.
 */
function mentionFact(request: AgentRequest): ChatMentionFact {
  if (request.conversationType === 'DIRECT') {
    return 'NOT_APPLICABLE'
  }
  return request.explicitlyAddressed ? 'MENTIONED' : request.mentionState
}

/**
 * Runtime-only values a final answer must never carry. They are handed to the
 * final-answer guard (never to the prompt), so a provider that echoed one fails
 * closed instead of sending an internal identity to the group.
 */
function guardValues(request: AgentRequest): string[] {
  return [
    request.requesterId,
    request.conversationId,
    request.senderId,
    request.privateDispatchTargetConversationId ?? '',
  ]
}

const UNTRUSTED_GROUP_ID_PLACEHOLDER = '[REDACTED_ID]'

/**
 * Privacy-only fallback for an older/invalid GROUP user-content claim.
 * This replaces exact runtime-known identity values without attempting to
 * infer where the user's body starts or interpreting any framing syntax.
 */
function redactUntrustedGroupIds(text: string, request: AgentRequest): string {
  const values = [request.requesterId, request.senderId, request.conversationId]
    .filter((value) => value.length > 0)
    .sort((left, right) => right.length - left.length)
  let redacted = text
  for (const value of values) {
    redacted = redacted.split(value).join(UNTRUSTED_GROUP_ID_PLACEHOLDER)
  }
  return redacted
}

/**
 * Split only the already-selected active transcript. The comparison uses the
 * trusted requester identity when available and the stable internal label as a
 * compatibility anchor; display names and message text never participate.
 */
function splitActiveContext(
  messages: readonly GroupMessage[],
  requesterId: string,
  senderId: string,
  currentSpeakerLabel: string,
): SearchActiveContext {
  const currentRequester: ChatPromptMessage[] = []
  const otherMembers: ChatPromptMessage[] = []
  for (const message of messages) {
    const belongsToCurrentRequester =
      message.senderId === requesterId ||
      message.senderId === senderId ||
      message.senderName === currentSpeakerLabel
    if (belongsToCurrentRequester) {
      // Rebase historical current-requester entries to the current stable label
      // without changing GroupContext storage or exposing any identity.
      const { senderId: _senderId, ...providerSafeMessage } = message
      currentRequester.push({ ...providerSafeMessage, senderName: currentSpeakerLabel })
    } else {
      const { senderId: _senderId, ...providerSafeMessage } = message
      otherMembers.push(providerSafeMessage)
    }
  }
  return { currentRequester, otherMembers }
}

export interface ProductionChatAgentOptions {
  /** Installed only by the real production factory; tests must inject a temp root. */
  interactionCorpus?: InteractionCorpusCollector
  /** Persistent memory. Absent means memory is disabled (tests, fake mode). */
  memory?: MemoryService | null
  speakerLabels?: SpeakerLabelRegistry
  /**
   * Group ambient context (passive group chatter). Injectable so a test can pin
   * the clock or the bounds; production gets the configured singleton per Agent.
   */
  ambientContext?: GroupAmbientContext
  /**
   * Optional persistent runtime log. When absent the agent falls back to a
   * silent no-op sink so the call sites stay identical for tests.
   */
  persistentLog?: PersistentRuntimeLog
  /** Optional autonomous web-search seam. Absent means zero planner/provider calls. */
  webSearchPlanner?: WebSearchPlannerLike | null
  /** Optional structured retrieval-quality seam; production uses the ChatService boundary. */
  retrievalQualityGate?: RetrievalQualityGateLike | null
  /** Backwards-compatible single-provider seam used by existing tests/callers. */
  webSearchProvider?: WebSearchProvider | null
  /** New provider-neutral seam used by production configuration. */
  searchProvider?: SearchProvider | null
  /** Optional provider-neutral fallback, normally SearXNG for Degoog. */
  searchFallbackProvider?: SearchProvider | null
  tavilyWebSearchProvider?: WebSearchProvider | null
  searxngWebSearchProvider?: WebSearchProvider | null
  webSearchMaxResults?: number
  webSearchTimeoutMs?: number
  webSearchMaxContextChars?: number
  /** Optional bounded page-evidence enrichment. Tests keep this disabled unless explicitly enabled. */
  webPageFetchEnabled?: boolean
  webPageFetchMaxResults?: number
  webPageFetchTimeoutMs?: number
  webPageFetchMaxCharsPerPage?: number
  webPageFetchMaxTotalChars?: number
  webPageFetchImplementation?: WebPageFetchImplementation
  webPageDnsLookup?: WebPageDnsLookup
  requestDeadlineMs?: number
  /** Narrow test seam for constructing an already-expired or controlled deadline. */
  requestDeadlineFactory?: (budgetMs: number) => RequestDeadline
  runtimeClock?: RuntimeClock
  runtimeTimeZone?: string
  pendingOutboundMaxEntries?: number
  pendingOutboundTtlMs?: number
  ownerDispatchPlanner?: OwnerDispatchPlannerLike | null
  ownerChatGroupDispatchPlanner?: OwnerChatGroupDispatchPlannerLike | null
  ownerPrivateDispatchPlanner?: OwnerPrivateDispatchPlannerLike | null
  voiceTts?: Pick<DoubaoTtsClient, 'synthesize'>
  googleFlowImageGenerator?: GoogleFlowImageGenerator
  generatedGroupImageStore?: GeneratedGroupImageStore
  proactiveQueue?: ProactiveGroupQueue
  proactiveQueueMaxEntries?: number
  proactiveQueueTtlMs?: number
  requesterLocalContext?: RequesterLocalContext
  continuationSessionStore?: ContinuationSessionStore
  /** Production factory enables persistence; tests inject a temporary store. */
  restartContinuityStore?: RestartContinuityStore | null
  topicCapsuleStore?: GroupTopicCapsuleStore
  topicCapsuleCompactor?: GroupTopicCapsuleCompactor
  topicCapsuleCompletion?: TopicCapsuleStructuredCompletion
  ownerAliasWakeCooldownMs?: number
}

interface RequestDeadlineDiagnostics {
  preFinalRemainingMs?: number
}

export class ProductionChatAgent implements AgentExecutor {
  private readonly corpus: InteractionCorpusCollector | undefined
  private readonly corpusTurns = new WeakMap<AgentRequest, CorpusTurn>()
  public readonly ownerChatHandler: OwnerChatHandler
  private readonly ownerDispatchDelivery = new OwnerDispatchDeliveryTracker()

  private readonly context: GroupContext
  private readonly ambient: GroupAmbientContext
  private readonly requesterLocal: RequesterLocalContext
  private readonly topicCapsules: GroupTopicCapsuleStore
  private readonly topicCompactor: GroupTopicCapsuleCompactor | null
  private readonly groupContextAssembler: GroupConversationContextAssembler
  private readonly speakerLabels: SpeakerLabelRegistry
  private readonly memory: MemoryService | null
  private readonly persistentLog: PersistentRuntimeLog | null
  /** Search execution, quality and budget strategy. Owned by the search module. */
  private readonly webSearch: WebSearchExecutor
  private readonly requestDeadlineMs: number
  private readonly requestDeadlineFactory: (budgetMs: number) => RequestDeadline
  private readonly runtimeClock: RuntimeClock
  private readonly runtimeTimeZone: string | undefined
  private readonly pendingOutbound: PendingOutboundReplyStore
  private readonly continuationSessions: ContinuationSessionStore
  private readonly restartContinuity: RestartContinuityStore | null
  private readonly ownerDispatchPlanner: OwnerDispatchPlannerLike | null
  private readonly ownerPrivateDispatchPlanner: OwnerPrivateDispatchPlannerLike | null
  private readonly voiceTts?: Pick<DoubaoTtsClient, 'synthesize'>
  private readonly proactiveQueue: ProactiveGroupQueue
  private readonly googleFlowImageGenerator?: GoogleFlowImageGenerator
  private readonly generatedGroupImages?: GeneratedGroupImageStore
  private readonly ownerAliasWakeGate: OwnerAliasWakeGate
  private readonly ownerAliasWakeInFlight = new Set<string>()

  public constructor(
    private readonly chatService: ChatService,
    options: ProductionChatAgentOptions = {},
  ) {
    this.corpus = options.interactionCorpus
    this.speakerLabels = options.speakerLabels ?? new SpeakerLabelRegistry()
    this.memory = options.memory ?? null
    this.restartContinuity = options.restartContinuityStore ?? null
    this.persistentLog = options.persistentLog ?? null
    const legacyWebSearchProvider = options.webSearchProvider ?? null
    this.webSearch = new WebSearchExecutor({
      planner: options.webSearchPlanner ?? null,
      completeStructured: (systemPrompt, userContent, deadline, msgIdToken, phase, _signal, requestId) =>
        this.chatService.completeStructured(systemPrompt, userContent, deadline, msgIdToken, phase, undefined, requestId),
      retrievalQualityGate: options.retrievalQualityGate ?? null,
      searchProvider: options.searchProvider ?? null,
      searchFallbackProvider: options.searchFallbackProvider ?? null,
      tavilyWebSearchProvider: options.tavilyWebSearchProvider ?? legacyWebSearchProvider,
      searxngWebSearchProvider: options.searxngWebSearchProvider ?? legacyWebSearchProvider,
      maxResults: options.webSearchMaxResults,
      timeoutMs: options.webSearchTimeoutMs,
      maxContextChars: options.webSearchMaxContextChars,
      pageFetchEnabled: options.webPageFetchEnabled,
      pageFetchMaxResults: options.webPageFetchMaxResults,
      pageFetchTimeoutMs: options.webPageFetchTimeoutMs,
      pageFetchMaxCharsPerPage: options.webPageFetchMaxCharsPerPage,
      pageFetchMaxTotalChars: options.webPageFetchMaxTotalChars,
      pageFetchImplementation: options.webPageFetchImplementation,
      pageDnsLookup: options.webPageDnsLookup,
      persistentLog: options.persistentLog ?? null,
    })
    this.requestDeadlineMs = options.requestDeadlineMs ?? config.agentRequestDeadlineMs
    this.requestDeadlineFactory = options.requestDeadlineFactory ?? ((budgetMs) => new RequestDeadline(budgetMs))
    this.runtimeClock = options.runtimeClock ?? { now: () => new Date() }
    this.runtimeTimeZone = options.runtimeTimeZone ?? config.agentTimeZone
    this.ownerAliasWakeGate = new OwnerAliasWakeGate(
      options.ownerAliasWakeCooldownMs ?? DEFAULT_OWNER_ALIAS_WAKE_COOLDOWN_MS,
      () => this.runtimeClock.now().getTime(),
    )
    this.pendingOutbound = new PendingOutboundReplyStore({
      maxEntries: options.pendingOutboundMaxEntries,
      ttlMs: options.pendingOutboundTtlMs,
      // Pending delivery is process-local wall-clock state. The request timestamp
      // remains the ambient event timestamp; it is not used as a TTL clock.
      now: () => Date.now(),
    })
    this.continuationSessions = options.continuationSessionStore ?? new ContinuationSessionStore(
      () => Date.now(),
      (event, requestMessageId) => emitDiagnostic(
        (line: string) => console.log(line),
        this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
        'CONTINUATION_SESSION',
        { ...event, ...(requestMessageId === undefined ? {} : { msgIdToken: messageIdToken(requestMessageId) }) },
      ),
    )
    this.ownerDispatchPlanner = options.ownerDispatchPlanner ?? null
    this.ownerPrivateDispatchPlanner = options.ownerPrivateDispatchPlanner ?? null
    this.googleFlowImageGenerator = options.googleFlowImageGenerator
    this.generatedGroupImages = options.generatedGroupImageStore ??
      (this.googleFlowImageGenerator ? new GeneratedGroupImageStore() : undefined)
    this.voiceTts = options.voiceTts
    this.proactiveQueue = options.proactiveQueue ?? new ProactiveGroupQueue({
      maxEntries: options.proactiveQueueMaxEntries ?? DEFAULT_PROACTIVE_QUEUE_MAX_ENTRIES,
      ttlMs: options.proactiveQueueTtlMs ?? DEFAULT_PROACTIVE_QUEUE_TTL_MS,
    })
    this.context = new GroupContext(
      config.maxContextMessages,
      this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
    )
    this.ambient = options.ambientContext ?? new GroupAmbientContext({
      maxEntries: config.ambientMaxEntries,
      ttlMs: config.ambientTtlMs,
      maxChars: config.ambientMaxChars,
      sink: this.persistentLog
        ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver')
        : undefined,
    })
    this.ownerChatHandler = new OwnerChatHandler(
      this.chatService,
      config.botDisplayName,
      options.ownerChatGroupDispatchPlanner
        ? {
            planner: options.ownerChatGroupDispatchPlanner,
            queue: this.proactiveQueue,
            deliveryTracker: this.ownerDispatchDelivery,
            getTargetGroupParticipationContext: (conversationId, forbiddenConversationIds) =>
              getOwnerGroupParticipationContext(this.ambient, conversationId, forbiddenConversationIds),
            diagnose: (event, fields) => emitDiagnostic(
              (line: string) => console.log(line),
              this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
              event,
              fields,
            ),
          }
        : undefined,
    )
    this.requesterLocal = options.requesterLocalContext ?? new RequesterLocalContext({
      maxEntries: config.requesterLocalMaxEntries,
      ttlMs: config.requesterLocalTtlMs,
      maxChars: config.requesterLocalMaxChars,
      sink: this.persistentLog
        ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver')
      : undefined,
    })
    this.topicCapsules = options.topicCapsuleStore ?? new GroupTopicCapsuleStore({
      maxCapsulesPerGroup: config.topicCapsuleMaxPerGroup,
      ttlMs: config.topicCapsuleTtlMs,
      maxSelected: config.topicCapsuleMaxSelected,
      maxChars: config.topicCapsuleMaxChars,
      summaryMaxChars: config.topicCapsuleSummaryMaxChars,
    })
    this.topicCompactor = options.topicCapsuleCompactor ?? (
      config.topicCapsuleEnabled && options.topicCapsuleCompletion !== undefined
        ? new GroupTopicCapsuleCompactor({
            ambient: this.ambient,
            store: this.topicCapsules,
            complete: options.topicCapsuleCompletion,
            triggerEventCount: config.topicCapsuleTriggerEventCount,
            triggerCharCount: config.topicCapsuleTriggerCharCount,
            recentRawEntries: config.topicCapsuleRecentRawEntries,
            recentRawMaxChars: config.topicCapsuleRecentRawChars,
            timeoutMs: config.topicCapsuleCompactionTimeoutMs,
            sink: this.persistentLog
              ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-topic')
              : undefined,
          })
        : null
    )
    this.groupContextAssembler = new GroupConversationContextAssembler(
      this.requesterLocal,
      this.ambient,
      {
        requesterLocalMaxEntries: config.requesterLocalMaxEntries,
        requesterLocalMaxChars: config.requesterLocalMaxChars,
        groupAmbientMaxEntries: config.ambientMaxEntries,
        groupAmbientMaxChars: config.ambientMaxChars,
        topicCapsuleStore: this.topicCapsules,
        topicCapsuleMaxSelected: config.topicCapsuleMaxSelected,
        topicCapsuleMaxChars: config.topicCapsuleMaxChars,
        restartContinuityStore: this.restartContinuity,
      },
    )
  }

  /**
   * Passive ambient capture. A group message that did not address the bot is
   * stored as group context and nothing else happens here:
   *
   *  - no provider call (the whole point of the passive path);
   *  - no memory read, no memory write, no extraction and no automatic-threshold
   *    buffer (three ordinary messages must never look like a remember request);
   *  - no persistent memory or provider call; the same trusted sender is retained
   *    only in its own bounded requester-local session view;
   *  - no outbound: this method cannot return anything.
   *
   * The method is synchronous on purpose. Ambience is best-effort, so there is
   * nothing to await and no failure mode that could delay or fail a chat turn.
   */
  public observePassiveContext(passive: AgentPassiveContext): void {
    this.ambient.append(passive.conversationId, {
      messageId: passive.messageId,
      speakerId: passive.senderId,
      speakerType: 'MEMBER',
      publicDisplayName: passive.publicDisplayName,
      text: passive.text,
      timestamp: passive.timestamp,
    })
    const label = this.speakerLabels.labelFor({
      conversationType: 'GROUP',
      conversationId: passive.conversationId,
      requesterId: passive.requesterId,
      requesterRole: 'MEMBER',
      ownerDisplayName: null,
      senderName: null,
      senderId: passive.senderId,
    })
    this.requesterLocal.append(passive.conversationId, passive.requesterId, {
      senderId: passive.senderId,
      senderName: label,
      publicDisplayName: passive.publicDisplayName,
      text: passive.text,
      timestamp: passive.timestamp,
      messageId: passive.messageId,
    })
  }

  /**
   * Generate one group-level proactive answer after passive capture. The
   * normalized passive context is the only wire input; the request-shaped values
   * used by the shared chat path below are safe presentation constants, not
   * authority facts recovered from the passive payload.
   */
  public async handleOwnerAliasWake(context: OwnerAliasWakeContext): Promise<void> {
    const wake = this.ownerAliasWakeGate.admit(context.conversationId, context.messageId)
    if (!wake.allowed) {
      this.logOwnerAliasWake(context, wake.reason, false, false, 'SKIP')
      return
    }
    if (this.ownerAliasWakeInFlight.has(context.conversationId)) {
      this.logOwnerAliasWake(context, 'SINGLE_FLIGHT', false, true, 'SKIP')
      return
    }

    this.ownerAliasWakeInFlight.add(context.conversationId)
    this.logOwnerAliasWake(context, 'DETECTED', true, false, 'PASS')
    const request = toOwnerAliasPresentationRequest(context)
    const deadline = this.requestDeadlineFactory(this.requestDeadlineMs)
    const requestId = `req_${randomUUID().replaceAll('-', '')}`
    const msgIdToken = this.persistentLog?.messageIdTokenFor(context.messageId) ?? messageIdToken(context.messageId)
    const deadlineDiagnostics: RequestDeadlineDiagnostics = {}
    let result: 'COMPLETED' | 'GENERATION_FAILED' = 'COMPLETED'
    try {
      const answer = await this.completeWithinDeadline(
        request,
        deadline,
        msgIdToken,
        deadlineDiagnostics,
        true,
        undefined,
        undefined,
        requestId,
      )
      deadline.throwIfExpired()
      const finalAnswer = finalizeYeyeReply(
        answer,
        true,
        this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
      )
      if (!finalAnswer) {
        result = 'GENERATION_FAILED'
        this.logOwnerAliasWake(context, 'GENERATION_FAILED', true, true, 'FAIL')
        return
      }
      this.logOwnerAliasWake(context, 'GENERATED', true, true, 'PASS')
      const queued = this.proactiveQueue.enqueue({
        conversationType: 'GROUP',
        conversationId: context.conversationId,
        text: finalAnswer,
        // The deterministic alias match already happened before generation;
        // the intent records that fact, it is not a model decision.
        intent: AMBIENT_NAME_TRIGGERED_REPLY,
      })
      if (!queued.accepted) {
        result = 'GENERATION_FAILED'
        this.logOwnerAliasWake(context, 'QUEUE_FULL', true, true, 'FAIL')
        this.logProactiveQueue('ENQUEUE', 'DROP', this.proactiveQueue.size, 'AMBIENT_NAME')
        return
      }
      this.logOwnerAliasWake(context, 'QUEUED', true, true, 'PASS')
      this.logProactiveQueue('ENQUEUE', 'PASS', this.proactiveQueue.size, 'AMBIENT_NAME')
    } catch {
      result = 'GENERATION_FAILED'
      this.logOwnerAliasWake(context, 'GENERATION_FAILED', true, true, 'FAIL')
    } finally {
      this.ownerAliasWakeInFlight.delete(context.conversationId)
      emitDiagnostic(
        (line: string) => console.log(line),
        this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
        'AGENT_REQUEST_DEADLINE',
        {
          budgetMs: this.requestDeadlineMs,
          elapsedMs: Date.now() - deadline.startedAt,
          finalAnswerLatencyMs: deadline.phaseLatencyMs('FINAL_ANSWER'),
          totalRequestLatencyMs: Date.now() - deadline.startedAt,
          remainingMs: deadline.remainingMs(),
          preFinalRemainingMs: deadlineDiagnostics.preFinalRemainingMs,
          result,
          phase: deadline.phase,
          // Provenance of the unified admission verdict. Diagnosis only: it is
          // recorded here so a field trace can say WHICH source admitted the turn,
          // while every decision above read `explicitlyAddressed` alone.
          mentionState: request.mentionState,
          activationSource: request.activationSource,
          msgIdToken,
        },
      )
    }
  }

  /** Returns the opaque identity staged for the exact generated answer. */
  public takeOutboundIdentity(request: AgentRequest, text: string): OutboundIdentity | null {
    return this.pendingOutbound.getIdentityFor(request.messageId, text)
  }

  /**
   * Poll-only drain. Claiming happens before the command leaves this process and
   * the pending delivery record is staged before the C# side can send it.
   */
  public pollProactiveOutbound(supportsImages = false): OutboundCommand | null {
    const expired = this.proactiveQueue.pruneExpired()
    if (expired > 0) this.logProactiveQueue('EXPIRE', 'DROP', expired)

    const item = this.proactiveQueue.claimReady(supportsImages)
    if (item === null) return null

    this.logProactiveQueue('CLAIM', 'PASS', this.proactiveQueue.size)
    const requestMessageId = `proactive:${item.taskId}`
    try {
      const identity = this.pendingOutbound.stage({
        requestMessageId,
        conversationType: item.conversationType,
        conversationId: item.conversationId,
        text: item.text,
        ...(item.imagePath === undefined ? {} : { imagePath: item.imagePath }),
        ...(item.groupImageGrantId === undefined ? {} : { groupImageGrantId: item.groupImageGrantId }),
        timestamp: item.createdAt,
        assistantOrigin: assistantOriginForIntent(item.intent),
      })
      this.proactiveQueue.finalize(item.taskId)
      this.logProactiveQueue('FINALIZE', 'PASS', this.proactiveQueue.size)
      return {
        outboundId: identity.outboundId,
        requestMessageId: identity.requestMessageId,
        contentSha256: identity.contentSha256,
        conversationType: item.conversationType,
        conversationId: item.conversationId,
        text: item.text,
        ...(item.imagePath === undefined ? {} : { imagePath: item.imagePath }),
        ...(item.groupImageGrantId === undefined ? {} : { groupImageGrantId: item.groupImageGrantId }),
        outboundIntent: item.intent,
      }
    } catch {
      this.proactiveQueue.finalize(item.taskId)
      this.logProactiveQueue('FINALIZE', 'DROP', this.proactiveQueue.size)
      return null
    }
  }

  /**
   * Delivery ACKs are a side channel. This method only settles the in-memory
   * pending record and, for SENT, commits one already-generated line to ambient;
   * it never calls the provider, memory service, planner or search provider.
   */
  public observeOutboundDelivery(ack: OutboundDeliveryAck): DeliveryAckResult {
    const result = this.pendingOutbound.settle(ack, (pending) => {
      // The outbound store is the sole identity/hash/expiry/duplicate authority.
      this.restartContinuity?.commitSent(pending)
      if (pending.conversationType === 'GROUP') {
        if (pending.assistantOrigin !== undefined) {
          this.ambient.append(pending.conversationId, {
            messageId: `assistant:${pending.requestMessageId}`,
            speakerId: 'ASSISTANT',
            speakerType: 'ASSISTANT',
            text: pending.text,
            timestamp: pending.timestamp,
            assistantOrigin: pending.assistantOrigin,
            ...(pending.replyToSpeakerId === undefined ? {} : { replyToSpeakerId: pending.replyToSpeakerId }),
          })
        }
        if (pending.replyToSpeakerId !== undefined) {
          this.requesterLocal.append(pending.conversationId, pending.replyToSpeakerId, {
            senderId: 'ASSISTANT',
            senderName: ASSISTANT_LABEL,
            text: pending.text,
            timestamp: pending.timestamp,
            messageId: `assistant:${pending.requestMessageId}`,
          })
          // Compaction is scheduled only after a real active GROUP reply is
          // acknowledged SENT. The scheduler defers the provider call so this
          // ACK path never waits for or joins the foreground response.
          this.topicCompactor?.schedule(pending.conversationId)
        }
      }
    }, (pending) => {
      const image = pending.imagePath !== undefined
      if (!image && pending.voiceSha256 === undefined && ack.status !== 'DISPATCHED') this.corpus?.delivered(pending.outboundId, ack.status)
      if (pending.assistantOrigin === 'OWNER_COMMANDED_DISPATCH' || pending.groupImageGrantId !== undefined) {
        const delivery = this.ownerDispatchDelivery.settle(ack, image)
        if (pending.imagePath && pending.groupImageGrantId !== undefined && delivery && delivery.status !== 'SENT') {
          this.generatedGroupImages?.observeDispatch(pending.conversationId, pending.imagePath, delivery.status)
        }
      }
    })
    if (result.accepted) {
      // The outbound store alone validates identity, hash, expiry and duplicates.
      // Continuation bookkeeping must not break its context/compaction contract.
      try {
        if (result.reason === 'SENT_COMMITTED') {
          this.continuationSessions.commitSent(ack.requestMessageId, ack.outboundId)
        } else if (result.reason === 'FAILED_DISCARDED') {
          this.continuationSessions.discardFailed(ack.requestMessageId, ack.outboundId)
          this.restartContinuity?.discardFailed(ack.requestMessageId, ack.outboundId)
        }
      } catch {
        // Fail-safe process-local housekeeping; never retry or generate on ACK.
      }
    }
    if (this.persistentLog) {
      new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver').writeStructured(
        'DELIVERY_ACK',
        {
          status: ack.status,
          result: result.accepted
            ? result.reason === 'SENT_COMMITTED' ? 'COMMITTED' : result.reason === 'DISPATCH_CONFIRMED' ? 'DISPATCHED' : 'DISCARDED'
            : 'REJECTED',
          reason: result.accepted ? '' : result.reason,
        },
        `outboundIdToken=${this.persistentLog.shortIdFor(ack.outboundId)}`,
      )
    }
    return result
  }

  /** Read-only preflight: never enters the formal execution or delivery lifecycle. */
  public async planImageIntent(request: ImageIntentRequest, signal: AbortSignal): Promise<ImageIntentDecision> {
    const planner = new ImageIntentPlanner((system, user, deadline, token, phase, providerSignal) =>
      this.chatService.completeStructured(system, user, deadline, token, phase, providerSignal))
    const room = request.message.conversationId!
    const images = request.allowGeneration ? await this.generatedGroupImages?.recentInGroup(room) ?? [] : []
    const byMessageId = new Map(images.map((image) => [image.messageId, image]))
    const candidates = latestGeneratedImageVersions(images.filter((image) => image.dispatchStatus === 'DISPATCHED'))
      .sort((first, second) => second.generatedAt - first.generatedAt).slice(0, 6).map((image) => {
        const original = image.lineageMessageId ? byMessageId.get(image.lineageMessageId) : undefined
        return {
          id: generatedImageEditId(image),
          description: original ? `${original.originalPrompt.slice(0, 140)}；本版修改：${image.originalPrompt.slice(0, 140)}`
            : image.originalPrompt.slice(0, 280),
          requestedByCurrentUser: image.requesterId === request.message.requesterId || original?.requesterId === request.message.requesterId,
        }
      })
    return planner.plan(request, this.ambient.recentEvents(room).map((line) => line.text), signal, candidates)
  }

  private canReplyWithVoice(request: AgentRequest): boolean {
    return !!this.voiceTts && request.groupVoiceAuthorized === true && request.conversationType === 'GROUP' &&
      request.explicitlyAddressed && request.requesterSource === 'Signature' &&
      request.senderId === request.requesterId && request.userContentSpan?.trust === 'VALID' &&
      (request.mentionState !== 'MENTIONED' ||
        (request.botMentionSpans?.trust === 'VALID' && request.botMentionSpans.spans.length > 0)) &&
      request.metadata.rawMessageType === SUPPORTED_TEXT_MESSAGE_TYPE && !request.quotedContext
  }

  private voiceRequestBody(request: AgentRequest): string {
    return canonicalVoiceUserText(
      request.rawText ?? request.text,
      request.botMentionSpans ?? ABSENT_BOT_MENTION_SPANS,
      request.userContentSpan,
    )
  }

  public async completeVoice(request: AgentRequest): Promise<OutboundCommand | null | undefined> {
    const body = this.voiceRequestBody(request)
    const command = /^\/语音(?:\s|[：:，]|$)/u.exec(body)
    if (!command) return undefined
    if (!this.canReplyWithVoice(request) || request.media) return null

    const text = body.slice(command[0].length).trim()
    const remaining = (request.requestDeadlineAtMs ?? Infinity) - Date.now()
    return this.synthesizeVoice(request, text, Math.min(remaining, this.requestDeadlineMs), 'DIRECT_READ')
  }

  private async synthesizeVoice(
    request: AgentRequest, text: string, remainingMs: number, mode: 'DIRECT_READ' | 'GENERATED_REPLY',
  ): Promise<OutboundCommand | null> {
    const tts = this.voiceTts
    const budget = Math.min(20_000, remainingMs)
    if (!tts || budget <= 0 || this.pendingOutbound.hasPendingForRequest(request.messageId)) return null
    let stage = 'TTS'
    try {
      const { silk, durationMs } = await withRequestDeadline(new RequestDeadline(budget), async (signal) => {
        const pcm = await tts.synthesize(text, signal)
        stage = 'SILK'
        return encodeVoiceSilk(pcm)
      })
      if (this.pendingOutbound.hasPendingForRequest(request.messageId)) return null
      const voiceSilk = silk.toString('base64')
      stage = 'OUTBOUND_STAGE'
      const identity = this.pendingOutbound.stage({
        conversationType: 'GROUP', conversationId: request.conversationId, requestMessageId: request.messageId,
        timestamp: request.timestamp, text: '', voiceSha256: sha256Utf8(voiceSilk),
      })
      emitDiagnostic(
        (line: string) => console.log(line),
        this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
        'GROUP_VOICE',
        { mode, status: 'GENERATED', durationMs, bytes: silk.length },
      )
      return { ...identity, conversationType: 'GROUP', conversationId: request.conversationId, text: '', voiceSilk }
    } catch (error) {
      const safeReason = error instanceof Error && /^(?:TTS_[A-Z0-9_]+|VOICE_[A-Z0-9_]+)$/u.test(error.message)
        ? error.message : 'UNKNOWN'
      emitDiagnostic(
        (line: string) => console.log(line),
        this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
        'GROUP_VOICE',
        { mode, status: 'GENERATION_FAILED', stage, reason: safeReason },
      )
      return null
    }
  }

  private async wantsVoiceReply(request: AgentRequest, deadline: RequestDeadline, msgIdToken: string): Promise<boolean> {
    if (!this.canReplyWithVoice(request)) return false
    const imageStatus = request.groupImageGeneration?.status
    if (imageStatus && imageStatus !== 'PLANNED_NONE' && imageStatus !== 'PLANNED_VIEW') return false
    const body = this.voiceRequestBody(request)
    if (!VOICE_REPLY_CUE.test(body)) return false
    const budget = Math.min(3_000, deadline.remainingMs() - 1_000)
    if (budget <= 0) return false
    try {
      const decision = await withRequestDeadline(new RequestDeadline(budget), (signal) =>
        this.chatService.completeStructured(VOICE_REPLY_INTENT_PROMPT, JSON.stringify(body),
          deadline, msgIdToken, 'STRUCTURED_PROVIDER', signal))
      return decision.trim() === 'VOICE'
    } catch {
      console.log('[GROUP_VOICE] mode=TEXT status=INTENT_UNAVAILABLE')
      return false
    }
  }

  private async prepareVoiceReply(
    request: AgentRequest, answer: string, deadline: RequestDeadline, msgIdToken: string,
  ): Promise<OutboundCommand | null> {
    let text = spokenReplyText(sanitizeFinalAnswer(answer).text)
    if (!isSpeakableReply(text)) {
      const sentences = replySentences(text)
      const budget = Math.min(3_000, deadline.remainingMs() - 2_000)
      if (sentences.some(isSpeakableReply) && budget > 0) {
        try {
          const selected = await withRequestDeadline(new RequestDeadline(budget), (signal) =>
            this.chatService.completeStructured(VOICE_SHORTEN_PROMPT,
              JSON.stringify({ question: this.voiceRequestBody(request), sentences }),
              deadline, msgIdToken, 'STRUCTURED_PROVIDER', signal))
          text = selectSpokenSentences(selected, sentences)
        } catch {
          text = ''
        }
      }
      if (!isSpeakableReply(text)) {
        console.log('[GROUP_VOICE] mode=GENERATED_REPLY status=TEXT_FALLBACK reason=SPOKEN_TEXT_INVALID')
        return null
      }
    }
    const command = await this.synthesizeVoice(request, text, deadline.remainingMs() - 500, 'GENERATED_REPLY')
    if (!command) console.log('[GROUP_VOICE] mode=GENERATED_REPLY status=TEXT_FALLBACK reason=AUDIO_UNAVAILABLE')
    return command
  }

  public async completeResponse(request: AgentRequest): Promise<string | OutboundCommand> {
    const output: { voice?: OutboundCommand } = {}
    const text = await this.complete(request, output)
    return output.voice ?? text
  }

  public async complete(request: AgentRequest, output?: { voice?: OutboundCommand }): Promise<string> {
    const currentRequestMedia = request.media
    if (currentRequestMedia !== undefined) {
      if (request.conversationType !== 'GROUP' || !request.explicitlyAddressed || request.metadata.rawMessageType !== 1) {
        throw new Error('INVALID_MEDIA_ADMISSION')
      }
      this.chatService.assertImageAdmission(currentRequestMedia)
      // Every closure/background task below receives a text-only request.
      const { media: _media, ...textRequest } = request
      request = textRequest
    }
    const budget = Math.min(this.requestDeadlineMs, request.requestDeadlineAtMs === undefined ? this.requestDeadlineMs : request.requestDeadlineAtMs - Date.now())
    if (budget <= 0) throw new Error('REQUEST_DEADLINE_EXPIRED')
    const deadline = this.requestDeadlineFactory(budget)
    const requestId = `req_${randomUUID().replaceAll('-', '')}`
    const msgIdToken = this.persistentLog?.messageIdTokenFor(request.messageId) ?? messageIdToken(request.messageId)
    const deadlineDiagnostics: RequestDeadlineDiagnostics = {}
    let result: 'COMPLETED' | 'DEADLINE_FALLBACK' | 'FAILURE_FALLBACK' | 'FAILED' = 'COMPLETED'
    try {
      const stageVoiceReply = output && await this.wantsVoiceReply(request, deadline, msgIdToken)
        ? async (answer: string): Promise<OutboundIdentity | null> => {
            const voice = answer.trim() ? await this.prepareVoiceReply(request, answer, deadline, msgIdToken) : null
            if (voice) {
              output.voice = voice
              // DISPATCHED is the media ACK. Only a SENT text reply stages continuity.
              return null
            }
            return this.stageOutbound(request, answer, msgIdToken)
          }
        : undefined
      const answer = await this.completeWithinDeadline(request, deadline, msgIdToken, deadlineDiagnostics,
        false, currentRequestMedia, stageVoiceReply, requestId)
      if (output?.voice) return ''
      deadline.throwIfExpired()
      const finalAnswer = finalizeYeyeReply(
        answer,
        true,
        this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
      )
      // Deterministic handlers return before normal Chat staging. Register their
      // final text here, while reusing replies already staged by the usual path.
      if (finalAnswer && request.conversationType === 'GROUP' && request.explicitlyAddressed &&
          !this.pendingOutbound.getIdentityFor(request.messageId, finalAnswer)) {
        if (this.pendingOutbound.hasPendingForRequest(request.messageId)) {
          throw new Error('PENDING_OUTBOUND_TEXT_MISMATCH')
        }
        if (stageVoiceReply) await stageVoiceReply(answer)
        else this.stageOutbound(request, finalAnswer, msgIdToken)
      }
      if (output?.voice) return ''
      const turn = this.corpusTurns.get(request)
      if (turn) {
        const identity = this.pendingOutbound.getIdentityFor(request.messageId, finalAnswer)
        if (identity && finalAnswer) this.corpus?.generated(turn, finalAnswer, identity)
        else this.corpus?.failed(turn)
      }
      return finalAnswer
    } catch (error) {
      const turn = this.corpusTurns.get(request)
      if (turn) this.corpus?.failed(turn)
      this.restartContinuity?.discardRequest(request.messageId)
      this.continuationSessions.releaseRequest(request.messageId, true)
      if (!isRequestDeadlineExceeded(error)) {
        result = 'FAILED'
        const supported = request.conversationType === 'GROUP' && request.explicitlyAddressed
        // Staging itself or the later diagnostics/signature work may throw after
        // a reply is already pending. Never create a second reply for this request.
        const pendingAlreadyExists = this.pendingOutbound.hasPendingForRequest(request.messageId)
        if (!supported || pendingAlreadyExists) {
          this.logRequestFailureFeedback(
            request, deadline, msgIdToken, false, pendingAlreadyExists,
            supported ? 'PENDING_EXISTS' : 'UNSUPPORTED_PATH',
          )
          throw error
        }
        const fallback = finalizeYeyeReply(
          REQUEST_FAILURE_FALLBACK_REPLY,
          true,
          this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
        )
        // A staging failure still escapes to the adapter's ERROR safety net.
        this.stageOutbound(request, fallback, msgIdToken)
        result = 'FAILURE_FALLBACK'
        this.logRequestFailureFeedback(request, deadline, msgIdToken, true, false, 'FOREGROUND_EXCEPTION')
        return fallback
      }
      result = 'DEADLINE_FALLBACK'
      const fallback = finalizeYeyeReply(
        deadline.phase === IMAGE_PROMPT_RESOLUTION_PHASE ? IMAGE_PROMPT_FAILURE_REPLIES.TIMEOUT : REQUEST_DEADLINE_FALLBACK_REPLY,
        true,
        this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
      )
      this.stageOutbound(request, fallback, msgIdToken)
      return fallback
    } finally {
      this.corpusTurns.delete(request)
      currentRequestMedia?.bytes.fill(0)
      this.continuationSessions.releaseRequest(request.messageId)
      const elapsedMs = Date.now() - deadline.startedAt
      emitDiagnostic(
        (line: string) => console.log(line),
        this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
        'AGENT_REQUEST_DEADLINE',
        {
          budgetMs: deadline.budgetMs,
          elapsedMs,
          ownerDispatchLatencyMs: deadline.phaseLatencyMs('OWNER_DISPATCH_PLANNER'),
          plannerLatencyMs: deadline.phaseLatencyMs('WEB_SEARCH_PLANNER'),
          searchLatencyMs: deadline.phaseLatencyMs('WEB_SEARCH'),
          finalAnswerLatencyMs: deadline.phaseLatencyMs('FINAL_ANSWER'),
          groundingRepairLatencyMs: deadline.phaseLatencyMs('GROUNDING_REPAIR'),
          totalRequestLatencyMs: elapsedMs,
          remainingMs: deadline.remainingMs(),
          preFinalRemainingMs: deadlineDiagnostics.preFinalRemainingMs,
          result,
          phase: deadline.phase,
          msgIdToken,
          requestId,
        },
      )
    }
  }

  private logRequestFailureFeedback(
    request: AgentRequest,
    deadline: RequestDeadline,
    msgIdToken: string,
    fallbackStaged: boolean,
    pendingAlreadyExists: boolean,
    reason: 'FOREGROUND_EXCEPTION' | 'PENDING_EXISTS' | 'UNSUPPORTED_PATH',
  ): void {
    emitDiagnostic(
      (line: string) => console.log(line),
      this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
      'AGENT_REQUEST_FAILURE_FEEDBACK',
      {
        conversationType: request.conversationType,
        fallbackStaged,
        pendingAlreadyExists,
        result: fallbackStaged ? 'FALLBACK_STAGED' : 'FALLBACK_SUPPRESSED',
        reason,
        phase: deadline.phase,
        msgIdToken,
      },
    )
  }

  private async completeWithinDeadline(
    request: AgentRequest,
    deadline: RequestDeadline,
    msgIdToken: string,
    deadlineDiagnostics: RequestDeadlineDiagnostics,
    aliasWake = false,
    currentRequestMedia?: AgentImageInput,
    stageVoiceReply?: (answer: string) => Promise<OutboundIdentity | null>,
    requestId?: string,
  ): Promise<string> {
    if (isVerifiedOwnerDirect(request)) {
      return this.tryOwnerPrivateDispatch(request, deadline, msgIdToken)
    }

    // One immutable snapshot is shared by the Planner and final-answer prompt.
    const runtimeTime = createRuntimeTimeFacts(this.runtimeClock, this.runtimeTimeZone)
    const assistantRuntime = createTrustedAssistantRuntimeFacts(
      config.botDisplayName,
      request.ownerConfigured,
      request.ownerDisplayName,
      request.assistantCreatorDisplayName ?? config.assistantCreatorDisplayName,
    )
    const label = this.speakerLabels.labelFor({
      conversationType: request.conversationType,
      conversationId: request.conversationId,
      requesterId: request.requesterId,
      requesterRole: request.requesterRole,
      ownerDisplayName: request.ownerDisplayName,
      senderName: request.senderName,
      senderId: request.senderId,
    })

    const spanFacts = request.botMentionSpans ?? ABSENT_BOT_MENTION_SPANS
    const userContentSpan = request.userContentSpan ?? ABSENT_USER_CONTENT_SPAN
    // Spans are UTF-16 offsets into the WIRE body, so the projection starts there;
    // `request.text` is the trimmed view and would shift every offset.
    const wireBody = request.rawText ?? request.text
    const canonicalText = canonicalUserText(wireBody, spanFacts, userContentSpan)
    const questionText = request.conversationType === 'GROUP' && userContentSpan.trust !== 'VALID'
      ? redactUntrustedGroupIds(canonicalText, request)
      : canonicalText
    const question: GroupMessage = {
      senderId: request.senderId,
      // Never the raw runtime identity: the label is role/pseudonym based.
      senderName: label,
      publicDisplayName: request.publicDisplayName,
      // ONE canonical projection of the contract body, computed once and reused by
      // every consumer below: the memory admission gate, the extractor, the
      // retrieval query, the transcript and the final current request. It removes
      // exactly the spans the runtime identified as the BOT's tokens, so a mention
      // of another member stays in the sentence as real user text.
      text: questionText,
      timestamp: request.timestamp,
      messageId: request.messageId,
    }
    const groupImage = request.groupImageGeneration
    const addressedGroupText = !aliasWake && request.conversationType === 'GROUP' && request.explicitlyAddressed &&
      request.metadata.rawMessageType === SUPPORTED_TEXT_MESSAGE_TYPE
    const plannedGroupText = addressedGroupText && currentRequestMedia === undefined &&
      !request.quotedContext && userContentSpan.trust === 'VALID'
    if (groupImage && plannedGroupText) {
      if ('grantId' in groupImage) {
        const body = questionText.replace(/^(?:@椰椰\s*)+/u, '').trimStart()
        const edit = groupImage.status === 'PLANNED_EDIT' ||
          (groupImage.status === 'EDIT_AUTHORIZED' && /^\/改图(?:\s|[：:]|$)/u.test(body))
        const generate = groupImage.status === 'PLANNED_GENERATE' ||
          (groupImage.status === 'AUTHORIZED' && /^\/生图(?:\s|[：:]|$)/u.test(body))
        if (edit || generate) {
          if (!this.googleFlowImageGenerator) return '群聊生图当前未启用。'
          if (!isNativeGroupImageRecipient(request.conversationId)) return '当前群聊未获生图派发授权。'
          return this.startGroupImageGeneration(this.googleFlowImageGenerator, request, groupImage, edit,
            question, deadline, msgIdToken)
        }
      } else if (groupImage.status === 'PLANNED_CLARIFY') {
        return '请补充想画的内容，或具体要改哪里。'
      } else if (groupImage.status !== 'PLANNED_NONE' && groupImage.status !== 'PLANNED_VIEW') {
        if (!this.googleFlowImageGenerator) return '群聊生图当前未启用。'
        if (groupImage.status === 'INVALID_PROMPT') return '请在生图指令后附上要画的内容，最多 2000 字符。'
        if (groupImage.status === 'EDIT_INVALID_PROMPT') return '请在 /改图 后附上要修改的内容，最多 2000 字符。'
        if (groupImage.status === 'BUSY') return '群聊生图暂时繁忙，请稍后再发一条请求。'
        return '当前群聊未获生图派发授权。'
      }
    }
    if (!aliasWake) {
      const turn = this.corpus?.begin(request, questionText)
      if (turn) this.corpusTurns.set(request, turn)
    }
    const continuationTurn = !aliasWake && request.conversationType === 'GROUP' && request.explicitlyAddressed
      ? this.continuationSessions.beginRequest({ groupConversationId: request.conversationId,
          requesterId: request.requesterId }, request.messageId, question.text)
      : undefined
    if (continuationTurn?.kind === 'MAX_UNIT' || continuationTurn?.kind === 'BUSY') {
      const reply = continuationTurn.kind === 'MAX_UNIT' ? CONTINUATION_MAX_UNIT_REPLY : CONTINUATION_BUSY_REPLY
      return reply
    }
    const preferenceIntent = !aliasWake && request.conversationType === 'GROUP'
      ? parseRequesterPreferenceIntent(question.text) : null
    const preferenceFramingTrusted = request.mentionState === 'MENTIONED' &&
      spanFacts.trust === 'VALID' && spanFacts.spans.length > 0 && userContentSpan.trust === 'VALID'
    if (request.conversationType === 'GROUP' && !aliasWake) {
      // Retain the inbound turn for the next request. The assembler excludes
      // this event id so it is rendered only as CURRENT_REQUEST this turn.
      this.requesterLocal.append(request.conversationId, request.requesterId, question)
    }
    const textShape = describeUserText(wireBody, spanFacts, userContentSpan)
    // The transcript window and the event ids it covers come from ONE selection
    // pass, so the ids used for cross-context de-duplication always describe the
    // messages that are about to be rendered.
    const window = this.context.window(
      request.conversationId,
      config.contextMessageLimit,
      config.maxContextChars,
      request.messageId,
    )
    const activeContext = request.conversationType === 'GROUP'
      ? splitActiveContext(window.messages, request.requesterId, request.senderId, label)
      : { currentRequester: [], otherMembers: [] }

    const mixedGroupContext: GroupConversationContext | undefined = request.conversationType === 'GROUP'
      ? stabilizeActiveAmbientLabels(
          this.groupContextAssembler.assemble({
            groupConversationId: request.conversationId,
            requesterIdentity: request.requesterId,
            currentEventId: request.messageId,
            activeEventIds: activeContext.currentRequester
              .map((message) => message.messageId)
              .filter((messageId): messageId is string => messageId !== undefined),
            currentTurn: question,
            currentSpeakerLabel: label,
            restartContinuityAllowed: !aliasWake && request.explicitlyAddressed,
          }),
          window.messages,
        )
      : undefined
    const ambient = mixedGroupContext?.recentGroupAmbient ?? []
    if (mixedGroupContext !== undefined) {
      emitDiagnostic(
        (line: string) => console.log(line),
        this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
        'GROUP_CONTEXT_ASSEMBLY',
        // READ PATH V2: the context assembly joins the same turn as the memory
        // read and the provider calls. Counts and enums keep their meaning.
        { ...mixedGroupContext.diagnostics, requestId },
      )
      if (!aliasWake) {
        const ambientSpeakerTokens = mixedGroupContext.recentGroupAmbient.map((line) =>
          line.label === CURRENT_REQUESTER_LABEL ? label : line.label,
        )
        const requesterRecentSpeakerTokens = mixedGroupContext.requesterLocalContext.map((message) => message.senderName)
        const speakerTokens = new Set([label, ...requesterRecentSpeakerTokens, ...ambientSpeakerTokens])
        const speakerAttributionComplete = isInternalSpeakerLabel(label) &&
          requesterRecentSpeakerTokens.every(isInternalSpeakerLabel) &&
          mixedGroupContext.recentGroupAmbient.every((line) => isInternalSpeakerLabel(line.label))
        emitDiagnostic(
          (line: string) => console.log(line),
          this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
          'GROUP_CONTEXT_RENDER',
          {
            currentRequesterToken: identityToken(request.requesterId),
            currentRequesterRecentCount: mixedGroupContext.requesterLocalContext.length,
            ambientCount: mixedGroupContext.recentGroupAmbient.length,
            distinctSpeakerCount: speakerTokens.size,
            speakerAttributionComplete,
            result: speakerAttributionComplete ? 'PASS' : 'FAIL_CLOSED',
          },
        )
        if (!speakerAttributionComplete) return ''
      }
    }

    const groupStyle = request.conversationType === 'GROUP'
      ? observeGroupStyle({
          recentGroupContext: window.messages.map((message) => ({
            text: message.text,
            speakerType: 'MEMBER' as const,
            eventId: message.messageId,
          })),
          // Style must observe the raw bounded ambient transcript, not the
          // quality-ranked/de-duplicated provider selection above.
          groupAmbientContext: this.ambient.entries(request.conversationId).map((entry) => ({
            text: entry.text,
            speakerType: entry.speakerType,
            eventId: entry.messageId,
          })),
        })
      : undefined

    const conversationDynamics = request.conversationType === 'GROUP'
      ? observeConversationDynamics({
          recentGroupContext: window.messages,
          groupAmbientContext: ambient,
          currentSpeakerLabel: label,
          currentRequesterId: request.requesterId,
        })
      : undefined
    const groupReplyPressure = conversationDynamics === undefined
      ? undefined
      : deriveGroupReplyPressure(conversationDynamics)

    if (conversationDynamics !== undefined) {
      emitDiagnostic(
        (line: string) => console.log(line),
        this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
        'CONVERSATION_DYNAMICS',
        {
          activeTurnCount: conversationDynamics.activeTurnCount,
          ambientLineCount: conversationDynamics.ambientLineCount,
          assistantRecent: conversationDynamics.assistantRecent,
          lastAssistantReplyTarget: conversationDynamics.lastAssistantReplyTarget,
          membersAfterAssistant: conversationDynamics.membersAfterAssistant,
          lastActiveRequester: conversationDynamics.lastActiveRequester,
          participation: conversationDynamics.participation,
          pace: conversationDynamics.pace,
          continuity: conversationDynamics.continuity,
          result: 'PASS',
        },
      )
      emitDiagnostic(
        (line: string) => console.log(line),
        this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
        'GROUP_REPLY_PRESSURE',
        {
          pressure: groupReplyPressure,
          participation: conversationDynamics.participation,
          pace: conversationDynamics.pace,
          result: 'PASS',
        },
      )
    }

    // A real mention is group history too: the next member to ask needs to see
    // that the question was already asked and what was answered.
    if (request.conversationType === 'GROUP' && !aliasWake) {
      this.ambient.append(request.conversationId, {
        messageId: request.messageId,
        speakerId: request.senderId,
        speakerType: 'MEMBER',
        publicDisplayName: request.publicDisplayName,
        text: question.text,
        timestamp: request.timestamp,
      })
    }

    if (!aliasWake) {
      this.context.append(request.conversationId, question, request.messageId)
    }

    const plannedView = plannedGroupText && groupImage?.status === 'PLANNED_VIEW' ? groupImage : undefined
    const generatedReference = plannedView ? 'PLANNED' : this.generatedGroupImages && addressedGroupText &&
      groupImage?.status !== 'PLANNED_NONE' &&
      (!request.quotedContext || request.quotedContext.speakerRelation === 'ASSISTANT')
      ? generatedImageReference(question.text) : undefined
    // A trusted Runtime failure to select an image is not a question for the
    // text model to guess at. Use the existing deterministic reply/ACK path.
    if (request.conversationType === 'GROUP' && request.explicitlyAddressed && !aliasWake && generatedReference !== 'EXPLICIT') {
      switch (request.metadata.imageAssociationStatus) {
        case 'AMBIGUOUS': return '你指的是哪张图片？请明确一下，或重发要看的图片再问我。'
        case 'UNAVAILABLE': return '我这边没有可用的图片，暂时无法确定你指的是哪张。请重发图片后再问我。'
        case 'UNSUPPORTED_REFERENCE': return '我目前无法读取这条图片引用，请重发要看的图片后再问我。'
        case 'INTENT_UNCERTAIN': return '我还不能确定你是否想让我看刚才的图片。请明确一下要看的图片和问题。'
      }
    }

    if (this.memory && !aliasWake) {
      deadline.mark('MEMORY_EXPLICIT')
      // Historical order: explicit memory intent short-circuits the chat turn,
      // then the message feeds the automatic extractor, then retrieval. All three
      // see the SAME canonical text the chat turn will see.
      const memoryRequest = {
        conversationType: request.conversationType,
        conversationId: request.conversationId,
        requesterId: request.requesterId,
        requesterRole: request.requesterRole,
        question: question.text,
        textShape,
        // The explicit-mutation gate needs the runtime's own mention verdict: an
        // explicit memory write requires this message to carry a
        // trusted bot mention token.
        mentionState: request.mentionState,
        botMentionSpanTrust: spanFacts.trust,
        botMentionSpanCount: spanFacts.spans.length,
        userContentSpanTrust: userContentSpan.trust,
        requestDeadline: deadline,
        msgIdToken,
        requestId,
        sourceMessageId: request.messageId,
        sourceOccurredAt: request.timestamp,
      }
      const selfAddress = this.memory.tryHandleSelfAddressPreference?.(memoryRequest) ?? { handled: false, reply: '' }
      if (selfAddress.handled) {
        return selfAddress.reply
      }
      const preference = this.memory.tryHandleRequesterPreference?.(memoryRequest) ?? { handled: false, reply: '' }
      if (preference.handled) return preference.reply
      const explicit = await this.memory.tryHandleExplicit(memoryRequest)
      if (explicit.handled) {
        return explicit.reply
      }
    }

    if (this.memory === null && preferenceFramingTrusted && preferenceIntent !== null) {
      const intent = preferenceIntent
      emitDiagnostic(
        (line: string) => console.log(line),
        this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
        'REQUESTER_PREFERENCE_MUTATION',
        { operation: intent.operation, preference: intent.preference, value: intent.value,
          role: request.requesterRole, result: 'FAIL', reason: 'STORE_UNAVAILABLE' },
      )
      return '记忆功能现在不可用，这个偏好暂时没法修改。'
    }

    if (!aliasWake && request.conversationType === 'GROUP') {
      const inspection = parseMemoryInspectionIntent(question.text)
      // Anchored list grammar never overlaps mutation commands. Preserve the
      // established mutation priority and the ordinary context / ACK lifecycle.
      if (inspection !== null && !isExplicitMemoryCommand(question.text)) {
        if (this.memory) {
          return renderMemoryInspection(this.memory.inspectRequesterMemory(request, inspection.page))
        }
        emitDiagnostic(
          (line: string) => console.log(line),
          this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
          'MEMORY_INSPECTION',
          {
            intent: inspection.intent, role: request.requesterRole,
            page: inspection.page, pageSize: MEMORY_INSPECTION_PAGE_SIZE,
            returnedCount: 0, hasMore: false, truncated: false,
            result: 'FAIL', reason: 'STORE_UNAVAILABLE',
          },
        )
        return '记忆功能现在不可用，暂时没法查看。'
      }
    }

    // The existing explicit-memory grammar already identifies a deterministic
    // GROUP-scoped mutation request. A non-owner cannot perform it, so this
    // clear Owner-only branch may explain the authorization boundary without an
    // extra model call. Other-member mutations do not satisfy the GROUP scope
    // contract here and continue through the normal safety/identity path.
    if (!aliasWake &&
        request.requesterRole !== 'OWNER' &&
        isExplicitMemoryCommand(question.text) &&
        GROUP_SCOPE_KEYWORDS.some((keyword) => question.text.includes(keyword))) {
      return renderOwnerEscalationHint('OWNER_ONLY_ACTION', assistantRuntime)
    }

    if (!aliasWake && await this.tryOwnerDispatch(request, question.text, deadline, msgIdToken)) {
      // Owner dispatch produces a separate proactive send, not a reply to this mention.
      this.corpusTurns.delete(request)
      return ''
    }

    if (generatedReference && (currentRequestMedia === undefined || generatedReference === 'EXPLICIT')) {
      const imageReply = await this.replyAboutGeneratedImage(
        request, question, generatedReference, deadline, requestId, plannedView?.referenceId)
      if (imageReply !== undefined) return imageReply
    }

    if (this.memory && !aliasWake) {
      if (request.conversationType === 'GROUP' && userContentSpan.trust !== 'VALID') {
        this.memory.reportUntrustedUserContentSpan(request.requesterRole)
      } else if (preferenceIntent === null || preferenceFramingTrusted) {
        // A rejected closed preference command must not re-enter persistence
        // through automatic extraction. Ordinary chat/context still continues.
        this.memory.observeHumanMessage({
          messageId: request.messageId,
          requestId,
          conversationType: request.conversationType,
          conversationId: request.conversationId,
          requesterId: request.requesterId,
          requesterRole: request.requesterRole,
          speakerLabel: label,
          text: question.text,
          timestamp: request.timestamp,
          chatTriggered: true,
        }, deadline, msgIdToken)
      }
    }

    const memory = this.memory && !aliasWake
      ? await this.memory.retrieveForChat({
          conversationType: request.conversationType,
          conversationId: request.conversationId,
          requesterId: request.requesterId,
          requesterRole: request.requesterRole,
          question: question.text,
          // READ PATH V2: the id generated once for this request. It is the same
          // value the write path already carries, so the read and the write of a
          // single turn can finally be joined.
          requestId,
        })
      : []
    const preferredAddressName = preferredAddressNameFromMemory(memory)
    const corpusTurn = this.corpusTurns.get(request)
    if (corpusTurn) corpusTurn.memoryUsed = memory.length > 0
    if (request.conversationType === 'GROUP' && !aliasWake) {
      emitDiagnostic(
        (line: string) => console.log(line),
        this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
        'REQUESTER_PROFILE',
        {
          requesterToken: identityToken(request.requesterId),
          observedDisplayNamePresent: sanitizePublicDisplayName(request.publicDisplayName) !== null,
          preferredAddressPresent: preferredAddressName !== null,
          preferredAddressSource: preferredAddressName === null ? 'NONE' : 'MEMORY_SELF_DECLARED',
          sameSubjectBinding: true,
        },
      )
    }

    const memberInteractionProfile = request.conversationType === 'GROUP'
      ? deriveMemberInteractionProfile({
          authorizedPersonalMemory: memory.filter((item) => item.scope === 'PERSONAL'),
          currentSpeakerLabel: label,
          recentRequesterActiveContext: mixedGroupContext?.requesterLocalContext ?? activeContext.currentRequester,
          groupStyle,
        })
      : undefined

    const searchActiveContext: SearchActiveContext = mixedGroupContext === undefined
      ? activeContext
      : {
          currentRequester: [...mixedGroupContext.requesterLocalContext],
          otherMembers: [],
        }
    // The receiver states the request facts and the deadline; every search
    // strategy decision below belongs to the search executor.
    const searchRequest = (searchDeadline: RequestDeadline): WebSearchExecutionRequest => ({
      question: question.text,
      recentContext: window.messages,
      ambient,
      authorizedMemory: memory,
      activeContext: searchActiveContext,
      conversationType: request.conversationType,
      quotedContext: request.quotedContext ?? null,
      conversationDynamics,
      runtimeTime,
      deadline: searchDeadline,
      msgIdToken,
      // READ PATH V2: the planner's structured provider call joins this request.
      requestId,
      mixedGroupContext,
      forbiddenValues: guardValues(request),
    })
    const webSearchResolution = aliasWake
      ? { plannerAction: 'UNAVAILABLE' as const }
      : await this.webSearch.execute({
          ...searchRequest(deadline),
          shadowInput: {
            canonicalQuestion: question.text,
            // These facts come from canonical admission and the local pipeline,
            // never from user-provided text. Reaching here proves handlers did
            // not consume this turn; alias wake takes the separate branch above.
            admission: {
              plannerEligible: true,
              plannerEnabled: this.webSearch.plannerAvailable,
              metadataComplete: request.requesterSource === 'Signature' &&
                request.senderId === request.requesterId &&
                request.requesterId.length > 0 && request.conversationId.length > 0 &&
                request.requesterId !== request.conversationId && request.messageId.length > 0 &&
                request.rawText !== undefined && spanFacts.trust === 'VALID' && spanFacts.spans.length > 0 &&
                userContentSpan.span != null,
              conversationType: request.conversationType,
              mentionState: request.mentionState,
              userContentSpanTrust: userContentSpan.trust,
              rawMessageType: request.metadata?.rawMessageType,
              aliasWake,
              sideEffectHandlingComplete: true,
            },
            recentContext: window.messages,
            currentRequesterActiveContext: activeContext.currentRequester,
            otherMemberActiveContext: activeContext.otherMembers,
            requesterLocalContext: mixedGroupContext?.requesterLocalContext,
            recentGroupAmbient: mixedGroupContext?.recentGroupAmbient,
            topicContext: mixedGroupContext?.topicContext,
            authorizedMemory: memory,
            // AgentRequest's normalized optional quote contract explicitly
            // omits absent quotes. Only this producer projects absence to null;
            // the pure classifier rejects unknown/undefined quote metadata.
            quotedContext: request.quotedContext ?? null,
            conversationDynamics,
          },
        })
    const webSearch = webSearchResolution.context
    const adaptiveSearchRecovery = webSearchResolution.plannerAction === 'DIRECT'
      ? {
          // Chat decides when a DIRECT draft may be retried; the search module
          // owns whether the recovery search runs and how it is budgeted.
          recover: (draft: string, recoveryDeadline?: RequestDeadline) =>
            this.webSearch.recover(searchRequest(recoveryDeadline ?? deadline), draft),
        }
      : undefined

    deadlineDiagnostics.preFinalRemainingMs = deadline.remainingMs()
    const replyOutcome: { value?: ChatReplyOutcome } = {}
    const answer = await this.chatService.reply(
      window.messages,
      question,
      {
        botDisplayName: config.botDisplayName,
        assistantRuntime,
        conversationType: request.conversationType,
        requesterRuntime: {
          conversationType: request.conversationType,
          conversationId: request.conversationId,
          requesterId: request.requesterId,
          requesterSource: request.requesterSource,
          speakerLabel: label,
          publicDisplayName: request.publicDisplayName ?? null,
          publicDisplayNameSource: request.publicDisplayNameSource ?? 'NONE',
          preferredAddressName,
          preferredAddressSource: preferredAddressName === null ? 'NONE' : 'MEMORY_SELF_DECLARED',
        },
        mention: mentionFact(request),
        quotedContext: request.quotedContext ?? null,
        ownerAliasWake: aliasWake,
        requesterRole: request.requesterRole,
        ownerConfigured: request.ownerConfigured,
        memory,
        ambient,
        currentSpeakerLabel: request.conversationType === 'GROUP' ? label : undefined,
        // A disabled or absent store is a runtime fact: the model may not claim a
        // long-term memory that this process does not have.
        persistentMemoryAvailable: this.memory !== null && this.memory.isEnabled,
        // An explicit mutation that succeeds returns above with its deterministic
        // Store-backed reply, so every ordinary Chat turn reaches this boundary
        // with no successful mutation evidence.
        memoryMutationThisTurn: 'NONE',
        runtimeTime,
        groupStyle,
        memberInteractionProfile,
        conversationDynamics,
        groupReplyPressure,
        ...(stageVoiceReply ? { responseMode: 'VOICE' as const } : {}),
        // Preserve the existing structural split for Planner/diagnostic callers.
        // The final GROUP prompt uses the explicit mixed context below, so these
        // legacy views are not rendered as an additional prompt section.
        currentRequesterActiveContext: request.conversationType === 'GROUP'
          ? activeContext.currentRequester
          : undefined,
        otherMemberActiveContext: request.conversationType === 'GROUP'
          ? activeContext.otherMembers
          : undefined,
        groupConversationContext: mixedGroupContext,
        groupVoiceOutput: request.conversationType === 'GROUP'
          ? this.canReplyWithVoice(request) ? 'AUTHORIZED_THIS_TURN' : this.voiceTts ? 'CONFIGURED' : 'UNAVAILABLE'
          : undefined,
        groupImageGenerationAvailable: request.conversationType === 'GROUP'
          ? await this.googleFlowImageGenerator?.isAvailable() ?? false : undefined,
        webSearch,
        adaptiveSearchRecovery,
        ...(continuationTurn?.kind === 'CONTINUE' ? { continuation: {
          unit: continuationTurn.unit, anchorRequestText: continuationTurn.anchorRequestText,
        } } : {}),
      },
      guardValues(request),
      this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-chat') : undefined,
      request.messageId,
      deadline,
      (outcome) => {
        replyOutcome.value = outcome
        if (corpusTurn) {
          corpusTurn.webSearchUsed = outcome.webSearchUsed ?? null
          corpusTurn.model = outcome.model ?? null
        }
      },
      currentRequestMedia,
      // READ PATH V2: not re-generated in ChatService; the same turn id travels
      // through prompt build, provider calls and the final answer diagnostic.
      requestId,
    )

    deadline.throwIfExpired()
    if (!aliasWake) {
      const identity = stageVoiceReply
        ? await stageVoiceReply(answer)
        : this.stageOutbound(request, answer, msgIdToken)
      const outcome = replyOutcome.value
      if (identity !== null && request.conversationType === 'GROUP' && preferenceFramingTrusted &&
          outcome?.text === answer && outcome.normalActiveGroupChat) {
        this.restartContinuity?.stage({ groupConversationId: request.conversationId,
          requesterId: request.requesterId }, question.text, identity)
      }
      // Missing outcome (legacy test/caller) is fail-closed, never guessed from text.
      if (identity !== null && continuationTurn !== undefined && outcome?.text === answer && outcome.normalActiveGroupChat) {
        if (continuationTurn.kind === 'CONTINUE') {
          this.continuationSessions.stageAdvance(continuationTurn, identity.outboundId)
        } else if (outcome.continuationCandidate && (outcome.boundaryType === 'PARAGRAPH' ||
            outcome.boundaryType === 'SENTENCE' || outcome.boundaryType === 'CODE_POINT')) {
          this.continuationSessions.stageStart(continuationTurn, question.text, outcome.boundaryType, identity.outboundId)
        }
      }
    }
    return answer
  }

  private stageOutbound(request: AgentRequest, answer: string, msgIdToken: string): OutboundIdentity | null {
    const outboundText = finalizeYeyeReply(answer)
    if (!outboundText) return null
    const identity = this.pendingOutbound.stage({
      requestMessageId: request.messageId,
      conversationType: request.conversationType,
      conversationId: request.conversationId,
      text: outboundText,
      timestamp: request.timestamp,
      ...(request.conversationType === 'GROUP' ? { assistantOrigin: 'GROUP_REPLY' as const } : {}),
      ...(request.conversationType === 'GROUP'
        ? { replyToSpeakerId: request.requesterId }
        : {}),
    })
    if (this.persistentLog) {
      new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver').writeStructured(
        'PENDING_OUTBOUND',
        { result: 'STAGED', chars: outboundText.length, msgIdToken },
        `outboundIdToken=${this.persistentLog.shortIdFor(identity.outboundId)}`,
      )
    }
    return identity
  }

  private logOwnerAliasWake(
    context: OwnerAliasWakeContext,
    reason: 'DETECTED' | 'COOLDOWN' | 'DUPLICATE' | 'SINGLE_FLIGHT' | 'GENERATED' | 'QUEUED' | 'GENERATION_FAILED' | 'QUEUE_FULL',
    cooldownAllowed: boolean,
    providerInvoked: boolean,
    result: 'PASS' | 'FAIL' | 'SKIP',
  ): void {
    emitDiagnostic(
      (line: string) => console.log(line),
      this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
      'GROUP_WAKE',
      {
        reason,
        matchedAliasClass: context.matchedAliasClass,
        conversationType: context.conversationType,
        cooldownAllowed,
        providerInvoked,
        result,
      },
    )
  }

  private async startGroupImageGeneration(
    generator: GoogleFlowImageGenerator,
    request: AgentRequest,
    grant: Extract<NonNullable<AgentRequest['groupImageGeneration']>, { grantId: string }>,
    edit: boolean,
    question: GroupMessage,
    deadline: RequestDeadline,
    msgIdToken: string,
  ): Promise<string> {
    const { conversationId, messageId } = request
    let originalPrompt = grant.prompt
    let lineageMessageId: string | undefined
    let referencePath: string | undefined
    if (edit) {
      const images = await this.generatedGroupImages?.recentInGroup(conversationId) ?? []
      const selection = selectGeneratedImageForEdit(images, grant.prompt, grant.referenceId)
      if ('error' in selection) return selection.error
      originalPrompt = selection.prompt
      lineageMessageId = selection.image.lineageMessageId ?? selection.image.messageId
      try {
        referencePath = await withRequestDeadline(deadline, () => generatedGroupImageReferencePath(selection.image))
      } catch {
        return '改图失败，参考图的本地文件已丢失、不可读或格式无效。'
      }
    }
    const needsContext = !edit && requiresGroupImageContext(originalPrompt)
    const appearance = needsContext ? '' : yeyeAppearanceForImagePrompt(originalPrompt)
    const prompt = originalPrompt + appearance + (edit ? IMAGE_EDIT_PROMPT_SUFFIX : '')
    const assembleContext = () => this.groupContextAssembler.assemble({
      groupConversationId: conversationId,
      requesterIdentity: request.requesterId,
      currentEventId: messageId,
      currentTurn: question,
      currentSpeakerLabel: question.senderName,
    })
    const input = referencePath !== undefined ? { referencePath } : needsContext ? {
      requestDeadline: deadline,
      resolvePrompt: async (signal: AbortSignal) => {
        deadline.mark(IMAGE_PROMPT_RESOLUTION_PHASE)
        const resolved = await resolveContextualGroupImagePrompt(
          this.chatService, originalPrompt, assembleContext(), msgIdToken, guardValues(request), deadline, signal,
        )
        if (resolved.status === 'SUCCESS') {
          // Later image references use the executable base as their subject description.
          originalPrompt = resolved.basePrompt
        }
        return resolved
      },
    } : {
      refinePrompt: () => refineGroupImagePrompt(
        this.chatService, originalPrompt, appearance, assembleContext(), msgIdToken, guardValues(request),
      ),
    }
    const logResolution = (result: ContextualImagePromptFailure['status'] | 'SUCCESS', flowStarted: boolean): void => {
      emitDiagnostic(console.log, this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
        'GROUP_IMAGE_PROMPT_RESOLUTION', {
          phase: IMAGE_PROMPT_RESOLUTION_PHASE, msgIdToken, result, flowStarted,
          budgetMs: REQUIRED_RESOLVE_BUDGET_MS, latencyMs: deadline.phaseLatencyMs(IMAGE_PROMPT_RESOLUTION_PHASE),
        })
    }
    const started = await withRequestDeadline(deadline, (signal) =>
      generator.start(conversationId, messageId, prompt, grant.outputFile, signal, input)).catch((error: unknown) => {
      if (deadline.phase === IMAGE_PROMPT_RESOLUTION_PHASE && isRequestDeadlineExceeded(error)) logResolution('TIMEOUT', false)
      throw error
    })
    if (started.status === 'DUPLICATE') return ''
    if (started.status === 'PROMPT_RESOLUTION_FAILED') {
      logResolution(started.reason, false)
      return IMAGE_PROMPT_FAILURE_REPLIES[started.reason]
    }
    if (started.status === 'GENERATION_FAILED') {
      this.logGroupImageGeneration(msgIdToken, started.status, started.error)
      return flowFailureReply(started.error, edit, generator.modelDisplayName)
    }

    if (needsContext) logResolution('SUCCESS', true)
    const taskKeyPrefix = started.taskKey.slice(0, 12)
    this.logGroupImageGeneration(msgIdToken, started.status, undefined, taskKeyPrefix)
    const target = {
      conversationType: 'GROUP' as const, conversationId,
      intent: GROUP_IMAGE_GENERATION, groupImageGrantId: grant.grantId,
    }
    const feedback = (reply: string): void => {
      const result = this.proactiveQueue.enqueue({ ...target, text: finalizeYeyeReply(reply, true) })
      if (!result.accepted) this.logGroupImageGeneration(msgIdToken, 'FAILED', result.reason)
    }

    // Only the detached task waits for Flow and the existing poll/ACK lifecycle.
    void started.completion.then(async (generated) => {
      if (!generated.success) {
        const failureStatus = generated.error === 'GENERATION_RESULT_UNKNOWN'
          ? 'GENERATION_RESULT_UNKNOWN'
          : 'GENERATION_FAILED'
        this.logGroupImageGeneration(msgIdToken, failureStatus, generated.error, taskKeyPrefix, generated.diagnostics)
        feedback(flowFailureReply(generated.error, edit, generator.modelDisplayName))
        return
      }

      this.logGroupImageGeneration(msgIdToken, 'IMAGE_READY')
      await this.generatedGroupImages?.recordGenerated({
        conversationId, messageId, requesterId: request.requesterId, originalPrompt,
        finalPrompt: generated.prompt, imagePath: generated.imagePath,
        ...(lineageMessageId === undefined ? {} : { lineageMessageId }),
      })
      const queued = this.proactiveQueue.enqueue({ ...target, text: '', imagePath: generated.imagePath })
      if (!queued.accepted) {
        this.generatedGroupImages?.observeDispatch(conversationId, generated.imagePath, 'FAILED')
        this.logGroupImageGeneration(msgIdToken, 'FAILED', queued.reason)
        feedback('图片已生成，但发送队列暂时无法接收。')
        return
      }
      const delivery = await this.ownerDispatchDelivery.wait(queued.item.taskId)
      if (delivery.status === 'DISPATCHED') {
        this.logGroupImageGeneration(msgIdToken, 'DISPATCHED')
      } else if (delivery.status === 'FAILED') {
        this.logGroupImageGeneration(msgIdToken, 'FAILED', delivery.errorCode)
        feedback('图片已生成，但微信派发失败。')
      } else {
        this.logGroupImageGeneration(msgIdToken, 'DISPATCH_UNKNOWN')
      }
    }).catch(() => this.logGroupImageGeneration(msgIdToken, 'FAILED', 'BACKGROUND_TASK_ERROR'))
    return edit ? '正在用 Google Flow 改图，生成后会尝试发到本群。'
      : '正在用 Google Flow 生图，生成后会尝试发到本群。'
  }

  private async replyAboutGeneratedImage(
    request: AgentRequest,
    question: GroupMessage,
    reference: NonNullable<ReturnType<typeof generatedImageReference>> | 'PLANNED',
    deadline: RequestDeadline,
    /** READ PATH V2 — the turn's correlation id; the vision call joins it. */
    requestId?: string,
    referenceId?: string,
  ): Promise<string | undefined> {
    const images = await this.generatedGroupImages?.recentInGroup(request.conversationId) ?? []
    const versions = latestGeneratedImageVersions(images.filter((image) =>
      image.lineageMessageId === undefined || image.dispatchStatus === 'DISPATCHED'))
    const candidates = versions.map((image) => {
      const original = images.find((record) => record.messageId === image.lineageMessageId)
      return {
        image,
        requesterId: image.requesterId === request.requesterId ? image.requesterId : original?.requesterId ?? image.requesterId,
        originalPrompt: original ? `${original.originalPrompt}\n${image.originalPrompt}` : image.originalPrompt,
      }
    })
    const selected = reference === 'PLANNED'
      ? referenceId === undefined
        ? candidates.length > 1 ? 'AMBIGUOUS' : candidates[0]
        : candidates.find(({ image }) => generatedImageEditId(image) === referenceId)
      : selectGeneratedImage(candidates, request.requesterId, question.text)
    if (selected === 'AMBIGUOUS') return '你指哪张图？可以说一下画的是什么。'
    if (!selected) return reference !== 'DEICTIC' ? '我在本群找不到对应的近期生图，暂时看不到画面。' : undefined
    const { image } = selected
    if (image.dispatchStatus === 'FAILED') return '那张图已经生成，但微信派发失败了。'
    if (image.dispatchStatus !== 'DISPATCHED') return '那张图已经生成，微信派发结果还没确认。'

    const unableToView = '我现在看不到那张图的画面，没法确认里面的细节。'
    const remainingMs = deadline.remainingMs() - 250
    if (!config.openAiImageModel || remainingMs <= 0) return unableToView
    const visionDeadline = new RequestDeadline(Math.min(remainingMs, 15_000))
    let media: GeneratedGroupImageInput | undefined
    try {
      media = await withRequestDeadline(visionDeadline, async (signal) => {
        const input = await readGeneratedGroupImage(image)
        if (signal.aborted) {
          input.bytes.fill(0)
          throw new Error('IMAGE_VIEW_DEADLINE')
        }
        return input
      })
      return await this.chatService.reply([], question, {
        botDisplayName: config.botDisplayName,
        conversationType: 'GROUP',
        mention: 'MENTIONED',
        requesterRole: request.requesterRole,
        ownerConfigured: request.ownerConfigured,
        assistantRuntime: createTrustedAssistantRuntimeFacts(config.botDisplayName, request.ownerConfigured,
          request.ownerDisplayName, request.assistantCreatorDisplayName ?? config.assistantCreatorDisplayName),
      }, guardValues(request), undefined, request.messageId, visionDeadline, undefined, media, requestId)
    } catch {
      return unableToView
    } finally {
      media?.bytes.fill(0)
    }
  }

  private logGroupImageGeneration(
    msgIdToken: string,
    status: 'GENERATING' | 'GENERATION_FAILED' | 'GENERATION_RESULT_UNKNOWN' | 'IMAGE_READY' | 'DISPATCHED' | 'FAILED' | 'DISPATCH_UNKNOWN',
    reason?: string,
    taskKeyPrefix?: string,
    diagnostics?: FlowCliFailureDiagnostics,
  ): void {
    const unavailable = 'unavailable'
    const isFailureOutcome = status === 'GENERATION_FAILED' || status === 'GENERATION_RESULT_UNKNOWN'
    const reconciliationRequired = diagnostics?.charged === 'maybe' ||
      diagnostics?.nextAction === 'reconcile' ||
      status === 'GENERATION_RESULT_UNKNOWN'
    try {
      emitDiagnostic(console.log, this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
        'GROUP_IMAGE_GENERATION', {
          msgIdToken, status, ...(reason === undefined ? {} : { reason }),
          ...(taskKeyPrefix === undefined ? {} : { taskKeyPrefix }),
          ...(isFailureOutcome ? {
            reconciliationStatus: reconciliationRequired ? 'PENDING_RECONCILIATION' : 'NONE',
            cliExitCode: diagnostics?.exitCode ?? unavailable,
            cliProcessErrorCode: diagnostics?.processErrorCode ?? unavailable,
            cliSignal: diagnostics?.signal ?? unavailable,
            cliKilled: diagnostics?.killed ?? unavailable,
            cliErrorClass: diagnostics?.errorClass ?? unavailable,
            cliProblemType: diagnostics?.problemType ?? unavailable,
            cliPhase: diagnostics?.phase ?? unavailable,
            cliTransport: diagnostics?.transport ?? unavailable,
            cliRoute: diagnostics?.route ?? unavailable,
            cliCharged: diagnostics?.charged ?? unavailable,
            cliNextAction: diagnostics?.nextAction ?? unavailable,
            cliOperationId: diagnostics?.operationId ?? unavailable,
            cliIncidentId: diagnostics?.incidentId ?? unavailable,
          } : {}),
        })
    } catch {
      // Diagnostics must not interrupt the response or enqueueing the failure feedback.
    }
  }

  private async tryOwnerDispatch(
    request: AgentRequest,
    question: string,
    deadline: RequestDeadline,
    msgIdToken: string,
  ): Promise<boolean> {
    if (!isAuthorizedOwnerGroupCommand(request)) {
      this.logOwnerDispatch('CHAT', 'FAIL', 'AUTHORIZATION', false)
      return false
    }
    if (!isOwnerDispatchCandidate(question)) {
      this.logOwnerDispatch('CHAT', 'PASS', 'FAST_PATH_CHAT', false)
      return false
    }
    if (this.ownerDispatchPlanner === null) {
      this.logOwnerDispatch('CHAT', 'FAIL', 'PLANNER_UNAVAILABLE', false)
      return false
    }

    let plan
    try {
      deadline.mark('OWNER_DISPATCH_PLANNER')
      plan = await this.ownerDispatchPlanner.plan(question, guardValues(request), deadline, msgIdToken)
      deadline.throwIfExpired()
    } catch (error) {
      if (isRequestDeadlineExceeded(error)) throw error
      this.logOwnerDispatch('CHAT', 'FAIL', 'PLANNER_EXCEPTION', true)
      return false
    }
    if (plan.result !== 'PASS' || plan.decision.action !== 'DISPATCH_NOW' || !plan.decision.message) {
      this.logOwnerDispatch('CHAT', plan.result === 'PASS' ? 'PASS' : 'FAIL', plan.failureReason ?? 'PLANNER_CHAT', true)
      return false
    }

    const queued = this.proactiveQueue.enqueue({
      conversationType: 'GROUP',
      conversationId: request.conversationId,
      text: plan.decision.message,
      // The current Owner command directly caused this send: a proactive-class
      // intent of its own, neither a reply nor an ambient interjection.
      intent: OWNER_COMMANDED_DISPATCH,
    })
    if (!queued.accepted) {
      this.logOwnerDispatch('DISPATCH_NOW', 'FAIL', queued.reason, true)
      this.logProactiveQueue('ENQUEUE', 'DROP', this.proactiveQueue.size, 'OWNER_DISPATCH')
      // A dispatch decision is still a handled command. Do not turn a full or
      // invalid queue into a second normal bot reply in the same inbound turn.
      return true
    }
    this.logOwnerDispatch('DISPATCH_NOW', 'PASS', 'ENQUEUED', true)
    this.logProactiveQueue('ENQUEUE', 'PASS', this.proactiveQueue.size, 'OWNER_DISPATCH')
    return true
  }

  private async tryOwnerPrivateDispatch(
    request: AgentRequest,
    deadline: RequestDeadline,
    msgIdToken: string,
  ): Promise<string> {
    const target = request.privateDispatchTargetConversationId?.trim() ?? ''
    if (!target) {
      this.logOwnerPrivateDispatch('DISPATCH', 'FAIL', 'TARGET_UNBOUND')
      return ''
    }
    if (!isGroupConversationId(target)) {
      this.logOwnerPrivateDispatch('DISPATCH', 'FAIL', 'TARGET_INVALID')
      return ''
    }
    if (this.ownerPrivateDispatchPlanner === null) {
      this.logOwnerPrivateDispatch('DISPATCH', 'FAIL', 'PLANNER_UNAVAILABLE')
      return ''
    }

    let plan
    try {
      deadline.mark('OWNER_PRIVATE_DISPATCH_PLANNER')
      plan = await this.ownerPrivateDispatchPlanner.plan(request.text, guardValues(request), deadline, msgIdToken)
      deadline.throwIfExpired()
    } catch (error) {
      if (isRequestDeadlineExceeded(error)) throw error
      this.logOwnerPrivateDispatch('DISPATCH', 'FAIL', 'PLANNER_EXCEPTION')
      return ''
    }

    if (plan.result !== 'PASS') {
      this.logOwnerPrivateDispatch('DISPATCH', 'FAIL', plan.failureReason ?? 'PLANNER_FAILED')
      return ''
    }
    const parsed = parseOwnerPrivateDispatchProtocol(
      formatOwnerPrivateDispatchProtocol(plan.decision),
      guardValues(request),
    )
    if (!parsed.valid) {
      this.logOwnerPrivateDispatch('DISPATCH', 'FAIL', parsed.failureReason)
      return ''
    }
    if (parsed.decision.action === 'NOOP') {
      this.logOwnerPrivateDispatch('NOOP', 'PASS', 'NOOP')
      return ''
    }

    const queued = this.proactiveQueue.enqueue({
      conversationType: 'GROUP',
      conversationId: target,
      text: parsed.decision.message ?? '',
      intent: OWNER_COMMANDED_DISPATCH,
    })
    if (!queued.accepted) {
      this.logOwnerPrivateDispatch('DISPATCH', 'FAIL', queued.reason)
      this.logProactiveQueue('ENQUEUE', 'DROP', this.proactiveQueue.size, 'OWNER_DISPATCH')
      return ''
    }
    this.logOwnerPrivateDispatch('DISPATCH', 'PASS', 'ENQUEUED')
    this.logProactiveQueue('ENQUEUE', 'PASS', this.proactiveQueue.size, 'OWNER_DISPATCH')
    return ''
  }

  private logOwnerPrivateDispatch(
    action: 'NOOP' | 'DISPATCH',
    result: 'PASS' | 'FAIL',
    reason: string,
  ): void {
    emitDiagnostic(
      (line: string) => console.log(line),
      this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
      'OWNER_PRIVATE_DISPATCH',
      { action, result, reason },
    )
  }

  private logOwnerDispatch(
    action: 'CHAT' | 'DISPATCH_NOW',
    result: 'PASS' | 'FAIL',
    reason: string,
    plannerInvoked: boolean,
  ): void {
    emitDiagnostic(
      (line: string) => console.log(line),
      this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
      'OWNER_DISPATCH',
      { action, result, reason, plannerInvoked },
    )
  }

  /**
   * Queue diagnostics carry only the trigger class — an enum-like token that
   * says how the enqueued answer came to exist. The matched trigger word, the
   * group message body and any raw identity never appear here.
   */
  private logProactiveQueue(
    operation: 'ENQUEUE' | 'CLAIM' | 'FINALIZE' | 'EXPIRE',
    result: 'PASS' | 'DROP',
    queueSize: number,
    triggerClass?: 'AMBIENT_NAME' | 'OWNER_DISPATCH',
  ): void {
    emitDiagnostic(
      (line: string) => console.log(line),
      this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-receiver') : undefined,
      'PROACTIVE_QUEUE',
      { operation, result, queueSize, ...(triggerClass === undefined ? {} : { triggerClass }) },
    )
  }

}

export class Stage14SFakeAgent implements AgentExecutor {
  public async complete(request: AgentRequest): Promise<string | null> {
    if (request.messageId === '14005') {
      return null
    }
    if (request.messageId === '14006') {
      throw new Error('stage14s synthetic Agent failure')
    }
    return `stage14s-reply:${request.conversationType}:${request.conversationId}`
  }
}

export interface ProductionReceiverOptions {
  pipeName: string
  mode: 'real' | 'fake'
  summaryPath?: string
  maxMessages?: number
  invalidOutboundMessageId?: string
  /**
   * Persistent runtime log override. Production uses the default
   * `%LOCALAPPDATA%\WeChatAgent\logs\agent-*.log` path; tests inject a temp
   * directory to keep noise out of the operator's profile.
   */
  persistentLog?: PersistentRuntimeLog
  /**
   * Returns the correlation mode resolved by the persistent log so the
   * receiver can record it once at boot without owning the log instance.
   */
  correlationState?: TokenCorrelationState
}

export function createProductionAgent(options: ProductionReceiverOptions): AgentExecutor {
  if (options.mode === 'fake') {
    return new Stage14SFakeAgent()
  }

  validateChatConfig()
  const chatSink = options.persistentLog
    ? new PersistentRuntimeLogSink(options.persistentLog, 'agent-chat')
    : undefined
  const chatService = new ChatService(config.openAiApiBase, config.openAiApiKey, config.openAiModel, chatSink)
  const webSearchPlanner = config.webSearchEnabled
    ? new WebSearchPlanner((system, user, deadline, msgIdToken, phase, _signal, requestId) =>
        chatService.completeStructured(system, user, deadline, msgIdToken, phase, undefined, requestId))
    : null
  const tavilyWebSearchProvider = config.webSearchEnabled && config.searchProvider === 'tavily'
    ? new TavilyWebSearchProvider(config.tavilyApiBase, config.tavilyApiKey)
    : null
  const searxngSearchProvider = config.webSearchEnabled && config.searxngEnabled
    ? new SearXNGSearchProvider(config.searxngApiBase, config.searxngEngines)
    : null
  let searchProvider: SearchProvider | null = null
  let searchFallbackProvider: SearchProvider | null = null
  if (config.webSearchEnabled && config.searchProvider === 'degoog') {
    searchProvider = new DegoogSearchProvider(config.degoogApiBase)
    searchFallbackProvider = searxngSearchProvider
  } else if (config.webSearchEnabled && config.searchProvider === 'searxng') {
    searchProvider = searxngSearchProvider
  }
  return new ProductionChatAgent(chatService, {
    interactionCorpus: config.interactionCorpusEnabled && options.pipeName === 'WeChat-Agent-Production' &&
      options.maxMessages === undefined && options.invalidOutboundMessageId === undefined
      ? new InteractionCorpusCollector({
          root: config.interactionCorpusDir,
          log: (fields) => emitDiagnostic(console.log,
            options.persistentLog ? new PersistentRuntimeLogSink(options.persistentLog, 'agent-corpus') : undefined,
            'INTERACTION_CORPUS', fields),
        })
      : undefined,
    restartContinuityStore: new RestartContinuityStore({
      filePath: config.restartContinuityFilePath,
      sink: options.persistentLog ? new PersistentRuntimeLogSink(options.persistentLog, 'agent-continuity') : undefined,
    }),
    memory: createMemoryService(chatService, options.persistentLog),
    persistentLog: options.persistentLog,
    webSearchPlanner,
    searchProvider,
    searchFallbackProvider,
    tavilyWebSearchProvider,
    searxngWebSearchProvider: searxngSearchProvider === null ? null : adaptSearchProvider(searxngSearchProvider),
    webSearchMaxResults: config.webSearchMaxResults,
    webSearchTimeoutMs: config.webSearchTimeoutMs,
    webSearchMaxContextChars: config.webSearchMaxContextChars,
    webPageFetchEnabled: config.webPageFetchEnabled,
    webPageFetchMaxResults: config.webPageFetchMaxResults,
    webPageFetchTimeoutMs: config.webPageFetchTimeoutMs,
    webPageFetchMaxCharsPerPage: config.webPageFetchMaxCharsPerPage,
    webPageFetchMaxTotalChars: config.webPageFetchMaxTotalChars,
    requestDeadlineMs: config.agentRequestDeadlineMs,
    runtimeTimeZone: config.agentTimeZone,
    ownerDispatchPlanner: new OwnerDispatchPlanner((system, user, deadline, msgIdToken, phase) => chatService.completeStructured(system, user, deadline, msgIdToken, phase)),
    ownerChatGroupDispatchPlanner: new OwnerChatGroupDispatchPlanner(
      (system, user, deadline, msgIdToken, phase) => chatService.completeStructured(system, user, deadline, msgIdToken, phase),
    ),
    ownerPrivateDispatchPlanner: new OwnerPrivateDispatchPlanner(
      (system, user, deadline, msgIdToken, phase) => chatService.completeStructured(system, user, deadline, msgIdToken, phase),
    ),
    voiceTts: doubaoTtsFromEnvironment(),
    googleFlowImageGenerator: config.googleFlowImageEnabled ? new GoogleFlowImageGenerator({
      executable: config.googleFlowExecutable,
      profile: config.googleFlowProfile,
      model: config.googleFlowModel,
    }) : undefined,
    generatedGroupImageStore: new GeneratedGroupImageStore(config.generatedGroupImageFilePath),
    topicCapsuleCompletion: (system, user, deadline, msgIdToken, phase) =>
      chatService.completeStructured(system, user, deadline, msgIdToken, phase),
  })
}

/**
 * Persistent memory runtime. A disabled or broken store degrades to "no memory"
 * with an explicit `[MEMORY_STORE]` diagnostic instead of failing chat.
 *
 * The same persistent sink the receiver, transport and chat already use is
 * injected here, so every memory decision is durable as well as visible on
 * stdout: one sink, one component (`agent-memory`), no second logger.
 *
 * Retrieval makes NO provider call. `MemoryService.retrieveForChat` authorizes,
 * budgets and returns the working set; the final chat turn is the only model
 * call an active request makes. The two remaining structured completions here
 * are the automatic extractor and the explicit "记住" mutation parser, both of
 * which are write-path and unchanged.
 */
export function createMemoryService(
  chatService: ChatService,
  persistentLog?: PersistentRuntimeLog,
): MemoryService | null {
  const sink = persistentLog ? new PersistentRuntimeLogSink(persistentLog, 'agent-memory') : undefined
  if (!config.memoryEnabled) {
    emitDiagnostic(
      (line: string) => console.log(line),
      sink,
      'MEMORY_STORE',
      {
        operation: 'INIT',
        result: 'FAIL',
        reason: 'DISABLED_BY_CONFIG',
        source: 'WECHAT_MEMORY_ENABLED',
        enabled: false,
      },
    )
    return null
  }

  const store = new MemoryStore({
    filePath: config.memoryFilePath,
    pathSource: config.memoryPathSource,
    sink,
  })
  return new MemoryService({
    store,
    extractor: new MemoryExtractor((system, user, deadline, msgIdToken, phase) => chatService.completeStructured(system, user, deadline, msgIdToken, phase)),
    mutate: (system, user, deadline, msgIdToken, phase) => chatService.completeStructured(system, user, deadline, msgIdToken, phase),
    backgroundTimeoutMs: config.memoryBackgroundTimeoutMs,
    enableTimer: true,
    sink,
  })
}

export async function runProductionReceiver(options: ProductionReceiverOptions): Promise<void> {
  const persistentLog = options.persistentLog ?? new PersistentRuntimeLog({ fileBaseName: 'agent' })
  const correlation = persistentLog.correlationState
  persistentLog.write(
    'agent-receiver',
    'TOKEN_CORRELATION',
    {
      mode: correlation.sharedSalt ? 'SHARED' : 'PROCESS_LOCAL',
      saltBytes: correlation.saltBytes,
    },
  )
  persistentLog.write(
    'agent-receiver',
    'RECEIVER_LIFECYCLE',
    { result: 'STARTED', phase: 'boot' },
    `pipeName=${options.pipeName} mode=${options.mode}`,
  )

  const agent = createProductionAgent({ ...options, persistentLog })
  // A long-lived receiver has no reader for the per-event transport summary: the
  // array would otherwise retain one object per message for the lifetime of the
  // process. Full collection is kept only for a run that declares what it is for —
  // an explicit summary export or a bounded maxMessages run.
  const summaryCollection = options.summaryPath !== undefined || options.maxMessages !== undefined
    ? 'FULL'
    : 'DISABLED'
  persistentLog.write(
    'agent-receiver',
    'TRANSPORT_SUMMARY_MODE',
    {
      result: summaryCollection,
      summaryPathConfigured: options.summaryPath !== undefined,
      bounded: options.maxMessages !== undefined,
    },
  )
  const transport = new ProductionAgentTransportServer({
    pipeName: options.pipeName,
    agent,
    imageIntentHandler: agent instanceof ProductionChatAgent ? (request, signal) => agent.planImageIntent(request, signal) : undefined,
    ownerChatHandler: agent.ownerChatHandler,
    summaryPath: options.summaryPath,
    maxMessages: options.maxMessages,
    invalidOutboundMessageId: options.invalidOutboundMessageId,
    persistentLog,
    summaryCollection,
  })

  await transport.start()
  const maxMessages = options.maxMessages
  if (maxMessages !== undefined) {
    while (transport.isRunning) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    await transport.waitForStop()
    persistentLog.write(
      'agent-receiver',
      'RECEIVER_LIFECYCLE',
      { result: 'STOPPED', phase: 'shutdown' },
      `pipeName=${options.pipeName} reason=max-messages-reached`,
    )
    persistentLog.flush()
    persistentLog.dispose()
    return
  }

  await new Promise<void>((resolve) => {
    const shutdown = (): void => {
      persistentLog.write(
        'agent-receiver',
        'RECEIVER_LIFECYCLE',
        { result: 'STOPPED', phase: 'shutdown' },
        `pipeName=${options.pipeName} reason=signal`,
      )
      persistentLog.flush()
      persistentLog.dispose()
      void transport.stop().finally(resolve)
    }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  })
}

function parseOptions(argv: string[]): ProductionReceiverOptions {
  const [pipeName, mode = 'real', summaryPath, maxMessagesText, invalidOutboundMessageId] = argv
  if (!pipeName || (mode !== 'real' && mode !== 'fake')) {
    throw new Error('Usage: production-agent-receiver <pipeName> [real|fake] [summaryPath] [maxMessages] [invalidOutboundMessageId]')
  }

  const parsedMaxMessages = maxMessagesText ? Number.parseInt(maxMessagesText, 10) : undefined
  if (maxMessagesText && (parsedMaxMessages === undefined || !Number.isInteger(parsedMaxMessages))) {
    throw new Error('maxMessages must be a positive integer')
  }
  if (maxMessagesText && parsedMaxMessages !== undefined && parsedMaxMessages <= 0) {
    throw new Error('maxMessages must be a positive integer')
  }

  return {
    pipeName,
    mode,
    summaryPath,
    maxMessages: parsedMaxMessages,
    invalidOutboundMessageId,
  }
}

if (process.argv[1]?.endsWith('production-agent-receiver.js')) {
  runProductionReceiver(parseOptions(process.argv.slice(2))).catch((error: unknown) => {
    console.error(`[PRODUCTION_AGENT_RECEIVER_ERROR] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
