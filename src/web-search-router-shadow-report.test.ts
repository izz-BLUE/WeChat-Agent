import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { aggregateWebSearchRouterShadowLog as aggregate, formatWebSearchRouterShadowReport as format } from './web-search-router-shadow-report.js'
import { emitDiagnostic, PersistentRuntimeLog, PersistentRuntimeLogSink } from './persistent-runtime-log.js'
import { ProductionChatAgent } from './production-agent-receiver.js'
import { ChatService } from './chat.js'
import type { AgentRequest } from './agent-adapter.js'
import { RequestDeadline, RequestDeadlineExceededError } from './request-deadline.js'
import type { WebSearchDecision, WebSearchPlannerLike } from './web-search-planner.js'

let cases = 0
let failures = 0
async function test(name: string, body: () => void | Promise<void>): Promise<void> {
  cases += 1
  try { await body(); console.log(`[SHADOW_REPORT_CASE] name=${name} result=PASS`) }
  catch (error) { failures += 1; console.log(`[SHADOW_REPORT_CASE] name=${name} result=FAIL detail=${error instanceof Error ? error.message : String(error)}`) }
}

type Fields = Record<string, string | number | boolean>
const TIME = '2026-10-01T04:00:01.000Z'
function envelope(event: string, fields: Fields, timestamp = TIME): string {
  return [timestamp, 'agent', 'agent-web-search', event, 'pid=123', ...Object.entries(fields).map(([key, value]) => `${key}=${value}`)].join('|')
}
function fields(candidate = true, action = 'DIRECT', overrides: Fields = {}): Fields {
  return { mode: 'SHADOW', candidateRoute: candidate ? 'DIRECT_BYPASS' : 'LLM_PLANNER',
    candidateReason: candidate ? 'FULL_ARITHMETIC_EMPTY_EVIDENCE' : 'VISIBLE_EVIDENCE', plannerInvoked: true,
    plannerAction: action, comparisonEligible: candidate, agreement: candidate && action === 'DIRECT',
    disagreement: candidate && action !== 'DIRECT', reviewRequired: candidate && action !== 'DIRECT',
    plannerFailureCategory: action === 'UNAVAILABLE' ? 'COMPLETION_ERROR' : 'NONE',
    routerLatencyMs: 0.125, plannerLatencyMs: 1000, proofChars: candidate ? 3 : 0, msgIdToken: 'ABCDEF',
    plannerInputTokens: 'NOT_AVAILABLE', plannerOutputTokens: 'NOT_AVAILABLE', plannerTotalTokens: 'NOT_AVAILABLE', ...overrides }
}
function event(candidate = true, action = 'DIRECT', overrides: Fields = {}, timestamp = TIME): string {
  return envelope('WEB_SEARCH_ROUTE_SHADOW', fields(candidate, action, overrides), timestamp)
}
function usage(overrides: Fields = {}, timestamp = '2026-10-01T04:00:00.500Z'): string {
  return envelope('PROVIDER_CACHE_USAGE', { phase: 'WEB_SEARCH_PLANNER', promptTokens: 100, msgIdToken: 'ABCDEF', ...overrides }, timestamp)
}

for (const action of ['DIRECT', 'SEARCH', 'UNAVAILABLE']) {
  await test(`DIRECT candidate plus Planner ${action}`, () => {
    const report = aggregate([event(true, action)])
    assert.equal(report.TOTAL_EVENTS, 1); assert.equal(report.TOTAL_ELIGIBLE_REQUESTS, 1)
    assert.equal(report.R1_DIRECT_CANDIDATES, 1); assert.equal(report.R1_ABSTAINS, 0)
    assert.equal(report.COMPARISON_ELIGIBLE, 1); assert.equal(report[`PLANNER_${action}`], 1)
    assert.equal(report.DIRECT_DIRECT, action === 'DIRECT' ? 1 : 0)
    assert.equal(report.DIRECT_SEARCH, action === 'SEARCH' ? 1 : 0)
    assert.equal(report.DIRECT_UNAVAILABLE, action === 'UNAVAILABLE' ? 1 : 0)
    assert.equal(report.AGREEMENT_COUNT, action === 'DIRECT' ? 1 : 0)
    assert.equal(report.DISAGREEMENT_COUNT, action === 'DIRECT' ? 0 : 1)
    assert.equal(report.AGREEMENT_RATE, action === 'DIRECT' ? 1 : 0)
    assert.equal(report.DANGEROUS_DISAGREEMENT_RATE, action === 'DIRECT' ? 0 : 1)
    assert.equal(report.POTENTIAL_PLANNER_CALLS_SAVED, action === 'DIRECT' ? 1 : 0)
    assert.equal(report.ACTUAL_PLANNER_CALLS_SAVED, 0); assert.equal(report.ACTUAL_PLANNER_TOKENS_SAVED, 0)
  })
}
for (const action of ['DIRECT', 'SEARCH', 'UNAVAILABLE']) {
  await test(`abstain plus Planner ${action} never enters comparison denominator`, () => {
    const report = aggregate([event(false, action)])
    assert.equal(report.R1_ABSTAINS, 1); assert.equal(report.COMPARISON_ELIGIBLE, 0)
    assert.equal(report.AGREEMENT_COUNT, 0); assert.equal(report.DISAGREEMENT_COUNT, 0)
    assert.equal(report.AGREEMENT_RATE, 'N/A'); assert.equal(report.DANGEROUS_DISAGREEMENT_RATE, 'N/A')
    assert.equal(report.POTENTIAL_PLANNER_CALLS_SAVED, 0)
  })
}
await test('explicit comparisonEligible false excludes even a DIRECT candidate from numerator and denominator', () => {
  const report = aggregate([event(true, 'DIRECT', { comparisonEligible: false, agreement: false })])
  assert.equal(report.R1_DIRECT_CANDIDATES, 1); assert.equal(report.COMPARISON_ELIGIBLE, 0)
  assert.equal(report.COMPARISON_INELIGIBLE_DIRECT_CANDIDATES, 1); assert.equal(report.DIRECT_DIRECT, 0)
  assert.equal(report.AGREEMENT_RATE, 'N/A'); assert.equal(report.POTENTIAL_PLANNER_CALLS_SAVED, 0)
})
await test('mixed samples do not dilute dangerous disagreements with fallback', () => {
  const report = aggregate([event(), event(true, 'SEARCH'), event(true, 'UNAVAILABLE'), event(false), event(false, 'SEARCH')])
  assert.equal(report.TOTAL_EVENTS, 5); assert.equal(report.R1_DIRECT_CANDIDATES, 3); assert.equal(report.R1_ABSTAINS, 2)
  assert.equal(report.COMPARISON_ELIGIBLE, 3); assert.equal(report.CANDIDATE_RATE, 3 / 5)
  assert.equal(report.AGREEMENT_RATE, 1 / 3); assert.equal(report.DANGEROUS_DISAGREEMENT_RATE, 2 / 3)
  assert.equal(report.PLANNER_DIRECT, 2); assert.equal(report.PLANNER_SEARCH, 2); assert.equal(report.PLANNER_UNAVAILABLE, 1)
})
await test('empty and unrelated logs have explicit unavailable values and no division by zero', () => {
  for (const lines of [[], [''], ['PRIVATE_RAW_CONTENT'], [envelope('SOME_OTHER_EVENT', { text: 'PRIVATE_RAW_CONTENT' })]]) {
    const report = aggregate(lines)
    assert.equal(report.TOTAL_EVENTS, 0); assert.equal(report.CANDIDATE_RATE, 'N/A')
    assert.equal(report.AGREEMENT_RATE, 'N/A'); assert.equal(report.DANGEROUS_DISAGREEMENT_RATE, 'N/A')
    assert.equal(report.PLANNER_LATENCY_P50_MS, 'N/A'); assert.equal(report.TOKEN_METRICS_AVAILABLE, 'NO')
    assert.equal(report.POTENTIAL_PLANNER_CALLS_SAVED, 0); assert.equal(report.POTENTIAL_PLANNER_TOKENS_SAVED, '0')
    assert.ok(!/NaN|Infinity|PRIVATE_RAW_CONTENT/.test(format(report)))
  }
})
await test('malformed diagnostic and forged comparison metadata are rejected with count only', () => {
  const malformed = [event(true, 'OTHER'), event(false, 'DIRECT', { comparisonEligible: true }),
    event(true, 'SEARCH', { disagreement: false }), event(true, 'SEARCH', { reviewRequired: false }),
    event(true, 'DIRECT', { plannerInvoked: false }), event(true, 'DIRECT', { mode: 'LIVE' }),
    event(true, 'DIRECT', { agreement: false }), event(true, 'DIRECT', { candidateReason: 'PRIVATE_REASON' }),
    event(true, 'DIRECT', { plannerFailureCategory: 'PRIVATE_ERROR' }), event(true, 'DIRECT', { proofChars: 129 }),
    event(true, 'DIRECT', { msgIdToken: 'RAW_REQUESTER' }), event(true, 'DIRECT', { routerLatencyMs: 'Infinity' }),
    event(true, 'DIRECT', { plannerLatencyMs: -1 }), event(true, 'DIRECT', { plannerInputTokens: 1.5 }),
    event() + '|comparisonEligible=false', event().replace('pid=123', 'pid=0'),
    event().replace(TIME, 'BAD_TIMESTAMP'), event() + '|detail=' + 'x'.repeat(8192)]
  const report = aggregate([...malformed, event()])
  assert.equal(report.TOTAL_EVENTS, 1); assert.equal(report.MALFORMED_SHADOW_EVENTS, malformed.length)
  assert.equal(report.INPUT_SHADOW_EVENTS, malformed.length + 1)
  assert.ok(!/PRIVATE_REASON|PRIVATE_ERROR|RAW_REQUESTER|BAD_TIMESTAMP/.test(format(report)))
})
await test('unknown fields and opaque content cannot become samples or leak into report', () => {
  const raw = 'PRIVATE_QUESTION_QUOTE_MEMORY_PROMPT_QUERY_RESPONSE_DISPLAY_NAME'
  const report = aggregate([event(true, 'DIRECT', { unexpectedContent: raw }),
    envelope('MIRROR', { detail: `WEB_SEARCH_ROUTE_SHADOW ${raw}` }),
    `[WEB_SEARCH_ROUTE_SHADOW] ${raw}`])
  assert.equal(report.TOTAL_EVENTS, 1); assert.ok(!format(report).includes(raw))
})
await test('explicit real usage schema aggregates exact tokens and DIRECT agreement subset only', () => {
  // Synthetic diagnostics test supported numeric fields; they are not production evidence.
  const report = aggregate([
    event(true, 'DIRECT', { plannerInputTokens: 100, plannerOutputTokens: 10, plannerTotalTokens: 110 }),
    event(true, 'SEARCH', { plannerInputTokens: 200, plannerOutputTokens: 20, plannerTotalTokens: 220 }),
    event(false, 'DIRECT', { plannerInputTokens: 300, plannerOutputTokens: 30, plannerTotalTokens: 330 }),
  ])
  assert.equal(report.TOKEN_METRICS_AVAILABLE, 'YES')
  assert.equal(report.PLANNER_INPUT_TOKENS_TOTAL, '600'); assert.equal(report.PLANNER_OUTPUT_TOKENS_TOTAL, '60')
  assert.equal(report.PLANNER_TOTAL_TOKENS, '660'); assert.equal(report.POTENTIAL_PLANNER_TOKENS_SAVED, '110')
  assert.equal(report.PLANNER_INPUT_TOKENS_P50, 200); assert.equal(report.PLANNER_INPUT_TOKENS_P95, 300)
  assert.equal(report.PLANNER_OUTPUT_TOKENS_P50, 20); assert.equal(report.PLANNER_OUTPUT_TOKENS_P95, 30)
  assert.equal(report.ACTUAL_PLANNER_TOKENS_SAVED, 0)
})
await test('missing or partial usage stays unavailable instead of estimating totals', () => {
  for (const report of [aggregate([event()]), aggregate([event(true, 'DIRECT', { plannerInputTokens: 100 })]),
    aggregate([event(true, 'DIRECT', { plannerInputTokens: 100, plannerOutputTokens: 10, plannerTotalTokens: 110 }), event()])]) {
    assert.equal(report.TOKEN_METRICS_AVAILABLE, 'NO'); assert.equal(report.PLANNER_TOTAL_TOKENS, 'NOT_AVAILABLE')
    assert.equal(report.POTENTIAL_PLANNER_TOKENS_SAVED, 'NOT_AVAILABLE')
  }
  const zeroUsage = aggregate([event(true, 'DIRECT', { plannerInputTokens: 0, plannerOutputTokens: 0, plannerTotalTokens: 0 })])
  assert.equal(zeroUsage.TOKEN_METRICS_AVAILABLE, 'YES'); assert.equal(zeroUsage.PLANNER_TOTAL_TOKENS, '0')
})
await test('real existing PROVIDER_CACHE_USAGE prompt tokens join by unique PID token and Planner time window', () => {
  const report = aggregate([usage(), event()])
  assert.equal(report.PLANNER_INPUT_TOKENS_TOTAL, '100'); assert.equal(report.INPUT_TOKEN_USAGE_JOINED, 1)
  assert.equal(report.INPUT_TOKEN_METRICS_AVAILABLE, 'YES'); assert.equal(report.TOKEN_METRICS_AVAILABLE, 'NO')
  assert.equal(report.PLANNER_OUTPUT_TOKENS_TOTAL, 'NOT_AVAILABLE'); assert.equal(report.PLANNER_TOTAL_TOKENS, 'NOT_AVAILABLE')
  assert.equal(report.POTENTIAL_PLANNER_TOKENS_SAVED, 'NOT_AVAILABLE')
})
await test('ambiguous stale wrong phase wrong PID future and unknown usage never supplies fabricated tokens', () => {
  for (const lines of [[usage(), usage(), event()], [usage(), event(), event()],
    [usage({ phase: 'FINAL_ANSWER' }), event()], [usage({ msgIdToken: '123456' }), event()],
    [usage().replace('pid=123', 'pid=124'), event()], [usage({}, '2026-10-01T03:00:00.000Z'), event()],
    [usage({}, '2026-10-01T04:00:02.000Z'), event()], [usage({ promptTokens: 'UNKNOWN' }), event()],
    [usage({ promptTokens: 100.5 }), usage(), event()], [usage(), event().replace('plannerLatencyMs=1000|', '')]]) {
    const report = aggregate(lines)
    assert.equal(report.PLANNER_INPUT_TOKENS_TOTAL, 'NOT_AVAILABLE'); assert.equal(report.INPUT_TOKEN_USAGE_JOINED, 0)
  }
  assert.equal(aggregate([usage(), usage(), event()]).AMBIGUOUS_USAGE_CORRELATIONS, 1)
  assert.equal(aggregate([usage({ promptTokens: 100.5 }), event()]).MALFORMED_USAGE_EVENTS, 1)
})
await test('nearest-rank latency percentile and explicit metric coverage', () => {
  const report = aggregate(Array.from({ length: 20 }, (_, index) => event(true, 'DIRECT', { plannerLatencyMs: index + 1 })))
  assert.equal(report.PLANNER_LATENCY_SAMPLE_COUNT, 20); assert.equal(report.PLANNER_LATENCY_P50_MS, 10)
  assert.equal(report.PLANNER_LATENCY_P95_MS, 19); assert.equal(report.LATENCY_METRICS_AVAILABLE, 'YES')
  const legacy = fields(); delete legacy.plannerLatencyMs; delete legacy.agreement; delete legacy.plannerFailureCategory
  const mixed = aggregate([envelope('WEB_SEARCH_ROUTE_SHADOW', legacy), event(true, 'DIRECT', { plannerLatencyMs: 12.5 })])
  assert.equal(mixed.TOTAL_EVENTS, 2); assert.equal(mixed.PLANNER_LATENCY_SAMPLE_COUNT, 1)
  assert.equal(mixed.PLANNER_LATENCY_P50_MS, 12.5); assert.equal(mixed.PLANNER_LATENCY_P95_MS, 12.5)
})
await test('token sums remain exact above safe Number range', () => {
  const metrics = { plannerInputTokens: Number.MAX_SAFE_INTEGER, plannerOutputTokens: 0, plannerTotalTokens: Number.MAX_SAFE_INTEGER }
  const report = aggregate([event(true, 'DIRECT', metrics), event(true, 'DIRECT', metrics)])
  assert.equal(report.PLANNER_TOTAL_TOKENS, '18014398509481982')
  assert.equal(report.POTENTIAL_PLANNER_TOKENS_SAVED, '18014398509481982')
})
await test('real emitDiagnostic/PersistentRuntimeLogSink envelope and readonly CLI round trip', () => {
  const directory = mkdtempSync(join(tmpdir(), 'shadow-report-test-'))
  const log = new PersistentRuntimeLog({ fileBaseName: 'report', directory })
  const originalLog = console.log
  try {
    emitDiagnostic(() => {}, new PersistentRuntimeLogSink(log, 'agent-web-search'), 'WEB_SEARCH_ROUTE_SHADOW', fields())
    log.flush()
    const path = log.filePath
    const before = readFileSync(path)
    const args = [fileURLToPath(new URL('./web-search-router-shadow-report.js', import.meta.url)), path]
    const result = spawnSync(process.execPath, args, { encoding: 'utf8' })
    assert.equal(result.status, 0); assert.match(result.stdout, /^WEB_SEARCH_ROUTER_SHADOW_REPORT\n/)
    assert.match(result.stdout, /TOTAL_EVENTS=1\n/); assert.match(result.stdout, /TOKEN_METRICS_AVAILABLE=NO\n/)
    assert.deepEqual(readFileSync(path), before)
    const invalid = spawnSync(process.execPath, args.slice(0, 1), { encoding: 'utf8' })
    assert.equal(invalid.status, 1); assert.match(invalid.stderr, /INVALID_LOG_ARGUMENTS/)
    const unreadable = spawnSync(process.execPath, [args[0], join(directory, 'PRIVATE_MISSING_FILE')], { encoding: 'utf8' })
    assert.equal(unreadable.status, 1); assert.ok(!unreadable.stderr.includes('PRIVATE_MISSING_FILE'))
    const duplicate = spawnSync(process.execPath, [...args, path], { encoding: 'utf8' })
    assert.equal(duplicate.status, 1)
    const empty = join(directory, 'empty.log'); writeFileSync(empty, '')
    const emptyResult = spawnSync(process.execPath, [args[0], empty], { encoding: 'utf8' })
    assert.equal(emptyResult.status, 0); assert.match(emptyResult.stdout, /TOTAL_EVENTS=0\n/)
  } finally { console.log = originalLog; log.dispose(); rmSync(directory, { recursive: true, force: true }) }
})

const DIRECT: WebSearchDecision = { action: 'DIRECT', query: null, reasonCode: 'DIRECT_SUFFICIENT', mode: 'GENERAL', recencyWindow: 'NONE' }
const SEARCH: WebSearchDecision = { action: 'SEARCH', query: 'PRIVATE_QUERY_SENTINEL', reasonCode: 'EXTERNAL_VERIFICATION', mode: 'GENERAL', recencyWindow: 'NONE' }
function request(): AgentRequest {
  return { conversationKey: 'group:PRIVATE_ROOM', conversationType: 'GROUP', conversationId: 'PRIVATE_ROOM',
    senderId: 'PRIVATE_REQUESTER', requesterId: 'PRIVATE_REQUESTER', requesterSource: 'Signature', requesterRole: 'MEMBER',
    ownerConfigured: false, ownerDisplayName: null, senderName: 'PRIVATE_DISPLAY', publicDisplayName: 'PRIVATE_PUBLIC_NAME',
    messageId: 'PRIVATE_MSG', timestamp: Date.now(), text: '@BOT 2+3', rawText: '@BOT 2+3', mentionState: 'MENTIONED',
    explicitlyAddressed: true,
    activationSource: 'NATIVE_MENTION',
    botMentionSpans: { trust: 'VALID', spans: [{ start: 0, length: 4 }] },
    userContentSpan: { trust: 'VALID', span: { start: 0, length: 8 } }, metadata: { rawMessageType: 1 } }
}
for (const action of ['DIRECT', 'SEARCH', 'UNAVAILABLE', 'INVALID_FAILURE_CATEGORY', 'DEADLINE'] as const) {
  await test(`instrumentation ${action} preserves original call deadline and safe diagnostic fields`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shadow-instrumentation-test-'))
    const log = new PersistentRuntimeLog({ fileBaseName: 'instrumentation', directory })
    const original = console.log
    const lines: string[] = []
    console.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')) }
    let now = 0
    const deadline = new RequestDeadline(50_000, () => now)
    let calls = 0
    let finalCalls = 0
    const planner: WebSearchPlannerLike = { plan: async (_input, _forbidden, observedDeadline) => {
      calls += 1; assert.equal(observedDeadline, deadline)
      if (action === 'DEADLINE') { now = 50_001; throw new RequestDeadlineExceededError('WEB_SEARCH_PLANNER') }
      if (action === 'INVALID_FAILURE_CATEGORY') return { result: 'FAIL', decision: DIRECT, failureReason: 'PRIVATE_FAILURE_TEXT' as 'COMPLETION_ERROR' }
      return { result: action === 'UNAVAILABLE' ? 'FAIL' : 'PASS', decision: action === 'SEARCH' ? SEARCH : DIRECT,
        failureReason: action === 'UNAVAILABLE' ? 'COMPLETION_ERROR' : undefined }
    } }
    const chat = new ChatService('https://provider.invalid', 'test', 'test')
    chat.reply = async (_recent, _question, context, _internal, _sink, _msg, observedDeadline) => {
      finalCalls += 1; assert.equal(observedDeadline, deadline)
      assert.equal(context.adaptiveSearchRecovery !== undefined, action === 'DIRECT')
      return 'FINAL_SENTINEL'
    }
    const agent = new ProductionChatAgent(chat, { persistentLog: log, webSearchPlanner: planner,
      requestDeadlineFactory: () => deadline, webSearchProvider: null })
    try {
      await agent.complete(request())
      assert.equal(calls, 1); assert.equal(finalCalls, action === 'DEADLINE' ? 0 : 1)
      assert.equal(deadline.deadlineAt, 50_000)
      const diagnostics = lines.filter((line) => line.startsWith('[WEB_SEARCH_ROUTE_SHADOW]'))
      assert.equal(diagnostics.length, 1)
      assert.match(diagnostics[0], /plannerLatencyMs=\d/)
      assert.match(diagnostics[0], /plannerInputTokens=NOT_AVAILABLE plannerOutputTokens=NOT_AVAILABLE plannerTotalTokens=NOT_AVAILABLE/)
      assert.ok(diagnostics[0].includes(`plannerFailureCategory=${action === 'DEADLINE' ? 'REQUEST_DEADLINE'
        : action === 'INVALID_FAILURE_CATEGORY' ? 'PLANNER_FAILURE' : action === 'UNAVAILABLE' ? 'COMPLETION_ERROR' : 'NONE'}`))
      for (const raw of ['PRIVATE_QUERY_SENTINEL', 'PRIVATE_FAILURE_TEXT', 'PRIVATE_ROOM', 'PRIVATE_REQUESTER', 'PRIVATE_MSG', 'PRIVATE_DISPLAY', 'PRIVATE_PUBLIC_NAME', '2+3']) {
        assert.ok(!diagnostics[0].includes(raw))
      }
      log.flush()
      const report = aggregate(readFileSync(log.filePath, 'utf8').split('\n'))
      assert.equal(report.TOTAL_EVENTS, 1); assert.equal(report.MALFORMED_SHADOW_EVENTS, 0)
      assert.equal(report.PLANNER_LATENCY_SAMPLE_COUNT, 1); assert.equal(report.TOKEN_METRICS_AVAILABLE, 'NO')
      assert.equal(report.AGREEMENT_COUNT, action === 'DIRECT' ? 1 : 0)
    } finally { console.log = original; log.dispose(); rmSync(directory, { recursive: true, force: true }) }
  })
}

console.log(`[SHADOW_REPORT_SUMMARY] cases=${cases} failures=${failures}`)
if (failures > 0) process.exitCode = 1
