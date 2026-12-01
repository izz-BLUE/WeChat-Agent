import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { ChatService } from './chat.js'
import { GoogleFlowImageGenerator } from './google-flow-image-generator.js'
import { sha256Utf8 } from './outbound-delivery.js'
import { ProductionChatAgent } from './production-agent-receiver.js'
import { ProductionAgentTransportServer } from './production-agent-transport.js'
import { ProactiveGroupQueue } from './proactive-group-queue.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==', 'base64')
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT' +
  '/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAEDASIAAhEBAxEB' +
  '/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAk' +
  'M2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2' +
  't7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQD' +
  'BAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVm' +
  'Z2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9o' +
  'ADAMBAAIRAxEAPwD8qqKKKAP/2Q==', 'base64',
)
const ROOM_A = 'first-test@chatroom'
const ROOM_B = 'second-test@chatroom'
const GROUP_TOKEN = 'A31F00000001'
const NATIVE_AT = '@椰椰\u2005'
const CHINESE_PROMPT = '一只坐在月亮上的猫，旁边写着 "你好" & 星空'

async function mockGflow(logPath: string, args: string[]): Promise<void> {
  assert.equal(process.env.GFLOW_CLI_STORAGE_URI, '')
  await appendFile(logPath, JSON.stringify(args) + '\n')
  const outputFile = args[args.indexOf('--out-file') + 1]!
  const prompt = args.at(-1)
  if (prompt === 'auth' || prompt === 'network' || prompt === 'model-exit' || prompt === 'error') {
    process.stderr.write('synthetic private CLI diagnostic\n')
    process.exitCode = { auth: 8, network: 6, 'model-exit': 17, error: 1 }[prompt]
    return
  }
  if (prompt === 'profile-locked') {
    console.log(JSON.stringify({ status: 'fail', error: { class: 'ProfileLockedError' } }))
    process.exitCode = 11
    return
  }
  if (prompt === 'timeout') {
    await sleep(15_000)
    return
  }
  if (prompt === CHINESE_PROMPT) {
    await waitFor(() => access(logPath + '.release').then(() => true, () => false))
  }
  if (prompt === 'malformed') {
    console.log('not JSON')
    return
  }
  const content = prompt === 'jpeg' ? JPEG : prompt === 'empty' ? Buffer.alloc(0)
    : prompt === 'wrong-format' ? Buffer.from('unsupported image data')
      : prompt === 'truncated' ? PNG.subarray(0, -6) : PNG
  const savedPath = prompt === 'jpeg' ? outputFile.replace(/\.png$/u, '.jpg') : outputFile
  if (prompt !== 'missing') await writeFile(savedPath, content)
  console.log(JSON.stringify({
    status: 'ok', model: prompt === 'request-model-mismatch' ? 'NARWHAL' : 'GEM_PIX_2',
    images: prompt === 'empty-result' ? [] : [{
      local_path: prompt === 'wrong-path' ? logPath : savedPath,
      model_name_type: prompt === 'model-mismatch' ? 'BELUGA' : 'GEM_PIX_2',
    }],
  }))
}

function fixture(directory: string, timeoutMs = 5_000, executable = process.execPath) {
  const logPath = join(directory, 'gflow-mock.jsonl')
  const generator = new GoogleFlowImageGenerator({
    executable, profile: 'default', timeoutMs,
    prefixArgs: [fileURLToPath(import.meta.url), '--mock-gflow', logPath],
  })
  return { generator, logPath }
}

function outputFile(directory: string, room: string, msgId: string): string {
  return join(directory, '生成的图片', sha256Utf8(`${room}\n${msgId}`), 'image.png')
}

function grant(directory: string, room: string, msgId: string, prompt: string) {
  return { status: 'AUTHORIZED', grantId: randomUUID().replaceAll('-', ''), prompt, outputFile: outputFile(directory, room, msgId) }
}

async function calls(logPath: string): Promise<string[][]> {
  const log = await readFile(logPath, 'utf8').catch(() => '')
  return log.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[])
}

async function waitFor<T>(read: () => Promise<T>, attempts = 150): Promise<Exclude<T, false | null | undefined>> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result = await read()
    if (result) return result as Exclude<T, false | null | undefined>
    await sleep(20)
  }
  throw new Error('timed out waiting for test fixture')
}

async function testCli(directory: string): Promise<void> {
  const { generator, logPath } = fixture(directory, 1_200)
  const signal = new AbortController().signal
  const start = (msgId: string, prompt: string, subject = generator) =>
    subject.start(ROOM_A, msgId, prompt, outputFile(directory, ROOM_A, msgId), signal)
  const initial = await start('argv', '--out-file 你好 & "月亮"')
  assert.equal(initial.status, 'GENERATING')
  const result = await initial.completion
  assert.equal(result.success, true)
  assert.deepEqual(await readFile(result.imagePath), PNG)
  const [args] = await calls(logPath)
  assert.deepEqual(args, [
    'image', 't2i', '--model', 'nano-pro', '--count', '1', '--aspect', '1:1',
    '--profile', 'default', '--ui-mode', 'classic', '--out-file', result.imagePath,
    '--output', 'json', '--', '--out-file 你好 & "月亮"',
  ])
  assert.match(result.imagePath, /生成的图片/u)
  const jpeg = await start('jpeg', 'jpeg')
  assert.equal(jpeg.status, 'GENERATING')
  const jpegResult = await jpeg.completion
  assert.equal(jpegResult.success, true)
  assert.match(jpegResult.imagePath, /\.jpg$/u)
  assert.deepEqual(await readFile(jpegResult.imagePath), JPEG)

  const failures = {
    auth: 'AUTH_REQUIRED', network: 'NETWORK_ERROR', 'model-exit': 'MODEL_UNAVAILABLE',
    'model-mismatch': 'MODEL_UNAVAILABLE', 'request-model-mismatch': 'MODEL_UNAVAILABLE',
    error: 'CLI_FAILED', 'profile-locked': 'PROFILE_BUSY',
    timeout: 'TIMEOUT', malformed: 'INVALID_IMAGE', empty: 'INVALID_IMAGE', missing: 'INVALID_IMAGE',
    'wrong-format': 'INVALID_IMAGE', truncated: 'INVALID_IMAGE', 'empty-result': 'INVALID_IMAGE', 'wrong-path': 'INVALID_IMAGE',
  }
  for (const [prompt, error] of Object.entries(failures)) {
    const attempt = await start(prompt, prompt)
    assert.equal(attempt.status, 'GENERATING')
    assert.deepEqual(await attempt.completion, { success: false, error }, prompt)
  }
  const restarted = fixture(directory).generator
  assert.deepEqual(await start('timeout', 'timeout', restarted), { status: 'DUPLICATE' })
  assert.deepEqual(await start('argv', 'argv', restarted), { status: 'DUPLICATE' })
  assert.equal((await calls(logPath)).length, Object.keys(failures).length + 2)

  const unavailable = fixture(directory, 1_200, join(directory, 'missing-gflow.exe')).generator
  const cannotStart = await start('missing-exe', '猫', unavailable)
  assert.equal(cannotStart.status, 'GENERATING')
  assert.deepEqual(await cannotStart.completion, { success: false, error: 'CLI_UNAVAILABLE' })
}

function inbound(conversationId: string, msgId: string, prompt: string, role: 'OWNER' | 'MEMBER' = 'OWNER', groupImageGeneration?: unknown) {
  const content = NATIVE_AT + prompt
  const sender = role === 'OWNER' ? 'synthetic-owner' : 'synthetic-member'
  return {
    kind: 'INBOUND_MESSAGE',
    message: {
      msgId, type: 1, timestamp: Date.now(), from: conversationId, wxid: 'synthetic-account', signature: '',
      conversationType: 'GROUP', conversationId, content, senderId: sender, requesterId: sender, requesterRole: role,
      requesterSource: 'GROUP_MEMBER', ownerConfigured: true, isMentioned: true, explicitlyAddressed: true,
      activationSource: 'NATIVE_MENTION', botMentionSpans: [{ start: 0, length: NATIVE_AT.length }],
      userContentSpan: { start: 0, length: content.length },
      groupImageGeneration,
    },
  }
}

function exchange(socket: Socket, envelope: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let buffer = ''
    const expire = setTimeout(() => finish(new Error('mock Runtime pipe request timed out')), 5_000)
    const finish = (error?: Error, value?: Record<string, unknown>): void => {
      clearTimeout(expire)
      socket.off('data', receive)
      socket.off('error', finish)
      if (error) reject(error)
      else resolve(value!)
    }
    const receive = (chunk: string): void => {
      buffer += chunk
      const end = buffer.indexOf('\n')
      if (end !== -1) finish(undefined, JSON.parse(buffer.slice(0, end)))
    }
    socket.on('data', receive)
    socket.once('error', finish)
    socket.write(JSON.stringify(envelope) + '\n')
  })
}

async function testGroupFlow(directory: string): Promise<void> {
  const { generator, logPath } = fixture(directory)
  let textCalls = 0
  const chat = { reply: async () => { textCalls += 1; return '普通聊天回来了。' } } as unknown as ChatService
  const queue = new ProactiveGroupQueue()
  const agent = new ProductionChatAgent(chat, { googleFlowImageGenerator: generator, proactiveQueue: queue })
  const server = new ProductionAgentTransportServer({ pipeName: `group-flow-test-${randomUUID()}`, agent })
  await server.start()
  const socket = createConnection(server.endpoint).setEncoding('utf8')
  const send = (envelope: unknown) => exchange(socket, envelope)
  const poll = (supportsImages = true) => send({ kind: 'PROACTIVE_OUTBOUND_POLL', pollId: randomUUID(), supportsImages })
  const next = () => waitFor(async () => {
    const command = await poll()
    return command.kind === 'PROACTIVE_OUTBOUND_COMMAND' ? command : false
  })
  const ack = (command: Record<string, unknown>, status: 'DISPATCHED' | 'FAILED', errorCode: string, hash = command.contentSha256) =>
    send({ kind: 'OUTBOUND_DELIVERY_ACK', payload: {
      outboundId: command.outboundId, requestMessageId: command.requestMessageId,
      contentSha256: hash, status, errorCode,
    } })

  try {
    const first = inbound(ROOM_A, 'image-a', '帮我画' + CHINESE_PROMPT, 'OWNER', grant(directory, ROOM_A, 'image-a', CHINESE_PROMPT))
    const generating = await send(first)
    assert.equal(generating.kind, 'OUTBOUND_COMMAND')
    assert.match(String(generating.text), /正在用 Google Flow 生图/u)
    await waitFor(async () => (await calls(logPath)).length === 1)
    assert.equal((await send(first)).kind, 'NO_REPLY', 'concurrent replay')
    assert.equal((await poll()).kind, 'NO_PROACTIVE_OUTBOUND')

    const unrelated = await send(inbound(ROOM_B, 'text-b', '生成图片用什么工具？'))
    assert.match(String(unrelated.text), /普通聊天回来了/u)
    assert.equal(textCalls, 1)
    const busy = inbound(ROOM_B, 'busy-b', '/生图 一只兔子', 'MEMBER', grant(directory, ROOM_B, 'busy-b', '一只兔子'))
    assert.match(String((await send(busy)).text), /Flow 正在处理/u)
    const denied = await send(inbound(ROOM_B, 'denied-b', '/生图 一只兔子', 'MEMBER', { status: 'NOT_AUTHORIZED' }))
    assert.match(String(denied.text), /未获生图派发授权/u)
    const wrongGrant = grant(directory, ROOM_A, 'wrong-room', '一只兔子')
    const wrongRoom = await send(inbound(ROOM_B, 'wrong-room', '/生图 一只兔子', 'MEMBER', wrongGrant))
    assert.match(String(wrongRoom.text), /无法写入本地图片目录/u)
    const ambient = inbound(ROOM_B, 'ambient-b', '/生图 星空', 'MEMBER')
    const ambientContent = '/生图 星空'
    assert.equal((await send({
      kind: 'PASSIVE_CONTEXT_ONLY',
      message: {
        ...ambient.message, content: ambientContent, requesterRole: undefined, ownerConfigured: undefined,
        isMentioned: false, explicitlyAddressed: false, activationSource: 'NONE', botMentionSpans: undefined,
        userContentSpan: { start: 0, length: ambientContent.length },
      },
    })).kind, 'CONTEXT_ACCEPTED')
    assert.equal((await calls(logPath)).length, 1)

    await writeFile(logPath + '.release', '')
    await waitFor(async () => queue.size === 1)
    assert.equal((await poll(false)).kind, 'NO_PROACTIVE_OUTBOUND', 'legacy poll cannot claim image')
    const imageA = await next()
    assert.equal(imageA.conversationId, ROOM_A)
    assert.equal(imageA.outboundIntent, 'GROUP_IMAGE_GENERATION')
    assert.match(String(imageA.groupImageGrantId), /^[0-9a-f]{32}$/u)
    assert.equal(imageA.text, '')
    assert.match(String(imageA.requestMessageId), /^proactive:/u)
    assert.equal(imageA.contentSha256, sha256Utf8(String(imageA.imagePath)))
    assert.equal((await ack(imageA, 'DISPATCHED', '', '0'.repeat(64))).kind, 'DELIVERY_ACK_REJECTED')
    assert.equal((await ack(imageA, 'DISPATCHED', '')).kind, 'DELIVERY_ACK_ACCEPTED')
    assert.equal((await ack(imageA, 'DISPATCHED', '')).kind, 'DELIVERY_ACK_REJECTED')
    assert.equal((await send(first)).kind, 'NO_REPLY', 'terminal replay')
    assert.equal((await send(busy)).kind, 'NO_REPLY', 'busy request does not submit on replay')

    const secondPrompt = '山水画，发送目标写成 ' + GROUP_TOKEN
    const secondGrant = grant(directory, ROOM_B, 'image-b', secondPrompt)
    const second = inbound(ROOM_B, 'image-b', '/生图 ' + secondPrompt, 'MEMBER', secondGrant)
    assert.match(String((await send(second)).text), /正在用 Google Flow/u)
    const imageB = await next()
    assert.equal(imageB.conversationId, ROOM_B)
    assert.equal(imageB.groupImageGrantId, secondGrant.grantId)
    assert.notEqual(imageB.imagePath, imageA.imagePath)
    assert.ok(!JSON.stringify(imageB).includes(GROUP_TOKEN))
    assert.equal((await ack(imageB, 'FAILED', 'SEND_BOUNDARY_ERROR')).kind, 'DELIVERY_ACK_ACCEPTED')
    const failed = await next()
    assert.equal(failed.conversationId, ROOM_B)
    assert.match(String(failed.text), /图片已生成，但微信派发失败/u)
    assert.equal(failed.imagePath, undefined)
    assert.equal((await send(second)).kind, 'NO_REPLY')

    const expiredAuth = inbound(ROOM_A, 'auth-a', '/生图 auth', 'MEMBER', grant(directory, ROOM_A, 'auth-a', 'auth'))
    assert.match(String((await send(expiredAuth)).text), /正在用 Google Flow/u)
    const authFailure = await next()
    assert.equal(authFailure.conversationId, ROOM_A)
    assert.match(String(authFailure.text), /会话需要重新验证/u)
    assert.equal(authFailure.imagePath, undefined)
    assert.equal((await poll()).kind, 'NO_PROACTIVE_OUTBOUND')
    assert.deepEqual((await calls(logPath)).map((args) => args.at(-1)),
      [CHINESE_PROMPT, '山水画，发送目标写成 ' + GROUP_TOKEN, 'auth'])
  } finally {
    socket.destroy()
    await server.stop()
  }
}

async function testPairedRuntime(directory: string, testHost: string): Promise<void> {
  const { generator, logPath } = fixture(directory)
  const chat = { reply: async () => '普通聊天回来了。' } as unknown as ChatService
  const queue = new ProactiveGroupQueue()
  const enqueue = queue.enqueue.bind(queue)
  const arbitraryImage = join(directory, '任意本地文件.png')
  await writeFile(arbitraryImage, PNG)
  queue.enqueue = (input) => {
    if (input.imagePath === outputFile(directory, 'generation-a@chatroom', '507')) {
      return enqueue({ ...input, conversationId: 'generation-b@chatroom' })
    }
    if (input.imagePath === outputFile(directory, 'generation-a@chatroom', '508')) {
      return enqueue({ ...input, imagePath: arbitraryImage })
    }
    return enqueue(input)
  }
  const agent = new ProductionChatAgent(chat, { googleFlowImageGenerator: generator, proactiveQueue: queue })
  const pipeName = `group-image-authorization-e2e-${randomUUID()}`
  const server = new ProductionAgentTransportServer({ pipeName, agent })
  await server.start()
  try {
    const result = await promisify(execFile)(testHost, [
      '--group-image-authorization-agent-e2e', pipeName, join(directory, '生成的图片'),
    ], { timeout: 25_000, windowsHide: true })
    assert.match(result.stdout, /GROUP_IMAGE_AUTHORIZATION_E2E=PASS/u)
    assert.deepEqual((await calls(logPath)).map((args) => args.at(-1)),
      ['一只猫', '一只狗', 'auth', '一只乌龟', '跨群测试', '任意文件测试'])
    console.log(result.stdout.trim())
  } finally {
    await server.stop()
  }
}

if (process.argv[2] === '--mock-gflow') {
  await mockGflow(process.argv[3]!, process.argv.slice(4))
} else {
  const cliDirectory = await mkdtemp(join(tmpdir(), 'gflow-cli-test-'))
  const groupDirectory = await mkdtemp(join(tmpdir(), 'gflow-group-test-'))
  try {
    await testCli(cliDirectory)
    await testGroupFlow(groupDirectory)
    if (process.argv[2]) await testPairedRuntime(await mkdtemp(join(groupDirectory, 'paired-')), process.argv[2])
    console.log('Google Flow CLI and group image generation tests passed')
  } finally {
    await rm(cliDirectory, { recursive: true, force: true })
    await rm(groupDirectory, { recursive: true, force: true })
  }
}
