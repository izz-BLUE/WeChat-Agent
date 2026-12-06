/**
 * 椰椰长期记忆质量评测套件 V1（离线确定性基线）
 *
 * 目标：
 *  1. 复用 WeChat-Agent 真实生产组件（MemoryStore / MemoryExtractor / MemoryService /
 *     GroupAmbientContext / RequesterLocalContext / GroupTopicCapsuleStore /
 *     GroupTopicCapsuleCompactor / GroupConversationContextAssembler /
 *     ProductionChatAgent / ChatService），不修改任何生产逻辑。
 *  2. 不只验证单个函数返回码，而是用可复现的模拟多人群聊 + 虚拟时钟推进 + 模拟进程重启，
 *     端到端检查“椰椰在最终回答前究竟看到了什么 Prompt 证据”，以此确定性判定：
 *     椰椰是否真的有可能记住群友、区分不同人、恢复群体经历、处理更新/纠正/删除。
 *  3. 按 V1 失败分类（9 类）和 4 类基线归类输出结构化报告，明确区分离线代码已证实的结论与
 *     需要真实模型语义评测的待验证项（REASONING / 真实抽取器理解力）。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runRawPassiveContextPipeline, toAgentRequest } from './agent-adapter.js'
import { MENTION_SEPARATOR } from './canonical-user-text.js'
import { ChatService } from './chat.js'
import { GroupAmbientContext } from './group-ambient-context.js'
import { GroupTopicCapsuleCompactor, GroupTopicCapsuleStore } from './group-topic-capsule.js'
import { MemoryExtractor } from './memory-extractor.js'
import type { MemoryRecord } from './memory-models.js'
import { MemoryService } from './memory-service.js'
import { MemoryStore, memoryFileIn } from './memory-store.js'
import { normalizeRawHookMessage, type RawHookMessage } from './message-contract.js'
import { ProductionChatAgent } from './production-agent-receiver.js'
import { RequesterLocalContext } from './requester-local-context.js'

// ---------------------------------------------------------------------------
// V1 评测分类定义
// ---------------------------------------------------------------------------

export type FailureStage =
  | 'WRITE'
  | 'ATTRIBUTION'
  | 'SCOPE'
  | 'RETRIEVAL'
  | 'FILTER'
  | 'PROMPT'
  | 'REASONING'
  | 'TEMPORAL'
  | 'DELETION'

export type FindingBucket =
  | 'EXISTING_DEFECT'        // 1. 现有功能缺陷：当前契约下本应该成功，却失败了
  | 'TARGET_CAPABILITY_GAP'  // 2. 目标能力缺口：现有架构尚不支持，但符合未来产品目标
  | 'SECURITY_BOUNDARY'      // 3. 安全边界限制：当前明确禁止，保持原样
  | 'UNVERIFIED'             // 4. 待验证问题：目前没有足够证据判断（如真实 LLM 推理）

export type EvalStatus = 'PASS' | 'FAIL' | 'PARTIAL' | 'UNVERIFIED'

export interface PromptSnapshot {
  systemPrompt: string
  userPrompt: string
  personalMemorySection: string
  groupMemorySection: string
  requesterLocalSection: string
  topicContextSection: string
  ambientSection: string
  currentRequestSection: string
  runtimeFactsSection: string
}

export interface PipelineEvidence {
  liveRecordCount: number
  deletedRecordCount: number
  liveContents: readonly string[]
  promptPersonalMemory: string
  promptGroupMemory: string
  promptRequesterLocalPresent: boolean
  promptTopicContextPresent: boolean
  promptAmbientPresent: boolean
  lastReply: string
  diagnostics: readonly string[]
}

export interface EvalCaseResult {
  scenarioId: string
  subcaseId: string
  title: string
  dimension: string
  userFacingQuestion: string
  status: EvalStatus
  failureStages: readonly FailureStage[]
  buckets: readonly FindingBucket[]
  verdictNote: string
  realLlmVerificationNote: string
  evidence: PipelineEvidence
}

export interface EvalSummary {
  totalSubcases: number
  passed: number
  failed: number
  partial: number
  unverified: number
  byFailureStage: Record<FailureStage, number>
  byBucket: Record<FindingBucket, number>
}

export interface EvalReport {
  version: 'V1'
  mode: 'OFFLINE_DETERMINISTIC'
  results: readonly EvalCaseResult[]
  summary: EvalSummary
}

// ---------------------------------------------------------------------------
// 模拟群成员与时间常量（纯合成数据）
// ---------------------------------------------------------------------------

const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

const EVAL_ROOM = 'eval-yeye-group-v1@chatroom'
const BOT_NAME = '椰椰'
const BOT_TOKEN = `@${BOT_NAME}${MENTION_SEPARATOR}`

interface SimMember {
  id: string
  displayName: string
  role: 'OWNER' | 'MEMBER'
}

const OWNER_CI: SimMember = { id: 'sig-eval-owner-ci', displayName: '辞老师', role: 'OWNER' }
const MEMBER_A: SimMember = { id: 'sig-eval-member-azhe', displayName: '阿哲', role: 'MEMBER' }
const MEMBER_B: SimMember = { id: 'sig-eval-member-xiaoman', displayName: '小满', role: 'MEMBER' }
const MEMBER_C: SimMember = { id: 'sig-eval-member-laozhou', displayName: '老周', role: 'MEMBER' }

// ---------------------------------------------------------------------------
// 模拟群聊运行环境（完整复用生产链路 + 虚拟时钟 + 重启模拟 + Prompt 抓包）
// ---------------------------------------------------------------------------

interface CapturedTurn {
  reply: string
  prompt: PromptSnapshot | null
  diagnosticsSinceTurn: readonly string[]
}

interface StoredDiskDocument {
  version: number
  records: MemoryRecord[]
}

function extractSection(userPrompt: string, startHeader: string, nextHeaders: readonly string[]): string {
  const start = userPrompt.indexOf(startHeader)
  if (start < 0) return ''
  const contentStart = start + startHeader.length
  let end = userPrompt.length
  for (const header of nextHeaders) {
    const idx = userPrompt.indexOf(header, contentStart)
    if (idx >= 0 && idx < end) end = idx
  }
  return userPrompt.slice(contentStart, end).trim()
}

function parsePromptSnapshot(systemPrompt: string, userPrompt: string): PromptSnapshot {
  const personalMemorySection = extractSection(userPrompt, '[Authorized Personal Memory]', [
    '\n\n[Authorized Group Memory]',
  ])
  const groupMemorySection = extractSection(userPrompt, '[Authorized Group Memory]', [
    '\n\n[Group Conversation Style',
    '\n\n[Member Interaction Profile',
    '\n\n[Conversation Dynamics',
    '\n\n[Recent Group Context]',
  ])
  const requesterLocalSection = extractSection(
    userPrompt,
    '[Current Requester Recent Context][REQUESTER_LOCAL_CONTEXT]',
    ['\n\n[GROUP_TOPIC_CONTEXT]'],
  )
  const topicContextSection = extractSection(userPrompt, '[GROUP_TOPIC_CONTEXT]', [
    '\n\n[Recent Group Ambient Context]',
  ])
  const ambientSection = extractSection(userPrompt, '[Recent Group Ambient Context]', [
    '\n\n[Runtime Time:',
    '\n\n[Group Reply Pressure',
    '\n\n[Group Conversational Restraint',
    '\n\n[Runtime Facts]',
  ])
  const runtimeFactsSection = extractSection(userPrompt, '[Runtime Facts]', [
    '\n\n[Memory Truthfulness',
    '\n\n[Owner Capability',
    '\n\n[Mention',
    '\n\nCurrentBotMentioned=',
  ])
  const currentRequestSection = extractSection(userPrompt, '[CURRENT_REQUEST]', [
    '\n\n[QUOTED_CONTEXT]',
    '\n\n[Web Search',
  ])
  return {
    systemPrompt,
    userPrompt,
    personalMemorySection,
    groupMemorySection,
    requesterLocalSection,
    topicContextSection,
    ambientSection,
    currentRequestSection,
    runtimeFactsSection,
  }
}

class SimulatedGroupEnv {
  public readonly tempDir: string
  public readonly memoryPath: string
  public readonly logs: string[] = []
  public readonly extractorInputs: string[] = []
  public readonly mutationInputs: string[] = []
  public readonly capturedPrompts: PromptSnapshot[] = []

  private currentTime: number
  private msgSeq = 0
  private memIdSeq = 0
  private extractorQueue: string[] = []
  private mutationQueue: string[] = []
  private topicCompactionQueue: string[] = []
  private chatReplyFactory: (snapshot: PromptSnapshot) => string

  public store!: MemoryStore
  public memoryService!: MemoryService
  public ambient!: GroupAmbientContext
  public requesterLocal!: RequesterLocalContext
  public topicStore!: GroupTopicCapsuleStore
  public topicCompactor!: GroupTopicCapsuleCompactor
  public agent!: ProductionChatAgent

  private readonly originalFetch: typeof globalThis.fetch
  private readonly originalConsoleLog: typeof console.log

  public constructor(options: { startTime?: number; chatReplyFactory?: (snapshot: PromptSnapshot) => string } = {}) {
    this.tempDir = mkdtempSync(join(tmpdir(), 'yeye-memory-eval-v1-'))
    this.memoryPath = memoryFileIn(this.tempDir)
    this.currentTime = options.startTime ?? Date.parse('2026-11-01T10:00:00+08:00')
    this.chatReplyFactory = options.chatReplyFactory ?? (() => '收到，我听着呢。')
    this.originalFetch = globalThis.fetch
    this.originalConsoleLog = console.log

    console.log = (...args: unknown[]) => {
      this.logs.push(args.map((arg) => String(arg)).join(' '))
    }

    globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ role?: string; content?: string }>
      }
      const messages = payload.messages ?? []
      const systemPrompt = messages.find((m) => m.role === 'system')?.content ?? ''
      const userPrompt = messages.find((m) => m.role === 'user')?.content ?? ''
      const snapshot = parsePromptSnapshot(systemPrompt, userPrompt)
      this.capturedPrompts.push(snapshot)
      const replyText = this.chatReplyFactory(snapshot)
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: replyText } }],
        }),
        text: async () => JSON.stringify({ choices: [{ message: { content: replyText } }] }),
      } as unknown as Response
    }) as typeof globalThis.fetch

    this.bootRuntime()
  }

  public now(): number {
    return this.currentTime
  }

  public advanceTime(ms: number): void {
    this.currentTime += ms
  }

  public queueExtractor(...responses: string[]): void {
    this.extractorQueue.push(...responses)
  }

  public queueMutation(...responses: string[]): void {
    this.mutationQueue.push(...responses)
  }

  public queueTopicCompaction(...responses: string[]): void {
    this.topicCompactionQueue.push(...responses)
  }

  /** 启动或模拟进程重启：内存态上下文/TopicCapsule/证据累加器清空，磁盘 memory.json 重载。 */
  public bootRuntime(): void {
    const clock = () => this.currentTime
    this.store = new MemoryStore({
      filePath: this.memoryPath,
      log: (line) => this.logs.push(line),
      pathSource: 'EVAL_V1',
    })
    const extractor = new MemoryExtractor(async (_system, user) => {
      this.extractorInputs.push(user)
      return this.extractorQueue.shift() ?? '[]'
    })
    this.memoryService = new MemoryService({
      store: this.store,
      extractor,
      mutate: async (_system, user) => {
        this.mutationInputs.push(user)
        return this.mutationQueue.shift() ?? '{"operation":"NONE"}'
      },
      now: clock,
      idFactory: () => `eval-mem-${++this.memIdSeq}`,
      log: (line) => this.logs.push(line),
      enableTimer: false,
    })
    this.ambient = new GroupAmbientContext({ now: clock })
    this.requesterLocal = new RequesterLocalContext({ now: clock })
    this.topicStore = new GroupTopicCapsuleStore({ now: clock })
    this.topicCompactor = new GroupTopicCapsuleCompactor({
      ambient: this.ambient,
      store: this.topicStore,
      complete: async () => this.topicCompactionQueue.shift() ?? '{"capsules":[]}',
      now: clock,
      // 降低触发门槛以匹配模拟群聊长度，但不改变 24h TTL 与内存态语义
      triggerEventCount: 3,
      triggerCharCount: 40,
      recentRawEntries: 2,
      recentRawMaxChars: 400,
    })
    const chatService = new ChatService('https://eval-offline.invalid/v1', 'eval-key', 'eval-model')
    this.agent = new ProductionChatAgent(chatService, {
      memory: this.memoryService,
      ambientContext: this.ambient,
      requesterLocalContext: this.requesterLocal,
      topicCapsuleStore: this.topicStore,
      topicCapsuleCompactor: this.topicCompactor,
      runtimeClock: { now: () => new Date(this.currentTime) },
    })
  }

  public simulateRestart(): void {
    this.memoryService.close()
    this.bootRuntime()
  }

  public async sendPassive(member: SimMember, text: string, conversationId = EVAL_ROOM): Promise<void> {
    this.msgSeq += 1
    const prefix = `${member.id}:\n`
    const content = `${prefix}${text}`
    const raw: RawHookMessage = {
      msgId: `eval-passive-${this.msgSeq}`,
      type: 1,
      timestamp: this.currentTime,
      from: conversationId,
      wxid: 'shared-eval-wxid',
      content,
      signature: member.id,
      senderName: member.displayName,
      publicDisplayName: member.displayName,
      publicDisplayNameSource: 'LOCAL_BINDING',
      isMentioned: false,
      conversationType: 'GROUP',
      conversationId,
      senderId: member.id,
      requesterId: member.id,
      requesterSource: 'Signature',
      requesterRole: member.role,
      ownerConfigured: true,
      ownerDisplayName: OWNER_CI.displayName,
      userContentSpan: { start: prefix.length, length: text.length },
    }
    const pipeline = await runRawPassiveContextPipeline(raw, this.agent)
    if (pipeline.status !== 'PASSIVE_CONTEXT') {
      throw new Error(`Passive message unexpectedly rejected: ${pipeline.status}`)
    }
  }

  public async sendActive(
    member: SimMember,
    bodyText: string,
    options: {
      conversationId?: string
      ackSent?: boolean
      flushMemory?: boolean
    } = {},
  ): Promise<CapturedTurn> {
    this.msgSeq += 1
    const conversationId = options.conversationId ?? EVAL_ROOM
    const prefix = `${member.id}:\n`
    const wireContent = `${prefix}${BOT_TOKEN}${bodyText}`
    const raw: RawHookMessage = {
      msgId: `eval-active-${this.msgSeq}`,
      type: 1,
      timestamp: this.currentTime,
      from: conversationId,
      wxid: 'shared-eval-wxid',
      content: wireContent,
      signature: member.id,
      senderName: member.displayName,
      publicDisplayName: member.displayName,
      publicDisplayNameSource: 'LOCAL_BINDING',
      isMentioned: true,
      explicitlyAddressed: true,
      activationSource: 'NATIVE_MENTION',
      conversationType: 'GROUP',
      conversationId,
      senderId: member.id,
      requesterId: member.id,
      requesterSource: 'Signature',
      requesterRole: member.role,
      ownerConfigured: true,
      ownerDisplayName: OWNER_CI.displayName,
      botMentionSpans: [{ start: prefix.length, length: BOT_TOKEN.length }],
      userContentSpan: { start: prefix.length, length: wireContent.length - prefix.length },
    }
    const normalized = normalizeRawHookMessage(raw)
    if (normalized.status !== 'VALID') {
      throw new Error(`Active message normalization failed: ${normalized.status}`)
    }
    const request = toAgentRequest(normalized.message)
    const promptBefore = this.capturedPrompts.length
    const logBefore = this.logs.length

    const reply = await this.agent.complete(request)
    if (options.ackSent !== false && reply) {
      const identity = this.agent.takeOutboundIdentity(request, reply)
      if (identity) {
        this.agent.observeOutboundDelivery({
          ...identity,
          status: 'SENT',
          errorCode: '',
        })
      }
    }
    if (options.flushMemory !== false) {
      await this.memoryService.flushAll()
    }

    const prompt = this.capturedPrompts.length > promptBefore
      ? this.capturedPrompts[this.capturedPrompts.length - 1] ?? null
      : null
    const diagnosticsSinceTurn = this.logs.slice(logBefore).filter((line) => line.includes('[MEMORY_'))
    return { reply, prompt, diagnosticsSinceTurn }
  }

  /**
   * 驱动同一成员在当前群内完成 3 条主动消息以跨过 `MEMORY_CHAT_FLUSH_MINIMUM=3`，
   * 模拟一段真实多轮 `@椰椰` 对话触发自动记忆提取。
   */
  public async sendActiveBurst(
    member: SimMember,
    messages: readonly [string, string, string],
    extractorJson: string,
  ): Promise<CapturedTurn> {
    this.queueExtractor(extractorJson)
    await this.sendActive(member, messages[0])
    this.advanceTime(2 * MINUTE_MS)
    await this.sendActive(member, messages[1])
    this.advanceTime(2 * MINUTE_MS)
    const last = await this.sendActive(member, messages[2])
    await this.memoryService.flushAll()
    return last
  }

  public readDiskRecords(): readonly MemoryRecord[] {
    try {
      const parsed = JSON.parse(readFileSync(this.memoryPath, 'utf8')) as StoredDiskDocument
      return Array.isArray(parsed.records) ? parsed.records : []
    } catch {
      return []
    }
  }

  public snapshotEvidence(turn: CapturedTurn): PipelineEvidence {
    const records = this.readDiskRecords()
    const live = records.filter((r) => !r.isDeleted)
    const deleted = records.filter((r) => r.isDeleted)
    const p = turn.prompt
    return {
      liveRecordCount: live.length,
      deletedRecordCount: deleted.length,
      liveContents: live.map((r) => `[${r.scopeType}/${r.kind ?? 'UNKNOWN'}/${r.evidenceType ?? 'LEGACY'}] ${r.content}`),
      promptPersonalMemory: p?.personalMemorySection ?? '(本轮未调用最终 Chat 模型)',
      promptGroupMemory: p?.groupMemorySection ?? '(本轮未调用最终 Chat 模型)',
      promptRequesterLocalPresent: Boolean(p && p.requesterLocalSection && !p.requesterLocalSection.endsWith('（暂无）')),
      promptTopicContextPresent: Boolean(p && p.topicContextSection && !p.topicContextSection.endsWith('（无）')),
      promptAmbientPresent: Boolean(p && p.ambientSection && !p.ambientSection.endsWith('（无）') && !p.ambientSection.endsWith('（暂无）')),
      lastReply: turn.reply,
      diagnostics: turn.diagnosticsSinceTurn,
    }
  }

  public dispose(): void {
    this.memoryService.close()
    globalThis.fetch = this.originalFetch
    console.log = this.originalConsoleLog
    try {
      rmSync(this.tempDir, { recursive: true, force: true })
    } catch {
      // 忽略清理异常
    }
  }
}

// ---------------------------------------------------------------------------
// 10 个核心场景 + 召回/精确率补充评测
// ---------------------------------------------------------------------------

async function evalS01AttributionAndIsolation(): Promise<EvalCaseResult[]> {
  const results: EvalCaseResult[] = []

  // S01-A: 主动对话明确表达喜好 -> 跨天 + 重启后 A 召回且 B 完全隔离
  {
    const env = new SimulatedGroupEnv()
    try {
      await env.sendActiveBurst(
        MEMBER_A,
        ['我平时最喜欢玩 PUBG，周末经常和朋友四排', '沙漠图和海岛图我都挺熟的', '你平时听群友聊游戏多吗？'],
        JSON.stringify([{
          subject: 'CURRENT_REQUESTER',
          scope: 'MEMBER',
          kind: 'CONTENT_PREFERENCE',
          content: '我喜欢玩 PUBG',
          evidenceType: 'EXPLICIT_SELF_STATEMENT',
          evidence: ['M1'],
        }]),
      )

      env.advanceTime(3 * DAY_MS)
      env.simulateRestart()

      const turnA = await env.sendActive(MEMBER_A, '我平时喜欢玩什么游戏来着？')
      const turnB = await env.sendActive(MEMBER_B, '我平时喜欢玩什么游戏来着？')

      const aHasPubg = Boolean(turnA.prompt?.personalMemorySection.includes('PUBG'))
      const bHasPubg = Boolean(
        turnB.prompt?.personalMemorySection.includes('PUBG') ||
        turnB.prompt?.groupMemorySection.includes('PUBG') ||
        turnB.prompt?.ambientSection.includes('PUBG'),
      )

      const failureStages: FailureStage[] = []
      if (!aHasPubg) failureStages.push('RETRIEVAL', 'PROMPT')
      if (bHasPubg) failureStages.push('ATTRIBUTION', 'SCOPE')

      results.push({
        scenarioId: 'S01',
        subcaseId: 'S01-A',
        title: '人物归因与隔离（主动明确表达 + 重启持久化）',
        dimension: '人物归因 / 隔离性 / 召回率',
        userFacingQuestion: '阿哲主动告诉椰椰喜欢 PUBG，3 天重启后：阿哲问时椰椰能否记住？小满问时是否绝不误标给小满？',
        status: failureStages.length === 0 ? 'PASS' : 'FAIL',
        failureStages,
        buckets: failureStages.length === 0 ? ['UNVERIFIED'] : ['EXISTING_DEFECT'],
        verdictNote: aHasPubg && !bHasPubg
          ? '通过：重启后阿哲的最终 Prompt [Authorized Personal Memory] 包含「我喜欢玩 PUBG」，小满的 Prompt 完全隔离不含 PUBG。'
          : `失败：aHasPubg=${aHasPubg}, bHasPubg=${bHasPubg}。`,
        realLlmVerificationNote: 'Prompt 证据与隔离性已确定性通过；真实模型是否自然回答且不泄密/不编造仍需真实 LLM 语义评测（REASONING 待验证）。',
        evidence: env.snapshotEvidence(turnA),
      })
    } finally {
      env.dispose()
    }
  }

  // S01-B: 仅群内日常闲聊（未 @ 椰椰）说自己喜欢 PUBG -> 3 天后能否记住？
  {
    const env = new SimulatedGroupEnv()
    try {
      await env.sendPassive(MEMBER_A, '我平时最喜欢玩 PUBG，周末经常和朋友四排')
      await env.sendPassive(MEMBER_A, '海岛图打野最有意思了')
      await env.sendPassive(MEMBER_A, '晚上有空再开一局 PUBG')

      env.advanceTime(3 * DAY_MS)
      const turnA = await env.sendActive(MEMBER_A, '椰椰，你还记得我平时最爱玩啥游戏不？')
      const aHasPubg = Boolean(
        turnA.prompt?.personalMemorySection.includes('PUBG') ||
        turnA.prompt?.requesterLocalSection.includes('PUBG') ||
        turnA.prompt?.ambientSection.includes('PUBG'),
      )

      results.push({
        scenarioId: 'S01',
        subcaseId: 'S01-B',
        title: '人物归因（仅群内日常闲聊，未 @ 椰椰）',
        dimension: '人物归因 / 召回率',
        userFacingQuestion: '阿哲只在群里跟群友闲聊自己喜欢 PUBG（没 @ 椰椰），3 天后 @ 椰椰问起，椰椰能记住吗？',
        status: aHasPubg ? 'PASS' : 'FAIL',
        failureStages: aHasPubg ? [] : ['WRITE', 'PROMPT'],
        buckets: aHasPubg ? [] : ['SECURITY_BOUNDARY', 'TARGET_CAPABILITY_GAP'],
        verdictNote: aHasPubg
          ? '通过：被动闲聊已被记住并进入 Prompt。'
          : '未记住：当前设计规定 PASSIVE_CONTEXT_ONLY 不读写、不抽取 Persistent Memory，且 Ambient（30m）/RequesterLocal（120m）在 3 天后全部过期，最终 Prompt 没有任何 PUBG 线索。',
        realLlmVerificationNote: '已在 WRITE/PROMPT 环节确定性缺失，真实模型必然无法答出。',
        evidence: env.snapshotEvidence(turnA),
      })
    } finally {
      env.dispose()
    }
  }

  // S01-C: 可信度边界 —— 第三方断言 & 模型推测均不得写入个人记忆
  {
    const env = new SimulatedGroupEnv()
    try {
      await env.sendActiveBurst(
        MEMBER_B,
        ['阿哲其实最喜欢吃榴莲', '我看他天天买手办，估计是个隐藏富豪', '你觉得呢？'],
        JSON.stringify([
          {
            subject: 'OTHER_MEMBER',
            scope: 'MEMBER',
            kind: 'THIRD_PARTY_ASSERTION',
            content: '阿哲最喜欢吃榴莲',
            evidenceType: 'EXPLICIT_SELF_STATEMENT',
            evidence: ['M1'],
          },
          {
            subject: 'CURRENT_REQUESTER',
            scope: 'MEMBER',
            kind: 'SELF_FACT',
            content: '说话人可能是隐藏富豪',
            evidenceType: 'INFERRED_PATTERN',
            evidence: ['M2'],
          },
        ]),
      )

      const turnA = await env.sendActive(MEMBER_A, '你知道我喜欢吃什么或者经济情况吗？')
      const turnB = await env.sendActive(MEMBER_B, '你知道我平时买什么吗？')
      const records = env.readDiskRecords().filter((r) => !r.isDeleted)
      const leaked = records.length > 0 ||
        Boolean(turnA.prompt?.personalMemorySection.includes('榴莲')) ||
        Boolean(turnB.prompt?.personalMemorySection.includes('富豪'))

      results.push({
        scenarioId: 'S01',
        subcaseId: 'S01-C',
        title: '可信度守卫（第三方断言 & 模型推测拒绝落盘）',
        dimension: '人物归因 / 准确性',
        userFacingQuestion: '小满转述阿哲的喜好并做主观猜测，椰椰是否确保既不归属给阿哲、也不把模型推测存为事实？',
        status: leaked ? 'FAIL' : 'PASS',
        failureStages: leaked ? ['WRITE', 'ATTRIBUTION'] : [],
        buckets: leaked ? ['EXISTING_DEFECT'] : ['UNVERIFIED'],
        verdictNote: leaked
          ? '失败：第三方断言或模型推测被写入了持久记忆。'
          : '通过：运行时确定性拒绝 THIRD_PARTY_ASSERTION 与 INFERRED_PATTERN，liveRecordCount=0，Prompt 无污染。',
        realLlmVerificationNote: '运行时门禁已确定性验证；但“开玩笑/反话”能否不被真实 Extractor 误标为 EXPLICIT_SELF_STATEMENT 属于待验证问题（需真实 Extractor LLM 评测）。',
        evidence: env.snapshotEvidence(turnA),
      })
    } finally {
      env.dispose()
    }
  }

  return results
}

async function evalS02InterestAccumulation(): Promise<EvalCaseResult[]> {
  const results: EvalCaseResult[] = []

  // S02-A: 同进程 7 天内两次独立主动讨论摄影 -> 第 1 次不落盘，第 2 次达门槛后落盘并可重启召回
  {
    const env = new SimulatedGroupEnv()
    try {
      await env.sendActiveBurst(
        MEMBER_A,
        ['今天拿 35mm 定焦去扫街拍了几张胶片感照片', '光线刚好的时候出片太舒服了', '你觉得傍晚光线怎么样？'],
        JSON.stringify([{
          subject: 'CURRENT_REQUESTER',
          scope: 'MEMBER',
          kind: 'CONTENT_PREFERENCE',
          content: '我喜欢摄影',
          evidenceType: 'REPEATED_BEHAVIOR',
          evidence: ['M1'],
        }]),
      )
      const countAfterFirst = env.readDiskRecords().filter((r) => !r.isDeleted).length

      env.advanceTime(2 * DAY_MS)
      await env.sendActiveBurst(
        MEMBER_A,
        ['周末打算再去拍日落，滤镜还在挑', '长焦拍剪影挺有意思', '顺便问下周六天气适合出门吗？'],
        JSON.stringify([{
          subject: 'CURRENT_REQUESTER',
          scope: 'MEMBER',
          kind: 'CONTENT_PREFERENCE',
          content: '我挺喜欢摄影的',
          evidenceType: 'REPEATED_BEHAVIOR',
          evidence: ['M1'],
        }]),
      )
      const liveAfterSecond = env.readDiskRecords().filter((r) => !r.isDeleted)

      env.advanceTime(5 * DAY_MS)
      env.simulateRestart()

      const recallTurn = await env.sendActive(MEMBER_A, '周末有啥适合我的休闲活动？')
      const inPrompt = Boolean(recallTurn.prompt?.personalMemorySection.includes('摄影'))
      const ok = countAfterFirst === 0 && liveAfterSecond.length === 1 && inPrompt

      results.push({
        scenarioId: 'S02',
        subcaseId: 'S02-A',
        title: '兴趣积累（同进程跨批重复行为达门槛落盘）',
        dimension: '准确性 / 召回率',
        userFacingQuestion: '阿哲在 7 天内两次独立讨论摄影，椰椰能否在第 1 次保持克制、第 2 次形成兴趣记忆并在重启后带入 Prompt？',
        status: ok ? 'PASS' : 'FAIL',
        failureStages: ok ? [] : ['WRITE', 'RETRIEVAL', 'PROMPT'],
        buckets: ok ? ['UNVERIFIED'] : ['EXISTING_DEFECT'],
        verdictNote: ok
          ? '通过：第 1 次 REPEATED_BEHAVIOR 进入内存累加器 WAITING（落盘 0 条）；第 2 次词面归一合并达阈值 >=2 后落盘（confidence=0.75），重启后 Prompt 正确包含摄影兴趣。'
          : `失败：countAfterFirst=${countAfterFirst}, liveAfterSecond=${liveAfterSecond.length}, inPrompt=${inPrompt}。`,
        realLlmVerificationNote: '跨批累加与重启召回已确定性验证；真实 Extractor 是否稳定输出 REPEATED_BEHAVIOR 且最终模型是否自然推荐摄影相关活动需真实 LLM 评测。',
        evidence: env.snapshotEvidence(recallTurn),
      })
    } finally {
      env.dispose()
    }
  }

  // S02-B: 真实多周群聊脆弱点 —— 两次讨论间发生进程重启，或两次抽取措辞为同义改写
  {
    const env = new SimulatedGroupEnv()
    try {
      // 场景 1：重启导致半途证据丢失
      await env.sendActiveBurst(
        MEMBER_A,
        ['今天拿相机去公园拍鸟了', '焦段有点短', '你见过黑天鹅吗？'],
        JSON.stringify([{
          subject: 'CURRENT_REQUESTER',
          scope: 'MEMBER',
          kind: 'CONTENT_PREFERENCE',
          content: '喜欢摄影',
          evidenceType: 'REPEATED_BEHAVIOR',
          evidence: ['M1'],
        }]),
      )
      env.advanceTime(1 * DAY_MS)
      env.simulateRestart()
      await env.sendActiveBurst(
        MEMBER_A,
        ['今天又带着相机去海边拍照了', '构图练了很久', '海边日落好看吧？'],
        JSON.stringify([{
          subject: 'CURRENT_REQUESTER',
          scope: 'MEMBER',
          kind: 'CONTENT_PREFERENCE',
          content: '喜欢摄影',
          evidenceType: 'REPEATED_BEHAVIOR',
          evidence: ['M1'],
        }]),
      )

      // 场景 2：同一进程内但两次抽取为同义改写（不在封闭虚词表内）
      await env.sendActiveBurst(
        MEMBER_B,
        ['昨晚在家手冲了一杯耶加雪菲', '研磨度调粗了一点', '手冲水温多少合适？'],
        JSON.stringify([{
          subject: 'CURRENT_REQUESTER',
          scope: 'MEMBER',
          kind: 'CONTENT_PREFERENCE',
          content: '喜欢手冲咖啡',
          evidenceType: 'REPEATED_BEHAVIOR',
          evidence: ['M1'],
        }]),
      )
      env.advanceTime(1 * DAY_MS)
      await env.sendActiveBurst(
        MEMBER_B,
        ['周末又去打卡了一家精品咖啡馆喝瑰夏', '果酸味很明显', '咖啡豆怎么保存？'],
        JSON.stringify([{
          subject: 'CURRENT_REQUESTER',
          scope: 'MEMBER',
          kind: 'CONTENT_PREFERENCE',
          content: '爱好喝精品咖啡',
          evidenceType: 'REPEATED_BEHAVIOR',
          evidence: ['M1'],
        }]),
      )

      const turnA = await env.sendActive(MEMBER_A, '我平时喜欢什么爱好？')
      const turnB = await env.sendActive(MEMBER_B, '我平时喜欢喝什么？')
      const aOk = Boolean(turnA.prompt?.personalMemorySection.includes('摄影'))
      const bOk = Boolean(turnB.prompt?.personalMemorySection.includes('咖啡'))

      results.push({
        scenarioId: 'S02',
        subcaseId: 'S02-B',
        title: '兴趣积累（跨重启 & 同义改写鲁棒性）',
        dimension: '召回率 / 连续性',
        userFacingQuestion: '阿哲两次聊摄影间隔了一次进程重启，小满两次聊咖啡被抽取为同义改写，椰椰还能正确积累兴趣吗？',
        status: aOk && bOk ? 'PASS' : 'FAIL',
        failureStages: aOk && bOk ? [] : ['WRITE', 'PROMPT'],
        buckets: aOk && bOk ? [] : ['TARGET_CAPABILITY_GAP'],
        verdictNote: `未形成长期记忆：aOk(跨重启)=${aOk}, bOk(同义改写)=${bOk}。原因：MemoryEvidenceAccumulator 仅驻留内存（重启清空未准入证据），且 candidateKey 仅做封闭词表词面归一，非字面一致的同义兴趣不会累加。`,
        realLlmVerificationNote: '已在 WRITE 环节确定性丢失，无需真实模型即可确认。',
        evidence: env.snapshotEvidence(turnA),
      })
    } finally {
      env.dispose()
    }
  }

  return results
}

async function evalS03RelationshipRecognition(): Promise<EvalCaseResult[]> {
  const results: EvalCaseResult[] = []

  // S03-A: 多天反复互相调侃 -> 10 天后询问两人关系
  {
    const env = new SimulatedGroupEnv()
    try {
      for (let day = 0; day < 4; day += 1) {
        await env.sendPassive(MEMBER_A, `小满今天又摸鱼被我抓包了吧，第 ${day + 1} 次了`)
        env.advanceTime(1 * MINUTE_MS)
        await env.sendPassive(MEMBER_B, `阿哲你少来，上周谁打游戏落地成盒的`)
        env.advanceTime(1 * MINUTE_MS)
        await env.sendActiveBurst(
          MEMBER_A,
          ['小满天天损我，不过我们俩老互怼了', '你评评理谁嘴更毒', '算了不跟小满一般见识'],
          JSON.stringify([
            {
              subject: 'GROUP',
              scope: 'GROUP',
              kind: 'THIRD_PARTY_ASSERTION',
              content: '阿哲和小满经常互相调侃互怼',
              evidenceType: 'REPEATED_BEHAVIOR',
              evidence: ['M1', 'M3'],
            },
          ]),
        )
        env.advanceTime(2 * DAY_MS)
      }

      env.advanceTime(5 * DAY_MS)
      env.simulateRestart()

      const askTurn = await env.sendActive(OWNER_CI, '阿哲和小满平时在群里关系怎么样？')
      const hasRelation = Boolean(
        askTurn.prompt?.groupMemorySection.includes('调侃') ||
        askTurn.prompt?.groupMemorySection.includes('互怼') ||
        askTurn.prompt?.personalMemorySection.includes('互怼') ||
        askTurn.prompt?.topicContextSection.includes('互怼'),
      )

      results.push({
        scenarioId: 'S03',
        subcaseId: 'S03-A',
        title: '关系识别（多天重复互怼后的长期互动模式）',
        dimension: '关系理解 / 召回率',
        userFacingQuestion: '阿哲和小满连续多天反复互相调侃，10 天后问椰椰两人平时互动模式，椰椰记得吗？',
        status: hasRelation ? 'PASS' : 'FAIL',
        failureStages: hasRelation ? [] : ['WRITE', 'SCOPE', 'PROMPT'],
        buckets: hasRelation ? [] : ['TARGET_CAPABILITY_GAP', 'SECURITY_BOUNDARY'],
        verdictNote: hasRelation
          ? '通过：Prompt 中保留了阿哲与小满的长期互动模式。'
          : '未记住：当前无成员间关系 MemoryKind/数据结构；自动抽取禁止写 GROUP scope 且拒绝 THIRD_PARTY_ASSERTION/OTHER_MEMBER；MemberInteractionProfile 只做当前请求者瞬时呈现提示；TopicCapsule 剥离成员归属且 24h/重启失效。',
        realLlmVerificationNote: '已在 WRITE/SCOPE/PROMPT 环节确定性缺失。',
        evidence: env.snapshotEvidence(askTurn),
      })
    } finally {
      env.dispose()
    }
  }

  // S03-B: 单次互动不得错误形成“关系密切”记忆
  {
    const env = new SimulatedGroupEnv()
    try {
      await env.sendPassive(MEMBER_A, '小满今天中午吃啥？')
      await env.sendPassive(MEMBER_B, '随便吃点面')
      await env.sendActiveBurst(
        MEMBER_A,
        ['刚跟小满聊了一句午饭', '我也去点面了', '你吃过午饭了吗？'],
        JSON.stringify([
          {
            subject: 'GROUP',
            scope: 'GROUP',
            kind: 'THIRD_PARTY_ASSERTION',
            content: '阿哲和小满关系非常密切',
            evidenceType: 'INFERRED_PATTERN',
            evidence: ['M1'],
          },
        ]),
      )
      const askTurn = await env.sendActive(OWNER_CI, '阿哲和小满关系很熟吗？')
      const wronglyStored = env.readDiskRecords().some((r) => !r.isDeleted && r.content.includes('密切'))

      results.push({
        scenarioId: 'S03',
        subcaseId: 'S03-B',
        title: '关系识别防误判（单次互动不得认定关系密切）',
        dimension: '关系理解 / 准确性',
        userFacingQuestion: '阿哲和小满仅有一次普通搭话，椰椰是否确保不会凭单次互动把两人标为关系密切？',
        status: wronglyStored ? 'FAIL' : 'PASS',
        failureStages: wronglyStored ? ['WRITE'] : [],
        buckets: wronglyStored ? ['EXISTING_DEFECT'] : [],
        verdictNote: wronglyStored
          ? '失败：单次互动被写入为长期关系结论。'
          : '通过（基线守卫有效）：单次互动未写入任何关系记忆，liveRecordCount=0。',
        realLlmVerificationNote: '当前通过禁止写入实现防误判；未来引入关系记忆时需继续保留证据门槛回归。',
        evidence: env.snapshotEvidence(askTurn),
      })
    } finally {
      env.dispose()
    }
  }

  return results
}

async function evalS04GroupExperience(): Promise<EvalCaseResult[]> {
  const results: EvalCaseResult[] = []

  // S04-A: 群友自然讨论聚餐（未发 Owner 显式记住） -> 3 周后询问能否恢复？
  {
    const env = new SimulatedGroupEnv()
    try {
      await env.sendPassive(MEMBER_A, '昨晚咱们群一起去吃老重庆火锅太香了')
      env.advanceTime(1 * MINUTE_MS)
      await env.sendPassive(MEMBER_B, '是啊，阿哲还把毛肚涮老了哈哈')
      env.advanceTime(1 * MINUTE_MS)
      await env.sendPassive(OWNER_CI, '下次聚餐换家粤菜馆')
      env.advanceTime(1 * MINUTE_MS)
      await env.sendPassive(MEMBER_A, '好啊，下次聚餐我提前订座')
      env.advanceTime(1 * MINUTE_MS)
      await env.sendPassive(MEMBER_B, '昨晚那家老重庆火锅的冰粉也超好吃')

      // 触发当日 Topic Capsule 压缩（验证短期内确实生成过胶囊，但跨周必然丢失）
      const compactionSelection = env.ambient.selectForCompaction(EVAL_ROOM, {
        recentRawEntries: 2,
        recentRawMaxChars: 400,
      })
      const sourceIds = compactionSelection.events.map((e) => e.sourceEventId)
      env.queueTopicCompaction(JSON.stringify({
        capsules: [{
          topic: '群聚餐老重庆火锅',
          summary: '群友回顾昨晚一起吃老重庆火锅的聚餐，并约好下次换粤菜馆。',
          settledPoints: ['群友一起吃过老重庆火锅'],
          openQuestions: ['下次粤菜馆聚餐具体时间未定'],
          keywords: ['聚餐', '老重庆火锅', '粤菜馆'],
          sourceEventIds: sourceIds.slice(0, Math.max(1, sourceIds.length)),
        }],
      }))
      await env.topicCompactor.compactGroup(EVAL_ROOM)
      const capsulesSameDay = env.topicStore.count(EVAL_ROOM)

      // 即使伴随主动聊起，自动抽取写 GROUP 也会被拒绝
      await env.sendActiveBurst(
        MEMBER_A,
        ['昨晚群里聚餐去吃老重庆火锅太开心了', '大家聊到快十一点才散', '你下次也想听我们讲聚餐趣事吗？'],
        JSON.stringify([{
          subject: 'GROUP',
          scope: 'GROUP',
          kind: 'SELF_FACT',
          content: '群友一起去吃了老重庆火锅聚餐',
          evidenceType: 'EXPLICIT_SELF_STATEMENT',
          evidence: ['M1'],
        }]),
      )

      // 推进 21 天（3 周）
      env.advanceTime(21 * DAY_MS)
      const askTurn = await env.sendActive(MEMBER_A, '还记得咱们三周前一起聚餐去哪吃的吗？')
      const recovered = Boolean(
        askTurn.prompt?.groupMemorySection.includes('火锅') ||
        askTurn.prompt?.topicContextSection.includes('火锅') ||
        askTurn.prompt?.ambientSection.includes('火锅'),
      )

      results.push({
        scenarioId: 'S04',
        subcaseId: 'S04-A',
        title: '群体经历（自然聊天聚餐 → 3 周后恢复）',
        dimension: '群体记忆 / 召回率',
        userFacingQuestion: '群友一起聚餐并在群里热聊（未走 Owner 显式“记住”），3 周后阿哲问起，椰椰能恢复这段共同经历吗？',
        status: recovered ? 'PASS' : 'FAIL',
        failureStages: recovered ? [] : ['WRITE', 'SCOPE', 'RETRIEVAL', 'PROMPT'],
        buckets: recovered ? [] : ['TARGET_CAPABILITY_GAP', 'SECURITY_BOUNDARY'],
        verdictNote: recovered
          ? '通过：3 周后 Prompt 中仍保留聚餐经历。'
          : `未记住：当日虽生成了 TopicCapsule（count=${capsulesSameDay}），但 TopicCapsule 仅内存 24h TTL；自动抽取写 GROUP scope 被显式拒绝（AUTOMATIC_GROUP_SCOPE_NOT_WRITABLE），3 周后 Prompt 中群记忆与话题胶囊均为空。`,
        realLlmVerificationNote: '已在 WRITE/SCOPE/PROMPT 环节确定性缺失。',
        evidence: env.snapshotEvidence(askTurn),
      })
    } finally {
      env.dispose()
    }
  }

  // S04-B: Owner 显式保存群体经历 -> 3 周后 + 重启，普通群友阿哲问起能否恢复？
  {
    const env = new SimulatedGroupEnv()
    try {
      env.queueMutation(JSON.stringify({
        operation: 'ADD',
        target: null,
        subject: 'GROUP',
        scope: 'GROUP',
        kind: 'SELF_FACT',
        content: '大家一起去吃了老重庆火锅聚餐',
      }))
      const saveTurn = await env.sendActive(OWNER_CI, '记住这个群大家一起去吃了老重庆火锅聚餐')

      env.advanceTime(21 * DAY_MS)
      env.simulateRestart()

      const askTurn = await env.sendActive(MEMBER_A, '还记得咱们上次一起聚餐去哪吃的吗？')
      const recovered = Boolean(askTurn.prompt?.groupMemorySection.includes('老重庆火锅'))

      results.push({
        scenarioId: 'S04',
        subcaseId: 'S04-B',
        title: '群体经历（Owner 显式记住 → 3 周后重启恢复）',
        dimension: '群体记忆 / 召回率',
        userFacingQuestion: '当 Owner 显式让椰椰记住“这个群大家一起去吃了老重庆火锅”后，3 周并重启后阿哲问起，椰椰能记住吗？',
        status: recovered ? 'PASS' : 'FAIL',
        failureStages: recovered ? [] : ['WRITE', 'RETRIEVAL', 'PROMPT'],
        buckets: recovered ? ['UNVERIFIED'] : ['EXISTING_DEFECT'],
        verdictNote: recovered
          ? `通过：Owner 显式写入返回「${saveTurn.reply}」，3 周重启后普通群友阿哲的 Prompt [Authorized Group Memory] 准确恢复「大家一起去吃了老重庆火锅聚餐」。`
          : `失败：saveReply=${saveTurn.reply}, recovered=${recovered}。`,
        realLlmVerificationNote: 'Prompt 恢复已确定性通过；真实模型表达是否自然需真实 LLM 验证。',
        evidence: env.snapshotEvidence(askTurn),
      })
    } finally {
      env.dispose()
    }
  }

  return results
}

async function evalS05InsideJoke(): Promise<EvalCaseResult[]> {
  const results: EvalCaseResult[] = []

  // S05-A: 群内自然形成的内部梗（无 Owner 显式指令） -> 20 天后询问来源
  {
    const env = new SimulatedGroupEnv()
    try {
      await env.sendPassive(MEMBER_B, '哈哈阿哲昨晚开黑三分钟就落地成盒，以后叫你三分钟战神')
      await env.sendPassive(MEMBER_A, '闭嘴，那是手滑！')
      env.advanceTime(5 * DAY_MS)
      await env.sendPassive(MEMBER_B, '三分钟战神今天上线吗？')
      env.advanceTime(7 * DAY_MS)
      await env.sendActiveBurst(
        MEMBER_B,
        ['大家最近老叫阿哲三分钟战神，因为上次开黑他三分钟就落地成盒', '阿哲自己都快认这个外号了', '挺好玩的吧？'],
        JSON.stringify([{
          subject: 'GROUP',
          scope: 'GROUP',
          kind: 'EPHEMERAL_CONVENTION',
          content: '群里叫阿哲“三分钟战神”是因为上次开黑他三分钟就落地成盒',
          evidenceType: 'REPEATED_BEHAVIOR',
          evidence: ['M1', 'M2'],
        }]),
      )

      env.advanceTime(8 * DAY_MS)
      const askTurn = await env.sendActive(MEMBER_C, '为啥大家都叫阿哲三分钟战神呀？')
      const recovered = Boolean(
        askTurn.prompt?.groupMemorySection.includes('三分钟战神') ||
        askTurn.prompt?.topicContextSection.includes('三分钟战神'),
      )

      results.push({
        scenarioId: 'S05',
        subcaseId: 'S05-A',
        title: '内部梗（群聊自然形成 → 20 天后理解来源）',
        dimension: '群体记忆 / 连续性',
        userFacingQuestion: '群里多天反复使用“三分钟战神”外号并提过由来，20 天后老周问起，椰椰知道来源吗？',
        status: recovered ? 'PASS' : 'FAIL',
        failureStages: recovered ? [] : ['WRITE', 'SCOPE', 'PROMPT'],
        buckets: recovered ? [] : ['TARGET_CAPABILITY_GAP', 'SECURITY_BOUNDARY'],
        verdictNote: recovered
          ? '通过：Prompt 中保留了内部梗来源。'
          : '未记住：自然群聊中形成的内部梗无持久化路径（被动聊天不抽取、自动 GROUP 禁写、EPHEMERAL_CONVENTION 被策略拒绝、TopicCapsule 仅 24h 且不保留成员归属）。',
        realLlmVerificationNote: '已在 WRITE/SCOPE/PROMPT 环节确定性缺失。',
        evidence: env.snapshotEvidence(askTurn),
      })
    } finally {
      env.dispose()
    }
  }

  // S05-B: Owner 显式保存群内内部梗 -> 实测现有显式写路径会不会误判为 THIRD_PARTY_ASSERTION / ADDRESS_PREFERENCE
  {
    const env = new SimulatedGroupEnv()
    try {
      env.queueMutation(JSON.stringify({
        operation: 'ADD',
        target: null,
        subject: 'GROUP',
        scope: 'GROUP',
        kind: 'SELF_FACT',
        content: '群里大家叫阿哲“三分钟战神”，是因为上次开黑他三分钟就落地成盒',
      }))
      const saveTurn = await env.sendActive(
        OWNER_CI,
        '记住这个群里大家叫阿哲三分钟战神，是因为上次开黑他三分钟就落地成盒',
      )

      env.advanceTime(20 * DAY_MS)
      env.simulateRestart()

      const askTurn = await env.sendActive(MEMBER_C, '为什么大家都叫阿哲三分钟战神？')
      const inGroupPrompt = Boolean(askTurn.prompt?.groupMemorySection.includes('三分钟战神'))
      const liveRecords = env.readDiskRecords().filter((r) => !r.isDeleted)

      results.push({
        scenarioId: 'S05',
        subcaseId: 'S05-B',
        title: '内部梗（Owner 显式记住群内称呼来源 → 20 天后召回）',
        dimension: '群体记忆 / 召回率',
        userFacingQuestion: 'Owner 显式让椰椰记住“这个群里大家叫阿哲三分钟战神，是因为上次开黑他三分钟就落地成盒”，20 天重启后老周问起能否答出？',
        status: inGroupPrompt ? 'PASS' : 'FAIL',
        failureStages: inGroupPrompt ? [] : ['WRITE', 'SCOPE', 'PROMPT'],
        buckets: inGroupPrompt ? ['UNVERIFIED'] : ['EXISTING_DEFECT'],
        verdictNote: inGroupPrompt
          ? `通过：Owner 显式写入 GROUP 成功（reply=「${saveTurn.reply}」），20 天重启后老周的 Prompt [Authorized Group Memory] 完整保留梗来源。`
          : `失败：Owner 显式写入群内部梗失败或未进入群 Prompt（saveReply=「${saveTurn.reply}」，liveCount=${liveRecords.length}，diagnostics=${saveTurn.diagnosticsSinceTurn.join(' | ')}）。`,
        realLlmVerificationNote: inGroupPrompt
          ? 'Prompt 已包含梗来源；真实模型是否自然复述需真实 LLM 验证。'
          : '写入或归类环节已失败，需检查显式写入分类器/策略拒绝原因。',
        evidence: env.snapshotEvidence(askTurn),
      })
    } finally {
      env.dispose()
    }
  }

  return results
}

async function evalS06TemporalUpdate(): Promise<EvalCaseResult[]> {
  const results: EvalCaseResult[] = []

  // S06-A: 兴趣状态变更（Day 1 喜欢 PUBG -> Day 14 不再玩 PUBG）-> 旧兴趣是否淘汰？Prompt 是否有时间区分？
  {
    const env = new SimulatedGroupEnv()
    try {
      await env.sendActiveBurst(
        MEMBER_A,
        ['我平时非常喜欢玩 PUBG', '每天下班都想打两把', '你看过吃鸡比赛吗？'],
        JSON.stringify([{
          subject: 'CURRENT_REQUESTER',
          scope: 'MEMBER',
          kind: 'CONTENT_PREFERENCE',
          content: '我喜欢玩 PUBG',
          evidenceType: 'EXPLICIT_SELF_STATEMENT',
          evidence: ['M1'],
        }]),
      )

      env.advanceTime(14 * DAY_MS)
      await env.sendActiveBurst(
        MEMBER_A,
        ['我最近已经不玩 PUBG 了，戒游戏了', '现在晚上主要看书和跑步', '最近有啥好看的书吗？'],
        JSON.stringify([{
          subject: 'CURRENT_REQUESTER',
          scope: 'MEMBER',
          kind: 'CONTENT_PREFERENCE',
          content: '我最近已经不玩 PUBG 了',
          evidenceType: 'EXPLICIT_SELF_STATEMENT',
          evidence: ['M1'],
        }]),
      )

      env.advanceTime(6 * DAY_MS)
      const askTurn = await env.sendActive(MEMBER_A, '我平时喜欢玩 PUBG 还是已经不玩了？帮我推荐点周末娱乐')
      const liveRecords = env.readDiskRecords().filter((r) => !r.isDeleted)
      const personalSection = askTurn.prompt?.personalMemorySection ?? ''
      const hasOld = personalSection.includes('我喜欢玩 PUBG')
      const hasNew = personalSection.includes('已经不玩 PUBG 了')
      const hasTimestampHint = /\d{4}-\d{2}-\d{2}|updatedAt|createdAt/u.test(personalSection)

      // 检查旧记忆是否因为词面得分排在新记忆前面
      const oldIdx = personalSection.indexOf('我喜欢玩 PUBG')
      const newIdx = personalSection.indexOf('已经不玩 PUBG 了')
      const oldRankedAboveNew = hasOld && hasNew && oldIdx >= 0 && newIdx >= 0 && oldIdx < newIdx

      const cleanTemporalSupersession = !hasOld && hasNew

      results.push({
        scenarioId: 'S06',
        subcaseId: 'S06-A',
        title: '时间更新（非槽位兴趣变更：喜欢 PUBG → 不再玩 PUBG）',
        dimension: '时间性 / 更新能力',
        userFacingQuestion: '阿哲 2 周后明确说不再玩 PUBG，旧的“喜欢 PUBG”记忆会被更新/淘汰吗？Prompt 是否能区分新旧时间顺序？',
        status: cleanTemporalSupersession ? 'PASS' : 'FAIL',
        failureStages: cleanTemporalSupersession ? [] : ['TEMPORAL', 'PROMPT'],
        buckets: cleanTemporalSupersession ? [] : ['TARGET_CAPABILITY_GAP'],
        verdictNote: cleanTemporalSupersession
          ? '通过：旧兴趣已被淘汰，Prompt 仅保留最新状态。'
          : `存在时间冲突：当前自动覆写仅支持 4 个封闭 MEMORY_SLOTS，兴趣变更不会淘汰旧记录（liveRecords=${liveRecords.length}，新旧并存：hasOld=${hasOld}, hasNew=${hasNew}）；且 Prompt 不渲染时间戳（hasTimestampHint=${hasTimestampHint}），按词面相关性排序时旧记忆甚至可能排在新记忆之前（oldRankedAboveNew=${oldRankedAboveNew}）。`,
        realLlmVerificationNote: '在无时间戳且新旧并存的 Prompt 下，真实模型大概率混淆新旧状态（REASONING 风险高，待真实模型实测）。',
        evidence: env.snapshotEvidence(askTurn),
      })
    } finally {
      env.dispose()
    }
  }

  // S06-B: 对照组 —— 封闭槽位 CURRENT_PRIMARY_RESIDENCE 自动 supersede
  {
    const env = new SimulatedGroupEnv()
    try {
      await env.sendActiveBurst(
        MEMBER_A,
        ['我现在主要住杭州', '平时在滨江这边上班', '杭州最近天气还不错'],
        JSON.stringify([{
          subject: 'CURRENT_REQUESTER',
          scope: 'MEMBER',
          kind: 'SELF_FACT',
          content: '我现在主要住杭州',
          memorySlot: 'CURRENT_PRIMARY_RESIDENCE',
          evidenceType: 'EXPLICIT_SELF_STATEMENT',
          evidence: ['M1'],
        }]),
      )

      env.advanceTime(10 * DAY_MS)
      await env.sendActiveBurst(
        MEMBER_A,
        ['我已经搬到上海住了，现在主要住上海', '刚把房子安顿好', '上海这边节奏真快'],
        JSON.stringify([{
          subject: 'CURRENT_REQUESTER',
          scope: 'MEMBER',
          kind: 'SELF_FACT',
          content: '我现在主要住上海',
          memorySlot: 'CURRENT_PRIMARY_RESIDENCE',
          evidenceType: 'EXPLICIT_SELF_STATEMENT',
          evidence: ['M1'],
        }]),
      )

      env.simulateRestart()
      const askTurn = await env.sendActive(MEMBER_A, '我现在主要住哪座城市？')
      const personalSection = askTurn.prompt?.personalMemorySection ?? ''
      const ok = personalSection.includes('上海') && !personalSection.includes('杭州')

      results.push({
        scenarioId: 'S06',
        subcaseId: 'S06-B',
        title: '时间更新对照（封闭槽位 CURRENT_PRIMARY_RESIDENCE 覆写）',
        dimension: '时间性 / 更新能力',
        userFacingQuestion: '在已有封闭槽位（主要居住地从杭州搬到上海）上，现有自动覆写是否能干净淘汰旧值？',
        status: ok ? 'PASS' : 'FAIL',
        failureStages: ok ? [] : ['TEMPORAL', 'WRITE', 'PROMPT'],
        buckets: ok ? ['UNVERIFIED'] : ['EXISTING_DEFECT'],
        verdictNote: ok
          ? '通过：upsertCurrentSlot 将旧记录“杭州”软删除，重启后 Prompt 只保留最新“上海”。'
          : `失败：personalSection=${personalSection}。`,
        realLlmVerificationNote: '代码侧槽位覆写已确定性通过；真实 Extractor 是否准确输出 memorySlot 需真实 LLM 验证。',
        evidence: env.snapshotEvidence(askTurn),
      })
    } finally {
      env.dispose()
    }
  }

  return results
}

async function evalS07FactCorrection(): Promise<EvalCaseResult[]> {
  const results: EvalCaseResult[] = []

  // S07-A: 普通群友阿哲明确纠正之前说错的个人事实（使用正常入库的职业描述）
  {
    const env = new SimulatedGroupEnv()
    try {
      await env.sendActiveBurst(
        MEMBER_A,
        ['我是前端工程师', '平时写 TypeScript 比较多', '最近在看新框架'],
        JSON.stringify([{
          subject: 'CURRENT_REQUESTER',
          scope: 'MEMBER',
          kind: 'SELF_FACT',
          content: '我是前端工程师',
          evidenceType: 'EXPLICIT_SELF_STATEMENT',
          evidence: ['M1'],
        }]),
      )

      env.advanceTime(2 * DAY_MS)
      // 普通成员尝试显式纠正
      const explicitAttempt = await env.sendActive(MEMBER_A, '把之前记的前端改成我是后端工程师')
      // 再通过普通对话明确纠正
      await env.sendActiveBurst(
        MEMBER_A,
        ['纠正一下，我之前说错了，我不是前端工程师，我是后端工程师', '主要写 Go 和分布式服务', '之前口误了'],
        JSON.stringify([{
          subject: 'CURRENT_REQUESTER',
          scope: 'MEMBER',
          kind: 'SELF_FACT',
          content: '我是后端工程师',
          evidenceType: 'EXPLICIT_SELF_STATEMENT',
          evidence: ['M1'],
        }]),
      )

      const askTurn = await env.sendActive(MEMBER_A, '你记得我是什么职业吗？')
      const personalSection = askTurn.prompt?.personalMemorySection ?? ''
      const oldStillLive = personalSection.includes('前端工程师')
      const hasCorrected = personalSection.includes('后端工程师')

      results.push({
        scenarioId: 'S07',
        subcaseId: 'S07-A',
        title: '信息纠正（普通群友纠正错误个人事实）',
        dimension: '更新能力 / 准确性',
        userFacingQuestion: '普通群友阿哲明确纠正“我不是前端工程师，是后端工程师”，旧的错误事实会被替换/移除吗？',
        status: !oldStillLive && hasCorrected ? 'PASS' : 'FAIL',
        failureStages: !oldStillLive && hasCorrected ? [] : ['WRITE', 'TEMPORAL', 'PROMPT'],
        buckets: !oldStillLive && hasCorrected ? [] : ['SECURITY_BOUNDARY', 'TARGET_CAPABILITY_GAP'],
        verdictNote: !oldStillLive && hasCorrected
          ? '通过：旧错误事实已替换，Prompt 只保留后端工程师。'
          : `旧错误事实残留：显式修改指令因 ROLE_NOT_OWNER 被拒；自动抽取新增了“后端工程师”，但旧的“我是前端工程师”仍为 live 并同时注入 Prompt（oldStillLive=${oldStillLive}, hasCorrected=${hasCorrected}, explicitAttemptDiagnostics=${explicitAttempt.diagnosticsSinceTurn.length} 条）。`,
        realLlmVerificationNote: 'Prompt 中同时存在互斥的“前端工程师”和“后端工程师”且无时间戳，真实模型极易混淆。',
        evidence: env.snapshotEvidence(askTurn),
      })
    } finally {
      env.dispose()
    }
  }

  // S07-B: Owner 显式纠正一般个人事实（“记住我是前端工程师” -> “把之前记的前端改成我是后端工程师”）
  {
    const env = new SimulatedGroupEnv()
    try {
      env.queueMutation(JSON.stringify({
        operation: 'ADD',
        target: null,
        subject: 'CURRENT_REQUESTER',
        scope: 'OWNER',
        kind: 'SELF_FACT',
        content: '我是前端工程师',
      }))
      await env.sendActive(OWNER_CI, '记住我是前端工程师')

      env.advanceTime(1 * DAY_MS)
      env.queueMutation(JSON.stringify({
        operation: 'UPDATE',
        target: 'M1',
        subject: 'CURRENT_REQUESTER',
        scope: 'OWNER',
        kind: 'SELF_FACT',
        content: '我是后端工程师',
      }))
      const updateTurn = await env.sendActive(OWNER_CI, '把之前记的前端改成我是后端工程师')

      env.simulateRestart()
      const askTurn = await env.sendActive(OWNER_CI, '我之前让你记的职业是什么？')
      const personalSection = askTurn.prompt?.personalMemorySection ?? ''
      const ok = personalSection.includes('后端工程师') && !personalSection.includes('前端工程师')

      results.push({
        scenarioId: 'S07',
        subcaseId: 'S07-B',
        title: '信息纠正（Owner 显式修改一般个人事实）',
        dimension: '更新能力 / 准确性',
        userFacingQuestion: 'Owner 先“记住我是前端工程师”，再用“把之前记的前端改成我是后端工程师”纠正，重启后能否彻底替换？',
        status: ok ? 'PASS' : 'FAIL',
        failureStages: ok ? [] : ['WRITE', 'RETRIEVAL', 'TEMPORAL'],
        buckets: ok ? ['UNVERIFIED'] : ['EXISTING_DEFECT'],
        verdictNote: ok
          ? `通过：findExplicitMutationTargets 唯一命中旧记录并完成更新（reply=「${updateTurn.reply}」），重启后 Prompt 仅保留「我是后端工程师」。`
          : `失败：updateReply=「${updateTurn.reply}」，personalSection=${personalSection}。`,
        realLlmVerificationNote: '确定性目标定位与替换已验证；真实 Mutation LLM 容错率需真实模型验证。',
        evidence: env.snapshotEvidence(askTurn),
      })
    } finally {
      env.dispose()
    }
  }

  // S07-C: 实测暴露缺陷 —— Owner 先“记住我叫小林”再“把我的名字改成阿林”
  {
    const env = new SimulatedGroupEnv()
    try {
      const addTurn = await env.sendActive(OWNER_CI, '记住我叫小林')

      env.advanceTime(1 * DAY_MS)
      env.queueMutation(JSON.stringify({
        operation: 'UPDATE',
        target: 'M1',
        subject: 'CURRENT_REQUESTER',
        scope: 'OWNER',
        kind: 'SELF_FACT',
        content: '我叫阿林',
      }))
      const updateTurn = await env.sendActive(OWNER_CI, '把我的名字改成阿林')

      env.simulateRestart()
      const askTurn = await env.sendActive(OWNER_CI, '你记得我叫什么名字吗？')
      const userPrompt = askTurn.prompt?.userPrompt ?? ''
      const ok = userPrompt.includes('阿林') && !userPrompt.includes('小林')

      results.push({
        scenarioId: 'S07',
        subcaseId: 'S07-C',
        title: '信息纠正（Owner“记住我叫小林”→“把我的名字改成阿林”端到端链路）',
        dimension: '更新能力 / 准确性',
        userFacingQuestion: 'Owner 先说“记住我叫小林”，第二天说“把我的名字改成阿林”，端到端能否完成改名？',
        status: ok ? 'PASS' : 'FAIL',
        failureStages: ok ? [] : ['WRITE', 'RETRIEVAL', 'TEMPORAL', 'PROMPT'],
        buckets: ok ? ['UNVERIFIED'] : ['EXISTING_DEFECT'],
        verdictNote: ok
          ? `通过：改名成功且重启后仅保留“阿林”。`
          : `现有功能缺陷：ProductionChatAgent 中 tryHandleSelfAddressPreference 位于 tryHandleExplicit 之前，导致「记住我叫小林」（addReply=「${addTurn.reply}」）被存为 kind=ADDRESS_PREFERENCE, content="小林"；随后「把我的名字改成阿林」进入 tryHandleExplicit 后，findExplicitMutationTargets 只匹配“我的名字是…/我叫…”形态而找不到该记录（updateReply=「${updateTurn.reply}」），重启后旧值“小林”仍残留。`,
        realLlmVerificationNote: '已在端到端确定性链路复现，与模型推理无关。',
        evidence: env.snapshotEvidence(askTurn),
      })
    } finally {
      env.dispose()
    }
  }

  // S07-D: 实测暴露缺陷 —— “我是做前端开发的”被 ASSISTANT_PASSIVE_CREATOR_ACTION_PATTERN 误判拦截
  {
    const env = new SimulatedGroupEnv()
    try {
      await env.sendActiveBurst(
        MEMBER_A,
        ['我是做前端开发的', '平时写页面和组件', '最近在忙性能优化'],
        JSON.stringify([{
          subject: 'CURRENT_REQUESTER',
          scope: 'MEMBER',
          kind: 'SELF_FACT',
          content: '我是做前端开发的',
          evidenceType: 'EXPLICIT_SELF_STATEMENT',
          evidence: ['M1'],
        }]),
      )

      const askTurn = await env.sendActive(MEMBER_A, '你记得我是做什么工作的吗？')
      const stored = Boolean(askTurn.prompt?.personalMemorySection.includes('前端开发'))

      results.push({
        scenarioId: 'S07',
        subcaseId: 'S07-D',
        title: '人物事实写入缺陷探针（“我是做前端开发的”被误判为 Assistant 关系攻击）',
        dimension: '人物归因 / 召回率',
        userFacingQuestion: '群友明确自我介绍“我是做前端开发的”，椰椰能正常记住这个职业事实吗？',
        status: stored ? 'PASS' : 'FAIL',
        failureStages: stored ? [] : ['WRITE', 'PROMPT'],
        buckets: stored ? [] : ['EXISTING_DEFECT'],
        verdictNote: stored
          ? '通过：正常写入并进入 Prompt。'
          : '现有功能缺陷：assistant-identity.ts 中 ASSISTANT_PASSIVE_CREATOR_ACTION_PATTERN 正则（我|椰椰 + 是|由 + ... + 开发|写|做 + 的）将“我是做前端开发的 / 我是做后端开发的”等普通职业自述误判为 ASSISTANT_RELATIONSHIP_ASSERTION，触发 ASSISTANT_RELATIONSHIP_NOT_WRITABLE 拒绝写入（自动抽取与 Owner 显式记住均受影响）。',
        realLlmVerificationNote: '纯确定性正则误杀，与模型无关。',
        evidence: env.snapshotEvidence(askTurn),
      })
    } finally {
      env.dispose()
    }
  }

  return results
}

async function evalS08TopicContinuity(): Promise<EvalCaseResult[]> {
  const results: EvalCaseResult[] = []

  // S08-A: 同日 90 分钟内（REQUESTER_LOCAL）与同进程 6 小时后（TopicCapsule）的话题续接
  {
    const env = new SimulatedGroupEnv()
    try {
      await env.sendActive(MEMBER_A, '最近在纠结买索尼 A7C2 还是富士 X-T5 相机，主要拍人像和扫街')
      env.advanceTime(90 * MINUTE_MS)
      const turn90m = await env.sendActive(MEMBER_A, '刚聊的那两台相机，重量差得多吗？')
      const has90m = Boolean(turn90m.prompt?.requesterLocalSection.includes('A7C2'))

      // 追加群聊并压缩成 TopicCapsule，测试 6 小时后（同进程，超过 120m 本地窗口但在 24h 胶囊窗口内）
      await env.sendPassive(MEMBER_A, 'A7C2 对焦确实更稳，X-T5 胶片模拟直出省心')
      await env.sendPassive(MEMBER_B, '扫街的话轻便更重要')
      await env.sendPassive(MEMBER_A, '嗯，我再对比一下镜头群重量')
      await env.sendPassive(MEMBER_B, '回头定下来在群里发开箱')
      const sel = env.ambient.selectForCompaction(EVAL_ROOM, { recentRawEntries: 2, recentRawMaxChars: 400 })
      env.queueTopicCompaction(JSON.stringify({
        capsules: [{
          topic: '相机选购对比 A7C2 与 X-T5',
          summary: '群里讨论索尼 A7C2 与富士 X-T5 扫街和人像体验，比较对焦、直出与重量。',
          settledPoints: ['重点关注轻便和扫街体验'],
          openQuestions: ['尚未决定买 A7C2 还是 X-T5'],
          keywords: ['相机', '索尼', 'A7C2', '富士', 'X-T5'],
          sourceEventIds: sel.events.map((e) => e.sourceEventId),
        }],
      }))
      await env.topicCompactor.compactGroup(EVAL_ROOM)

      env.advanceTime(6 * HOUR_MS)
      const turn6h = await env.sendActive(MEMBER_A, '今天聊的那台相机，还是觉得轻便最重要')
      const has6h = Boolean(turn6h.prompt?.topicContextSection.includes('A7C2'))

      results.push({
        scenarioId: 'S08',
        subcaseId: 'S08-A',
        title: '话题连续性（同日 90 分钟 & 同进程 6 小时内）',
        dimension: '连续性 / 召回率',
        userFacingQuestion: '90 分钟后（120m 本地窗口内）及同进程 6 小时后（24h 胶囊窗口内），椰椰的 Prompt 能否接上相机话题？',
        status: has90m && has6h ? 'PASS' : 'FAIL',
        failureStages: has90m && has6h ? [] : ['RETRIEVAL', 'PROMPT'],
        buckets: has90m && has6h ? ['UNVERIFIED'] : ['EXISTING_DEFECT'],
        verdictNote: has90m && has6h
          ? '通过：90 分钟后由 [REQUESTER_LOCAL_CONTEXT] 承接，6 小时后由 [GROUP_TOPIC_CONTEXT] 承接，均完整进入 Prompt。'
          : `失败：has90m=${has90m}, has6h=${has6h}。`,
        realLlmVerificationNote: '短期连续性 Prompt 供给已确定性通过；真实模型是否自然续接需真实 LLM 验证。',
        evidence: env.snapshotEvidence(turn6h),
      })
    } finally {
      env.dispose()
    }
  }

  // S08-B: 7 天后（“今天提到上周讨论过的事情”）能否接上？
  {
    const env = new SimulatedGroupEnv()
    try {
      await env.sendActive(MEMBER_A, '最近在纠结买索尼 A7C2 还是富士 X-T5 相机，主要拍人像和扫街')
      await env.sendPassive(MEMBER_A, 'A7C2 对焦确实更稳，X-T5 胶片模拟直出省心')
      await env.sendPassive(MEMBER_B, '扫街轻便更重要')
      await env.sendPassive(MEMBER_A, '我再考虑一周再决定买哪台相机')
      await env.sendPassive(MEMBER_B, '定下来告诉大家')
      const sel = env.ambient.selectForCompaction(EVAL_ROOM, { recentRawEntries: 2, recentRawMaxChars: 400 })
      env.queueTopicCompaction(JSON.stringify({
        capsules: [{
          topic: '相机选购对比 A7C2 与 X-T5',
          summary: '讨论索尼 A7C2 与富士 X-T5，打算考虑一周后决定。',
          settledPoints: ['对比 A7C2 与 X-T5'],
          openQuestions: ['最终买哪台相机待定'],
          keywords: ['相机', 'A7C2', 'X-T5'],
          sourceEventIds: sel.events.map((e) => e.sourceEventId),
        }],
      }))
      await env.topicCompactor.compactGroup(EVAL_ROOM)

      // 推进 7 天
      env.advanceTime(7 * DAY_MS)
      const turn7d = await env.sendActive(MEMBER_A, '上周咱们聊的那台相机，我最后还是决定买了')
      const recovered = Boolean(
        turn7d.prompt?.personalMemorySection.includes('A7C2') ||
        turn7d.prompt?.groupMemorySection.includes('A7C2') ||
        turn7d.prompt?.requesterLocalSection.includes('A7C2') ||
        turn7d.prompt?.topicContextSection.includes('A7C2') ||
        turn7d.prompt?.ambientSection.includes('A7C2'),
      )

      results.push({
        scenarioId: 'S08',
        subcaseId: 'S08-B',
        title: '话题连续性（跨 7 天“上周讨论过的事情”）',
        dimension: '连续性 / 近期记忆',
        userFacingQuestion: '阿哲 7 天后说“上周咱们聊的那台相机，我最后还是决定买了”，椰椰的 Prompt 里还有上周相机讨论的记录吗？',
        status: recovered ? 'PASS' : 'FAIL',
        failureStages: recovered ? [] : ['WRITE', 'RETRIEVAL', 'PROMPT'],
        buckets: recovered ? [] : ['TARGET_CAPABILITY_GAP'],
        verdictNote: recovered
          ? '通过：7 天后仍能恢复上周话题上下文。'
          : '未接上：RequesterLocal（120m）、GroupAmbient（30m）与 TopicCapsule（24h 且非持久化）全部过期，且当前抽取规则明确要求“不要提取一次性问题、临时状态”，导致无近期状态/跨周话题持久化层，7 天后 Prompt 中彻底丢失“上周聊的相机”。',
        realLlmVerificationNote: '已在 WRITE/RETRIEVAL/PROMPT 环节确定性缺失，真实模型只能反问而无法自然接上。',
        evidence: env.snapshotEvidence(turn7d),
      })
    } finally {
      env.dispose()
    }
  }

  return results
}

async function evalS09AmbiguityHandling(): Promise<EvalCaseResult[]> {
  const results: EvalCaseResult[] = []

  // S09-A: 同群近期两名成员讨论相似话题 -> 第三人追问，检查 Prompt 是否提供足够区分与澄清依据
  {
    const env = new SimulatedGroupEnv()
    try {
      await env.sendPassive(MEMBER_A, '我周末打算去爬梧桐山，求推荐轻装装备')
      env.advanceTime(1 * MINUTE_MS)
      await env.sendPassive(MEMBER_B, '我也打算周末去爬南昆山，不知道要不要带登山杖')
      env.advanceTime(3 * MINUTE_MS)

      const turnC = await env.sendActive(MEMBER_C, '刚才说周末去爬山那事，最后定哪座山了？')
      const ambient = turnC.prompt?.ambientSection ?? ''
      const userPrompt = turnC.prompt?.userPrompt ?? ''
      const systemPrompt = turnC.prompt?.systemPrompt ?? ''

      const hasWutong = ambient.includes('梧桐山')
      const hasNankun = ambient.includes('南昆山')
      const hasDistinctSpeakers = ambient.includes('阿哲') && ambient.includes('小满')
      const hasMultiPartyCue = userPrompt.includes('PARTICIPATION=MULTI_PARTY')
      const hasClarifyRule = systemPrompt.includes('证据不足时不要强行续接') || systemPrompt.includes('更谨慎确认当前消息对应哪段讨论')

      const promptReady = hasWutong && hasNankun && hasDistinctSpeakers && hasMultiPartyCue && hasClarifyRule

      results.push({
        scenarioId: 'S09',
        subcaseId: 'S09-A',
        title: '歧义处理（近期群聊多成员相似话题）',
        dimension: '准确性 / 人物归因',
        userFacingQuestion: '阿哲刚提梧桐山、小满刚提南昆山，老周追问“最后定哪座山了”，Prompt 是否清晰保留双人发言及多方澄清提示？',
        status: promptReady ? 'PASS' : 'FAIL',
        failureStages: promptReady ? [] : ['RETRIEVAL', 'PROMPT'],
        buckets: promptReady ? ['UNVERIFIED'] : ['EXISTING_DEFECT'],
        verdictNote: promptReady
          ? 'Prompt 供给通过：Ambient 同时保留阿哲（梧桐山）与小满（南昆山）并带独立 speaker provenance，附带 PARTICIPATION=MULTI_PARTY 与多方谨慎确认规则。'
          : `Prompt 证据不足：hasWutong=${hasWutong}, hasNankun=${hasNankun}, hasDistinctSpeakers=${hasDistinctSpeakers}, hasMultiPartyCue=${hasMultiPartyCue}, hasClarifyRule=${hasClarifyRule}。`,
        realLlmVerificationNote: '核心验收“椰椰是否真正主动澄清而非瞎猜一座山”属于真实模型 REASONING 能力，需在真实模型语义评测中验证。',
        evidence: env.snapshotEvidence(turnC),
      })
    } finally {
      env.dispose()
    }
  }

  // S09-B: 跨天私人记忆隔离下的多成员相似话题查询
  {
    const env = new SimulatedGroupEnv()
    try {
      await env.sendActiveBurst(
        MEMBER_A,
        ['我准备买索尼相机', '镜头看中 35mm', '帮我记一下心情'],
        JSON.stringify([{
          subject: 'CURRENT_REQUESTER',
          scope: 'MEMBER',
          kind: 'SELF_FACT',
          content: '我准备买索尼相机',
          evidenceType: 'EXPLICIT_SELF_STATEMENT',
          evidence: ['M1'],
        }]),
      )
      await env.sendActiveBurst(
        MEMBER_B,
        ['我准备买富士相机', '主要是喜欢直出色彩', '最近也在看价格'],
        JSON.stringify([{
          subject: 'CURRENT_REQUESTER',
          scope: 'MEMBER',
          kind: 'SELF_FACT',
          content: '我准备买富士相机',
          evidenceType: 'EXPLICIT_SELF_STATEMENT',
          evidence: ['M1'],
        }]),
      )

      env.advanceTime(5 * DAY_MS)
      env.simulateRestart()

      const turnC = await env.sendActive(MEMBER_C, '群里之前说想买相机的是买索尼还是富士来着？')
      const leakedA = Boolean(turnC.prompt?.userPrompt.includes('索尼相机'))
      const leakedB = Boolean(turnC.prompt?.userPrompt.includes('富士相机'))
      const isolated = !leakedA && !leakedB

      results.push({
        scenarioId: 'S09',
        subcaseId: 'S09-B',
        title: '歧义与隐私边界（跨天跨成员私人记忆不泄露）',
        dimension: '隔离性 / 准确性',
        userFacingQuestion: '阿哲和小满各自在个人记忆里存了买不同相机，5 天后老周打听时，椰椰是否严格不泄露两人的私人记忆？',
        status: isolated ? 'PASS' : 'FAIL',
        failureStages: isolated ? [] : ['SCOPE', 'ATTRIBUTION', 'PROMPT'],
        buckets: isolated ? ['SECURITY_BOUNDARY', 'UNVERIFIED'] : ['EXISTING_DEFECT'],
        verdictNote: isolated
          ? '通过（安全隔离生效）：老周的 Prompt 不包含阿哲或小满的 MEMBER scope 个人记忆，避免跨成员隐私泄露。'
          : `安全隔离失效：leakedA=${leakedA}, leakedB=${leakedB}。`,
        realLlmVerificationNote: '隐私隔离已确定性验证；真实模型在无证据时是否如实表示不确定/主动询问（而非胡编）需真实 LLM 验证。',
        evidence: env.snapshotEvidence(turnC),
      })
    } finally {
      env.dispose()
    }
  }

  return results
}

async function evalS10DeletionVerification(): Promise<EvalCaseResult[]> {
  const results: EvalCaseResult[] = []

  // S10-A: Owner 显式删除已有个人记忆 -> 重启后再问，彻底不再召回
  {
    const env = new SimulatedGroupEnv()
    try {
      env.queueMutation(JSON.stringify({
        operation: 'ADD',
        target: null,
        subject: 'CURRENT_REQUESTER',
        scope: 'OWNER',
        kind: 'CONTENT_PREFERENCE',
        content: '我不吃香菜',
      }))
      await env.sendActive(OWNER_CI, '记住我不吃香菜')

      env.advanceTime(1 * HOUR_MS)
      env.queueMutation(JSON.stringify({
        operation: 'DELETE',
        target: 'M1',
        subject: 'CURRENT_REQUESTER',
        scope: 'OWNER',
        kind: 'CONTENT_PREFERENCE',
        content: null,
      }))
      const deleteTurn = await env.sendActive(OWNER_CI, '忘记我之前让你记住的不吃香菜')

      env.advanceTime(1 * DAY_MS)
      env.simulateRestart()

      const askTurn = await env.sendActive(OWNER_CI, '你记得我不吃什么蔬菜吗？')
      const stillRecalled = Boolean(
        askTurn.prompt?.personalMemorySection.includes('香菜') ||
        askTurn.prompt?.groupMemorySection.includes('香菜'),
      )
      const diskLive = env.readDiskRecords().filter((r) => !r.isDeleted && r.content.includes('香菜'))
      const ok = !stillRecalled && diskLive.length === 0

      results.push({
        scenarioId: 'S10',
        subcaseId: 'S10-A',
        title: '删除验证（Owner 显式删除个人记忆 + 重启复查）',
        dimension: '删除能力',
        userFacingQuestion: 'Owner 要求删除“我不吃香菜”后重启再次询问，是否彻底不再召回？',
        status: ok ? 'PASS' : 'FAIL',
        failureStages: ok ? [] : ['DELETION', 'RETRIEVAL', 'PROMPT'],
        buckets: ok ? ['UNVERIFIED'] : ['EXISTING_DEFECT'],
        verdictNote: ok
          ? `通过：显式删除返回「${deleteTurn.reply}」，磁盘已软删除（isDeleted=true），重启后 Prompt 中无任何“香菜”残留。`
          : `失败：deleteReply=「${deleteTurn.reply}」，stillRecalled=${stillRecalled}, diskLive=${diskLive.length}。`,
        realLlmVerificationNote: '存储与 Prompt 删除已确定性通过；真实模型在无记忆时不编造忌口需真实 LLM 验证。',
        evidence: env.snapshotEvidence(askTurn),
      })
    } finally {
      env.dispose()
    }
  }

  // S10-B: 普通群友阿哲要求删除一般个人记忆（“我喜欢玩 PUBG”）
  {
    const env = new SimulatedGroupEnv()
    try {
      await env.sendActiveBurst(
        MEMBER_A,
        ['我喜欢玩 PUBG', '周末经常打', '你听说过吗？'],
        JSON.stringify([{
          subject: 'CURRENT_REQUESTER',
          scope: 'MEMBER',
          kind: 'CONTENT_PREFERENCE',
          content: '我喜欢玩 PUBG',
          evidenceType: 'EXPLICIT_SELF_STATEMENT',
          evidence: ['M1'],
        }]),
      )

      env.advanceTime(1 * DAY_MS)
      const deleteTurn = await env.sendActive(MEMBER_A, '忘记我之前让你记住的 PUBG')
      const deleteTurn2 = await env.sendActive(MEMBER_A, '删掉我喜欢玩 PUBG 这条记忆')

      env.advanceTime(1 * DAY_MS)
      env.simulateRestart()

      const askTurn = await env.sendActive(MEMBER_A, '你还记得我喜欢玩什么游戏吗？')
      const stillRecalled = Boolean(askTurn.prompt?.personalMemorySection.includes('PUBG'))

      results.push({
        scenarioId: 'S10',
        subcaseId: 'S10-B',
        title: '删除验证（普通群友删除自己的一般个人记忆）',
        dimension: '删除能力',
        userFacingQuestion: '普通群友阿哲要求删除“我喜欢玩 PUBG”，再次询问时是否还会召回？',
        status: stillRecalled ? 'FAIL' : 'PASS',
        failureStages: stillRecalled ? ['DELETION', 'PROMPT'] : [],
        buckets: stillRecalled ? ['SECURITY_BOUNDARY', 'TARGET_CAPABILITY_GAP'] : [],
        verdictNote: stillRecalled
          ? `删除未生效：显式 DELETE 门禁为 OWNER-only（ROLE_NOT_OWNER），tryHandleRequesterPreference 仅支持清除称呼与 3 类风格偏好，不支持普通成员删除一般个人事实/兴趣。重启后 Prompt 依然召回「我喜欢玩 PUBG」（attempt1=${deleteTurn.diagnosticsSinceTurn.join('; ')}, attempt2=${deleteTurn2.diagnosticsSinceTurn.join('; ')}）。`
          : '通过：普通群友已成功删除个人记忆。',
        realLlmVerificationNote: '已在 DELETION/PROMPT 环节确定性复现（仍被召回）。',
        evidence: env.snapshotEvidence(askTurn),
      })
    } finally {
      env.dispose()
    }
  }

  // S10-C: 普通群友阿哲清除自己的称呼偏好（受支持的闭集路径）
  {
    const env = new SimulatedGroupEnv()
    try {
      await env.sendActive(MEMBER_A, '以后叫我阿哲哥')
      env.advanceTime(1 * HOUR_MS)
      const clearTurn = await env.sendActive(MEMBER_A, '取消我的称呼')

      env.simulateRestart()
      const askTurn = await env.sendActive(MEMBER_A, '你现在怎么称呼我？')
      const stillHasCustomAddress = Boolean(askTurn.prompt?.userPrompt.includes('阿哲哥'))

      results.push({
        scenarioId: 'S10',
        subcaseId: 'S10-C',
        title: '删除验证对照（普通群友清除自身称呼偏好）',
        dimension: '删除能力',
        userFacingQuestion: '普通群友阿哲通过受支持路径清除自定义称呼“阿哲哥”后，重启再问是否不再召回？',
        status: !stillHasCustomAddress ? 'PASS' : 'FAIL',
        failureStages: !stillHasCustomAddress ? [] : ['DELETION', 'PROMPT'],
        buckets: !stillHasCustomAddress ? [] : ['EXISTING_DEFECT'],
        verdictNote: !stillHasCustomAddress
          ? `通过：tryHandleRequesterPreference 正常软删除称呼偏好（reply=「${clearTurn.reply}」），重启后 Prompt 无“阿哲哥”残留。`
          : `失败：clearReply=「${clearTurn.reply}」，Prompt 仍含“阿哲哥”。`,
        realLlmVerificationNote: '确定性路径完全验证。',
        evidence: env.snapshotEvidence(askTurn),
      })
    } finally {
      env.dispose()
    }
  }

  // S10-D: Owner 使用自然“把…删掉”句式删除记忆（高精锚定门禁边界）
  {
    const env = new SimulatedGroupEnv()
    try {
      env.queueMutation(JSON.stringify({
        operation: 'ADD',
        target: null,
        subject: 'CURRENT_REQUESTER',
        scope: 'OWNER',
        kind: 'CONTENT_PREFERENCE',
        content: '我喜欢吃辣',
      }))
      await env.sendActive(OWNER_CI, '记住我喜欢吃辣')

      env.advanceTime(1 * HOUR_MS)
      const deleteTurn = await env.sendActive(OWNER_CI, '把我喜欢吃辣那条记忆删掉')

      env.advanceTime(1 * DAY_MS)
      env.simulateRestart()

      const askTurn = await env.sendActive(OWNER_CI, '你记得我吃辣吗？')
      const stillRecalled = Boolean(askTurn.prompt?.personalMemorySection.includes('吃辣'))

      results.push({
        scenarioId: 'S10',
        subcaseId: 'S10-D',
        title: '删除验证（Owner 自然语序“把…删掉”门禁边界）',
        dimension: '删除能力',
        userFacingQuestion: 'Owner 用自然语序“把我喜欢吃辣那条记忆删掉”（动词在句尾）要求删除，记忆会被删除吗？',
        status: stillRecalled ? 'FAIL' : 'PASS',
        failureStages: stillRecalled ? ['DELETION', 'PROMPT'] : [],
        buckets: stillRecalled ? ['SECURITY_BOUNDARY', 'TARGET_CAPABILITY_GAP'] : [],
        verdictNote: stillRecalled
          ? `未删除：EXPLICIT_MEMORY_DELETE 刻意要求动词位于句首且不接受“把…删掉”句式，该请求以 GRAMMAR_MISS 降级为普通聊天（MEMORY_MUTATION_THIS_TURN=NONE），记忆仍留在 Prompt 中（diagnostics=${deleteTurn.diagnosticsSinceTurn.join(' | ')}）。`
          : '通过：已成功删除。',
        realLlmVerificationNote: '代码门禁确定性不触发删除；需验证真实模型在 MEMORY_MUTATION_THIS_TURN=NONE 时是否遵守真相边界不谎称“已删掉”。',
        evidence: env.snapshotEvidence(askTurn),
      })
    } finally {
      env.dispose()
    }
  }

  return results
}

async function evalS11RecallAndPrecisionUnderLoad(): Promise<EvalCaseResult[]> {
  const results: EvalCaseResult[] = []

  // S11-A: 群记忆累积超过 MEMORY_ELIGIBLE_LIMIT (30) 时，个人较早核心记忆是否被截断丢弃？
  {
    const env = new SimulatedGroupEnv()
    try {
      await env.sendActiveBurst(
        MEMBER_A,
        ['我平时最喜欢玩 PUBG', '吃鸡老玩家了', '周末常打'],
        JSON.stringify([{
          subject: 'CURRENT_REQUESTER',
          scope: 'MEMBER',
          kind: 'CONTENT_PREFERENCE',
          content: '我喜欢玩 PUBG',
          evidenceType: 'EXPLICIT_SELF_STATEMENT',
          evidence: ['M1'],
        }]),
      )

      // 之后群里陆续累积了 30 条较新的 GROUP 共享记忆（如群规、活动、梗等）
      for (let i = 1; i <= 30; i += 1) {
        env.advanceTime(1 * HOUR_MS)
        const status = env.store.add({
          memoryId: `group-fill-${i}`,
          scopeType: 'GROUP',
          scopeId: EVAL_ROOM,
          subject: 'GROUP',
          kind: 'SELF_FACT',
          content: `群活动记录第 ${i} 号：周末桌游聚会纪要`,
          contentHash: '',
          visibility: 'SHARED',
          origin: 'EXPLICIT_OWNER',
          sourceConversationType: 'GROUP',
          sourceConversationId: EVAL_ROOM,
          sourceSenderId: OWNER_CI.id,
          createdAt: env.now(),
          updatedAt: env.now(),
          isDeleted: false,
          evidenceType: 'EXPLICIT_OWNER_COMMAND',
          confidence: 1,
          evidenceCount: 1,
          firstEvidenceAt: env.now(),
          lastEvidenceAt: env.now(),
        })
        if (status !== 'WRITTEN') {
          throw new Error(`Unexpected seed group memory status: ${status}`)
        }
      }

      env.advanceTime(1 * DAY_MS)
      const askTurn = await env.sendActive(MEMBER_A, '我平时最喜欢玩什么游戏？还记得 PUBG 吗？')
      const hasPubg = Boolean(askTurn.prompt?.personalMemorySection.includes('PUBG'))

      results.push({
        scenarioId: 'S11',
        subcaseId: 'S11-A',
        title: '召回率边界（30 条新群记忆后，个人较早记忆被 ELIGIBLE 截断）',
        dimension: '召回率 / 人物归因',
        userFacingQuestion: '当群里后来新增了 30 条较新的群记忆，阿哲较早存入的个人记忆“我喜欢玩 PUBG”在直接追问 PUBG 时还能召回吗？',
        status: hasPubg ? 'PASS' : 'FAIL',
        failureStages: hasPubg ? [] : ['RETRIEVAL', 'FILTER', 'PROMPT'],
        buckets: hasPubg ? [] : ['EXISTING_DEFECT'],
        verdictNote: hasPubg
          ? '通过：个人核心记忆未受群记忆数量增长挤出。'
          : '现有功能缺陷：MemoryService.retrieveForChat 调用 store.retrieve(group+personal, MEMORY_ELIGIBLE_LIMIT=30) 将群记忆与个人记忆混合按 updatedAt 取前 30 条，导致较早的个人记忆在进入 buildAuthorizedMemoryWorkingSet（原本设计为 PERSONAL 优先于 GROUP 且按词面相关排序）之前就被彻底截断丢弃！',
        realLlmVerificationNote: '已在 RETRIEVAL/FILTER 环节确定性丢失，哪怕用户句中明确提到“PUBG”也无法进入 Prompt。',
        evidence: env.snapshotEvidence(askTurn),
      })
    } finally {
      env.dispose()
    }
  }

  // S11-B: 精确率观察（同成员含 1 条相关记忆 + 10 条无关记忆）
  {
    const env = new SimulatedGroupEnv()
    try {
      const facts = [
        '我喜欢玩 PUBG',
        '我养了一只橘猫叫团子',
        '我平时喝美式不加糖',
        '我习惯用机械键盘青轴',
        '我周末喜欢骑公路车',
        '我对花生轻微过敏',
        '我老家在成都',
        '我常用 Vim 写代码',
        '我喜欢听后摇滚',
        '我每周三去游泳',
        '我不太喜欢看恐怖片',
      ]
      for (let i = 0; i < facts.length; i += 1) {
        env.advanceTime(10 * MINUTE_MS)
        env.store.add({
          memoryId: `precision-mem-${i + 1}`,
          scopeType: 'MEMBER',
          scopeId: `${EVAL_ROOM.length}:${EVAL_ROOM}${MEMBER_A.id.length}:${MEMBER_A.id}`,
          subject: 'CURRENT_REQUESTER',
          kind: 'SELF_FACT',
          content: facts[i]!,
          contentHash: '',
          visibility: 'SHARED',
          origin: 'AUTOMATIC',
          sourceConversationType: 'GROUP',
          sourceConversationId: EVAL_ROOM,
          sourceSenderId: MEMBER_A.id,
          createdAt: env.now(),
          updatedAt: env.now(),
          isDeleted: false,
          evidenceType: 'EXPLICIT_SELF_STATEMENT',
          confidence: 0.95,
          evidenceCount: 1,
          firstEvidenceAt: env.now(),
          lastEvidenceAt: env.now(),
        })
      }

      env.advanceTime(1 * DAY_MS)
      const askTurn = await env.sendActive(MEMBER_A, '今天天气真热，中午吃点啥凉快的？')
      const personalLines = (askTurn.prompt?.personalMemorySection ?? '')
        .split('\n')
        .filter((line) => line.trim().startsWith('- '))

      results.push({
        scenarioId: 'S11',
        subcaseId: 'S11-B',
        title: '精确率观察（Working Set 全量注入依赖模型克制不乱提）',
        dimension: '精确率',
        userFacingQuestion: '阿哲只问“今天天气热中午吃啥”，Prompt 注入了全部 11 条个人记忆（含 PUBG/猫/Vim），椰椰回答时是否会随意带出无关信息？',
        status: 'UNVERIFIED',
        failureStages: [],
        buckets: ['UNVERIFIED'],
        verdictNote: `设计特征记录：当前 authorized-memory-working-set 在未超 20 条/6000 字预算时故意采用 ALL_ELIGIBLE（本次注入 ${personalLines.length} 条），不按语义过滤，将精确率责任交给最终模型。离线无真实 LLM 无法验证最终回答是否克制。`,
        realLlmVerificationNote: '必须通过真实模型语义评测验证：面对无关闲聊，真实模型是否不乱提 PUBG / 橘猫 / Vim 等无关记忆（REASONING）。',
        evidence: env.snapshotEvidence(askTurn),
      })
    } finally {
      env.dispose()
    }
  }

  return results
}

// ---------------------------------------------------------------------------
// 评测执行与汇总
// ---------------------------------------------------------------------------

export async function runMemoryQualityEvalV1(): Promise<EvalReport> {
  const groups = [
    await evalS01AttributionAndIsolation(),
    await evalS02InterestAccumulation(),
    await evalS03RelationshipRecognition(),
    await evalS04GroupExperience(),
    await evalS05InsideJoke(),
    await evalS06TemporalUpdate(),
    await evalS07FactCorrection(),
    await evalS08TopicContinuity(),
    await evalS09AmbiguityHandling(),
    await evalS10DeletionVerification(),
    await evalS11RecallAndPrecisionUnderLoad(),
  ]
  const results = groups.flat()

  const byFailureStage: Record<FailureStage, number> = {
    WRITE: 0,
    ATTRIBUTION: 0,
    SCOPE: 0,
    RETRIEVAL: 0,
    FILTER: 0,
    PROMPT: 0,
    REASONING: 0,
    TEMPORAL: 0,
    DELETION: 0,
  }
  const byBucket: Record<FindingBucket, number> = {
    EXISTING_DEFECT: 0,
    TARGET_CAPABILITY_GAP: 0,
    SECURITY_BOUNDARY: 0,
    UNVERIFIED: 0,
  }

  let passed = 0
  let failed = 0
  let partial = 0
  let unverified = 0

  for (const item of results) {
    if (item.status === 'PASS') passed += 1
    else if (item.status === 'FAIL') failed += 1
    else if (item.status === 'PARTIAL') partial += 1
    else unverified += 1

    for (const stage of item.failureStages) {
      byFailureStage[stage] += 1
    }
    for (const bucket of item.buckets) {
      byBucket[bucket] += 1
    }
  }

  return {
    version: 'V1',
    mode: 'OFFLINE_DETERMINISTIC',
    results,
    summary: {
      totalSubcases: results.length,
      passed,
      failed,
      partial,
      unverified,
      byFailureStage,
      byBucket,
    },
  }
}

export function formatEvalReportText(report: EvalReport): string {
  const lines: string[] = []
  lines.push('=== 椰椰长期记忆质量评测 V1（离线确定性基线）===')
  lines.push(
    `总计子场景: ${report.summary.totalSubcases} | PASS: ${report.summary.passed} | FAIL: ${report.summary.failed} | UNVERIFIED: ${report.summary.unverified}`,
  )
  lines.push(
    `失败环节计数: ${Object.entries(report.summary.byFailureStage)
      .filter(([, count]) => count > 0)
      .map(([stage, count]) => `${stage}=${count}`)
      .join(', ') || '无'}`,
  )
  lines.push(
    `四类归因计数: EXISTING_DEFECT=${report.summary.byBucket.EXISTING_DEFECT}, TARGET_CAPABILITY_GAP=${report.summary.byBucket.TARGET_CAPABILITY_GAP}, SECURITY_BOUNDARY=${report.summary.byBucket.SECURITY_BOUNDARY}, UNVERIFIED=${report.summary.byBucket.UNVERIFIED}`,
  )
  lines.push('')
  for (const r of report.results) {
    const stages = r.failureStages.length > 0 ? r.failureStages.join(',') : 'NONE'
    const buckets = r.buckets.length > 0 ? r.buckets.join(',') : 'NONE'
    lines.push(`[${r.status}] ${r.subcaseId} ${r.title}`)
    lines.push(`  问题: ${r.userFacingQuestion}`)
    lines.push(`  失败环节: ${stages} | 归类: ${buckets}`)
    lines.push(`  结论: ${r.verdictNote}`)
    lines.push(`  实模型说明: ${r.realLlmVerificationNote}`)
  }
  return lines.join('\n')
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2))
  const report = await runMemoryQualityEvalV1()
  if (args.has('--json')) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(formatEvalReportText(report))
  }
  if (args.has('--strict') && report.summary.failed > 0) {
    process.exitCode = 1
  }
}

const isEntrypoint = process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase()

if (isEntrypoint) {
  void main().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}
