export const SUPPORTED_TEXT_MESSAGE_TYPE = 1
export const SUPPORTED_QUOTED_TEXT_MESSAGE_TYPE = 49
export const MAX_QUOTED_CONTEXT_CHARACTERS = 4096

export type GroupImageGenerationAdmission =
  | { status: 'NOT_AUTHORIZED' | 'INVALID_PROMPT' | 'EDIT_INVALID_PROMPT' | 'BUSY' | 'PLANNED_CLARIFY' | 'PLANNED_NONE' }
  | { status: 'PLANNED_VIEW'; referenceId?: string }
  | { status: 'AUTHORIZED' | 'EDIT_AUTHORIZED' | 'PLANNED_GENERATE' | 'PLANNED_EDIT'; grantId: string; prompt: string; outputFile: string; referenceId?: string }

export function isGroupImageReferenceId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{12}$/u.test(value)
}

export function isGroupImageGrantId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{32}$/u.test(value)
}

function normalizeGroupImageGeneration(value: unknown): GroupImageGenerationAdmission {
  const wire = value as Partial<{ status: unknown; grantId: unknown; prompt: unknown; outputFile: unknown; referenceId: unknown }> | null
  if (wire?.status === 'INVALID_PROMPT' || wire?.status === 'EDIT_INVALID_PROMPT' || wire?.status === 'BUSY' ||
      wire?.status === 'PLANNED_CLARIFY' || wire?.status === 'PLANNED_NONE') {
    return { status: wire.status }
  }
  if (wire?.status === 'PLANNED_VIEW' && (wire.referenceId === undefined || isGroupImageReferenceId(wire.referenceId))) {
    return { status: wire.status, referenceId: wire.referenceId }
  }
  if ((wire?.status === 'AUTHORIZED' || wire?.status === 'EDIT_AUTHORIZED' ||
      wire?.status === 'PLANNED_GENERATE' || wire?.status === 'PLANNED_EDIT') &&
      isGroupImageGrantId(wire.grantId) &&
      typeof wire.prompt === 'string' && wire.prompt.trim() && wire.prompt.length <= 2000 &&
      !wire.prompt.includes('\0') && typeof wire.outputFile === 'string' &&
      (wire.referenceId === undefined || (wire.status === 'PLANNED_EDIT' && isGroupImageReferenceId(wire.referenceId)))) {
    return { status: wire.status, grantId: wire.grantId, prompt: wire.prompt, outputFile: wire.outputFile,
      referenceId: typeof wire.referenceId === 'string' ? wire.referenceId : undefined }
  }
  return { status: 'NOT_AUTHORIZED' }
}

/**
 * Who the runtime says authored the quoted message, decided by the Hook and
 * carried on the wire. The Agent normalizes this enum and never infers it from
 * quoted text, display names, memory or content similarity; anything that is
 * not an exact enum member is UNKNOWN. It is relation metadata only: it never
 * re-attributes identity, never grants authority and never changes any
 * downstream scope.
 */
export type QuotedSpeakerRelation = 'CURRENT_REQUESTER' | 'OTHER_MEMBER' | 'ASSISTANT' | 'UNKNOWN'

/**
 * The normalized quote body. `text` is untrusted conversation data;
 * `speakerRelation` is the trusted runtime relation fact between the quoted
 * message and the current requester — and nothing else.
 */
export interface QuotedContext {
  text: string
  speakerRelation: QuotedSpeakerRelation
}

import {
  ABSENT_BOT_MENTION_SPANS,
  canonicalUserText,
  resolveBotMentionSpans,
  resolveUserContentSpan,
  type BotMentionSpanFacts,
  type UserContentSpanFacts,
} from './canonical-user-text.js'
import { sanitizePublicDisplayName } from './public-display-name.js'

/**
 * Wire kind of the passive ambient event.
 *
 * It is deliberately a second envelope kind rather than a flag on
 * `INBOUND_MESSAGE`: the two events carry different authority, and an additive
 * kind keeps an older Agent that does not know it from misreading group chatter
 * as a request. The active kind stays exactly what it was.
 */
export const PASSIVE_CONTEXT_KIND = 'PASSIVE_CONTEXT_ONLY'
export const DIRECT_OWNER_FIELD_VERIFIED = 'DIRECT_OWNER_FIELD_VERIFIED'

export type ConversationType = 'DIRECT' | 'GROUP'

/**
 * Why the runtime's unified explicit-address verdict holds.
 *
 * Provenance ONLY — for logs, tests, forensics and statistics. Every decision
 * reads `explicitlyAddressed`; NATIVE_MENTION and TEXT_MENTION are
 * indistinguishable from the moment the verdict is normalized, so they share one
 * mention policy, one dispatch path, one context/suppression/continuity path, one
 * model call and one outbound path. Nothing may branch on this value.
 */
export type ActivationSource = 'NATIVE_MENTION' | 'TEXT_MENTION' | 'NONE'

export type PublicDisplayNameSource = 'ROOM_DATA' | 'LOCAL_BINDING' | 'LEGACY_RUNTIME' | 'NONE'

/** The only roles the trusted runtime can decide. */
export type RequesterRole = 'OWNER' | 'MEMBER'

export type ImageAssociationStatus = 'AMBIGUOUS' | 'UNAVAILABLE' | 'UNSUPPORTED_REFERENCE' | 'INTENT_UNCERTAIN'

/** Raw fields emitted by the current WeixinHook message event. */
export interface RawHookMessage {
  groupImageGeneration?: unknown
  groupVoiceAuthorized?: unknown
  requestDeadlineAtMs?: number
  /** Trusted Runtime selection outcome, separate from untrusted chat text. */
  imageAssociationStatus?: ImageAssociationStatus
  msgId: string | number
  type: number
  timestamp: number
  from: string
  wxid: string
  content: string
  signature: string
  /** Optional, untrusted refermsg body emitted only by the strict Native quote path. */
  quotedContext?: unknown
  senderName?: string | null
  isMentioned?: boolean | null
  /**
   * Runtime identity decision carried on the wire. The C# runtime is the single
   * producer; these fields are the only authoritative source of GROUP identity.
   */
  conversationType?: string | null
  conversationId?: string | null
  senderId?: string | null
  requesterId?: string | null
  requesterSource?: string | null
  /** C#-only trusted target for a verified OWNER DIRECT request. */
  privateDispatchTargetConversationId?: string | null
  /**
   * Owner decision carried on the wire. The role is compared by the runtime
   * against operator configuration; the Agent states the fact and never
   * re-derives it from text, nicknames or model output.
   */
  requesterRole?: string | null
  ownerConfigured?: boolean | null
  /** Runtime-supplied Owner display label; it never authorizes the requester by itself. */
  ownerDisplayName?: string | null
  /** Optional additive trusted Creator display label; older runtimes omit it. */
  assistantCreatorDisplayName?: string | null
  /** Local operator-bound public display metadata; never identity or authority. */
  publicDisplayName?: string | null
  /** Provenance of the runtime display metadata; never an identity key. */
  publicDisplayNameSource?: string | null
  /**
   * Confirmed BOT mention token spans over `content`, in UTF-16 code units, as
   * produced by the runtime's single mention scan. Optional additive field: an
   * older runtime omits it, which the Agent records as an absent claim (chat still
   * works, memory side effects do not). It carries no identity, no name and no
   * text — only offsets.
   */
  botMentionSpans?: ReadonlyArray<{ start?: unknown; length?: unknown }> | null
  /** Trusted GROUP user-content suffix coordinates over the raw `content`. */
  userContentSpan?: { start?: unknown; length?: unknown } | null
  /**
   * The runtime's UNIFIED "the user explicitly addressed the bot" verdict.
   *
   * It covers both the runtime's own mention token and a hand-written `@` + the
   * bot's display name in the current user body. Optional additive field: an older
   * runtime omits it, and the Agent then derives the verdict from the existing
   * `isMentioned` convention, so a native mention can never be lost to the upgrade.
   *
   * It is deliberately NOT a substitute for `isMentioned`: a text mention carries
   * `isMentioned === false`, so nothing can mistake a hand-written name for a
   * runtime-proven native token.
   */
  explicitlyAddressed?: boolean | null
  /** Provenance of `explicitlyAddressed`; never an input to any decision. */
  activationSource?: string | null
}

export interface InboundMessage {
  groupVoiceAuthorized?: true
  groupImageGeneration?: GroupImageGenerationAdmission
  requestDeadlineAtMs?: number
  imageAssociationStatus?: ImageAssociationStatus
  messageId: string
  conversationType: ConversationType
  conversationId: string
  senderId: string
  /** Agent business requester identity. GROUP: canonical runtime signature. */
  requesterId: string
  requesterSource: string
  /** Trusted runtime role fact; the Agent never re-judges it. */
  requesterRole: RequesterRole
  ownerConfigured: boolean
  /** Trusted runtime Owner display label; only paired with ownerConfigured for Owner facts. */
  ownerDisplayName: string | null
  /** Trusted runtime Creator display label; absent on older runtimes. */
  assistantCreatorDisplayName?: string | null
  /** Provider-facing public display metadata; never requester/role/memory input. */
  publicDisplayName: string | null
  /** Trusted provenance of publicDisplayName; never an identity or authorization fact. */
  publicDisplayNameSource: PublicDisplayNameSource
  /** Optional C# runtime target; only verified OWNER DIRECT may consume it. */
  privateDispatchTargetConversationId?: string | null
  senderName: string | null
  text: string
  /**
   * The wire body exactly as the runtime sent it, before the trim applied to `text`.
   *
   * Bot mention spans are UTF-16 offsets into the RAW body — the runtime scans that
   * string, before any trim, newline normalization or canonicalization — so a
   * consumer that uses them must slice this value. Slicing `text` instead would
   * shift every offset whenever the body carries leading or trailing whitespace
   * (a trailing newline or mention separator is enough), which is why the raw body
   * is carried rather than reconstructed.
   */
  rawText: string
  /** Explicitly quoted conversation data; never identity, authority or current text. */
  quotedContext?: QuotedContext | null
  isMentioned: boolean | null
  /**
   * THE unified admission fact: the runtime decided the user explicitly addressed
   * the bot, natively or with a hand-written `@` + its name.
   *
   * It is the only field the mention policy may read. `isMentioned` keeps its exact
   * native meaning next to it, for evidence and diagnostics.
   */
  explicitlyAddressed: boolean
  /** Why, for provenance only; `NONE` when `explicitlyAddressed` is false. */
  activationSource: ActivationSource
  timestamp: number
  rawMessageType: number
  /**
   * Whether the runtime's bot mention span claim can be used, and the spans.
   *
   * Resolved once here, from the wire, against the raw body. It is a trust verdict,
   * not a rejection: an invalid or absent claim never drops the message (chat must
   * keep working on an older wire), it only forbids the side effects that depend on
   * knowing which framing belongs to the bot.
   */
  botMentionSpans: BotMentionSpanFacts
  /** Resolved trusted suffix claim over `rawText`; no framing is guessed. */
  userContentSpan: UserContentSpanFacts
}

export type NormalizationResult =
  | { status: 'VALID'; message: InboundMessage }
  | { status: 'INVALID'; reason: string; rawMessageType: number }
  | { status: 'UNSUPPORTED'; reason: string; rawMessageType: number }

/**
 * An ordinary group message admitted only as ambient context.
 *
 * It is the group-scoped subset of `InboundMessage`, and the omissions are the
 * point: there is no requester role, no owner configuration and no owner display
 * metadata, because a passive event decides nothing. Nothing downstream can read
 * an authorization fact off it, so group chatter can never become a request.
 */
export interface PassiveContextMessage {
  messageId: string
  conversationType: 'GROUP'
  conversationId: string
  /** Speaker identity. GROUP: the canonical runtime sender identity (Signature). */
  senderId: string
  requesterId: string
  requesterSource: string
  /** Provider-facing public display metadata; carries no authority. */
  publicDisplayName: string | null
  /** Trusted provenance of publicDisplayName; never an identity key. */
  publicDisplayNameSource?: PublicDisplayNameSource
  text: string
  timestamp: number
  rawMessageType: number
}

export type PassiveNormalizationResult =
  | { status: 'VALID'; message: PassiveContextMessage }
  | { status: 'INVALID'; reason: string; rawMessageType: number }
  | { status: 'UNSUPPORTED'; reason: string; rawMessageType: number }

function normalized(value: string | number | null | undefined): string {
  return value === null || value === undefined ? '' : String(value).trim()
}

function resolveConversationType(raw: RawHookMessage, conversationId: string): ConversationType {
  const wireType = normalized(raw.conversationType).toUpperCase()
  if (wireType === 'GROUP' || wireType === 'DIRECT') {
    return wireType
  }

  // Legacy envelopes carry no wire decision; the conversation suffix is the only
  // remaining signal and it classifies the conversation, not the requester.
  return conversationId.endsWith('@chatroom') ? 'GROUP' : 'DIRECT'
}

type IdentityResolution =
  | {
      status: 'VALID'
      senderId: string
      requesterId: string
      requesterSource: string
      requesterRole: RequesterRole
      ownerConfigured: boolean
      ownerDisplayName: string | null
      assistantCreatorDisplayName: string | null
    }
  | { status: 'INVALID'; reason: string }

function wireRequesterRole(value: string | null | undefined): RequesterRole | null {
  const role = normalized(value).toUpperCase()
  return role === 'OWNER' || role === 'MEMBER' ? role : null
}

function resolveIdentity(
  raw: RawHookMessage,
  conversationType: ConversationType,
  conversationId: string,
): IdentityResolution {
  const wireSenderId = normalized(raw.senderId)
  const wireRequesterId = normalized(raw.requesterId)
  const wireSource = normalized(raw.requesterSource)
  const ownerDisplayName = normalized(raw.ownerDisplayName) || null
  const assistantCreatorDisplayName = normalized(raw.assistantCreatorDisplayName) || null

  if (conversationType === 'GROUP') {
    // GROUP identity is decided once by the runtime. The Agent consumes the wire
    // decision and must never re-derive it from signature/wxid: a missing wire
    // identity is a fail-closed condition, not a reason to guess.
    if (!wireSenderId) {
      return { status: 'INVALID', reason: 'GROUP_SENDER_IDENTITY_MISSING' }
    }
    if (!wireRequesterId) {
      return { status: 'INVALID', reason: 'GROUP_REQUESTER_IDENTITY_MISSING' }
    }
    if (wireSenderId !== wireRequesterId) {
      return { status: 'INVALID', reason: 'GROUP_SENDER_REQUESTER_MISMATCH' }
    }
    if (wireRequesterId === conversationId) {
      return { status: 'INVALID', reason: 'GROUP_REQUESTER_EQUALS_CONVERSATION' }
    }

    // The owner decision is part of the same trusted contract. A missing or
    // unknown role is a producer defect, not an invitation to guess a role.
    const requesterRole = wireRequesterRole(raw.requesterRole)
    if (requesterRole === null) {
      return { status: 'INVALID', reason: 'GROUP_REQUESTER_ROLE_INVALID' }
    }
    if (typeof raw.ownerConfigured !== 'boolean') {
      return { status: 'INVALID', reason: 'GROUP_OWNER_CONFIG_FLAG_INVALID' }
    }
    if (requesterRole === 'OWNER' && raw.ownerConfigured !== true) {
      return { status: 'INVALID', reason: 'GROUP_OWNER_ROLE_WITHOUT_CONFIG' }
    }

    return {
      status: 'VALID',
      senderId: wireSenderId,
      requesterId: wireRequesterId,
      requesterSource: wireSource || 'UNKNOWN',
      requesterRole,
      ownerConfigured: raw.ownerConfigured,
      ownerDisplayName,
      assistantCreatorDisplayName,
    }
  }

  // DIRECT owner admission is an additive trusted wire contract. The Agent may
  // consume this fact, but it may not recreate it from the legacy fields, text or
  // display metadata. Any incomplete claim falls through to ordinary unverified
  // DIRECT semantics.
  const directRole = wireRequesterRole(raw.requesterRole)
  if (wireSource === DIRECT_OWNER_FIELD_VERIFIED &&
      wireSenderId.length > 0 &&
      wireRequesterId.length > 0 &&
      wireSenderId === wireRequesterId &&
      directRole === 'OWNER' &&
      raw.ownerConfigured === true &&
      conversationId !== wireRequesterId) {
    return {
      status: 'VALID',
      senderId: wireSenderId,
      requesterId: wireRequesterId,
      requesterSource: DIRECT_OWNER_FIELD_VERIFIED,
      requesterRole: 'OWNER',
      ownerConfigured: true,
      ownerDisplayName,
      assistantCreatorDisplayName,
    }
  }

  // DIRECT identity semantics are still unverified. The legacy derivation stays
  // here, isolated from the GROUP contract and explicitly labelled as legacy.
  // An unverified identity can never claim the owner role, whatever the wire says.
  const legacySenderId = wireSenderId || normalized(raw.signature) || normalized(raw.wxid)
  if (!legacySenderId) {
    return { status: 'INVALID', reason: 'SENDER_ID_MISSING' }
  }

  return {
    status: 'VALID',
    senderId: legacySenderId,
    requesterId: wireRequesterId || legacySenderId,
    requesterSource: wireSource || 'DIRECT_IDENTITY_UNVERIFIED',
    requesterRole: 'MEMBER',
    ownerConfigured: raw.ownerConfigured === true,
    ownerDisplayName,
    assistantCreatorDisplayName,
  }
}

/**
 * Normalizes the runtime's unified explicit-address verdict.
 *
 * Two wire shapes are supported and they must never disagree about admission:
 *
 *  - a current runtime publishes `explicitlyAddressed` (with `activationSource`);
 *  - an older runtime publishes only `isMentioned`, which was the single native
 *    admission fact before this contract existed.
 *
 * A native mention is the stronger, structurally proven signal, so
 * `isMentioned === true` implies the verdict whatever else arrives — an upgrade
 * can therefore never lose an existing native mention, and a contradictory
 * `explicitlyAddressed: false` never revokes one. A `TEXT_MENTION` source label is
 * only ever attached to a verdict that is true, and only when the wire did not
 * claim a native one.
 */
export function resolveExplicitAddress(
  raw: Pick<RawHookMessage, 'isMentioned' | 'explicitlyAddressed' | 'activationSource'>,
): { explicitlyAddressed: boolean; activationSource: ActivationSource } {
  if (raw.isMentioned === true) {
    return { explicitlyAddressed: true, activationSource: 'NATIVE_MENTION' }
  }
  if (raw.explicitlyAddressed === true) {
    return {
      explicitlyAddressed: true,
      activationSource: 'TEXT_MENTION',
    }
  }
  return { explicitlyAddressed: false, activationSource: 'NONE' }
}

export function normalizeRawHookMessage(raw: RawHookMessage): NormalizationResult {
  if (raw.requestDeadlineAtMs !== undefined && (!Number.isSafeInteger(raw.requestDeadlineAtMs) || raw.requestDeadlineAtMs <= 0 ||
      raw.type !== 1 || raw.conversationType !== 'GROUP' || !resolveExplicitAddress(raw).explicitlyAddressed)) {
    return { status: 'INVALID', reason: 'INVALID_REQUEST_DEADLINE', rawMessageType: raw.type }
  }
  if (raw.imageAssociationStatus !== undefined &&
      (!['AMBIGUOUS', 'UNAVAILABLE', 'UNSUPPORTED_REFERENCE', 'INTENT_UNCERTAIN'].includes(raw.imageAssociationStatus) ||
       raw.conversationType !== 'GROUP' || !resolveExplicitAddress(raw).explicitlyAddressed)) {
    return { status: 'INVALID', reason: 'INVALID_IMAGE_ASSOCIATION_STATUS', rawMessageType: raw.type }
  }
  if (raw.type !== SUPPORTED_TEXT_MESSAGE_TYPE && raw.type !== SUPPORTED_QUOTED_TEXT_MESSAGE_TYPE) {
    return {
      status: 'UNSUPPORTED',
      reason: 'RAW_MESSAGE_TYPE_NOT_SUPPORTED',
      rawMessageType: raw.type,
    }
  }

  const messageId = normalized(raw.msgId)
  const conversationId = normalized(raw.conversationId) || normalized(raw.from)
  const conversationType = resolveConversationType(raw, conversationId)
  const rawText = raw.content ?? ''
  const text = normalized(rawText)
  const quotedContext = raw.type === SUPPORTED_QUOTED_TEXT_MESSAGE_TYPE
    ? normalizeQuotedContext(raw.quotedContext)
    : null
  const userContentSpan = resolveUserContentSpan(rawText, raw.userContentSpan)

  if (!messageId) {
    return { status: 'INVALID', reason: 'MESSAGE_ID_MISSING', rawMessageType: raw.type }
  }
  if (!conversationId) {
    return { status: 'INVALID', reason: 'CONVERSATION_ID_MISSING', rawMessageType: raw.type }
  }
  if (!text) {
    return { status: 'INVALID', reason: 'TEXT_EMPTY', rawMessageType: raw.type }
  }
  if (!Number.isFinite(raw.timestamp) || raw.timestamp < 0) {
    return { status: 'INVALID', reason: 'TIMESTAMP_INVALID', rawMessageType: raw.type }
  }

  const identity = resolveIdentity(raw, conversationType, conversationId)
  if (identity.status === 'INVALID') {
    return { status: 'INVALID', reason: identity.reason, rawMessageType: raw.type }
  }

  // The unified verdict is normalized next to the identity decision it belongs to,
  // so every consumer downstream reads the same fact. A DIRECT message can never
  // carry it: only the verified-owner DIRECT contract is admitted there, and that
  // path has its own policy branch.
  const activation = conversationType === 'GROUP'
    ? resolveExplicitAddress(raw)
    : { explicitlyAddressed: false as const, activationSource: 'NONE' as const }

  return {
    status: 'VALID',
    message: {
      ...(raw.imageAssociationStatus === undefined ? {} : { imageAssociationStatus: raw.imageAssociationStatus }),
      ...(raw.requestDeadlineAtMs === undefined ? {} : { requestDeadlineAtMs: raw.requestDeadlineAtMs }),
      ...(raw.groupVoiceAuthorized === true ? { groupVoiceAuthorized: true as const } : {}),
      ...(raw.groupImageGeneration === undefined ? {} : {
        groupImageGeneration: normalizeGroupImageGeneration(raw.groupImageGeneration),
      }),
      messageId,
      conversationType,
      conversationId,
      senderId: identity.senderId,
      requesterId: identity.requesterId,
      requesterSource: identity.requesterSource,
      requesterRole: identity.requesterRole,
      ownerConfigured: identity.ownerConfigured,
      ownerDisplayName: identity.ownerDisplayName,
      assistantCreatorDisplayName: identity.assistantCreatorDisplayName,
      publicDisplayName: conversationType === 'GROUP'
        ? sanitizePublicDisplayName(raw.publicDisplayName)
        : null,
      publicDisplayNameSource: conversationType === 'GROUP'
        ? normalizePublicDisplayNameSource(raw.publicDisplayNameSource, raw.publicDisplayName)
        : 'NONE',
      privateDispatchTargetConversationId: normalized(raw.privateDispatchTargetConversationId) || null,
      senderName: normalized(raw.senderName) || null,
      text,
      rawText,
      quotedContext,
      isMentioned: raw.isMentioned ?? null,
      explicitlyAddressed: activation.explicitlyAddressed,
      activationSource: activation.activationSource,
      timestamp: raw.timestamp,
      rawMessageType: raw.type,
      // Resolved against the RAW body: the spans index that string, so validating
      // them against the trimmed view would invalidate every claim on a body with
      // padding.
      botMentionSpans: resolveBotMentionSpans(rawText, raw.botMentionSpans, userContentSpan),
      userContentSpan,
    },
  }
}

/**
 * The wire relation is consumed as an exact enum. No case folding, trimming or
 * alias mapping: a value the runtime did not spell exactly is UNKNOWN, and the
 * quote body survives regardless — the relation fallback is fail-soft by design.
 */
function normalizeQuotedSpeakerRelation(value: unknown): QuotedSpeakerRelation {
  return value === 'CURRENT_REQUESTER' || value === 'OTHER_MEMBER' || value === 'ASSISTANT'
    ? value
    : 'UNKNOWN'
}

function normalizeQuotedContext(value: unknown): QuotedContext | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null
  }
  const record = value as Record<string, unknown>
  const candidate = record.text
  if (typeof candidate !== 'string' || candidate.length > MAX_QUOTED_CONTEXT_CHARACTERS) {
    return null
  }
  const text = candidate.trim()
  if (text.length === 0 || text.length > MAX_QUOTED_CONTEXT_CHARACTERS) {
    return null
  }
  return { text, speakerRelation: normalizeQuotedSpeakerRelation(record.speakerRelation) }
}

export function isVerifiedOwnerDirect(message: Pick<InboundMessage,
  'conversationType' | 'senderId' | 'requesterId' | 'requesterSource' | 'requesterRole' |
  'ownerConfigured' | 'conversationId'>): boolean {
  return message.conversationType === 'DIRECT' &&
    message.requesterSource === DIRECT_OWNER_FIELD_VERIFIED &&
    message.requesterRole === 'OWNER' &&
    message.ownerConfigured === true &&
    message.senderId.length > 0 &&
    message.requesterId.length > 0 &&
    message.senderId === message.requesterId &&
    message.conversationId.length > 0 &&
    message.conversationId !== message.requesterId
}

/** The existing GROUP conversation shape used by the runtime wire contract. */
export function isGroupConversationId(value: string | null | undefined): boolean {
  const target = normalized(value)
  return target.length > '@chatroom'.length &&
    target.endsWith('@chatroom') &&
    ![...target].some((character) => /\s/u.test(character) || /[\u0000-\u001f\u007f]/u.test(character))
}

/**
 * Normalizes a passive ambient event.
 *
 * The runtime already decided that this message is a supported, non-mentioned
 * group text; the Agent re-checks exactly the invariants it depends on and fails
 * closed on everything else. Four checks are the contract:
 *
 *  - `isMentioned` must be present and false. A passive event that carries a real
 *    mention is a producer defect, and reclassifying it here would let group
 *    chatter take the active path.
 *  - `explicitlyAddressed` must not be true. The unified verdict is what admits an
 *    active request, so a hand-written `@bot` routed into the ambience envelope is
 *    the same defect and fails closed the same way.
 *  - the conversation must be GROUP. Ambient context is group-scoped; a DIRECT or
 *    unclassifiable envelope never enters it.
 *  - GROUP identity keeps the active path's invariant (`senderId === requesterId`,
 *    neither equal to the conversation). Passive does not weaken the identity
 *    contract just because it carries no authority.
 */
export function normalizePassiveContextMessage(raw: RawHookMessage): PassiveNormalizationResult {
  if (raw.type !== SUPPORTED_TEXT_MESSAGE_TYPE) {
    return {
      status: 'UNSUPPORTED',
      reason: 'RAW_MESSAGE_TYPE_NOT_SUPPORTED',
      rawMessageType: raw.type,
    }
  }

  const messageId = normalized(raw.msgId)
  const conversationId = normalized(raw.conversationId) || normalized(raw.from)
  const rawText = raw.content ?? ''
  const userContentSpan = resolveUserContentSpan(rawText, raw.userContentSpan)
  const rawMessageType = raw.type

  if (!messageId) {
    return { status: 'INVALID', reason: 'MESSAGE_ID_MISSING', rawMessageType }
  }
  if (!conversationId) {
    return { status: 'INVALID', reason: 'CONVERSATION_ID_MISSING', rawMessageType }
  }
  if (!Number.isFinite(raw.timestamp) || raw.timestamp < 0) {
    return { status: 'INVALID', reason: 'TIMESTAMP_INVALID', rawMessageType }
  }
  if (resolveConversationType(raw, conversationId) !== 'GROUP') {
    return { status: 'INVALID', reason: 'PASSIVE_CONTEXT_NON_GROUP', rawMessageType }
  }
  if (raw.isMentioned === true) {
    return { status: 'INVALID', reason: 'PASSIVE_CONTEXT_MENTION_CONFLICT', rawMessageType }
  }
  if (raw.isMentioned !== false) {
    return { status: 'INVALID', reason: 'PASSIVE_CONTEXT_MENTION_FLAG_MISSING', rawMessageType }
  }
  // An explicit address is an admitted request. A producer that routes one into
  // the ambience envelope is defective, and honouring it here would let a message
  // the user addressed travel as context with no reply. Fail closed, exactly like
  // a passive event carrying a real mention.
  if (raw.explicitlyAddressed === true) {
    return { status: 'INVALID', reason: 'PASSIVE_CONTEXT_EXPLICIT_ADDRESS_CONFLICT', rawMessageType }
  }
  if (userContentSpan.trust !== 'VALID') {
    return { status: 'INVALID', reason: 'PASSIVE_CONTEXT_USER_CONTENT_SPAN_UNTRUSTED', rawMessageType }
  }

  const text = canonicalUserText(rawText, ABSENT_BOT_MENTION_SPANS, userContentSpan)
  if (!text) {
    return { status: 'INVALID', reason: 'TEXT_EMPTY', rawMessageType }
  }

  const senderId = normalized(raw.senderId)
  const requesterId = normalized(raw.requesterId)
  if (!senderId) {
    return { status: 'INVALID', reason: 'GROUP_SENDER_IDENTITY_MISSING', rawMessageType }
  }
  if (!requesterId) {
    return { status: 'INVALID', reason: 'GROUP_REQUESTER_IDENTITY_MISSING', rawMessageType }
  }
  if (senderId !== requesterId) {
    return { status: 'INVALID', reason: 'GROUP_SENDER_REQUESTER_MISMATCH', rawMessageType }
  }
  if (requesterId === conversationId) {
    return { status: 'INVALID', reason: 'GROUP_REQUESTER_EQUALS_CONVERSATION', rawMessageType }
  }

  return {
    status: 'VALID',
    message: {
      messageId,
      conversationType: 'GROUP',
      conversationId,
      senderId,
      requesterId,
      requesterSource: normalized(raw.requesterSource) || 'UNKNOWN',
      publicDisplayName: sanitizePublicDisplayName(raw.publicDisplayName),
      publicDisplayNameSource: normalizePublicDisplayNameSource(raw.publicDisplayNameSource, raw.publicDisplayName),
      text,
      timestamp: raw.timestamp,
      rawMessageType,
    },
  }
}

function normalizePublicDisplayNameSource(
  source: string | null | undefined,
  displayName: string | null | undefined,
): PublicDisplayNameSource {
  const display = sanitizePublicDisplayName(displayName)
  if (display === null) return 'NONE'
  const normalized = typeof source === 'string' ? source.trim().toUpperCase() : ''
  if (normalized === 'ROOM_DATA' || normalized === 'LOCAL_BINDING' || normalized === 'LEGACY_RUNTIME') {
    return normalized
  }
  return 'LEGACY_RUNTIME'
}
