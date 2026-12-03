import { randomUUID } from 'node:crypto'
import { validateVoicePcm, VOICE_MAX_PCM_BYTES, VOICE_SAMPLE_RATE } from './voice-silk.js'

const ENDPOINT = 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech'
export const DOUBAO_VOICE = 'multi_male_yangguangqingnian_v3_uranus_bigtts'
export const DOUBAO_MODEL = 'doubao-seed-tts-3.0'
export const MAX_VOICE_TEXT_LENGTH = 100
const MAX_EVENT_LENGTH = 4 * Math.ceil(VOICE_MAX_PCM_BYTES / 3) + 4096

export function doubaoTtsFromEnvironment(): DoubaoTtsClient | undefined {
  const key = process.env.DOUBAO_TTS_API_KEY?.trim()
  if (process.env.DOUBAO_TTS_ENABLED !== '1' || !key) return undefined
  return new DoubaoTtsClient(key, process.env.DOUBAO_TTS_VOICE_ID?.trim() || undefined,
    process.env.DOUBAO_TTS_MODEL_ID?.trim() || undefined)
}

export class DoubaoTtsError extends Error {
  public constructor(
    public readonly stage: 'HTTP_REQUEST' | 'RESPONSE_PARSE' | 'PCM_VALIDATION',
    code: string,
    public readonly httpStatus?: number,
    cause?: unknown,
  ) {
    super(code, { cause })
  }
}

export class DoubaoTtsClient {
  public constructor(
    private readonly apiKey: string,
    private readonly voice = DOUBAO_VOICE,
    private readonly model = DOUBAO_MODEL,
    private readonly request: typeof fetch = fetch,
  ) {}

  public async synthesize(text: string, signal: AbortSignal): Promise<Buffer> {
    if (!text.trim() || [...text].length > MAX_VOICE_TEXT_LENGTH || text.includes('\0')) {
      throw new Error('TTS_TEXT_INVALID')
    }
    if (!this.apiKey.trim()) throw new Error('TTS_KEY_MISSING')
    let response: Response
    try {
      response = await this.request(`${ENDPOINT}/${encodeURIComponent(this.voice)}/streaming`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': this.apiKey,
          'X-Request-Id': randomUUID(),
        },
        redirect: 'error',
        signal,
        body: JSON.stringify({
          text,
          model_id: this.model,
          language_code: 'zh',
          output_format: { format: 'pcm', sample_rate: VOICE_SAMPLE_RATE },
          voice_settings: { speed: 1, volume: 1, pitch: 0 },
          enable_subtitle: false,
        }),
      })
    } catch (cause) {
      throw new DoubaoTtsError('HTTP_REQUEST', 'TTS_REQUEST_FAILED', undefined, cause)
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new DoubaoTtsError('HTTP_REQUEST', `TTS_HTTP_${response.status}`, response.status)
    }
    if (!response.body) {
      throw new DoubaoTtsError('RESPONSE_PARSE', 'TTS_BODY_MISSING', response.status)
    }

    let pcm: Buffer
    try {
      pcm = await readPcm(response.body, signal)
    } catch (cause) {
      const stage = cause instanceof Error && cause.message === 'TTS_AUDIO_TOO_LONG'
        ? 'PCM_VALIDATION' : 'RESPONSE_PARSE'
      throw new DoubaoTtsError(stage, 'TTS_RESPONSE_INVALID', response.status, cause)
    }
    try {
      validateVoicePcm(pcm)
    } catch (cause) {
      throw new DoubaoTtsError('PCM_VALIDATION', 'TTS_PCM_VALIDATION_FAILED', response.status, cause)
    }
    return pcm
  }
}

async function readPcm(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<Buffer> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const parts: Buffer[] = []
  let total = 0
  let ready = false
  let final = false
  let remainder = ''

  function accept(line: string): void {
    if (!line.trim()) return
    if (line.length > MAX_EVENT_LENGTH || final) throw new Error('TTS_EVENT_INVALID')
    const event = JSON.parse(line) as Record<string, unknown> | null
    if (event?.event === 'error') throw new Error('TTS_PROVIDER_ERROR')
    if (event?.event === 'ready' && !ready) {
      ready = true
      return
    }
    if (ready && event?.event === 'audio' && typeof event.audio === 'string') {
      const audio = Buffer.from(event.audio, 'base64')
      if (audio.length === 0 || audio.toString('base64') !== event.audio) throw new Error('TTS_AUDIO_INVALID')
      total += audio.length
      if (total > VOICE_MAX_PCM_BYTES) throw new Error('TTS_AUDIO_TOO_LONG')
      parts.push(audio)
      return
    }
    if (ready && event?.event === 'final' && event.is_final === true &&
        event.reason === 'TTS_STREAM_FINAL_REASON_CLOSED') {
      final = true
      return
    }
    throw new Error('TTS_EVENT_INVALID')
  }

  try {
    while (!final) {
      signal.throwIfAborted()
      const { value, done } = await reader.read()
      const lines = (remainder + decoder.decode(value, { stream: !done })).split('\n')
      remainder = lines.pop()!
      for (const line of lines) accept(line)
      if (remainder.length > MAX_EVENT_LENGTH) throw new Error('TTS_EVENT_INVALID')
      if (done) {
        accept(remainder)
        remainder = ''
        break
      }
    }
    signal.throwIfAborted()
    if (!final || remainder.trim()) throw new Error('TTS_STREAM_INCOMPLETE')
    return Buffer.concat(parts, total)
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
