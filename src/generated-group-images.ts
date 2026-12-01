import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { MAX_AGENT_IMAGE_BYTES, validateImageBytes, type AgentImageInput } from './agent-image-input.js'
import { isSupportedFlowImage } from './google-flow-image-generator.js'
import { sha256Utf8 } from './outbound-delivery.js'
import { isNativeGroupImageRecipient } from './proactive-group-queue.js'
import { MAX_YEYE_IMAGE_APPEARANCE_CHARS, YEYE_IMAGE_APPEARANCE_PREFIX } from './self-appearance.js'

const TTL_MS = 2 * 60 * 60_000
const MAX_RECORDS = 64
const MAX_INDEX_BYTES = 4 * 1024 * 1024
const MAX_SOURCE_BYTES = 16 * 1024 * 1024
const MAX_RESIZED_EDGE = 1280

type DispatchStatus = 'UNKNOWN' | 'DISPATCHED' | 'FAILED'

interface GeneratedImageOrigin {
  conversationId: string
  messageId: string
  requesterId: string
  originalPrompt: string
  finalPrompt: string
  imagePath: string
  lineageMessageId?: string
}

export interface GeneratedGroupImage extends GeneratedImageOrigin {
  canonicalImagePath: string
  generationStatus: 'GENERATED'
  generatedAt: number
  dispatchStatus: DispatchStatus
  dispatchObservedAt?: number
}

export interface GeneratedGroupImageInput {
  kind: 'GENERATED_IMAGE'
  mime: AgentImageInput['mime']
  bytes: Uint8Array
}

function isTaskImagePath(path: string, conversationId: string, messageId: string): boolean {
  return path.length <= 2046 && isAbsolute(path) && resolve(path) === path &&
    /^image\.(?:png|jpe?g)$/u.test(basename(path)) &&
    basename(dirname(path)) === sha256Utf8(`${conversationId}\n${messageId}`)
}

function isRecord(value: unknown): value is GeneratedGroupImage {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Partial<GeneratedGroupImage>
  const maxFinalPromptChars = record.lineageMessageId === undefined ? 2000 : 2100
  return typeof record.conversationId === 'string' && isNativeGroupImageRecipient(record.conversationId) &&
    typeof record.messageId === 'string' && record.messageId.length > 0 && record.messageId.length <= 256 &&
    (record.lineageMessageId === undefined || (typeof record.lineageMessageId === 'string' &&
      record.lineageMessageId.length > 0 && record.lineageMessageId.length <= 256)) &&
    typeof record.requesterId === 'string' && record.requesterId.length > 0 && record.requesterId.length <= 256 &&
    typeof record.originalPrompt === 'string' && record.originalPrompt.length > 0 && record.originalPrompt.length <= 2000 &&
    typeof record.finalPrompt === 'string' && record.finalPrompt.startsWith(record.originalPrompt) &&
    record.finalPrompt.length <= maxFinalPromptChars +
      (record.finalPrompt.startsWith(YEYE_IMAGE_APPEARANCE_PREFIX, record.originalPrompt.length) ? MAX_YEYE_IMAGE_APPEARANCE_CHARS : 0) &&
    typeof record.imagePath === 'string' &&
    isTaskImagePath(record.imagePath, record.conversationId, record.messageId) &&
    typeof record.canonicalImagePath === 'string' && basename(record.canonicalImagePath) === basename(record.imagePath) &&
    isTaskImagePath(record.canonicalImagePath, record.conversationId, record.messageId) &&
    record.generationStatus === 'GENERATED' && Number.isSafeInteger(record.generatedAt) &&
    (record.dispatchStatus === 'UNKNOWN' || record.dispatchStatus === 'DISPATCHED' || record.dispatchStatus === 'FAILED') &&
    (record.dispatchObservedAt === undefined ? record.dispatchStatus === 'UNKNOWN' :
      Number.isSafeInteger(record.dispatchObservedAt) && record.dispatchObservedAt >= record.generatedAt!)
}

/** Bounded references to already generated files. The outbound store still owns ACK validation. */
export class GeneratedGroupImageStore {
  private readonly records = new Map<string, GeneratedGroupImage>()
  private readonly ready: Promise<void>
  private pendingWrite = Promise.resolve()

  public constructor(private readonly filePath?: string) {
    this.ready = filePath ? this.restore(filePath) : Promise.resolve()
  }

  public async recordGenerated(origin: GeneratedImageOrigin): Promise<void> {
    await this.ready
    try {
      const canonicalImagePath = await realpath(origin.imagePath)
      const record: GeneratedGroupImage = {
        ...origin, canonicalImagePath, generationStatus: 'GENERATED',
        generatedAt: Date.now(), dispatchStatus: 'UNKNOWN',
      }
      if (!isRecord(record)) return
      this.records.set(record.imagePath, record)
      this.prune()
      this.persist()
    } catch {
      console.log('[GROUP_IMAGE_ASSOCIATION] result=IMAGE_REFERENCE_UNAVAILABLE')
    }
  }

  /** Called only after validation of a matching image ACK, or a local enqueue refusal. */
  public observeDispatch(conversationId: string, imagePath: string, status: DispatchStatus): void {
    const record = this.records.get(imagePath)
    if (!record || record.conversationId !== conversationId) return
    this.records.set(imagePath, { ...record, dispatchStatus: status, dispatchObservedAt: Date.now() })
    this.persist()
  }

  public async recentInGroup(conversationId: string): Promise<readonly GeneratedGroupImage[]> {
    await this.ready
    if (this.prune()) this.persist()
    return [...this.records.values()].filter((record) => record.conversationId === conversationId)
  }

  private prune(): boolean {
    const before = this.records.size
    const cutoff = Date.now() - TTL_MS
    for (const [key, record] of this.records) {
      if (record.generatedAt < cutoff || this.records.size > MAX_RECORDS) this.records.delete(key)
    }
    return before !== this.records.size
  }

  private async restore(filePath: string): Promise<void> {
    try {
      const file = await open(filePath, 'r')
      try {
        const info = await file.stat()
        if (!info.isFile() || info.size > MAX_INDEX_BYTES) throw new Error('INVALID_IMAGE_INDEX')
        const raw: unknown = JSON.parse((await readExact(file, info.size)).toString('utf8'))
        if (!Array.isArray(raw)) throw new Error('INVALID_IMAGE_INDEX')
        for (const record of raw.slice(-MAX_RECORDS)) {
          if (isRecord(record)) this.records.set(record.imagePath, record)
        }
      } finally {
        await file.close()
      }
      if (this.prune()) this.persist()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.log('[GROUP_IMAGE_ASSOCIATION] result=RESTORE_FAILED')
      }
    }
  }

  private persist(): void {
    const filePath = this.filePath
    if (filePath === undefined) return
    this.pendingWrite = this.pendingWrite.then(async () => {
      const directory = dirname(filePath)
      const temporary = `${filePath}.${randomUUID()}.tmp`
      try {
        await mkdir(directory, { recursive: true })
        await writeFile(temporary, JSON.stringify([...this.records.values()]), { flag: 'wx', mode: 0o600 })
        await rename(temporary, filePath)
      } finally {
        await rm(temporary, { force: true }).catch(() => undefined)
      }
    }).catch(() => { console.log('[GROUP_IMAGE_ASSOCIATION] result=PERSIST_FAILED') })
  }
}

async function readExact(file: Awaited<ReturnType<typeof open>>, size: number): Promise<Buffer> {
  const buffer = Buffer.alloc(size + 1)
  let read = 0
  while (read < buffer.length) {
    const { bytesRead } = await file.read(buffer, read, buffer.length - read, read)
    if (bytesRead === 0) break
    read += bytesRead
  }
  if (read !== size) {
    buffer.fill(0)
    throw new Error('FILE_CHANGED')
  }
  return buffer.subarray(0, size)
}

async function openGeneratedGroupImage(record: GeneratedGroupImage) {
  const { imagePath, canonicalImagePath } = record
  if (!(await lstat(imagePath)).isFile() || await realpath(imagePath) !== canonicalImagePath) {
    throw new Error('IMAGE_REFERENCE_CHANGED')
  }
  const file = await open(canonicalImagePath, 'r')
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > MAX_SOURCE_BYTES || !await isSupportedFlowImage(file, imagePath, info.size)) {
      throw new Error('UNSUPPORTED_GENERATED_IMAGE')
    }
    return { file, size: info.size }
  } catch (error) {
    await file.close()
    throw error
  }
}

/** Validate the original file without resizing it for the Flow reference upload. */
export async function generatedGroupImageReferencePath(record: GeneratedGroupImage): Promise<string> {
  const { file } = await openGeneratedGroupImage(record)
  await file.close()
  return record.canonicalImagePath
}

/** Called with a record selected from the current group, never with text supplied by a requester. */
export async function readGeneratedGroupImage(record: GeneratedGroupImage): Promise<GeneratedGroupImageInput> {
  const { file, size } = await openGeneratedGroupImage(record)
  try {
    const { imagePath } = record
    const png = imagePath.endsWith('.png')
    const source = await readExact(file, size)
    if (source.length <= MAX_AGENT_IMAGE_BYTES) {
      const media = { kind: 'GENERATED_IMAGE', mime: png ? 'image/png' : 'image/jpeg', bytes: source } as const
      try {
        validateImageBytes(media)
        return media
      } catch (error) {
        source.fill(0)
        throw error
      }
    }
    if (png && source.readUInt32BE(16) * source.readUInt32BE(20) > 16_000_000) {
      source.fill(0)
      throw new Error('IMAGE_DIMENSIONS_EXCEEDED')
    }
    try {
      const { default: Jimp } = await import('jimp')
      const image = await Jimp.read(source)
      try {
        if (Math.max(image.bitmap.width, image.bitmap.height) > MAX_RESIZED_EDGE) {
          image.scaleToFit(MAX_RESIZED_EDGE, MAX_RESIZED_EDGE)
        }
        const bytes = await image.background(0xffffffff).quality(80).getBufferAsync(Jimp.MIME_JPEG)
        const media = { kind: 'GENERATED_IMAGE', mime: 'image/jpeg', bytes } as const
        try {
          validateImageBytes(media)
          return media
        } catch (error) {
          bytes.fill(0)
          throw error
        }
      } finally {
        image.bitmap.data.fill(0)
      }
    } finally {
      source.fill(0)
    }
  } finally {
    await file.close()
  }
}
