import { createTrustedAssistantRuntimeFacts } from './assistant-identity.js'
import type { ChatService } from './chat.js'
import type { OwnerChatHandlerLike, OwnerChatRequest } from './owner-chat-contract.js'
import {
  isOwnerChatGroupDispatchCandidate,
  parseOwnerChatGroupDispatchProtocol,
  type OwnerChatGroupDispatchPlannerLike,
} from './owner-chat-group-dispatch-planner.js'
import { OWNER_COMMANDED_DISPATCH, type ProactiveGroupQueue, type ProactiveQueueEnqueueResult } from './proactive-group-queue.js'

/**
 * Local operator chat has an optional, explicit Owner-commanded group dispatch
 * capability. Without both dependencies it retains the original ChatService path.
 */
export class OwnerChatHandler implements OwnerChatHandlerLike {
  public constructor(
    private readonly chatService: ChatService,
    private readonly botDisplayName: string,
    private readonly groupDispatch?: {
      planner: OwnerChatGroupDispatchPlannerLike
      queue: ProactiveGroupQueue
    },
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
    if (!this.groupDispatch || !groups?.length) return replyNormally()
    if (groups.some((group) => group.conversationId.length > 0 &&
        (request.text.includes(group.conversationId) ||
          request.recentContext.some((message) => message.text.includes(group.conversationId)) ||
          groups.some((item) => item.displayName.includes(group.conversationId))))) {
      return '这个请求暂时无法处理。'
    }
    if (!isOwnerChatGroupDispatchCandidate(request.text, groups)) return replyNormally()

    // Multiple named targets are a multi-group or ambiguous request. With an
    // identical display name, only an explicit token can disambiguate it.
    const named = groups.filter((group) => request.text.includes(group.displayName))
    const tokensInRequest = groups.filter((group) => request.text.includes(group.groupToken))
    if (new Set(named.map((group) => group.displayName)).size > 1 ||
        tokensInRequest.length > 1 ||
        (named.length > 1 && tokensInRequest.length !== 1)) return replyNormally()

    const visibleCatalog = groups.map(({ groupToken, displayName }) => ({ groupToken, displayName }))
    const forbiddenValues = groups.map((group) => group.conversationId)
    let plan
    try {
      plan = await this.groupDispatch.planner.plan(request.text, visibleCatalog, request.requestId)
    } catch {
      return replyNormally()
    }
    if (plan.result !== 'PASS' || plan.decision.action !== 'DISPATCH_NOW') return replyNormally()

    // Revalidate at the side-effect boundary, including fake planner implementations.
    const parsed = parseOwnerChatGroupDispatchProtocol(
      `ACTION=DISPATCH_NOW\nTARGET_TOKEN=${plan.decision.targetToken}\nMESSAGE=${plan.decision.message}`,
      visibleCatalog,
      forbiddenValues,
    )
    if (parsed.result !== 'PASS' || parsed.decision.action !== 'DISPATCH_NOW') return replyNormally()
    const target = groups.filter((group) => group.groupToken === parsed.decision.targetToken)
    if (target.length !== 1 ||
        groups.filter((group) => group.conversationId === target[0]!.conversationId).length !== 1 ||
        (!request.text.includes(target[0]!.displayName) &&
          !request.text.includes(target[0]!.groupToken)) ||
        (groups.filter((group) => group.displayName === target[0]!.displayName).length > 1 &&
          !request.text.includes(target[0]!.groupToken)) ||
        (tokensInRequest.length === 1 && tokensInRequest[0]!.groupToken !== target[0]!.groupToken)) {
      return replyNormally()
    }

    let queued: ProactiveQueueEnqueueResult
    try {
      queued = this.groupDispatch.queue.enqueue({
        conversationType: 'GROUP',
        conversationId: target[0]!.conversationId,
        text: parsed.decision.message,
        intent: OWNER_COMMANDED_DISPATCH,
      })
    } catch {
      return '这条消息暂时没能加入发送队列。'
    }
    return queued.accepted
      ? `已加入「${target[0]!.displayName}」发送队列。`
      : '这条消息暂时没能加入发送队列。'
  }
}
