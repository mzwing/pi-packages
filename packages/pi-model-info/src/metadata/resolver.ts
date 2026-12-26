import type { CatalogIndex } from '../catalog/catalog-index.js'
import type { CatalogEntry } from '../catalog/sources.js'
import type { AffixRule, ResolvedProvider } from '../config.js'
import { scopedKey } from '../catalog/catalog-index.js'
import { bareId, vendorOf } from '../catalog/sources.js'

type MatchKind = 'alias' | 'exact' | 'vendor-qualified' | 'stripped'

export interface ResolvedMatch {
  kind: 'resolved'
  entry: CatalogEntry
  /** Same-provider entry from another source, for structural backfill only */
  donor: CatalogEntry | undefined
  matchKind: MatchKind
  prefixRule: AffixRule | undefined
  suffixRule: AffixRule | undefined
}

export type Resolution =
  | ResolvedMatch
  | { kind: 'ambiguous'; candidates: CatalogEntry[] }
  | { kind: 'unresolved'; reason: 'no-match' | 'alias-miss' | 'rules-disabled' | 'skipped' }

export interface ResolveInput {
  index: CatalogIndex
  provider: ResolvedProvider
  prefixRules: AffixRule[]
  suffixRules: AffixRule[]
  modelId: string
}

interface ProviderScope {
  lowerCatalogProvider: string | undefined
  lowerProviderId: string
}

interface Hit {
  entry: CatalogEntry
  /** Same-provider entry from another source, for structural backfill only */
  donor: CatalogEntry | undefined
  viaVendorSplit: boolean
}

type Outcome = { hit: Hit } | { ambiguous: CatalogEntry[] } | undefined

interface KeyForm {
  lowerScope: string | undefined
  lowerId: string
  lowerRest: string
  /** This form is scoped by the vendor parsed out of the requested id */
  vendorScoped: boolean
  hasVendor: boolean
}

/**
 * Vendor qualification is a key form rather than an affix rule: relays overwhelmingly use
 * `vendor/model` ids, and spending the one-prefix budget on that would leave nothing for a real
 * prefix. The vendor-scoped form deliberately precedes the unscoped one, whose bare-id fallback can
 * return several providers — an explicit `anthropic/…` should settle that outright
 */
function keyForms(scope: ProviderScope, id: string): KeyForm[] {
  const forms: KeyForm[] = []
  const vendor = vendorOf(id)
  const lowerVendor = vendor?.toLowerCase()
  const lowerId = id.toLowerCase()
  const lowerRest = vendor === undefined ? lowerId : bareId(id).toLowerCase()
  const hasVendor = vendor !== undefined

  if (scope.lowerCatalogProvider !== undefined) {
    forms.push({ lowerScope: scope.lowerCatalogProvider, lowerId, lowerRest, vendorScoped: false, hasVendor })
    if (hasVendor) {
      forms.push({
        lowerScope: scope.lowerCatalogProvider,
        lowerId: lowerRest,
        lowerRest,
        vendorScoped: false,
        hasVendor,
      })
    }
  }
  forms.push({ lowerScope: scope.lowerProviderId, lowerId, lowerRest, vendorScoped: false, hasVendor })
  if (lowerVendor !== undefined) {
    forms.push({ lowerScope: lowerVendor, lowerId: lowerRest, lowerRest, vendorScoped: true, hasVendor })
  }
  forms.push({ lowerScope: undefined, lowerId, lowerRest, vendorScoped: false, hasVendor })

  return forms
}

interface Candidates {
  entries: CatalogEntry[]
  /** True when the verbatim id missed and the vendor-stripped id was used instead */
  viaBare: boolean
}

function candidatesFor(index: CatalogIndex, form: KeyForm): Candidates {
  if (form.lowerScope !== undefined) {
    return { entries: index.scoped.get(scopedKey(form.lowerScope, form.lowerId)) ?? [], viaBare: false }
  }
  const exact = index.exact.get(form.lowerId)
  if (exact !== undefined && exact.length > 0) {
    return { entries: exact, viaBare: false }
  }

  return { entries: index.bare.get(form.lowerRest) ?? [], viaBare: true }
}

/**
 * The tie-break selects a PROVIDER; insertion order (already source-ranked) then selects the entry.
 * Splicing fields from two providers would be incoherent — the same bare id genuinely differs in
 * price and limits between them
 */
function select(found: Candidates, index: CatalogIndex, scope: ProviderScope, form: KeyForm): Outcome {
  const candidates = found.entries
  if (candidates.length === 0) {
    return undefined
  }
  const viaVendorSplit = form.vendorScoped || (found.viaBare && form.hasVendor)
  const first = candidates[0]!
  if (candidates.length === 1) {
    return { hit: { entry: first, donor: undefined, viaVendorSplit } }
  }

  const groups = Map.groupBy(candidates, candidate => (candidate.sourceProvider ?? '').toLowerCase())
  let group: CatalogEntry[] | undefined
  if (groups.size === 1) {
    group = groups.values().next().value
  } else {
    // A vendor named in the request never reaches the tie-break: `keyForms` already scoped the lookup to it
    const oracleVendor = index.vendors.get(bareId(form.lowerId))
    group =
      (scope.lowerCatalogProvider === undefined ? undefined : groups.get(scope.lowerCatalogProvider)) ??
      groups.get(scope.lowerProviderId) ??
      (oracleVendor === undefined ? undefined : groups.get(oracleVendor.toLowerCase()))
  }
  if (group === undefined) {
    return { ambiguous: candidates }
  }
  const winner = group[0]!

  return {
    hit: {
      entry: winner,
      // pi.dev is the only source carrying `thinkingLevelMap` and `compat`, so the only useful donor
      donor: group.find(entry => entry !== winner && entry.source === 'pi.dev'),
      viaVendorSplit,
    },
  }
}

function lookup(index: CatalogIndex, scope: ProviderScope, id: string): Outcome {
  for (const form of keyForms(scope, id)) {
    const outcome = select(candidatesFor(index, form), index, scope, form)
    if (outcome !== undefined) {
      return outcome
    }
  }

  return undefined
}

function matched(hit: Hit, matchKind: MatchKind, prefixRule?: AffixRule, suffixRule?: AffixRule): ResolvedMatch {
  return { kind: 'resolved', entry: hit.entry, donor: hit.donor, matchKind, prefixRule, suffixRule }
}

/** Removes at most one prefix and one suffix; a no-op or empty residual is not a match */
function strip(id: string, prefix: AffixRule | undefined, suffix: AffixRule | undefined): string | undefined {
  let out = id
  if (prefix !== undefined) {
    if (!out.startsWith(prefix.value)) {
      return undefined
    }
    out = out.slice(prefix.value.length)
  }
  if (suffix !== undefined) {
    if (!out.endsWith(suffix.value)) {
      return undefined
    }
    out = out.slice(0, out.length - suffix.value.length)
  }

  return out.length === 0 || out === id ? undefined : out
}

/** unset = every rule · `[]` = none · `['id']` = only those */
function gateRules(allowed: string[] | undefined, rules: AffixRule[]): AffixRule[] {
  if (allowed === undefined) {
    return rules
  }
  if (allowed.length === 0) {
    return []
  }
  const ids = new Set(allowed)

  return rules.filter(rule => ids.has(rule.id))
}

function tryStrip(
  index: CatalogIndex,
  scope: ProviderScope,
  modelId: string,
  prefix: AffixRule | undefined,
  suffix: AffixRule | undefined,
): Resolution | undefined {
  const stripped = strip(modelId, prefix, suffix)
  if (stripped === undefined) {
    return undefined
  }
  const outcome = lookup(index, scope, stripped)
  if (outcome === undefined) {
    return undefined
  }

  return 'ambiguous' in outcome
    ? { kind: 'ambiguous', candidates: outcome.ambiguous }
    : matched(outcome.hit, 'stripped', prefix, suffix)
}

export function resolveModel(input: ResolveInput): Resolution {
  const { index, provider, modelId } = input
  const gate = provider.models.get(modelId)

  if (gate?.skip === true) {
    return { kind: 'unresolved', reason: 'skipped' }
  }

  const scope: ProviderScope = {
    lowerCatalogProvider: provider.catalogProvider?.toLowerCase(),
    lowerProviderId: provider.id.toLowerCase(),
  }

  // An alias miss is reported rather than falling through, which would hide a config typo forever
  if (gate?.alias !== undefined) {
    const outcome = lookup(index, scope, gate.alias)
    if (outcome === undefined) {
      return { kind: 'unresolved', reason: 'alias-miss' }
    }

    return 'ambiguous' in outcome ? { kind: 'ambiguous', candidates: outcome.ambiguous } : matched(outcome.hit, 'alias')
  }

  // The unstripped id always comes first: catalogs really do carry `:free` and `-free` as distinct
  // entries with their own pricing
  const direct = lookup(index, scope, modelId)
  if (direct !== undefined) {
    if ('ambiguous' in direct) {
      return { kind: 'ambiguous', candidates: direct.ambiguous }
    }

    return matched(direct.hit, direct.hit.viaVendorSplit ? 'vendor-qualified' : 'exact')
  }

  const prefixes = gateRules(gate?.prefixes, input.prefixRules)
  const suffixes = gateRules(gate?.suffixes, input.suffixRules)
  // Single strips before double strips, so `x-preview-free` does not lose `-preview` when only `-free`
  // was needed. Rules arrive longest-value-first, so a broad `-free` cannot shadow `-preview-free`
  for (const suffix of suffixes) {
    const resolved = tryStrip(index, scope, modelId, undefined, suffix)
    if (resolved !== undefined) {
      return resolved
    }
  }
  for (const prefix of prefixes) {
    const resolved = tryStrip(index, scope, modelId, prefix, undefined)
    if (resolved !== undefined) {
      return resolved
    }
  }
  for (const prefix of prefixes) {
    for (const suffix of suffixes) {
      const resolved = tryStrip(index, scope, modelId, prefix, suffix)
      if (resolved !== undefined) {
        return resolved
      }
    }
  }

  const hadRules = input.prefixRules.length > 0 || input.suffixRules.length > 0

  return {
    kind: 'unresolved',
    reason: hadRules && prefixes.length === 0 && suffixes.length === 0 ? 'rules-disabled' : 'no-match',
  }
}
