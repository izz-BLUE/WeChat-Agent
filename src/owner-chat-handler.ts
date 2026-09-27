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
  isOwnerChatGroupDispatchCandidate,
  isRecentOwnerGroupAssistantDuplicate,
  parseOwnerChatGroupDispatchProtocol,
  resolveExplicitOwnerChatGroupTarget,
  type OwnerChatGroupDispatchPlannerLike,
} from './owner-chat-group-dispatch-planner.js'
import { identityToken } from './identity-observer.js'
import { OWNER_COMMANDED_DISPATCH, type ProactiveGroupQueue, type ProactiveQueueEnqueueResult } from './proactive-group-queue.js'
import type { DiagnosticFields } from './persistent-runtime-log.js'

export interface OwnerChatGroupDispatchOptions {
  planner: OwnerChatGroupDispatchPlannerLike
  queue: ProactiveGroupQueue
  getTargetGroupParticipationContext?: (
    conversationId: string,
    forbiddenConversationIds: readonly string[],
  ) => OwnerGroupParticipationContext
  diagnose?: (event: string, fields: DiagnosticFields) => void
}

interface OwnerChatGroupDispatchDecisionFields {
  plannerInvoked: boolean
  action: 'CHAT' | 'DISPATCH_NOW'
  targetRecheck: 'NOT_RUN' | 'PASS' | 'FAIL'
  enqueueResult: 'NOT_REACHED' | 'ACCEPTED' | 'REJECTED' | 'ERROR'
}

/**
 * Local operator chat has an optional, explicit Owner-commanded group dispatch
 * capability. Without both dependencies it retains the original ChatService path.
 */
export class OwnerChatHandler implements OwnerChatHandlerLike {
  public constructor(
    private readonly chatService: ChatService,
    private readonly botDisplayName: string,
    private readonly groupDispatch?: OwnerChatGroupDispatchOptions,
  ) {}

  public async handle(request: OwnerChatRequest): Promise<string> {
    const assistantRuntime = createTrustedAssistantRuntimeFacts(
      this.botDisplayName,
      request.authority.ownerConfigured,
      request.authority.ownerDisplayName,
      request.authority.creatorDisplayName,
    )
    const replyNormally = (): Promise<string> => this.chatService.replyOwnerChat(
      request.text,
      request.recentContext,
      assistantRuntime,
      request.requestId,
    )
    const groups = request.observedGroups
    const groupDispatch = this.groupDispatch
    if (!groupDispatch || !groups?.length) return replyNormally()
    if (groups.some((group) => group.conversationId.length > 0 &&
        (request.text.includes(group.conversationId) ||
          request.recentContext.some((message) => message.text.includes(group.conversationId)) ||
          groups.some((item) => item.displayName.includes(group.conversationId))))) {
      return '这个请求暂时无法处理。'
    }
    const requestToken = identityToken(request.requestId).slice(0, 6)
    const state: OwnerChatGroupDispatchDecisionFields = {
      plannerInvoked: false,
      action: 'CHAT',
      targetRecheck: 'NOT_RUN',
      enqueueResult: 'NOT_REACHED',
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
    const ordinaryFallback = (targetToken: string): Promise<string> => {
      logDecision(targetToken)
      return replyNormally()
    }

    if (!isOwnerChatGroupDispatchCandidate(request.text, groups)) {
      return ordinaryFallback('NONE')
    }

    // Resolve from the current Owner request before reading any group context.
    const resolvedTarget = resolveExplicitOwnerChatGroupTarget(request.text, groups)
    if (resolvedTarget === null) return ordinaryFallback('NONE')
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
      return ordinaryFallback(targetToken)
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
      return ordinaryFallback(targetToken)
    }
    state.action = plan.decision.action
    if (plan.result !== 'PASS' || plan.decision.action !== 'DISPATCH_NOW') {
      return ordinaryFallback(targetToken)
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
      return ordinaryFallback(targetToken)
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
      return ordinaryFallback(targetToken)
    }
    state.targetRecheck = 'PASS'

    // Planner implementations are injectable; keep the exact-duplicate guard at
    // the side-effect boundary as well as in the real Planner's repair flow.
    if (isRecentOwnerGroupAssistantDuplicate(parsed.decision.message, participationContext)) {
      return ordinaryFallback(targetToken)
    }

    let queued: ProactiveQueueEnqueueResult
    try {
      queued = groupDispatch.queue.enqueue({
        conversationType: 'GROUP',
        conversationId: target[0]!.conversationId,
        text: parsed.decision.message,
        intent: OWNER_COMMANDED_DISPATCH,
      })
    } catch {
      state.enqueueResult = 'ERROR'
      logDecision(targetToken)
      return '这条消息暂时没能加入发送队列。'
    }
    state.enqueueResult = queued.accepted ? 'ACCEPTED' : 'REJECTED'
    logDecision(targetToken)
    return queued.accepted
      ? `已加入「${target[0]!.displayName}」发送队列。`
      : '这条消息暂时没能加入发送队列。'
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
