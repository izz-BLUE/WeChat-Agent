import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, lstat, mkdir, open, realpath, stat, type FileHandle } from 'node:fs/promises'
import { constants as osConstants, homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { ContextualImagePromptFailure, ContextualImagePromptResolution } from './group-image-creation.js'
import { sha256Utf8 } from './outbound-delivery.js'
import { isNativeLocalImagePath } from './proactive-group-queue.js'
import type { RequestDeadline } from './request-deadline.js'

const execFileAsync = promisify(execFile)
const DEFAULT_TIMEOUT_MS = 180_000
export const DEFAULT_GOOGLE_FLOW_IMAGE_MODEL = 'nano3'

interface GoogleFlowImageModelSpec {
  readonly cliModel: string
  readonly expectedModel: string
  readonly observedModels: readonly string[]
  readonly displayName: string
}

const GOOGLE_FLOW_IMAGE_MODELS: Readonly<Record<string, GoogleFlowImageModelSpec>> = {
  nano3: {
    cliModel: 'nano3',
    expectedModel: 'BELUGA_THINKING_MED',
    observedModels: ['BELUGA_THINKING_MED'],
    displayName: 'Nano Banana 3',
  },
  'nano-pro': {
    cliModel: 'nano-pro',
    expectedModel: 'GEM_PIX_2',
    observedModels: ['GEM_PIX_2'],
    displayName: 'Nano Banana Pro',
  },
  nano2: {
    cliModel: 'nano2',
    expectedModel: 'NARWHAL',
    observedModels: ['NARWHAL', 'BELUGA'],
    displayName: 'Nano Banana 2',
  },
}

function resolveImageModelSpec(model?: string): GoogleFlowImageModelSpec | undefined {
  const normalized = model?.trim().toLowerCase() || DEFAULT_GOOGLE_FLOW_IMAGE_MODEL
  return Object.hasOwn(GOOGLE_FLOW_IMAGE_MODELS, normalized)
    ? GOOGLE_FLOW_IMAGE_MODELS[normalized]
    : undefined
}

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex')
const PNG_END = Buffer.from('0000000049454e44ae426082', 'hex')

export type FlowGenerationError =
  | 'CLI_UNAVAILABLE' | 'STORAGE_ERROR' | 'PROFILE_BUSY' | 'AUTH_REQUIRED'
  | 'MODEL_UNAVAILABLE' | 'NETWORK_ERROR' | 'TIMEOUT' | 'CLI_FAILED' | 'INVALID_IMAGE' | 'EDIT_UNSUPPORTED'
  | 'GENERATION_RESULT_UNKNOWN' | 'REFERENCE_UPLOAD_FAILED' | 'CONTENT_POLICY_REJECTED'
  | 'RATE_LIMITED' | 'INSUFFICIENT_CREDITS'

export type FlowCliCharged = 'no' | 'maybe' | 'yes'
export type FlowCliNextAction = 'retry' | 'reconcile' | 'fix_input' | 'reauth' | 'retry_after' | 'wait' | 'none'

export interface FlowCliFailureDiagnostics {
  exitCode?: number
  processErrorCode?: string
  signal?: string
  killed?: boolean
  errorClass?: string
  problemType?: string
  phase?: string
  transport?: string
  route?: string
  charged?: FlowCliCharged
  nextAction?: FlowCliNextAction
  operationId?: string
  incidentId?: string
}

type FlowGenerationResult =
  | { success: true; imagePath: string; prompt: string }
  | { success: false; error: FlowGenerationError; diagnostics?: FlowCliFailureDiagnostics }

export type FlowGenerationStart =
  | { status: 'DUPLICATE' }
  | { status: 'PROMPT_RESOLUTION_FAILED'; reason: ContextualImagePromptFailure['status'] }
  | { status: 'GENERATION_FAILED'; error: FlowGenerationError }
  | { status: 'GENERATING'; taskKey: string; completion: Promise<FlowGenerationResult> }

interface GoogleFlowImageGeneratorOptions {
  executable: string
  profile: string
  model?: string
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

  public get modelDisplayName(): string {
    return resolveImageModelSpec(this.options.model)?.displayName ?? '指定生图模型'
  }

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
    const modelSpec = resolveImageModelSpec(this.options.model)
    if (!modelSpec) {
      return { status: 'GENERATION_FAILED', error: 'MODEL_UNAVAILABLE' }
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
      return this.generate(refinedPrompt, profile, modelSpec, outputFile, input?.referencePath)
    })().finally(() => { this.activeTask = undefined })
    return { status: 'GENERATING', taskKey, completion }
  }

  private async generate(
    prompt: string,
    profile: string,
    modelSpec: GoogleFlowImageModelSpec,
    outputFile: string,
    referencePath?: string,
  ): Promise<FlowGenerationResult> {
    let stdout: string
    try {
      const result = await execFileAsync(this.options.executable, [
        ...(this.options.prefixArgs ?? []),
        'image', referencePath === undefined ? 't2i' : 'i2i',
        ...(referencePath === undefined ? [] : ['--ref', referencePath]),
        '--model', modelSpec.cliModel, '--count', '1', '--aspect', '1:1',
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
      const failure = error as CliError
      const payload = parseCliFailure(failure.stdout)
      const diagnostics = await cliFailureDiagnostics(failure, payload)
      return {
        success: false,
        error: cliError(failure, record(payload?.error), diagnostics, referencePath !== undefined),
        diagnostics,
      }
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
      const allowedObserved: readonly unknown[] = modelSpec.observedModels
      if (payload.model !== modelSpec.expectedModel ||
          (observedModel != null && !allowedObserved.includes(observedModel))) {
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

type CliError = Omit<NodeJS.ErrnoException, 'code'> & {
  code?: string | number
  signal?: string | null
  killed?: boolean
  stdout?: string
  stderr?: string
}

const CLI_ERROR_CLASSES = new Set([
  'UnexpectedError', 'TimeoutError', 'TransportTimeoutError', 'WireFormatError', 'RpcResponseUnavailableError',
  'FlowApiError', 'FlowAppError', 'FlowAccessUnavailableError', 'FlowHostMigratedError', 'UiModeUnavailableError',
  'NetworkError', 'MediaDownloadError', 'ContentPolicyError', 'RateLimitError', 'InsufficientCreditsError',
  'AuthExpiredError', 'AuthMissingError', 'AisandboxAuthError', 'FlowAccountChooserError', 'ProfileLockedError',
  'ConfigurationError', 'ProfileAccessError', 'ProfileEngineDowngradeError', 'BrowserEngineUnavailableError',
  'UiSelectorDriftError', 'BrowserSessionClosedError', 'RecaptchaError', 'WafRejectionError', 'MediaUploadRejectedError',
  'MediaAttributionError', 'ReferenceNotFoundError', 'ModelModeIncompatibilityError', 'MentionIndexUnavailableError',
  'CreditCapExceededError', 'DataStoreError', 'SecurityError',
])
const CLI_PHASES = new Set(['image_generation', 'image_batch', 'image_upscale'])
const CLI_TRANSPORTS = new Set(['direct_http', 'ui_automation', 'bearer', 'evaluate_fetch', 'sapisidhash'])
const CLI_ROUTES = new Set(['batchexecute:ogiZ0b', 'batchexecute:maseQ', 'batchGenerateImages', 'uploadImage'])
const UPLOAD_ROUTES = new Set(['batchexecute:maseQ', 'uploadImage'])
const GENERATION_ROUTES = new Set(['batchexecute:ogiZ0b', 'batchGenerateImages'])
const CLI_CHARGED_VALUES = new Set<FlowCliCharged>(['no', 'maybe', 'yes'])
const CLI_NEXT_ACTIONS = new Set<FlowCliNextAction>(['retry', 'reconcile', 'fix_input', 'reauth', 'retry_after', 'wait', 'none'])
const CLI_OPERATION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu
const CLI_INCIDENT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:-[0-9a-f]{10})?$/u
const CLI_PROBLEM_TYPE = /^(?:unexpected|about:blank|https:\/\/gflow-cli\.dev\/errors\/[a-z][a-z0-9-]{0,63})$/u
const MAX_INCIDENT_MANIFEST_BYTES = 16 * 1024

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function parseCliFailure(text?: string): Record<string, unknown> | undefined {
  try {
    return text ? record(JSON.parse(text)) : undefined
  } catch {
    return undefined
  }
}

function diagnosticValue(value: unknown, allowed: RegExp | ReadonlySet<string>): string | undefined {
  if (typeof value !== 'string' || value.trim() !== value) return undefined
  return (allowed instanceof RegExp ? allowed.test(value) : allowed.has(value)) ? value : undefined
}

function diagnosticEnum<T extends string>(value: unknown, allowed: ReadonlySet<T>): T | undefined {
  if (typeof value !== 'string' || value.trim() !== value) return undefined
  return allowed.has(value as T) ? value as T : undefined
}

async function readIncidentManifest(
  reference: unknown, incidentId: string, exitCode: number,
): Promise<Record<string, unknown> | undefined> {
  if (typeof reference !== 'string' || !isAbsolute(reference) || resolve(reference) !== reference) return undefined
  const home = process.env.GFLOW_CLI_HOME?.trim() || (
    process.platform === 'win32' ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'ffroliva', 'gflow-cli')
      : process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support', 'gflow-cli')
        : join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'gflow-cli')
  )
  if (process.platform === 'win32' && (!/^[a-z]:[\\/]/iu.test(home) || !/^[a-z]:[\\/]/iu.test(reference))) return undefined
  const [day, bundle, extra] = relative(join(home, 'incidents'), reference).split(sep)
  if (!day || !bundle || extra !== undefined || !/^\d{4}-\d{2}-\d{2}$/u.test(day) ||
      !new RegExp('^' + day.replaceAll('-', '') + 'T\\d{6}Z-' + incidentId + '-[0-9a-f]{6}$', 'u').test(bundle)) {
    return undefined
  }
  try {
    // Validate the actual destination, including symlinks/junctions in the incident tree.
    const localHome = await realpath(home)
    if (process.platform === 'win32' && !/^[a-z]:\\/iu.test(localHome)) return undefined
    const manifestPath = await realpath(join(reference, 'manifest.json'))
    if (relative(join(localHome, 'incidents', day, bundle, 'manifest.json'), manifestPath) !== '' ||
        !(await lstat(manifestPath)).isFile()) return undefined
    const file = await open(manifestPath, 'r')
    try {
      const info = await file.stat()
      if (!info.isFile() || info.size > MAX_INCIDENT_MANIFEST_BYTES) return undefined
      const buffer = Buffer.alloc(MAX_INCIDENT_MANIFEST_BYTES + 1)
      const { bytesRead } = await file.read(buffer)
      if (bytesRead > MAX_INCIDENT_MANIFEST_BYTES) return undefined
      const manifest = parseCliFailure(buffer.toString('utf8', 0, bytesRead))
      if (manifest?.schema === 'gflow-incident-v1' && manifest.incident_id === incidentId &&
          record(manifest.error)?.exit_code === exitCode) return manifest
    } finally {
      await file.close()
    }
  } catch {
    // A missing, invalid, or inaccessible bundle leaves the stdout diagnostics intact.
  }
  return undefined
}

async function cliFailureDiagnostics(
  error: CliError, payload: Record<string, unknown> | undefined,
): Promise<FlowCliFailureDiagnostics> {
  const exitCode = typeof error.code === 'number' && Number.isSafeInteger(error.code) ? error.code : undefined
  const diagnostics: FlowCliFailureDiagnostics = {
    exitCode,
    processErrorCode: diagnosticValue(error.code, /^[A-Z][A-Z0-9_]{1,63}$/u),
    signal: typeof error.signal === 'string' && Object.hasOwn(osConstants.signals, error.signal) ? error.signal : undefined,
    killed: typeof error.killed === 'boolean' ? error.killed : undefined,
  }
  const structured = record(payload?.error)
  if (exitCode === undefined || payload?.status !== 'fail' || !structured ||
      (structured.exit_code !== undefined && structured.exit_code !== exitCode)) return diagnostics

  const incident = record(structured.incident)
  const incidentId = diagnosticValue(incident?.id, CLI_INCIDENT_ID)
  const manifest = incidentId === undefined ? undefined : await readIncidentManifest(incident?.path, incidentId, exitCode)
  const stdoutClass = diagnosticValue(structured.class, CLI_ERROR_CLASSES)
  const manifestError = record(manifest?.error)
  const manifestClass = diagnosticValue(manifestError?.class, CLI_ERROR_CLASSES)
  // The unexpected-error JSON envelope intentionally omits the underlying class.
  const effectiveManifest = stdoutClass === undefined || stdoutClass === 'UnexpectedError' || stdoutClass === manifestClass
    ? manifestError : undefined
  return {
    ...diagnostics, incidentId,
    errorClass: diagnosticValue(effectiveManifest?.class, CLI_ERROR_CLASSES) ?? stdoutClass,
    problemType: diagnosticValue(effectiveManifest?.problem_type, CLI_PROBLEM_TYPE) ??
      diagnosticValue(structured.type, CLI_PROBLEM_TYPE),
    phase: diagnosticValue(structured.phase, CLI_PHASES) ?? diagnosticValue(effectiveManifest?.phase, CLI_PHASES),
    transport: diagnosticValue(structured.transport, CLI_TRANSPORTS) ??
      (effectiveManifest ? diagnosticValue(manifest?.transport, CLI_TRANSPORTS) : undefined),
    route: diagnosticValue(structured.route, CLI_ROUTES) ?? diagnosticValue(effectiveManifest?.route, CLI_ROUTES),
    charged: diagnosticEnum(structured.charged, CLI_CHARGED_VALUES) ??
      diagnosticEnum(effectiveManifest?.charged, CLI_CHARGED_VALUES),
    nextAction: diagnosticEnum(structured.next_action, CLI_NEXT_ACTIONS) ??
      diagnosticEnum(effectiveManifest?.next_action, CLI_NEXT_ACTIONS),
    operationId: diagnosticValue(structured.operation_id, CLI_OPERATION_ID) ??
      diagnosticValue(payload.operation_id, CLI_OPERATION_ID),
  }
}

function cliError(
  error: CliError,
  structured: Record<string, unknown> | undefined,
  diagnostics: FlowCliFailureDiagnostics,
  edit: boolean,
): FlowGenerationError {
  if (error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'EINVAL') return 'CLI_UNAVAILABLE'
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'CLI_FAILED'
  if (error.killed) return 'TIMEOUT'
  const { errorClass, route, charged, nextAction } = diagnostics
  switch (Number(error.code)) {
    case 1: return errorClass === 'TimeoutError' ? 'TIMEOUT' : 'CLI_FAILED'
    case 2: case 11: {
      if (structured?.class === 'ProfileLockedError') return 'PROFILE_BUSY'
      if (typeof structured?.type === 'string' && structured.type.endsWith('/no-profile')) return 'AUTH_REQUIRED'
      if (edit && Number(error.code) === 2 && /No such (?:command|option)/iu.test(error.stderr ?? '')) {
        return 'EDIT_UNSUPPORTED'
      }
      return 'CLI_FAILED'
    }
    case 3: case 8: return 'AUTH_REQUIRED'
    case 4: case 40:
      return errorClass === 'RateLimitError' ? 'RATE_LIMITED' : 'CLI_FAILED'
    case 5: case 41: {
      if (errorClass !== 'ContentPolicyError') return 'CLI_FAILED'
      if (route !== undefined && UPLOAD_ROUTES.has(route)) return 'CLI_FAILED'
      return 'CONTENT_POLICY_REJECTED'
    }
    case 6: case 42: return 'NETWORK_ERROR'
    case 7: case 43: {
      if (errorClass !== 'WireFormatError' && errorClass !== 'RpcResponseUnavailableError') return 'CLI_FAILED'
      if (route === undefined || !GENERATION_ROUTES.has(route)) return 'CLI_FAILED'
      if (charged === 'no') return 'CLI_FAILED'
      if (charged === 'maybe' || nextAction === 'reconcile') return 'GENERATION_RESULT_UNKNOWN'
      return 'CLI_FAILED'
    }
    case 9: case 44: return 'TIMEOUT'
    case 17: return 'MODEL_UNAVAILABLE'
    case 27: {
      if (!edit || errorClass !== 'MediaUploadRejectedError') return 'CLI_FAILED'
      if (route === undefined || !UPLOAD_ROUTES.has(route)) return 'CLI_FAILED'
      return 'REFERENCE_UPLOAD_FAILED'
    }
    case 28: case 36: return edit ? 'EDIT_UNSUPPORTED' : 'CLI_FAILED'
    case 37:
      return errorClass === 'InsufficientCreditsError' ? 'INSUFFICIENT_CREDITS' : 'CLI_FAILED'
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
