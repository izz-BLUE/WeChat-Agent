import {
  ASSISTANT_LABEL,
  GroupAmbientContext,
} from './group-ambient-context.js'
import { observeGroupStyle, type GroupStyleProfile } from './group-style.js'

export const OWNER_GROUP_PARTICIPATION_MAX_ENTRIES = 12
export const OWNER_GROUP_PARTICIPATION_MAX_CHARS = 2400

export type OwnerGroupParticipationContextMode = 'CONTEXTUAL' | 'CONTEXT_FREE'

export interface OwnerGroupParticipationLine {
  speakerType: 'MEMBER' | 'ASSISTANT'
  speakerLabel: string
  text: string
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
    limit: OWNER_GROUP_PARTICIPATION_MAX_ENTRIES,
    maxChars: OWNER_GROUP_PARTICIPATION_MAX_CHARS,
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

  const candidateIds: string[] = []
  const candidateIdSet = new Set<string>()
  const addCandidate = (messageId: string): void => {
    if (!candidateIdSet.has(messageId) && entryById.has(messageId)) {
      candidateIdSet.add(messageId)
      candidateIds.push(messageId)
    }
  }
  // Keep the latest few SENT assistant messages even when the general
  // information-quality selector spends its budget on member messages.
  for (const entry of entries.filter((item) => item.speakerType === 'ASSISTANT').slice(-4).reverse()) {
    addCandidate(entry.messageId)
  }
  // The Ambient selector ranks useful recent lines; add selected member lines
  // newest first so assistant history cannot crowd out the current topic.
  for (const line of [...selection.lines].reverse()) {
    if (line.messageId === undefined) continue
    if (entryById.get(line.messageId)?.speakerType === 'MEMBER') addCandidate(line.messageId)
  }

  const selected: Array<{ line: OwnerGroupParticipationLine; sourceIndex: number }> = []
  let ambientChars = 0
  for (const messageId of candidateIds) {
    const entry = entryById.get(messageId)
    if (entry === undefined) continue

    const text = redactKnownIdentities(entry.text, forbiddenValues).trim()
    if (!text || INTERNAL_IDENTITY_MARKER.test(text) || INTERNAL_ALIAS_MARKER.test(text)) continue

    const isAssistant = entry.speakerType === 'ASSISTANT'
    const selectedLine = selectedLineById.get(messageId)
    if (!isAssistant && selectedLine === undefined) continue
    const publicDisplayName = isAssistant
      ? undefined
      : safePresentationName(selectedLine?.publicDisplayName, forbiddenValues)
    const speakerLabel = isAssistant
      ? ASSISTANT_LABEL
      : publicDisplayName ?? selectedLine!.label
    if (INTERNAL_IDENTITY_MARKER.test(speakerLabel)) continue

    const lineChars = speakerLabel.length + text.length + 2
    if (lineChars > OWNER_GROUP_PARTICIPATION_MAX_CHARS ||
        ambientChars + lineChars > OWNER_GROUP_PARTICIPATION_MAX_CHARS) continue
    selected.push({
      line: {
        speakerType: entry.speakerType,
        speakerLabel,
        text,
        alias: !isAssistant && publicDisplayName === undefined,
      },
      sourceIndex: entryIndexById.get(messageId) ?? 0,
    })
    ambientChars += lineChars
  }
  selected.sort((left, right) => left.sourceIndex - right.sourceIndex)
  const recentAmbient = selected.map((item) => item.line)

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
