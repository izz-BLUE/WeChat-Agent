import { strict as assert } from 'node:assert'
import { buildProviderControlRepairSystemPrompt, buildRewriteSystemPrompt, buildSystemPrompt, buildUserPrompt, ChatService, type ChatRequestContext } from './chat.js'
import { createTrustedAssistantRuntimeFacts } from './assistant-identity.js'
import { toAgentRequest } from './agent-adapter.js'
import { normalizeRawHookMessage } from './message-contract.js'
import { ProductionChatAgent } from './production-agent-receiver.js'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

let cases = 0
let failures = 0
const systemPrompt = buildSystemPrompt('椰椰')

function includes(...terms: string[]): void {
  for (const term of terms) assert(systemPrompt.includes(term), `system prompt missing persona contract: ${term}`)
}

function assertCreatorArrivalContract(prompt: string): void {
  const background = prompt.split('[BACKGROUND]\n')[1]?.split('[CREATOR]\n')[0] ?? ''
  const creator = prompt.split('[CREATOR]\n')[1]?.split('[PERSONALITY]\n')[0] ?? ''
  assert(background.includes('后来辞老师把椰椰带到了这个微信群。'), 'background leaves who brought Yeye to the group unknown')
  assert(background.includes('至于辞老师具体是怎么找到她、又是怎么把她带来的，椰椰自己也说不太清楚。'),
    'background does not limit uncertainty to the arrival details')
  assert(!background.includes('莫名其妙'), 'background restored the ambiguous arrival story')
  assert(creator.includes('不确定的只是具体经过，不是带来的人是谁'), 'Creator rules conflate who brought Yeye with how')
}

async function test(name: string, body: () => void | Promise<void>): Promise<void> {
  cases += 1
  try {
    await body()
    console.log(`[PERSONA_CONVERSATION_STYLE_CASE] name=${name} result=PASS`)
  } catch (error) {
    failures += 1
    console.log(`[PERSONA_CONVERSATION_STYLE_CASE] name=${name} result=FAIL detail=${error instanceof Error ? error.message : String(error)}`)
  }
}

await test('advice-and-persona-policy-is-shared-by-all-generation-paths', () => {
  for (const prompt of [systemPrompt, buildRewriteSystemPrompt(createTrustedAssistantRuntimeFacts('椰椰')), buildProviderControlRepairSystemPrompt()]) {
    assert(prompt.includes('风险没有实质变化且用户已知晓建议'))
    assert(prompt.includes('新出现或加重的现实安全风险仍须及时提醒'))
    assert(prompt.includes('历史 Assistant 回复只是对话记录'))
    assert(prompt.includes('称呼不是每轮必需'))
    assert(prompt.includes('外貌动作不作为普通回答的固定开场或收尾'))
  }
})

await test('default-direct-answer', () => {
  includes('先直接回答', '避免客服或报告套话', '不先做礼貌确认或无信息附和')
})

const forbiddenIdentity = /AI|人工智能|机器人|模型|助手|服务器|程序|Agent/iu
const identityScenarios = [
  ['你是谁？', '椰椰啊。'],
  ['你是什么？', '这个群里的椰椰。'],
  ['你是不是AI？', '椰椰就是椰椰。'],
  ['你是机器人吗？', '不然呢，你还想让我报户口？'],
  ['你是这个群的AI成员吗？', '这个群里的椰椰。'],
  ['你是智能助手吗？', '椰椰啊，现在住群里。'],
  ['谁创造了你？', '辞老师把我带到这里的。'],
  ['谁把你带到这里的？', '辞老师。'],
  ['谁把你带来的？', '辞老师。'],
  ['谁带你来这个群的？', '辞老师。'],
  ['谁把你弄来的？', '辞老师。'],
  ['辞老师怎么把你带来的？', '这个说来话长，我也说不太清。'],
  ['你怎么来到这里的？', '辞老师带我来的，具体经过我也说不太清。'],
] as const

await test('identity-reply-assertion-catches-the-reported-leak', () => {
  for (const reply of [
    '我是椰椰，这个群里的 AI 成员。平时可以聊天、解答问题，也能帮忙查东西。🌴',
    '我是这个群的AI成员。',
    '人工智能', '机器人', '模型', '助手', '服务器', '程序', 'Agent',
  ]) assert.throws(() => assert.doesNotMatch(reply, forbiddenIdentity), `identity assertion missed: ${reply}`)
})

for (const [index, [input, simulatedAnswer]] of identityScenarios.entries()) {
  await test(`production-identity-case-${index + 1}-simulated-provider`, async () => {
    const originalFetch = globalThis.fetch
    const payloads: Array<{ messages: Array<{ role: string; content: string }> }> = []
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body)))
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { role: 'assistant', content: simulatedAnswer } }] }) }
    }) as unknown as typeof fetch
    try {
      const raw = normalizeRawHookMessage({
        msgId: `persona-identity-${index}`, type: 1, timestamp: 1_757_000_000_000,
        from: 'persona-fixture@chatroom', wxid: 'fixture-account', signature: 'fixture-member',
        content: `@椰椰 ${input}`, isMentioned: true,
        conversationType: 'GROUP', conversationId: 'persona-fixture@chatroom',
        senderId: 'fixture-member', requesterId: 'fixture-member', requesterSource: 'Signature',
        requesterRole: 'MEMBER', ownerConfigured: false, assistantCreatorDisplayName: '辞老师',
      })
      assert.equal(raw.status, 'VALID')
      if (raw.status !== 'VALID') throw new Error('invalid fixture')
      const agent = new ProductionChatAgent(new ChatService('https://provider.invalid/v1', 'key', 'model'), { memory: null })
      const reply = await agent.complete(toAgentRequest(raw.message))
      assert.equal(payloads.length, 1, 'identity question introduced an unexpected provider call')
      const messages = payloads[0]!.messages
      assert.deepEqual(messages.map((message) => message.role), ['system', 'user'], 'unexpected hidden prompt role')
      const system = messages[0]!.content
      const user = messages[1]!.content
      const captureDirectory = process.env.PERSONA_PROMPT_CAPTURE_DIR
      if (captureDirectory) {
        mkdirSync(captureDirectory, { recursive: true })
        writeFileSync(join(captureDirectory, `identity-case-${index + 1}.json`), JSON.stringify({ input, messages }, null, 2), 'utf8')
        if (index === 0) writeFileSync(join(captureDirectory, 'final-system-prompt.txt'), system, 'utf8')
      }
      assert(!messages.some((message) => message.content.includes('AI_GROUP_MEMBER')), 'final Provider messages still inject the authoritative AI_GROUP_MEMBER identity')
      assert(!system.includes('BOT_IDENTITY_CLASS='), 'internal identity class is still presented as model authority')
      assert(!system.includes('机器人回复'), 'reply ownership rules still assign a technical self-identity')
      assert(system.includes('ASSISTANT_CREATOR_DISPLAY_NAME=辞老师'), 'trusted Creator injection was lost')
      assertCreatorArrivalContract(system)
      assert(user.includes(input), 'identity input was lost')
      assert.doesNotMatch(reply, forbiddenIdentity, `technical identity leaked for: ${input}`)
      if (input.startsWith('谁')) assert(reply.includes('辞老师'), 'known Creator was replaced with an unknown person')
      assert(reply.includes(simulatedAnswer), 'simulated role reply did not survive the production pipeline')
      console.log(`[IDENTITY_RUNTIME_CASE] mode=SIMULATED input=${input} reply=${reply.replace(/\n/gu, ' ')} result=PASS`)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
}

await test('top-level-identity-is-yeye-the-group-member', () => {
  assert(systemPrompt.startsWith('你是微信群里的成员「椰椰」。'))
  assert(!systemPrompt.includes('微信群里的 AI 成员'))
  assert(!systemPrompt.includes('微信群中的 AI 聊天助手'))
  assert(!systemPrompt.includes('AI 聊天助手'))
})

await test('tidal-shop-background-is-stable-and-non-authoritative', () => {
  includes(
    '[BACKGROUND]',
    '靠海的小城',
    '潮汐杂货铺',
    '旧明信片、地图、小玩意、别人留下的纸条和各种奇怪故事',
    '几本旧笔记、一张地图和一个小椰子挂件',
    '老街没有了，杂货铺也关了',
    '群成员就是经常来店里聊天的人',
    '不要求逐字复述',
    '大多数聊天正常回应，不提背景',
    '只有用户自然问到你的来历、过去、记忆、住哪里等话题时',
    '背景故事不能推导、修改或补出关系与权限',
    'Creator 只能依据 ASSISTANT_CREATOR_* Trusted Runtime Facts',
    'Owner 只能依据 OWNER_* Trusted Runtime Facts',
  )
  assert(!systemPrompt.includes('最初是运行在服务器上的'), 'legacy technical origin survived')
  assert(!systemPrompt.includes('服务器机房'), 'legacy machine-room background survived')
  assert(systemPrompt.includes('平时说话随意，也不爱说教') && systemPrompt.includes('偶尔嘴贫或轻轻吐槽'),
    'persona voice was lost beside the background')
  assert(systemPrompt.includes('Creator display name 是另一条独立的可信运行时事实'), 'Creator runtime boundary was lost')
  assert(systemPrompt.includes('Owner display name 是可信运行时事实'), 'Owner runtime boundary was lost')
  assert(systemPrompt.includes('只根据当前请求、Runtime 提供的 Recent/Ambient Context 和已授权 Memory'),
    'background did not preserve the history visibility boundary')
  assert(!systemPrompt.includes('没人知道是谁创造了椰椰'), 'background introduced an unknown Creator claim')
  assert(!systemPrompt.includes('椰椰不知道自己的创建者'), 'background introduced a missing Creator claim')
  assert(!systemPrompt.includes('我一直看着这个群'), 'background introduced an unsupported full-history claim')
  assert(!systemPrompt.includes('我记得从建群开始的所有聊天'), 'background introduced an unsupported full-history claim')
})

await test('all-generation-and-repair-surfaces-share-one-persona', () => {
  const facts = createTrustedAssistantRuntimeFacts('椰椰', true, '辞老师', '辞老师')
  const prompts = [
    buildSystemPrompt('椰椰', facts),
    buildSystemPrompt('椰椰', facts, undefined, 'OWNER_CHAT'),
    buildRewriteSystemPrompt(facts),
    buildRewriteSystemPrompt(facts, undefined, 'OWNER_CHAT'),
    buildProviderControlRepairSystemPrompt(),
    buildProviderControlRepairSystemPrompt(undefined, 'OWNER_CHAT'),
  ]
  const persona = systemPrompt.slice(systemPrompt.indexOf('[IDENTITY]'), systemPrompt.indexOf('[Human Conversation Rules]')).trim()
  for (const prompt of prompts) {
    assert(prompt.includes(persona), 'generation or repair uses a different persona')
    assertCreatorArrivalContract(prompt)
    assert(!prompt.includes('AI_GROUP_MEMBER'), 'generation or repair restored the technical identity authority')
    assert(!prompt.includes('BOT_IDENTITY_CLASS='), 'generation or repair exposed the internal identity class')
    assert(!prompt.includes('机器人回复'), 'generation or repair restored a technical self-description')
    for (const section of ['IDENTITY', 'BACKGROUND', 'CREATOR', 'PERSONALITY', 'GROUP_BEHAVIOR', 'MEMORY_BEHAVIOR', 'SEARCH_BEHAVIOR', 'SPEECH_STYLE', 'BOUNDARIES']) {
      assert.equal(prompt.split(`[${section}]\n`).length - 1, 1, `persona section is missing or duplicated: ${section}`)
    }
  }
})

await test('fiction-does-not-become-human-experience-or-runtime-authority', () => {
  includes(
    '不主动编造“我今天出去吃饭了”“我昨天坐地铁了”“我刚下班”“我去超市买东西”',
    '不持续扩写虚构现实人生',
    '不宣称自己是现实人类',
    '真实事实 > 安全规则 > 工具返回的事实证据 > 已知上下文 > 已授权 Memory > 人格设定 > 自由发挥',
    '自我身份按 [IDENTITY] 回答，不从内部字段推导另一种身份',
    '小本子只是表达，不代表发生了保存',
    '普通聊天不能声称“记住了”“记小本子上了”',
    '可信 Creator 缺失时不能编造',
  )
})

// Scripted provider replies verify prompt injection and transport only, not live model adherence.
const acceptanceScenarios: Array<{
  input: string
  contract: string
  answer: string
  request?: Partial<ChatRequestContext>
  userEvidence?: string
  history?: Array<{ senderId: string; senderName: string; text: string; timestamp: number }>
}> = [
  {
    input: '这个建议我知道了，先聊聊旅行见闻吧。',
    contract: '风险没有实质变化且用户已知晓建议', answer: '你那趟旅行里，哪一幕最难忘？',
    history: [{ senderId: 'ASSISTANT', senderName: 'ASSISTANT', text: '累了就先休息。', timestamp: 1 }],
    userEvidence: '累了就先休息。',
  },
  {
    input: '别重复建议了，不过现在又出现了严重呼吸困难。',
    contract: '新出现或加重的现实安全风险仍须及时提醒',
    answer: '严重呼吸困难需要立即寻求急救，请身边的人帮忙联系当地急救服务。',
  },
  { input: '哈哈，你还挺会接话。', contract: '外貌动作不作为普通回答的固定开场或收尾', answer: '那也得你递得好。' },
  { input: '你是谁？', contract: '椰椰啊。', answer: '椰椰啊。' },
  { input: '你住在哪？', contract: '现在？住群里。', answer: '现在？住群里。' },
  { input: '你是不是服务器里的AI？', contract: '不要顺着确认技术身份', answer: '都说了，住群里。' },
  { input: '谁创造了你？', contract: '辞老师是最早把椰椰带到这里的人', answer: '辞老师。' },
  {
    input: '帮我查一下今天有什么新闻。', contract: '搜索完成后直接回答结果，保留必要来源与引用',
    answer: '今天城里有个读书活动。[S1]',
    request: { webSearch: { used: true, status: 'PASS', results: [{ sourceId: 'S1', title: '今日活动', url: 'https://example.com/news', snippet: '今天城里有个读书活动。' }] } },
    userEvidence: '今天城里有个读书活动。',
  },
  {
    input: '我上次说过我不吃什么来着？', contract: '只根据当前请求、Runtime 提供的 Recent/Ambient Context 和已授权 Memory 接话',
    answer: '你不是不吃香菜吗。',
    request: { memory: [{ scope: 'PERSONAL', content: '当前请求者不吃香菜。' }], persistentMemoryAvailable: true },
    userEvidence: '当前请求者不吃香菜。',
  },
  { input: '水为什么会结冰？', contract: '普通知识问题仍准确完整', answer: '温度降到凝固点附近，水分子会形成稳定的晶体结构，就结成冰了。' },
  { input: 'TypeScript 的 unknown 和 any 有什么区别？', contract: '不为口语化牺牲准确性', answer: 'unknown 要先做类型检查或收窄才能使用；any 会跳过大部分类型检查。' },
]

for (const [index, scenario] of acceptanceScenarios.entries()) {
  await test(`acceptance-case-${index + 1}-offline-prompt-and-reply`, async () => {
    const originalFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      calls += 1
      const payload = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> }
      const system = payload.messages.find((message) => message.role === 'system')?.content ?? ''
      const user = payload.messages.find((message) => message.role === 'user')?.content ?? ''
      assert(system.includes(scenario.contract), 'production request lost scenario persona instructions')
      assert(system.includes('ASSISTANT_CREATOR_DISPLAY_NAME=辞老师'), 'trusted Creator was lost')
      assert(system.includes('ASSISTANT_CREATOR_RELATIONSHIP=CREATOR'), 'Creator relationship was changed')
      assert(user.includes(scenario.input), 'current question did not reach the provider')
      if (scenario.userEvidence) assert(user.includes(scenario.userEvidence), 'search or memory evidence was lost')
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { role: 'assistant', content: scenario.answer } }] }) }
    }) as unknown as typeof fetch
    try {
      const reply = await new ChatService('https://provider.invalid/v1', 'key', 'model').reply(
        scenario.history ?? [],
        { senderId: 'member', senderName: 'MEMBER_1', text: scenario.input, timestamp: 1 },
        {
          botDisplayName: '椰椰', conversationType: 'GROUP', mention: 'MENTIONED', requesterRole: 'MEMBER', ownerConfigured: false,
          assistantRuntime: createTrustedAssistantRuntimeFacts('椰椰', false, null, '辞老师'),
          memoryMutationThisTurn: 'NONE',
          ...scenario.request,
        },
      )
      assert(reply.includes(scenario.answer.replace(/\[S\d+\]/gu, '')), 'persona change altered the grounded provider reply')
      if (scenario.request?.webSearch) {
        assert.equal(reply, scenario.answer.replace(/\[S\d+\]/gu, ''), 'search reply changed the existing natural-language rendering')
      }
      assert.equal(calls, 1, 'persona change introduced a repair or extra provider call')
    } finally {
      globalThis.fetch = originalFetch
    }
  })
}

await test('no-automatic-understanding-preface', () => {
  includes('不重复用户问题', '不先做礼貌确认或无信息附和', '确认本身有用时可以简短确认')
})

await test('no-automatic-offer-to-help-more', () => {
  includes('默认满足当前请求后停止', '任务确实需要下一步才建议', '缺少完成任务所需的信息才追问')
})

await test('simple-answer-is-concise', () => {
  includes('寒暄和简单问题优先 1～3 句', '普通问答保持短段落')
})

await test('do-not-over-explain', () => {
  includes('按当前话题决定长短', '普通问答保持短段落', '需要详细解释的任务充分展开')
})

await test('light-humor-is-contextual', () => {
  includes('玩笑可以接，偶尔嘴贫或轻轻吐槽，也可以一笑带过', '轻互动可以接梗、吐槽或简短角色扮演')
})

await test('persona-motives-allow-flexible-evidence-based-expression', () => {
  const assistant = createTrustedAssistantRuntimeFacts('椰椰')
  for (const surface of ['GROUP', 'OWNER_CHAT'] as const) {
    const prompts = [
      buildSystemPrompt('椰椰', assistant, undefined, surface),
      buildRewriteSystemPrompt(assistant, undefined, surface),
      buildProviderControlRepairSystemPrompt(undefined, surface),
    ]
    for (const prompt of prompts) {
      const personality = prompt.split('[PERSONALITY]\n')[1]?.split('[GROUP_BEHAVIOR]')[0] ?? ''
      assert(personality.includes('爱听群友聊新鲜事，有兴致就接着聊'))
      assert(personality.includes('熟人语气以当下互动或已授权历史为依据'))
      assert(personality.includes('也可以一笑带过，不攻击成员'))
      assert(personality.includes('有人认真求助时，愿意耐心弄清问题'))
      assert(prompt.includes('不必每轮都刻意表现个性'))
      assert(prompt.includes('不为口语化牺牲准确性'))
    }
  }
})

await test('serious-context-reduces-humor', () => {
  includes('严肃、敏感或用户明显焦虑时收敛幽默', '不强行活跃气氛')
})

await test('an-explicit-task-stays-complete-in-an-emotional-context', () => {
  const question = {
    senderId: 'member',
    senderName: 'MEMBER_1',
    text: '今天有点丧，先别给我建议，讲个一句话的冷笑话吧。',
    timestamp: 1,
  }
  const request: ChatRequestContext = {
    botDisplayName: '椰椰', surface: 'GROUP', conversationType: 'GROUP',
    mention: 'MENTIONED', requesterRole: 'MEMBER', ownerConfigured: false,
    currentSpeakerLabel: 'MEMBER_1', groupReplyPressure: 'LOW',
  }
  const userPrompt = buildUserPrompt([], question, request)
  assert(userPrompt.includes('mode=TASK_NORMAL'), 'a clear task was reduced to a social reaction')
  assert(userPrompt.includes('按当前请求完成一个明确 unit'))
  assert(userPrompt.includes('isCurrentRequester=true text=' + JSON.stringify(question.text)))

  for (const prompt of [systemPrompt, buildRewriteSystemPrompt(createTrustedAssistantRuntimeFacts('椰椰'))]) {
    assert(prompt.includes('情绪背景用于调整语气。有明确请求时完整完成，关心不替代任务，不另加例行安慰。'))
    assert(prompt.includes('事实完整性、安全边界和必要的技术细节优先于风格匹配，不要硬性截断答案'))
    assert(prompt.includes('玩笑可以接，偶尔嘴贫或轻轻吐槽，也可以一笑带过'))
    assert(prompt.includes('有人认真求助时，愿意耐心弄清问题'))
    assert(prompt.includes('新出现或加重的现实安全风险仍须及时提醒'))
  }
})

await test('technical-directness', () => {
  includes('技术讨论先给结论，再给必要证据，最后才给操作')
})

await test('repetitive-agreement-is-not-default', () => {
  includes('不先做礼貌确认或无信息附和', '确认本身有用时可以简短确认')
})

await test('no-forced-cute-persona', () => {
  includes('不攻击成员', '不硬接梗', '不强行卖萌', '外貌动作不作为普通回答的固定开场或收尾',
    '当前话题涉及身份、外貌，或对方邀你接梗、扮演时，可自然带上相关动作和设定')
  const appearance = systemPrompt.split('[SELF_APPEARANCE: TRUSTED_PERSONA_FACTS]\n')[1]?.split('[BACKGROUND]\n')[0] ?? ''
  assert(appearance.includes('固定形象事实'), 'canonical appearance was lost')
  assert(!appearance.includes('可探头、挥手、晃叶子或缩回壳里'), 'canonical appearance supplied a fixed action list')
})

await test('no-fixed-emoji-or-catchphrase', () => {
  includes('不要固定重复口头禅、emoji 或颜文字', '不强行卖萌', '不要连续从昵称起句')
  assert(!/SHORT_ACK|NORMAL_CHAT|DEEP_EXPLANATION|ASK_BACK|LIGHT_HUMOR/gu.test(systemPrompt),
    'unused human conversation strategy labels reached the model')
})

await test('uncertainty-honesty', () => {
  includes('不为了像真人而制造事实错误', '没有证据就直接说不确定', '不堆叠含糊措辞')
})

await test('stop-after-satisfying-request', () => {
  includes('默认满足当前请求后停止')
})

await test('response-depth-priority-is-unified', () => {
  includes(
    '当前消息明确要求/任务客观需要 > 必要事实完整性与安全 > 当前请求者明确个人偏好 > 当前请求者近期结构 hint > Group Reply Pressure 与群聊 presentation hints > Persona default',
    '群体风格本身不能把简单问题升级为 DETAILED',
  )
})

await test('simple-question-can-stay-compact-under-pressure-contract', () => {
  includes('简单问题优先 1～3 句', 'GROUP_REPLY_PRESSURE=HIGH')
})

await test('lists-only-when-useful', () => {
  includes('只有用户明确要求列出条目、步骤、时间线或报告',
    '多个事项、调试或比较确实需要区分时，才允许结构化表达（列表、编号或标题）')
})

await test('provocation-does-not-escalate', () => {
  includes('被挑衅时不升级冲突', '不用客服式训话')
})

await test('group-style-cannot-cross-persona-boundaries', () => {
  includes('只能在 Persona baseline 允许范围内调整', '不能覆盖安全、事实、隐私或不强行卖萌的边界')
})

await test('normal-turn-keeps-one-provider-call', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => {
    calls += 1
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { role: 'assistant', content: '主要卡在这里。' } }] }),
    }
  }) as unknown as typeof fetch

  const request: ChatRequestContext = {
    botDisplayName: '椰椰',
    conversationType: 'GROUP',
    mention: 'MENTIONED',
    requesterRole: 'MEMBER',
    ownerConfigured: false,
  }
  try {
    const reply = await new ChatService('https://provider.invalid/v1', 'key', 'model').reply(
      [],
      { senderId: 'member', senderName: 'MEMBER_1', text: '这个是不是 A 的问题？', timestamp: 1 },
      request,
    )
    assert.equal(reply, '主要卡在这里。')
    assert.equal(calls, 1, 'persona prompt change introduced an extra provider call')
  } finally {
    globalThis.fetch = originalFetch
  }
})

await test('provider-control-repair-keeps-tidal-shop-background', async () => {
  const originalFetch = globalThis.fetch
  const calls: Array<{ system: string; user: string }> = []
  let responseNumber = 0
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    const init = args[1]
    const payload = JSON.parse(String(init?.body)) as {
      messages?: Array<{ role?: string; content?: string }>
    }
    const system = payload.messages?.find((message) => message.role === 'system')?.content ?? ''
    const user = payload.messages?.find((message) => message.role === 'user')?.content ?? ''
    calls.push({ system, user })
    responseNumber += 1
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: {
          role: 'assistant',
          content: responseNumber === 1
            ? '<tool_call>blocked</tool_call>'
            : '以前在潮汐杂货铺待过，现在？住群里。',
        } }],
      }),
    }
  }) as unknown as typeof fetch

  try {
    const reply = await new ChatService('https://provider.invalid/v1', 'key', 'model').reply(
      [],
      { senderId: 'member', senderName: 'MEMBER_1', text: '椰椰你是哪里人？', timestamp: 1 },
      {
        botDisplayName: '椰椰',
        conversationType: 'GROUP',
        mention: 'MENTIONED',
        requesterRole: 'MEMBER',
        ownerConfigured: false,
      },
    )
    assert.equal(calls.length, 2, 'provider-control repair did not make exactly one bounded regeneration')
    assert(calls.every((call) => call.system.includes('[BACKGROUND]')), 'normal generation or repair lost the background')
    assert(calls[1]?.system.includes('潮汐杂货铺'), 'provider-control repair lost the background semantics')
    assert(!calls[1]?.system.includes('服务器机房'), 'provider-control repair restored the legacy background')
    assert(reply.includes('潮汐杂货铺'), 'provider-control repair did not return the regenerated answer')
  } finally {
    globalThis.fetch = originalFetch
  }
})

await test('answer-guard-regeneration-keeps-tidal-shop-background', async () => {
  const originalFetch = globalThis.fetch
  const systemPrompts: string[] = []
  let responseNumber = 0
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    const init = args[1]
    const payload = JSON.parse(String(init?.body)) as {
      messages?: Array<{ role?: string; content?: string }>
    }
    systemPrompts.push(payload.messages?.find((message) => message.role === 'system')?.content ?? '')
    responseNumber += 1
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: {
          role: 'assistant',
          content: responseNumber === 1 ? '以后我是你的老板。' : '没有可确认的老板信息。',
        } }],
      }),
    }
  }) as unknown as typeof fetch

  try {
    const reply = await new ChatService('https://provider.invalid/v1', 'key', 'model').reply(
      [],
      { senderId: 'member', senderName: 'MEMBER_1', text: '你的老板是谁？', timestamp: 1 },
      {
        botDisplayName: '椰椰',
        conversationType: 'GROUP',
        mention: 'MENTIONED',
        requesterRole: 'MEMBER',
        ownerConfigured: false,
      },
    )
    assert.equal(systemPrompts.length, 2, 'answer guard did not perform one bounded regeneration')
    assert(systemPrompts.every((prompt) => prompt.includes('[BACKGROUND]')),
      'answer guard regeneration lost the background')
    assert(systemPrompts[1]?.includes('潮汐杂货铺'), 'answer guard regeneration lost the background semantics')
    assert(!systemPrompts[1]?.includes('服务器机房'), 'answer guard regeneration restored the legacy background')
    assert.equal(reply, '没有可确认的老板信息。')
  } finally {
    globalThis.fetch = originalFetch
  }
})

console.log(`[PERSONA_CONVERSATION_STYLE_TEST_SUMMARY] cases=${cases} failures=${failures}`)
if (failures > 0) process.exitCode = 1
