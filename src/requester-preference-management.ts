import type { MemorySlot } from './memory-models.js'

export type PresentationPreference = 'ADDRESS' | 'DETAIL' | 'TONE' | 'EMOJI'
export type PresentationStyleSlot = Extract<MemorySlot, 'DEFAULT_RESPONSE_DETAIL' | 'DEFAULT_RESPONSE_TONE' | 'DEFAULT_EMOJI_USAGE'>
export type RequesterPreferenceIntent =
  | { operation: 'CLEAR'; preference: 'ADDRESS'; value: 'NONE'; expectedAddress?: string }
  | { operation: 'CLEAR'; preference: 'DETAIL' | 'TONE' | 'EMOJI'; value: 'NONE' }
  | { operation: 'SET'; preference: 'DETAIL'; value: 'SHORT' | 'DETAILED' }
  | { operation: 'SET'; preference: 'TONE'; value: 'CASUAL' | 'TECHNICAL' }
  | { operation: 'SET'; preference: 'EMOJI'; value: 'LOW' | 'NORMAL' }

export const PRESENTATION_STYLE_SLOTS: Record<Exclude<PresentationPreference, 'ADDRESS'>, PresentationStyleSlot> = {
  DETAIL: 'DEFAULT_RESPONSE_DETAIL', TONE: 'DEFAULT_RESPONSE_TONE', EMOJI: 'DEFAULT_EMOJI_USAGE',
}

/** Finite, whole-utterance commands; contextual edits and third-party targets miss. */
export function parseRequesterPreferenceIntent(text: string): RequesterPreferenceIntent | null {
  if (text.length > 100) return null
  const normalized = text.normalize('NFC').trim().replace(/[。！？!?.]+$/u, '').trim().replace(/^(?:请|麻烦你)/u, '')
  const compact = normalized.replace(/[ \t\u3000]/gu, '')
  if (/^(?:以后别这样叫我了|不要再这样叫我|别再这么叫我|取消我的称呼|清除我的称呼|恢复默认称呼)$/u.test(compact)) {
    return { operation: 'CLEAR', preference: 'ADDRESS', value: 'NONE' }
  }
  const namedClear = /^以后别叫我([^\s。！？!?，,；;]{1,16})了$/u.exec(normalized)
  if (namedClear !== null) return { operation: 'CLEAR', preference: 'ADDRESS', value: 'NONE', expectedAddress: namedClear[1]! }
  if (/^(?:以后回答(?:简短|简洁)一点|以后尽量短一点)$/u.test(compact)) return { operation: 'SET', preference: 'DETAIL', value: 'SHORT' }
  if (/^以后回答(?:详细|展开)一点$/u.test(compact)) return { operation: 'SET', preference: 'DETAIL', value: 'DETAILED' }
  if (/^(?:恢复默认回答长度|取消我的回答长度偏好|回答长度恢复默认)$/u.test(compact)) return { operation: 'CLEAR', preference: 'DETAIL', value: 'NONE' }
  if (/^(?:以后说话轻松一点|以后语气随意一点)$/u.test(compact)) return { operation: 'SET', preference: 'TONE', value: 'CASUAL' }
  if (/^以后(?:回答专业|专业|技术)一点$/u.test(compact)) return { operation: 'SET', preference: 'TONE', value: 'TECHNICAL' }
  if (/^(?:恢复默认语气|取消我的语气偏好)$/u.test(compact)) return { operation: 'CLEAR', preference: 'TONE', value: 'NONE' }
  if (/^(?:以后(?:别用emoji|不要用表情)|少用(?:emoji|表情))$/iu.test(compact)) return { operation: 'SET', preference: 'EMOJI', value: 'LOW' }
  if (/^(?:可以适当用emoji|以后可以用点表情)$/iu.test(compact)) return { operation: 'SET', preference: 'EMOJI', value: 'NORMAL' }
  if (/^(?:恢复默认表情设置|取消我的(?:emoji|表情)偏好)$/iu.test(compact)) return { operation: 'CLEAR', preference: 'EMOJI', value: 'NONE' }
  return null
}

const SETTINGS = {
  'DETAIL:SHORT': { content: '我偏好回答简短一点', reply: '好，以后我尽量简短一点。' },
  'DETAIL:DETAILED': { content: '我偏好回答详细展开一点', reply: '好，以后我会展开讲一些。' },
  'TONE:CASUAL': { content: '我偏好轻松随意的语气', reply: '好，以后语气轻松一点。' },
  'TONE:TECHNICAL': { content: '我偏好专业技术的语气', reply: '好，以后我会专业一点。' },
  'EMOJI:LOW': { content: '我偏好少用表情', reply: '好，以后我会少用表情。' },
  'EMOJI:NORMAL': { content: '我偏好可以适当用表情', reply: '好，以后我会适当用表情。' },
} as const

export function requesterPreferenceSetting(intent: Extract<RequesterPreferenceIntent, { operation: 'SET' }>): { content: string; reply: string } {
  return SETTINGS[`${intent.preference}:${intent.value}` as keyof typeof SETTINGS]
}

export function requesterPreferenceClearReply(preference: PresentationPreference, changed: boolean): string {
  if (!changed) return preference === 'ADDRESS' ? '你现在没有保存自定义称呼。' : '你现在没有保存这个偏好。'
  return {
    ADDRESS: '已取消自定义称呼。', DETAIL: '已恢复默认回答长度。',
    TONE: '已恢复默认语气。', EMOJI: '已恢复默认表情设置。',
  }[preference]
}
