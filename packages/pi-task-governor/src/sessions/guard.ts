import type { State } from '../tasks/task.js'
import type { Runtime } from './runtime.js'
import type { ExtensionAPI, ExtensionContext, ToolCallEventResult } from '@earendil-works/pi-coding-agent'
import { chmodSync, constants, lstatSync, mkdirSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs'
import { access, readFile, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createWriteToolDefinition,
  getAgentDir,
  isToolCallEventType,
  SettingsManager,
} from '@earendil-works/pi-coding-agent'
import { readState } from '../tasks/store.js'
import { isOpen } from '../tasks/task.js'
import { applyChanges } from '../workspace/env.js'
import { childBinding } from './children.js'

// The shims catch every invocation through PATH, including from scripts, xargs and `sh -c`
const shimmedCommands = ['git', 'jj', 'pi']
const blockedCommandMessage =
  'git, jj and pi are blocked in this governed session: version control goes through the task tools, and only a human can lift this with /governor unlock.'

export function shimDirectory(store: string): string {
  return join(store, 'bin')
}

export function writeShims(store: string): void {
  const directory = shimDirectory(store)
  mkdirSync(directory, { recursive: true })
  for (const command of shimmedCommands) {
    const path = join(directory, command)
    writeFileSync(path, `#!/bin/sh\necho "${command}: ${blockedCommandMessage}" >&2\nexit 126\n`)
    chmodSync(path, 0o755)
  }
}

// The coordinator is the user's own session in the main workspace, so git, jj and pi stay open to it
function isLocked(runtime: Runtime): boolean {
  return runtime.role !== 'coordinator' && (readState(runtime.store).unlocks[runtime.sessionId] ?? 0) <= Date.now()
}

function resolveToolPath(path: string, cwd: string): string | undefined {
  // Pi 1.11+ file tools keep a leading `@` and decode only lowercase `file://` URLs
  const expanded = path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path
  if (expanded.startsWith('file://')) {
    try {
      return resolve(cwd, fileURLToPath(expanded))
    } catch {
      return undefined
    }
  }

  return resolve(cwd, expanded)
}

const maxSymlinkExpansions = 40

// Walks components left-to-right so `..` after a symlink pops the symlink's physical parent, matching POSIX traversal
function canonicalPath(target: string): string | undefined {
  try {
    return realpathSync.native(target)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return undefined
    }
  }
  const root = parse(target).root
  let resolved = root
  const remaining = target.slice(root.length).split(sep).filter(Boolean)
  let expansions = 0
  while (remaining.length > 0) {
    const segment = remaining.shift()!
    if (segment === '.') {
      continue
    }
    if (segment === '..') {
      resolved = dirname(resolved)
      continue
    }
    const candidate = join(resolved, segment)
    let stat: ReturnType<typeof lstatSync> | undefined
    try {
      stat = lstatSync(candidate, { throwIfNoEntry: false })
      if (stat?.isSymbolicLink() === true) {
        expansions += 1
        if (expansions > maxSymlinkExpansions) {
          return undefined
        }
        const linkTarget = readlinkSync(candidate)
        if (isAbsolute(linkTarget)) {
          resolved = parse(linkTarget).root
          remaining.unshift(...linkTarget.slice(resolved.length).split(sep).filter(Boolean))
        } else {
          remaining.unshift(...linkTarget.split(sep).filter(Boolean))
        }
        continue
      }
    } catch {
      return undefined
    }
    resolved = candidate
  }

  return resolved
}

function hasVcsSegment(path: string): boolean {
  return path.split(sep).some(segment => {
    const lower = segment.toLowerCase()

    return lower === '.jj' || lower === '.git'
  })
}

function isInside(path: string, directory: string): boolean {
  const offset = relative(directory, path)

  return offset === '' || (offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset))
}

/** Why a write to `path` is refused, or undefined when it may go ahead */
export function writeRefusal(
  state: State,
  runtime: Runtime,
  path: string,
  ownWorkspace: string | undefined,
): string | undefined {
  if (hasVcsSegment(path)) {
    return 'Version-control metadata is off limits; the controller commits for you.'
  }
  const resolved = canonicalPath(path)
  if (resolved === undefined) {
    return 'Could not resolve the target path safely; refusing write.'
  }
  if (hasVcsSegment(resolved)) {
    return 'Version-control metadata is off limits; the controller commits for you.'
  }
  if (runtime.role === 'developer') {
    const allowedWorkspace = ownWorkspace === undefined ? undefined : canonicalPath(ownWorkspace)
    const allowedTemp = canonicalPath(tmpdir())

    return (allowedWorkspace !== undefined && isInside(resolved, allowedWorkspace)) ||
      (allowedTemp !== undefined && isInside(resolved, allowedTemp))
      ? undefined
      : `A developer writes only inside its task workspace (${ownWorkspace}) or the temporary directory.`
  }
  for (const task of Object.values(state.tasks)) {
    if (!isOpen(task) || task.claim === undefined) {
      continue
    }
    const workspacePath = canonicalPath(task.claim.workspace.path) ?? task.claim.workspace.path
    if (isInside(resolved, workspacePath)) {
      return 'Task workspaces belong to their executors; declare a task to change code there.'
    }
  }

  return undefined
}

/**
 * Replaces `bash` in a governed session with one whose commands run inside the task's environment, with the git, jj and
 * pi shims first on PATH while the session is locked. The hook rewrites only the spawned process, never the command
 * text that pi-permission-system matches its rules against
 */
export function governBash(pi: ExtensionAPI, ctx: ExtensionContext, currentRuntime: () => Runtime | undefined): void {
  const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() })
  const shellPath = settings.getShellPath()
  const commandPrefix = settings.getShellCommandPrefix()
  pi.registerTool(
    createBashToolDefinition(ctx.cwd, {
      ...(shellPath === undefined ? {} : { shellPath }),
      ...(commandPrefix === undefined ? {} : { commandPrefix }),
      spawnHook: spawned => {
        const runtime = currentRuntime()
        if (runtime === undefined) {
          return spawned
        }
        const env = applyChanges(spawned.env, runtime.environment)
        if (isLocked(runtime)) {
          env['PATH'] = `${shimDirectory(runtime.store)}:${env['PATH'] ?? ''}`
        }

        return { ...spawned, env }
      },
    }),
  )
}

function assertWritable(currentRuntime: () => Runtime | undefined, path: string): void {
  const runtime = currentRuntime()
  if (runtime === undefined) {
    return
  }
  const refusal = writeRefusal(readState(runtime.store), runtime, path, childBinding(runtime.sessionId)?.workspace.path)
  if (refusal !== undefined) {
    throw new Error(refusal)
  }
}

/**
 * Replaces `edit` in a governed session so Pi's Unicode/apostrophe fallback candidates are checked on the exact path
 * about to be written, not only on the input spelling
 */
export function governEdit(pi: ExtensionAPI, ctx: ExtensionContext, currentRuntime: () => Runtime | undefined): void {
  pi.registerTool(
    createEditToolDefinition(ctx.cwd, {
      operations: {
        readFile: async path => readFile(path),
        access: async path => access(path, constants.R_OK | constants.W_OK),
        writeFile: async (path, content) => {
          assertWritable(currentRuntime, path)
          await writeFile(path, content, 'utf-8')
        },
      },
    }),
  )
}

/**
 * Replaces `write` in a governed session so directory creation and file writes check the exact resolved destination
 * immediately before mutating the filesystem
 */
export function governWrite(pi: ExtensionAPI, ctx: ExtensionContext, currentRuntime: () => Runtime | undefined): void {
  pi.registerTool(
    createWriteToolDefinition(ctx.cwd, {
      operations: {
        mkdir: async dir => {
          assertWritable(currentRuntime, dir)
          mkdirSync(dir, { recursive: true })
        },
        writeFile: async (path, content) => {
          assertWritable(currentRuntime, path)
          await writeFile(path, content, 'utf-8')
        },
      },
    }),
  )
}

export function registerGuard(pi: ExtensionAPI, currentRuntime: () => Runtime | undefined): void {
  pi.on('tool_call', (event, ctx): ToolCallEventResult | undefined => {
    const runtime = currentRuntime()
    if (runtime === undefined || !(isToolCallEventType('edit', event) || isToolCallEventType('write', event))) {
      return undefined
    }
    const target = resolveToolPath(event.input.path, ctx.cwd)
    if (target === undefined) {
      return { block: true, reason: 'Could not resolve the target path safely; refusing write.' }
    }
    const refusal = writeRefusal(
      readState(runtime.store),
      runtime,
      target,
      childBinding(runtime.sessionId)?.workspace.path,
    )

    return refusal === undefined ? undefined : { block: true, reason: refusal }
  })
}
