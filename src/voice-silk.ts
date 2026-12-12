export const VOICE_SAMPLE_RATE = 16_000
const PCM_BYTES_PER_FRAME = 640
const FRAME_MS = 20
/** Minimum raw TTS PCM duration (1 SILK frame) so short utterances like "你好" are accepted and padded. */
const MIN_PCM_DURATION_MS = FRAME_MS
/** Minimum WeChat SILK duration (50 frames = 1000 ms), matching Runtime VoiceOutboundContract.TryReadDuration. */
const MIN_SILK_DURATION_MS = 1_000
const MIN_SILK_PCM_BYTES = (MIN_SILK_DURATION_MS / FRAME_MS) * PCM_BYTES_PER_FRAME
const MAX_DURATION_MS = 59_980
export const VOICE_MAX_PCM_BYTES = (MAX_DURATION_MS / FRAME_MS) * PCM_BYTES_PER_FRAME
const MAX_SILK_BYTES = 256 * 1024
const SILK_HEADER = Buffer.from('\x02#!SILK_V3')

export function validateVoicePcm(pcm: Buffer, sampleRate = VOICE_SAMPLE_RATE): number {
  if (sampleRate !== VOICE_SAMPLE_RATE || pcm.length === 0 || pcm.length % 2 !== 0 ||
      (pcm.subarray(0, 4).toString('ascii') === 'RIFF' && pcm.subarray(8, 12).toString('ascii') === 'WAVE') ||
      pcm.subarray(0, 4).toString('ascii') === 'OggS' || pcm.subarray(0, 3).toString('ascii') === 'ID3') {
    throw new Error('VOICE_PCM_INVALID')
  }
  const durationMs = pcm.length / (VOICE_SAMPLE_RATE * 2) * 1000
  if (durationMs < MIN_PCM_DURATION_MS || pcm.length > VOICE_MAX_PCM_BYTES) {
    throw new Error('VOICE_DURATION_OUT_OF_RANGE')
  }
  return durationMs
}

export function validateVoiceSilk(silk: Buffer): number {
  if (silk.length > MAX_SILK_BYTES || !silk.subarray(0, SILK_HEADER.length).equals(SILK_HEADER)) {
    throw new Error('VOICE_SILK_INVALID')
  }
  let offset = SILK_HEADER.length
  let frames = 0
  while (offset < silk.length) {
    if (offset + 2 > silk.length) throw new Error('VOICE_SILK_TRUNCATED')
    const length = silk.readUInt16LE(offset)
    offset += 2 + length
    if (length < 1 || length > 1000 || offset > silk.length) throw new Error('VOICE_SILK_FRAME_INVALID')
    frames++
  }
  const durationMs = frames * FRAME_MS
  if (durationMs < MIN_SILK_DURATION_MS || durationMs > MAX_DURATION_MS) throw new Error('VOICE_DURATION_OUT_OF_RANGE')
  return durationMs
}

export async function encodeVoiceSilk(pcm: Buffer): Promise<{ silk: Buffer; durationMs: number }> {
  validateVoicePcm(pcm)
  // Pad trailing silence both to align the final 20 ms frame and to satisfy WeChat's 1000 ms SILK floor.
  const frameBytes = Math.max(
    MIN_SILK_PCM_BYTES,
    Math.ceil(pcm.length / PCM_BYTES_PER_FRAME) * PCM_BYTES_PER_FRAME,
  )
  const input = Buffer.alloc(frameBytes)
  pcm.copy(input)
  const { encode } = await import('silk-wasm')
  const encoded = await encode(input, VOICE_SAMPLE_RATE)
  const silk = Buffer.from(encoded.data)
  const durationMs = validateVoiceSilk(silk)
  if (durationMs !== frameBytes / PCM_BYTES_PER_FRAME * FRAME_MS) throw new Error('VOICE_SILK_DURATION_MISMATCH')
  return { silk, durationMs }
}
