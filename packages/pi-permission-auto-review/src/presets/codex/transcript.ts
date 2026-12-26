import type { SessionEvent } from '../session.js'
import type { SessionEntry } from '@earendil-works/pi-coding-agent'
import { approximateTokens, serializeUnknown, truncateToFit } from '../../text.js'
import { decodeSession } from '../session.js'

const maxRecentUntrustedEntries = 40
const transcriptTokenBudgets = { message: 10_000, tool: 10_000 }
const entryTokenBudgets = { message: 2_000, tool: 1_000 }

type TranscriptKind = 'user' | 'user_interaction' | 'assistant' | 'tool'

interface TranscriptEntry {
  index: number
  kind: TranscriptKind
  label: string
  text: string
  truncated?: boolean
}

interface PreparedEntry extends TranscriptEntry {
  rendered: string
}

interface TranscriptStats {
  transcriptEntriesRetained: number
  transcriptEntriesOmitted: number
  transcriptEntriesTruncated: number
  directUserEntriesRetained: number
  directUserEntriesOmitted: number
  directUserEntriesTruncated: number
  userInteractionEntriesRetained: number
  userInteractionEntriesOmitted: number
  userInteractionEntriesTruncated: number
  latestTrustedEntryRetained: boolean
}

export interface RenderedTranscript {
  entries: string[]
  stats: TranscriptStats
}

function transcriptEntries(event: SessionEvent): TranscriptEntry[] {
  const { index } = event
  switch (event.kind) {
    case 'user':
      return [{ index, kind: 'user', label: 'user', text: event.text }]
    case 'assistant':
      return [{ index, kind: 'assistant', label: 'assistant', text: event.text }]
    case 'toolCall':
      return [{ index, kind: 'tool', label: `tool:${event.name}`, text: serializeUnknown(event.input) }]
    case 'toolResult':
      return event.text
        ? [{ index, kind: 'tool', label: `tool:${event.name}${event.isError ? ' (error)' : ''}`, text: event.text }]
        : []
    case 'interaction':
      return [
        {
          index,
          kind: 'user_interaction',
          label: `user_interaction:${event.name}`,
          text: JSON.stringify(event.answers),
        },
      ]
    case 'userBash':
      // Respect Pi's exclusion flag so shell output hidden from model context never reaches the reviewer
      return event.excluded
        ? []
        : [{ index, kind: 'tool', label: 'tool:user-bash', text: `${event.command}\n${event.output}` }]
    case 'note':
      return [{ index, kind: 'assistant', label: event.label, text: event.text }]
  }
}

function renderEntry(entry: TranscriptEntry): string {
  return JSON.stringify({ index: entry.index, source: entry.kind, label: entry.label, content: entry.text })
}

function pool(entry: TranscriptEntry): 'message' | 'tool' {
  return entry.kind === 'tool' ? 'tool' : 'message'
}

function pretruncate(entry: TranscriptEntry): PreparedEntry {
  const limit = entryTokenBudgets[pool(entry)] * 4
  const full = renderEntry(entry)
  if (full.length <= limit) {
    return { ...entry, rendered: full }
  }
  const { text, rendered } = truncateToFit(entry.text, limit, candidate => renderEntry({ ...entry, text: candidate }))

  return { ...entry, text, truncated: true, rendered }
}

function isTrusted(entry: TranscriptEntry): boolean {
  return entry.kind === 'user' || entry.kind === 'user_interaction'
}

/**
 * Keeps the first and latest trusted records unconditionally, then other trusted records newest first, then the
 * newest untrusted ones; the untrusted cap never evicts an authorization that was already selected. A follow-up
 * review sees only the entries from `from` on, which still count an answer to a question asked before them
 */
export function renderTranscript(sessionEntries: SessionEntry[], from = 0): RenderedTranscript {
  const all = decodeSession(sessionEntries)
    .filter(event => event.index >= from)
    .flatMap(transcriptEntries)
    .map(pretruncate)
  const trusted = all.filter(isTrusted)
  const selected = new Set<PreparedEntry>()
  const used = { message: 0, tool: 0 }
  const take = (entry: PreparedEntry, force = false): boolean => {
    const tokens = approximateTokens(entry.rendered)
    if (!force && used[pool(entry)] + tokens > transcriptTokenBudgets[pool(entry)]) {
      return false
    }
    used[pool(entry)] += tokens
    selected.add(entry)

    return true
  }

  for (const anchor of [trusted[0], trusted.at(-1)]) {
    if (anchor !== undefined && !selected.has(anchor)) {
      take(anchor, true)
    }
  }
  for (const entry of trusted.toReversed()) {
    if (!selected.has(entry)) {
      take(entry)
    }
  }
  let untrustedRetained = 0
  for (const entry of all.toReversed()) {
    if (!isTrusted(entry) && untrustedRetained < maxRecentUntrustedEntries && take(entry)) {
      untrustedRetained += 1
    }
  }

  const entries: string[] = []
  const latest = trusted.at(-1)
  const stats: TranscriptStats = {
    transcriptEntriesRetained: 0,
    transcriptEntriesOmitted: 0,
    transcriptEntriesTruncated: 0,
    directUserEntriesRetained: 0,
    directUserEntriesOmitted: 0,
    directUserEntriesTruncated: 0,
    userInteractionEntriesRetained: 0,
    userInteractionEntriesOmitted: 0,
    userInteractionEntriesTruncated: 0,
    latestTrustedEntryRetained: latest !== undefined && selected.has(latest),
  }
  for (const entry of all) {
    if (selected.has(entry)) {
      entries.push(entry.rendered)
      stats.transcriptEntriesRetained += 1
      if (entry.truncated === true) {
        stats.transcriptEntriesTruncated += 1
      }
      if (entry.kind === 'user') {
        stats.directUserEntriesRetained += 1
        if (entry.truncated === true) {
          stats.directUserEntriesTruncated += 1
        }
      } else if (entry.kind === 'user_interaction') {
        stats.userInteractionEntriesRetained += 1
        if (entry.truncated === true) {
          stats.userInteractionEntriesTruncated += 1
        }
      }
    } else {
      stats.transcriptEntriesOmitted += 1
      if (entry.kind === 'user') {
        stats.directUserEntriesOmitted += 1
      } else if (entry.kind === 'user_interaction') {
        stats.userInteractionEntriesOmitted += 1
      }
    }
  }

  return { entries, stats }
}
