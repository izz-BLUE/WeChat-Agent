import type { MemoryKind } from './assistant-identity.js'
import { MemoryText, type MemoryRecord } from './memory-models.js'

export const MEMORY_INSPECTION_PAGE_SIZE = 5
export const MEMORY_INSPECTION_MAX_PAGE = 20
/** Maximum authorized store candidates inspected, independent of chat budgets. */
export const MEMORY_INSPECTION_MAX_SCAN = 200
export const MEMORY_INSPECTION_ITEM_CHARS = 40

export type MemoryInspectionSourceClass =
  | 'SELF_ADDRESS_SET'
  | 'SELF_PREFERENCE_SET'
  | 'EXPLICITLY_SAVED'
  | 'EXPLICIT_SELF_STATEMENT'
  | 'EXPLICIT_PREFERENCE'
  | 'REPEATED_BEHAVIOR'
  | 'AUTOMATIC_LEGACY'
  | 'LEGACY_UNKNOWN'

export interface MemoryInspectionItem {
  content: string
  kind?: MemoryKind
  sourceClass: MemoryInspectionSourceClass
}

export interface MemoryInspectionResult {
  items: readonly MemoryInspectionItem[]
  page: number
  pageSize: number
  hasMore: boolean
  truncated: boolean
  result: 'PASS' | 'EMPTY' | 'FAIL'
  reason: 'NONE' | 'STORE_UNAVAILABLE' | 'OUT_OF_RANGE' | 'GROUP_REQUIRED' | 'IDENTITY_MISSING'
}

export interface MemoryInspectionIntent {
  intent: 'SELF_LIST'
  page: number
}

/** Whole utterances only; contextual recall and mutation commands never match. */
export function parseMemoryInspectionIntent(text: string): MemoryInspectionIntent | null {
  if (text.length > 80) return null
  const compact = text.trim().replace(/[ \t\u3000]/gu, '').replace(/[。！？!?.]+$/u, '')
  if (/^(?:你(?:都|还)?记得我什么|(?:查看|看看|列出)我的记忆|我的记忆有哪些|你为什么(?:会记住|记得)这些)$/u.test(compact)) {
    return { intent: 'SELF_LIST', page: 1 }
  }
  const paged = /^(?:查看)?我的记忆第([1-9]\d{0,2})页$/u.exec(compact)
  if (paged === null) return null
  const page = Number(paged[1])
  return page <= MEMORY_INSPECTION_MAX_PAGE ? { intent: 'SELF_LIST', page } : null
}

export function memoryInspectionSourceClass(record: Pick<MemoryRecord, 'origin' | 'evidenceType'>): MemoryInspectionSourceClass {
  if (record.origin === 'EXPLICIT_SELF_ADDRESS') return 'SELF_ADDRESS_SET'
  if (record.origin === 'EXPLICIT_SELF_PREFERENCE') {
    if (record.evidenceType === 'EXPLICIT_PREFERENCE') return 'SELF_PREFERENCE_SET'
    if (record.evidenceType === 'EXPLICIT_OWNER_COMMAND') return 'EXPLICITLY_SAVED'
    return 'LEGACY_UNKNOWN'
  }
  if (record.origin === 'EXPLICIT_OWNER') return 'EXPLICITLY_SAVED'
  if (record.origin === 'AUTOMATIC') {
    switch (record.evidenceType) {
      case 'EXPLICIT_SELF_STATEMENT': return 'EXPLICIT_SELF_STATEMENT'
      case 'EXPLICIT_PREFERENCE': return 'EXPLICIT_PREFERENCE'
      case 'REPEATED_BEHAVIOR': return 'REPEATED_BEHAVIOR'
      case undefined: return 'AUTOMATIC_LEGACY'
      default: return 'LEGACY_UNKNOWN'
    }
  }
  return 'LEGACY_UNKNOWN'
}

/** Service-side projection only. Renderer receives neither records nor identity. */
export function projectMemoryInspectionContent(record: MemoryRecord, protectedIdentities: readonly string[]): string {
  let content = record.content
  // ForModel removes some marker names but can leave their values behind. Hide
  // complete historical assignments first, including JSON-style field spelling.
  content = content.replace(/\b(?:wxid|Signature|senderId|requesterId|conversationId|scopeId|sourceSenderId|memoryId|contentHash)\b["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s，。；;]+)/giu, '［内部信息已隐藏］')
  for (const identity of [
    ...protectedIdentities, record.memoryId, record.scopeId, record.contentHash,
    record.sourceSenderId, record.sourceConversationId,
  ]) {
    if (identity !== null && identity.trim().length > 0) {
      content = content.split(identity).join('［内部信息已隐藏］')
    }
  }
  return MemoryText.normalize(MemoryText.forModel(content))
    .replace(/\b(?:[a-f0-9]{32}|[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\b/giu, '［内部信息已隐藏］')
    .replace(/\b(?:wxid|Signature|senderId|requesterId|conversationId|scopeId|sourceSenderId|memoryId|contentHash)\b/giu, '内部信息')
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, '')
    // Display instruction-like historical text literally, without letting the
    // shared outbound provider-markup guard mistake stored data for control.
    .replaceAll('<', '＜').replaceAll('>', '＞')
    .replace(/\b(?:function_call|tool_calls)\b/giu, (word) => word.replace('_', '＿'))
}

const SOURCE_TEXT: Record<MemoryInspectionSourceClass, string> = {
  SELF_ADDRESS_SET: '你明确设置过这个称呼',
  SELF_PREFERENCE_SET: '你明确设置过这个偏好',
  EXPLICITLY_SAVED: '明确保存的记忆',
  EXPLICIT_SELF_STATEMENT: '你明确说过的个人信息',
  EXPLICIT_PREFERENCE: '你明确表达过的偏好',
  REPEATED_BEHAVIOR: '多次一致表达后记录',
  AUTOMATIC_LEGACY: '历史记忆，详细依据不可用',
  LEGACY_UNKNOWN: '历史记忆，详细依据不可用',
}

export function renderMemoryInspection(result: MemoryInspectionResult): string {
  if (result.result === 'FAIL') return '记忆功能现在不可用，暂时没法查看。'
  if (result.items.length === 0) {
    if (result.truncated) return '本次有界检查未找到可在当前群聊身份和权限下读取的持久个人记忆。检查达到上限，未检查全部历史记录。'
    return result.reason === 'OUT_OF_RANGE'
      ? `第${result.page}页没有可读取的持久个人记忆。可以发“查看我的记忆”查看第1页。`
      : '我现在没有可在当前群聊身份和权限下读取的持久个人记忆。'
  }
  const lines = ['当前群聊身份和权限下，我能读取的持久个人记忆：']
  for (const [index, item] of result.items.entries()) {
    lines.push(`${(result.page - 1) * result.pageSize + index + 1}. ${item.content}\n来源：${SOURCE_TEXT[item.sourceClass]}`)
  }
  lines.push(`第${result.page}页。${result.hasMore ? `下一页发“查看我的记忆 第${result.page + 1}页”。` : ''}`)
  if (result.truncated) lines.push('本次展示有上限，部分内容或记录未完整展示。')
  return lines.join('\n')
}
