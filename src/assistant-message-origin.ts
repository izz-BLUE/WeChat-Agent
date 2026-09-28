/** Trusted runtime provenance for assistant speech recorded in short-term group context. */
export const ASSISTANT_MESSAGE_ORIGINS = [
  'GROUP_REPLY',
  'OWNER_COMMANDED_DISPATCH',
  'AMBIENT_NAME_TRIGGERED_REPLY',
  'PROACTIVE_MESSAGE',
] as const

export type AssistantMessageOrigin = (typeof ASSISTANT_MESSAGE_ORIGINS)[number]

export function isAssistantMessageOrigin(value: unknown): value is AssistantMessageOrigin {
  return typeof value === 'string' &&
    ASSISTANT_MESSAGE_ORIGINS.includes(value as AssistantMessageOrigin)
}
