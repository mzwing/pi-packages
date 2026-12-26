import type { AssistantMessage } from '@earendil-works/pi-ai'

/** The response headers Codex itself reads */
const servedModelHeaderNames = ['openai-model', 'x-openai-model']
const fasterModelHeaderName = 'x-codex-safety-buffering-faster-model'
const routingHeaderNames = [
  ...servedModelHeaderNames,
  fasterModelHeaderName,
  'x-codex-safety-buffering-enabled',
  'x-request-id',
]

export interface HeaderObservation {
  servedModel: string | undefined
  fasterFallbackModel: string | undefined
  sawRoutingHeaders: boolean
}

export interface TurnObservation {
  requestedModel: string
  servedModel: string | undefined
  servedModelSource: 'header' | 'responseModel' | undefined
  fasterFallbackModel: string | undefined
  sawRoutingHeaders: boolean
  responseId: string | undefined
  /** The Pi thinking level the turn went out at, which a virtual model's router may have picked */
  selectedEffort: string | undefined
  /** What that level maps to for this model, which is what Pi should have sent */
  expectedEffort: string | undefined
  sentEffort: string | undefined
}

export interface TurnInput {
  message: AssistantMessage
  headers: HeaderObservation | undefined
  sentEffort: string | undefined
  expectedEffort: string | undefined
}

function nonBlank(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const trimmed = value.trim()

  return trimmed.length > 0 ? trimmed : undefined
}

function firstNonBlankHeader(byName: ReadonlyMap<string, string>, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = nonBlank(byName.get(name))
    if (value !== undefined) {
      return value
    }
  }

  return undefined
}

/** Only providers that build the record from a `Headers` object lowercase the names */
export function observeHeaders(headers: Record<string, string>): HeaderObservation {
  const byName = new Map<string, string>()
  for (const [name, value] of Object.entries(headers)) {
    byName.set(name.toLowerCase(), value)
  }

  return {
    servedModel: firstNonBlankHeader(byName, servedModelHeaderNames),
    fasterFallbackModel: nonBlank(byName.get(fasterModelHeaderName)),
    sawRoutingHeaders: routingHeaderNames.some(name => byName.has(name)),
  }
}

export function observeSentEffort(payload: unknown): string | undefined {
  const request = payload as { reasoning?: { effort?: unknown }; reasoning_effort?: unknown } | null | undefined

  return nonBlank(request?.reasoning?.effort) ?? nonBlank(request?.reasoning_effort)
}

/** The header is server-stated and wins; `responseModel` covers a completions-style relay that drops it */
export function observeTurn({ message, headers, sentEffort, expectedEffort }: TurnInput): TurnObservation {
  const servedModel = headers?.servedModel ?? message.responseModel

  return {
    requestedModel: message.model,
    servedModel,
    servedModelSource:
      headers?.servedModel !== undefined ? 'header' : servedModel === undefined ? undefined : 'responseModel',
    fasterFallbackModel: headers?.fasterFallbackModel,
    sawRoutingHeaders: headers?.sawRoutingHeaders ?? false,
    responseId: message.responseId,
    selectedEffort: message.thinkingLevel,
    expectedEffort,
    sentEffort,
  }
}
