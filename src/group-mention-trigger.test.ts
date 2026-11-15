/**
 * GROUP_MENTION_TRIGGER — the production trigger contract for a GROUP message
 * that addresses the bot, and the regression that locks mention POSITION out of
 * the admission decision.
 *
 * Reported field problem:
 *
 *   场景 A  `@椰椰 内推2个给我`      -> replied
 *   场景 B  `那帮我吆喝2声 @椰椰`    -> no reply
 *
 * The suspicion was "a trailing `@`". That suspicion is NOT the contract, and
 * this suite pins the real one:
 *
 *   * The Agent trigger is the runtime's STRUCTURED verdict (`isMentioned` /
 *     `mentionState`). `applyMentionPolicy` never text-parses the body, so the
 *     position of the mention cannot be an input to admission.
 *   * A mention that is present only as text and is NOT marked by the runtime
 *     must stay ignored — otherwise a member quoting the bot's name would wake it.
 *   * A message the runtime marks as a mention must be admitted even when the
 *     body carries no `@` token at all (older/alternate runtime shapes).
 *   * Two consecutive mentions from the same requester must BOTH reply: the
 *     consecutive-message / in-flight / duplicate state can never swallow the
 *     second one.
 *
 * Every case drives the REAL chain, not a regex:
 *
 *   RawHookMessage
 *     -> normalizeRawHookMessage        (inbound contract)
 *     -> applyMentionPolicy             (mention -> trigger)
 *     -> toAgentRequest
 *     -> ProductionChatAgent.complete   (suppression + LLM + staging)
 *     -> toOutboundCommand              (outbound)
 *
 * Synthetic fixtures only. The runtime's own mention scan is covered by the C#
 * suite (`BotMentionSpan`, `MentionEvidence`); here the verdict and the spans are
 * supplied exactly as that scan produces them.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runRawAgentPipeline, type AgentPipelineResult } from './agent-adapter.js'
import { MENTION_SEPARATOR, type BotMentionSpan } from './canonical-user-text.js'
import { ChatService } from './chat.js'
import { GroupAmbientContext } from './group-ambient-context.js'
import { MemoryExtractor } from './memory-extractor.js'
import { MemoryService } from './memory-service.js'
import { MemoryStore, memoryFileIn } from './memory-store.js'
import type { RawHookMessage } from './message-contract.js'
import { ProductionChatAgent } from './production-agent-receiver.js'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message)
  }
}

// --------------------------------------------------------------- fixtures

/** The bot the group actually @s. Matches the production default. */
const BOT_NAME = '椰椰'
const BOT_TOKEN = `@${BOT_NAME}${MENTION_SEPARATOR}`
const ROOM = 'room-mention-trigger@chatroom'
const REQUESTER = 'requester-mention-trigger'
const NOW = 1_757_000_000_000

const temporaryDirectories: string[] = []

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'wechat-agent-mention-trigger-'))
  temporaryDirectories.push(directory)
  return directory
}

function cleanup(): void {
  for (const directory of temporaryDirectories) {
    try {
      rmSync(directory, { recursive: true, force: true })
    } catch {
      // Temp cleanup must never fail the suite.
    }
  }
}

/** Exactly what the runtime publishes: every bot token offset, nothing else. */
function botSpansFor(text: string): BotMentionSpan[] {
  const spans: BotMentionSpan[] = []
  let index = text.indexOf(BOT_TOKEN)
  while (index >= 0) {
    spans.push({ start: index, length: BOT_TOKEN.length })
    index = text.indexOf(BOT_TOKEN, index + BOT_TOKEN.length)
  }
  return spans
}

function completion(content: string): unknown {
  return {
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }),
  }
}

interface Harness {
  agent: ProductionChatAgent
  finalCalls: string[]
  logs: string[]
  restore(): void
}

function createHarness(): Harness {
  const finalCalls: string[] = []
  const logs: string[] = []
  const originalLog = console.log
  console.log = (message?: unknown) => {
    logs.push(typeof message === 'string' ? message : String(message))
  }
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages?: Array<{ role: string; content: string }>
    }
    const messages = body.messages ?? []
    const system = messages[0]?.content ?? ''
    if (system.includes('记忆变更解析器')) {
      return completion('{"operation":"NONE","target":null,"content":null,"scope":null}')
    }
    finalCalls.push(messages[1]?.content ?? '')
    return completion('收到。')
  }) as unknown as typeof fetch

  const store = new MemoryStore({
    filePath: memoryFileIn(tempDir()),
    log: (m) => logs.push(m),
    pathSource: 'TEST',
  })
  const service = new MemoryService({
    store,
    extractor: new MemoryExtractor(async () => '[]'),
    mutate: (system, user) =>
      new ChatService('https://provider.invalid/v1', 'k', 'm').completeStructured(system, user),
    log: (m) => logs.push(m),
  })
  const agent = new ProductionChatAgent(new ChatService('https://provider.invalid/v1', 'k', 'm'), {
    memory: service,
    ambientContext: new GroupAmbientContext({ sink: undefined, now: () => NOW }),
  })
  return {
    agent,
    finalCalls,
    logs,
    restore: () => {
      globalThis.fetch = originalFetch
      console.log = originalLog
    },
  }
}

interface Turn {
  content: string
  msgId: string
  /** The runtime's structured verdict. */
  isMentioned: boolean
  /** The runtime's span claim; `null` = an older runtime that publishes none. */
  spans?: BotMentionSpan[] | null
  /** The runtime's trusted user-content suffix claim; `false` = omit it. */
  userContent?: boolean
}

/** Drives the real pipeline with exactly the wire the runtime publishes. */
async function deliver(harness: Harness, turn: Turn): Promise<AgentPipelineResult> {
  const spans = turn.spans === undefined
    ? botSpansFor(turn.content)
    : turn.spans === null ? undefined : turn.spans
  const raw: RawHookMessage = {
    msgId: turn.msgId,
    type: 1,
    timestamp: NOW,
    from: ROOM,
    wxid: 'shared-account-synthetic',
    content: turn.content,
    signature: REQUESTER,
    senderName: 'Synthetic Sender',
    isMentioned: turn.isMentioned,
    conversationType: 'GROUP',
    conversationId: ROOM,
    senderId: REQUESTER,
    requesterId: REQUESTER,
    requesterSource: 'Signature',
    requesterRole: 'OWNER',
    ownerConfigured: true,
    botMentionSpans: spans,
    userContentSpan: turn.userContent === false
      ? undefined
      : { start: 0, length: turn.content.length },
  }
  return runRawAgentPipeline(raw, harness.agent)
}

const realLog = console.log.bind(console)

function describeOutcome(label: string, result: AgentPipelineResult): string {
  const status = result.status
  const policy = 'policy' in result ? result.policy.status : 'NONE'
  const reason = 'policy' in result && result.policy.status === 'IGNORED' ? result.policy.reason : 'NONE'
  const outbound = 'outboundCommand' in result && result.outboundCommand !== null ? 'YES' : 'NO'
  return `[MENTION_TRIGGER] case=${label} status=${status} policy=${policy} reason=${reason} outbound=${outbound}`
}

type Admitted = Extract<AgentPipelineResult, { status: 'AGENT_RESULT' }>

/** Narrowing helper: admitted AND carrying a real outbound command. */
function admitted(
  result: AgentPipelineResult,
  label: string,
): Admitted & { outboundCommand: NonNullable<Admitted['outboundCommand']> } {
  if (result.status !== 'AGENT_RESULT') {
    throw new Error(`${label}: not admitted (status=${result.status})`)
  }
  if (result.outboundCommand === null) {
    throw new Error(`${label}: admitted but produced no outbound command`)
  }
  return result as Admitted & { outboundCommand: NonNullable<Admitted['outboundCommand']> }
}

function policyOf(result: AgentPipelineResult): string {
  return 'policy' in result ? result.policy.status : 'NONE'
}

// ---------------------------------------------------------------- the cases

/** 场景 A — `@椰椰 内推2个给我`: a leading mention must trigger. */
async function casePrefixMention(): Promise<void> {
  const harness = createHarness()
  try {
    const result = await deliver(harness, { content: `${BOT_TOKEN}内推2个给我`, msgId: 'mt-a', isMentioned: true })
    realLog(describeOutcome('A/prefix', result))

    const ok = admitted(result, 'A')
    assert(policyOf(result) === 'PROCESS', `A policy=${policyOf(result)}`)
    assert(harness.finalCalls.length === 1, `A reached the LLM ${harness.finalCalls.length} times`)
    assert(ok.outboundCommand.text.includes('收到'), `A outbound text=${JSON.stringify(ok.outboundCommand.text)}`)
    // The mention envelope must not survive into the model prompt.
    assert(!harness.finalCalls[0]!.includes(MENTION_SEPARATOR), 'A leaked the mention separator into the prompt')
  } finally {
    harness.restore()
  }
}

/** 场景 B — `那帮我吆喝2声 @椰椰`: a TRAILING mention must trigger identically. */
async function caseSuffixMention(): Promise<void> {
  const harness = createHarness()
  try {
    const content = `那帮我吆喝2声 ${BOT_TOKEN}`
    const result = await deliver(harness, { content, msgId: 'mt-b', isMentioned: true })
    realLog(describeOutcome('B/suffix', result))

    const ok = admitted(result, 'B')
    assert(policyOf(result) === 'PROCESS', `B policy=${policyOf(result)}`)
    assert(harness.finalCalls.length === 1, `B reached the LLM ${harness.finalCalls.length} times`)
    assert(ok.outboundCommand.text.includes('收到'), `B outbound text=${JSON.stringify(ok.outboundCommand.text)}`)
    assert(!harness.finalCalls[0]!.includes(MENTION_SEPARATOR), 'B leaked the mention separator into the prompt')
  } finally {
    harness.restore()
  }
}

/** `那帮 @椰椰 吆喝2声`: an interior mention must trigger. */
async function caseMiddleMention(): Promise<void> {
  const harness = createHarness()
  try {
    const content = `那帮 ${BOT_TOKEN} 吆喝2声`
    const result = await deliver(harness, { content, msgId: 'mt-c', isMentioned: true })
    realLog(describeOutcome('C/middle', result))

    admitted(result, 'C')
    assert(policyOf(result) === 'PROCESS', `C policy=${policyOf(result)}`)
    assert(harness.finalCalls.length === 1, `C reached the LLM ${harness.finalCalls.length} times`)
  } finally {
    harness.restore()
  }
}

/**
 * Control — an ordinary group message with no mention. Existing behaviour must
 * be preserved exactly: ignored, no LLM call, no outbound.
 */
async function caseNoMentionControl(): Promise<void> {
  const harness = createHarness()
  try {
    const result = await deliver(harness, {
      content: '今天菜价怎么样',
      msgId: 'mt-d',
      isMentioned: false,
      userContent: false,
    })
    realLog(describeOutcome('D/no-mention', result))

    assert(result.status === 'IGNORED', `D was not ignored: ${result.status}`)
    if (result.status === 'IGNORED') {
      assert(result.policy.reason === 'GROUP_MENTION_REQUIRED', `D reason=${result.policy.reason}`)
    }
    assert(harness.finalCalls.length === 0, 'D reached the LLM')
    assert(!('outboundCommand' in result) || result.outboundCommand === null, 'D produced an outbound command')
  } finally {
    harness.restore()
  }
}

/**
 * Structured-field case 1 — the body CARRIES a `@椰椰` token but the runtime did
 * not mark it as a mention. The structured verdict must win, or any member
 * quoting the bot's name could wake it.
 */
async function caseTextOnlyIsNotATrigger(): Promise<void> {
  const harness = createHarness()
  try {
    const content = `他刚才说 ${BOT_TOKEN} 那句话`
    const result = await deliver(harness, { content, msgId: 'mt-e', isMentioned: false, userContent: false })
    realLog(describeOutcome('E/text-only', result))

    assert(result.status === 'IGNORED', `E was admitted from text alone: ${result.status}`)
    assert(harness.finalCalls.length === 0, 'E reached the LLM')
  } finally {
    harness.restore()
  }
}

/**
 * Structured-field case 2 — the body carries NO `@` token at all but the runtime
 * marked the message as a mention. The structured verdict must be sufficient;
 * the Agent must never depend on text to see the mention.
 */
async function caseFieldOnlyIsATrigger(): Promise<void> {
  const harness = createHarness()
  try {
    const result = await deliver(harness, {
      content: '帮我看看这个',
      msgId: 'mt-f',
      isMentioned: true,
      spans: [],
    })
    realLog(describeOutcome('F/field-only', result))

    admitted(result, 'F')
    assert(policyOf(result) === 'PROCESS', `F policy=${policyOf(result)}`)
    assert(harness.finalCalls.length === 1, `F reached the LLM ${harness.finalCalls.length} times`)
  } finally {
    harness.restore()
  }
}

/**
 * Consecutive messages — the exact 场景 A -> 场景 B sequence, back to back from the
 * same requester in the same group. Both must reply: no cooldown, in-flight,
 * duplicate or continuation state may swallow the second one.
 */
async function caseConsecutiveMentionsBothReply(): Promise<void> {
  const harness = createHarness()
  try {
    const first = await deliver(harness, { content: `${BOT_TOKEN}内推2个给我`, msgId: 'mt-g1', isMentioned: true })
    realLog(describeOutcome('G/consecutive-1', first))
    const second = await deliver(harness, { content: `那帮我吆喝2声 ${BOT_TOKEN}`, msgId: 'mt-g2', isMentioned: true })
    realLog(describeOutcome('G/consecutive-2', second))

    admitted(first, 'G/first')
    const ok = admitted(second, 'G/second')
    assert(policyOf(second) === 'PROCESS', `the second consecutive turn policy=${policyOf(second)}`)
    assert(harness.finalCalls.length === 2, `consecutive turns reached the LLM ${harness.finalCalls.length} times, expected 2`)
    // A deterministic "still busy" or "hit the limit" reply is not a silent drop,
    // but it is still not an answer to the second question.
    const staged = ok.outboundCommand.text
    assert(!staged.includes('上一段还在处理'), 'the second turn was answered with the continuation BUSY reply')
    assert(!staged.includes('续到上限'), 'the second turn was answered with the continuation MAX_UNIT reply')
  } finally {
    harness.restore()
  }
}

/**
 * Duplicate delivery — the SAME runtime message id delivered twice. The second
 * delivery must not silently swallow a real mention.
 */
async function caseRepeatedMessageId(): Promise<void> {
  const harness = createHarness()
  try {
    const content = `${BOT_TOKEN}内推2个给我`
    const first = await deliver(harness, { content, msgId: 'mt-h', isMentioned: true })
    const second = await deliver(harness, { content, msgId: 'mt-h', isMentioned: true })
    realLog(describeOutcome('H/duplicate-1', first))
    realLog(describeOutcome('H/duplicate-2', second))

    admitted(first, 'H/first')
    // Re-delivery of one runtime message id is a runtime-level de-duplication
    // fact; at this layer it must still resolve deterministically rather than
    // throwing, and it must never silently return "no reply" for a real mention.
    admitted(second, 'H/second')
  } finally {
    harness.restore()
  }
}

// ------------------------------------------------------------------ execution

const CASES: Array<[string, () => Promise<void>]> = [
  ['a-prefix-mention-triggers', casePrefixMention],
  ['b-suffix-mention-triggers', caseSuffixMention],
  ['c-middle-mention-triggers', caseMiddleMention],
  ['d-no-mention-preserved', caseNoMentionControl],
  ['e-text-only-does-not-trigger', caseTextOnlyIsNotATrigger],
  ['f-field-only-triggers', caseFieldOnlyIsATrigger],
  ['g-consecutive-mentions-both-reply', caseConsecutiveMentionsBothReply],
  ['h-repeated-message-id-still-replies', caseRepeatedMessageId],
]

let failures = 0
for (const [name, run] of CASES) {
  try {
    await run()
    console.log(`[MENTION_TRIGGER_CASE] name=${name} result=PASS`)
  } catch (error) {
    failures += 1
    console.log(
      `[MENTION_TRIGGER_CASE] name=${name} result=FAIL message=${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

cleanup()
console.log(`[MENTION_TRIGGER_SUMMARY] cases=${CASES.length} failures=${failures}`)
if (failures > 0) {
  console.log('[GROUP_MENTION_TRIGGER] result=BLOCKED')
  process.exitCode = 1
} else {
  console.log('[GROUP_MENTION_TRIGGER] result=PASS')
}
