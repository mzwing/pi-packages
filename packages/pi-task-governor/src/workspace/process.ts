import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import process from 'node:process'

const killGraceMs = 2_000
const postKillSettleMs = 500
const defaultMaxBufferBytes = 64 * 1024 * 1024

export interface ProcessResult {
  stdout: string
  stderr: string
  exitCode: number | undefined
  timedOut: boolean
  stoppedEarly: boolean
}

export interface ProcessOptions {
  cwd?: string | undefined
  env?: NodeJS.ProcessEnv | undefined
  timeoutMs: number
  maxBufferBytes?: number | undefined
  /** Return true once enough stdout has been collected to stop the process cleanly */
  shouldStop?: ((chunk: Buffer, stdoutBytes: number) => boolean) | undefined
}

function signalProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) {
    return
  }
  try {
    if (process.platform === 'win32') {
      process.kill(pid, signal)
    } else {
      process.kill(-pid, signal)
    }
  } catch {
    // Process or group already exited
  }
}

/**
 * Runs a command in its own process group on POSIX so timeouts and early stops kill descendants too, escalating to
 * SIGKILL after a short grace period and waiting for exit before returning
 */
export async function runProcess(command: string, args: string[], options: ProcessOptions): Promise<ProcessResult> {
  const maxBufferBytes = options.maxBufferBytes ?? defaultMaxBufferBytes

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.env === undefined ? {} : { env: options.env }),
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let timedOut = false
    let stoppedEarly = false
    let overflowed = false
    let terminating = false
    let finished = false
    let timeoutTimer: NodeJS.Timeout | undefined
    let graceTimer: NodeJS.Timeout | undefined
    let settleTimer: NodeJS.Timeout | undefined

    const clearTimers = (): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer)
      }
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer)
      }
      if (settleTimer !== undefined) {
        clearTimeout(settleTimer)
      }
    }

    const output = (): { stdout: string; stderr: string } => ({
      stdout: Buffer.concat(stdoutChunks).toString('utf8'),
      stderr: Buffer.concat(stderrChunks).toString('utf8'),
    })

    const finish = (outcome: () => void): void => {
      if (finished) {
        return
      }
      finished = true
      clearTimers()
      outcome()
    }

    const settle = (code: number | undefined): void => {
      finish(() => {
        const { stdout, stderr } = output()
        if (overflowed) {
          reject(Object.assign(new Error(`${command} output exceeded ${maxBufferBytes} bytes`), { stdout, stderr }))

          return
        }
        resolve({
          stdout,
          stderr,
          exitCode: code,
          timedOut,
          stoppedEarly,
        })
      })
    }

    const terminate = (): void => {
      if (terminating) {
        return
      }
      terminating = true
      signalProcessGroup(child.pid, 'SIGTERM')
      graceTimer = setTimeout(() => {
        signalProcessGroup(child.pid, 'SIGKILL')
        // A descendant that left the process group can hold inherited pipes open past SIGKILL and suppress `close`
        settleTimer = setTimeout(() => {
          child.stdout.destroy()
          child.stderr.destroy()
          child.unref()
          settle(child.exitCode ?? undefined)
        }, postKillSettleMs)
        settleTimer.unref()
      }, killGraceMs)
      graceTimer.unref()
    }

    timeoutTimer = setTimeout(() => {
      timedOut = true
      terminate()
    }, options.timeoutMs)
    timeoutTimer.unref()

    child.stdout.on('data', (chunk: Buffer) => {
      if (stoppedEarly || overflowed) {
        return
      }
      stdoutBytes += chunk.length
      if (options.shouldStop === undefined && stdoutBytes + stderrBytes > maxBufferBytes) {
        overflowed = true
        terminate()

        return
      }
      if (options.shouldStop?.(chunk, stdoutBytes) === true) {
        stoppedEarly = true
        terminate()

        return
      }
      stdoutChunks.push(chunk)
    })

    child.stderr.on('data', (chunk: Buffer) => {
      if (stoppedEarly || overflowed) {
        return
      }
      stderrBytes += chunk.length
      if (
        options.shouldStop === undefined ? stdoutBytes + stderrBytes > maxBufferBytes : stderrBytes > maxBufferBytes
      ) {
        overflowed = true
        terminate()

        return
      }
      stderrChunks.push(chunk)
    })

    child.on('error', error => {
      finish(() => {
        const { stdout, stderr } = output()
        reject(Object.assign(error, { stdout, stderr }))
      })
    })

    child.on('close', code => {
      settle(code ?? undefined)
    })
  })
}
