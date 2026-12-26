/** A convenience, never the source of truth: an unranked slug is unrecorded, never fine */
const builtInModelTiers: Record<string, number> = {
  'gpt-6-astra': 100,
  'gpt-6.1-sol': 96,
  'gpt-6-sol': 94,
  'gpt-5.6-sol': 90,
  'gpt-5.6-terra': 65,
  'gpt-5.5': 60,
  'gpt-6-luna': 42,
  'gpt-5.6-luna': 40,
  'gpt-5.4': 38,
  'gpt-5.4-mini': 25,
  'gpt-5.3-codex-spark': 20,
  'gpt-5.2': 15,
}

const openaiPrefixes = [
  'gpt-',
  'gpt3',
  'gpt4',
  'gpt5',
  'gpt6',
  'chatgpt',
  'codex',
  'o1-',
  'o3-',
  'o4-',
  'text-davinci',
  'davinci',
  'babbage',
]

/** Smallest first. The class orders two OpenAI slugs before their version does */
const openaiClasses = ['luna', 'terra', 'sol', 'astra']

const smallModelMarkers = new Set([
  'mini',
  'nano',
  'small',
  'tiny',
  'micro',
  'lite',
  'light',
  'flash',
  'air',
  'spark',
  'turbo',
  'fast',
  'instant',
  'haiku',
])

const largeModelMarkers = new Set(['pro', 'max', 'ultra', 'opus', 'large', 'heavy', 'xl'])

function isSlugDelimiter(char: string): boolean {
  if (
    char === '-' ||
    char === '_' ||
    char === '/' ||
    char === ':' ||
    char === ' ' ||
    char === '\t' ||
    char === '\n' ||
    char === '\r' ||
    char === '\v' ||
    char === '\f'
  ) {
    return true
  }

  // Fallback for non-ASCII whitespace so delimiter splitting matches `\s`
  return char.charCodeAt(0) > 127 && char.trim().length === 0
}

function splitSlugTokens(slug: string): string[] {
  const tokens: string[] = []
  let start = -1
  for (let index = 0; index <= slug.length; index += 1) {
    const char = slug[index]
    const isBoundary = char === undefined || isSlugDelimiter(char)
    if (isBoundary && start >= 0) {
      tokens.push(slug.slice(start, index))
      start = -1
    } else if (!isBoundary && start < 0) {
      start = index
    }
  }

  return tokens
}

// Parses tokens like '5.6' -> [5, 6] or '4o' -> [4] with suffix 'o'
function parseVersionToken(token: string): { version: number[]; suffix: string } | undefined {
  let index = token.startsWith('v') ? 1 : 0
  const version: number[] = []
  while (index <= token.length) {
    const start = index
    while (index < token.length) {
      const char = token[index]
      if (char === undefined || char < '0' || char > '9') {
        break
      }
      index += 1
    }
    if (index === start) {
      return undefined
    }
    version.push(Number(token.slice(start, index)))
    if (token[index] !== '.') {
      break
    }
    index += 1
  }

  const suffixStart = index
  while (index < token.length) {
    const char = token[index]
    if (char === undefined || char < 'a' || char > 'z') {
      return undefined
    }
    index += 1
  }

  return { version, suffix: token.slice(suffixStart) }
}

function findRecordedBase(key: string, recorded: ReadonlySet<string>, maxRecordedLength: number): string | undefined {
  if (recorded.has(key)) {
    return key
  }
  for (let index = Math.min(key.length - 1, maxRecordedLength); index > 0; index -= 1) {
    const char = key[index]
    if (char === '-' || char === '_') {
      const prefix = key.slice(0, index)
      if (recorded.has(prefix)) {
        return prefix
      }
    }
  }

  return undefined
}

export interface ModelIdentity {
  /** Trimmed and lowercased slug */
  key: string
  vendor: 'openai' | 'other'
  family: string | undefined
  version: number[]
  variant: string | undefined
  sizeMarker: string | undefined
  largeMarker: string | undefined
  /** Index into `openaiClasses` */
  classRank: number | undefined
  known: boolean
  /** The recorded slug this one is, or extends with a server-side suffix */
  base: string | undefined
  tier: number | undefined
}

export type IdentifyModel = (slug: string) => ModelIdentity

type SlugShape = Pick<
  ModelIdentity,
  'vendor' | 'family' | 'version' | 'variant' | 'sizeMarker' | 'largeMarker' | 'classRank'
>

/** 'gpt-5.7-mini' parses as openai, family gpt, version [5, 7], marker 'mini' without being recorded anywhere */
function parseSlug(slug: string): SlugShape {
  const vendor = openaiPrefixes.some(prefix => slug.startsWith(prefix)) ? 'openai' : 'other'
  const [family, ...rest] = splitSlugTokens(slug)
  let version: number[] = []
  let versionIndex = -1
  let versionSuffix = ''
  // Markers sit mid-slug too ('claude-opus-5'), not only in the tail
  let sizeMarker: string | undefined
  let largeMarker: string | undefined
  let classRank: number | undefined

  for (const [index, token] of rest.entries()) {
    if (versionIndex < 0) {
      const parsed = parseVersionToken(token)
      if (parsed !== undefined) {
        version = parsed.version
        versionIndex = index
        versionSuffix = parsed.suffix
      }
    }
    if (vendor === 'openai' && classRank === undefined) {
      const rank = openaiClasses.indexOf(token)
      if (rank >= 0) {
        classRank = rank
      }
    }
    if (sizeMarker === undefined && smallModelMarkers.has(token)) {
      sizeMarker = token
    }
    if (largeMarker === undefined && largeModelMarkers.has(token)) {
      largeMarker = token
    }
  }

  let tail: string[]
  if (versionIndex < 0) {
    tail = rest
  } else {
    const afterVersion = rest.slice(versionIndex + 1)
    tail = versionSuffix === '' ? afterVersion : [versionSuffix, ...afterVersion]
  }

  return {
    vendor,
    family,
    version,
    variant: tail.length > 0 ? tail.join('-') : undefined,
    sizeMarker,
    largeMarker,
    classRank,
  }
}

/** Negative when `left` is older, positive when newer, zero when equal */
export function compareVersions(left: number[], right: number[]): number {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0)
    if (difference !== 0) {
      return difference
    }
  }

  return 0
}

/**
 * Resolves a slug against the configured ranks, the built-in table and the slugs Pi's registry offers,
 * then falls back to its shape, so an unrecorded model is still judged rather than waved through
 */
export function createIdentityResolver(tiers: Record<string, number>, registrySlugs: readonly string[]): IdentifyModel {
  const ranks = new Map(Object.entries(builtInModelTiers))
  for (const [slug, rank] of Object.entries(tiers)) {
    ranks.set(slug, rank)
  }
  const recorded = new Set(ranks.keys())
  for (const slug of registrySlugs) {
    recorded.add(slug.trim().toLowerCase())
  }
  let maxRecordedLength = 0
  for (const slug of recorded) {
    if (slug.length > maxRecordedLength) {
      maxRecordedLength = slug.length
    }
  }

  return slug => {
    const key = slug.trim().toLowerCase()
    const base = findRecordedBase(key, recorded, maxRecordedLength)

    return {
      ...parseSlug(base ?? key),
      key,
      known: base !== undefined,
      base,
      tier: base === undefined ? undefined : ranks.get(base),
    }
  }
}
