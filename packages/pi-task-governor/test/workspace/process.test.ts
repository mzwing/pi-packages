import process from 'node:process'
import { describe, expect, it } from 'vitest'
import { runProcess } from '../../src/workspace/process.js'

describe('runProcess', () => {
  it('rejects oversized stderr even when shouldStop is configured', async () => {
    await expect(
      runProcess(process.execPath, ['-e', "process.stderr.write('x'.repeat(2048))"], {
        timeoutMs: 5_000,
        maxBufferBytes: 256,
        shouldStop: () => false,
      }),
    ).rejects.toThrow('output exceeded 256 bytes')
  })

  it('settles after timeout even when a detached descendant keeps stdio open', async () => {
    const script = [
      "const { spawn } = require('node:child_process')",
      "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { detached: true, stdio: 'inherit' })",
      "process.stdout.write(String(child.pid) + '\\n')",
      'child.unref()',
      'setTimeout(() => {}, 15000)',
    ].join(';')
    const startedAt = Date.now()
    const result = await runProcess(process.execPath, ['-e', script], { timeoutMs: 150 })
    const grandchildPid = Number(result.stdout.trim())
    try {
      expect(result.timedOut).toBe(true)
      expect(Date.now() - startedAt).toBeLessThan(6_000)
      expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true)
    } finally {
      if (Number.isInteger(grandchildPid) && grandchildPid > 0) {
        try {
          process.kill(-grandchildPid, 'SIGKILL')
        } catch {
          // Already exited
        }
      }
    }
  }, 10_000)
})
