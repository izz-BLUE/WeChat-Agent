import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

type Fields = Map<string, string>
type Metric = number | undefined
interface ShadowSample {
  key: string
  timestamp: number
  candidate: boolean
  comparisonEligible: boolean
  plannerAction: 'DIRECT' | 'SEARCH' | 'UNAVAILABLE'
  latency: Metric
  inputTokens: Metric
  outputTokens: Metric
  totalTokens: Metric
}
interface UsageSample { timestamp: number; inputTokens: Metric }

const CANDIDATE_REASONS = new Set(['MISSING_METADATA', 'INELIGIBLE_ADMISSION', 'VISIBLE_EVIDENCE',
  'CONTINUITY', 'ARITHMETIC_REJECTED', 'CLASSIFIER_EXCEPTION'])
const FAILURE_CATEGORIES = new Set(['NONE', 'INVALID_PROTOCOL', 'IDENTITY_GUARD', 'COMPLETION_ERROR',
  'PROVIDER_CONTROL_MARKUP', 'PLANNER_EXCEPTION', 'PLANNER_FAILURE', 'REQUEST_DEADLINE'])

function count(value: string | undefined): Metric {
  if (value === undefined || !/^(0|[1-9]\d*)$/.test(value)) return undefined
  const result = Number(value)
  return Number.isSafeInteger(result) ? result : undefined
}
function latency(value: string | undefined): Metric {
  if (value === undefined || !/^\d+(?:\.\d+)?$/.test(value)) return undefined
  const result = Number(value)
  return Number.isFinite(result) && result >= 0 ? result : undefined
}
function optionalMetric(value: string | undefined, parse: (value: string | undefined) => Metric): Metric {
  if (value === undefined || value === 'NOT_AVAILABLE' || value === 'UNKNOWN' || value === 'NONE') return undefined
  const result = parse(value)
  if (result === undefined) throw new Error('INVALID_METRIC')
  return result
}

/** Read the real pipe-delimited PersistentRuntimeLog envelope, never an opaque
 * detail or a substring in raw content. Unknown fields are discarded, not echoed.
 */
function envelope(line: string): { event: string; timestamp: number; key: string; fields: Fields } {
  if (line.length > 8192) throw new Error('OVERSIZED_EVENT')
  const parts = line.replace(/\r$/, '').split('|')
  if (parts.length < 5 || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(parts[0])) throw new Error('INVALID_ENVELOPE')
  const timestamp = Date.parse(parts[0])
  if (!Number.isFinite(timestamp)) throw new Error('INVALID_TIMESTAMP')
  const fields: Fields = new Map()
  for (const part of parts.slice(4)) {
    const separator = part.indexOf('=')
    if (separator <= 0) throw new Error('INVALID_FIELD')
    const key = part.slice(0, separator)
    if (fields.has(key)) throw new Error('DUPLICATE_FIELD')
    fields.set(key, part.slice(separator + 1))
  }
  const pid = count(fields.get('pid'))
  const msgIdToken = fields.get('msgIdToken')
  if (pid === undefined || pid === 0 || !msgIdToken || !/^[A-Fa-f0-9]{6,12}$/.test(msgIdToken)) throw new Error('INVALID_CORRELATION')
  return { event: parts[3], timestamp, key: `${pid}:${msgIdToken.toUpperCase()}`, fields }
}

function shadowSample(record: ReturnType<typeof envelope>): ShadowSample {
  const fields = record.fields
  const candidate = fields.get('candidateRoute') === 'DIRECT_BYPASS'
  const action = fields.get('plannerAction')
  if (fields.get('mode') !== 'SHADOW' || fields.get('plannerInvoked') !== 'true' ||
      (!candidate && fields.get('candidateRoute') !== 'LLM_PLANNER') ||
      (action !== 'DIRECT' && action !== 'SEARCH' && action !== 'UNAVAILABLE') ||
      !['true', 'false'].includes(fields.get('comparisonEligible') ?? '')) throw new Error('INVALID_SHADOW')
  const reason = fields.get('candidateReason') ?? ''
  if (candidate ? reason !== 'FULL_ARITHMETIC_EMPTY_EVIDENCE' : !CANDIDATE_REASONS.has(reason)) throw new Error('INVALID_REASON')
  const comparisonEligible = fields.get('comparisonEligible') === 'true'
  if (comparisonEligible && !candidate) throw new Error('ABSTENTION_COMPARISON')
  const agreement = comparisonEligible && action === 'DIRECT'
  const disagreement = comparisonEligible && action !== 'DIRECT'
  if ((fields.has('agreement') && fields.get('agreement') !== String(agreement)) ||
      fields.get('disagreement') !== String(disagreement) ||
      !['true', 'false'].includes(fields.get('reviewRequired') ?? '') ||
      (disagreement && fields.get('reviewRequired') !== 'true')) throw new Error('INCONSISTENT_COMPARISON')
  const proofChars = count(fields.get('proofChars'))
  if (proofChars === undefined || proofChars > 128 || (candidate ? proofChars === 0 : proofChars !== 0) ||
      latency(fields.get('routerLatencyMs')) === undefined) throw new Error('INVALID_PROOF_METRICS')
  if (fields.has('plannerFailureCategory') && !FAILURE_CATEGORIES.has(fields.get('plannerFailureCategory')!)) throw new Error('INVALID_FAILURE_CATEGORY')
  return {
    key: record.key, timestamp: record.timestamp, candidate, comparisonEligible, plannerAction: action,
    latency: optionalMetric(fields.get('plannerLatencyMs'), latency),
    inputTokens: optionalMetric(fields.get('plannerInputTokens'), count),
    outputTokens: optionalMetric(fields.get('plannerOutputTokens'), count),
    totalTokens: optionalMetric(fields.get('plannerTotalTokens'), count),
  }
}

/** Nearest-rank percentile over observed values only; coverage is reported. */
function percentile(values: readonly number[], fraction: number): number | 'N/A' {
  if (values.length === 0) return 'N/A'
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.ceil(sorted.length * fraction) - 1]
}
function ratio(numerator: number, denominator: number): number | 'N/A' {
  return denominator === 0 ? 'N/A' : numerator / denominator
}
function observed(samples: readonly ShadowSample[], field: 'latency' | 'inputTokens' | 'outputTokens' | 'totalTokens'): number[] {
  return samples.map((sample) => sample[field]).filter((value): value is number => value !== undefined)
}
function completeTotal(values: readonly number[], sampleCount: number): string {
  if (sampleCount === 0 || values.length !== sampleCount) return 'NOT_AVAILABLE'
  return values.reduce((total, value) => total + BigInt(value), 0n).toString()
}

/** Pure offline aggregation. One accepted event is one observed Planner-eligible
 * turn at the existing seam, including abstentions and Planner failures.
 * No gold labels, promotion threshold, content, identities or token estimates.
 */
export function aggregateWebSearchRouterShadowLog(lines: Iterable<string>): Record<string, string | number> {
  const samples: ShadowSample[] = []
  const usages = new Map<string, UsageSample[]>()
  const shadowOccurrences = new Map<string, number>()
  const invalidUsageKeys = new Set<string>()
  let inputEvents = 0
  let malformedEvents = 0
  let malformedUsageEvents = 0
  for (const line of lines) {
    const event = line.split('|', 4)[3]
    if (event !== 'WEB_SEARCH_ROUTE_SHADOW' && event !== 'PROVIDER_CACHE_USAGE') continue
    let record: ReturnType<typeof envelope> | undefined
    try {
      record = envelope(line)
      if (event === 'WEB_SEARCH_ROUTE_SHADOW') {
        inputEvents += 1
        shadowOccurrences.set(record.key, (shadowOccurrences.get(record.key) ?? 0) + 1)
        samples.push(shadowSample(record))
      } else if (record.fields.get('phase') === 'WEB_SEARCH_PLANNER') {
        const values = usages.get(record.key) ?? []
        values.push({ timestamp: record.timestamp, inputTokens: optionalMetric(record.fields.get('promptTokens'), count) })
        usages.set(record.key, values)
      }
    } catch {
      if (event === 'WEB_SEARCH_ROUTE_SHADOW') {
        if (record === undefined) inputEvents += 1
        malformedEvents += 1
      } else {
        malformedUsageEvents += 1
        if (record !== undefined) invalidUsageKeys.add(record.key)
      }
    }
  }
  let inputTokensJoined = 0
  let ambiguousUsageCorrelations = 0
  for (const sample of samples) {
    if (sample.inputTokens !== undefined) continue
    const matching = usages.get(sample.key) ?? []
    // PID + token is necessary, but not sufficient: collisions/restarts/replays
    // and multiple attempts must never silently select or sum an arbitrary row.
    if (malformedUsageEvents > 0 || invalidUsageKeys.has(sample.key) || matching.length > 1 ||
        (matching.length > 0 && shadowOccurrences.get(sample.key) !== 1)) {
      ambiguousUsageCorrelations += 1
    } else if (matching.length === 1 && sample.latency !== undefined &&
        matching[0].timestamp <= sample.timestamp &&
        matching[0].timestamp >= sample.timestamp - Math.ceil(sample.latency) - 1 && matching[0].inputTokens !== undefined) {
      sample.inputTokens = matching[0].inputTokens
      inputTokensJoined += 1
    }
  }
  const total = samples.length
  const candidates = samples.filter((sample) => sample.candidate).length
  const comparable = samples.filter((sample) => sample.comparisonEligible)
  const agreements = comparable.filter((sample) => sample.plannerAction === 'DIRECT')
  const directSearch = comparable.filter((sample) => sample.plannerAction === 'SEARCH').length
  const directUnavailable = comparable.filter((sample) => sample.plannerAction === 'UNAVAILABLE').length
  const latencies = observed(samples, 'latency')
  const inputTokens = observed(samples, 'inputTokens')
  const outputTokens = observed(samples, 'outputTokens')
  const totalTokens = observed(samples, 'totalTokens')
  const completeUsage = samples.filter((sample) => sample.inputTokens !== undefined && sample.outputTokens !== undefined && sample.totalTokens !== undefined).length
  return {
    INPUT_SHADOW_EVENTS: inputEvents,
    MALFORMED_SHADOW_EVENTS: malformedEvents,
    MALFORMED_USAGE_EVENTS: malformedUsageEvents,
    TOTAL_EVENTS: total,
    TOTAL_ELIGIBLE_REQUESTS: total,
    R1_DIRECT_CANDIDATES: candidates,
    R1_ABSTAINS: total - candidates,
    PLANNER_DIRECT: samples.filter((sample) => sample.plannerAction === 'DIRECT').length,
    PLANNER_SEARCH: samples.filter((sample) => sample.plannerAction === 'SEARCH').length,
    PLANNER_UNAVAILABLE: samples.filter((sample) => sample.plannerAction === 'UNAVAILABLE').length,
    COMPARISON_ELIGIBLE: comparable.length,
    COMPARISON_INELIGIBLE_DIRECT_CANDIDATES: candidates - comparable.length,
    DIRECT_DIRECT: agreements.length,
    DIRECT_SEARCH: directSearch,
    DIRECT_UNAVAILABLE: directUnavailable,
    R1_DIRECT_AND_PLANNER_DIRECT: agreements.length,
    R1_DIRECT_AND_PLANNER_SEARCH: directSearch,
    R1_DIRECT_AND_PLANNER_UNAVAILABLE: directUnavailable,
    AGREEMENT_COUNT: agreements.length,
    DISAGREEMENT_COUNT: directSearch + directUnavailable,
    CANDIDATE_RATE: ratio(candidates, total),
    AGREEMENT_RATE: ratio(agreements.length, comparable.length),
    DANGEROUS_DISAGREEMENT_RATE: ratio(directSearch + directUnavailable, comparable.length),
    PLANNER_LATENCY_SAMPLE_COUNT: latencies.length,
    PLANNER_LATENCY_DEFINITION: 'PLANNER_RESOLUTION_EXCLUDING_ROUTER',
    PLANNER_LATENCY_P50_MS: percentile(latencies, 0.5),
    PLANNER_LATENCY_P95_MS: percentile(latencies, 0.95),
    PLANNER_INPUT_TOKEN_SAMPLE_COUNT: inputTokens.length,
    PLANNER_INPUT_TOKENS_TOTAL: completeTotal(inputTokens, total),
    PLANNER_INPUT_TOKENS_P50: percentile(inputTokens, 0.5),
    PLANNER_INPUT_TOKENS_P95: percentile(inputTokens, 0.95),
    PLANNER_OUTPUT_TOKEN_SAMPLE_COUNT: outputTokens.length,
    PLANNER_OUTPUT_TOKENS_TOTAL: completeTotal(outputTokens, total),
    PLANNER_OUTPUT_TOKENS_P50: percentile(outputTokens, 0.5),
    PLANNER_OUTPUT_TOKENS_P95: percentile(outputTokens, 0.95),
    PLANNER_TOTAL_TOKEN_SAMPLE_COUNT: totalTokens.length,
    PLANNER_TOTAL_TOKENS: completeTotal(totalTokens, total),
    POTENTIAL_PLANNER_CALLS_SAVED: agreements.length,
    POTENTIAL_PLANNER_TOKENS_SAVED: agreements.length === 0 ? '0' : completeTotal(observed(agreements, 'totalTokens'), agreements.length),
    TOKEN_METRICS_AVAILABLE: total > 0 && completeUsage === total ? 'YES' : 'NO',
    INPUT_TOKEN_METRICS_AVAILABLE: inputTokens.length > 0 ? 'YES' : 'NO',
    INPUT_TOKEN_USAGE_JOINED: inputTokensJoined,
    AMBIGUOUS_USAGE_CORRELATIONS: ambiguousUsageCorrelations,
    LATENCY_METRICS_AVAILABLE: latencies.length > 0 ? 'YES' : 'NO',
    ACTUAL_PLANNER_CALLS_SAVED: 0,
    ACTUAL_PLANNER_TOKENS_SAVED: 0,
  }
}

export function formatWebSearchRouterShadowReport(report: Record<string, string | number>): string {
  return ['WEB_SEARCH_ROUTER_SHADOW_REPORT', ...Object.entries(report).map(([key, value]) => `${key}=${value}`)].join('\n')
}

// Separate offline CLI execution from imports; importing never starts an Agent.
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const paths = process.argv.slice(2).map((path) => resolve(path))
  if (paths.length === 0 || new Set(paths).size !== paths.length) {
    console.error('WEB_SEARCH_ROUTER_SHADOW_REPORT_ERROR=INVALID_LOG_ARGUMENTS')
    process.exitCode = 1
  } else {
    try {
      function* lines(): Iterable<string> {
        for (const path of paths) yield* readFileSync(path, 'utf8').replace(/^\uFEFF/, '').split('\n')
      }
      console.log(formatWebSearchRouterShadowReport(aggregateWebSearchRouterShadowLog(lines())))
    } catch {
      // File contents, paths and exception text never enter the report.
      console.error('WEB_SEARCH_ROUTER_SHADOW_REPORT_ERROR=LOG_READ_FAILED')
      process.exitCode = 1
    }
  }
}
