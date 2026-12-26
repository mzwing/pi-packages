import type { ImageContent, TextContent } from '@earendil-works/pi-ai'
import type { SessionEntry } from '@earendil-works/pi-coding-agent'
import { readFileSync } from 'node:fs'
import { buildContextEntries, parseSessionEntries } from '@earendil-works/pi-coding-agent'

type AgentMessage = Extract<SessionEntry, { type: 'message' }>['message']

export interface TranscriptOptions {
  /** How many items to keep, counting back from the newest */
  last: number
  /** Include tool results, which are long and usually not what a reader is after */
  tools: boolean
}

const maxTextLength = 2_000
const maxArgumentsLength = 200

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

function textOf(content: string | (TextContent | ImageContent)[], limit: number): string {
  if (typeof content === 'string') {
    return clip(content, limit)
  }
  let text = ''
  let hasPart = false
  for (const block of content) {
    if (hasPart) {
      text += '\n'
    }
    hasPart = true
    text += block.type === 'text' ? block.text : '[image]'
    if (text.length > limit) {
      return `${text.slice(0, limit)}…`
    }
  }

  return text
}

function renderMessage(message: AgentMessage, tools: boolean): string | undefined {
  switch (message.role) {
    case 'user':
      return `user: ${textOf(message.content, maxTextLength)}`
    case 'assistant': {
      const parts: string[] = []
      for (const block of message.content) {
        if (block.type === 'text') {
          parts.push(clip(block.text, maxTextLength))
        } else if (block.type === 'toolCall') {
          parts.push(`→ ${block.name}(${clip(JSON.stringify(block.arguments), maxArgumentsLength)})`)
        }
      }

      return parts.length === 0 ? undefined : `assistant: ${parts.join('\n')}`
    }
    case 'toolResult':
      return tools
        ? `${message.toolName} ${message.isError ? 'error' : 'result'}: ${textOf(message.content, maxTextLength)}`
        : undefined
    case 'bashExecution':
      return `user ran: ${message.command}`
    case 'system':
    case 'custom':
    case 'branchSummary':
    case 'compactionSummary':
    default:
      return undefined
  }
}

function renderEntry(entry: SessionEntry, tools: boolean): string | undefined {
  switch (entry.type) {
    case 'message':
      return renderMessage(entry.message, tools)
    case 'custom_message':
      return `[${entry.customType}] ${textOf(entry.content, maxTextLength)}`
    case 'compaction':
      return `[compaction summary] ${clip(entry.summary, maxTextLength)}`
    case 'branch_summary':
      return `[branch summary] ${clip(entry.summary, maxTextLength)}`
    case 'thinking_level_change':
    case 'model_change':
    case 'usage':
    case 'custom':
    case 'context_edit':
    case 'label':
    case 'session_info':
    default:
      return undefined
  }
}

/** The active branch as the session's model sees it, so a compacted past shows as its summary */
export function readTranscript(file: string, options: TranscriptOptions): string {
  if (options.last <= 0) {
    return ''
  }
  const entries = parseSessionEntries(readFileSync(file, 'utf8')).filter(
    (entry): entry is SessionEntry => entry.type !== 'session',
  )
  const contextEntries = buildContextEntries(entries)
  const rendered: string[] = []
  // Walk backwards so tool call serialization and clipping skip entries beyond `last`
  for (let index = contextEntries.length - 1; index >= 0 && rendered.length < options.last; index--) {
    const entry = contextEntries[index]
    if (entry === undefined) {
      continue
    }
    const line = renderEntry(entry, options.tools)
    if (line !== undefined) {
      rendered.push(line)
    }
  }

  return rendered.reverse().join('\n\n')
}
