const blockTagPattern = /<block>\s*(yes|no)\b/gi
const closedThinkingPattern = /<thinking>[\s\S]*?<\/thinking>/g
const openThinkingPattern = /<thinking>[\s\S]*$/
const reasonTagPattern = /<reason>([\s\S]*?)<\/reason>/
const categoryTagPattern = /<category>([^<]{1,64})<\/category>/

export type ClaudeCodeFastVerdict = 'allow' | 'block' | 'unparseable'

export type ClaudeCodeVerdict = { outcome: 'allow' } | { outcome: 'deny'; category: string; reason: string }

function isWordChar(char: string): boolean {
  const code = char.charCodeAt(0)

  return (
    (code >= 97 && code <= 122) || // a-z
    (code >= 48 && code <= 57) || // 0-9
    code === 95 // _
  )
}

function startsWithWord(text: string, word: string): boolean {
  if (!text.startsWith(word)) {
    return false
  }
  const next = text[word.length]

  return next === undefined || !isWordChar(next)
}

function bracketedCategory(reason: string | undefined): string | undefined {
  if (reason === undefined || !reason.startsWith('[')) {
    return undefined
  }
  const close = reason.indexOf(']')
  if (close <= 1) {
    return undefined
  }

  return reason.slice(1, close).trim() || undefined
}

/**
 * Judged by the opening tag alone, as Claude Code's `</block>` stop sequence leaves nothing after it; a reply that
 * opens any other way goes on to the second pass
 */
export function parseFastVerdict(text: string): ClaudeCodeFastVerdict {
  const reply = text.trim()
  const openTag = '<block>'
  if (reply.slice(0, openTag.length).toLowerCase() !== openTag) {
    return 'unparseable'
  }
  const after = reply.slice(openTag.length).trimStart().slice(0, 4).toLowerCase()
  const verdict = startsWithWord(after, 'no') ? 'allow' : startsWithWord(after, 'yes') ? 'block' : 'unparseable'
  // Escalate contradictory replies when a provider ignores the stop sequence
  if (
    verdict === 'allow' &&
    new Set([...reply.matchAll(blockTagPattern)].map(match => match[1]?.toLowerCase())).size > 1
  ) {
    return 'unparseable'
  }

  return verdict
}

/** Throws on a reply with no verdict, or two that disagree, which retries the call */
export function parseVerdict(text: string): ClaudeCodeVerdict {
  const answer = text.replace(closedThinkingPattern, '').replace(openThinkingPattern, '')
  const verdicts = new Set([...answer.matchAll(blockTagPattern)].map(match => match[1]?.toLowerCase()))
  if (verdicts.size !== 1) {
    throw new Error('the review gave no single verdict')
  }
  if (verdicts.has('no')) {
    return { outcome: 'allow' }
  }

  const reason = reasonTagPattern.exec(answer)?.[1]?.trim()
  const category = categoryTagPattern.exec(answer)?.[1]?.trim() ?? bracketedCategory(reason) ?? 'Unspecified'
  const labelled = reason === undefined ? `[${category}]` : reason.startsWith('[') ? reason : `[${category}] ${reason}`

  return { outcome: 'deny', category, reason: labelled }
}
