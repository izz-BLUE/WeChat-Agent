import {
  MIN_FINAL_ANSWER_BUDGET_MS,
  type ChatPromptMessage,
  type ChatWebSearchContext,
  type MemoryPromptItem,
} from './chat.js'
import type { GroupMessage } from './context.js'
import type { AmbientLine } from './group-ambient-context.js'
import type { GroupConversationContext } from './group-conversation-context.js'
import type { ConversationDynamicsProfile } from './conversation-dynamics.js'
import type { QuotedContext } from './message-contract.js'
import type { RuntimeTimeFacts } from './runtime-time.js'
import { isRequestDeadlineExceeded, RequestDeadline, withRequestDeadline } from './request-deadline.js'
import {
  answerNeedsSameDayReview,
  buildWebSearchContext,
  enrichWebSearchResultsWithPageEvidence,
  hasSameDayNewsDateAnchor,
  normalizeWebSearchResults,
  rankWebSearchResults,
  resolvePublishedLocalDate,
  WebSearchError,
  type WebPageDnsLookup,
  type WebPageFetchImplementation,
  type WebSearchFailureReason,
  type WebSearchMode,
  type WebSearchProvider,
  type WebSearchQueryOrigin,
  type WebSearchResult,
  type WebSearchWindow,
} from './web-search.js'
import { adaptSearchProvider, SearchProviderError, type SearchProvider } from './search-provider.js'
import {
  formatWebSearchDecisionProtocol,
  parseWebSearchDecisionProtocol,
  type StructuredCompletion,
  type WebSearchDecision,
  type WebSearchPlannerLike,
  type WebSearchRecencyWindow,
} from './web-search-planner.js'
import { classifyWebSearchShadowCandidate, type WebSearchShadowInput } from './web-search-router.js'
import { AdaptiveSearchRecoveryGate, isAdaptiveSearchCandidate } from './adaptive-search.js'
import {
  assessRetrievalQuality,
  RetrievalQualityGate,
  type RetrievalQualityDecision,
  type RetrievalQualityGateDecision,
  type RetrievalQualityGateInput,
  type RetrievalQualityGateLike,
  type RetrievalQualitySignals,
} from './retrieval-quality.js'
import { config } from './config.js'
import {
  emitDiagnostic,
  PersistentRuntimeLogSink,
  type DiagnosticFields,
  type PersistentRuntimeLog,
} from './persistent-runtime-log.js'

export const MIN_SEARCH_FALLBACK_BUDGET_MS = 3_000
export const MIN_ALT_QUERY_SEARCH_BUDGET_MS = 3_000
export const MIN_PAGE_FETCH_BUDGET_MS = 2_500
export const MIN_ADAPTIVE_SEARCH_RECOVERY_BUDGET_MS = MIN_FINAL_ANSWER_BUDGET_MS * 3
export const MIN_RETRIEVAL_QUALITY_GATE_BUDGET_MS = 2_500
export const MIN_RETRIEVAL_RETRY_BUDGET_MS = 3_000

export interface SearchProviderFallbackBudget {
  remainingMs: number
  reservedFinalAnswerMs: number
  availableFallbackBudgetMs: number
  minimumFallbackBudgetMs: number
  effectiveFallbackTimeoutMs: number
  result: 'RUN' | 'SKIP'
}

export function calculateSearchProviderFallbackBudget(
  remainingMs: number,
  webSearchTimeoutMs: number,
): SearchProviderFallbackBudget {
  const safeRemainingMs = Math.max(0, remainingMs)
  const availableFallbackBudgetMs = Math.max(0, safeRemainingMs - MIN_FINAL_ANSWER_BUDGET_MS)
  const effectiveFallbackTimeoutMs = Math.min(
    Math.max(0, webSearchTimeoutMs),
    availableFallbackBudgetMs,
  )
  return {
    remainingMs: safeRemainingMs,
    reservedFinalAnswerMs: MIN_FINAL_ANSWER_BUDGET_MS,
    availableFallbackBudgetMs,
    minimumFallbackBudgetMs: MIN_SEARCH_FALLBACK_BUDGET_MS,
    effectiveFallbackTimeoutMs,
    result: availableFallbackBudgetMs >= MIN_SEARCH_FALLBACK_BUDGET_MS ? 'RUN' : 'SKIP',
  }
}

/**
 * Bound one provider call to the search-stage budget while keeping the parent
 * RequestDeadline as the authoritative whole-request timeout. The local timer
 * is important for providers that do not honor their numeric timeout field.
 */
async function withSearchStageBudget<T>(
  deadline: RequestDeadline,
  budgetMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const effectiveBudgetMs = Math.min(
    Math.max(1, Math.floor(budgetMs)),
    Math.max(1, deadline.remainingMs()),
  )
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const operationPromise = withRequestDeadline(deadline, (deadlineSignal) => {
    const abortFromDeadline = (): void => controller.abort()
    if (deadlineSignal.aborted) {
      controller.abort()
    }
    deadlineSignal.addEventListener('abort', abortFromDeadline, { once: true })
    return operation(controller.signal).finally(() => {
      deadlineSignal.removeEventListener('abort', abortFromDeadline)
    })
  })
  const budgetTimeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new WebSearchError('TIMEOUT'))
    }, effectiveBudgetMs)
  })
  try {
    return await Promise.race([operationPromise, budgetTimeout])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

function dateDaysBefore(localDate: string, days: number): string {
  const date = new Date(`${localDate}T00:00:00Z`)
  if (Number.isNaN(date.getTime())) {
    return localDate
  }
  date.setUTCDate(date.getUTCDate() - days)
  return date.toISOString().slice(0, 10)
}

export type SearchPlannerAction = 'DIRECT' | 'SEARCH' | 'UNAVAILABLE'

/** The receiver-facing result of one search stage. */
export interface WebSearchResolution {
  context?: ChatWebSearchContext
  plannerAction: SearchPlannerAction
}

/** The bounded requester-separated active transcript used by Planner and final Chat. */
export interface SearchActiveContext {
  currentRequester: readonly ChatPromptMessage[]
  otherMembers: readonly ChatPromptMessage[]
}

/**
 * Everything one search stage needs from the receiver. It is request-scoped
 * facts plus the request deadline; no receiver instance is reachable from here.
 */
export interface WebSearchExecutionRequest {
  question: string
  recentContext: readonly GroupMessage[]
  ambient: readonly AmbientLine[]
  authorizedMemory: readonly MemoryPromptItem[]
  activeContext: SearchActiveContext
  conversationType: 'GROUP' | 'DIRECT'
  quotedContext: QuotedContext | null
  conversationDynamics?: ConversationDynamicsProfile
  runtimeTime: RuntimeTimeFacts
  deadline: RequestDeadline
  msgIdToken: string
  /** READ PATH V2 — the Agent request this search stage belongs to, when known. */
  requestId?: string
  mixedGroupContext?: GroupConversationContext
  /** Runtime-only identity values that must never reach a provider or a log. */
  forbiddenValues: readonly string[]
  shadowInput?: WebSearchShadowInput
  /** Present only for the bounded adaptive-recovery entry. */
  forcedDecision?: WebSearchDecision
}

export interface WebSearchExecutorOptions {
  planner: WebSearchPlannerLike | null
  /** Structured completion shared by the retrieval-quality and adaptive gates. */
  completeStructured: StructuredCompletion
  retrievalQualityGate?: RetrievalQualityGateLike | null
  /** Provider-neutral seam used by production configuration. */
  searchProvider?: SearchProvider | null
  /** Provider-neutral fallback, normally SearXNG for Degoog. */
  searchFallbackProvider?: SearchProvider | null
  tavilyWebSearchProvider?: WebSearchProvider | null
  searxngWebSearchProvider?: WebSearchProvider | null
  maxResults?: number
  timeoutMs?: number
  maxContextChars?: number
  pageFetchEnabled?: boolean
  pageFetchMaxResults?: number
  pageFetchTimeoutMs?: number
  pageFetchMaxCharsPerPage?: number
  pageFetchMaxTotalChars?: number
  pageFetchImplementation?: WebPageFetchImplementation
  pageDnsLookup?: WebPageDnsLookup
  persistentLog?: PersistentRuntimeLog | null
}

/**
 * Search execution: Planner decision, primary/alternate queries, provider
 * fallback, page evidence, retrieval quality and the bounded retry, plus the
 * DIRECT-draft recovery entry. The receiver only starts a stage and consumes
 * the result; every search-internal budget rule lives here.
 */
export class WebSearchExecutor {
  private readonly planner: WebSearchPlannerLike | null
  private readonly adaptiveSearchGate: AdaptiveSearchRecoveryGate
  private readonly retrievalQualityGate: RetrievalQualityGateLike
  private readonly configuredSearchProvider: (WebSearchProvider & { readonly providerName: string }) | null
  private readonly configuredSearchFallbackProvider: (WebSearchProvider & { readonly providerName: string }) | null
  private readonly tavilyWebSearchProvider: WebSearchProvider | null
  private readonly searxngWebSearchProvider: WebSearchProvider | null
  private readonly webSearchMaxResults: number
  private readonly webSearchTimeoutMs: number
  private readonly webSearchMaxContextChars: number
  private readonly webPageFetchEnabled: boolean
  private readonly webPageFetchMaxResults: number
  private readonly webPageFetchTimeoutMs: number
  private readonly webPageFetchMaxCharsPerPage: number
  private readonly webPageFetchMaxTotalChars: number
  private readonly webPageFetchImplementation: WebPageFetchImplementation | undefined
  private readonly webPageDnsLookup: WebPageDnsLookup | undefined
  private readonly persistentLog: PersistentRuntimeLog | null

  public constructor(options: WebSearchExecutorOptions) {
    this.planner = options.planner
    this.persistentLog = options.persistentLog ?? null
    this.adaptiveSearchGate = new AdaptiveSearchRecoveryGate(options.completeStructured)
    this.retrievalQualityGate = options.retrievalQualityGate ?? new RetrievalQualityGate(options.completeStructured)
    this.configuredSearchProvider = options.searchProvider === undefined || options.searchProvider === null
      ? null
      : adaptSearchProvider(options.searchProvider)
    this.configuredSearchFallbackProvider =
      options.searchFallbackProvider === undefined || options.searchFallbackProvider === null
        ? null
        : adaptSearchProvider(options.searchFallbackProvider)
    this.tavilyWebSearchProvider = options.tavilyWebSearchProvider ?? null
    this.searxngWebSearchProvider = options.searxngWebSearchProvider ?? null
    this.webSearchMaxResults = options.maxResults ?? config.webSearchMaxResults
    this.webSearchTimeoutMs = options.timeoutMs ?? config.webSearchTimeoutMs
    this.webSearchMaxContextChars = options.maxContextChars ?? config.webSearchMaxContextChars
    this.webPageFetchEnabled = options.pageFetchEnabled ?? false
    this.webPageFetchMaxResults = Math.min(3, Math.max(0, Math.floor(options.pageFetchMaxResults ?? config.webPageFetchMaxResults)))
    this.webPageFetchTimeoutMs = options.pageFetchTimeoutMs ?? config.webPageFetchTimeoutMs
    this.webPageFetchMaxCharsPerPage = options.pageFetchMaxCharsPerPage ?? config.webPageFetchMaxCharsPerPage
    this.webPageFetchMaxTotalChars = options.pageFetchMaxTotalChars ?? config.webPageFetchMaxTotalChars
    this.webPageFetchImplementation = options.pageFetchImplementation
    this.webPageDnsLookup = options.pageDnsLookup
  }

  /** Whether a Planner is wired at all; the receiver reports this as a request fact. */
  public get plannerAvailable(): boolean {
    return this.planner !== null
  }

  /**
   * DIRECT-draft recovery entry. It keeps its own candidate pre-filter, budget
   * floor and gate; only the execution below is shared with the first round.
   */
  public async recover(
    input: WebSearchExecutionRequest,
    draft: string,
  ): Promise<ChatWebSearchContext | undefined> {
    const { deadline, msgIdToken } = input
    const candidate = isAdaptiveSearchCandidate(draft)
    const logRecovery = (fields: Record<string, string | number | boolean | null | undefined>): void => {
      this.diagnose('ADAPTIVE_SEARCH_RECOVERY', {
        candidate,
        plannerOriginally: 'DIRECT',
        searchAlreadyUsed: false,
        attempt: 0,
        remainingMs: Math.max(0, deadline.remainingMs()),
        msgIdToken,
        ...fields,
      })
    }

    if (!candidate) {
      logRecovery({ decision: 'SKIPPED', reason: 'NO_KNOWLEDGE_GAP', searchMode: 'NONE' })
      return undefined
    }
    if (deadline.remainingMs() < MIN_ADAPTIVE_SEARCH_RECOVERY_BUDGET_MS) {
      logRecovery({ decision: 'SKIPPED', reason: 'INSUFFICIENT_DEADLINE_BUDGET', searchMode: 'NONE' })
      return undefined
    }

    const forbiddenValues = input.forbiddenValues
    const redact = (value: string): string => {
      let safe = value
      for (const forbidden of forbiddenValues.filter((item) => item.length > 0).sort((left, right) => right.length - left.length)) {
        safe = safe.split(forbidden).join('[REDACTED_INTERNAL_VALUE]')
      }
      return safe
    }
    const gate = await this.adaptiveSearchGate.decide(
      {
        question: redact(input.question),
        draft: redact(draft),
        authorizedMemory: input.authorizedMemory.map((item) => ({ ...item, content: redact(item.content) })),
      },
      forbiddenValues,
      deadline,
      msgIdToken,
      // READ PATH V2: the recovery gate sees authorized memory, so its provider
      // call must join the same request as the memory read that produced it.
      input.requestId,
    )
    if (gate.result !== 'PASS') {
      logRecovery({ decision: 'KEEP_DIRECT', reason: `GATE_${gate.failureReason ?? 'FAIL_CLOSED'}`, searchMode: 'NONE' })
      return undefined
    }
    if (gate.decision.action !== 'SEARCH_RECOVERY' || gate.decision.query === null) {
      logRecovery({ decision: 'KEEP_DIRECT', reason: gate.decision.reasonCode, searchMode: 'NONE' })
      return undefined
    }

    logRecovery({
      decision: 'SEARCH',
      reason: gate.decision.reasonCode,
      searchMode: gate.decision.mode,
      queryChars: gate.decision.query.length,
    })
    const decision: WebSearchDecision = {
      action: 'SEARCH',
      reasonCode: 'KNOWLEDGE_UNCERTAIN',
      query: gate.decision.query,
      alternateQuery: null,
      mode: gate.decision.mode,
      recencyWindow: gate.decision.recencyWindow,
    }
    const result = await this.execute({ ...input, forcedDecision: decision })
    const passed = result.context?.status === 'PASS' && result.context.results.length > 0
    this.diagnose('ADAPTIVE_SEARCH_RECOVERY', {
      candidate: true,
      plannerOriginally: 'DIRECT',
      searchAlreadyUsed: false,
      attempt: 1,
      result: passed ? 'PASS' : 'FAILED',
      providerResultCount: result.context?.results.length ?? 0,
      msgIdToken,
    })
    return passed ? result.context : undefined
  }

  /** One search stage: Planner (or a forced decision), execution, quality, delivery. */
  public async execute(input: WebSearchExecutionRequest): Promise<WebSearchResolution> {
    const {
      question, recentContext, ambient, authorizedMemory, activeContext, conversationDynamics,
      runtimeTime, deadline, msgIdToken, mixedGroupContext, forcedDecision, shadowInput,
    } = input
    if (this.planner === null && forcedDecision === undefined) {
      return { plannerAction: 'UNAVAILABLE' }
    }

    let decision: WebSearchDecision
    let decisionResult: 'PASS' | 'FAIL' = 'PASS'
    let failureReason: string = 'NONE'
    let plannerAttempts = 0
    if (forcedDecision !== undefined) {
      decision = forcedDecision
    } else {
      deadline.mark('WEB_SEARCH_PLANNER')
      const routerStartedAt = performance.now()
      const shadow = classifyWebSearchShadowCandidate(shadowInput)
      const routerLatencyMs = Math.max(0, performance.now() - routerStartedAt)
      let shadowPlannerAction: SearchPlannerAction = 'UNAVAILABLE'
      let shadowPlannerFailureCategory = 'PLANNER_EXCEPTION'
      const plannerStartedAt = performance.now()
      try {
        const planner = await this.planner!.plan(
          {
            question,
            recentContext,
            ambient,
            authorizedMemory,
            runtimeTime,
            currentRequesterActiveContext: input.conversationType === 'GROUP'
              ? activeContext.currentRequester
              : undefined,
            otherMemberActiveContext: input.conversationType === 'GROUP'
              ? activeContext.otherMembers
              : undefined,
            groupConversationContext: mixedGroupContext,
            quotedContext: input.quotedContext,
            conversationDynamics,
          },
          input.forbiddenValues,
          deadline,
          msgIdToken,
          input.requestId,
        )
        deadline.throwIfExpired()
        const revalidated = parseWebSearchDecisionProtocol(
          formatWebSearchDecisionProtocol(planner.decision),
          input.forbiddenValues,
        )
        decision = planner.result === 'PASS' && revalidated.valid
          ? revalidated.decision
          : { action: 'DIRECT' as const, query: null, reasonCode: 'DIRECT_SUFFICIENT' as const, mode: 'GENERAL' as const, recencyWindow: 'NONE' as const }
        decisionResult = planner.result === 'PASS' && revalidated.valid ? 'PASS' : 'FAIL'
        failureReason = planner.result === 'PASS' && !revalidated.valid
          ? revalidated.failureReason
          : planner.failureReason ?? 'NONE'
        plannerAttempts = planner.attempts ?? 1
        shadowPlannerAction = decisionResult === 'PASS' ? decision.action : 'UNAVAILABLE'
        // Only fixed categories may enter shadow telemetry, even for injected planners.
        shadowPlannerFailureCategory = decisionResult === 'PASS' ? 'NONE'
          : ['INVALID_PROTOCOL', 'IDENTITY_GUARD', 'COMPLETION_ERROR', 'PROVIDER_CONTROL_MARKUP'].includes(failureReason)
            ? failureReason : 'PLANNER_FAILURE'
      } finally {
        // Planner resolution includes protocol revalidation, but excludes the router.
        const plannerLatencyMs = Math.max(0, performance.now() - plannerStartedAt)
        const comparisonEligible = shadow.candidateRoute === 'DIRECT_BYPASS'
        const disagreement = comparisonEligible && shadowPlannerAction !== 'DIRECT'
        this.diagnose('WEB_SEARCH_ROUTE_SHADOW', {
          mode: 'SHADOW',
          candidateRoute: shadow.candidateRoute,
          candidateReason: shadow.reason,
          plannerInvoked: true,
          plannerAction: shadowPlannerAction,
          // Abstentions are not agreements and must not enter the comparison denominator.
          comparisonEligible,
          agreement: comparisonEligible && shadowPlannerAction === 'DIRECT',
          disagreement,
          reviewRequired: disagreement,
          plannerFailureCategory: shadowPlannerAction === 'UNAVAILABLE' && deadline.expired()
            ? 'REQUEST_DEADLINE' : shadowPlannerFailureCategory,
          plannerLatencyMs,
          // Planner's result contract contains no usage. Input tokens may be
          // joined offline from existing PROVIDER_CACHE_USAGE diagnostics;
          // absent output/total usage is never estimated or filled with zero.
          plannerInputTokens: 'NOT_AVAILABLE',
          plannerOutputTokens: 'NOT_AVAILABLE',
          plannerTotalTokens: 'NOT_AVAILABLE',
          routerLatencyMs,
          proofChars: shadow.candidateRoute === 'DIRECT_BYPASS' ? shadow.proofChars : 0,
          msgIdToken,
        })
      }
    }
    this.diagnose('WEB_SEARCH_DECISION', {
      action: decision.action,
      result: decisionResult,
      reasonCode: decision.reasonCode,
      queryChars: decision.query?.length ?? 0,
      plannerAttempts,
      failureReason,
      msgIdToken,
    })

    if (decision.action !== 'SEARCH' || decision.query === null) {
      return {
        plannerAction: forcedDecision === undefined && decisionResult === 'PASS' ? 'DIRECT' : 'UNAVAILABLE',
      }
    }

    const { mode, query } = decision
    const alternateQuery = decision.alternateQuery?.trim() || null
    const recencyWindow: WebSearchRecencyWindow = decision.recencyWindow
    const sameDayNews = mode === 'NEWS_RECENT' && recencyWindow === 'DAY_1' &&
      /今天|今日|本日|当天|\btoday\b/iu.test(question) &&
      /新闻|消息|动态|快讯|资讯|报道|热点|大事件?|发布|进展|\b(?:news|headlines)\b/iu.test(question)
    const primaryWindow: WebSearchWindow = recencyWindow === 'DAY_1'
      ? 'DAY_1'
      : recencyWindow === 'DAY_3'
        ? 'DAY_3'
        : 'GENERAL'
    const windows = primaryWindow === 'DAY_1' ? ['DAY_1', 'DAY_3'] as const : [primaryWindow] as const
    // Provider routing is resolved once from the primary query and reused for
    // the alternate query. The two logical queries must keep identical mode,
    // recency, and provider-routing semantics.
    const preferSearXng = mode === 'GENERAL' && /\p{Script=Han}/u.test(decision.query)
    const providerCandidates = this.configuredSearchProvider !== null
      ? [this.configuredSearchProvider, this.configuredSearchFallbackProvider]
      : preferSearXng
        ? [this.searxngWebSearchProvider, this.tavilyWebSearchProvider]
        : [this.tavilyWebSearchProvider, this.searxngWebSearchProvider]
    const providers: WebSearchProvider[] = []
    for (const candidate of providerCandidates) {
      if (candidate !== null && !providers.includes(candidate)) {
        providers.push(candidate)
      }
    }
    const plannedQueryCount = alternateQuery === null ? 1 : 2
    const failed = (window: WebSearchWindow) => ({
      used: true as const,
      status: 'FAILED' as const,
      results: [] as const,
      maxContextChars: this.webSearchMaxContextChars,
      mode,
      window,
    })

    if (providers.length === 0) {
      this.logWebSearchMultiQuery({
        plannedQueryCount,
        executedQueryCount: 0,
        skippedQueryCount: plannedQueryCount,
        primaryResultCount: 0,
        alternateResultCount: 0,
        mergedResultCount: 0,
        dedupedResultCount: 0,
        result: 'SKIPPED',
      }, msgIdToken)
      this.logWebSearchExecution(mode, primaryWindow, 1, 'FAILED', 0, msgIdToken)
      this.logWebSearch('FAIL', 0, 'DISABLED', msgIdToken)
      this.logWebSearchContext(0, 0, false, msgIdToken)
      return { context: failed(primaryWindow), plannerAction: 'SEARCH' as const }
    }

    // Preserve the existing primary-search behavior. Only the optional
    // alternate query gets a hard search-stage ceiling that leaves the final
    // answer reserve untouched.
    const alternateSearchStageDeadlineAt = deadline.deadlineAt - MIN_FINAL_ANSWER_BUDGET_MS
    const primary = await this.executeWebSearchQuery(
      decision.query,
      'PRIMARY',
      mode,
      primaryWindow,
      windows,
      providers,
      runtimeTime,
      deadline,
      deadline.deadlineAt,
      msgIdToken,
    )

    let alternate: {
      status: 'PASS' | 'FAILED' | 'SKIPPED'
      results: WebSearchResult[]
      window: WebSearchWindow
    } = {
      status: 'SKIPPED',
      results: [],
      window: primary.window,
    }
    let skippedQueryCount = 0
    if (alternateQuery !== null) {
      const availableAlternateBudgetMs = Math.max(0, deadline.remainingMs() - MIN_FINAL_ANSWER_BUDGET_MS)
      if (availableAlternateBudgetMs >= MIN_ALT_QUERY_SEARCH_BUDGET_MS) {
        alternate = await this.executeWebSearchQuery(
          alternateQuery,
          'ALTERNATE',
          mode,
          primaryWindow,
          windows,
          providers,
          runtimeTime,
          deadline,
          alternateSearchStageDeadlineAt,
          msgIdToken,
        )
      } else {
        skippedQueryCount = 1
        this.diagnose('OPTIONAL_STAGE_BUDGET', {
          stage: 'ALTERNATE_QUERY_SEARCH',
          remainingMs: Math.max(0, deadline.remainingMs()),
          reservedFinalAnswerMs: MIN_FINAL_ANSWER_BUDGET_MS,
          availableAlternateBudgetMs,
          minimumAlternateBudgetMs: MIN_ALT_QUERY_SEARCH_BUDGET_MS,
          result: 'SKIP',
          msgIdToken,
        })
      }
    }

    const merged = [...primary.results, ...alternate.results]
    if (merged.length === 0) {
      this.logWebSearchMultiQuery({
        plannedQueryCount,
        executedQueryCount: plannedQueryCount - skippedQueryCount,
        skippedQueryCount,
        primaryResultCount: primary.results.length,
        alternateResultCount: alternate.results.length,
        mergedResultCount: 0,
        dedupedResultCount: 0,
        result: skippedQueryCount > 0 ? 'SKIPPED' : 'PARTIAL',
      }, msgIdToken)
      return { context: failed(alternate.window ?? primary.window), plannerAction: 'SEARCH' as const }
    }

    // Each provider response is normalized before this merge. Normalize once
    // more at the boundary so cross-query URL canonicalization is guaranteed;
    // P2.4 then performs title deduplication, reranking, and source-id repair.
    const normalizedMerged = normalizeWebSearchResults(merged)
    const ranked = rankWebSearchResults(normalizedMerged, {
      query: decision.query,
      alternateQuery,
      mode,
      window: primary.window,
      runtimeLocalDate: runtimeTime.localDate,
      runtimeUtcIso: runtimeTime.utcIso,
      runtimeTimeZone: runtimeTime.timeZone,
    })
    const multiQueryResult = skippedQueryCount > 0 ? 'PARTIAL' : 'PASS'
    this.logWebSearchMultiQuery({
      plannedQueryCount,
      executedQueryCount: plannedQueryCount - skippedQueryCount,
      skippedQueryCount,
      primaryResultCount: primary.results.length,
      alternateResultCount: alternate.results.length,
      mergedResultCount: merged.length,
      dedupedResultCount: ranked.report.dedupedCount,
      result: multiQueryResult,
    }, msgIdToken)
    const enrichedRoundOne = await this.enrichPageEvidence(ranked.results, deadline, msgIdToken)
    const quality = await this.evaluateRetrievalQuality(
      question,
      decision.query,
      alternateQuery,
      mode,
      primary.window,
      enrichedRoundOne,
      ranked.report.datedResultCount,
      runtimeTime,
      deadline,
      msgIdToken,
      input.forbiddenValues,
      input.requestId,
    )
    let finalRanked = ranked
    let finalResults = enrichedRoundOne
    let finalMode = mode
    let finalWindow = primary.window
    if (quality.decision === 'RETRY' && quality.gateDecision?.retryQuery !== null && quality.gateDecision?.retryQuery !== undefined) {
      const retry = await this.executeRetrievalRetry(
        quality.gateDecision,
        primaryWindow,
        providers,
        runtimeTime,
        deadline,
        msgIdToken,
      )
      const mergedRoundTwo = [...enrichedRoundOne, ...retry.results]
      const normalizedRoundTwo = normalizeWebSearchResults(mergedRoundTwo, { preserveInternalEvidence: true })
      finalRanked = rankWebSearchResults(normalizedRoundTwo, {
        query: decision.query,
        alternateQuery,
        additionalQueries: [quality.gateDecision.retryQuery, quality.gateDecision.retryAlternateQuery].filter((query): query is string => query !== null),
        mode: quality.gateDecision.mode,
        window: retry.window,
        runtimeLocalDate: runtimeTime.localDate,
        runtimeUtcIso: runtimeTime.utcIso,
        runtimeTimeZone: runtimeTime.timeZone,
      })
      finalMode = quality.gateDecision.mode
      finalWindow = retry.window
      finalResults = await this.enrichPageEvidence(finalRanked.results, deadline, msgIdToken)
      this.logRetrievalRetry({
        round: 2,
        reason: quality.gateDecision.reason,
        queryChars: quality.gateDecision.retryQuery.length,
        alternateQueryChars: quality.gateDecision.retryAlternateQuery?.length ?? 0,
        result: retry.status,
        resultCount: retry.results.length,
        mergedResultCount: mergedRoundTwo.length,
        dedupedResultCount: finalRanked.report.dedupedCount,
        remainingMs: Math.max(0, deadline.remainingMs()),
      }, msgIdToken)
    }
    const bounded = buildWebSearchContext(finalResults, this.webSearchMaxContextChars)
    this.logWebSearchQuality({
      ...finalRanked.report,
      selectedCount: bounded.results.length,
    }, msgIdToken)
    this.logWebSearch('PASS', bounded.results.length, 'NONE', msgIdToken)
    this.logWebSearchContext(bounded.results.length, bounded.chars, bounded.truncated, msgIdToken)
    if (bounded.results.length === 0) {
      return { context: failed(primary.window), plannerAction: 'SEARCH' as const }
    }
    return {
      context: {
        used: true,
        status: 'PASS',
        results: bounded.results,
        maxContextChars: this.webSearchMaxContextChars,
        mode: finalMode,
        window: finalWindow,
        ...(sameDayNews ? {
          // READ PATH V2: captured from the request that produced this closure.
          // Never re-generated — the review may run long after the search stage.
          reviewSameDayAnswer: (answer: string, cited: readonly WebSearchResult[]) => this.reviewSameDayAnswer(
            { question, primaryQuery: query, alternateQuery, runtimeTime, deadline, msgIdToken,
              forbiddenValues: input.forbiddenValues, requestId: input.requestId }, answer, cited,
          ),
        } : {}),
      },
      plannerAction: 'SEARCH',
    }
  }

  private async reviewSameDayAnswer(
    request: {
      question: string; primaryQuery: string; alternateQuery: string | null; runtimeTime: RuntimeTimeFacts
      deadline: RequestDeadline; msgIdToken: string; forbiddenValues: readonly string[]
      /** READ PATH V2 — the id captured when the review closure was created. */
      requestId?: string
    },
    answer: string,
    cited: readonly WebSearchResult[],
  ): Promise<boolean> {
    const { question, primaryQuery, alternateQuery, runtimeTime, deadline, msgIdToken, forbiddenValues, requestId } = request
    if (!answerNeedsSameDayReview(answer, runtimeTime.localDate)) {
      this.diagnose('WEB_SEARCH_SAME_DAY_NEWS', { result: 'PASS', reason: 'NO_SAME_DAY_CLAIM', msgIdToken })
      return true
    }
    const budget = Math.min(4_000, deadline.remainingMs() - 2_000)
    const hasDateAnchor = cited.some((result) =>
      hasSameDayNewsDateAnchor(result, runtimeTime.localDate, runtimeTime.timeZone))
    let reason = !hasDateAnchor ? 'NO_CITED_DATE_ANCHOR' : 'INSUFFICIENT_DEADLINE_BUDGET'
    if (hasDateAnchor && budget > 0) {
      const gate = await this.retrievalQualityGate.decide({
        question: this.redactRetrievalQualityValue(question, forbiddenValues),
        round: 'FINAL_ANSWER',
        mode: 'NEWS_RECENT',
        primaryQuery: this.redactRetrievalQualityValue(primaryQuery, forbiddenValues),
        alternateQuery: alternateQuery === null ? null : this.redactRetrievalQualityValue(alternateQuery, forbiddenValues),
        results: cited.slice(0, 8).map((result) => ({
          sourceId: result.sourceId,
          title: result.title,
          hostname: this.webSearchHostname(result.url),
          snippet: result.snippet,
          publishedAt: result.publishedAt,
          publishedLocalDate: resolvePublishedLocalDate(result.publishedAt, runtimeTime.timeZone),
          pageFetchStatus: result.pageFetchStatus,
          pageEvidence: result.pageText,
        })),
        sameDayReview: {
          localDate: runtimeTime.localDate,
          timeZone: runtimeTime.timeZone,
          answer: this.redactRetrievalQualityValue(answer, forbiddenValues),
        },
      }, forbiddenValues, new RequestDeadline(budget), msgIdToken, requestId)
      reason = gate.result === 'PASS' && gate.decision.decision === 'ANSWERABLE'
        ? 'CITED_EVENT_SUPPORTED'
        : 'CITED_EVENT_UNCONFIRMED'
    }
    const approved = reason === 'CITED_EVENT_SUPPORTED'
    this.diagnose('WEB_SEARCH_SAME_DAY_NEWS', { result: approved ? 'PASS' : 'FAIL', reason, msgIdToken })
    return approved
  }

  private async evaluateRetrievalQuality(
    question: string,
    primaryQuery: string,
    alternateQuery: string | null,
    mode: WebSearchMode,
    window: WebSearchWindow,
    results: readonly WebSearchResult[],
    datedResultCount: number,
    runtimeTime: RuntimeTimeFacts,
    deadline: RequestDeadline,
    msgIdToken: string,
    forbiddenValues: readonly string[],
    /** READ PATH V2 — joins this gate's provider call to the Agent request. */
    requestId?: string,
  ): Promise<{
    decision: RetrievalQualityDecision | 'SKIPPED'
    gateDecision?: RetrievalQualityGateDecision
    signals: RetrievalQualitySignals
  }> {
    const signals = assessRetrievalQuality(question, results, { mode, window, datedResultCount })
    const logQuality = (decision: RetrievalQualityDecision | 'SKIPPED', reason: string): void => {
      this.logRetrievalQuality({
        round: 1,
        decision,
        reason,
        resultCount: signals.resultCount,
        fetchedCount: signals.fetchedCount,
        uniqueHostCount: signals.uniqueHostCount,
        authorityHighCount: signals.authorityHighCount,
        authorityLowCount: signals.authorityLowCount,
        missingEvidencePresent: signals.missingEvidencePresent,
        cheapEligible: signals.cheapEligible,
        cheapBlocker: signals.cheapBlocker,
        remainingMs: Math.max(0, deadline.remainingMs()),
      }, msgIdToken)
    }

    if (!signals.shouldRunGate) {
      logQuality('ANSWERABLE', 'CHEAP_SUFFICIENT')
      return { decision: 'ANSWERABLE', signals }
    }

    const availableGateBudgetMs = Math.max(0, deadline.remainingMs() - MIN_FINAL_ANSWER_BUDGET_MS)
    if (availableGateBudgetMs < MIN_RETRIEVAL_QUALITY_GATE_BUDGET_MS) {
      logQuality('SKIPPED', 'INSUFFICIENT_DEADLINE_BUDGET')
      return { decision: 'SKIPPED', signals }
    }

    const gateInput: RetrievalQualityGateInput = {
      question: this.redactRetrievalQualityValue(question, forbiddenValues),
      round: 1,
      mode,
      primaryQuery: this.redactRetrievalQualityValue(primaryQuery, forbiddenValues),
      alternateQuery: alternateQuery === null ? null : this.redactRetrievalQualityValue(alternateQuery, forbiddenValues),
      ...(mode === 'NEWS_RECENT' ? { runtimeTime: { localDate: runtimeTime.localDate, timeZone: runtimeTime.timeZone } } : {}),
      results: results.slice(0, 8).map((result) => ({
        title: result.title,
        hostname: this.webSearchHostname(result.url),
        snippet: result.snippet,
        publishedAt: result.publishedAt,
        pageFetchStatus: result.pageFetchStatus,
        pageEvidence: result.pageText,
      })),
    }
    deadline.mark('RETRIEVAL_QUALITY_GATE')
    const stageDeadline = new RequestDeadline(Math.max(1, availableGateBudgetMs))
    const gate = await this.retrievalQualityGate.decide(gateInput, forbiddenValues, stageDeadline, msgIdToken, requestId)
    const decision = gate.result === 'PASS' ? gate.decision.decision : 'STOP'
    const reason = gate.result === 'PASS' ? gate.decision.reason : `GATE_${gate.failureReason ?? 'FAIL_CLOSED'}`
    logQuality(decision, reason)
    return {
      decision,
      ...(gate.result === 'PASS' ? { gateDecision: gate.decision } : {}),
      signals,
    }
  }

  private async executeRetrievalRetry(
    gateDecision: RetrievalQualityGateDecision,
    originalWindow: WebSearchWindow,
    providers: readonly WebSearchProvider[],
    runtimeTime: RuntimeTimeFacts,
    deadline: RequestDeadline,
    msgIdToken: string,
  ): Promise<{ status: 'PASS' | 'FAILED'; results: WebSearchResult[]; window: WebSearchWindow }> {
    const mode = gateDecision.mode
    const primaryWindow: WebSearchWindow = gateDecision.window === 'DAY_1'
      ? 'DAY_1'
      : gateDecision.window === 'DAY_3'
        ? 'DAY_3'
        : originalWindow
    const windows = primaryWindow === 'DAY_1' ? ['DAY_1', 'DAY_3'] as const : [primaryWindow] as const
    const availableRetryBudgetMs = Math.max(0, deadline.remainingMs() - MIN_FINAL_ANSWER_BUDGET_MS)
    if (availableRetryBudgetMs < MIN_RETRIEVAL_RETRY_BUDGET_MS) {
      return { status: 'FAILED', results: [], window: primaryWindow }
    }
    const retryStageDeadlineAt = deadline.deadlineAt - MIN_FINAL_ANSWER_BUDGET_MS
    const primary = await this.executeWebSearchQuery(
      gateDecision.retryQuery!,
      'PRIMARY',
      mode,
      primaryWindow,
      windows,
      providers,
      runtimeTime,
      deadline,
      retryStageDeadlineAt,
      msgIdToken,
      2,
    )
    let alternate: { status: 'PASS' | 'FAILED' | 'SKIPPED'; results: WebSearchResult[]; window: WebSearchWindow } = {
      status: 'SKIPPED',
      results: [],
      window: primary.window,
    }
    if (gateDecision.retryAlternateQuery !== null) {
      const availableAlternateBudgetMs = Math.max(0, deadline.remainingMs() - MIN_FINAL_ANSWER_BUDGET_MS)
      if (availableAlternateBudgetMs >= MIN_ALT_QUERY_SEARCH_BUDGET_MS) {
        alternate = await this.executeWebSearchQuery(
          gateDecision.retryAlternateQuery,
          'ALTERNATE',
          mode,
          primaryWindow,
          windows,
          providers,
          runtimeTime,
          deadline,
          retryStageDeadlineAt,
          msgIdToken,
          2,
        )
      }
    }
    const results = [...primary.results, ...alternate.results]
    return { status: results.length > 0 ? 'PASS' : 'FAILED', results, window: alternate.window ?? primary.window }
  }

  private webSearchHostname(url: string): string {
    try {
      return new URL(url).hostname.toLocaleLowerCase()
    } catch {
      return ''
    }
  }

  private redactRetrievalQualityValue(value: string, forbiddenValues: readonly string[]): string {
    return forbiddenValues
      .filter((forbidden) => forbidden.length > 0)
      .sort((left, right) => right.length - left.length)
      .reduce((current, forbidden) => current.split(forbidden).join('[REDACTED_INTERNAL_VALUE]'), value)
  }

  private async executeWebSearchQuery(
    query: string,
    queryOrigin: WebSearchQueryOrigin,
    mode: WebSearchMode,
    primaryWindow: WebSearchWindow,
    windows: readonly WebSearchWindow[],
    providers: readonly WebSearchProvider[],
    runtimeTime: RuntimeTimeFacts,
    deadline: RequestDeadline,
    searchStageDeadlineAt: number,
    msgIdToken: string,
    retrievalRound: 1 | 2 = 1,
  ): Promise<{ status: 'PASS' | 'FAILED'; results: WebSearchResult[]; window: WebSearchWindow }> {
    let attempt = 0
    let fallbackTimeoutMs: number | null = null
    let lastWindow = primaryWindow
    for (const [providerIndex, provider] of providers.entries()) {
      const providerWindows = mode === 'NEWS_RECENT' && provider === this.tavilyWebSearchProvider
        ? windows
        : [primaryWindow] as const
      for (const [windowIndex, window] of providerWindows.entries()) {
        lastWindow = window
        attempt += 1
        const availableSearchBudgetMs = Math.max(0, searchStageDeadlineAt - Date.now())
        if (availableSearchBudgetMs < 1) {
          return { status: 'FAILED', results: [], window }
        }
        const providerStartedAt = Date.now()
        try {
          const days = window === 'DAY_1' ? 1 : window === 'DAY_3' ? 3 : undefined
          deadline.mark('WEB_SEARCH')
          deadline.throwIfExpired()
          const response = await withSearchStageBudget(deadline, availableSearchBudgetMs, (signal) => provider.search({
            query,
            maxResults: this.webSearchMaxResults,
            timeoutMs: providerIndex > 0
              ? Math.min(Math.max(1, fallbackTimeoutMs ?? 0), availableSearchBudgetMs)
              : Math.min(this.webSearchTimeoutMs, availableSearchBudgetMs),
            mode,
            signal,
            ...(days === undefined ? {} : {
              days: days as 1 | 3,
              startDate: dateDaysBefore(runtimeTime.localDate, days - 1),
              endDate: runtimeTime.localDate,
            }),
          }))
          const normalized = normalizeWebSearchResults(response.results).map((item) => ({
            ...item,
            queryOrigin,
            retrievalRound,
          }))
          if (normalized.length === 0) {
            this.logSearchProvider(provider, 0, Date.now() - providerStartedAt, 'FAIL', 'NO_RESULTS', msgIdToken)
            this.logWebSearchExecution(mode, window, attempt, 'NO_RESULTS', 0, msgIdToken)
            this.logWebSearch('FAIL', 0, 'NO_RESULTS', msgIdToken)
            this.logWebSearchContext(0, 0, false, msgIdToken)
            if (windowIndex + 1 < providerWindows.length) {
              continue
            }
            if (providerIndex + 1 < providers.length) {
              fallbackTimeoutMs = this.allowSearchProviderFallback(deadline, msgIdToken)
              if (fallbackTimeoutMs === null) {
                return { status: 'FAILED', results: [], window }
              }
              break
            }
            return { status: 'FAILED', results: [], window }
          }

          this.logSearchProvider(provider, normalized.length, Date.now() - providerStartedAt, 'PASS', undefined, msgIdToken)
          this.logWebSearchExecution(mode, window, attempt, 'PASS', normalized.length, msgIdToken)
          return { status: 'PASS', results: normalized, window }
        } catch (error) {
          const reason: WebSearchFailureReason = error instanceof WebSearchError
            ? error.reason
            : error instanceof SearchProviderError
              ? error.reason
            : 'HTTP_ERROR'
          this.logSearchProvider(
            provider,
            0,
            Date.now() - providerStartedAt,
            'FAIL',
            reason,
            msgIdToken,
          )
          if (isRequestDeadlineExceeded(error)) throw error
          this.logWebSearchExecution(mode, window, attempt, 'FAILED', 0, msgIdToken)
          this.logWebSearch('FAIL', 0, reason, msgIdToken)
          this.logWebSearchContext(0, 0, false, msgIdToken)
          if (providerIndex + 1 < providers.length) {
            fallbackTimeoutMs = this.allowSearchProviderFallback(deadline, msgIdToken)
            if (fallbackTimeoutMs === null) {
              return { status: 'FAILED', results: [], window }
            }
            break
          }
          return { status: 'FAILED', results: [], window }
        }
      }
    }
    return { status: 'FAILED', results: [], window: lastWindow }
  }

  private allowSearchProviderFallback(deadline: RequestDeadline, msgIdToken: string): number | null {
    const budget = calculateSearchProviderFallbackBudget(deadline.remainingMs(), this.webSearchTimeoutMs)
    this.diagnose('OPTIONAL_STAGE_BUDGET', {
      stage: 'SEARCH_PROVIDER_FALLBACK',
      remainingMs: budget.remainingMs,
      reservedFinalAnswerMs: budget.reservedFinalAnswerMs,
      availableFallbackBudgetMs: budget.availableFallbackBudgetMs,
      minimumFallbackBudgetMs: budget.minimumFallbackBudgetMs,
      effectiveFallbackTimeoutMs: budget.effectiveFallbackTimeoutMs,
      result: budget.result,
      msgIdToken,
    })
    return budget.result === 'RUN' ? budget.effectiveFallbackTimeoutMs : null
  }

  private async enrichPageEvidence(
    results: readonly WebSearchResult[],
    deadline: RequestDeadline,
    msgIdToken: string,
  ): Promise<readonly WebSearchResult[]> {
    const skip = (budgetMs: number): readonly WebSearchResult[] => {
      this.logWebPageFetch({
        attemptedCount: 0,
        successCount: 0,
        failedCount: 0,
        skippedCount: results.length,
        totalEvidenceChars: 0,
        budgetMs,
        result: 'SKIPPED',
      }, msgIdToken)
      return results
    }
    if (!this.webPageFetchEnabled || this.webPageFetchMaxResults === 0) {
      return skip(0)
    }

    const availablePageFetchBudgetMs = Math.max(0, deadline.remainingMs() - MIN_FINAL_ANSWER_BUDGET_MS)
    if (availablePageFetchBudgetMs < MIN_PAGE_FETCH_BUDGET_MS) {
      return skip(availablePageFetchBudgetMs)
    }

    const effectivePageFetchBudgetMs = Math.min(this.webPageFetchTimeoutMs, availablePageFetchBudgetMs)
    deadline.mark('WEB_PAGE_FETCH')
    try {
      const enriched = await withRequestDeadline(deadline, (signal) => enrichWebSearchResultsWithPageEvidence(results, {
        maxResults: this.webPageFetchMaxResults,
        timeoutMs: Math.min(this.webPageFetchTimeoutMs, effectivePageFetchBudgetMs),
        maxCharsPerPage: this.webPageFetchMaxCharsPerPage,
        maxTotalChars: this.webPageFetchMaxTotalChars,
        budgetMs: effectivePageFetchBudgetMs,
        signal,
        fetchImpl: this.webPageFetchImplementation,
        lookup: this.webPageDnsLookup,
      }))
      this.logWebPageFetch(enriched.report, msgIdToken)
      return enriched.results
    } catch {
      // Page fetch is enrichment only. Preserve ranked snippets and leave the
      // existing Search PASS/Grounding path intact if the optional stage fails.
      this.logWebPageFetch({
        attemptedCount: 0,
        successCount: 0,
        failedCount: 0,
        skippedCount: results.length,
        totalEvidenceChars: 0,
        budgetMs: effectivePageFetchBudgetMs,
        result: 'SKIPPED',
      }, msgIdToken)
      return results
    }
  }

  private diagnose(event: string, fields: DiagnosticFields): void {
    emitDiagnostic(
      (line: string) => console.log(line),
      this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-web-search') : undefined,
      event,
      fields,
    )
  }

  private logWebSearchExecution(
    mode: WebSearchMode,
    window: WebSearchWindow,
    attempt: number,
    result: 'PASS' | 'NO_RESULTS' | 'FAILED',
    resultCount: number,
    msgIdToken: string,
  ): void {
    emitDiagnostic(
      (line: string) => console.log(line),
      this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-web-search') : undefined,
      'WEB_SEARCH_EXECUTION',
      { mode, window, attempt, result, resultCount, msgIdToken },
    )
  }

  private logWebPageFetch(
    report: {
      attemptedCount: number
      successCount: number
      failedCount: number
      skippedCount: number
      totalEvidenceChars: number
      budgetMs: number
      result: 'PASS' | 'PARTIAL' | 'SKIPPED'
    },
    msgIdToken: string,
  ): void {
    emitDiagnostic(
      (line: string) => console.log(line),
      this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-web-search') : undefined,
      'WEB_PAGE_FETCH',
      { ...report, msgIdToken },
    )
  }

  private logWebSearch(
    result: 'PASS' | 'FAIL',
    resultCount: number,
    reason: WebSearchFailureReason | 'NONE',
    msgIdToken: string,
  ): void {
    emitDiagnostic(
      (line: string) => console.log(line),
      this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-web-search') : undefined,
      'WEB_SEARCH',
      { result, resultCount, reason, msgIdToken },
    )
  }

  private logWebSearchContext(resultCount: number, chars: number, truncated: boolean, msgIdToken: string): void {
    emitDiagnostic(
      (line: string) => console.log(line),
      this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-web-search') : undefined,
      'WEB_SEARCH_CONTEXT',
      { resultCount, chars, truncated, msgIdToken },
    )
  }

  private logSearchProvider(
    provider: WebSearchProvider,
    resultCount: number,
    latencyMs: number,
    status: 'PASS' | 'FAIL',
    errorCode: string | undefined,
    msgIdToken: string,
  ): void {
    const named = provider as WebSearchProvider & { readonly providerName?: unknown }
    const providerName = typeof named.providerName === 'string' && named.providerName.length > 0
      ? named.providerName
      : 'unknown'
    emitDiagnostic(
      (line: string) => console.log(line),
      this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-web-search') : undefined,
      'SEARCH_PROVIDER',
      {
        provider: providerName,
        resultCount,
        latencyMs: Math.max(0, Math.round(latencyMs)),
        status,
        ...(status === 'FAIL' ? { errorCode: errorCode ?? 'HTTP_ERROR' } : {}),
        msgIdToken,
      },
    )
  }

  private logRetrievalQuality(
    report: {
      round: 1
      decision: RetrievalQualityDecision | 'SKIPPED'
      reason: string
      resultCount: number
      fetchedCount: number
      uniqueHostCount: number
      authorityHighCount: number
      authorityLowCount: number
      missingEvidencePresent: boolean
      cheapEligible: boolean
      cheapBlocker: RetrievalQualitySignals['cheapBlocker']
      remainingMs: number
    },
    msgIdToken: string,
  ): void {
    emitDiagnostic(
      (line: string) => console.log(line),
      this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-web-search') : undefined,
      'RETRIEVAL_QUALITY',
      { ...report, msgIdToken },
    )
  }

  private logRetrievalRetry(
    report: {
      round: 2
      reason: string
      queryChars: number
      alternateQueryChars: number
      result: 'PASS' | 'FAILED'
      resultCount: number
      mergedResultCount: number
      dedupedResultCount: number
      remainingMs: number
    },
    msgIdToken: string,
  ): void {
    emitDiagnostic(
      (line: string) => console.log(line),
      this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-web-search') : undefined,
      'RETRIEVAL_RETRY',
      { ...report, msgIdToken },
    )
  }

  private logWebSearchQuality(
    report: ReturnType<typeof rankWebSearchResults>['report'],
    msgIdToken: string,
  ): void {
    emitDiagnostic(
      (line: string) => console.log(line),
      this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-web-search') : undefined,
      'WEB_SEARCH_RESULT_QUALITY',
      { ...report, result: 'PASS', msgIdToken },
    )
  }

  private logWebSearchMultiQuery(
    report: {
      plannedQueryCount: number
      executedQueryCount: number
      skippedQueryCount: number
      primaryResultCount: number
      alternateResultCount: number
      mergedResultCount: number
      dedupedResultCount: number
      result: 'PASS' | 'PARTIAL' | 'SKIPPED'
    },
    msgIdToken: string,
  ): void {
    emitDiagnostic(
      (line: string) => console.log(line),
      this.persistentLog ? new PersistentRuntimeLogSink(this.persistentLog, 'agent-web-search') : undefined,
      'WEB_SEARCH_MULTI_QUERY',
      { ...report, msgIdToken },
    )
  }
}
