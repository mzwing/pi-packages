import { expect, it } from 'vitest'
import * as review from '../src/review.js'

it('exports exactly the documented pipeline from the ./review subpath', () => {
  expect(Object.keys(review).toSorted()).toEqual([
    'buildClaudeCodeReviewMessage',
    'buildClaudeCodeSystemPrompt',
    'buildReviewPrompt',
    'buildSystemPrompt',
    'claudeCodePolicyRevision',
    'claudeCodeThinkingPrompt',
    'defaultConfig',
    'findToolCallInput',
    'fixedReviewProtocol',
    'parseClaudeCodeFastVerdict',
    'parseClaudeCodeVerdict',
    'parseReviewAssessment',
    'policyRevision',
    'renderClaudeCodeTranscript',
    'renderTranscript',
  ])
})
