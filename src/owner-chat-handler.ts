import { createTrustedAssistantRuntimeFacts } from './assistant-identity.js'
import type { ChatService } from './chat.js'
import type { OwnerChatHandlerLike, OwnerChatRequest } from './owner-chat-contract.js'
import {
  emptyOwnerGroupParticipationContext,
  ownerGroupParticipationAmbientChars,
  ownerGroupParticipationAssistantRecentCount,
  ownerGroupParticipationForbiddenAliases,
  type OwnerGroupParticipationContext,
} from './owner-chat-group-participation-context.js'
import {
  isExplicitOwnerChatGroupOperation,
  isOwnerChatGroupDispatchCandidate,
  isRecentOwnerGroupAssistantDuplicate,
  parseOwnerChatGroupDispatchProtocol,
  resolveExplicitOwnerChatGroupTarget,
  type OwnerChatGroupDispatchPlannerLike,
} from './owner-chat-group-dispatch-planner.js'
import { identityToken } from './identity-observer.js'
import { OWNER_COMMANDED_DISPATCH, type ProactiveGroupQueue, type ProactiveQueueEnqueueResult } from './proactive-group-queue.js'
import type { DiagnosticFields } from './persistent-runtime-log.js'
import { ownerDispatchDeliveryText, type OwnerDispatchDeliveryTracker } from './owner-dispatch-delivery.js'

export interface OwnerChatGroupDispatchOptions {
  planner: OwnerChatGroupDispatchPlannerLike
  queue: ProactiveGroupQueue
  deliveryTracker?: OwnerDispatchDeliveryTracker
  getTargetGroupParticipationContext?: (
    conversationId: string,
    forbiddenConversationIds: readonly string[],
  ) => OwnerGroupParticipationContext
  diagnose?: (event: string, fields: DiagnosticFields) => void
}

const IMAGE_COMMAND = /^\/发图(?:\s|$)/u
const IMAGE_COMMAND_SYNTAX = /^\/发图\s+([^|\r\n]+)\|\s*([^\r\n]+)$/u
const LOCAL_IMAGE_PATH = /^[A-Za-z]:[\\/][^\u0000-\u001f<>:"|?*]+\.(?:jpe?g|png)$/iu
const GROUP_RECIPIENT = /^[A-Za-z0-9_-]+@chatroom$/u

/**
 * Deterministic replies for every terminal dispatch failure. An explicit
 * group operation must never re-enter ordinary Owner Chat generation, so
 * resolution, context, planner and queue failures each map to one of these.
 */
const OWNER_CHAT_GROUP_DISPATCH_ERRORS = {
  TARGET_CATALOG_UNAVAILABLE: '当前没有可用的群目录，无法执行这次群发送。',
  TARGET_NOT_FOUND: '没有在当前群目录里找到这个群，无法执行这次群发送。',
  TARGET_AMBIGUOUS: '这个群名对应多个群，无法确定发送目标。',
  CONTEXT_FAILURE: '群消息上下文暂时无法读取，已取消这次群发送。',
  PLANNER_CHAT_REJECTED: '这个群发送请求没有生成有效的群消息，已取消。',
  PLANNER_INVALID: '这个群发送请求没有生成有效的群消息，已取消。',
  PLANNER_FAILURE: '群消息生成暂时失败，已取消这次群发送。',
  DUPLICATE_REPAIR_FAILED: '生成的群消息与近期消息重复，为避免重复刷屏已取消发送。',
  QUEUE_REJECTED: '这条消息暂时没能加入发送队列。',
} as const

type OwnerChatGroupDispatchAdmission = 'NOT_DISPATCH' | 'EXPLICIT_TERMINAL'

type OwnerChatGroupDispatchOutcome =
  | 'NOT_RUN'
  | 'SENT'
  | 'SEND_RATE_LIMITED'
  | 'SEND_DISABLED'
  | 'SEND_CIRCUIT_OPEN'
  | 'SEND_FAILED'
  | 'DELIVERY_STATUS_UNKNOWN'
  | keyof typeof OWNER_CHAT_GROUP_DISPATCH_ERRORS

interface OwnerChatGroupDispatchDecisionFields {
  admission: OwnerChatGroupDispatchAdmission
  plannerInvoked: boolean
  action: 'CHAT' | 'DISPATCH_NOW'
  targetRecheck: 'NOT_RUN' | 'PASS' | 'FAIL'
  enqueueResult: 'NOT_REACHED' | 'ACCEPTED' | 'REJECTED' | 'ERROR'
  outcome: OwnerChatGroupDispatchOutcome
}

/**
 * Local operator chat has an optional, explicit Owner-commanded group dispatch
 * capability. Without both dependencies it retains the original ChatService path.
 * Once a request is admitted as an explicit group operation it enters terminal
 * dispatch mode: the reply is a deterministic delivery status or a deterministic
 * dispatch error, never ordinary Owner Chat generation.
 */
export class OwnerChatHandler implements OwnerChatHandlerLike {
  public constructor(
    private readonly chatService: ChatService,
    private readonly botDisplayName: string,
    private readonly groupDispatch?: OwnerChatGroupDispatchOptions,
  ) {}

  public async handle(request: OwnerChatRequest, signal?: AbortSignal): Promise<string> {
    if (IMAGE_COMMAND.test(request.text.trimStart())) {
      return this.dispatchImage(request, signal)
    }

    const assistantRuntime = createTrustedAssistantRuntimeFacts(
      this.botDisplayName,
      request.authority.ownerConfigured,
      request.authority.ownerDisplayName,
      request.authority.creatorDisplayName,
    )
    const replyNormally = (): Promise<string> => this.chatService.replyOwnerChat(
      request.text,
      request.recentContext.filter((message) =>
        message.role !== 'user' || !IMAGE_COMMAND.test(message.text.trimStart())),
      assistantRuntime,
      request.requestId,
    )
    const groupDispatch = this.groupDispatch
    if (!groupDispatch) return replyNormally()
    const groups = request.observedGroups
    if (groups?.length &&
        groups.some((group) => group.conversationId.length > 0 &&
          (request.text.includes(group.conversationId) ||
            request.recentContext.some((message) => message.text.includes(group.conversationId)) ||
            groups.some((item) => item.displayName.includes(group.conversationId))))) {
      return '这个请求暂时无法处理。'
    }
    const admission: OwnerChatGroupDispatchAdmission =
      isExplicitOwnerChatGroupOperation(request.text) ||
        isOwnerChatGroupDispatchCandidate(request.text, groups ?? [])
        ? 'EXPLICIT_TERMINAL'
        : 'NOT_DISPATCH'
    const requestToken = identityToken(request.requestId).slice(0, 6)
    const state: OwnerChatGroupDispatchDecisionFields = {
      admission,
      plannerInvoked: false,
      action: 'CHAT',
      targetRecheck: 'NOT_RUN',
      enqueueResult: 'NOT_REACHED',
      outcome: 'NOT_RUN',
    }
    let decisionLogged = false
    const logDecision = (targetToken: string): void => {
      if (decisionLogged) return
      decisionLogged = true
      this.diagnose('OWNER_CHAT_GROUP_DISPATCH_DECISION', {
        requestToken,
        targetToken,
        ...state,
      })
    }
    const finish = (outcome: OwnerChatGroupDispatchOutcome, targetToken: string, reply: string): string => {
      state.outcome = outcome
      logDecision(targetToken)
      return reply
    }

    if (admission === 'NOT_DISPATCH') {
      logDecision('NONE')
      return replyNormally()
    }

    // Terminal dispatch mode: an explicit group operation ends in a
    // deterministic delivery status or a deterministic dispatch error. Ordinary
    // Owner Chat generation is unreachable below this point regardless of
    // what the Planner decides or how target resolution, context or the
    // queue fail.
    if (!groups?.length) {
      return finish('TARGET_CATALOG_UNAVAILABLE', 'NONE',
        OWNER_CHAT_GROUP_DISPATCH_ERRORS.TARGET_CATALOG_UNAVAILABLE)
    }
    const resolvedTarget = resolveExplicitOwnerChatGroupTarget(request.text, groups)
    if (resolvedTarget === null) {
      return groups.filter((group) => request.text.includes(group.displayName) ||
          request.text.includes(group.groupToken)).length > 1
        ? finish('TARGET_AMBIGUOUS', 'NONE', OWNER_CHAT_GROUP_DISPATCH_ERRORS.TARGET_AMBIGUOUS)
        : finish('TARGET_NOT_FOUND', 'NONE', OWNER_CHAT_GROUP_DISPATCH_ERRORS.TARGET_NOT_FOUND)
    }
    const targetToken = resolvedTarget.groupToken
    const visibleCatalog = groups.map(({ groupToken, displayName }) => ({ groupToken, displayName }))

    let participationContext: OwnerGroupParticipationContext
    try {
      participationContext = groupDispatch.getTargetGroupParticipationContext === undefined
        ? emptyOwnerGroupParticipationContext()
        : groupDispatch.getTargetGroupParticipationContext(
            resolvedTarget.conversationId,
            groups.map((group) => group.conversationId),
          )
    } catch {
      this.diagnoseContext(targetToken, emptyOwnerGroupParticipationContext(), 'FAIL')
      return finish('CONTEXT_FAILURE', targetToken, OWNER_CHAT_GROUP_DISPATCH_ERRORS.CONTEXT_FAILURE)
    }
    this.diagnoseContext(targetToken, participationContext, 'PASS')

    state.plannerInvoked = true
    let plan
    try {
      plan = await groupDispatch.planner.plan(
        request.text,
        visibleCatalog,
        requestToken,
        participationContext,
        { groupToken: targetToken, displayName: resolvedTarget.displayName },
      )
    } catch {
      return finish('PLANNER_FAILURE', targetToken, OWNER_CHAT_GROUP_DISPATCH_ERRORS.PLANNER_FAILURE)
    }
    state.action = plan.decision.action
    if (plan.result !== 'PASS') {
      const outcome: OwnerChatGroupDispatchOutcome =
        plan.failureReason === 'DUPLICATE_RECENT_ASSISTANT' ? 'DUPLICATE_REPAIR_FAILED'
          : plan.failureReason === 'COMPLETION_ERROR' || plan.failureReason === 'PROVIDER_CONTROL_MARKUP'
            ? 'PLANNER_FAILURE'
            : 'PLANNER_INVALID'
      return finish(outcome, targetToken, OWNER_CHAT_GROUP_DISPATCH_ERRORS[outcome])
    }
    if (plan.decision.action !== 'DISPATCH_NOW') {
      return finish('PLANNER_CHAT_REJECTED', targetToken,
        OWNER_CHAT_GROUP_DISPATCH_ERRORS.PLANNER_CHAT_REJECTED)
    }

    // Revalidate the protocol and the pre-resolved Owner target at the side-effect boundary.
    const forbiddenValues = [
      ...groups.map((group) => group.conversationId),
      ...ownerGroupParticipationForbiddenAliases(participationContext),
    ]
    const parsed = parseOwnerChatGroupDispatchProtocol(
      `ACTION=DISPATCH_NOW\nTARGET_TOKEN=${plan.decision.targetToken}\nMESSAGE=${plan.decision.message}`,
      visibleCatalog,
      forbiddenValues,
    )
    if (parsed.result !== 'PASS' || parsed.decision.action !== 'DISPATCH_NOW') {
      state.targetRecheck = 'FAIL'
      return finish('PLANNER_INVALID', targetToken, OWNER_CHAT_GROUP_DISPATCH_ERRORS.PLANNER_INVALID)
    }
    const target = groups.filter((group) => group.groupToken === parsed.decision.targetToken)
    if (target.length !== 1 ||
        target[0]!.groupToken !== resolvedTarget.groupToken ||
        groups.filter((group) => group.conversationId === target[0]!.conversationId).length !== 1 ||
        (!request.text.includes(target[0]!.displayName) &&
          !request.text.includes(target[0]!.groupToken)) ||
        (groups.filter((group) => group.displayName === target[0]!.displayName).length > 1 &&
          !request.text.includes(target[0]!.groupToken))) {
      state.targetRecheck = 'FAIL'
      return finish('PLANNER_INVALID', targetToken, OWNER_CHAT_GROUP_DISPATCH_ERRORS.PLANNER_INVALID)
    }
    state.targetRecheck = 'PASS'

    // Planner implementations are injectable; keep the exact-duplicate guard at
    // the side-effect boundary as well as in the real Planner's repair flow.
    if (isRecentOwnerGroupAssistantDuplicate(parsed.decision.message, participationContext)) {
      return finish('DUPLICATE_REPAIR_FAILED', targetToken,
        OWNER_CHAT_GROUP_DISPATCH_ERRORS.DUPLICATE_REPAIR_FAILED)
    }

    let queued: ProactiveQueueEnqueueResult
    if (signal?.aborted) return finish('QUEUE_REJECTED', targetToken, OWNER_CHAT_GROUP_DISPATCH_ERRORS.QUEUE_REJECTED)
    try {
      queued = groupDispatch.queue.enqueue({
        conversationType: 'GROUP',
        conversationId: target[0]!.conversationId,
        text: parsed.decision.message,
        intent: OWNER_COMMANDED_DISPATCH,
      })
    } catch {
      state.enqueueResult = 'ERROR'
      return finish('QUEUE_REJECTED', targetToken, OWNER_CHAT_GROUP_DISPATCH_ERRORS.QUEUE_REJECTED)
    }
    state.enqueueResult = queued.accepted ? 'ACCEPTED' : 'REJECTED'
    if (!queued.accepted) return finish('QUEUE_REJECTED', targetToken, OWNER_CHAT_GROUP_DISPATCH_ERRORS.QUEUE_REJECTED)
    const delivery = await (groupDispatch.deliveryTracker?.wait(queued.item.taskId, signal) ??
      Promise.resolve({ status: 'UNKNOWN' as const }))
    const outcome = delivery.status === 'FAILED' ? delivery.errorCode
      : delivery.status === 'SENT' ? 'SENT' : 'DELIVERY_STATUS_UNKNOWN'
    return finish(outcome, targetToken, ownerDispatchDeliveryText(target[0]!.displayName, delivery))
  }

  private async dispatchImage(request: OwnerChatRequest, signal?: AbortSignal): Promise<string> {
    const match = IMAGE_COMMAND_SYNTAX.exec(request.text.trim())
    const target = match?.[1]?.trim()
    const imagePath = match?.[2]?.trim()
    if (!target || !imagePath || !LOCAL_IMAGE_PATH.test(imagePath) || imagePath.length > 2046) {
      return '请使用 /发图 群名或群 token | 本地 JPG 或 PNG 的绝对路径。'
    }

    const dispatch = this.groupDispatch
    if (!dispatch) return '当前无法派发群图片。'
    const groups = request.observedGroups
    if (!groups?.length) return OWNER_CHAT_GROUP_DISPATCH_ERRORS.TARGET_CATALOG_UNAVAILABLE
    const matches = groups.filter((group) => group.groupToken === target || group.displayName === target)
    if (matches.length > 1) return OWNER_CHAT_GROUP_DISPATCH_ERRORS.TARGET_AMBIGUOUS
    const group = matches[0]
    if (!group || group.conversationId.length > 255 || !GROUP_RECIPIENT.test(group.conversationId)) {
      return OWNER_CHAT_GROUP_DISPATCH_ERRORS.TARGET_NOT_FOUND
    }
    if (signal?.aborted) return OWNER_CHAT_GROUP_DISPATCH_ERRORS.QUEUE_REJECTED

    let queued: ProactiveQueueEnqueueResult
    try {
      queued = dispatch.queue.enqueue({
        conversationType: 'GROUP',
        conversationId: group.conversationId,
        text: '',
        imagePath,
        intent: OWNER_COMMANDED_DISPATCH,
      })
    } catch {
      return OWNER_CHAT_GROUP_DISPATCH_ERRORS.QUEUE_REJECTED
    }
    if (!queued.accepted) return OWNER_CHAT_GROUP_DISPATCH_ERRORS.QUEUE_REJECTED
    const delivery = await (dispatch.deliveryTracker?.wait(queued.item.taskId, signal) ??
      Promise.resolve({ status: 'UNKNOWN' as const }))
    return ownerDispatchDeliveryText(group.displayName, delivery, true)
  }

  private diagnoseContext(
    targetToken: string,
    context: OwnerGroupParticipationContext,
    result: 'PASS' | 'FAIL',
  ): void {
    const style = context.groupStyle
    this.diagnose('OWNER_CHAT_GROUP_CONTEXT', {
      targetToken,
      contextMode: context.contextMode,
      ambientAvailable: context.availableCount,
      ambientSelected: context.selectedCount,
      ambientChars: ownerGroupParticipationAmbientChars(context),
      assistantRecentCount: ownerGroupParticipationAssistantRecentCount(context),
      groupStyleSampleCount: style.sampleCount,
      groupStyleMessageLength: style.messageLength,
      groupStyleLineBreakDensity: style.lineBreakDensity,
      groupStyleEmojiDensity: style.emojiDensity,
      groupStylePunctuationDensity: style.punctuationDensity,
      groupStyleLatinMix: style.latinMix,
      result,
    })
  }

  private diagnose(event: string, fields: DiagnosticFields): void {
    try {
      this.groupDispatch?.diagnose?.(event, fields)
    } catch {
      // Operational diagnostics are fail-open and must never affect Owner Chat.
    }
  }
}
