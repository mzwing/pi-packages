---
"@mzwing/pi-permission-auto-review": minor
---

Adapt to Pi 1.12.0 and @gotgenes/pi-permission-system 58.x, rename ./review exports, and harden review handling

Raise Pi peer dependencies to ^1.12.0 and @gotgenes/pi-permission-system peer support through ^58.0.0.

Breaking change (minor): rename ./review subpath exports to lowerCamelCase (DEFAULT_CONFIG -> defaultConfig, FIXED_REVIEW_PROTOCOL -> fixedReviewProtocol, POLICY_REVISION -> policyRevision, CLAUDE_CODE_POLICY_REVISION -> claudeCodePolicyRevision, CLAUDE_CODE_THINKING_PROMPT -> claudeCodeThinkingPrompt).

Fix VerdictTally for allow_units, skip event.excluded user bash entries, escalate contradictory <block> tags in fast-pass verdict parsing, refuse reset project when the project is untrusted, avoid re-serializing oversized transcript entries, scan findToolCallInput in reverse, switch the denial circuit breaker to an O(1) ring buffer, write config temp files with PID and UUID atomically, and short-circuit aborted model calls.
