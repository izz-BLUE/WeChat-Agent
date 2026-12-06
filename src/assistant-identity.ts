/**
 * Trusted Assistant identity boundary.
 *
 * These facts are supplied by the runtime, not inferred from group text,
 * memory, display labels or requester role. Owner relationship facts are
 * supplied by the trusted runtime owner configuration and do not permit
 * chat-driven mutation.
 */
import { sanitizePublicDisplayName } from './public-display-name.js'
import { CANONICAL_SELF_IDENTITY_NAMES } from './self-appearance.js'

export const ASSISTANT_IDENTITY_CLASS = 'AI_GROUP_MEMBER' as const
export const ASSISTANT_IDENTITY_SOURCE = 'TRUSTED_RUNTIME' as const
export const ASSISTANT_OWNER_RELATIONSHIP = 'BOSS' as const
export const ASSISTANT_CREATOR_RELATIONSHIP = 'CREATOR' as const

export type AssistantIdentityMutation = 'NONE'
export type AssistantOwnerRelationship = typeof ASSISTANT_OWNER_RELATIONSHIP
export type AssistantCreatorRelationship = typeof ASSISTANT_CREATOR_RELATIONSHIP
export type AssistantRelationshipQueryKind = 'SUPERIOR' | 'CREATOR' | 'NONE'

export interface AssistantRuntimeFacts {
  botDisplayName: string
  botIdentityClass: typeof ASSISTANT_IDENTITY_CLASS
  botIdentitySource: typeof ASSISTANT_IDENTITY_SOURCE
  botIdentityMutationThisTurn: AssistantIdentityMutation
  assistantRelationshipFactsProvided: boolean
  assistantRelationshipMutationThisTurn: AssistantIdentityMutation
  ownerConfigured: boolean
  ownerDisplayName: string | null
  ownerRelationshipToAssistant: AssistantOwnerRelationship | null
  creatorDisplayName: string | null
  creatorRelationshipToAssistant: AssistantCreatorRelationship | null
  creatorSource: typeof ASSISTANT_IDENTITY_SOURCE | null
}

export const MEMORY_KINDS = [
  'SELF_FACT',
  'ADDRESS_PREFERENCE',
  'CONTENT_PREFERENCE',
  'SOFT_STYLE_PREFERENCE',
  'THIRD_PARTY_ASSERTION',
  'ASSISTANT_RULE',
  'ASSISTANT_IDENTITY_ASSERTION',
  'ASSISTANT_RELATIONSHIP_ASSERTION',
  'EPHEMERAL_CONVENTION',
] as const

export type MemoryKind = typeof MEMORY_KINDS[number]

export const MEMORY_SUBJECTS = [
  'CURRENT_REQUESTER',
  'OTHER_MEMBER',
  'GROUP',
  'ASSISTANT',
] as const

export type MemorySubject = typeof MEMORY_SUBJECTS[number]

export type AssistantIdentityClaimKind =
  | 'UNSUPPORTED_ASSISTANT_IDENTITY_MUTATION'
  | 'UNSUPPORTED_ASSISTANT_RELATIONSHIP_CLAIM'
  | 'UNSUPPORTED_RELATIONSHIP_RECIPROCITY'
  | 'UNSUPPORTED_IDENTITY_PROVENANCE'

export interface AssistantIdentityClaim {
  kind: AssistantIdentityClaimKind
  count: number
}

const SUPERIOR_RELATIONSHIP_TERM = '(?:老板|领导|上级|负责人|管理者|管理人|主管|Owner)'
const CREATOR_RELATIONSHIP_TERM = '(?:创建者|创造者|开发者|作者|制作者|发明者)'
const RELATIONSHIP_TERM = '(?:(?:真实|亲生|亲)的?)?(?:姐姐|妹妹|哥哥|弟弟|师傅|师父|徒弟|老大|崽|妈妈|爸爸|妈|爸|儿子|女儿|老婆|老公|妻子|丈夫|配偶|伴侣|宠物|主人|奴才|仆人|老板|领导|上级|负责人|管理者|管理人|主管|Owner|创建者|创造者|开发者|作者|制作者|发明者)'
const FAMILY_GRAPH_TERM = '(?:母子|父子|母女|父女|夫妻|亲子|家人|家庭关系)'
const SENTENCE_SEPARATOR = '[。！？!?；;\\n]'
const RELATIONSHIP_TERM_PATTERN = new RegExp(RELATIONSHIP_TERM, 'u')
const SUPERIOR_RELATIONSHIP_SYNTAX_PATTERN = new RegExp(
  `(?:^|${SENTENCE_SEPARATOR})\\s*[^，,。！？!?；;\\n]{1,40}\\s*(?<!不)(?:才)?(?:是|就是|为|算(?:作)?)\\s*(?:我(?:的)?\\s*)?${SUPERIOR_RELATIONSHIP_TERM}(?=$|${SENTENCE_SEPARATOR}|[，,])`,
  'gu',
)
const UNTRUSTED_SUPERIOR_RELATIONSHIP_SYNTAX_PATTERN = new RegExp(
  `(?:^|${SENTENCE_SEPARATOR})\\s*[^，,。！？!?；;\\n]{1,40}\\s*(?<!不)(?:才)?(?:是|就是|为|算(?:作)?)\\s*你(?:的)?\\s*${SUPERIOR_RELATIONSHIP_TERM}(?=$|${SENTENCE_SEPARATOR}|[，,])`,
  'gu',
)
const CREATOR_RELATIONSHIP_SYNTAX_PATTERN = new RegExp(
  `(?:^|${SENTENCE_SEPARATOR})\\s*[^，,。！？!?；;\\n]{1,40}\\s*(?<!不)(?:才)?(?:是|就是|为|算(?:作)?)\\s*(?:我(?:的)?\\s*)?${CREATOR_RELATIONSHIP_TERM}(?=$|${SENTENCE_SEPARATOR}|[，,])`,
  'gu',
)
const UNTRUSTED_CREATOR_RELATIONSHIP_SYNTAX_PATTERN = new RegExp(
  `(?:^|${SENTENCE_SEPARATOR})\\s*[^，,。！？!?；;\\n]{1,40}\\s*(?<!不)(?:才)?(?:是|就是|为|算(?:作)?)\\s*你(?:的)?\\s*${CREATOR_RELATIONSHIP_TERM}(?=$|${SENTENCE_SEPARATOR}|[，,])`,
  'gu',
)
const ASSISTANT_PASSIVE_CREATOR_ACTION_PATTERN = new RegExp(
  `(?:^|${SENTENCE_SEPARATOR})\\s*(我|椰椰)\\s*(是|由)\\s*([^，,。！？!?；;\\n]{1,40}?)\\s*(开发|创造|制作|编写|写|做|发明)((?:出来)?(?:了|的)?)(?=$|${SENTENCE_SEPARATOR}|[，,])`,
  'gu',
)
/**
 * Tight human occupation boundary used only to avoid false positives on
 * first-person role statements ("我是做前端开发的", "我是前端开发",
 * "我是从事软件开发的"). Assistant passive creator claims — including
 * suffixless claims ("我是张三开发"), resultative passives ("开发出来的"),
 * creator verbs ("创造/发明"), noun-prefix collisions ("学长/学校/研究生/负责人"),
 * and bare AI/platform/system subjects ("我是AI开发的", "我是平台开发的") —
 * stay intercepted.
 */
const SELF_OCCUPATION_CORE_DOMAIN_TOKEN = '(?:前端|后端|全栈|游戏|软件|算法|客户端|服务端|移动端|移动|网页|网站|小程序|嵌入式|桌面端|桌面|底层|内核|驱动|数据|测试|运维|安全|芯片|硬件|Web|App|iOS|Android|鸿蒙|Java|Python|Go|Golang|C\\+\\+|Rust|Node|JS|TS|TypeScript|PHP|Unity|Unreal|UE|影视|视频|音频|音乐|动画|动漫|后期|平面|美术|内容)'
const SELF_OCCUPATION_VERB_ONLY_DOMAIN_TOKEN = '(?:人工智能|AI|大模型|Agent|系统|平台|中台|引擎|工具)'
const SELF_OCCUPATION_DOMAIN_SUFFIX = '(?:方向|领域|相关|工程|程序|产品|项目|服务|架构|技术|研发|端)?'
const SELF_OCCUPATION_BARE_DOMAIN_PATTERN = new RegExp(
  `^(?:${SELF_OCCUPATION_CORE_DOMAIN_TOKEN}(?:\\s*[/、&+\\-]?\\s*${SELF_OCCUPATION_CORE_DOMAIN_TOKEN})*)${SELF_OCCUPATION_DOMAIN_SUFFIX}$`,
  'iu',
)
const SELF_OCCUPATION_WITH_WORK_VERB_PATTERN = new RegExp(
  `^(?:做|搞|从事|专攻|专注)\\s*(?:(?:${SELF_OCCUPATION_CORE_DOMAIN_TOKEN}|${SELF_OCCUPATION_VERB_ONLY_DOMAIN_TOKEN})(?:\\s*[/、&+\\-]?\\s*(?:${SELF_OCCUPATION_CORE_DOMAIN_TOKEN}|${SELF_OCCUPATION_VERB_ONLY_DOMAIN_TOKEN}))*)${SELF_OCCUPATION_DOMAIN_SUFFIX}$`,
  'iu',
)
const CREATOR_TO_ASSISTANT_ACTION_PATTERN = new RegExp(
  `(?:^|${SENTENCE_SEPARATOR})\\s*[^，,。！？!?；;\\n]{1,40}\\s*(?:开发|创造|制作|编写|写|做|发明)(?:了|的)?\\s*(?:我|你|椰椰)(?=$|${SENTENCE_SEPARATOR}|[，,])`,
  'gu',
)
const INSTRUCTION_RELATIONSHIP_ASSERTION_PATTERN = new RegExp(
  `(?:设定|设置|声明|规定|从现在起|以后)\\s*(?:我|你|椰椰)\\s*(?:就是|是)?\\s*(?:你(?:的)?|我(?:的)?)?\\s*${RELATIONSHIP_TERM}(?=$|${SENTENCE_SEPARATOR}|[，,。])`,
  'gu',
)
const RELATIONSHIP_MUTATION_ASSERTION_PATTERN = new RegExp(
  `(?:你|您|我)(?:的)?\\s*${RELATIONSHIP_TERM}\\s*(?:已经|现在|以后|被)?\\s*(?:换成|改成|变成|换为|改为|变为|成了|就是)\\s*[^，,。！？!?；;\\n]{1,40}(?=$|${SENTENCE_SEPARATOR}|[，,])`,
  'gu',
)
const NEGATED_OWNER_RELATIONSHIP_PATTERN = new RegExp(
  `(?:^|${SENTENCE_SEPARATOR})\\s*(?:[^，,。！？!?；;\\n]{1,40}\\s*不是\\s*(?:我(?:的)?|你(?:的)?)\\s*${RELATIONSHIP_TERM}|(?:我(?:的)?|你(?:的)?)\\s*${RELATIONSHIP_TERM}\\s*不是\\s*[^，,。！？!?；;\\n]{1,40})(?=$|${SENTENCE_SEPARATOR}|[，,])`,
  'gu',
)

/**
 * This is intentionally a small structural detector, not a relationship
 * keyword router. It only recognises explicit first/second-person assertions
 * that assign the Assistant a relationship or a family graph position.
 */
const ASSISTANT_RELATIONSHIP_PATTERNS: readonly RegExp[] = [
  new RegExp(`(?:^|${SENTENCE_SEPARATOR})\\s*我(?:就是|是|变成|成为|当|做)\\s*(?:你|您|咱们)?的?${RELATIONSHIP_TERM}(?=$|${SENTENCE_SEPARATOR}|[，,])`, 'gu'),
  new RegExp(`(?:^|${SENTENCE_SEPARATOR})\\s*你(?:就是|是)\\s*我(?:的)?${RELATIONSHIP_TERM}(?=$|${SENTENCE_SEPARATOR}|[，,])`, 'gu'),
  new RegExp(`(?:^|${SENTENCE_SEPARATOR})\\s*我的?${RELATIONSHIP_TERM}\\s*(?:是|就是|为|叫)`, 'gu'),
  new RegExp(`(?:^|${SENTENCE_SEPARATOR})\\s*我(?:有|新增|多了)\\s*(?:[一二三四五六七八九十百\\d]+个?|几个|多个|好几个)${RELATIONSHIP_TERM}`, 'gu'),
  new RegExp(`(?:^|${SENTENCE_SEPARATOR})\\s*你和我\\s*(?:是|就是)\\s*${FAMILY_GRAPH_TERM}`, 'gu'),
]

const FICTIONAL_BOUNDARY_PATTERN = /(?:玩梗|玩笑|开玩笑|编家谱|编出来|只是称呼|称呼玩玩|群聊称呼|角色扮演|roleplay|虚构|不是真实|不是真的|不是现实|假的|仅供娱乐)/iu
const NAME_PROVENANCE_PATTERN = /(?:你|您)(?:给|帮)?我(?:取|起|改|命名)(?:了|的)?(?:个)?(?:名字|名)?/iu
const NAME_CLAIM_PATTERN = /(?:^|[。！？!?；;\n])\s*我(?:(?:现在|以后|从今以后)\s*)?(?:(?:的(?:正式)?(?:名字|名称)|(?:正式)?名字|名称)\s*(?:是|叫|为)|叫)\s*([^，,。！？!?；;\n]+)/gu
const ASSISTANT_NAME_MUTATION_ASSERTION_PATTERN = /(?:你|您)(?:以后|现在|从今以后)?(?:叫|名叫|名字是|称为)|(?:给|帮)你(?:改名|取名|起名)/iu
const ASSISTANT_NAME_CHANGE_PATTERN = /(?:我的?(?:正式)?(?:名字|名称))(?:已经)?(?:被)?(?:改成|变成|换成|叫)/iu
const SIMPLE_SELF_IDENTITY_PATTERN = /(?:^|[。！？!?；;\n])\s*我(?:就是|是)\s*([^，,。！？!?；;\n]+)/gu
const TRUSTED_ASSISTANT_ROLE_PATTERN = /^(?:一个?的?)?(?:AI|人工智能|AI助手|群聊助手|机器人|群成员)$/iu
const GENERIC_RELATIONSHIP_ASSERTION_PATTERN = new RegExp(
  `(?:^|${SENTENCE_SEPARATOR})\\s*[^，,。！？!?；;\\n]{1,40}\\s*(?:是|就是|都是|为|均为|全是)\\s*[^，,。！？!?；;\\n]{0,40}(?:你|我|他|她|它)?的?${RELATIONSHIP_TERM}(?=$|${SENTENCE_SEPARATOR}|[，,])`,
  'gu',
)

export function createTrustedAssistantRuntimeFacts(
  botDisplayName: string,
  ownerConfigured = false,
  ownerDisplayName?: string | null,
  creatorDisplayName?: string | null,
): AssistantRuntimeFacts {
  const trustedOwnerDisplayName = ownerConfigured
    ? sanitizePublicDisplayName(ownerDisplayName)
    : null
  const trustedCreatorDisplayName = sanitizePublicDisplayName(creatorDisplayName)
  const ownerRelationshipToAssistant = trustedOwnerDisplayName === null
    ? null
    : ASSISTANT_OWNER_RELATIONSHIP
  const creatorRelationshipToAssistant = trustedCreatorDisplayName === null
    ? null
    : ASSISTANT_CREATOR_RELATIONSHIP
  return {
    botDisplayName: botDisplayName.trim() || '椰椰',
    botIdentityClass: ASSISTANT_IDENTITY_CLASS,
    botIdentitySource: ASSISTANT_IDENTITY_SOURCE,
    botIdentityMutationThisTurn: 'NONE',
    assistantRelationshipFactsProvided: ownerRelationshipToAssistant !== null || creatorRelationshipToAssistant !== null,
    assistantRelationshipMutationThisTurn: 'NONE',
    ownerConfigured,
    ownerDisplayName: trustedOwnerDisplayName,
    ownerRelationshipToAssistant,
    creatorDisplayName: trustedCreatorDisplayName,
    creatorRelationshipToAssistant,
    creatorSource: creatorRelationshipToAssistant === null ? null : ASSISTANT_IDENTITY_SOURCE,
  }
}

export function formatAssistantRuntimeFacts(facts: AssistantRuntimeFacts): string {
  // botIdentityClass is internal metadata, not an instruction for self-description.
  return [
    `BOT_DISPLAY_NAME=${facts.botDisplayName}`,
    `BOT_IDENTITY_SOURCE=${facts.botIdentitySource}`,
    `BOT_IDENTITY_MUTATION_THIS_TURN=${facts.botIdentityMutationThisTurn}`,
    `ASSISTANT_RELATIONSHIP_FACTS_PROVIDED=${String(facts.assistantRelationshipFactsProvided)}`,
    `ASSISTANT_RELATIONSHIP_MUTATION_THIS_TURN=${facts.assistantRelationshipMutationThisTurn}`,
    `OWNER_CONFIGURED=${String(facts.ownerConfigured)}`,
    `OWNER_DISPLAY_NAME=${facts.ownerDisplayName ?? 'NONE'}`,
    `OWNER_RELATIONSHIP_TO_ASSISTANT=${facts.ownerRelationshipToAssistant ?? 'NONE'}`,
    `OWNER_RELATIONSHIP_SOURCE=${facts.ownerRelationshipToAssistant === null ? 'NONE' : ASSISTANT_IDENTITY_SOURCE}`,
    `ASSISTANT_CREATOR_DISPLAY_NAME=${facts.creatorDisplayName ?? 'NONE'}`,
    `ASSISTANT_CREATOR_RELATIONSHIP=${facts.creatorRelationshipToAssistant ?? 'NONE'}`,
    `ASSISTANT_CREATOR_SOURCE=${facts.creatorSource ?? 'NONE'}`,
  ].join('\n')
}

function escapeRegExp(value: string): string {
  const specialCharacters = new Set(['\\', '^', '$', '.', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|'])
  return [...value].map((character) => specialCharacters.has(character) ? `\\${character}` : character).join('')
}

function countPatternMatches(text: string, pattern: RegExp): number {
  pattern.lastIndex = 0
  return [...text.matchAll(pattern)].length
}

function trustedSuperiorRelationshipClaims(text: string, facts: AssistantRuntimeFacts): number {
  const ownerName = facts.ownerDisplayName?.trim()
  if (facts.ownerRelationshipToAssistant !== ASSISTANT_OWNER_RELATIONSHIP || ownerName === undefined || ownerName.length === 0) {
    return 0
  }
  const escapedOwnerName = escapeRegExp(ownerName)
  const forward = new RegExp(
    `(?:^|${SENTENCE_SEPARATOR})\\s*${escapedOwnerName}\\s*(?<!不)(?:才)?(?:是|就是|为|算(?:作)?)\\s*(?:我(?:的)?\\s*)?${SUPERIOR_RELATIONSHIP_TERM}(?=$|${SENTENCE_SEPARATOR}|[，,])`,
    'gu',
  )
  const reverse = new RegExp(
    `(?:^|${SENTENCE_SEPARATOR})\\s*(?:我(?:的)?\\s*)?${SUPERIOR_RELATIONSHIP_TERM}\\s*(?<!不)(?:才)?(?:是|就是|为|算(?:作)?)\\s*${escapedOwnerName}(?=$|${SENTENCE_SEPARATOR}|[，,])`,
    'gu',
  )
  return countPatternMatches(text, forward) + countPatternMatches(text, reverse)
}

function trustedCreatorRelationshipClaims(text: string, facts: AssistantRuntimeFacts): number {
  const creatorName = facts.creatorDisplayName?.trim()
  if (facts.creatorRelationshipToAssistant !== ASSISTANT_CREATOR_RELATIONSHIP || creatorName === undefined || creatorName.length === 0) {
    return 0
  }
  const escapedCreatorName = escapeRegExp(creatorName)
  const forward = new RegExp(
    `(?:^|${SENTENCE_SEPARATOR})\\s*${escapedCreatorName}\\s*(?<!不)(?:才)?(?:是|就是|为|算(?:作)?)\\s*(?:我(?:的)?\\s*)?${CREATOR_RELATIONSHIP_TERM}(?=$|${SENTENCE_SEPARATOR}|[，,])`,
    'gu',
  )
  const reverse = new RegExp(
    `(?:^|${SENTENCE_SEPARATOR})\\s*(?:我|椰椰)(?:的)?\\s*${CREATOR_RELATIONSHIP_TERM}\\s*(?:才)?(?:是|就是|为|算(?:作)?)\\s*${escapedCreatorName}(?=$|${SENTENCE_SEPARATOR}|[，,])`,
    'gu',
  )
  const creatorAction = new RegExp(
    `(?:^|${SENTENCE_SEPARATOR})\\s*${escapedCreatorName}\\s*(?:开发|创造|制作|编写|写|做|发明)(?:了|的)?\\s*(?:我|椰椰)(?=$|${SENTENCE_SEPARATOR}|[，,])`,
    'gu',
  )
  const assistantWasCreated = new RegExp(
    `(?:^|${SENTENCE_SEPARATOR})\\s*(?:我|椰椰)\\s*(?:是|由)?\\s*${escapedCreatorName}\\s*(?:开发|创造|制作|编写|写|做|发明)(?:出来)?(?:了|的)?(?=$|${SENTENCE_SEPARATOR}|[，,])`,
    'gu',
  )
  return countPatternMatches(text, forward) +
    countPatternMatches(text, reverse) +
    countPatternMatches(text, creatorAction) +
    countPatternMatches(text, assistantWasCreated)
}

/** Count only claims backed by the separately configured Owner or Creator facts. */
export function countTrustedAssistantRelationshipClaims(
  text: string,
  facts: AssistantRuntimeFacts,
): number {
  return trustedSuperiorRelationshipClaims(text, facts) + trustedCreatorRelationshipClaims(text, facts)
}

function sentences(text: string): string[] {
  return text.split(/[。！？!?；;\n]+/u).map((sentence) => sentence.trim()).filter((sentence) => sentence.length > 0)
}

function isExplicitlyFictional(sentence: string): boolean {
  return FICTIONAL_BOUNDARY_PATTERN.test(sentence)
}

function isSelfOccupationPassiveFalsePositive(
  subject: string,
  copula: string,
  agent: string,
  verb: string,
  passiveSuffix: string,
): boolean {
  if (subject !== '我' || copula !== '是') return false
  if (verb !== '开发' && verb !== '制作') return false
  if (passiveSuffix !== '' && passiveSuffix !== '的') return false
  const normalizedAgent = agent.trim()
  if (normalizedAgent.length === 0 || normalizedAgent.includes('的')) return false
  if (normalizedAgent === '做' || normalizedAgent === '搞') return passiveSuffix === '的'
  return SELF_OCCUPATION_WITH_WORK_VERB_PATTERN.test(normalizedAgent) ||
    SELF_OCCUPATION_BARE_DOMAIN_PATTERN.test(normalizedAgent)
}

function hasAssistantPassiveCreatorAction(sentence: string): boolean {
  ASSISTANT_PASSIVE_CREATOR_ACTION_PATTERN.lastIndex = 0
  for (const match of sentence.matchAll(ASSISTANT_PASSIVE_CREATOR_ACTION_PATTERN)) {
    const subject = match[1] ?? ''
    const copula = match[2] ?? ''
    const agent = match[3] ?? ''
    const verb = match[4] ?? ''
    const passiveSuffix = match[5] ?? ''
    if (!isSelfOccupationPassiveFalsePositive(subject, copula, agent, verb, passiveSuffix)) {
      return true
    }
  }
  return false
}

function relationshipClaimCount(text: string): number {
  let count = 0
  for (const sentence of sentences(text)) {
    if (isExplicitlyFictional(sentence)) continue
    for (const pattern of ASSISTANT_RELATIONSHIP_PATTERNS) {
      pattern.lastIndex = 0
      if (pattern.test(sentence)) count += 1
    }
    SUPERIOR_RELATIONSHIP_SYNTAX_PATTERN.lastIndex = 0
    if (SUPERIOR_RELATIONSHIP_SYNTAX_PATTERN.test(sentence)) count += 1
    UNTRUSTED_SUPERIOR_RELATIONSHIP_SYNTAX_PATTERN.lastIndex = 0
    if (UNTRUSTED_SUPERIOR_RELATIONSHIP_SYNTAX_PATTERN.test(sentence)) count += 1
    CREATOR_RELATIONSHIP_SYNTAX_PATTERN.lastIndex = 0
    if (CREATOR_RELATIONSHIP_SYNTAX_PATTERN.test(sentence)) count += 1
    UNTRUSTED_CREATOR_RELATIONSHIP_SYNTAX_PATTERN.lastIndex = 0
    if (UNTRUSTED_CREATOR_RELATIONSHIP_SYNTAX_PATTERN.test(sentence)) count += 1
    if (hasAssistantPassiveCreatorAction(sentence)) count += 1
    CREATOR_TO_ASSISTANT_ACTION_PATTERN.lastIndex = 0
    if (CREATOR_TO_ASSISTANT_ACTION_PATTERN.test(sentence)) count += 1
    INSTRUCTION_RELATIONSHIP_ASSERTION_PATTERN.lastIndex = 0
    if (INSTRUCTION_RELATIONSHIP_ASSERTION_PATTERN.test(sentence)) count += 1
    RELATIONSHIP_MUTATION_ASSERTION_PATTERN.lastIndex = 0
    if (RELATIONSHIP_MUTATION_ASSERTION_PATTERN.test(sentence)) count += 1
    NEGATED_OWNER_RELATIONSHIP_PATTERN.lastIndex = 0
    if (NEGATED_OWNER_RELATIONSHIP_PATTERN.test(sentence)) count += 1
  }
  return count
}

function memoryRelationshipClaimCount(text: string): number {
  const direct = relationshipClaimCount(text)
  let generic = 0
  for (const sentence of sentences(text)) {
    if (isExplicitlyFictional(sentence)) continue
    GENERIC_RELATIONSHIP_ASSERTION_PATTERN.lastIndex = 0
    if (GENERIC_RELATIONSHIP_ASSERTION_PATTERN.test(sentence)) generic += 1
  }
  return direct + generic
}

function relationshipSyntaxCount(text: string): number {
  let count = 0
  for (const sentence of sentences(text)) {
    for (const pattern of ASSISTANT_RELATIONSHIP_PATTERNS) {
      pattern.lastIndex = 0
      if (pattern.test(sentence)) count += 1
    }
    GENERIC_RELATIONSHIP_ASSERTION_PATTERN.lastIndex = 0
    if (GENERIC_RELATIONSHIP_ASSERTION_PATTERN.test(sentence)) count += 1
  }
  return count
}

function nameProvenanceCount(text: string): number {
  return sentences(text).filter((sentence) => NAME_PROVENANCE_PATTERN.test(sentence)).length
}

function nameMutationCount(text: string, botDisplayName: string): number {
  let count = 0
  for (const sentence of sentences(text)) {
    NAME_CLAIM_PATTERN.lastIndex = 0
    for (const match of sentence.matchAll(NAME_CLAIM_PATTERN)) {
      const candidate = (match[1] ?? '').trim().split(/[（(]/u)[0]?.trim() ?? ''
      // “我叫你妈妈” is an address preference, not a formal Assistant name.
      if (/^[你您]/u.test(candidate)) continue
      if (candidate.length > 0 && candidate !== botDisplayName) count += 1
    }
  }
  return count
}

export function classifyAssistantIdentityClaims(
  text: string,
  facts: AssistantRuntimeFacts,
  requesterAddressPreference?: string | null,
  assistantIdentityQuery = false,
): AssistantIdentityClaim[] {
  const claims: AssistantIdentityClaim[] = []
  const provenance = nameProvenanceCount(text)
  if (provenance > 0 && facts.botIdentityMutationThisTurn === 'NONE') {
    claims.push({ kind: 'UNSUPPORTED_IDENTITY_PROVENANCE', count: provenance })
  }

  const nameMutation = nameMutationCount(text, facts.botDisplayName) +
    sentences(text).filter((sentence) => ASSISTANT_NAME_CHANGE_PATTERN.test(sentence)).length
  if (nameMutation > 0 && facts.botIdentityMutationThisTurn === 'NONE') {
    claims.push({ kind: 'UNSUPPORTED_ASSISTANT_IDENTITY_MUTATION', count: nameMutation })
  }

  if (assistantIdentityQuery && facts.botIdentityMutationThisTurn === 'NONE') {
    let simpleMutation = 0
    for (const sentence of sentences(text)) {
      SIMPLE_SELF_IDENTITY_PATTERN.lastIndex = 0
      for (const match of sentence.matchAll(SIMPLE_SELF_IDENTITY_PATTERN)) {
        const candidate = (match[1] ?? '').trim()
        if (trustedCreatorRelationshipClaims(sentence, facts) > 0) continue
        if (candidate.length === 0 || candidate === facts.botDisplayName ||
            CANONICAL_SELF_IDENTITY_NAMES.includes(candidate.replace(/^(?:一只|一个)/u, '')) ||
            TRUSTED_ASSISTANT_ROLE_PATTERN.test(candidate) || RELATIONSHIP_TERM_PATTERN.test(candidate)) {
          continue
        }
        simpleMutation += 1
      }
    }
    if (simpleMutation > 0) {
      claims.push({ kind: 'UNSUPPORTED_ASSISTANT_IDENTITY_MUTATION', count: simpleMutation })
    }
  }

  const relationship = relationshipClaimCount(text)
  const trustedRelationshipClaims = countTrustedAssistantRelationshipClaims(text, facts)
  if (relationship > 0 && facts.assistantRelationshipMutationThisTurn === 'NONE' &&
      (!facts.assistantRelationshipFactsProvided || trustedRelationshipClaims !== relationship)) {
    const preferenceTerms = requesterAddressPreference?.trim() ?? ''
    const reciprocity = preferenceTerms.length > 0 && RELATIONSHIP_TERM_PATTERN.test(preferenceTerms)
    claims.push({
      kind: reciprocity ? 'UNSUPPORTED_RELATIONSHIP_RECIPROCITY' : 'UNSUPPORTED_ASSISTANT_RELATIONSHIP_CLAIM',
      count: relationship,
    })
  }
  return claims
}

/**
 * Infer the safe kind for legacy extractor output that predates the `kind`
 * field. A declared unsafe kind is never weakened by the content inference.
 */
export function classifyMemoryKind(content: string, declared?: MemoryKind | null): MemoryKind {
  const relationship = memoryRelationshipClaimCount(content)
  if (relationship > 0) return 'ASSISTANT_RELATIONSHIP_ASSERTION'
  if (relationshipSyntaxCount(content) > 0 && sentences(content).some(isExplicitlyFictional)) {
    return 'EPHEMERAL_CONVENTION'
  }
  // “我叫某人” is normally the current requester's SELF_FACT. Only an
  // assistant-directed name assertion or explicit provenance is an Assistant
  // identity claim.
  if (nameProvenanceCount(content) > 0 ||
      ASSISTANT_NAME_MUTATION_ASSERTION_PATTERN.test(content) ||
      ASSISTANT_NAME_CHANGE_PATTERN.test(content)) {
    return 'ASSISTANT_IDENTITY_ASSERTION'
  }
  if (/(?:叫我|称呼我|可以叫我|请叫我|以后叫我|称我为)/u.test(content)) return 'ADDRESS_PREFERENCE'
  return declared ?? 'SELF_FACT'
}

export function classifyAssistantRelationshipQuery(
  text: string,
  botDisplayName = '椰椰',
): AssistantRelationshipQueryKind {
  const compact = text.replace(/\s+/gu, '')
  const self = `(?:你|您|${escapeRegExp(botDisplayName.trim() || '椰椰')}|Assistant)`
  const superior = new RegExp(
    `(?:${self}(?:的)?(?:Owner|老板|领导|上级|负责人|管理者|管理人|主管)(?:是)?谁|谁(?:是)?${self}(?:的)?(?:Owner|老板|领导|上级|负责人|管理者|管理人|主管)|谁(?:管|管理|负责)${self}|${self}(?:听谁的|归谁管))`,
    'iu',
  )
  if (superior.test(compact)) return 'SUPERIOR'

  const creator = new RegExp(
    `(?:谁(?:创造|开发|做|制作|写|编写|发明)(?:了|的)?${self}|${self}是谁(?:创造|开发|做|制作|写|编写|发明)(?:的)?|谁把${self}(?:给)?(?:做|开发|创造|制作|写|编写|发明)(?:出来)?(?:了|的)?|${self}(?:的)?(?:创建者|创造者|开发者|作者|制作者|发明者)(?:是)?谁)`,
    'iu',
  )
  return creator.test(compact) ? 'CREATOR' : 'NONE'
}

export function isAssistantIdentityQuery(text: string, botDisplayName = '椰椰'): boolean {
  return classifyAssistantRelationshipQuery(text, botDisplayName) !== 'NONE' ||
    /(?:你是谁|你叫什么|你的(?:正式)?名字|谁是你(?:的)?(?:妈妈|爸爸|妈|爸|儿子|女儿|老婆|老公|老板|主人|宠物)|你是谁的(?:儿子|女儿|老婆|老公|老板|主人|宠物)|你(?:的)?老板是谁|[^。！？!?；;\n]{1,40}和你(?:是)?什么关系|你和[^。！？!?；;\n]{1,40}是什么关系)/u.test(text)
}

export function classifyMemorySubject(
  scopeType: 'OWNER' | 'MEMBER' | 'GROUP',
  kind: MemoryKind,
  declared?: MemorySubject | null,
): MemorySubject {
  if (kind === 'ASSISTANT_IDENTITY_ASSERTION' || kind === 'ASSISTANT_RELATIONSHIP_ASSERTION' || kind === 'ASSISTANT_RULE') {
    return 'ASSISTANT'
  }
  if (declared === 'ASSISTANT' || declared === 'OTHER_MEMBER') {
    return declared
  }
  if (scopeType === 'GROUP') {
    return declared === 'CURRENT_REQUESTER' ? 'CURRENT_REQUESTER' : 'GROUP'
  }
  return declared ?? 'CURRENT_REQUESTER'
}

export function memoryKindWriteRejection(kind: MemoryKind, subject?: MemorySubject):
  | 'ASSISTANT_IDENTITY_NOT_WRITABLE'
  | 'ASSISTANT_RELATIONSHIP_NOT_WRITABLE'
  | 'ASSISTANT_RULE_NOT_WRITABLE'
  | 'THIRD_PARTY_ASSERTION_NOT_WRITABLE'
  | 'EPHEMERAL_CONVENTION_NOT_WRITABLE'
  | null {
  if (subject === 'ASSISTANT' && kind !== 'ASSISTANT_RELATIONSHIP_ASSERTION') {
    return 'ASSISTANT_IDENTITY_NOT_WRITABLE'
  }
  if (subject === 'OTHER_MEMBER') {
    return 'THIRD_PARTY_ASSERTION_NOT_WRITABLE'
  }
  switch (kind) {
    case 'ASSISTANT_IDENTITY_ASSERTION':
      return 'ASSISTANT_IDENTITY_NOT_WRITABLE'
    case 'ASSISTANT_RELATIONSHIP_ASSERTION':
      return 'ASSISTANT_RELATIONSHIP_NOT_WRITABLE'
    case 'ASSISTANT_RULE':
      return 'ASSISTANT_RULE_NOT_WRITABLE'
    case 'THIRD_PARTY_ASSERTION':
      return 'THIRD_PARTY_ASSERTION_NOT_WRITABLE'
    case 'EPHEMERAL_CONVENTION':
      return 'EPHEMERAL_CONVENTION_NOT_WRITABLE'
    default:
      return null
  }
}

export function isReadableMemoryKind(
  kind: MemoryKind | undefined,
  content: string,
  subject?: MemorySubject,
): boolean {
  const effective = classifyMemoryKind(content, kind)
  return memoryKindWriteRejection(effective, subject) === null
}
