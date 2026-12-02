import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, lstat, mkdir, open, stat, type FileHandle } from 'node:fs/promises'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { ContextualImagePromptFailure, ContextualImagePromptResolution } from './group-image-creation.js'
import { sha256Utf8 } from './outbound-delivery.js'
import { isNativeLocalImagePath } from './proactive-group-queue.js'
import type { RequestDeadline } from './request-deadline.js'

const execFileAsync = promisify(execFile)
const DEFAULT_TIMEOUT_MS = 180_000
const EXPECTED_IMAGE_MODEL = 'GEM_PIX_2' // gflow's identifier for nano-pro
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex')
const PNG_END = Buffer.from('0000000049454e44ae426082', 'hex')

export type FlowGenerationError =
  | 'CLI_UNAVAILABLE' | 'STORAGE_ERROR' | 'PROFILE_BUSY' | 'AUTH_REQUIRED'
  | 'MODEL_UNAVAILABLE' | 'NETWORK_ERROR' | 'TIMEOUT' | 'CLI_FAILED' | 'INVALID_IMAGE' | 'EDIT_UNSUPPORTED'

type FlowGenerationResult =
  | { success: true; imagePath: string; prompt: string }
  | { success: false; error: FlowGenerationError }

export type FlowGenerationStart =
  | { status: 'DUPLICATE' }
  | { status: 'PROMPT_RESOLUTION_FAILED'; reason: ContextualImagePromptFailure['status'] }
  | { status: 'GENERATION_FAILED'; error: FlowGenerationError }
  | { status: 'GENERATING'; taskKey: string; completion: Promise<FlowGenerationResult> }

interface GoogleFlowImageGeneratorOptions {
  executable: string
  profile: string
  timeoutMs?: number
  /** Allows an executable entry point with fixed arguments, such as a Node test fixture. */
  prefixArgs?: readonly string[]
}

type GenerationInput =
  | { refinePrompt: () => Promise<string>; referencePath?: never; resolvePrompt?: never }
  | { resolvePrompt: (signal: AbortSignal) => Promise<ContextualImagePromptResolution>; requestDeadline: RequestDeadline; referencePath?: never; refinePrompt?: never }
  | { referencePath: string; refinePrompt?: never; resolvePrompt?: never }

export class GoogleFlowImageGenerator {
  private activeTask: string | undefined
  public constructor(private readonly options: GoogleFlowImageGeneratorOptions) {}

  public async isAvailable(): Promise<boolean> {
    const { executable } = this.options
    if (!isAbsolute(executable) || (process.platform === 'win32' && !/\.exe$/iu.test(executable))) return false
    try {
      await access(executable, constants.X_OK)
      return (await stat(executable)).isFile()
    } catch {
      return false
    }
  }

  public async start(
    conversationId: string,
    messageId: string,
    prompt: string,
    outputFile: string,
    signal: AbortSignal,
    input?: GenerationInput,
  ): Promise<FlowGenerationStart> {
    const { executable, profile } = this.options
    if (!isAbsolute(executable) || (process.platform === 'win32' && !/\.exe$/iu.test(executable))) {
      return { status: 'GENERATION_FAILED', error: 'CLI_UNAVAILABLE' }
    }
    const taskKey = sha256Utf8(`${conversationId}\n${messageId}`)
    const taskDirectory = dirname(outputFile)
    if (!isAbsolute(outputFile) || resolve(outputFile) !== outputFile || basename(outputFile) !== 'image.png' ||
        basename(taskDirectory) !== taskKey || (process.platform === 'win32' && !isNativeLocalImagePath(outputFile))) {
      return { status: 'GENERATION_FAILED', error: 'STORAGE_ERROR' }
    }
    if (this.activeTask === taskKey) return { status: 'DUPLICATE' }

    try {
      await mkdir(dirname(taskDirectory), { recursive: true })
    } catch {
      return { status: 'GENERATION_FAILED', error: 'STORAGE_ERROR' }
    }
    try {
      // The task directory reserves this inbound ID before the CLI can consume
      // any credits. Retain it even on failure or restart: a timeout can occur
      // after Flow has accepted the original request.
      await mkdir(taskDirectory)
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EEXIST'
        ? { status: 'DUPLICATE' }
        : { status: 'GENERATION_FAILED', error: 'STORAGE_ERROR' }
    }
    if (signal.aborted) return { status: 'GENERATION_FAILED', error: 'TIMEOUT' }
    // One task per Agent instance. gflow also holds its own cross-process lease
    // on the resolved Profile, including for commands started in a terminal.
    if (this.activeTask !== undefined) return { status: 'GENERATION_FAILED', error: 'PROFILE_BUSY' }
    this.activeTask = taskKey
    if (input?.resolvePrompt) {
      // Keep the existing task reservation while resolving the required prompt.
      // No CLI call or GENERATING response is possible until resolution succeeds.
      const resolvePrompt = input.resolvePrompt
      let resolution: ContextualImagePromptResolution
      try {
        resolution = await resolvePrompt(signal)
      } catch {
        resolution = { status: 'PROVIDER_ERROR' }
      }
      if (signal.aborted || input.requestDeadline.expired()) resolution = { status: 'TIMEOUT' }
      if (resolution.status !== 'SUCCESS') {
        this.activeTask = undefined
        return { status: 'PROMPT_RESOLUTION_FAILED', reason: resolution.status }
      }
      prompt = resolution.prompt
    }
    const completion = (async () => {
      const refinePrompt = input?.refinePrompt
      const refinedPrompt = refinePrompt ? await Promise.resolve().then(refinePrompt).catch(() => prompt) : prompt
      return this.generate(refinedPrompt, profile, outputFile, input?.referencePath)
    })().finally(() => { this.activeTask = undefined })
    return { status: 'GENERATING', taskKey, completion }
  }

  private async generate(prompt: string, profile: string, outputFile: string, referencePath?: string): Promise<FlowGenerationResult> {
    let stdout: string
    try {
      const result = await execFileAsync(this.options.executable, [
        ...(this.options.prefixArgs ?? []),
        'image', referencePath === undefined ? 't2i' : 'i2i',
        ...(referencePath === undefined ? [] : ['--ref', referencePath]),
        '--model', 'nano-pro', '--count', '1', '--aspect', '1:1',
        '--profile', profile, '--ui-mode', 'classic', '--out-file', outputFile, '--output', 'json', '--', prompt,
      ], {
        windowsHide: true,
        timeout: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: 512 * 1024,
        encoding: 'utf8',
        env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', GFLOW_CLI_STORAGE_URI: '' },
      })
      stdout = result.stdout
    } catch (error) {
      // gflow provides stable exit codes. Its stdout/stderr can contain prompt
      // text, account details or URLs, so neither is sent to chat or logs.
      return { success: false, error: cliError(error as CliError, referencePath !== undefined) }
    }

    try {
      const payload = JSON.parse(stdout) as {
        status?: unknown; model?: unknown; images?: { local_path?: unknown; model_name_type?: unknown }[]
      }
      if (payload.status !== 'ok' || !Array.isArray(payload.images) || payload.images.length !== 1 ||
          typeof payload.images[0]?.local_path !== 'string') {
        return { success: false, error: 'INVALID_IMAGE' }
      }
      const observedModel = payload.images[0].model_name_type
      if (payload.model !== EXPECTED_IMAGE_MODEL || (observedModel != null && observedModel !== EXPECTED_IMAGE_MODEL)) {
        return { success: false, error: 'MODEL_UNAVAILABLE' }
      }
      // The installed CLI adjusts the extension to the downloaded bytes.
      const imagePath = payload.images[0].local_path
      const jpg = outputFile.slice(0, -4)
      if (![outputFile, `${jpg}.jpg`, `${jpg}.jpeg`].includes(imagePath) || !await isSupportedImage(imagePath)) {
        return { success: false, error: 'INVALID_IMAGE' }
      }
      return { success: true, imagePath, prompt }
    } catch {
      return { success: false, error: 'INVALID_IMAGE' }
    }
  }
}

type CliError = NodeJS.ErrnoException & { killed?: boolean; stdout?: string; stderr?: string }

function cliError(error: CliError, edit: boolean): FlowGenerationError {
  if (error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'EINVAL') return 'CLI_UNAVAILABLE'
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'CLI_FAILED'
  if (error.killed) return 'TIMEOUT'
  switch (Number(error.code)) {
    case 2: case 11: {
      try {
        const payload = JSON.parse(error.stdout ?? '') as { error?: { class?: unknown; type?: string } }
        if (payload.error?.class === 'ProfileLockedError') return 'PROFILE_BUSY'
        if (payload.error?.type?.endsWith('/no-profile')) return 'AUTH_REQUIRED'
      } catch {
        // Usage and launch failures may only have human-readable stderr.
      }
      if (edit && Number(error.code) === 2 && /No such (?:command|option)/iu.test(error.stderr ?? '')) {
        return 'EDIT_UNSUPPORTED'
      }
      return 'CLI_FAILED'
    }
    case 3: case 8: return 'AUTH_REQUIRED'
    case 17: return 'MODEL_UNAVAILABLE'
    case 6: case 42: return 'NETWORK_ERROR'
    case 9: case 44: return 'TIMEOUT'
    case 28: case 36: return edit ? 'EDIT_UNSUPPORTED' : 'CLI_FAILED'
    default: return 'CLI_FAILED'
  }
}

async function isSupportedImage(path: string): Promise<boolean> {
  const info = await lstat(path)
  if (!info.isFile() || info.size < 16) return false
  const file = await open(path, 'r')
  try {
    return await isSupportedFlowImage(file, path, info.size)
  } finally {
    await file.close()
  }
}

export async function isSupportedFlowImage(file: FileHandle, path: string, size: number): Promise<boolean> {
  if (size < 16) return false
  if (path.endsWith('.png')) {
    if (size < 45) return false
    const { buffer: header, bytesRead } = await file.read(Buffer.alloc(24), 0, 24, 0)
    const { buffer: end } = await file.read(Buffer.alloc(12), 0, 12, size - 12)
    return bytesRead === 24 && header.subarray(0, 8).equals(PNG_SIGNATURE) &&
      header.readUInt32BE(8) === 13 && header.toString('ascii', 12, 16) === 'IHDR' &&
      header.readUInt32BE(16) > 0 && header.readUInt32BE(20) > 0 && end.equals(PNG_END)
  }
  const { buffer: header } = await file.read(Buffer.alloc(3), 0, 3, 0)
  const { buffer: end } = await file.read(Buffer.alloc(2), 0, 2, size - 2)
  return header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff && end[0] === 0xff && end[1] === 0xd9
}
