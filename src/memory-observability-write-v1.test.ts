/**
 * Regression suite for YEYE_MEMORY_OBSERVABILITY_WRITE_PATH_V1:
 *  A. Source correlation (single/multi message, multi-candidate, cross-batch
 *     EvidenceAccumulator, multi-request flush, timer flush, invalid index,
 *     missing messageId, dedup, truncation cap).
 *  B. Write outcomes (ADD, UPDATE, SUPERSEDE, DELETE, SKIPPED, POLICY_REJECTED,
 *     EVIDENCE_REJECTED, EXTRACTOR_FAILED, PARSE_FAILED vs empty array,
 *     STORE_SAVE_FAILED vs STORE_SAVE_PASS) & log-to-store consistency.
 *  C. Legacy MemoryRecord compatibility (no implicit migration, status=UNKNOWN).
 *  D. Privacy & unified HMAC token contract (context.ts raw suffix leak fix,
 *     transport/context consistency, cross-restart stability, no raw fallback,
 *     domain separation, no raw content/ids in diagnostics or provenance).
 *  E. PersistentRuntimeLog 7-day UTC retention & managed-file pruning in
 *     isolated temp directories with controllable clock and fail-open errors.
 *  F. Unchanged business behavior (trigger policy, scope isolation, 0 extra LLM calls).
 */
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { GroupContext } from './context.js'
import {
  identityToken,
  MESSAGE_ID_TOKEN_LENGTH,
  messageIdToken,
  setProcessSaltOverride,
  SOURCE_MESSAGE_REF_LENGTH,
  sourceMessageRef,
  TOKEN_SALT_ENV,
} from './identity-observer.js'
import { MemoryExtractor } from './memory-extractor.js'
import {
  buildMemoryProvenance,
  MEMORY_PROVENANCE_MAX_REFS,
  provenanceStatusOf,
  type MemoryRecord,
} from './memory-models.js'
import { MemoryService } from './memory-service.js'
import { MemoryStore, memoryFileIn } from './memory-store.js'
import { PersistentRuntimeLog, PersistentRuntimeLogSink } from './persistent-runtime-log.js'
import { ProductionChatAgent } from './production-agent-receiver.js'
import { ProductionAgentTransportServer } from './production-agent-transport.js'
import { ChatService } from './chat.js'
import type { AgentRequest } from './agent-adapter.js'

const TEST_SALT = 'yeye-observability-write-v1-stable-salt-32bytes!'
const ROOM = 'obs-room-9001@chatroom'
const MEMBER_A = 'sig_obs_member_alpha_001'
const MEMBER_B = 'sig_obs_member_beta_002'
const OWNER_ID = 'sig_obs_owner_001'
const SYNTHETIC_MSG_ID = 'wxmsg_998877665544332211_SECRET99'
const SYNTHETIC_SUFFIX = SYNTHETIC_MSG_ID.slice(-6)

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `yeye-obs-${prefix}-`))
  tempDirs.push(dir)
  return dir
}

function cleanup(): void {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore temp cleanup errors
    }
  }
}

interface ParsedLogLine {
  component: string
  event: string
  fields: Map<string, string>
  raw: string
}

function parseDurableLines(directory: string, baseName: string): ParsedLogLine[] {
  const files = readdirSync(directory)
    .filter((name) => name.startsWith(`${baseName}-`) && name.endsWith('.log'))
    .sort()
  const lines: ParsedLogLine[] = []
  for (const name of files) {
    const content = readFileSync(join(directory, name), 'utf8')
    for (const raw of content.split(/\r?\n/u)) {
      if (!raw) continue
      const parts = raw.split('|')
      if (parts.length < 5) continue
      const fields = new Map<string, string>()
      for (const token of parts.slice(4)) {
        const eq = token.indexOf('=')
        if (eq > 0) {
          fields.set(token.slice(0, eq), token.slice(eq + 1))
        }
      }
      lines.push({
        component: parts[2] ?? '',
        event: parts[3] ?? '',
        fields,
        raw,
      })
    }
  }
  return lines
}

function readStoredRecords(filePath: string): MemoryRecord[] {
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { version: number; records: MemoryRecord[] }
  return parsed.records
}

function createMemoryHarness(options: {
  extractorResponses?: readonly string[]
  extractorError?: Error
  mutateResponse?: string
  now?: () => number
  storeFilePath?: string
} = {}) {
  const logDir = makeTempDir('log')
  const storeDir = makeTempDir('store')
  const filePath = options.storeFilePath ?? memoryFileIn(storeDir)
  const log = new PersistentRuntimeLog({ fileBaseName: 'obs', directory: logDir })
  const sink = new PersistentRuntimeLogSink(log, 'agent-memory')
  const stdout: string[] = []
  const responses = options.extractorResponses ?? ['[]']
  let extractorCallCount = 0
  let idCounter = 0

  const store = new MemoryStore({
    filePath,
    log: (line) => stdout.push(line),
    sink,
    pathSource: 'TEST',
  })
  const service = new MemoryService({
    store,
    extractor: new MemoryExtractor(async () => {
      extractorCallCount += 1
      if (options.extractorError) {
        throw options.extractorError
      }
      const idx = Math.min(extractorCallCount - 1, responses.length - 1)
      return responses[idx] ?? '[]'
    }),
    mutate: async () => options.mutateResponse ?? '{"operation":"NONE"}',
    now: options.now ?? (() => 1_765_000_000_000),
    idFactory: () => {
      idCounter += 1
      return `mem-${idCounter.toString().padStart(4, '0')}`
    },
    log: (line) => stdout.push(line),
    sink,
  })

  return {
    logDir,
    storeDir,
    filePath,
    log,
    sink,
    stdout,
    store,
    service,
    getExtractorCalls: () => extractorCallCount,
    durable: () => {
      log.flush()
      return parseDurableLines(logDir, 'obs')
    },
    durableText: () => {
      log.flush()
      return readdirSync(logDir)
        .filter((name) => name.startsWith('obs-') && name.endsWith('.log'))
        .sort()
        .map((name) => readFileSync(join(logDir, name), 'utf8'))
        .join('')
    },
  }
}

const TRUSTED_FRAMING = {
  mentionState: 'MENTIONED' as const,
  botMentionSpanTrust: 'VALID' as const,
  botMentionSpanCount: 1,
  userContentSpanTrust: 'VALID' as const,
}

let passed = 0
let failed = 0

async function runCase(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    passed += 1
    console.log(`[MEMORY_OBS_V1_CASE] name=${name} result=PASS`)
  } catch (error) {
    failed += 1
    const detail = error instanceof Error ? error.stack ?? error.message : String(error)
    console.error(`[MEMORY_OBS_V1_CASE] name=${name} result=FAIL detail=${detail}`)
  }
}

// Pin stable salt for most cases; dedicated cases verify restart & missing-key behavior.
const savedSaltEnv = process.env[TOKEN_SALT_ENV]
process.env[TOKEN_SALT_ENV] = TEST_SALT
setProcessSaltOverride(null)

try {
  // =========================================================================
  // D. context.ts raw suffix leak fix + unified HMAC token contract
  // =========================================================================
  await runCase('context-no-raw-message-id-suffix-and-transport-consistency', () => {
    const logDir = makeTempDir('ctx-hmac')
    const log = new PersistentRuntimeLog({ fileBaseName: 'ctx', directory: logDir })
    const sink = new PersistentRuntimeLogSink(log, 'agent-receiver')
    const context = new GroupContext(20, sink)

    context.append(ROOM, {
      senderId: MEMBER_A,
      senderName: 'MEMBER_1',
      text: 'synthetic context line',
      timestamp: 1_765_000_000_000,
    }, SYNTHETIC_MSG_ID)
    context.window(ROOM, 10, 1000, SYNTHETIC_MSG_ID)
    log.flush()

    const expectedToken = messageIdToken(SYNTHETIC_MSG_ID)
    assert.equal(expectedToken.length, MESSAGE_ID_TOKEN_LENGTH)
    assert.ok(expectedToken.length >= 16)
    assert.match(expectedToken, /^[A-F0-9]{16}$/u)

    // Transport uses the exact same unified messageIdToken helper via PersistentRuntimeLog.
    const transportToken = log.messageIdTokenFor(SYNTHETIC_MSG_ID)
    assert.equal(transportToken, expectedToken)

    // Verify ProductionAgentTransportServer internal helper produces identical token.
    const transport = new ProductionAgentTransportServer({
      pipeName: 'unused-test-pipe',
      agent: { complete: async () => '' },
      persistentLog: log,
    })
    const serverToken = (transport as unknown as { messageIdToken(id: string | number): string }).messageIdToken(SYNTHETIC_MSG_ID)
    assert.equal(serverToken, expectedToken)

    // Domain separation: identityToken != messageIdToken != sourceMessageRef.
    const idTok = identityToken(SYNTHETIC_MSG_ID)
    const srcRef = sourceMessageRef(SYNTHETIC_MSG_ID, { requireStableKey: true })
    assert.ok(srcRef !== null && srcRef.length === SOURCE_MESSAGE_REF_LENGTH && srcRef.length >= 16)
    assert.notEqual(expectedToken, idTok)
    assert.notEqual(srcRef, expectedToken)
    assert.notEqual(srcRef, idTok)

    const lines = parseDurableLines(logDir, 'ctx')
    const appendLine = lines.find((line) => line.event === 'CONTEXT_APPEND')
    const readLine = lines.find((line) => line.event === 'CONTEXT_READ')
    assert.ok(appendLine && readLine)
    assert.equal(appendLine.fields.get('msgIdToken'), expectedToken)
    assert.equal(readLine.fields.get('msgIdToken'), expectedToken)

    // Raw ID and raw 6-char suffix must NEVER appear anywhere in context logs.
    const allText = lines.map((line) => line.raw).join('\n')
    assert.equal(allText.includes(SYNTHETIC_MSG_ID), false, 'raw messageId leaked')
    assert.equal(allText.includes(SYNTHETIC_SUFFIX), false, 'RAW_MESSAGE_ID_SUFFIX_LEAK')

    log.dispose()
    console.log('RAW_MESSAGE_ID_SUFFIX_LEAK=FAIL')
    console.log('HMAC_TOKEN_CONSISTENCY=PASS')
  })

  await runCase('hmac-token-stable-across-restart-and-no-raw-fallback', () => {
    const observerUrl = pathToFileURL(join(process.cwd(), 'dist', 'identity-observer.js')).href
    const probeScript = `
      import { messageIdToken, sourceMessageRef, hasStableTokenKey } from ${JSON.stringify(observerUrl)};
      const id = ${JSON.stringify(SYNTHETIC_MSG_ID)};
      console.log(JSON.stringify({
        stable: hasStableTokenKey(),
        msgTok: messageIdToken(id),
        srcRef: sourceMessageRef(id, { requireStableKey: true }),
      }));
    `
    // Two independent subprocesses with the same WECHAT_LOG_TOKEN_SALT simulate restart.
    const envStable = { ...process.env, [TOKEN_SALT_ENV]: TEST_SALT }
    const run1 = spawnSync(process.execPath, ['--input-type=module', '-e', probeScript], {
      encoding: 'utf8',
      env: envStable,
    })
    const run2 = spawnSync(process.execPath, ['--input-type=module', '-e', probeScript], {
      encoding: 'utf8',
      env: envStable,
    })
    assert.equal(run1.status, 0, run1.stderr)
    assert.equal(run2.status, 0, run2.stderr)
    const out1 = JSON.parse(run1.stdout.trim()) as { stable: boolean; msgTok: string; srcRef: string | null }
    const out2 = JSON.parse(run2.stdout.trim()) as { stable: boolean; msgTok: string; srcRef: string | null }
    assert.equal(out1.stable, true)
    assert.equal(out2.stable, true)
    assert.equal(out1.msgTok, out2.msgTok)
    assert.equal(out1.srcRef, out2.srcRef)
    assert.equal(out1.msgTok, messageIdToken(SYNTHETIC_MSG_ID))
    assert.equal(out1.srcRef, sourceMessageRef(SYNTHETIC_MSG_ID, { requireStableKey: true }))

    // Subprocess with WECHAT_LOG_TOKEN_SALT removed: NO raw fallback, requireStableKey fails closed.
    const envNoSalt = { ...process.env }
    delete envNoSalt[TOKEN_SALT_ENV]
    const runNoSalt = spawnSync(process.execPath, ['--input-type=module', '-e', probeScript], {
      encoding: 'utf8',
      env: envNoSalt,
    })
    assert.equal(runNoSalt.status, 0, runNoSalt.stderr)
    const outNoSalt = JSON.parse(runNoSalt.stdout.trim()) as { stable: boolean; msgTok: string; srcRef: string | null }
    assert.equal(outNoSalt.stable, false)
    assert.match(outNoSalt.msgTok, /^[A-F0-9]{16}$/u)
    assert.equal(outNoSalt.msgTok.includes(SYNTHETIC_SUFFIX), false)
    assert.equal(outNoSalt.msgTok.includes(SYNTHETIC_MSG_ID), false)
    assert.notEqual(outNoSalt.msgTok, out1.msgTok)
    assert.equal(outNoSalt.srcRef, null)

    console.log('TOKEN_STABLE_ACROSS_RESTART=PASS')
    console.log('NO_RAW_FALLBACK=PASS')
  })

  // =========================================================================
  // E. PersistentRuntimeLog 7-day retention & managed-file pruning
  // =========================================================================
  await runCase('persistent-runtime-log-7-day-retention-and-boundaries', () => {
    const dirA = makeTempDir('retention-a')
    const dirB = makeTempDir('retention-b')
    const currentNow = new Date('2026-12-08T12:00:00.000Z')

    // Managed logs across boundaries (today = 2026-12-08, retentionDays = 7, cutoff = 2026-12-01T00:00:00Z)
    const oldCrossYear = 'agent-20000101-000000000.log'
    const oldCrossMonth = 'agent-20261130-235959000.log' // 8 days ago -> MUST DELETE
    const exactBoundary = 'agent-20261201-000000000.log' // exactly 7 days ago -> MUST KEEP
    const exactBoundaryPlain = 'agent-20261201.log' // legacy same-day format at boundary -> MUST KEEP
    const recentLog = 'agent-20261206-100000000.log' // 2 days ago -> MUST KEEP
    // Malformed & unrelated files -> MUST NEVER BE DELETED
    const malformedDate = 'agent-20260230-000000000.log'
    const malformedSuffix = 'agent-20261101-bad.log'
    const malformedName = 'agent-notadate.log'
    const unrelatedMemory = 'memory.json'
    const unrelatedContinuity = 'restart-continuity.json'
    const unrelatedCorpus = '2026-12.jsonl'
    const otherBaseLog = 'hook-ui-20000101-000000000.log'

    for (const file of [
      oldCrossYear, oldCrossMonth, exactBoundary, exactBoundaryPlain, recentLog,
      malformedDate, malformedSuffix, malformedName,
      unrelatedMemory, unrelatedContinuity, unrelatedCorpus, otherBaseLog,
    ]) {
      writeFileSync(join(dirA, file), 'fixture\n', 'utf8')
    }
    // Separate isolated temp directory must be untouched.
    writeFileSync(join(dirB, oldCrossYear), 'other-dir\n', 'utf8')

    const log = new PersistentRuntimeLog({
      fileBaseName: 'agent',
      directory: dirA,
      retentionDays: 7,
      maxFiles: 20,
      now: () => currentNow,
    })
    log.write('agent-receiver', 'RETENTION_CHECK', { result: 'PASS' })
    log.flush()
    log.dispose()

    assert.equal(existsSync(join(dirA, oldCrossYear)), false, '2000-01-01 old log must be pruned')
    assert.equal(existsSync(join(dirA, oldCrossMonth)), false, '8-day-old cross-month log must be pruned')
    assert.equal(existsSync(join(dirA, exactBoundary)), true, 'exact 7-day boundary log must be kept')
    assert.equal(existsSync(join(dirA, exactBoundaryPlain)), true, 'exact 7-day plain log must be kept')
    assert.equal(existsSync(join(dirA, recentLog)), true, '2-day-old log must be kept')
    assert.equal(existsSync(join(dirA, malformedDate)), true, 'malformed calendar date must be kept')
    assert.equal(existsSync(join(dirA, malformedSuffix)), true, 'malformed suffix must be kept')
    assert.equal(existsSync(join(dirA, malformedName)), true, 'malformed filename must be kept')
    assert.equal(existsSync(join(dirA, unrelatedMemory)), true, 'memory.json must be kept')
    assert.equal(existsSync(join(dirA, unrelatedContinuity)), true, 'restart-continuity.json must be kept')
    assert.equal(existsSync(join(dirA, unrelatedCorpus)), true, 'corpus file must be kept')
    assert.equal(existsSync(join(dirA, otherBaseLog)), true, 'other baseName log must be kept')
    assert.equal(existsSync(join(dirB, oldCrossYear)), true, 'different temp dir must be untouched')

    const written = parseDurableLines(dirA, 'agent')
    assert.ok(written.some((line) => line.event === 'RETENTION_CHECK' && line.fields.get('result') === 'PASS'))
  })

  await runCase('persistent-runtime-log-max-files-and-prune-failure-fail-open', () => {
    // 1. maxFiles accounts for the newly rotated active file so total managed count stays <= maxFiles.
    const capDir = makeTempDir('retention-cap')
    const now = new Date('2026-12-08T12:00:00.000Z')
    writeFileSync(join(capDir, 'agent-20261205-010000000.log'), 'a\n', 'utf8')
    writeFileSync(join(capDir, 'agent-20261206-010000000.log'), 'b\n', 'utf8')
    writeFileSync(join(capDir, 'agent-20261207-010000000.log'), 'c\n', 'utf8')

    const capLog = new PersistentRuntimeLog({
      fileBaseName: 'agent',
      directory: capDir,
      retentionDays: 7,
      maxFiles: 3,
      now: () => now,
    })
    capLog.write('agent-receiver', 'CAP_CHECK', { result: 'PASS' })
    capLog.flush()
    capLog.dispose()

    const managedAfter = readdirSync(capDir).filter((name) => name.startsWith('agent-') && name.endsWith('.log'))
    assert.equal(managedAfter.length, 3, `expected <= 3 managed files, got ${managedAfter.join(', ')}`)
    assert.equal(existsSync(join(capDir, 'agent-20261205-010000000.log')), false, 'oldest overflow file pruned')

    // 2. Cleanup failure degrades gracefully: diagnostic written to stderr, normal log write still succeeds.
    const failDir = makeTempDir('retention-fail')
    writeFileSync(join(failDir, 'agent-20261101-000000000.log'), 'stale\n', 'utf8')
    const stderrLines: string[] = []
    const origStderrWrite = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: unknown) => {
      stderrLines.push(String(chunk))
      return true
    }) as typeof process.stderr.write
    try {
      const failLog = new PersistentRuntimeLog({
        fileBaseName: 'agent',
        directory: failDir,
        retentionDays: 7,
        now: () => now,
        unlinkFile: () => {
          throw new Error('EPERM_SYNTHETIC_UNLINK_FAILURE')
        },
      })
      failLog.write('agent-receiver', 'AFTER_PRUNE_FAILURE', { result: 'PASS' })
      failLog.flush()
      failLog.dispose()
    } finally {
      process.stderr.write = origStderrWrite
    }

    assert.ok(stderrLines.some((line) => line.includes('phase=prune-unlink') && line.includes('result=FAIL')))
    const lines = parseDurableLines(failDir, 'agent')
    assert.ok(lines.some((line) => line.event === 'AFTER_PRUNE_FAILURE' && line.fields.get('result') === 'PASS'))
  })

  // =========================================================================
  // A. Source Correlation & Provenance
  // =========================================================================
  await runCase('single-and-multi-message-and-multi-candidate-correlation', async () => {
    const t1 = Date.parse('2026-12-07T01:00:00.000Z')
    const t2 = Date.parse('2026-12-07T01:01:00.000Z')
    const t3 = Date.parse('2026-12-07T01:02:00.000Z')
    const t4 = Date.parse('2026-12-07T01:03:00.000Z')

    const harness = createMemoryHarness({
      extractorResponses: [
        JSON.stringify([
          // Candidate 1: supported ONLY by M1
          { scope: 'MEMBER', subject: 'CURRENT_REQUESTER', kind: 'SELF_FACT', content: '我做后端开发', evidenceType: 'EXPLICIT_SELF_STATEMENT', evidence: ['M1'] },
          // Candidate 2: supported by M2 and M4 (NOT M1 or M3)
          { scope: 'MEMBER', subject: 'CURRENT_REQUESTER', kind: 'CONTENT_PREFERENCE', content: '我喜欢喝美式咖啡', evidenceType: 'EXPLICIT_PREFERENCE', evidence: ['M2', 'M4'] },
        ]),
      ],
    })

    // 4 messages from 4 distinct requests entering the same batch (3rd isn't chatTriggered, 4th triggers flush)
    harness.service.observeHumanMessage({
      messageId: 'm-corr-1', requestId: 'req_1', conversationType: 'GROUP', conversationId: ROOM,
      requesterId: MEMBER_A, requesterRole: 'MEMBER', speakerLabel: 'MEMBER_1',
      text: '我做后端开发', timestamp: t1, chatTriggered: false,
    }, undefined, messageIdToken('m-corr-1'))
    harness.service.observeHumanMessage({
      messageId: 'm-corr-2', requestId: 'req_2', conversationType: 'GROUP', conversationId: ROOM,
      requesterId: MEMBER_A, requesterRole: 'MEMBER', speakerLabel: 'MEMBER_1',
      text: '我平时喝美式咖啡', timestamp: t2, chatTriggered: false,
    }, undefined, messageIdToken('m-corr-2'))
    harness.service.observeHumanMessage({
      messageId: 'm-corr-3', requestId: 'req_3', conversationType: 'GROUP', conversationId: ROOM,
      requesterId: MEMBER_A, requesterRole: 'MEMBER', speakerLabel: 'MEMBER_1',
      text: '今天天气不错', timestamp: t3, chatTriggered: false,
    }, undefined, messageIdToken('m-corr-3'))
    harness.service.observeHumanMessage({
      messageId: 'm-corr-4', requestId: 'req_4', conversationType: 'GROUP', conversationId: ROOM,
      requesterId: MEMBER_A, requesterRole: 'MEMBER', speakerLabel: 'MEMBER_1',
      text: '冰美式最提神', timestamp: t4, chatTriggered: true,
    }, undefined, messageIdToken('m-corr-4'))
    await harness.service.flushAll()

    const ref1 = sourceMessageRef('m-corr-1', { requireStableKey: true })!
    const ref2 = sourceMessageRef('m-corr-2', { requireStableKey: true })!
    const ref3 = sourceMessageRef('m-corr-3', { requireStableKey: true })!
    const ref4 = sourceMessageRef('m-corr-4', { requireStableKey: true })!

    const records = readStoredRecords(harness.filePath)
    assert.equal(records.length, 2)

    const rec1 = records.find((r) => r.content === '我做后端开发')!
    const rec2 = records.find((r) => r.content === '我喜欢喝美式咖啡')!
    assert.deepEqual(rec1.provenance, {
      version: 1,
      status: 'VERIFIED',
      sourceMessageRefs: [{ ref: ref1, occurredAt: new Date(t1).toISOString() }],
      sourceMessageCount: 1,
      truncated: false,
    })
    assert.deepEqual(rec2.provenance, {
      version: 1,
      status: 'VERIFIED',
      sourceMessageRefs: [
        { ref: ref2, occurredAt: new Date(t2).toISOString() },
        { ref: ref4, occurredAt: new Date(t4).toISOString() },
      ],
      sourceMessageCount: 2,
      truncated: false,
    })
    // Unrelated M3 must NEVER appear in either record's provenance.
    assert.equal(JSON.stringify(records).includes(ref3), false)
    // Raw messageIds and requestIds must NEVER appear in persisted MemoryRecord.
    for (const raw of ['m-corr-1', 'm-corr-2', 'm-corr-3', 'm-corr-4', 'req_1', 'req_2', 'req_3', 'req_4']) {
      assert.equal(JSON.stringify(records).includes(raw), false)
    }

    const durable = harness.durable()
    const buffered = durable.filter((l) => l.event === 'MEMORY_TRIGGER' && l.fields.get('trigger') === 'BUFFERED')
    assert.equal(buffered.length, 3)
    assert.equal(buffered[0]!.fields.get('requestId'), 'req_1')
    assert.equal(buffered[0]!.fields.get('sourceMessageRef'), ref1)
    assert.equal(buffered[1]!.fields.get('requestId'), 'req_2')
    assert.equal(buffered[2]!.fields.get('requestId'), 'req_3')

    const flushStarted = durable.find((l) => l.event === 'MEMORY_FLUSH' && l.fields.get('stage') === 'FLUSH_STARTED')!
    const batchId = flushStarted.fields.get('batchId')!
    assert.ok(batchId.startsWith('batch_'))
    assert.equal(flushStarted.fields.get('trigger'), 'CHAT_TRIGGER')
    assert.equal(flushStarted.fields.get('requestId'), 'req_4')
    assert.equal(flushStarted.fields.get('sourceMessageCount'), '4')
    assert.equal(flushStarted.fields.get('distinctRequestCount'), '4')

    const candEvents = durable.filter((l) => l.event === 'MEMORY_CANDIDATE')
    assert.equal(candEvents.length, 2)
    assert.equal(candEvents[0]!.fields.get('candidateId'), `${batchId}:c1`)
    assert.equal(candEvents[0]!.fields.get('sourceMessageRefs'), ref1)
    assert.equal(candEvents[0]!.fields.get('memoryId'), rec1.memoryId)
    assert.equal(candEvents[0]!.fields.get('operation'), 'ADD')
    assert.equal(candEvents[0]!.fields.get('saveResult'), 'PASS')

    assert.equal(candEvents[1]!.fields.get('candidateId'), `${batchId}:c2`)
    assert.equal(candEvents[1]!.fields.get('sourceMessageRefs'), `${ref2},${ref4}`)
    assert.equal(candEvents[1]!.fields.get('memoryId'), rec2.memoryId)

    const saves = durable.filter((l) => l.event === 'MEMORY_STORE' && l.fields.get('operation') === 'SAVE')
    assert.equal(saves.length, 2)
    assert.equal(saves[0]!.fields.get('batchId'), batchId)
    assert.equal(saves[0]!.fields.get('candidateId'), `${batchId}:c1`)
    assert.equal(saves[0]!.fields.get('memoryId'), rec1.memoryId)
    assert.equal(saves[0]!.fields.get('result'), 'PASS')
    assert.equal(harness.getExtractorCalls(), 1)
    harness.log.dispose()
  })

  await runCase('cross-batch-evidence-accumulator-provenance-merge', async () => {
    const t1 = Date.parse('2026-12-07T02:00:00.000Z')
    const t2 = Date.parse('2026-12-07T02:10:00.000Z')
    const harness = createMemoryHarness({
      extractorResponses: [
        JSON.stringify([{ scope: 'MEMBER', subject: 'CURRENT_REQUESTER', kind: 'SOFT_STYLE_PREFERENCE', content: '回复直接说重点', evidenceType: 'REPEATED_BEHAVIOR', evidence: ['M1'] }]),
        JSON.stringify([{ scope: 'MEMBER', subject: 'CURRENT_REQUESTER', kind: 'SOFT_STYLE_PREFERENCE', content: '回复直接说重点', evidenceType: 'REPEATED_BEHAVIOR', evidence: ['M1'] }]),
      ],
    })

    // Batch 1 -> WAITING (evidenceCount=1)
    for (let i = 1; i <= 3; i += 1) {
      harness.service.observeHumanMessage({
        messageId: `acc-b1-${i}`, requestId: `req_b1_${i}`, conversationType: 'GROUP', conversationId: ROOM,
        requesterId: MEMBER_A, requesterRole: 'MEMBER', speakerLabel: 'MEMBER_1',
        text: i === 1 ? '别讲太长直接说重点' : `补充${i}`, timestamp: t1 + i * 1000, chatTriggered: i === 3,
      })
    }
    await harness.service.flushAll()
    assert.equal(harness.store.liveRecordCount, 0)

    // Batch 2 -> ADMITTED (evidenceCount=2 across batches)
    for (let i = 1; i <= 3; i += 1) {
      harness.service.observeHumanMessage({
        messageId: `acc-b2-${i}`, requestId: `req_b2_${i}`, conversationType: 'GROUP', conversationId: ROOM,
        requesterId: MEMBER_A, requesterRole: 'MEMBER', speakerLabel: 'MEMBER_1',
        text: i === 1 ? '每次都直接说重点吧' : `再次${i}`, timestamp: t2 + i * 1000, chatTriggered: i === 3,
      })
    }
    await harness.service.flushAll()
    assert.equal(harness.store.liveRecordCount, 1)

    const refB1 = sourceMessageRef('acc-b1-1', { requireStableKey: true })!
    const refB2 = sourceMessageRef('acc-b2-1', { requireStableKey: true })!
    const records = readStoredRecords(harness.filePath)
    assert.deepEqual(records[0]!.provenance, {
      version: 1,
      status: 'VERIFIED',
      sourceMessageRefs: [
        { ref: refB1, occurredAt: new Date(t1 + 1000).toISOString() },
        { ref: refB2, occurredAt: new Date(t2 + 1000).toISOString() },
      ],
      sourceMessageCount: 2,
      truncated: false,
    })
    harness.log.dispose()
  })

  await runCase('timer-flush-invalid-source-index-missing-messageId-dedup-and-truncation', async () => {
    // 1. Timer flush + invalid index + forged ID -> trigger=TIMER, requestId=NONE, sourceMessageRefs=UNKNOWN
    const harness = createMemoryHarness({
      extractorResponses: [
        JSON.stringify([
          { scope: 'MEMBER', subject: 'CURRENT_REQUESTER', kind: 'SELF_FACT', content: '我住在杭州', evidenceType: 'EXPLICIT_SELF_STATEMENT', evidence: ['M99'] },
          { scope: 'MEMBER', subject: 'CURRENT_REQUESTER', kind: 'SELF_FACT', content: '我养了一只猫', evidenceType: 'EXPLICIT_SELF_STATEMENT', evidence: ['forged-msg-id'] },
        ]),
      ],
    })
    for (let i = 1; i <= 3; i += 1) {
      harness.service.observeHumanMessage({
        messageId: `timer-msg-${i}`, requestId: `req_timer_${i}`, conversationType: 'GROUP', conversationId: ROOM,
        requesterId: MEMBER_A, requesterRole: 'MEMBER', speakerLabel: 'MEMBER_1',
        text: `消息${i}`, timestamp: 1_765_000_000_000 + i * 1000, chatTriggered: false,
      })
    }
    harness.service.flushPendingBuffers()
    await harness.service.flushAll()

    const durable = harness.durable()
    const timerStart = durable.find((l) => l.event === 'MEMORY_FLUSH' && l.fields.get('stage') === 'FLUSH_STARTED')!
    assert.equal(timerStart.fields.get('trigger'), 'TIMER')
    assert.equal(timerStart.fields.get('requestId'), 'NONE')
    const cands = durable.filter((l) => l.event === 'MEMORY_CANDIDATE')
    assert.equal(cands.length, 2)
    assert.equal(cands[0]!.fields.get('decision'), 'EVIDENCE_REJECTED')
    assert.equal(cands[0]!.fields.get('reason'), 'EVIDENCE_INVALID')
    assert.equal(cands[0]!.fields.get('sourceMessageRefs'), 'UNKNOWN')
    assert.equal(cands[0]!.fields.get('sourceRefStatus'), 'UNKNOWN')
    assert.equal(cands[1]!.fields.get('sourceMessageRefs'), 'UNKNOWN')
    assert.equal(cands[1]!.raw.includes('forged-msg-id'), false)
    harness.log.dispose()

    // 2. Missing messageId -> UNKNOWN when sole source, PARTIAL when mixed with valid messageId.
    const missingHarness = createMemoryHarness({
      extractorResponses: [
        JSON.stringify([
          { scope: 'MEMBER', subject: 'CURRENT_REQUESTER', kind: 'SELF_FACT', content: '我喜欢跑步', evidenceType: 'EXPLICIT_SELF_STATEMENT', evidence: ['M1'] },
          { scope: 'MEMBER', subject: 'CURRENT_REQUESTER', kind: 'SELF_FACT', content: '我也喜欢游泳', evidenceType: 'EXPLICIT_SELF_STATEMENT', evidence: ['M1', 'M2'] },
        ]),
      ],
    })
    missingHarness.service.observeHumanMessage({
      messageId: '', requestId: 'req_empty_1', conversationType: 'GROUP', conversationId: ROOM,
      requesterId: MEMBER_A, requesterRole: 'MEMBER', speakerLabel: 'MEMBER_1',
      text: '我喜欢跑步', timestamp: 1_765_000_100_000, chatTriggered: false,
    })
    missingHarness.service.observeHumanMessage({
      messageId: 'valid-msg-2', requestId: 'req_valid_2', conversationType: 'GROUP', conversationId: ROOM,
      requesterId: MEMBER_A, requesterRole: 'MEMBER', speakerLabel: 'MEMBER_1',
      text: '我也喜欢游泳', timestamp: 1_765_000_101_000, chatTriggered: false,
    })
    missingHarness.service.observeHumanMessage({
      messageId: 'valid-msg-3', requestId: 'req_valid_3', conversationType: 'GROUP', conversationId: ROOM,
      requesterId: MEMBER_A, requesterRole: 'MEMBER', speakerLabel: 'MEMBER_1',
      text: '周末去运动', timestamp: 1_765_000_102_000, chatTriggered: true,
    })
    await missingHarness.service.flushAll()

    const storedMissing = readStoredRecords(missingHarness.filePath)
    const runRec = storedMissing.find((r) => r.content === '我喜欢跑步')!
    const swimRec = storedMissing.find((r) => r.content === '我也喜欢游泳')!
    assert.equal(runRec.provenance?.status, 'UNKNOWN')
    assert.equal(runRec.provenance?.sourceMessageRefs.length, 0)
    assert.equal(runRec.provenance?.sourceMessageCount, 1)
    assert.equal(swimRec.provenance?.status, 'PARTIAL')
    assert.equal(swimRec.provenance?.sourceMessageRefs.length, 1)
    assert.equal(swimRec.provenance?.sourceMessageRefs[0]?.ref, sourceMessageRef('valid-msg-2', { requireStableKey: true }))
    assert.equal(swimRec.provenance?.sourceMessageCount, 2)
    missingHarness.log.dispose()

    // 3. Deduplication & max ref truncation cap (> 32 distinct sources).
    const baseTs = Date.parse('2026-12-07T03:00:00.000Z')
    const manyEntries = [
      // Duplicate ref with two timestamps -> keeps earliest, counts once
      { ref: sourceMessageRef('dup-msg-0', { requireStableKey: true }), occurredAt: baseTs + 5000 },
      { ref: sourceMessageRef('dup-msg-0', { requireStableKey: true }), occurredAt: baseTs + 1000 },
      ...Array.from({ length: 34 }, (_, idx) => ({
        ref: sourceMessageRef(`cap-msg-${idx + 1}`, { requireStableKey: true }),
        occurredAt: baseTs + (idx + 10) * 1000,
      })),
    ]
    const prov = buildMemoryProvenance(manyEntries)
    assert.equal(prov.status, 'VERIFIED')
    assert.equal(prov.sourceMessageCount, 35) // 1 deduped + 34 distinct
    assert.equal(prov.sourceMessageRefs.length, MEMORY_PROVENANCE_MAX_REFS)
    assert.equal(prov.truncated, true)
    assert.equal(prov.sourceMessageRefs[0]?.occurredAt, new Date(baseTs + 1000).toISOString())
  })

  // =========================================================================
  // B. All Write Outcomes & Store Save PASS / FAIL Distinction
  // =========================================================================
  await runCase('write-outcomes-update-supersede-delete-skipped-policy-evidence', async () => {
    const harness = createMemoryHarness({
      extractorResponses: [
        // Flush 1: ADD residence slot + POLICY_REJECTED + EVIDENCE_REJECTED
        JSON.stringify([
          { scope: 'OWNER', subject: 'CURRENT_REQUESTER', kind: 'SELF_FACT', content: '我现在主要住上海', memorySlot: 'CURRENT_PRIMARY_RESIDENCE', evidenceType: 'EXPLICIT_SELF_STATEMENT', evidence: ['M1'] },
          { scope: 'GROUP', subject: 'GROUP', kind: 'EPHEMERAL_CONVENTION', content: '大家今天九点开会', evidenceType: 'EXPLICIT_SELF_STATEMENT', evidence: ['M2'] },
          { scope: 'OWNER', subject: 'CURRENT_REQUESTER', kind: 'SOFT_STYLE_PREFERENCE', content: '似乎喜欢极简风格', evidenceType: 'INFERRED_PATTERN', evidence: ['M3'] },
        ]),
        // Flush 2: SUPERSEDE residence slot + SKIPPED duplicate
        JSON.stringify([
          { scope: 'OWNER', subject: 'CURRENT_REQUESTER', kind: 'SELF_FACT', content: '我现在主要住深圳', memorySlot: 'CURRENT_PRIMARY_RESIDENCE', evidenceType: 'EXPLICIT_SELF_STATEMENT', evidence: ['M1'] },
          { scope: 'OWNER', subject: 'CURRENT_REQUESTER', kind: 'SELF_FACT', content: '我现在主要住深圳', memorySlot: 'CURRENT_PRIMARY_RESIDENCE', evidenceType: 'EXPLICIT_SELF_STATEMENT', evidence: ['M2'] },
        ]),
      ],
      mutateResponse: JSON.stringify({
        operation: 'UPDATE',
        target: 'M1',
        content: '我的代号是星辰',
        scope: 'OWNER',
        kind: 'SELF_FACT',
        subject: 'CURRENT_REQUESTER',
      }),
    })

    // Flush 1
    for (let i = 1; i <= 3; i += 1) {
      harness.service.observeHumanMessage({
        messageId: `out-f1-${i}`, requestId: `req_f1_${i}`, conversationType: 'GROUP', conversationId: ROOM,
        requesterId: OWNER_ID, requesterRole: 'OWNER', speakerLabel: 'OWNER',
        text: `消息f1-${i}`, timestamp: 1_765_001_000_000 + i * 1000, chatTriggered: i === 3,
      })
    }
    await harness.service.flushAll()

    // Flush 2: SUPERSEDE + SKIPPED
    for (let i = 1; i <= 3; i += 1) {
      harness.service.observeHumanMessage({
        messageId: `out-f2-${i}`, requestId: `req_f2_${i}`, conversationType: 'GROUP', conversationId: ROOM,
        requesterId: OWNER_ID, requesterRole: 'OWNER', speakerLabel: 'OWNER',
        text: `消息f2-${i}`, timestamp: 1_765_002_000_000 + i * 1000, chatTriggered: i === 3,
      })
    }
    await harness.service.flushAll()

    const afterSupersede = readStoredRecords(harness.filePath)
    const oldRes = afterSupersede.find((r) => r.content === '我现在主要住上海')!
    const newRes = afterSupersede.find((r) => r.content === '我现在主要住深圳')!
    assert.equal(oldRes.isDeleted, true)
    assert.equal(newRes.isDeleted, false)
    assert.equal(oldRes.provenance?.sourceMessageRefs[0]?.ref, sourceMessageRef('out-f1-1', { requireStableKey: true }))
    assert.equal(newRes.provenance?.sourceMessageRefs[0]?.ref, sourceMessageRef('out-f2-1', { requireStableKey: true }))

    const durable = harness.durable()
    const cands = durable.filter((l) => l.event === 'MEMORY_CANDIDATE')
    assert.ok(cands.some((c) => c.fields.get('decision') === 'ACCEPTED' && c.fields.get('operation') === 'ADD' && c.fields.get('memoryId') === oldRes.memoryId))
    assert.ok(cands.some((c) => c.fields.get('decision') === 'POLICY_REJECTED'))
    assert.ok(cands.some((c) => c.fields.get('decision') === 'EVIDENCE_REJECTED' && c.fields.get('reason') === 'INFERRED_PATTERN_NOT_DURABLE'))
    assert.ok(cands.some((c) =>
      c.fields.get('decision') === 'ACCEPTED' &&
      c.fields.get('operation') === 'SUPERSEDE' &&
      c.fields.get('memoryId') === newRes.memoryId &&
      c.fields.get('supersededMemoryIds') === oldRes.memoryId,
    ))
    assert.ok(cands.some((c) =>
      c.fields.get('decision') === 'SKIPPED' &&
      c.fields.get('operation') === 'SKIP' &&
      c.fields.get('memoryId') === newRes.memoryId &&
      c.fields.get('saveResult') === 'NOT_ATTEMPTED',
    ))

    // Explicit ADD -> UPDATE (provenance replaced!) -> DELETE (provenance NOT overwritten!)
    const expStoreDir = makeTempDir('exp-store')
    const expLogDir = makeTempDir('exp-log')
    const expLog = new PersistentRuntimeLog({ fileBaseName: 'exp', directory: expLogDir })
    const expSink = new PersistentRuntimeLogSink(expLog, 'agent-memory')
    const expStore = new MemoryStore({ filePath: memoryFileIn(expStoreDir), log: () => {}, sink: expSink, pathSource: 'TEST' })
    let mutStep = 0
    const mutResponses = [
      JSON.stringify({ operation: 'ADD', target: null, content: '我的代号是月光', scope: 'OWNER', kind: 'SELF_FACT', subject: 'CURRENT_REQUESTER' }),
      JSON.stringify({ operation: 'UPDATE', target: 'M1', content: '我的代号是星辰', scope: 'OWNER', kind: 'SELF_FACT', subject: 'CURRENT_REQUESTER' }),
      JSON.stringify({ operation: 'DELETE', target: 'M1', content: null, scope: 'OWNER', kind: 'SELF_FACT', subject: 'CURRENT_REQUESTER' }),
    ]
    const expService = new MemoryService({
      store: expStore,
      extractor: new MemoryExtractor(async () => '[]'),
      mutate: async () => mutResponses[mutStep++] ?? '{"operation":"NONE"}',
      now: () => 1_765_003_000_000 + mutStep * 1000,
      log: () => {},
      sink: expSink,
    })

    const addRes = await expService.tryHandleExplicit({
      conversationType: 'GROUP', conversationId: ROOM, requesterId: OWNER_ID, requesterRole: 'OWNER',
      question: '记住我的代号是月光', requestId: 'req_exp_add', sourceMessageId: 'exp-msg-add',
      sourceOccurredAt: 1_765_003_001_000, ...TRUSTED_FRAMING,
    })
    assert.equal(addRes.reply, '记住了。')
    const afterAdd = readStoredRecords(expStore.filePath)[0]!
    const addRef = sourceMessageRef('exp-msg-add', { requireStableKey: true })!
    assert.equal(afterAdd.provenance?.sourceMessageRefs[0]?.ref, addRef)

    const updRes = await expService.tryHandleExplicit({
      conversationType: 'GROUP', conversationId: ROOM, requesterId: OWNER_ID, requesterRole: 'OWNER',
      question: '把我的代号改成星辰', requestId: 'req_exp_upd', sourceMessageId: 'exp-msg-upd',
      sourceOccurredAt: 1_765_003_002_000, ...TRUSTED_FRAMING,
    })
    assert.equal(updRes.reply, '改好了。')
    const afterUpd = readStoredRecords(expStore.filePath)[0]!
    const updRef = sourceMessageRef('exp-msg-upd', { requireStableKey: true })!
    assert.equal(afterUpd.memoryId, afterAdd.memoryId)
    assert.equal(afterUpd.content, '我的代号是星辰')
    // In-place UPDATE must replace provenance with new source, never retain old ref!
    assert.deepEqual(afterUpd.provenance?.sourceMessageRefs.map((r) => r.ref), [updRef])

    const delRes = await expService.tryHandleExplicit({
      conversationType: 'GROUP', conversationId: ROOM, requesterId: OWNER_ID, requesterRole: 'OWNER',
      question: '删掉我的代号是星辰', requestId: 'req_exp_del', sourceMessageId: 'exp-msg-del',
      sourceOccurredAt: 1_765_003_003_000, ...TRUSTED_FRAMING,
    })
    assert.equal(delRes.reply, '忘掉了。')
    const afterDel = readStoredRecords(expStore.filePath)[0]!
    const delRef = sourceMessageRef('exp-msg-del', { requireStableKey: true })!
    assert.equal(afterDel.isDeleted, true)
    // DELETE must NOT turn delete command into new evidence for the original fact!
    assert.deepEqual(afterDel.provenance?.sourceMessageRefs.map((r) => r.ref), [updRef])
    assert.equal(afterDel.provenance?.sourceMessageRefs.some((r) => r.ref === delRef), false)

    // Delete diagnostic carries the delete command's requestId & sourceMessageRef.
    expLog.flush()
    const expLines = parseDurableLines(expLogDir, 'exp')
    const delWrite = expLines.find((l) => l.event === 'MEMORY_WRITE' && l.fields.get('operation') === 'DELETE')!
    assert.equal(delWrite.fields.get('memoryId'), afterAdd.memoryId)
    assert.equal(delWrite.fields.get('requestId'), 'req_exp_del')
    assert.equal(delWrite.fields.get('sourceMessageRef'), delRef)
    assert.equal(delWrite.fields.get('saveResult'), 'PASS')

    harness.log.dispose()
    expLog.dispose()
  })

  await runCase('distinguish-extractor-failed-parse-failed-empty-and-store-save-failed', async () => {
    // 1. EXTRACTOR_FAILED (provider throws)
    const errHarness = createMemoryHarness({ extractorError: new Error('SYNTHETIC_PROVIDER_DOWN') })
    for (let i = 1; i <= 3; i += 1) {
      errHarness.service.observeHumanMessage({
        messageId: `err-${i}`, requestId: `req_err_${i}`, conversationType: 'GROUP', conversationId: ROOM,
        requesterId: MEMBER_A, requesterRole: 'MEMBER', speakerLabel: 'MEMBER_1',
        text: `测试${i}`, timestamp: 1_765_004_000_000 + i, chatTriggered: i === 3,
      })
    }
    await errHarness.service.flushAll()
    const errDurable = errHarness.durable()
    const errCompleted = errDurable.find((l) => l.event === 'MEMORY_FLUSH' && l.fields.get('stage') === 'FLUSH_COMPLETED')!
    assert.equal(errCompleted.fields.get('extractorResult'), 'PROVIDER_ERROR')
    assert.equal(errCompleted.fields.get('outcome'), 'EXTRACTOR_FAILED')
    assert.equal(errCompleted.fields.get('result'), 'FAIL')
    assert.equal(errDurable.filter((l) => l.event === 'MEMORY_WRITE').length, 0)
    errHarness.log.dispose()

    // 2. PARSE_FAILED (invalid JSON) vs valid empty array [] (NO_CANDIDATES)
    const parseHarness = createMemoryHarness({
      extractorResponses: ['not valid json at all', '[]'],
    })
    for (let i = 1; i <= 3; i += 1) {
      parseHarness.service.observeHumanMessage({
        messageId: `parse-bad-${i}`, requestId: `req_pb_${i}`, conversationType: 'GROUP', conversationId: ROOM,
        requesterId: MEMBER_A, requesterRole: 'MEMBER', speakerLabel: 'MEMBER_1',
        text: `坏返回${i}`, timestamp: 1_765_005_000_000 + i, chatTriggered: i === 3,
      })
    }
    await parseHarness.service.flushAll()
    for (let i = 1; i <= 3; i += 1) {
      parseHarness.service.observeHumanMessage({
        messageId: `parse-empty-${i}`, requestId: `req_pe_${i}`, conversationType: 'GROUP', conversationId: ROOM,
        requesterId: MEMBER_A, requesterRole: 'MEMBER', speakerLabel: 'MEMBER_1',
        text: `空数组${i}`, timestamp: 1_765_005_100_000 + i, chatTriggered: i === 3,
      })
    }
    await parseHarness.service.flushAll()

    const parseCompleted = parseHarness.durable().filter((l) => l.event === 'MEMORY_FLUSH' && l.fields.get('stage') === 'FLUSH_COMPLETED')
    assert.equal(parseCompleted.length, 2)
    assert.equal(parseCompleted[0]!.fields.get('parseOutcome'), 'INVALID_JSON')
    assert.equal(parseCompleted[0]!.fields.get('rawCandidateCount'), 'UNKNOWN')
    assert.equal(parseCompleted[0]!.fields.get('outcome'), 'PARSE_FAILED')
    assert.equal(parseCompleted[0]!.fields.get('result'), 'FAIL')

    assert.equal(parseCompleted[1]!.fields.get('parseOutcome'), 'PARSED')
    assert.equal(parseCompleted[1]!.fields.get('rawCandidateCount'), '0')
    assert.equal(parseCompleted[1]!.fields.get('outcome'), 'NO_CANDIDATES')
    assert.equal(parseCompleted[1]!.fields.get('result'), 'PASS')
    parseHarness.log.dispose()

    // 3. STORE_SAVE_FAILED vs STORE_SAVE_PASS (block sibling temp file with a directory!)
    const saveHarness = createMemoryHarness({
      extractorResponses: [
        JSON.stringify([{ scope: 'MEMBER', subject: 'CURRENT_REQUESTER', kind: 'SELF_FACT', content: '我喜欢徒步', evidenceType: 'EXPLICIT_SELF_STATEMENT', evidence: ['M1'] }]),
        JSON.stringify([{ scope: 'MEMBER', subject: 'CURRENT_REQUESTER', kind: 'SELF_FACT', content: '我喜欢徒步', evidenceType: 'EXPLICIT_SELF_STATEMENT', evidence: ['M1'] }]),
      ],
    })
    const blockingTempPath = `${saveHarness.filePath}.tmp-${process.pid}`
    mkdirSync(blockingTempPath, { recursive: true })
    for (let i = 1; i <= 3; i += 1) {
      saveHarness.service.observeHumanMessage({
        messageId: `save-fail-${i}`, requestId: `req_sf_${i}`, conversationType: 'GROUP', conversationId: ROOM,
        requesterId: MEMBER_A, requesterRole: 'MEMBER', speakerLabel: 'MEMBER_1',
        text: `保存失败${i}`, timestamp: 1_765_006_000_000 + i, chatTriggered: i === 3,
      })
    }
    await saveHarness.service.flushAll()
    assert.equal(saveHarness.store.liveRecordCount, 0, 'failed save must roll back in-memory store')

    // Now unblock and verify STORE_SAVE_PASS
    rmSync(blockingTempPath, { recursive: true, force: true })
    for (let i = 1; i <= 3; i += 1) {
      saveHarness.service.observeHumanMessage({
        messageId: `save-pass-${i}`, requestId: `req_sp_${i}`, conversationType: 'GROUP', conversationId: ROOM,
        requesterId: MEMBER_A, requesterRole: 'MEMBER', speakerLabel: 'MEMBER_1',
        text: `保存成功${i}`, timestamp: 1_765_006_100_000 + i, chatTriggered: i === 3,
      })
    }
    await saveHarness.service.flushAll()
    assert.equal(saveHarness.store.liveRecordCount, 1)

    const saveDurable = saveHarness.durable()
    const storeSaves = saveDurable.filter((l) => l.event === 'MEMORY_STORE' && l.fields.get('operation') === 'SAVE')
    assert.equal(storeSaves.length, 2)
    assert.equal(storeSaves[0]!.fields.get('result'), 'FAIL')
    assert.ok(storeSaves[0]!.fields.get('failureCategory'))
    assert.equal(storeSaves[1]!.fields.get('result'), 'PASS')

    const candSaves = saveDurable.filter((l) => l.event === 'MEMORY_CANDIDATE')
    assert.equal(candSaves[0]!.fields.get('decision'), 'FAILED')
    assert.equal(candSaves[0]!.fields.get('saveResult'), 'FAIL')
    assert.equal(candSaves[1]!.fields.get('decision'), 'ACCEPTED')
    assert.equal(candSaves[1]!.fields.get('saveResult'), 'PASS')

    const flushSaves = saveDurable.filter((l) => l.event === 'MEMORY_FLUSH' && l.fields.get('stage') === 'FLUSH_COMPLETED')
    assert.equal(flushSaves[0]!.fields.get('outcome'), 'WRITE_FAILED')
    assert.equal(flushSaves[0]!.fields.get('failedCount'), '1')
    assert.equal(flushSaves[0]!.fields.get('writtenCount'), '0')
    assert.equal(flushSaves[1]!.fields.get('outcome'), 'WRITTEN')
    assert.equal(flushSaves[1]!.fields.get('writtenCount'), '1')
    saveHarness.log.dispose()
  })

  // =========================================================================
  // C. Legacy MemoryRecord Compatibility
  // =========================================================================
  await runCase('legacy-memory-record-loads-without-migration-or-guessed-provenance', async () => {
    const dir = makeTempDir('legacy')
    const filePath = memoryFileIn(dir)
    const legacyDoc = {
      version: 1,
      records: [
        {
          memoryId: 'legacy-rec-1',
          scopeType: 'MEMBER',
          scopeId: MEMBER_A,
          content: '我以前住在北京',
          contentHash: 'A'.repeat(64),
          visibility: 'SHARED',
          origin: 'AUTOMATIC',
          sourceConversationType: 'GROUP',
          sourceConversationId: ROOM,
          sourceSenderId: MEMBER_A,
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          isDeleted: false,
        },
      ],
    }
    const rawBefore = `${JSON.stringify(legacyDoc, null, 2)}\n`
    writeFileSync(filePath, rawBefore, 'utf8')

    const harness = createMemoryHarness({ storeFilePath: filePath })
    assert.equal(harness.store.isEnabled, true)
    assert.equal(harness.store.liveRecordCount, 1)

    const retrieved = harness.store.retrieve(
      [{ scopeType: 'MEMBER', scopeId: MEMBER_A, visibility: 'SHARED' }],
      10,
    )
    assert.equal(retrieved.length, 1)
    assert.equal(retrieved[0]!.provenance, undefined)
    assert.equal(provenanceStatusOf(retrieved[0]!), 'UNKNOWN')

    // Queryable via MemoryService.retrieveForChat with unchanged behavior.
    const chatItems = await harness.service.retrieveForChat({
      conversationType: 'GROUP',
      conversationId: ROOM,
      requesterId: MEMBER_A,
      requesterRole: 'MEMBER',
      question: '我以前住在哪里',
    })
    assert.equal(chatItems.length, 1)
    assert.equal(chatItems[0]!.content, '我以前住在北京')

    // No implicit disk migration or rewrite happened on load/read!
    assert.equal(readFileSync(filePath, 'utf8'), rawBefore)
    harness.log.dispose()
  })

  // =========================================================================
  // D + F. End-to-End Receiver RequestId + Privacy + Scope Isolation
  // =========================================================================
  await runCase('receiver-requestId-uniqueness-privacy-and-scope-isolation', async () => {
    const logDir = makeTempDir('e2e-log')
    const storeDir = makeTempDir('e2e-store')
    const log = new PersistentRuntimeLog({ fileBaseName: 'e2e', directory: logDir })
    const memSink = new PersistentRuntimeLogSink(log, 'agent-memory')
    const store = new MemoryStore({ filePath: memoryFileIn(storeDir), log: () => {}, sink: memSink, pathSource: 'TEST' })
    const memory = new MemoryService({
      store,
      extractor: new MemoryExtractor(async () => JSON.stringify([
        { scope: 'MEMBER', subject: 'CURRENT_REQUESTER', kind: 'SELF_FACT', content: '我喜欢喝乌龙茶', evidenceType: 'EXPLICIT_SELF_STATEMENT', evidence: ['M1'] },
      ])),
      mutate: async () => '{"operation":"NONE"}',
      log: () => {},
      sink: memSink,
    })

    const chat = new ChatService('https://provider.invalid', 'test-key', 'test-model')
    chat.reply = async () => '好的收到'
    const agent = new ProductionChatAgent(chat, {
      memory,
      persistentLog: log,
      webSearchProvider: null,
      webSearchPlanner: null,
    })

    const makeReq = (msgId: string, requesterId: string, text: string): AgentRequest => ({
      conversationKey: `group:${ROOM}`,
      conversationType: 'GROUP',
      conversationId: ROOM,
      senderId: requesterId,
      requesterId,
      requesterSource: 'Signature',
      requesterRole: 'MEMBER',
      ownerConfigured: false,
      ownerDisplayName: null,
      senderName: 'PRIVATE_NICKNAME_SENTINEL',
      publicDisplayName: 'PRIVATE_PUBLIC_NICKNAME',
      messageId: msgId,
      timestamp: Date.now(),
      text: `@椰椰 ${text}`,
      rawText: `@椰椰 ${text}`,
      mentionState: 'MENTIONED',
      explicitlyAddressed: true,
      activationSource: 'NATIVE_MENTION',
      botMentionSpans: { trust: 'VALID', spans: [{ start: 0, length: 3 }] },
      userContentSpan: { trust: 'VALID', span: { start: 4, length: text.length } },
      metadata: { rawMessageType: 1 },
    })

    await agent.complete(makeReq('raw-e2e-msg-101_LEAK1', MEMBER_A, '我喜欢喝乌龙茶'))
    await agent.complete(makeReq('raw-e2e-msg-102_LEAK2', MEMBER_A, '今天天气真好'))
    await agent.complete(makeReq('raw-e2e-msg-103_LEAK3', MEMBER_A, '周末去爬山'))
    await memory.flushAll()

    // Scope isolation: MEMBER_B cannot see MEMBER_A's personal memory.
    const memberBItems = await memory.retrieveForChat({
      conversationType: 'GROUP', conversationId: ROOM, requesterId: MEMBER_B, requesterRole: 'MEMBER', question: '茶',
    })
    const memberAItems = await memory.retrieveForChat({
      conversationType: 'GROUP', conversationId: ROOM, requesterId: MEMBER_A, requesterRole: 'MEMBER', question: '茶',
    })
    assert.equal(memberBItems.length, 0)
    assert.equal(memberAItems.length, 1)

    log.flush()
    const lines = parseDurableLines(logDir, 'e2e')
    const deadlines = lines.filter((l) => l.event === 'AGENT_REQUEST_DEADLINE')
    assert.equal(deadlines.length, 3)
    const reqIds = deadlines.map((l) => l.fields.get('requestId'))
    assert.equal(new Set(reqIds).size, 3, 'different requests must never share requestId')
    for (const id of reqIds) {
      assert.ok(id && id.startsWith('req_'))
      assert.equal(id.includes('raw-e2e-msg'), false)
    }

    // Privacy check across ALL durable log lines: zero raw IDs, suffixes, nicknames, or content!
    const fullLogText = lines.map((l) => l.raw).join('\n')
    for (const secret of [
      'raw-e2e-msg-101_LEAK1', 'raw-e2e-msg-102_LEAK2', 'raw-e2e-msg-103_LEAK3',
      '_LEAK1', '_LEAK2', '_LEAK3',
      MEMBER_A, MEMBER_B, ROOM,
      'PRIVATE_NICKNAME_SENTINEL', 'PRIVATE_PUBLIC_NICKNAME',
      '我喜欢喝乌龙茶', '今天天气真好', '周末去爬山',
    ]) {
      assert.equal(fullLogText.includes(secret), false, `privacy violation in durable log: ${secret}`)
    }
    log.dispose()
  })
} finally {
  if (savedSaltEnv === undefined) {
    delete process.env[TOKEN_SALT_ENV]
  } else {
    process.env[TOKEN_SALT_ENV] = savedSaltEnv
  }
  setProcessSaltOverride(null)
  cleanup()
}

console.log(`[MEMORY_OBS_V1_SUMMARY] cases=${passed + failed} passed=${passed} failed=${failed}`)
if (failed > 0) {
  console.log('[MEMORY_OBS_V1] result=FAIL')
  process.exitCode = 1
} else {
  console.log('[MEMORY_OBS_V1] result=PASS')
}
