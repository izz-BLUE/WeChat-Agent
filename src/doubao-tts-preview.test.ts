import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DoubaoTtsClient } from './doubao-tts.js'
import { runDoubaoTtsPreview } from './doubao-tts-preview.js'
import { encodeVoiceSilk } from './voice-silk.js'

const secret = 'mock-credential-never-log'
const leaked = `Authorization: Bearer ${secret}\nX-Api-Key: ${secret}\n` +
  'https://private.example.invalid/path?token=private-query-fragment'
const ready = '{"event":"ready"}'
const final = '{"event":"final","is_final":true,"reason":"TTS_STREAM_FINAL_REASON_CLOSED"}'
const pcm = Buffer.alloc(32_000)

function makeAudioResponse(bytes: Buffer): Response {
  const chunk = JSON.stringify({ event: 'audio', audio: bytes.toString('base64') })
  return new Response([ready, chunk, final].join('\n'))
}

const root = await mkdtemp(join(tmpdir(), 'doubao-preview-test-'))
const errors: string[] = []
const logs: string[] = []
const originalError = console.error
const originalLog = console.log
console.error = (message: string) => { errors.push(message) }
console.log = (message: string) => { logs.push(message) }

function client(request: typeof fetch) {
  return () => new DoubaoTtsClient(secret, undefined, undefined, request)
}

function args(name: string): string[] {
  return ['--real-tts', join(root, name), '离线诊断测试']
}

async function expectFailure(run: Promise<number>, pattern: RegExp): Promise<void> {
  assert.equal(await run, 1)
  assert.equal(errors.length, 1)
  const message = errors.pop()!
  assert.match(message, pattern)
  assert.equal(message.split('\n').length, 1)
  assert.doesNotMatch(message, /mock-credential|Authorization|X-Api-Key|private\.example|private-query|sensitive-path/u)
}

try {
  await expectFailure(runDoubaoTtsPreview(args('network'), client(async () => {
    const cause = Object.assign(new Error(leaked), { code: 'ENOTFOUND' })
    throw new TypeError(leaked, { cause })
  })), /stage=HTTP_REQUEST errorType=TypeError code=ENOTFOUND message=/u)

  await expectFailure(runDoubaoTtsPreview(args('rejection'), client(async () => new Response(
    new ReadableStream({ cancel() { throw new Error(leaked) } }),
    { status: 403, statusText: secret },
  ))), /stage=HTTP_REQUEST errorType=DoubaoTtsError httpStatus=403 message=/u)

  await expectFailure(runDoubaoTtsPreview(args('missing-body'), client(async () => new Response(null))),
    /stage=RESPONSE_PARSE errorType=DoubaoTtsError httpStatus=200 code=TTS_BODY_MISSING message=/u)

  await expectFailure(runDoubaoTtsPreview(args('invalid-json'), client(async () =>
    new Response(ready + '\n' + leaked))),
  /stage=RESPONSE_PARSE errorType=SyntaxError httpStatus=200 message=/u)

  await expectFailure(runDoubaoTtsPreview(args('provider-error'), client(async () =>
    new Response(ready + '\n' + JSON.stringify({ event: 'error', message: leaked })))),
  /stage=RESPONSE_PARSE errorType=Error httpStatus=200 code=TTS_PROVIDER_ERROR message=/u)

  await expectFailure(runDoubaoTtsPreview(args('invalid-pcm'), client(async () => makeAudioResponse(Buffer.alloc(31_999)))),
    /stage=PCM_VALIDATION errorType=Error httpStatus=200 code=VOICE_PCM_INVALID message=/u)

  const mockClient = client(async () => makeAudioResponse(pcm))
  await expectFailure(runDoubaoTtsPreview(args('encode'), mockClient, async () => {
    throw new TypeError(leaked)
  }), /stage=SILK_ENCODE errorType=TypeError message=/u)

  await expectFailure(runDoubaoTtsPreview(args('decode'), mockClient, encodeVoiceSilk, async () => {
    throw new RangeError(leaked)
  }), /stage=SILK_DECODE errorType=RangeError message=/u)

  await expectFailure(runDoubaoTtsPreview(args('decode-length'), mockClient, encodeVoiceSilk, async () => ({
    data: Buffer.alloc(0), duration: 0,
  })), /stage=SILK_DECODE errorType=Error code=VOICE_ROUNDTRIP_DURATION_MISMATCH message=/u)

  const existingDir = args('sensitive-path-existing')[1]
  await mkdir(existingDir)
  let requests = 0
  await expectFailure(runDoubaoTtsPreview(args('sensitive-path-existing'), client(async () => {
    requests++
    return makeAudioResponse(pcm)
  })), /stage=FILE_WRITE errorType=Error code=EEXIST message=/u)
  assert.equal(requests, 0)

  const occupiedFileDir = args('sensitive-path-occupied-file')[1]
  await expectFailure(runDoubaoTtsPreview(args('sensitive-path-occupied-file'), mockClient, async (bytes) => {
    await writeFile(join(occupiedFileDir, 'voice.pcm'), 'existing')
    return encodeVoiceSilk(bytes)
  }), /stage=FILE_WRITE errorType=Error code=EEXIST message=/u)
  assert.equal(await readFile(join(occupiedFileDir, 'voice.pcm'), 'utf8'), 'existing')

  const successful = args('success')
  assert.equal(await runDoubaoTtsPreview(successful, mockClient), 0)
  assert.equal(errors.length, 0)
  assert.equal(logs.length, 1)
  assert.match(logs[0], /^GENERATED pcmBytes=32000 pcmMs=1000 silkBytes=\d+ silkMs=1000$/u)
  assert.deepEqual(await readFile(join(successful[1], 'voice.pcm')), pcm)
  assert.equal((await readFile(join(successful[1], 'voice-decoded.pcm'))).length, pcm.length)
  assert((await readFile(join(successful[1], 'voice.silk'))).subarray(0, 10).equals(Buffer.from('\x02#!SILK_V3')))

  // Short valid speech PCM (< 1000ms, e.g. "你好") pads to 1000ms SILK cleanly
  const shortPcm = Buffer.alloc(20_480)
  const shortSuccessful = args('success-short')
  assert.equal(await runDoubaoTtsPreview(shortSuccessful, client(async () => makeAudioResponse(shortPcm))), 0)
  assert.equal(errors.length, 0)
  assert.equal(logs.length, 2)
  assert.match(logs[1], /^GENERATED pcmBytes=20480 pcmMs=640 silkBytes=\d+ silkMs=1000$/u)
  assert.equal((await readFile(join(shortSuccessful[1], 'voice-decoded.pcm'))).length, 32_000)

  const cli = spawnSync(process.execPath, [fileURLToPath(new URL('./doubao-tts-preview.js', import.meta.url))], {
    encoding: 'utf8', timeout: 5000,
  })
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /stage=ARGUMENTS errorType=Error/u)
  assert.equal(cli.stdout, '')
} finally {
  console.error = originalError
  console.log = originalLog
  await rm(root, { recursive: true, force: true })
}
console.log('DOUBAO_TTS_PREVIEW_DIAGNOSTICS=PASS')
