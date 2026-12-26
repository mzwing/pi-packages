import type { Dirent } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { getAgentDir } from '@earendil-works/pi-coding-agent'

const extensionId = 'pi-session-hub'
const reservedWindowsNames = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
])

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

function isAsciiAlnum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

/** Matches Pi's session id grammar and also blocks Windows reserved device names */
export function assertValidSessionId(id: string): string {
  if (id.length === 0 || !isAsciiAlnum(id.charCodeAt(0)) || !isAsciiAlnum(id.charCodeAt(id.length - 1))) {
    throw new Error(`Invalid session id ${JSON.stringify(id)}.`)
  }
  for (let index = 1; index < id.length - 1; index++) {
    const code = id.charCodeAt(index)
    if (!isAsciiAlnum(code) && code !== 45 && code !== 46 && code !== 95) {
      throw new Error(`Invalid session id ${JSON.stringify(id)}.`)
    }
  }
  const dot = id.indexOf('.')
  const stem = (dot === -1 ? id : id.slice(0, dot)).toLowerCase()
  if (reservedWindowsNames.has(stem)) {
    throw new Error(`Invalid session id ${JSON.stringify(id)}.`)
  }

  return id
}

export function hubPath(...segments: string[]): string {
  return join(getAgentDir(), extensionId, ...segments)
}

/** The rename is atomic, so a reader never sees half a file */
export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
  renameSync(temporary, path)
}

/** `undefined` when the file is gone: its writer may remove it between a listing and the read */
export function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch (error) {
    if (isMissing(error)) {
      return undefined
    }
    throw error
  }
}

export function listEntries(directory: string): Dirent[] {
  try {
    return readdirSync(directory, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) {
      return []
    }
    throw error
  }
}

export function listNames(directory: string): string[] {
  try {
    return readdirSync(directory)
  } catch (error) {
    if (isMissing(error)) {
      return []
    }
    throw error
  }
}

export function listJsonFiles(directory: string): string[] {
  const files: string[] = []
  for (const name of listNames(directory)) {
    if (name.endsWith('.json')) {
      files.push(name)
    }
  }

  return files.sort()
}
