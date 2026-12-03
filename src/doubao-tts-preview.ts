import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { decode } from 'silk-wasm'
import { doubaoTtsFromEnvironment } from './doubao-tts.js'
import { encodeVoiceSilk, validateVoicePcm, VOICE_SAMPLE_RATE } from './voice-silk.js'

async function preview(): Promise<void> {
  const [confirmation, directory, text] = process.argv.slice(2)
  if (confirmation !== '--real-tts' || !directory || !text || process.argv.length !== 5) {
    throw new Error('Usage: node dist/doubao-tts-preview.js --real-tts <new-local-directory> <text>')
  }
  const tts = doubaoTtsFromEnvironment()
  if (!tts) throw new Error('Set DOUBAO_TTS_ENABLED=1 and DOUBAO_TTS_API_KEY first')
  await mkdir(directory)
  const pcm = await tts.synthesize(text, AbortSignal.timeout(20_000))
  const { silk, durationMs } = await encodeVoiceSilk(pcm)
  const { data: decoded } = await decode(silk, VOICE_SAMPLE_RATE)
  if (decoded.length !== durationMs * 32) throw new Error('VOICE_ROUNDTRIP_DURATION_MISMATCH')
  await writeFile(join(directory, 'voice.pcm'), pcm, { flag: 'wx' })
  await writeFile(join(directory, 'voice.silk'), silk, { flag: 'wx' })
  await writeFile(join(directory, 'voice-decoded.pcm'), decoded, { flag: 'wx' })
  console.log(`GENERATED pcmBytes=${pcm.length} pcmMs=${validateVoicePcm(pcm)} silkBytes=${silk.length} silkMs=${durationMs}`)
}

void preview().catch(() => {
  console.error('Preview failed. Check arguments, credentials, provider availability and PCM duration.')
  process.exitCode = 1
})
