import type { MemoryContextItem } from './memory-models.js'
import { normalizeStoredSelfAddressPreference } from './self-address-preference.js'

/** Return a single, unambiguous preference already authorized for this requester. */
export function preferredAddressNameFromMemory(
  items: readonly MemoryContextItem[] | undefined,
): string | null {
  const names = new Set<string>()
  for (const item of items ?? []) {
    if (item.scope !== 'PERSONAL' || item.kind !== 'ADDRESS_PREFERENCE') continue
    const name = normalizeStoredSelfAddressPreference(item.content, {
      trustedStructured: item.structuredAddress === true,
    })
    if (name !== null) names.add(name)
  }
  return names.size === 1 ? [...names][0] ?? null : null
}
