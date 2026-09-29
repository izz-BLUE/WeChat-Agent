import { sanitizePublicDisplayName } from './public-display-name.js'
import type { ConversationType, PublicDisplayNameSource } from './message-contract.js'

/**
 * Trusted facts for the current requester. Raw ids stay inside the runtime and
 * memory scope machinery; the provider receives only the stable speaker label
 * plus the current display metadata.
 */
export interface RequesterRuntimeContext {
  conversationType: ConversationType
  conversationId: string
  requesterId: string
  requesterSource: string
  speakerLabel: string
  publicDisplayName: string | null
  publicDisplayNameSource: PublicDisplayNameSource
  /** Requester-scoped preferred address resolved from authorized personal Memory. */
  preferredAddressName?: string | null
  preferredAddressSource?: 'MEMORY_SELF_DECLARED' | 'NONE'
}

/**
 * A compact system-level fact shared by initial generation and every rewrite.
 * The resolver's current value is authoritative presentation metadata; it never
 * grants authority and never changes the identity/scope key.
 */
export function formatRequesterRuntimeFacts(
  context: RequesterRuntimeContext | undefined,
): string {
  if (context === undefined || context.conversationType !== 'GROUP') {
    return ''
  }

  const displayName = sanitizePublicDisplayName(context.publicDisplayName)
  const preferredAddressName = sanitizePublicDisplayName(context.preferredAddressName)
  if (displayName === null && preferredAddressName === null) {
    return ''
  }
  return [
    '[Current Requester Profile: TRUSTED_RUNTIME_FACT]',
    `CURRENT_REQUESTER_SPEAKER_LABEL=${context.speakerLabel}`,
    `CURRENT_REQUESTER_IDENTITY_TOKEN=${context.speakerLabel}`,
    'CURRENT_REQUESTER_IDENTITY=TRUSTED_RUNTIME_IDENTITY',
    'CURRENT_REQUESTER_IDENTITY_SOURCE=TRUSTED_RUNTIME',
    `CURRENT_GROUP_DISPLAY_NAME=${displayName ?? 'NONE'}`,
    `CURRENT_GROUP_DISPLAY_NAME_SOURCE=${displayName === null ? 'NONE' : context.publicDisplayNameSource}`,
    'DISPLAY_NAME_IS_PRESENTATION_ONLY=true',
    'DISPLAY_NAME_IS_NOT_AUTHORIZATION=true',
    'DISPLAY_NAME_IS_NOT_MEMORY_SCOPE_KEY=true',
    `PREFERRED_ADDRESS_NAME=${preferredAddressName ?? 'NONE'}`,
    `PREFERRED_ADDRESS_SOURCE=${preferredAddressName === null ? 'NONE' : context.preferredAddressSource ?? 'MEMORY_SELF_DECLARED'}`,
    'REQUESTER_NAMES_REFER_TO_SAME_SUBJECT=true',
    `PREFERRED_FORM_OF_ADDRESS=${preferredAddressName ?? displayName ?? 'NONE'}`,
    'CURRENT_DISPLAY_NAME_PRECEDENCE=ROOM_DATA>LOCAL_BINDING>LEGACY_RUNTIME>NONE',
  ].join('\n')
}
