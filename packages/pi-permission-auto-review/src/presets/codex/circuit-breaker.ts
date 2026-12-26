import type { DenialLimiter } from '../presets.js'

const maxConsecutiveDenials = 3
const recentWindowSize = 50
const maxRecentDenials = 10
const circuitOpenRefusal =
  'Too many denials this turn; further requests are refused unreviewed until the next turn. Ask the user for explicit approval before retrying'

export class DenialCircuitBreaker implements DenialLimiter {
  private consecutiveDenials = 0
  private recentDenials: boolean[] = Array.from<boolean>({ length: recentWindowSize }).fill(false)
  private recentHead = 0
  private recentDenialCount = 0

  refusal(): string | undefined {
    const open = this.consecutiveDenials >= maxConsecutiveDenials || this.recentDenialCount >= maxRecentDenials

    return open ? circuitOpenRefusal : undefined
  }

  recordDenial(): undefined {
    this.consecutiveDenials += 1
    this.recordRecent(true)

    return undefined
  }

  recordNonDenial(): void {
    this.consecutiveDenials = 0
    this.recordRecent(false)
  }

  resetTurn(): void {
    this.consecutiveDenials = 0
    this.recentDenials.fill(false)
    this.recentHead = 0
    this.recentDenialCount = 0
  }

  private recordRecent(denied: boolean): void {
    const evicted = this.recentDenials[this.recentHead] ?? false
    if (evicted !== denied) {
      this.recentDenialCount += denied ? 1 : -1
      this.recentDenials[this.recentHead] = denied
    }
    this.recentHead = (this.recentHead + 1) % recentWindowSize
  }
}
