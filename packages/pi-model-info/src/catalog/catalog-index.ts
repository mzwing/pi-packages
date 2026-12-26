import type { CatalogEntry, NormalizedSource } from './sources.js'
import { bareId } from './sources.js'

/** Every bucket is in source-priority order */
export interface CatalogIndex {
  /** Provider + NUL + lowercased id */
  scoped: Map<string, CatalogEntry[]>
  /** Lowercased verbatim id */
  exact: Map<string, CatalogEntry[]>
  /** Lowercased vendor-stripped id */
  bare: Map<string, CatalogEntry[]>
  /** Lowercased bare id → vendor, the last tie-break */
  vendors: Map<string, string>
}

/** NUL cannot appear in a provider or model id, so the composite key is unambiguous */
const scopeSeparator = String.fromCharCode(0)

export function scopedKey(lowerProvider: string, lowerId: string): string {
  return `${lowerProvider}${scopeSeparator}${lowerId}`
}

function push(map: Map<string, CatalogEntry[]>, key: string, entry: CatalogEntry): void {
  const bucket = map.get(key)
  if (bucket === undefined) {
    map.set(key, [entry])
  } else {
    bucket.push(entry)
  }
}

/** `sources` must come in priority order, so every bucket is ranked and the resolver never sorts by source */
export function buildCatalogIndex(sources: NormalizedSource[]): CatalogIndex {
  const index: CatalogIndex = { scoped: new Map(), exact: new Map(), bare: new Map(), vendors: new Map() }

  for (const source of sources) {
    for (const [key, vendor] of source.vendors) {
      if (!index.vendors.has(key)) {
        index.vendors.set(key, vendor)
      }
    }
    for (const entry of source.entries) {
      const lowerId = entry.sourceId.toLowerCase()
      const lowerShort = bareId(entry.sourceId).toLowerCase()
      if (entry.sourceProvider !== undefined) {
        const lowerProvider = entry.sourceProvider.toLowerCase()
        push(index.scoped, scopedKey(lowerProvider, lowerId), entry)
        if (lowerShort !== lowerId) {
          push(index.scoped, scopedKey(lowerProvider, lowerShort), entry)
        }
      }
      push(index.exact, lowerId, entry)
      const lowerCanonical = entry.canonicalId.toLowerCase()
      if (lowerCanonical !== lowerId) {
        push(index.exact, lowerCanonical, entry)
      }
      push(index.bare, lowerShort, entry)
    }
  }

  return index
}
