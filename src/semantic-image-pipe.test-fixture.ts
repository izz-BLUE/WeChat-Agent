/** Offline cross-repository fixture. Never connects to WeChat or an actual Provider. */
import assert from 'node:assert/strict'
import { config } from './config.js'
import { ChatService } from './chat.js'
import { ProductionChatAgent } from './production-agent-receiver.js'
import { ProductionAgentTransportServer } from './production-agent-transport.js'
import { IMAGE_INTENT_SYSTEM_PROMPT } from './image-intent-planner.js'

const pipeName = process.argv[2] ?? ''
assert(/^synthetic-semantic-e2e-[a-f0-9]{32}$/u.test(pipeName), 'fixture requires a random synthetic pipe')
config.imageSemanticAdmissionEnabled = true; config.imageAdmissionEnabled = true; config.openAiImageModel = 'synthetic-vision'
const positive = ['这张图片看到不', '你能看懂上面的图吗', '看看刚才发的是什么', '这图什么意思', '你觉得刚才那张怎么样']
const negative = ['你好', '今天天气不错', '图片缓存有效期是多少', '如何配置图片模型', '帮我生成一张图片']
const counts = { preflight: 0, formal: 0, vision: 0, text: 0, sent: 0, current: 0, other: 0 }
globalThis.fetch = (async (url, init) => {
  assert.equal(url, 'https://synthetic.invalid/chat/completions')
  const body = JSON.parse(init?.body as string)
  let content: string
  if (body.messages[0].content === IMAGE_INTENT_SYSTEM_PROMPT) {
    assert.equal(body.model, 'synthetic-text')
    const input = JSON.parse(body.messages[1].content)
    const action = positive.some((s) => input.currentRequest.includes(s)) ? 'REQUEST_IMAGE' : negative.some((s) => input.currentRequest.includes(s)) ? 'NONE' : 'CLARIFY'
    content = JSON.stringify({ action, selector: 'UNSPECIFIED' })
  } else if (body.model === 'synthetic-vision') {
    counts.vision++; assert.equal(body.messages[1].content[1].type, 'image_url')
    if (body.messages[0].content.includes('media.senderRelation=OTHER_MEMBER')) counts.other++
    else { assert(body.messages[0].content.includes('media.senderRelation=CURRENT_REQUESTER')); counts.current++ }
    content = '图片里有一只猫。'
  } else {
    counts.text++; assert.equal(body.model, 'synthetic-text'); assert.equal(typeof body.messages[1].content, 'string')
    content = '你好，我们继续聊。'
  }
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }))
}) as typeof fetch
const agent = new ProductionChatAgent(new ChatService('https://synthetic.invalid', 'synthetic-key', 'synthetic-text'))
const complete = agent.complete.bind(agent); agent.complete = async (r) => { counts.formal++; return complete(r) }
const ack = agent.observeOutboundDelivery.bind(agent); agent.observeOutboundDelivery = (r) => {
  const result = ack(r); if (r.status === 'SENT' && result.accepted) counts.sent++; return result
}
const server = new ProductionAgentTransportServer({ pipeName, agent, imageIntentHandler: (r, signal) => { counts.preflight++; return agent.planImageIntent(r, signal) } })
await server.start()
console.log('SYNTHETIC_SEMANTIC_READY')
await new Promise<void>((resolve) => { process.stdin.once('data', () => resolve()); process.stdin.once('end', resolve) })
process.stdin.destroy()
await server.stop()
console.log(`SYNTHETIC_E2E_SUMMARY=${JSON.stringify(counts)}`)
