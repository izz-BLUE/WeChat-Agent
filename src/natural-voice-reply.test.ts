import assert from 'node:assert/strict'
import { runRawAgentPipeline, type OutboundCommand } from './agent-adapter.js'
import { ChatService } from './chat.js'
import type { RawHookMessage } from './message-contract.js'
import { sha256Utf8 } from './outbound-delivery.js'
import { ProductionChatAgent } from './production-agent-receiver.js'
import { WebSearchPlanner } from './web-search-planner.js'
import { VOICE_REPLY_INTENT_PROMPT, VOICE_SHORTEN_PROMPT, isSpeakableReply } from './voice-reply.js'
import { validateVoiceSilk } from './voice-silk.js'

const pcm = Buffer.alloc(32002)
for (let index = 0; index < pcm.length / 2; index++) {
  pcm.writeInt16LE(Math.round(16000 * Math.sin(index * Math.PI / 20)), index * 2)
}
const intro = '你好，我是椰椰，平时在群里陪大家聊天，也能帮忙查资料。'
const news = '云帆实验室今天公开了潮汐模型的评测报告。'
const oldVoiceClaim = '我不会发语音，只能用文字回答。'
const voiceCapabilityQuestion = '你现在会发语音了吗？'
const voiceHistoryQuestion = '你以前不是说不会吗？'
const voiceInputQuestion = '你能听懂我发的语音吗？'
const noRecentNews = '当前没有查到足够近期信息，无法可靠确认最新情况。'
const explicit = new Set([
  '用语音回答我。', '用语音介绍一下你自己', '语音告诉我今天有什么新闻。',
  '能不能用语音说说这件事。', '这次用语音回复。',
  '帮我查一下今天的天气，然后用语音告诉我。', '用语音告诉我今天有什么 AI 新闻',
  '用语音回答边界测试', '用语音回答压缩测试', '用语音回答失败测试',
])
let messageId = 1000
const events: string[] = []
const spoken: string[] = []
let draft: string | undefined
let finalPrompt: { system: string; user: string } | undefined
let shortening: 'SELECT' | 'INVALID' = 'SELECT'
let ttsError = false
let newsFixture: 'TODAY' | 'NO_DATES_AFTER_RETRY' | 'TODAY_AFTER_RETRY' | 'TODAY_ARTICLE_OLD_EVENT' = 'TODAY'
const realFetch = globalThis.fetch
const chat = new ChatService('https://chat-fixture.invalid', 'fixture', 'mock-model')
globalThis.fetch = async (url, init) => {
  assert.equal(url, 'https://chat-fixture.invalid/chat/completions')
  const { messages: [{ content: system }, { content: user }] } =
    JSON.parse(String(init?.body)) as { messages: { content: string }[] }
  let answer: string
  if (system === VOICE_REPLY_INTENT_PROMPT) {
    events.push('INTENT')
    answer = explicit.has(JSON.parse(user) as string) ? 'VOICE' : 'TEXT'
  } else if (system === VOICE_SHORTEN_PROMPT) {
    events.push('SHORTEN')
    const { sentences } = JSON.parse(user) as { sentences: string[] }
    answer = JSON.stringify([shortening === 'SELECT' ? sentences[0] : '资料没有提供的结论。'])
  } else if (system.startsWith('你是 Web Search Planner')) {
    events.push('PLANNER')
    const currentQuestion = user.split('[Canonical Current Question]').at(-1) ?? ''
    const isNews = /新闻|天气/u.test(currentQuestion)
    const window = /最近/u.test(currentQuestion) ? 'DAY_3' : 'DAY_1'
    answer = isNews
      ? `ACTION=SEARCH\nREASON=FRESH_INFORMATION\nQUERY=今日公开资讯\nALT_QUERY=\nSEARCH_MODE=NEWS_RECENT\nRECENCY_WINDOW=${window}`
      : 'ACTION=DIRECT\nREASON=DIRECT_SUFFICIENT\nQUERY=\nALT_QUERY=\nSEARCH_MODE=GENERAL\nRECENCY_WINDOW=NONE'
  } else if (system.startsWith('你是 Retrieval Quality Gate')) {
    assert.match(user, /潮汐模型的评测报告/u)
    if (user.includes('[Same-day News Review]')) {
      events.push('SAME_DAY_REVIEW')
      assert.match(system, /PublishedAt 是文章发布时间/u)
      assert.match(user, /\[S1\] hostname=example\.com/u)
      const eventIsOld = newsFixture === 'TODAY_ARTICLE_OLD_EVENT'
      if (eventIsOld) assert.match(user, /上月公开/u)
      answer = `DECISION=${eventIsOld ? 'STOP' : 'ANSWERABLE'}\nREASON=${eventIsOld ? 'EVENT_DATE_UNCONFIRMED' : 'EVENT_DATE_CONFIRMED'}\nMISSING_EVIDENCE=\nRETRY_QUERY=\nRETRY_ALT_QUERY=\nSEARCH_MODE=GENERAL\nRECENCY_WINDOW=NONE`
    } else {
      events.push('SEARCH_QUALITY')
      answer = newsFixture.endsWith('AFTER_RETRY')
        ? 'DECISION=RETRY\nREASON=NO_CONFIRMED_TODAY_NEWS\nMISSING_EVIDENCE=当天事件日期\nRETRY_QUERY=潮汐评测原始公告日期\nRETRY_ALT_QUERY=\nSEARCH_MODE=NEWS_RECENT\nRECENCY_WINDOW=DAY_1'
        : 'DECISION=ANSWERABLE\nREASON=EVIDENCE_SUFFICIENT\nMISSING_EVIDENCE=\nRETRY_QUERY=\nRETRY_ALT_QUERY=\nSEARCH_MODE=GENERAL\nRECENCY_WINDOW=NONE'
    }
  } else {
    const currentTurn = user.split('[CURRENT_REQUEST]\n').at(-1)?.split('\n')[0] ?? ''
    finalPrompt = { system, user }
    events.push(user.includes('[本轮输出方式]') ? 'FINAL_VOICE' : 'FINAL_TEXT')
    assert.match(system, /椰椰/u)
    if (user.includes('潮汐模型的评测报告')) {
      assert.match(user, /\[S1\]/u)
      answer = `**${news}** [S1] https://example.com/news`
    } else if (currentTurn.includes(voiceInputQuestion)) {
      answer = system.includes('VOICE_INPUT_ASR=UNSUPPORTED') ? '我还不能听懂收到的语音消息。' : intro
    } else if (currentTurn.includes(voiceHistoryQuestion)) {
      answer = system.includes('GROUP_VOICE_OUTPUT=AUTHORIZED_THIS_TURN') && user.includes(oldVoiceClaim)
        ? '之前我是这么说过，现在可以用微信语音回复啦。' : intro
    } else if (currentTurn.includes(voiceCapabilityQuestion)) {
      answer = system.includes('GROUP_VOICE_OUTPUT=AUTHORIZED_THIS_TURN') ? '现在可以用微信语音回复啦。'
        : system.includes('GROUP_VOICE_OUTPUT=CONFIGURED') ? '支持微信群语音回复，这一轮可以用文字回答。'
          : '现在暂时不能发语音。'
    } else {
      answer = draft ?? intro
    }
  }
  return Response.json({ choices: [{ message: { content: answer } }] })
}
const agent = new ProductionChatAgent(chat, {
  webSearchPlanner: new WebSearchPlanner(chat.completeStructured.bind(chat)),
  webSearchProvider: {
    search: async (request) => {
      assert(['今日公开资讯', '潮汐评测原始公告日期'].includes(request.query))
      assert.equal(request.mode, 'NEWS_RECENT')
      const retry = request.query === '潮汐评测原始公告日期'
      events.push(retry ? 'RETRY_SEARCH' : 'SEARCH')
      const snippet = newsFixture === 'TODAY_ARTICLE_OLD_EVENT' ? news.replace('今天公开', '上月公开')
        : retry && newsFixture === 'TODAY_AFTER_RETRY' ? news.replace('今天', '于2026年12月4日')
        : newsFixture === 'TODAY' ? news : news.replace('今天', '')
      return { results: [{
        sourceId: 'S1', title: '云帆实验室评测报告', url: retry ? 'https://example.com/retry' : 'https://example.com/news',
        snippet, publishedAt: newsFixture.endsWith('AFTER_RETRY') ? undefined : '2026-12-04T04:00:00Z',
      }] }
    },
  },
  runtimeClock: { now: () => new Date('2026-12-04T06:00:00Z') },
  runtimeTimeZone: 'Asia/Shanghai',
  voiceTts: {
    synthesize: async (text) => {
      events.push('TTS')
      spoken.push(text)
      if (ttsError) throw new Error('offline audio unavailable')
      return pcm
    },
  },
})

async function turn(
  question: string, options: Partial<RawHookMessage> = {}, receiver = agent,
): Promise<OutboundCommand | null> {
  const group = '123456@chatroom'
  const content = `@椰椰 ${question}`
  const inbound: RawHookMessage = {
    msgId: String(++messageId), type: 1, timestamp: Date.now(), from: group, wxid: 'mock-member',
    content, conversationType: 'GROUP', conversationId: group, senderId: 'mock-member',
    signature: 'mock-member', requesterId: 'mock-member', requesterSource: 'Signature',
    requesterRole: 'MEMBER', ownerConfigured: false, isMentioned: false, explicitlyAddressed: true,
    activationSource: 'TEXT_MENTION', userContentSpan: { start: 0, length: content.length },
    groupVoiceAuthorized: true, ...options,
  }
  events.length = 0
  finalPrompt = undefined
  const result = await runRawAgentPipeline(inbound, receiver)
  return result.status === 'AGENT_RESULT' ? result.outboundCommand : null
}

function expectVoice(command: OutboundCommand | null, expectedText: string): OutboundCommand {
  assert(command?.voiceSilk)
  assert.equal(command.text, '')
  assert.equal(command.contentSha256, sha256Utf8(command.voiceSilk))
  assert.equal(validateVoiceSilk(Buffer.from(command.voiceSilk, 'base64')), 1020)
  assert.equal(spoken.at(-1), expectedText)
  return command
}

try {
  expectVoice(await turn('/语音，我是椰椰。'), '我是椰椰。')
  assert.deepEqual(events, ['TTS'])
  const generated = expectVoice(await turn('用语音介绍一下你自己'), intro)
  assert.deepEqual(events, ['INTENT', 'PLANNER', 'FINAL_VOICE', 'TTS'])
  const { outboundId, requestMessageId, contentSha256 } = generated
  // A missing or mismatched ACK leaves the outbound pending without a resend.
  const ack = { outboundId, requestMessageId, contentSha256, errorCode: '' }
  assert.equal(agent.observeOutboundDelivery({ ...ack, status: 'SENT' }).accepted, false)
  assert.equal(agent.observeOutboundDelivery({ ...ack, status: 'DISPATCHED', contentSha256: '0'.repeat(64) }).accepted, false)
  assert.deepEqual(events, ['INTENT', 'PLANNER', 'FINAL_VOICE', 'TTS'])
  assert.equal(agent.observeOutboundDelivery({ ...ack, status: 'DISPATCHED' }).accepted, true)
  assert.equal(agent.observeOutboundDelivery({ ...ack, status: 'DISPATCHED' }).accepted, false)

  expectVoice(await turn('用语音告诉我今天有什么 AI 新闻'), news)
  assert.deepEqual(events, ['INTENT', 'PLANNER', 'SEARCH', 'SEARCH_QUALITY', 'FINAL_VOICE', 'SAME_DAY_REVIEW', 'TTS'])
  const textNews = await turn('今天有什么 AI 新闻')
  assert(textNews?.text.includes(news) && !textNews.voiceSilk)
  assert.deepEqual(events, ['PLANNER', 'SEARCH', 'SEARCH_QUALITY', 'FINAL_TEXT', 'SAME_DAY_REVIEW'])
  for (const question of explicit) {
    if (/测试|自我|你自己|AI 新闻/u.test(question)) continue
    const expected = /新闻|天气/u.test(question) ? news : intro
    expectVoice(await turn(question), expected)
  }

  newsFixture = 'NO_DATES_AFTER_RETRY'
  expectVoice(await turn('用语音告诉我今天有什么 AI 新闻'), noRecentNews)
  assert.deepEqual(events, ['INTENT', 'PLANNER', 'SEARCH', 'SEARCH_QUALITY', 'RETRY_SEARCH', 'FINAL_VOICE', 'TTS'])
  const stale = await turn('今天有什么 AI 新闻')
  assert(stale?.text.startsWith(noRecentNews) && !stale.voiceSilk)
  assert.deepEqual(events, ['PLANNER', 'SEARCH', 'SEARCH_QUALITY', 'RETRY_SEARCH', 'FINAL_TEXT'])
  const ordinaryNews = await turn('最近有什么 AI 新闻')
  assert(ordinaryNews?.text.includes('潮汐模型') && !ordinaryNews.voiceSilk)
  assert(events.includes('FINAL_TEXT') && !events.includes('SAME_DAY_REVIEW'))

  newsFixture = 'TODAY_AFTER_RETRY'
  expectVoice(await turn('用语音告诉我今天有什么 AI 新闻'), news)
  assert.deepEqual(events, ['INTENT', 'PLANNER', 'SEARCH', 'SEARCH_QUALITY', 'RETRY_SEARCH', 'FINAL_VOICE', 'SAME_DAY_REVIEW', 'TTS'])

  newsFixture = 'TODAY_ARTICLE_OLD_EVENT'
  const oldEvent = await turn('今天有什么 AI 新闻')
  assert(oldEvent?.text.startsWith(noRecentNews) && !oldEvent.text.includes('今天公开'))
  assert.deepEqual(events, ['PLANNER', 'SEARCH', 'SEARCH_QUALITY', 'FINAL_TEXT', 'SAME_DAY_REVIEW'])
  newsFixture = 'TODAY'

  for (const question of ['你会发语音吗？', '微信语音有什么功能？', '为什么刚才没有收到语音？',
    '帮我解释一下语音识别技术。', '椰椰今天怎么样？']) {
    const answer = await turn(question)
    assert(answer?.text && !answer.voiceSilk)
    assert(events.includes('FINAL_TEXT') && !events.includes('TTS'))
  }
  const enabled = await turn(voiceCapabilityQuestion)
  assert(enabled?.text.includes('现在可以用微信语音回复') && !enabled.voiceSilk)
  assert.deepEqual(events, ['INTENT', 'PLANNER', 'FINAL_TEXT'])
  assert.match(finalPrompt?.system ?? '', /\[Trusted Assistant Runtime Facts\][\s\S]*GROUP_VOICE_OUTPUT=AUTHORIZED_THIS_TURN/u)
  assert.match(finalPrompt?.system ?? '', /\/语音 朗读指定文字.*本轮用语音回答.*先搜索和整理答案再朗读/u)
  assert.match(finalPrompt?.system ?? '', /默认用文字.*只对当前请求有效/u)
  assert.match(finalPrompt?.system ?? '', /不能据此声称微信原生发送实时就绪、已发送或对方已收到/u)
  assert.doesNotMatch(finalPrompt?.user ?? '', /\[本轮输出方式\]/u)

  const input = await turn(voiceInputQuestion)
  assert(input?.text.includes('不能听懂收到的语音消息') && !input.voiceSilk)
  assert.match(finalPrompt?.system ?? '', /VOICE_INPUT_ASR=UNSUPPORTED/u)
  assert(!events.includes('TTS'))

  draft = oldVoiceClaim
  const historical = await turn('说说你以前的回复方式。')
  assert(historical && historical.text.includes(oldVoiceClaim))
  assert.equal(agent.observeOutboundDelivery({ ...historical, status: 'SENT', errorCode: '' }).accepted, true)
  draft = undefined
  const followup = await turn(voiceHistoryQuestion)
  assert(followup?.text.includes('之前我是这么说过，现在可以用微信语音回复') && !followup.voiceSilk)
  assert.match(finalPrompt?.user ?? '', /我不会发语音，只能用文字回答。/u)
  assert.match(finalPrompt?.system ?? '', /旧自述可以用于续聊，但不能覆盖当前能力事实/u)
  assert(!events.includes('TTS'))

  const otherMember = await turn(voiceCapabilityQuestion, {
    wxid: 'other-member', senderId: 'other-member', signature: 'other-member', requesterId: 'other-member',
    groupVoiceAuthorized: false,
  })
  assert(otherMember?.text.includes('这一轮可以用文字回答') && !otherMember.voiceSilk)
  assert.match(finalPrompt?.system ?? '', /GROUP_VOICE_OUTPUT=CONFIGURED/u)
  assert.deepEqual(events, ['PLANNER', 'FINAL_TEXT'])
  const otherGroup = await turn(voiceCapabilityQuestion, { from: '654321@chatroom', conversationId: '654321@chatroom' })
  assert(otherGroup?.text.includes('现在可以用微信语音回复') && !otherGroup.voiceSilk)
  assert.doesNotMatch(finalPrompt?.user ?? '', /我不会发语音，只能用文字回答。/u)
  assert(!events.includes('TTS'))

  const disabled = await turn(voiceCapabilityQuestion, {}, new ProductionChatAgent(chat))
  assert(disabled?.text.includes('现在暂时不能发语音') && !disabled.voiceSilk)
  assert.match(finalPrompt?.system ?? '', /GROUP_VOICE_OUTPUT=UNAVAILABLE/u)
  assert(!events.includes('INTENT') && !events.includes('TTS'))

  const anotherGroup = await turn('你好', { from: '654321@chatroom', conversationId: '654321@chatroom' })
  assert.equal(anotherGroup?.conversationId, '654321@chatroom')
  assert(anotherGroup?.text && !anotherGroup.voiceSilk)
  assert.deepEqual(events, ['PLANNER', 'FINAL_TEXT'])
  assert.equal(await turn('用语音回答我。', { content: '用语音回答我。', explicitlyAddressed: false,
    activationSource: 'NONE', userContentSpan: { start: 0, length: '用语音回答我。'.length } }), null)
  assert.deepEqual([...events], [])
  assert.equal(await turn('用语音回答我。', { conversationType: 'DIRECT', conversationId: 'mock-peer', from: 'mock-peer' }), null)
  assert.deepEqual([...events], [])
  const unauthorized = await turn('用语音回答我。', { groupVoiceAuthorized: false })
  assert(unauthorized?.text && !unauthorized.voiceSilk)
  assert.deepEqual(events, ['PLANNER', 'FINAL_TEXT'])

  assert.equal(isSpeakableReply('𠮷'.repeat(100)), true)
  assert.equal(isSpeakableReply('𠮷'.repeat(101)), false)
  draft = '𠮷'.repeat(100)
  expectVoice(await turn('用语音回答边界测试'), draft)
  draft = '𠮷'.repeat(101)
  const longSingleSentence = await turn('用语音回答边界测试')
  assert(longSingleSentence?.text.includes(draft) && !longSingleSentence.voiceSilk)
  assert(!events.includes('TTS'))

  draft = intro + '补充说明。'.repeat(22)
  expectVoice(await turn('用语音回答压缩测试'), intro)
  assert.deepEqual(events, ['INTENT', 'PLANNER', 'FINAL_VOICE', 'SHORTEN', 'TTS'])
  shortening = 'INVALID'
  const unfaithful = await turn('用语音回答压缩测试')
  assert(unfaithful?.text.includes(intro) && !unfaithful.voiceSilk)
  assert.deepEqual(events, ['INTENT', 'PLANNER', 'FINAL_VOICE', 'SHORTEN'])

  draft = undefined
  ttsError = true
  const fallback = await turn('用语音回答失败测试')
  assert(fallback && fallback.text.includes(intro) && !fallback.voiceSilk)
  assert.deepEqual(events, ['INTENT', 'PLANNER', 'FINAL_VOICE', 'TTS'])
  assert.equal(agent.observeOutboundDelivery({ ...fallback, status: 'SENT', errorCode: '' }).accepted, true)
  console.log('NATURAL_VOICE_REPLY_OFFLINE=PASS')
} finally {
  globalThis.fetch = realFetch
}
