/** Offline cross-repository fixture. Never connects to WeChat or an actual Provider. */
import assert from 'node:assert/strict'
import { config } from './config.js'
import { ChatService } from './chat.js'
import { ProductionChatAgent } from './production-agent-receiver.js'
import { ProductionAgentTransportServer } from './production-agent-transport.js'
import { IMAGE_INTENT_SYSTEM_PROMPT, type ImageIntentDecision } from './image-intent-planner.js'

const pipeName = process.argv[2] ?? ''
assert(/^synthetic-semantic-e2e-[a-f0-9]{32}$/u.test(pipeName), 'fixture requires a random synthetic pipe')
config.imageSemanticAdmissionEnabled = true; config.imageAdmissionEnabled = true; config.openAiImageModel = 'synthetic-vision'
const positive = ['这张图片看到不', '你能看懂上面的图吗', '看看刚才发的是什么', '这图什么意思', '你觉得刚才那张怎么样',
  '这是啥', '你看看这个', '刚发的那个怎么样', '这个东西能买吗']
const negative = ['你好', '今天天气怎么样', '图片缓存有效期是多少', '如何配置图片模型', '帮我生成一张图片']
const followups: { text: string, selector: ImageIntentDecision['selector'], clarifyFirst?: boolean, repeatAfterConsumption?: boolean }[] = [
  { text: '这个呢', selector: 'UNSPECIFIED', repeatAfterConsumption: true },
  { text: '那这一幅也帮忙解读一下', selector: 'UNSPECIFIED' },
  { text: '换这幅，接着说说', selector: 'UNSPECIFIED' },
  { text: '我刚发的这张', selector: 'CURRENT_REQUESTER' },
  { text: '我刚发送的这幅图也看看', selector: 'CURRENT_REQUESTER' },
  { text: '我上传的这个也分析一下', selector: 'CURRENT_REQUESTER' },
  { text: '我最新发的图片', selector: 'CURRENT_REQUESTER_LATEST' },
  { text: '我刚发的这张', selector: 'CURRENT_REQUESTER_LATEST', clarifyFirst: true },
  { text: '我刚发送的这幅图也看看', selector: 'CURRENT_REQUESTER_LATEST' },
]
const counts = { preflight: 0, formal: 0, vision: 0, text: 0, sent: 0, current: 0, other: 0 }
let followupRun = 0
globalThis.fetch = (async (url, init) => {
  assert.equal(url, 'https://synthetic.invalid/chat/completions')
  const body = JSON.parse(init?.body as string)
  let content: string
  if (body.messages[0].content === IMAGE_INTENT_SYSTEM_PROMPT) {
    assert.equal(body.model, 'synthetic-text')
    const input = JSON.parse(body.messages[1].content)
    const selfFollowup = input.currentRequest === '我发的这张你看不到吗'
    const selfLatest = input.currentRequest === '请识别我最新发的图片，里面是什么'
    const text = input.currentRequest
    const followupStart = text === '分析下这张图片'
    if (followupStart) followupRun++
    const followup = followups[followupRun - 1]
    const matchingFollowup = followup?.text === text
    const needsClarification = followup?.clarifyFirst && text === '这个呢'
    const repeat = followup?.repeatAfterConsumption && text === '我刚发的这张'
    if (matchingFollowup || repeat) assert.deepEqual(input.summary, {
      observationCount: 2, availableCount: repeat ? 0 : 1, currentRequesterCount: 2, otherMemberCount: 0, uncertain: false,
    })
    const asksForImage = selfFollowup || selfLatest || followupStart || matchingFollowup || repeat || positive.includes(text)
    const noImage = negative.includes(text)
    assert(asksForImage || needsClarification || noImage || text === '辞老师刚发的是什么')
    const action = noImage ? 'NONE' : asksForImage ? 'REQUEST_IMAGE' : 'CLARIFY'
    const selector = matchingFollowup ? followup.selector
      : selfFollowup ? 'CURRENT_REQUESTER' : selfLatest || repeat ? 'CURRENT_REQUESTER_LATEST' : 'UNSPECIFIED'
    content = JSON.stringify({ action, selector })
  } else if (body.model === 'synthetic-vision') {
    counts.vision++; assert.equal(body.messages[1].content[1].type, 'image_url')
    // Check every successive image in the follow-up scenarios.
    const followupIndex = counts.vision - positive.length - negative.length
    if (followupIndex > 0) {
      const bytes = Buffer.from(body.messages[1].content[1].image_url.url.split(',')[1], 'base64')
      assert.deepEqual([...bytes], [255, 216, 255, 7 + followupIndex])
    }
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
assert.equal(followupRun, followups.length)
console.log(`SYNTHETIC_E2E_SUMMARY=${JSON.stringify(counts)}`)
