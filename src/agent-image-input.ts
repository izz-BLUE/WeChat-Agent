/** Request-local bytes only; never a transcript, memory or planner field. */
export interface AgentImageInput {
  kind: 'IMAGE'
  mime: 'image/jpeg' | 'image/png' | 'image/webp'
  bytes: Uint8Array
  senderRelation: 'CURRENT_REQUESTER' | 'OTHER_MEMBER'
}

export const MEDIA_INBOUND_KIND = 'INBOUND_MESSAGE_WITH_MEDIA' as const
export const MAX_AGENT_IMAGE_BYTES = 2 * 1024 * 1024
export const MAX_INBOUND_FRAME_BYTES = 4 * 1024 * 1024
const MAX_BASE64_CHARS = 4 * Math.ceil(MAX_AGENT_IMAGE_BYTES / 3)

export function validateAgentImage(image: AgentImageInput): void {
  if (image.kind !== 'IMAGE' || !['CURRENT_REQUESTER', 'OTHER_MEMBER'].includes(image.senderRelation)) {
    throw new Error('INVALID_IMAGE_SIZE')
  }
  validateImageBytes(image)
}

export function validateImageBytes(image: Pick<AgentImageInput, 'mime' | 'bytes'>): void {
  if (!(image.bytes instanceof Uint8Array) || image.bytes.length === 0 || image.bytes.length > MAX_AGENT_IMAGE_BYTES) {
    throw new Error('INVALID_IMAGE_SIZE')
  }
  const b = image.bytes
  const matches = image.mime === 'image/jpeg'
    ? b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff
    : image.mime === 'image/png'
      ? b.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => b[i] === v)
      : image.mime === 'image/webp'
        ? b.length >= 12 && Buffer.from(b.subarray(0, 4)).toString('ascii') === 'RIFF' &&
          Buffer.from(b.subarray(8, 12)).toString('ascii') === 'WEBP'
        : false
  if (!matches) throw new Error('INVALID_IMAGE_MIME_MAGIC')
}

/** Canonical padded base64 only, bounded before allocation and again after decoding. */
export function decodeAgentImage(value: unknown): AgentImageInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('INVALID_MEDIA')
  const wire = value as Record<string, unknown>
  if (Object.keys(wire).some((key) => !['kind', 'mime', 'bytesBase64', 'senderRelation'].includes(key)) ||
      wire.kind !== 'IMAGE' || !['CURRENT_REQUESTER', 'OTHER_MEMBER'].includes(wire.senderRelation as string) || !['image/jpeg', 'image/png', 'image/webp'].includes(wire.mime as string) ||
      typeof wire.bytesBase64 !== 'string') throw new Error('INVALID_MEDIA')
  const encoded = wire.bytesBase64
  if (encoded.length === 0 || encoded.length > MAX_BASE64_CHARS || encoded.length % 4 !== 0 ||
      /[^A-Za-z0-9+/=]/u.test(encoded)) {
    throw new Error('INVALID_IMAGE_BASE64')
  }
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0
  if (encoded.slice(0, encoded.length - padding).includes('=')) throw new Error('INVALID_IMAGE_BASE64')
  const expectedSize = encoded.length / 4 * 3 - padding
  if (expectedSize > MAX_AGENT_IMAGE_BYTES) throw new Error('INVALID_IMAGE_SIZE')
  const bytes = Buffer.from(encoded, 'base64')
  try {
    if (bytes.length !== expectedSize || bytes.toString('base64') !== encoded) throw new Error('INVALID_IMAGE_BASE64')
    const image = { kind: 'IMAGE', mime: wire.mime, bytes, senderRelation: wire.senderRelation } as AgentImageInput
    validateAgentImage(image)
    return image
  } catch (error) {
    bytes.fill(0)
    throw error
  }
}
