import type { GovernorConfig, RuntimePresetState } from '../config.js'
import type { State } from './task.js'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { isAlive } from '@mzwing/pi-session-hub/api'
import { emptyState } from './task.js'

// A holder keeps the lock for one synchronous read-modify-write, so an older lock was left by a crash
const lockStaleMs = 10_000
const lockRetryMs = 20
const sleepCell = new Int32Array(new SharedArrayBuffer(4))

interface LockOwner {
  pid: number
  at: number
  token?: string | undefined
}

/** The main workspace holds the repo in `.jj/repo`; other workspaces only have a file there pointing at it */
export function findRepoRoot(cwd: string): string | undefined {
  for (let directory = cwd; ; directory = dirname(directory)) {
    if (statSync(join(directory, '.jj', 'repo'), { throwIfNoEntry: false })?.isDirectory() === true) {
      return directory
    }
    if (dirname(directory) === directory) {
      return undefined
    }
  }
}

export function storeDirectory(repoRoot: string): string {
  return join(repoRoot, '.jj', 'pi-task-governor')
}

function statePath(store: string): string {
  return join(store, 'state.json')
}

export function storeExists(store: string): boolean {
  return existsSync(statePath(store))
}

function writeJsonAtomic(path: string, value: unknown): void {
  const temporary = `${path}.${randomUUID()}.tmp`
  writeFileSync(temporary, JSON.stringify(value))
  renameSync(temporary, path)
}

export function readState(store: string): State {
  return JSON.parse(readFileSync(statePath(store), 'utf8')) as State
}

/** `undefined` once the lock is released; the owner file is in place before the lock appears */
function readOwner(lock: string): LockOwner | undefined {
  try {
    return JSON.parse(readFileSync(join(lock, 'owner'), 'utf8')) as LockOwner
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined
    }
    throw error
  }
}

function sleepSync(milliseconds: number): void {
  Atomics.wait(sleepCell, 0, 0, milliseconds)
}

// Serializes stale-lock removal so two contenders cannot delete a fresh lock acquired between check and unlink
function tryRemoveStaleLock(store: string, lock: string, stale: LockOwner): void {
  const reclaim = join(store, 'lock.reclaim')
  try {
    mkdirSync(reclaim)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      const age = Date.now() - (statSync(reclaim, { throwIfNoEntry: false })?.mtimeMs ?? Date.now())
      if (age > lockStaleMs) {
        rmSync(reclaim, { recursive: true, force: true })
      } else {
        sleepSync(lockRetryMs)
      }

      return
    }
    throw error
  }
  try {
    const current = readOwner(lock)
    if (
      current !== undefined &&
      current.pid === stale.pid &&
      current.at === stale.at &&
      current.token === stale.token
    ) {
      rmSync(lock, { recursive: true, force: true })
    }
  } finally {
    rmSync(reclaim, { recursive: true, force: true })
  }
}

/** A directory renamed into place carries its owner atomically, which a bare mkdir followed by a write would not */
function acquireLock(store: string): { lock: string; token: string } {
  const lock = join(store, 'lock')
  for (;;) {
    const token = randomUUID()
    const candidate = `${lock}.${token}`
    mkdirSync(candidate)
    writeFileSync(
      join(candidate, 'owner'),
      JSON.stringify({ pid: process.pid, at: Date.now(), token } satisfies LockOwner),
    )
    try {
      renameSync(candidate, lock)

      return { lock, token }
    } catch {
      rmSync(candidate, { recursive: true, force: true })
    }
    const owner = readOwner(lock)
    if (owner === undefined) {
      continue
    }
    if (!isAlive(owner.pid) || Date.now() - owner.at > lockStaleMs) {
      tryRemoveStaleLock(store, lock, owner)
    } else {
      sleepSync(lockRetryMs)
    }
  }
}

function withLock<T>(store: string, action: (token: string) => T): T {
  const { lock, token } = acquireLock(store)
  try {
    return action(token)
  } finally {
    if (readOwner(lock)?.token === token) {
      rmSync(lock, { recursive: true, force: true })
    }
  }
}

/** Runs `change` on the current state under the cross-process lock and saves the result; a throw saves nothing */
export function updateState<T>(store: string, change: (state: State) => T): T {
  return withLock(store, token => {
    const state = readState(store)
    const result = change(state)
    if (readOwner(join(store, 'lock'))?.token !== token) {
      throw new Error('Lost store lock before saving state.')
    }
    writeJsonAtomic(statePath(store), state)

    return result
  })
}

export function initStore(
  store: string,
  config: GovernorConfig,
  baseConfig?: GovernorConfig,
  presetState?: RuntimePresetState,
): void {
  mkdirSync(store, { recursive: true })
  withLock(store, () => {
    if (!storeExists(store)) {
      writeJsonAtomic(statePath(store), emptyState(config, baseConfig, presetState))
    }
  })
}
