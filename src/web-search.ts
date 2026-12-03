import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { SearXNGSearchProvider } from './providers/searxng-provider.js'
import { TavilySearchProvider } from './providers/tavily-provider.js'
import { SearchProviderError } from './search-provider.js'

export interface WebSearchRequest {
  query: string
  maxResults: number
  timeoutMs: number
  mode: WebSearchMode
  days?: 1 | 3
  startDate?: string
  endDate?: string
  signal?: AbortSignal
}

export type WebSearchMode = 'GENERAL' | 'NEWS_RECENT'
export type WebSearchWindow = 'GENERAL' | 'DAY_1' | 'DAY_3'
export type WebSearchQueryOrigin = 'PRIMARY' | 'ALTERNATE'

export interface WebSearchResult {
  sourceId: string
  title: string
  url: string
  snippet: string
  publishedAt?: string | null
  /** Internal merge metadata; never rendered into the search context. */
  queryOrigin?: WebSearchQueryOrigin
  pageText?: string
  pageFetchStatus?: 'PASS' | 'FAILED' | 'SKIPPED'
  /** Internal request-local metadata used only while merging retrieval rounds. */
  retrievalRound?: 1 | 2
  /**
   * Internal ranking metadata: a parseable publish date is provably older than
   * the requested NEWS_RECENT window. Recomputed on every ranking pass; not
   * carried across normalization boundaries.
   */
  freshnessFlag?: 'OUTSIDE_REQUESTED_WINDOW'
}

export interface WebSearchResponse {
  results: readonly WebSearchResult[]
}

export interface GroundedSourceUsage {
  searchUsed: true
  availableSourceCount: number
  referencedSourceCount: number
  validReferencedSourceCount: number
  selectedSourceCount: number
  removedDanglingMarkerCount: number
  visibleMarkerCount: number
  appendedSourceCount: number
  result: 'PASS' | 'NO_REFERENCED_SOURCE'
}

export type GroundedSourceUsageReporter = (usage: GroundedSourceUsage) => void

export function selectGroundedSources(
  answer: string,
  results: readonly WebSearchResult[],
  forbiddenValues: readonly string[],
): { safeResults: WebSearchResult[]; groundedIds: string[]; selected: WebSearchResult[] } {
  const safeResults = results.filter((item) => !containsForbiddenValue(`${item.title} ${item.url}`, forbiddenValues))
  const sourceById = new Map(safeResults.map((item) => [item.sourceId, item]))
  const groundedIds = [...new Set(
    [...answer.matchAll(/\[(S\d+)\]/gu)]
      .map((match) => match[1])
      .filter((sourceId): sourceId is string => sourceId !== undefined && sourceById.has(sourceId)),
  )]
  const selected = groundedIds.map((sourceId) => sourceById.get(sourceId)!)
  return { safeResults, groundedIds, selected }
}

/** Inspect grounding without changing the answer or appending sources. */
export function inspectGroundedSources(
  answer: string,
  results: readonly WebSearchResult[],
  forbiddenValues: readonly string[] = [],
): GroundedSourceUsage {
  const selection = selectGroundedSources(answer, results, forbiddenValues)
  const selectedIds = new Set(selection.selected.map((item) => item.sourceId))
  const removedDanglingMarkerCount = [...answer.matchAll(/\[(S\d+)\]/gu)]
    .filter((match) => !selectedIds.has(match[1] ?? ''))
    .length
  return {
    searchUsed: true,
    availableSourceCount: selection.safeResults.length,
    referencedSourceCount: selection.groundedIds.length,
    validReferencedSourceCount: selection.groundedIds.length,
    selectedSourceCount: selection.selected.length,
    removedDanglingMarkerCount,
    visibleMarkerCount: 0,
    appendedSourceCount: 0,
    result: selection.selected.length > 0 ? 'PASS' : 'NO_REFERENCED_SOURCE',
  }
}

export interface WebSearchProvider {
  search(request: WebSearchRequest): Promise<WebSearchResponse>
}

export type WebSearchFailureReason = 'TIMEOUT' | 'HTTP_ERROR' | 'INVALID_RESPONSE' | 'NO_RESULTS' | 'DISABLED'

export class WebSearchError extends Error {
  public constructor(public readonly reason: Exclude<WebSearchFailureReason, 'NO_RESULTS'>) {
    super(`Web search failed: ${reason}`)
    this.name = 'WebSearchError'
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function cleanText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') {
    return ''
  }
  return value
    .replace(/<[^>]*>/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, maxChars)
}

function cleanUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) {
    return null
  }
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null
    }
    parsed.hash = ''
    for (const key of [...parsed.searchParams.keys()]) {
      const normalizedKey = key.toLocaleLowerCase()
      if (
        normalizedKey.startsWith('utm_') ||
        normalizedKey === 'spm' ||
        normalizedKey === 'from' ||
        normalizedKey === 'source' ||
        normalizedKey === 'ref' ||
        normalizedKey === 'ref_src'
      ) {
        parsed.searchParams.delete(key)
      }
    }
    return parsed.href
  } catch {
    return null
  }
}

/** Normalize provider-shaped data before it can enter a prompt or final source list. */
export function normalizeWebSearchResults(
  input: readonly unknown[],
  options: { preserveInternalEvidence?: boolean } = {},
): WebSearchResult[] {
  const results: WebSearchResult[] = []
  const seen = new Set<string>()
  for (const item of input) {
    const record = asRecord(item)
    if (!record) {
      continue
    }
    const url = cleanUrl(record.url)
    const title = cleanText(record.title, 160)
    const snippet = cleanText(record.snippet ?? record.content, 1200)
    if (url === null || (title.length === 0 && snippet.length === 0) || seen.has(url)) {
      continue
    }
    seen.add(url)
    const publishedValue = record.publishedAt ?? record.publishedDate ?? record.published_date
    const normalized: WebSearchResult = { sourceId: `S${results.length + 1}`, title, url, snippet }
    if (record.queryOrigin === 'PRIMARY' || record.queryOrigin === 'ALTERNATE') {
      normalized.queryOrigin = record.queryOrigin
    }
    if (typeof publishedValue === 'string') {
      normalized.publishedAt = publishedValue.slice(0, 80)
    }
    if (options.preserveInternalEvidence && record.sourceId !== undefined) {
      if (typeof record.pageText === 'string' && record.pageFetchStatus === 'PASS') {
        normalized.pageText = record.pageText.slice(0, 8_000)
        normalized.pageFetchStatus = 'PASS'
      }
      if (record.pageFetchStatus === 'FAILED' || record.pageFetchStatus === 'SKIPPED') {
        normalized.pageFetchStatus = record.pageFetchStatus
      }
      if (record.retrievalRound === 1 || record.retrievalRound === 2) {
        normalized.retrievalRound = record.retrievalRound
      }
    }
    results.push(normalized)
  }
  return results
}

export interface WebSearchQualityOptions {
  query: string
  alternateQuery?: string | null
  additionalQueries?: readonly string[]
  mode: WebSearchMode
  window?: WebSearchWindow
  runtimeLocalDate?: string
  runtimeUtcIso?: string
  runtimeTimeZone?: string
}

export interface WebSearchQualityReport {
  inputCount: number
  dedupedCount: number
  selectedCount: number
  reordered: boolean
  uniqueHostCount: number
  mode: WebSearchMode
  datedResultCount: number
  /** Results flagged as provably older than the requested NEWS_RECENT window. */
  staleResultCount: number
  duplicateDroppedCount: number
}

export interface RankedWebSearchResults {
  results: WebSearchResult[]
  report: WebSearchQualityReport
}

const TITLE_SOURCE_SUFFIX = /\s*(?:[-|_]\s*(?:the paper|腾讯新闻))$/iu

function normalizeTitleForDedup(title: string): string {
  return title
    .normalize('NFKC')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLocaleLowerCase()
    .replace(TITLE_SOURCE_SUFFIX, '')
    .trim()
}

function canonicalizeKnownUrl(url: string): string {
  return cleanUrl(url) ?? url
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLocaleLowerCase()
  } catch {
    return ''
  }
}

function deduplicateQualityResults(
  input: readonly WebSearchResult[],
  preferReplacement?: (existing: WebSearchResult, candidate: WebSearchResult) => boolean,
): WebSearchResult[] {
  const seenUrls = new Map<string, number>()
  const seenTitles = new Map<string, number>()
  const deduped: WebSearchResult[] = []
  for (const item of input) {
    const url = canonicalizeKnownUrl(item.url)
    const titleKey = normalizeTitleForDedup(item.title)
    const existingIndex = seenUrls.get(url) ?? (titleKey.length > 0 ? seenTitles.get(titleKey) : undefined)
    if (existingIndex !== undefined) {
      const existing = deduped[existingIndex]
      if (existing !== undefined && preferReplacement?.(existing, item) === true) {
        deduped[existingIndex] = { ...item, url }
        seenUrls.set(url, existingIndex)
        if (titleKey.length > 0) seenTitles.set(titleKey, existingIndex)
      }
      continue
    }
    const nextIndex = deduped.length
    seenUrls.set(url, nextIndex)
    if (titleKey.length > 0) {
      seenTitles.set(titleKey, nextIndex)
    }
    deduped.push({ ...item, url })
  }
  return deduped
}

function normalizeRelevanceText(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, ' ').trim()
}

function chineseSegments(value: string): string[] {
  return [...value.matchAll(/[\p{Script=Han}]{2,}/gu)].map((match) => match[0] ?? '').filter(Boolean)
}

function englishTokens(value: string): string[] {
  return [...value.matchAll(/[a-z0-9][a-z0-9._-]{1,}/giu)].map((match) => (match[0] ?? '').toLocaleLowerCase())
}

function relevanceScore(query: string, item: WebSearchResult): number {
  const normalizedQuery = normalizeRelevanceText(query)
  const title = normalizeRelevanceText(item.title)
  const snippet = normalizeRelevanceText(item.snippet)
  if (normalizedQuery.length === 0) {
    return 0
  }

  let score = 0
  if (title.includes(normalizedQuery)) score += 100
  if (snippet.includes(normalizedQuery)) score += 25

  for (const segment of chineseSegments(normalizedQuery)) {
    if (title.includes(segment)) score += Math.min(36, segment.length * 6)
    if (snippet.includes(segment)) score += Math.min(12, segment.length * 2)
  }

  const queryTokens = [...new Set(englishTokens(normalizedQuery))]
  for (const token of queryTokens) {
    if (title.includes(token)) score += 18
    if (snippet.includes(token)) score += 5
  }
  return score
}

function combinedRelevanceScore(options: WebSearchQualityOptions, item: WebSearchResult): number {
  const primaryScore = relevanceScore(options.query, item)
  const alternateScore = options.alternateQuery === undefined || options.alternateQuery === null
    ? 0
    : relevanceScore(options.alternateQuery, item)
  const additionalScore = (options.additionalQueries ?? []).reduce(
    (score, query) => Math.max(score, relevanceScore(query, item)),
    0,
  )
  return Math.max(primaryScore, alternateScore, additionalScore)
}

interface ParsedPublishedAt {
  localDate: string
  timestamp: number
}

function parsedPublishedAt(value: string | null | undefined, timeZone: string): ParsedPublishedAt | null {
  if (typeof value !== 'string') {
    return null
  }
  const normalized = value.trim()
  if (normalized.length === 0) {
    return null
  }
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(normalized)
  if (dateOnly !== null) {
    const timestamp = Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]))
    const date = new Date(timestamp)
    if (
      Number.isNaN(timestamp) ||
      date.getUTCFullYear() !== Number(dateOnly[1]) ||
      date.getUTCMonth() !== Number(dateOnly[2]) - 1 ||
      date.getUTCDate() !== Number(dateOnly[3])
    ) {
      return null
    }
    return { localDate: normalized, timestamp }
  }
  const timestamp = Date.parse(normalized)
  if (Number.isNaN(timestamp)) {
    return null
  }
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      calendar: 'gregory',
      numberingSystem: 'latn',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(timestamp))
    const values = Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]))
    return { localDate: `${values.year}-${values.month}-${values.day}`, timestamp }
  } catch {
    return null
  }
}

function dateDistanceInDays(runtimeLocalDate: string, publishedLocalDate: string): number | null {
  const runtime = Date.parse(`${runtimeLocalDate}T00:00:00Z`)
  const published = Date.parse(`${publishedLocalDate}T00:00:00Z`)
  if (Number.isNaN(runtime) || Number.isNaN(published)) {
    return null
  }
  return Math.floor((runtime - published) / 86_400_000)
}

const ENGLISH_MONTH_PATTERNS = [
  'jan(?:uary)?',
  'feb(?:ruary)?',
  'mar(?:ch)?',
  'apr(?:il)?',
  'may',
  'jun(?:e)?',
  'jul(?:y)?',
  'aug(?:ust)?',
  'sep(?:t(?:ember)?)?',
  'oct(?:ober)?',
  'nov(?:ember)?',
  'dec(?:ember)?',
] as const

function parseIsoLocalDate(localDate: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(localDate.trim())
  if (match === null) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null
  }
  return { year, month, day }
}

/** Resolve a parseable publish date into the runtime local calendar date (YYYY-MM-DD). */
export function resolvePublishedLocalDate(value: string | null | undefined, timeZone: string): string | null {
  return parsedPublishedAt(value, timeZone)?.localDate ?? null
}

function hasExplicitSameDayDate(text: string, localDate: string, allowYearless: boolean): boolean {
  const parsed = parseIsoLocalDate(localDate)
  if (parsed === null || text.length === 0) return false
  const { year, month, day } = parsed
  const monthName = ENGLISH_MONTH_PATTERNS[month - 1]!

  const fullNumericOrCjk = new RegExp(
    `(?<!\\d)${year}\\s*[-/.年]\\s*0?${month}\\s*[-/.月]\\s*0?${day}(?:\\s*[日号])?(?!\\d)`,
    'u',
  )
  const fullEnglishMdy = new RegExp(
    `\\b(?:${monthName})\\.?\\s+0?${day}(?:st|nd|rd|th)?,?\\s+${year}\\b`,
    'iu',
  )
  const fullEnglishDmy = new RegExp(
    `\\b0?${day}(?:st|nd|rd|th)?\\s+(?:of\\s+)?(?:${monthName})\\.?,?\\s+${year}\\b`,
    'iu',
  )
  if (fullNumericOrCjk.test(text) || fullEnglishMdy.test(text) || fullEnglishDmy.test(text)) {
    return true
  }
  if (!allowYearless) return false

  const cjkMonthDay = new RegExp(`(?<!\\d)0?${month}\\s*月\\s*0?${day}\\s*[日号](?!\\d)`, 'gu')
  for (const match of text.matchAll(cjkMonthDay)) {
    const prefix = text.slice(Math.max(0, (match.index ?? 0) - 8), match.index ?? 0)
    const yearMatch = /(\d{2,4})\s*年\s*$/u.exec(prefix)
    if (yearMatch === null) return true
    const matchedYear = Number(yearMatch[1])
    if (matchedYear === year || matchedYear === year % 100) return true
  }

  const englishMonthDay = new RegExp(
    `(?:\\b(?:${monthName})\\.?\\s+0?${day}(?:st|nd|rd|th)?\\b|\\b0?${day}(?:st|nd|rd|th)?\\s+(?:of\\s+)?(?:${monthName})\\.?\\b)`,
    'giu',
  )
  for (const match of text.matchAll(englishMonthDay)) {
    const end = (match.index ?? 0) + match[0].length
    const suffix = text.slice(end, end + 10)
    const yearMatch = /^\s*,?\s*(\d{4})\b/u.exec(suffix)
    if (yearMatch === null || Number(yearMatch[1]) === year) return true
  }
  return false
}

/** A date anchor makes evidence eligible for review. Article time alone
 * cannot establish the date of the event described by the article. */
export function hasSameDayNewsDateAnchor(result: WebSearchResult, localDate: string, timeZone: string): boolean {
  const parsed = parsedPublishedAt(result.publishedAt, timeZone)
  if (parsed?.localDate === localDate) return true
  const distance = parsed === null ? null : dateDistanceInDays(localDate, parsed.localDate)
  const allowYearless = parsed === null || (distance !== null && Math.abs(distance) <= 1)
  return [result.publishedAt ?? '', result.title, result.snippet, result.pageText ?? '']
    .some((text) => hasExplicitSameDayDate(text, localDate, allowYearless))
}

const SAME_DAY_CLAIM_NEGATION_BEFORE = /(?:没有|没|暂未|暂无|暂时没(?:有)?|还未|尚未|未(?:能)?(?:查到|找到|看到|搜到|发现|确认)|无法确认)[^，,。！？；\n]{0,12}(?:今天|今日|本日|当天|\btoday\b)/giu
const SAME_DAY_CLAIM_NEGATION_AFTER = /(?:今天|今日|本日|当天|\btoday\b)[^，,。！？；\n]{0,10}(?:没有|没(?:有)?(?:查到|找到|看到|搜到|发现|新|什么)|暂未|暂无|暂时没|还没|尚未|无法确认)/giu
const SAME_DAY_POSITIVE_CUE = /今天|今日|本日|当天|刚刚|\btoday\b/iu
const NON_TODAY_QUALIFIER = /最近|近期|近日|近几天|这几天|昨天|昨日|前天|前几天|本周|上周|上个月|上月|此前|早些时候|之前|日前|没有查到足够近期信息|无法可靠确认最新情况|earlier|recently|yesterday|last\s+(?:week|month)/iu
const EXPLICIT_ANY_DATE = /(?<!\d)\d{4}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}(?:[日号])?(?!\d)|(?<!\d)\d{1,2}\s*月\s*\d{1,2}\s*[日号](?!\d)/u

/**
 * Determine whether an answer to a same-day news question makes an explicit or
 * implicit same-day claim that must be verified against cited event dates.
 * Honest non-today / recent-window answers without a same-day claim do not need
 * same-day event verification.
 */
export function answerNeedsSameDayReview(answer: string, localDate: string): boolean {
  const plain = answer.replace(/\[S\d+\]/gu, '').trim()
  if (plain.length === 0) return false
  const clauses = plain.split(/[。！？!?\n；;]+/u).map((clause) => clause.trim()).filter(Boolean)
  let hadNegatedToday = false
  for (const clause of clauses) {
    const withoutNegation = clause
      .replace(SAME_DAY_CLAIM_NEGATION_BEFORE, () => {
        hadNegatedToday = true
        return ''
      })
      .replace(SAME_DAY_CLAIM_NEGATION_AFTER, () => {
        hadNegatedToday = true
        return ''
      })
    if (SAME_DAY_POSITIVE_CUE.test(withoutNegation) || hasExplicitSameDayDate(withoutNegation, localDate, true)) {
      return true
    }
  }
  if (hadNegatedToday || NON_TODAY_QUALIFIER.test(plain) || EXPLICIT_ANY_DATE.test(plain)) {
    return false
  }
  return true
}

function windowDaySpan(window: WebSearchWindow): number {
  return window === 'DAY_1' ? 0 : window === 'DAY_3' ? 2 : Number.POSITIVE_INFINITY
}

function freshnessRank(
  parsed: ParsedPublishedAt | null,
  runtimeLocalDate: string | undefined,
  window: WebSearchWindow,
): number {
  if (parsed === null || runtimeLocalDate === undefined) {
    return 3
  }
  const distance = dateDistanceInDays(runtimeLocalDate, parsed.localDate)
  if (distance === null || distance < 0) {
    return 4
  }
  if (distance > windowDaySpan(window)) {
    return 4
  }
  if (distance === 0) return 0
  if (distance === 1) return 1
  return 2
}

/** A result is stale only when its parseable publish date proves it predates the requested window. */
function isOutsideRequestedWindow(
  published: ParsedPublishedAt | null,
  mode: WebSearchMode,
  window: WebSearchWindow,
  runtimeLocalDate: string | undefined,
): boolean {
  if (mode !== 'NEWS_RECENT' || published === null || runtimeLocalDate === undefined) {
    return false
  }
  const windowDays = windowDaySpan(window)
  if (!Number.isFinite(windowDays)) {
    return false
  }
  const distance = dateDistanceInDays(runtimeLocalDate, published.localDate)
  return distance !== null && distance >= 0 && distance > windowDays
}

function compareNumbers(left: number, right: number): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function publishedTimeDistance(parsed: ParsedPublishedAt | null, runtimeUtcIso: string | undefined): number | null {
  if (parsed === null || runtimeUtcIso === undefined) {
    return null
  }
  const runtimeTimestamp = Date.parse(runtimeUtcIso)
  if (Number.isNaN(runtimeTimestamp)) {
    return null
  }
  return Math.abs(runtimeTimestamp - parsed.timestamp)
}

function diversifyByHostname(items: readonly {
  item: WebSearchResult
  host: string
}[]): WebSearchResult[] {
  const remaining = [...items]
  const hostCounts = new Map<string, number>()
  const selected: WebSearchResult[] = []
  while (remaining.length > 0) {
    const nextIndex = remaining.findIndex(({ host }) => (hostCounts.get(host) ?? 0) < 2)
    const selectedIndex = nextIndex === -1 ? 0 : nextIndex
    const next = remaining.splice(selectedIndex, 1)[0]
    if (next === undefined) break
    selected.push(next.item)
    hostCounts.set(next.host, (hostCounts.get(next.host) ?? 0) + 1)
  }
  return selected
}

/** Normalize, deduplicate, rank, diversify, and reassign final source ids. */
export function rankWebSearchResults(
  input: readonly WebSearchResult[],
  options: WebSearchQualityOptions,
): RankedWebSearchResults {
  const runtimeTimeZone = options.runtimeTimeZone ?? 'UTC'
  const preferAnchoredDuplicate = options.mode === 'NEWS_RECENT' && options.runtimeLocalDate !== undefined
    ? (existing: WebSearchResult, candidate: WebSearchResult): boolean => {
      const localDate = options.runtimeLocalDate!
      const existingAnchored = hasSameDayNewsDateAnchor(existing, localDate, runtimeTimeZone)
      const candidateAnchored = hasSameDayNewsDateAnchor(candidate, localDate, runtimeTimeZone)
      if (!existingAnchored && candidateAnchored) return true
      if (existingAnchored && !candidateAnchored) return false
      return parsedPublishedAt(existing.publishedAt, runtimeTimeZone) === null &&
        parsedPublishedAt(candidate.publishedAt, runtimeTimeZone) !== null
    }
    : undefined
  const deduped = deduplicateQualityResults(input, preferAnchoredDuplicate)
  const window = options.window ?? (options.mode === 'NEWS_RECENT' ? 'DAY_3' : 'GENERAL')
  const decorated = deduped.map((item, providerIndex) => {
    const published = parsedPublishedAt(item.publishedAt, runtimeTimeZone)
    return {
      item: isOutsideRequestedWindow(published, options.mode, window, options.runtimeLocalDate)
        ? { ...item, freshnessFlag: 'OUTSIDE_REQUESTED_WINDOW' as const }
        : item,
      providerIndex,
      relevance: combinedRelevanceScore(options, item),
      published,
    }
  })
  const sorted = [...decorated].sort((left, right) => {
    if (options.mode === 'NEWS_RECENT') {
      const freshness = compareNumbers(
        freshnessRank(left.published, options.runtimeLocalDate, window),
        freshnessRank(right.published, options.runtimeLocalDate, window),
      )
      if (freshness !== 0) return freshness
      const leftDistance = publishedTimeDistance(left.published, options.runtimeUtcIso)
      const rightDistance = publishedTimeDistance(right.published, options.runtimeUtcIso)
      if (leftDistance !== null && rightDistance !== null) {
        const distance = compareNumbers(leftDistance, rightDistance)
        if (distance !== 0) return distance
      }
    }
    const relevance = compareNumbers(right.relevance, left.relevance)
    if (relevance !== 0) return relevance
    const leftOrigin = left.item.queryOrigin === 'ALTERNATE' ? 1 : 0
    const rightOrigin = right.item.queryOrigin === 'ALTERNATE' ? 1 : 0
    const originPriority = compareNumbers(leftOrigin, rightOrigin)
    if (originPriority !== 0) return originPriority
    return compareNumbers(left.providerIndex, right.providerIndex)
  })
  const diversified = diversifyByHostname(sorted.map(({ item }) => ({ item, host: hostOf(item.url) })))
  const results = diversified.map((item, index) => ({ ...item, sourceId: `S${index + 1}` }))
  const originalOrder = deduped.map((item) => item.url)
  const reordered = results.some((item, index) => item.url !== originalOrder[index])
  const uniqueHostCount = new Set(results.map((item) => hostOf(item.url)).filter(Boolean)).size
  const datedResultCount = decorated.filter((item) => item.published !== null).length
  return {
    results,
    report: {
      inputCount: input.length,
      dedupedCount: deduped.length,
      selectedCount: results.length,
      reordered,
      uniqueHostCount,
      mode: options.mode,
      datedResultCount,
      staleResultCount: decorated.filter((entry) => entry.item.freshnessFlag === 'OUTSIDE_REQUESTED_WINDOW').length,
      duplicateDroppedCount: input.length - deduped.length,
    },
  }
}

export type WebPageFetchReason =
  | 'HTTP_ERROR'
  | 'TIMEOUT'
  | 'NON_HTML'
  | 'TOO_LARGE'
  | 'UNSAFE_URL'
  | 'PARSE_FAILED'
  | 'REDIRECT_LIMIT'

export type WebPageFetchImplementation = (input: string | URL, init?: RequestInit) => Promise<Response>
export type WebPageDnsLookup = (hostname: string) => Promise<readonly string[]>

export interface WebPageFetchOptions {
  timeoutMs: number
  maxCharsPerPage: number
  maxHtmlBytes?: number
  maxRedirects?: number
  signal?: AbortSignal
  fetchImpl?: WebPageFetchImplementation
  lookup?: WebPageDnsLookup
}

export interface WebPageFetchResult {
  status: 'PASS' | 'FAILED'
  pageText?: string
  reason?: WebPageFetchReason
}

export interface WebPageEvidenceOptions extends WebPageFetchOptions {
  maxResults: number
  maxTotalChars: number
  budgetMs: number
}

export interface WebPageFetchReport {
  attemptedCount: number
  successCount: number
  failedCount: number
  skippedCount: number
  totalEvidenceChars: number
  budgetMs: number
  result: 'PASS' | 'PARTIAL' | 'SKIPPED'
}

export interface EnrichedWebSearchResults {
  results: WebSearchResult[]
  report: WebPageFetchReport
}

const DEFAULT_MAX_HTML_BYTES = 512 * 1024
const DEFAULT_MAX_REDIRECTS = 3

class WebPageFetchError extends Error {
  public constructor(public readonly reason: WebPageFetchReason) {
    super(`Web page fetch failed: ${reason}`)
    this.name = 'WebPageFetchError'
  }
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

function ipv4Parts(address: string): number[] | null {
  const parts = address.split('.').map((part) => Number(part))
  return parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) ? parts : null
}

function isPrivateIpv4(address: string): boolean {
  const parts = ipv4Parts(address)
  if (parts === null) return false
  const [first, second] = parts
  return (
    first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 100 && second !== undefined && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second !== undefined && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 198 && second !== undefined && second >= 18 && second <= 19) ||
    first >= 224
  )
}

function ipv6Words(address: string): number[] | null {
  const normalized = address.toLocaleLowerCase()
  const sections = normalized.split('::')
  if (sections.length > 2) return null
  const expand = (section: string): number[] => section.length === 0
    ? []
    : section.split(':').flatMap((part) => {
      if (part.includes('.')) {
        const ipv4 = ipv4Parts(part)
        return ipv4 === null ? [] : [(ipv4[0]! << 8) | ipv4[1]!, (ipv4[2]! << 8) | ipv4[3]!]
      }
      return /^[\da-f]{1,4}$/u.test(part) ? [Number.parseInt(part, 16)] : []
    })
  const left = expand(sections[0] ?? '')
  const right = expand(sections[1] ?? '')
  if (sections.length === 1) return left.length === 8 ? left : null
  const missing = 8 - left.length - right.length
  return missing > 0 ? [...left, ...Array.from({ length: missing }, () => 0), ...right] : null
}

function isPrivateIp(address: string): boolean {
  const normalized = address.trim().toLocaleLowerCase()
  if (isIP(normalized) === 4) {
    return isPrivateIpv4(normalized)
  }
  if (isIP(normalized) !== 6) {
    return true
  }
  const words = ipv6Words(normalized)
  if (words === null) return true
  const first = words[0] ?? 0
  if (
    words.every((word) => word === 0) ||
    words.slice(0, 7).every((word) => word === 0) && words[7] === 1 ||
    (first & 0xfe00) === 0xfc00 ||
    (first & 0xffc0) === 0xfe80 ||
    (first & 0xff00) === 0xff00
  ) {
    return true
  }
  const mapped = words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff
  const compatible = words.slice(0, 6).every((word) => word === 0)
  if (mapped || compatible) {
    const mappedIpv4 = `${words[6]! >>> 8}.${words[6]! & 0xff}.${words[7]! >>> 8}.${words[7]! & 0xff}`
    return isPrivateIpv4(mappedIpv4)
  }
  return false
}

function normalizedHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/gu, '').replace(/\.$/u, '').toLocaleLowerCase()
}

function validatePageFetchUrlShape(rawUrl: string): URL {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new WebPageFetchError('UNSAFE_URL')
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    (url.port.length > 0 && url.port !== '80' && url.port !== '443')
  ) {
    throw new WebPageFetchError('UNSAFE_URL')
  }
  const hostname = normalizedHostname(url)
  if (
    hostname.length === 0 ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === 'local' ||
    hostname.endsWith('.local')
  ) {
    throw new WebPageFetchError('UNSAFE_URL')
  }
  if (isIP(hostname) > 0 && isPrivateIp(hostname)) {
    throw new WebPageFetchError('UNSAFE_URL')
  }
  return url
}

async function defaultPageDnsLookup(hostname: string): Promise<readonly string[]> {
  const records = await dnsLookup(hostname, { all: true, verbatim: true })
  return records.map((record) => record.address)
}

async function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    throw new WebPageFetchError('TIMEOUT')
  }
  let abort: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new WebPageFetchError('TIMEOUT'))
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([promise, aborted])
  } finally {
    if (abort !== undefined) signal.removeEventListener('abort', abort)
  }
}

async function validatePageFetchUrl(
  rawUrl: string,
  lookup: WebPageDnsLookup,
  signal: AbortSignal,
): Promise<URL> {
  const url = validatePageFetchUrlShape(rawUrl)
  const hostname = normalizedHostname(url)
  if (isIP(hostname) > 0) {
    return url
  }
  let addresses: readonly string[]
  try {
    addresses = await awaitWithAbort(lookup(hostname), signal)
  } catch (error) {
    if (error instanceof WebPageFetchError) throw error
    throw new WebPageFetchError('UNSAFE_URL')
  }
  if (addresses.length === 0 || addresses.some((address) => isPrivateIp(address))) {
    throw new WebPageFetchError('UNSAFE_URL')
  }
  return url
}

async function readBoundedHtmlBody(response: Response, maxBytes: number): Promise<string> {
  const contentLength = response.headers.get('content-length')?.trim() ?? ''
  if (/^\d+$/u.test(contentLength) && Number(contentLength) > maxBytes) {
    throw new WebPageFetchError('TOO_LARGE')
  }

  const reader = response.body?.getReader()
  if (reader !== undefined) {
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    try {
      while (true) {
        const next = await reader.read()
        if (next.done) break
        const chunk = next.value
        totalBytes += chunk.byteLength
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel()
          } catch {
            // The body is already over the hard byte limit; classification stays TOO_LARGE.
          }
          throw new WebPageFetchError('TOO_LARGE')
        }
        chunks.push(chunk)
      }
    } finally {
      reader.releaseLock()
    }
    const body = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of chunks) {
      body.set(chunk, offset)
      offset += chunk.byteLength
    }
    return new TextDecoder().decode(body)
  }

  const body = new Uint8Array(await response.arrayBuffer())
  if (body.byteLength > maxBytes) {
    throw new WebPageFetchError('TOO_LARGE')
  }
  return new TextDecoder().decode(body)
}

function decodeHtmlEntities(value: string): string {
  const named: Record<string, string> = {
    amp: '&',
    apos: "'",
    gt: '>',
    lt: '<',
    nbsp: ' ',
    quot: '"',
  }
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z][a-z0-9]+);/giu, (entity, token: string) => {
    const normalized = token.toLocaleLowerCase()
    if (normalized.startsWith('#x')) {
      const codePoint = Number.parseInt(normalized.slice(2), 16)
      return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity
    }
    if (normalized.startsWith('#')) {
      const codePoint = Number.parseInt(normalized.slice(1), 10)
      return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity
    }
    return named[normalized] ?? entity
  })
}

/** Extract bounded readable text without a DOM, browser, or Readability dependency. */
export function extractWebPageText(html: string, maxChars: number): string {
  const withoutBlocks = html
    .replace(/<!--[\s\S]*?-->/gu, ' ')
    .replace(/<\s*(script|style|noscript)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/giu, ' ')
    .replace(/<[^>]*>/gu, ' ')
  return decodeHtmlEntities(withoutBlocks)
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, Math.max(0, maxChars))
}

/** Fetch one HTML page with bounded bytes, manual redirects, and SSRF checks. */
export async function fetchWebPage(rawUrl: string, options: WebPageFetchOptions): Promise<WebPageFetchResult> {
  const maxHtmlBytes = options.maxHtmlBytes ?? DEFAULT_MAX_HTML_BYTES
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const lookup = options.lookup ?? defaultPageDnsLookup
  if (typeof fetchImpl !== 'function' || options.timeoutMs <= 0 || options.maxCharsPerPage <= 0 || maxHtmlBytes <= 0) {
    return { status: 'FAILED', reason: 'PARSE_FAILED' }
  }

  const controller = new AbortController()
  const abortExternal = (): void => controller.abort()
  if (options.signal?.aborted) controller.abort()
  options.signal?.addEventListener('abort', abortExternal, { once: true })
  const timeout = setTimeout(() => controller.abort(), Math.max(1, options.timeoutMs))
  let currentUrl = rawUrl
  let redirectCount = 0
  try {
    while (true) {
      const safeUrl = await validatePageFetchUrl(currentUrl, lookup, controller.signal)
      let response: Response
      try {
        response = await awaitWithAbort(fetchImpl(safeUrl, {
          method: 'GET',
          redirect: 'manual',
          headers: { Accept: 'text/html' },
          signal: controller.signal,
        }), controller.signal)
      } catch (error) {
        if (error instanceof WebPageFetchError) throw error
        throw new WebPageFetchError('HTTP_ERROR')
      }

      if (isRedirectStatus(response.status)) {
        const location = response.headers.get('location')
        if (location === null || location.trim().length === 0) {
          throw new WebPageFetchError('HTTP_ERROR')
        }
        if (redirectCount >= maxRedirects) {
          throw new WebPageFetchError('REDIRECT_LIMIT')
        }
        try {
          currentUrl = new URL(location, safeUrl).href
        } catch {
          throw new WebPageFetchError('UNSAFE_URL')
        }
        redirectCount += 1
        continue
      }
      if (!response.ok) {
        throw new WebPageFetchError('HTTP_ERROR')
      }
      const contentType = response.headers.get('content-type')?.toLocaleLowerCase() ?? ''
      const mediaType = contentType.split(';', 1)[0]?.trim() ?? ''
      if (mediaType !== 'text/html') {
        throw new WebPageFetchError('NON_HTML')
      }
      const html = await readBoundedHtmlBody(response, maxHtmlBytes)
      const pageText = extractWebPageText(html, options.maxCharsPerPage)
      if (pageText.length === 0) {
        throw new WebPageFetchError('PARSE_FAILED')
      }
      return { status: 'PASS', pageText }
    }
  } catch (error) {
    return {
      status: 'FAILED',
      reason: error instanceof WebPageFetchError ? error.reason : controller.signal.aborted ? 'TIMEOUT' : 'HTTP_ERROR',
    }
  } finally {
    clearTimeout(timeout)
    options.signal?.removeEventListener('abort', abortExternal)
  }
}

/** Enrich only the ranked prefix with bounded, best-effort page evidence. */
export async function enrichWebSearchResultsWithPageEvidence(
  results: readonly WebSearchResult[],
  options: WebPageEvidenceOptions,
): Promise<EnrichedWebSearchResults> {
  const maxResults = Math.min(3, Math.max(0, Math.floor(options.maxResults)))
  const candidateIndices = results
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.pageFetchStatus !== 'PASS' || (item.pageText?.length ?? 0) === 0)
    .sort((left, right) => {
      const leftRound = left.item.retrievalRound === 2 ? 0 : 1
      const rightRound = right.item.retrievalRound === 2 ? 0 : 1
      return leftRound - rightRound || left.index - right.index
    })
    .slice(0, maxResults)
    .map(({ index }) => index)
  const candidateCount = candidateIndices.length
  const baseResults = results.map((item) => item.pageFetchStatus === 'PASS' && (item.pageText?.length ?? 0) > 0
    ? { ...item }
    : { ...item, pageText: undefined, pageFetchStatus: 'SKIPPED' as const })
  const skippedReport = (budgetMs: number): EnrichedWebSearchResults => ({
    results: baseResults,
    report: {
      attemptedCount: 0,
      successCount: 0,
      failedCount: 0,
      skippedCount: results.length,
      totalEvidenceChars: 0,
      budgetMs,
      result: 'SKIPPED',
    },
  })
  if (candidateCount === 0 || options.budgetMs <= 0) {
    return skippedReport(Math.max(0, options.budgetMs))
  }

  const controller = new AbortController()
  const abortExternal = (): void => controller.abort()
  if (options.signal?.aborted) controller.abort()
  options.signal?.addEventListener('abort', abortExternal, { once: true })
  const budgetTimer = setTimeout(() => controller.abort(), Math.max(1, options.budgetMs))
  const states = Array.from({ length: candidateCount }, () => ({ attempted: false, result: undefined as WebPageFetchResult | undefined }))
  let nextIndex = 0
  const worker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex
      nextIndex += 1
       if (index >= candidateCount || controller.signal.aborted) return
       const resultIndex = candidateIndices[index]
       if (resultIndex === undefined) return
       states[index]!.attempted = true
       states[index]!.result = await fetchWebPage(results[resultIndex]!.url, {
        ...options,
        signal: controller.signal,
      })
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(2, candidateCount) }, () => worker()))
  } finally {
    clearTimeout(budgetTimer)
    options.signal?.removeEventListener('abort', abortExternal)
  }

  let remainingChars = Math.max(0, options.maxTotalChars - baseResults.reduce((sum, item) => sum + (item.pageText?.length ?? 0), 0))
  let totalEvidenceChars = 0
  const enriched = baseResults.map((item, resultIndex) => {
    const candidateIndex = candidateIndices.indexOf(resultIndex)
    const state = candidateIndex >= 0 ? states[candidateIndex] : undefined
    if (state === undefined) return item
    if (!state.attempted) return item
    if (state.result?.status !== 'PASS' || state.result.pageText === undefined) {
      return { ...item, pageFetchStatus: 'FAILED' as const }
    }
    const pageText = state.result.pageText.slice(0, remainingChars)
    remainingChars -= pageText.length
    totalEvidenceChars += pageText.length
    return { ...item, pageText, pageFetchStatus: 'PASS' as const }
  })
  const attemptedCount = states.filter((state) => state.attempted).length
  const successCount = states.filter((state) => state.result?.status === 'PASS').length
  const failedCount = attemptedCount - successCount
  return {
    results: enriched,
    report: {
      attemptedCount,
      successCount,
      failedCount,
      skippedCount: results.length - attemptedCount,
      totalEvidenceChars,
      budgetMs: Math.max(0, options.budgetMs),
      result: attemptedCount === 0 ? 'SKIPPED' : successCount === attemptedCount ? 'PASS' : 'PARTIAL',
    },
  }
}

export interface WebSearchContext {
  text: string
  results: readonly WebSearchResult[]
  chars: number
  truncated: boolean
}

/** Render only bounded title/snippet data; URLs remain outside the model prompt. */
export function buildWebSearchContext(results: readonly WebSearchResult[], maxChars: number): WebSearchContext {
  const header = '[Web Search Results]\n'
  const budget = Math.max(0, maxChars)
  if (budget <= 0) {
    return { text: '', results: [], chars: 0, truncated: results.length > 0 }
  }

  let text = header.slice(0, budget)
  const selected: WebSearchResult[] = []
  let truncated = text.length < header.length
  for (const item of results) {
    if (text.length >= budget) {
      truncated = true
      break
    }
    const publishedAt = item.publishedAt ? `PublishedAt: ${item.publishedAt}\n` : ''
    const freshnessFlag = item.freshnessFlag === 'OUTSIDE_REQUESTED_WINDOW'
      ? 'FreshnessFlag: OUTSIDE_REQUESTED_WINDOW\n'
      : ''
    const pageEvidence = item.pageText ? `PageEvidence: ${item.pageText}\n` : ''
    const block = `[${item.sourceId}]\n${publishedAt}${freshnessFlag}Title: ${item.title}\nSnippet: ${item.snippet}\n${pageEvidence}`
    const remaining = budget - text.length
    if (block.length <= remaining) {
      text += block
      selected.push(item)
      continue
    }
    text += block.slice(0, remaining)
    selected.push(item)
    truncated = true
    break
  }

  if (selected.length < results.length) {
    truncated = true
  }
  return { text, results: selected, chars: text.length, truncated }
}

function containsForbiddenValue(value: string, forbiddenValues: readonly string[]): boolean {
  return forbiddenValues.some((forbidden) => forbidden.length > 0 && value.includes(forbidden))
}

function cleanupCitationPresentation(answer: string): string {
  return answer
    .replace(/\[\]/gu, '')
    .replace(/[ \t]+([,，。！？；：.!?;:])/gu, '$1')
    .replace(/([。！？；])[ \t]+(?=[\p{Script=Han}])/gu, '$1')
    .replace(/[ \t]{2,}/gu, ' ')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n[ \t]+/gu, '\n')
    .trim()
}

/** Ground source selection before hiding internal markers and removing model-created URLs. */
export function appendGroundedSources(
  answer: string,
  results: readonly WebSearchResult[],
  forbiddenValues: readonly string[] = [],
  reportUsage?: GroundedSourceUsageReporter,
): string {
  const selection = selectGroundedSources(answer, results, forbiddenValues)
  const { safeResults, groundedIds, selected } = selection
  const selectedIds = new Set(selected.map((item) => item.sourceId))
  let removedDanglingMarkerCount = 0

  const groundedAnswer = cleanupCitationPresentation(answer
    .replace(/https?:\/\/[^\s\[)\]}>]+/gu, (url) => {
      return safeResults.some((item) => item.url === url) ? url : ''
    })
    .replace(/\[(S\d+)\]/gu, (marker, sourceId: string) => {
      if (!selectedIds.has(sourceId)) {
        removedDanglingMarkerCount += 1
      }
      return ''
    }))

  if (reportUsage !== undefined) {
    reportUsage({
      searchUsed: true,
      availableSourceCount: safeResults.length,
      referencedSourceCount: groundedIds.length,
      validReferencedSourceCount: groundedIds.length,
      selectedSourceCount: selected.length,
      removedDanglingMarkerCount,
      visibleMarkerCount: 0,
      appendedSourceCount: 0,
      result: selected.length > 0 ? 'PASS' : 'NO_REFERENCED_SOURCE',
    })
  }

  return groundedAnswer
}

/** Compatibility seam for callers that still use the legacy request shape. */
export class TavilyWebSearchProvider implements WebSearchProvider {
  public readonly providerName = 'tavily'
  private readonly provider: TavilySearchProvider

  public constructor(apiBase: string, apiKey: string) {
    this.provider = new TavilySearchProvider(apiBase, apiKey)
  }

  public async search(request: WebSearchRequest): Promise<WebSearchResponse> {
    try {
      const response = await this.provider.search(request.query, {
        maxResults: request.maxResults,
        timeoutMs: request.timeoutMs,
        mode: request.mode,
        days: request.days,
        startDate: request.startDate,
        endDate: request.endDate,
        signal: request.signal,
      })
      return {
        results: response.results.map((result, index) => ({
          sourceId: `S${index + 1}`,
          title: result.title,
          url: result.url,
          snippet: result.snippet,
          ...(result.publishedAt === undefined ? {} : { publishedAt: result.publishedAt }),
        })),
      }
    } catch (error) {
      if (error instanceof SearchProviderError) {
        throw new WebSearchError(error.reason)
      }
      throw error
    }
  }
}

/**
 * Compatibility seam for existing callers. The SearXNG HTTP implementation
 * lives in `providers/searxng-provider.ts`; this wrapper only preserves the
 * legacy WebSearchProvider request/response shape used by older tests.
 */
export class SearXNGWebSearchProvider implements WebSearchProvider {
  public readonly providerName = 'searxng'
  private readonly provider: SearXNGSearchProvider

  public constructor(apiBase: string, engines: readonly string[] = ['360search', 'sogou']) {
    this.provider = new SearXNGSearchProvider(apiBase, engines)
  }

  public async search(request: WebSearchRequest): Promise<WebSearchResponse> {
    try {
      const response = await this.provider.search(request.query, {
        maxResults: request.maxResults,
        timeoutMs: request.timeoutMs,
        mode: request.mode,
        days: request.days,
        startDate: request.startDate,
        endDate: request.endDate,
        signal: request.signal,
      })
      return {
        results: response.results.map((result, index) => ({
          sourceId: `S${index + 1}`,
          title: result.title,
          url: result.url,
          snippet: result.snippet,
          ...(result.publishedAt === undefined ? {} : { publishedAt: result.publishedAt }),
        })),
      }
    } catch (error) {
      if (error instanceof SearchProviderError) {
        throw new WebSearchError(error.reason)
      }
      throw error
    }
  }
}
