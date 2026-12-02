import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentExecutor, AgentPassiveContext } from './agent-adapter.js'
import type { RawHookMessage } from './message-contract.js'
import { ProductionAgentTransportServer } from './production-agent-transport.js'

const GROUP = 'summary-room@chatroom'
const SENDER = 'summary-sender'
const ANSWER = '我看是上游超时，先查日志。'

function activeRaw(msgId: string): RawHookMessage {
  const content = '@椰椰 这个报错什么原因'
  return {
    msgId,
    type: 1,
    timestamp: Date.now(),
    from: GROUP,
    wxid: 'summary-account-wxid',
    content,
    signature: SENDER,
    senderName: null,
    isMentioned: true,
    conversationType: 'GROUP',
    conversationId: GROUP,
    senderId: SENDER,
    requesterId: SENDER,
    requesterSource: 'Signature',
    requesterRole: 'MEMBER',
    ownerConfigured: false,
    ownerDisplayName: null,
    userContentSpan: { start: 0, length: content.length },
  }
}

function passiveRaw(msgId: string): RawHookMessage {
  const content = '刚才接口 502 了'
  return {
    msgId,
    type: 1,
    timestamp: Date.now(),
    from: GROUP,
    wxid: 'summary-account-wxid',
    content,
    signature: 'summary-other-sender',
    senderName: null,
    isMentioned: false,
    conversationType: 'GROUP',
    conversationId: GROUP,
    senderId: 'summary-other-sender',
    requesterId: 'summary-other-sender',
    requesterSource: 'Signature',
    userContentSpan: { start: 0, length: content.length },
  }
}

function createAgent(): { agent: AgentExecutor; passiveCount: () => number } {
  let passive = 0
  const agent: AgentExecutor = {
    async complete() {
      return ANSWER
    },
    async observePassiveContext(_context: AgentPassiveContext) {
      passive += 1
    },
  }
  return { agent, passiveCount: () => passive }
}

async function exchange(pipeName: string, envelope: unknown): Promise<Record<string, unknown>> {
  const socket = connect(`\\\\.\\pipe\\${pipeName}`)
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  socket.setEncoding('utf8')
  const line = await new Promise<string>((resolve, reject) => {
    let buffer = ''
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const index = buffer.indexOf('\n')
      if (index >= 0) resolve(buffer.slice(0, index))
    })
    socket.once('error', reject)
    socket.write(`${JSON.stringify(envelope)}\n`, 'utf8')
  })
  socket.end()
  return JSON.parse(line) as Record<string, unknown>
}

const DELIVERY_ACK = {
  kind: 'OUTBOUND_DELIVERY_ACK',
  payload: {
    outboundId: 'outbound-summary-1',
    requestMessageId: 'active-summary-1',
    status: 'SENT',
    contentSha256: 'a'.repeat(64),
    errorCode: '',
  },
}

async function withTransport(
  options: { summaryCollection?: 'FULL' | 'DISABLED'; summaryPath?: string; maxMessages?: number },
  body: (context: {
    pipeName: string
    transport: ProductionAgentTransportServer
    passiveCount: () => number
  }) => Promise<void>,
): Promise<void> {
  const pipeName = `summary-${randomUUID()}`
  const { agent, passiveCount } = createAgent()
  const transport = new ProductionAgentTransportServer({ pipeName, agent, ...options })
  try {
    await transport.start()
    await body({ pipeName, transport, passiveCount })
  } finally {
    await transport.stop()
  }
}

/** No reader exists in a long-lived run, so nothing may be retained. */
async function caseDisabledRetainsNoActiveSummary(): Promise<void> {
  await withTransport({ summaryCollection: 'DISABLED' }, async ({ pipeName, transport, passiveCount }) => {
    for (const msgId of ['active-d-1', 'active-d-2', 'active-d-3']) {
      const response = await exchange(pipeName, { kind: 'INBOUND_MESSAGE', message: activeRaw(msgId) })
      // The wire contract is untouched by the retention mode.
      assert.equal(response.kind, 'OUTBOUND_COMMAND')
      assert.equal(response.requestMessageId, msgId)
      assert.equal(response.conversationType, 'GROUP')
      assert.equal(response.conversationId, GROUP)
      assert.equal(response.text, ANSWER)
      assert.equal(typeof response.outboundId, 'string')
      assert.equal((response.contentSha256 as string).length, 64)
      assert.equal(passiveCount(), 0)
    }
    assert.equal(transport.entries.length, 0, 'a disabled transport retained active summary entries')
  })
}

async function caseDisabledRetainsNoPassiveSummary(): Promise<void> {
  await withTransport({ summaryCollection: 'DISABLED' }, async ({ pipeName, transport, passiveCount }) => {
    for (const msgId of ['passive-d-1', 'passive-d-2', 'passive-d-3']) {
      const response = await exchange(pipeName, { kind: 'PASSIVE_CONTEXT_ONLY', message: passiveRaw(msgId) })
      assert.equal(response.kind, 'CONTEXT_ACCEPTED')
    }
    assert.equal(passiveCount(), 3)
    assert.equal(transport.entries.length, 0, 'a disabled transport retained passive summary entries')
  })
}

async function caseExplicitCollectionStillComplete(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'transport-summary-'))
  const summaryPath = join(dir, 'nested', 'summary.json')
  try {
    await withTransport({ summaryCollection: 'FULL', summaryPath }, async ({ pipeName, transport }) => {
      await exchange(pipeName, { kind: 'INBOUND_MESSAGE', message: activeRaw('active-f-1') })
      await exchange(pipeName, { kind: 'PASSIVE_CONTEXT_ONLY', message: passiveRaw('passive-f-1') })
      await exchange(pipeName, { kind: 'INBOUND_MESSAGE', message: activeRaw('active-f-2') })

      assert.equal(transport.entries.length, 3, 'explicit collection lost entries')
      const [first, second, third] = transport.entries
      assert.equal(first.messageId, 'active-f-1')
      assert.equal(first.status, 'AGENT_RESULT')
      assert.equal(first.agentCalled, true)
      assert.equal(first.outboundGenerated, true)
      assert.equal(first.conversationType, 'GROUP')
      assert.equal(first.conversationId, GROUP)
      assert.equal(first.text, ANSWER)
      assert.equal(second.messageId, 'passive-f-1')
      assert.equal(second.passiveContext, true)
      assert.equal(second.agentCalled, false)
      assert.equal(second.outboundGenerated, false)
      assert.equal(third.messageId, 'active-f-2')
    })

    const written = JSON.parse(await readFile(summaryPath, 'utf8')) as {
      entries: { messageId: string; passiveContext?: boolean }[]
    }
    assert.equal(written.entries.length, 3, 'the explicit summary export lost entries')
    assert.equal(written.entries[1]?.messageId, 'passive-f-1')
    assert.equal(written.entries[1]?.passiveContext, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Direct construction without the option keeps the historical behaviour. */
async function caseDefaultConstructionStaysFull(): Promise<void> {
  await withTransport({}, async ({ pipeName, transport }) => {
    await exchange(pipeName, { kind: 'INBOUND_MESSAGE', message: activeRaw('active-default-1') })
    await exchange(pipeName, { kind: 'PASSIVE_CONTEXT_ONLY', message: passiveRaw('passive-default-1') })
    assert.equal(transport.entries.length, 2, 'direct construction stopped collecting the summary')
  })
}

/** Delivery ACK settlement is unaffected and never enters the summary. */
async function caseAckPathUnchanged(): Promise<void> {
  await withTransport({ summaryCollection: 'DISABLED' }, async ({ pipeName, transport }) => {
    const response = await exchange(pipeName, DELIVERY_ACK)
    assert.equal(response.kind, 'DELIVERY_ACK_REJECTED')
    assert.equal(response.reason, 'UNKNOWN_OUTBOUND')
    assert.equal(transport.entries.length, 0)
  })
}

/** A contradictory pair is refused instead of writing an empty export. */
async function caseContradictoryOptionsRejected(): Promise<void> {
  assert.throws(
    () => new ProductionAgentTransportServer({
      pipeName: `summary-invalid-${randomUUID()}`,
      agent: createAgent().agent,
      summaryCollection: 'DISABLED',
      summaryPath: join(tmpdir(), 'unused-summary.json'),
    }),
    /summaryPath requires summaryCollection FULL/,
  )
}

async function main(): Promise<void> {
  await caseDisabledRetainsNoActiveSummary()
  console.log('[TRANSPORT_SUMMARY_COLLECTION_CASE] disabled active path retains nothing result=PASS')
  await caseDisabledRetainsNoPassiveSummary()
  console.log('[TRANSPORT_SUMMARY_COLLECTION_CASE] disabled passive path retains nothing result=PASS')
  await caseExplicitCollectionStillComplete()
  console.log('[TRANSPORT_SUMMARY_COLLECTION_CASE] explicit collection and export stay complete result=PASS')
  await caseDefaultConstructionStaysFull()
  console.log('[TRANSPORT_SUMMARY_COLLECTION_CASE] default construction keeps FULL result=PASS')
  await caseAckPathUnchanged()
  console.log('[TRANSPORT_SUMMARY_COLLECTION_CASE] delivery ACK wire unchanged result=PASS')
  await caseContradictoryOptionsRejected()
  console.log('[TRANSPORT_SUMMARY_COLLECTION_CASE] contradictory options are rejected result=PASS')
}

await main()
