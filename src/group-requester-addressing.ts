import { sanitizePublicDisplayName } from './public-display-name.js'
import type { ChatRequestContext } from './chat.js'

/** Presentation only: never resolve a name from an identity or speaker label. */
export function resolveGroupRequesterAddress(request: ChatRequestContext): string | null {
  return request.surface !== 'OWNER_CHAT' &&
    request.conversationType === 'GROUP' &&
    request.mention === 'MENTIONED' &&
    request.ownerAliasWake !== true
    ? sanitizePublicDisplayName(request.requesterRuntime?.publicDisplayName)
    : null
}

export function applyGroupRequesterAddress(text: string, displayName: string | null): {
  text: string
  alreadyAddressed: boolean
  fallbackApplied: boolean
} {
  if (displayName === null) return { text, alreadyAddressed: false, fallbackApplied: false }

  const start = text.trimStart()
  if (start.startsWith(`@${displayName}`)) {
    const afterMention = start.slice(displayName.length + 1)
    if (/^[\s，,:：!！、]/u.test(afterMention)) {
      const rest = afterMention.trimStart()
      const addressed = /^[，,:：!！、]/u.test(rest)
      return { text: `${displayName}${addressed ? '' : '，'}${rest}`, alreadyAddressed: false, fallbackApplied: true }
    }
  }
  const rest = start.startsWith(displayName) ? start.slice(displayName.length) : ''
  const alreadyAddressed = /^[\s]*[，,:：!！、]/u.test(rest)
  if (alreadyAddressed) return { text, alreadyAddressed: true, fallbackApplied: false }
  // The name is available to generation, never a mandatory final-output prefix.
  return { text, alreadyAddressed: false, fallbackApplied: false }
}
