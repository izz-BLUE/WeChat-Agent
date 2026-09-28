import {
  ASSISTANT_LABEL,
  GroupAmbientContext,
} from './group-ambient-context.js'
import type { AssistantMessageOrigin } from './assistant-message-origin.js'
import { observeGroupStyle, type GroupStyleProfile } from './group-style.js'

export const OWNER_GROUP_PARTICIPATION_MAX_ENTRIES = 12
export const OWNER_GROUP_PARTICIPATION_MAX_CHARS = 2400
export const OWNER_GROUP_PARTICIPATION_MAX_ASSISTANT_ENTRIES = 4
export const OWNER_GROUP_PARTICIPATION_MAX_ASSISTANT_CHARS = 600

export type OwnerGroupParticipationContextMode = 'CONTEXTUAL' | 'CONTEXT_FREE'

export interface OwnerGroupParticipationLine {
  speakerType: 'MEMBER' | 'ASSISTANT'
  speakerLabel: string
  text: string
  /** Trusted provenance for prior assistant speech; absent only for legacy Ambient. */
  assistantOrigin?: AssistantMessageOrigin
  /** True only for a generated, provider-safe member alias. */
  alias: boolean
}

/** Presentation-only context. Runtime keys and Ambient event identities never leave this module. */
export interface OwnerGroupParticipationContext {
  recentAmbient: readonly OwnerGroupParticipationLine[]
  groupStyle: GroupStyleProfile
  availableCount: number
  selectedCount: number
  contextMode: OwnerGroupParticipationContextMode
}

const INTERNAL_IDENTITY_MARKER = /(?:requesterId|senderId|conversationId|Signature|wxid|Memory\s*scope\s*key|CurrentSpeakerLabel|CURRENT_REQUESTER|@chatroom)/iu
const INTERNAL_ALIAS_MARKER = /(?:\bMEMBER_\d+\b|\bSPEAKER_\d+\b)/iu

/**
 * Read one target group's already-captured Ambient. The store performs the
 * existing TTL prune and selection; this projection strips event/runtime keys
 * and omits any line containing a known raw identity or identity marker.
 */
export function getOwnerGroupParticipationContext(
  ambient: GroupAmbientContext,
  conversationId: string,
  additionalForbiddenValues: readonly string[] = [],
): OwnerGroupParticipationContext {
  const entries = ambient.entries(conversationId)
  const selection = ambient.select(conversationId, {
    // Select across the store's existing bounded window first. The C2.3
    // projection below applies its own smaller two-channel budgets.
    limit: Number.MAX_SAFE_INTEGER,
    maxChars: Number.MAX_SAFE_INTEGER,
  })
  const entryById = new Map(entries.map((entry) => [entry.messageId, entry]))
  const selectedLineById = new Map(selection.lines
    .filter((line) => line.messageId !== undefined)
    .map((line) => [line.messageId!, line]))
  const entryIndexById = new Map(entries.map((entry, index) => [entry.messageId, index]))
  const forbiddenValues = [...new Set([
    conversationId,
    ...additionalForbiddenValues,
    ...entries.flatMap((entry) => [entry.speakerId, entry.replyToSpeakerId ?? '']),
  ].filter((value) => value.length > 0))]
    .sort((left, right) => right.length - left.length)

  const projectEntry = (messageId: string): OwnerGroupParticipationLine | undefined => {
    const entry = entryById.get(messageId)
    if (entry === undefined) return undefined
    const text = redactKnownIdentities(entry.text, forbiddenValues).trim()
    if (!text || INTERNAL_IDENTITY_MARKER.test(text) || INTERNAL_ALIAS_MARKER.test(text)) return undefined

    const isAssistant = entry.speakerType === 'ASSISTANT'
    const selectedLine = selectedLineById.get(messageId)
    if (!isAssistant && selectedLine === undefined) return undefined
    const publicDisplayName = isAssistant
      ? undefined
      : safePresentationName(selectedLine?.publicDisplayName, forbiddenValues)
    const speakerLabel = isAssistant
      ? ASSISTANT_LABEL
      : publicDisplayName ?? selectedLine!.label
    if (INTERNAL_IDENTITY_MARKER.test(speakerLabel)) return undefined
    return {
      speakerType: entry.speakerType,
      speakerLabel,
      text,
      ...(isAssistant && entry.assistantOrigin !== undefined
        ? { assistantOrigin: entry.assistantOrigin }
        : {}),
      alias: !isAssistant && publicDisplayName === undefined,
    }
  }

  const selected: Array<{ line: OwnerGroupParticipationLine; sourceIndex: number; chars: number }> = []
  let assistantCount = 0
  let assistantChars = 0
  const recentAssistantEntries = entries
    .filter((entry) => entry.speakerType === 'ASSISTANT')
    .slice(-OWNER_GROUP_PARTICIPATION_MAX_ASSISTANT_ENTRIES)
    .reverse()
  for (const entry of recentAssistantEntries) {
    const line = projectEntry(entry.messageId)
    if (line === undefined) continue
    const chars = line.speakerLabel.length + line.text.length + 2
    if (assistantCount >= OWNER_GROUP_PARTICIPATION_MAX_ASSISTANT_ENTRIES ||
        chars > OWNER_GROUP_PARTICIPATION_MAX_ASSISTANT_CHARS ||
        assistantChars + chars > OWNER_GROUP_PARTICIPATION_MAX_ASSISTANT_CHARS) continue
    selected.push({ line, sourceIndex: entryIndexById.get(entry.messageId) ?? 0, chars })
    assistantCount += 1
    assistantChars += chars
  }

  let selectedChars = assistantChars
  for (const line of [...selection.lines].reverse()) {
    if (line.messageId === undefined || entryById.get(line.messageId)?.speakerType !== 'MEMBER') continue
    if (selected.length >= OWNER_GROUP_PARTICIPATION_MAX_ENTRIES) break
    const projected = projectEntry(line.messageId)
    if (projected === undefined) continue
    const chars = projected.speakerLabel.length + projected.text.length + 2
    if (chars > OWNER_GROUP_PARTICIPATION_MAX_CHARS ||
        selectedChars + chars > OWNER_GROUP_PARTICIPATION_MAX_CHARS) continue
    selected.push({ line: projected, sourceIndex: entryIndexById.get(line.messageId) ?? 0, chars })
    selectedChars += chars
  }

  // Reapply the total hard bounds at the final presentation projection. If a
  // whole line does not fit, omit it; never truncate text used by duplicate guards.
  const bounded: typeof selected = []
  let boundedChars = 0
  let boundedAssistantCount = 0
  let boundedAssistantChars = 0
  for (const item of [...selected].sort((left, right) => right.sourceIndex - left.sourceIndex)) {
    if (bounded.length >= OWNER_GROUP_PARTICIPATION_MAX_ENTRIES) continue
    if (boundedChars + item.chars > OWNER_GROUP_PARTICIPATION_MAX_CHARS) continue
    if (item.line.speakerType === 'ASSISTANT' &&
        (boundedAssistantCount >= OWNER_GROUP_PARTICIPATION_MAX_ASSISTANT_ENTRIES ||
          boundedAssistantChars + item.chars > OWNER_GROUP_PARTICIPATION_MAX_ASSISTANT_CHARS)) continue
    bounded.push(item)
    boundedChars += item.chars
    if (item.line.speakerType === 'ASSISTANT') {
      boundedAssistantCount += 1
      boundedAssistantChars += item.chars
    }
  }
  bounded.sort((left, right) => left.sourceIndex - right.sourceIndex)
  const recentAmbient = bounded.map((item) => item.line)

  const groupStyle = observeGroupStyle({
    recentGroupContext: [],
    groupAmbientContext: entries.map((entry) => ({
      text: entry.text,
      speakerType: entry.speakerType,
      eventId: entry.messageId,
    })),
  })

  return {
    recentAmbient,
    groupStyle,
    availableCount: selection.availableCount,
    selectedCount: recentAmbient.length,
    contextMode: recentAmbient.some((line) => line.speakerType === 'MEMBER') ? 'CONTEXTUAL' : 'CONTEXT_FREE',
  }
}

export function emptyOwnerGroupParticipationContext(): OwnerGroupParticipationContext {
  return {
    recentAmbient: [],
    groupStyle: observeGroupStyle({ recentGroupContext: [], groupAmbientContext: [] }),
    availableCount: 0,
    selectedCount: 0,
    contextMode: 'CONTEXT_FREE',
  }
}

function redactKnownIdentities(text: string, values: readonly string[]): string {
  return values.reduce((safe, value) => safe.split(value).join('[REDACTED_INTERNAL_VALUE]'), text)
}

function safePresentationName(value: string | null | undefined, forbiddenValues: readonly string[]): string | undefined {
  if (value === undefined || value === null) return undefined
  const safe = redactKnownIdentities(value, forbiddenValues).trim()
  return safe.length > 0 && !INTERNAL_IDENTITY_MARKER.test(safe) ? safe : undefined
}

export function ownerGroupParticipationAmbientChars(context: OwnerGroupParticipationContext): number {
  return context.recentAmbient.reduce((total, line) => total + line.speakerLabel.length + line.text.length + 2, 0)
}

export function ownerGroupParticipationAssistantRecentCount(context: OwnerGroupParticipationContext): number {
  return context.recentAmbient.filter((line) => line.speakerType === 'ASSISTANT').length
}

export function ownerGroupParticipationForbiddenAliases(context: OwnerGroupParticipationContext): string[] {
  return context.recentAmbient
    .filter((line) => line.speakerType === 'MEMBER' && line.alias)
    .map((line) => line.speakerLabel)
}
