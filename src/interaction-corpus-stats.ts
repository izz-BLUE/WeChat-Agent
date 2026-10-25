import 'dotenv/config'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isCorpusRecord, resolveInteractionCorpusDir } from './interaction-corpus.js'

/** Read-only: does not initialize a collector, salt, directory or provider. */
export async function interactionCorpusStats(root: string): Promise<Record<string, number | string>> {
  const totals = { TOTAL_INTERACTIONS: 0, QUALITY_ELIGIBLE: 0, DELIVERY_ACK: 0,
    DELIVERY_FAILED: 0, GENERATION_FAILED: 0, SCOPES: 0, INVALID_RECORDS: 0, READY_FOR_ANALYSIS: 'NO' }
  let scopes: string[]
  try { scopes = await readdir(join(root, 'v1')) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return totals
    throw error
  }
  const seen = new Set<string>()
  for (const scope of scopes.filter((name) => /^[a-f0-9]{64}$/u.test(name))) {
    let count = 0
    for (const file of (await readdir(join(root, 'v1', scope))).filter((name) => /^\d{4}-\d{2}\.jsonl$/u.test(name))) {
      const data = await readFile(join(root, 'v1', scope, file), 'utf8')
      for (const line of data.split('\n').filter(Boolean)) {
        try {
          const record: unknown = JSON.parse(line)
          if (!isCorpusRecord(record) || record.scope_id !== scope) throw new Error('INVALID_RECORD')
          if (seen.has(record.interaction_id)) continue
          seen.add(record.interaction_id)
          count++
          totals.TOTAL_INTERACTIONS++
          if (record.quality_eligible) totals.QUALITY_ELIGIBLE++
          if (record.delivery_status === 'ack') totals.DELIVERY_ACK++
          if (record.delivery_status === 'failed') totals.DELIVERY_FAILED++
          if (record.generation_status === 'failed') totals.GENERATION_FAILED++
        } catch { totals.INVALID_RECORDS++ }
      }
    }
    if (count) totals.SCOPES++
  }
  totals.READY_FOR_ANALYSIS = totals.QUALITY_ELIGIBLE >= 300 ? 'YES' : 'NO'
  return totals
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  interactionCorpusStats(resolveInteractionCorpusDir()).then((totals) => {
    for (const [key, value] of Object.entries(totals)) console.log(`${key}=${value}`)
  }).catch(() => { console.error('CORPUS_STATS=FAIL errorCode=CORPUS_READ_FAILED'); process.exitCode = 1 })
}
