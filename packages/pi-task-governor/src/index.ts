import type { RuntimePresetState } from './config.js'
import type { Runtime } from './sessions/runtime.js'
import type { State } from './tasks/task.js'
import type {
  BeforeAgentStartEventResult,
  ExtensionAPI,
  ExtensionContext,
  ExtensionUIContext,
} from '@earendil-works/pi-coding-agent'
import { statSync } from 'node:fs'
import { dirname } from 'node:path'
import process from 'node:process'
import { mailEvent } from '@mzwing/pi-session-hub/api'
import {
  activePresetName,
  configPaths,
  describeError,
  extensionId,
  hasRoleOverrides,
  loadConfig,
  resolveEffectiveConfig,
} from './config.js'
import {
  activateCoordinatorTools,
  coordinate,
  preservePresetState,
  registerCoordinatorTools,
  renderBoard,
} from './roles/coordinator.js'
import { registerDeclareTools } from './roles/declare.js'
import { announceExit, registerExecutor } from './roles/executor.js'
import { handoffMessage, roleSection } from './roles/prompts.js'
import { registerReviewerTools } from './roles/reviewer.js'
import { registerWorkTools } from './roles/work.js'
import { childBinding } from './sessions/children.js'
import { governBash, governEdit, governWrite, registerGuard, writeShims } from './sessions/guard.js'
import { requireRole, resumesLease } from './sessions/runtime.js'
import { createScheduler, executorStatus, storeFlagName } from './tasks/scheduler.js'
import { findRepoRoot, readState, storeDirectory, storeExists, updateState } from './tasks/store.js'
import { claimedRoot, isOpen, waitsFor } from './tasks/task.js'
import { buildGovernorCompletions, governorSubcommands, handlePresetCommand, splitWords } from './ui/preset.js'
import { loadEnvironment } from './workspace/env.js'

const defaultUnlockMinutes = 30

function statusText(state: State): string {
  let active = 0
  let queued = 0
  let waiting = 0
  let asking = 0
  let stalled = 0
  let toSignOff = 0
  for (const task of Object.values(state.tasks)) {
    if (task.parentId !== undefined) {
      continue
    }
    if (task.state === 'declared') {
      if (waitsFor(state, task).length > 0) {
        waiting += 1
      } else {
        queued += 1
      }
      continue
    }
    if (task.state === 'approving' && task.approval === undefined) {
      toSignOff += 1
    }
    if (task.claim !== undefined && isOpen(task)) {
      switch (executorStatus(task.claim)) {
        case 'preparing':
        case 'running':
          active += 1
          break
        case 'asking':
          asking += 1
          break
        case 'stalled':
          stalled += 1
          break
        case 'handed-off':
        case 'stopped':
          break
      }
    }
  }
  const base = state.baseConfig ?? state.config
  const preset = activePresetName(base, state.presetState)
  const modified = hasRoleOverrides(state.presetState)
  const parts = [`governor ${active}/${state.config.maxExecutors}`]
  if (preset !== undefined && modified) {
    parts.push(`preset ${preset} (modified)`)
  } else if (preset !== undefined) {
    parts.push(`preset ${preset}`)
  } else if (modified) {
    parts.push('roles modified')
  }
  if (queued > 0) {
    parts.push(`${queued} queued`)
  }
  if (waiting > 0) {
    parts.push(`${waiting} waiting`)
  }
  if (asking > 0) {
    parts.push(`${asking} asking`)
  }
  if (stalled > 0) {
    parts.push(`${stalled} stalled`)
  }
  if (toSignOff > 0) {
    parts.push(`${toSignOff} to sign off`)
  }
  if (state.paused) {
    parts.push('paused')
  }

  return parts.join(' · ')
}

/**
 * Undefined outside a governed repository. An executor is started with the store's path and holds its role only if
 * the store names its pid; a coordinator resumed in an interactive session takes its lease back
 */
function resolveRuntime(ctx: ExtensionContext, storeFlag: string | undefined): Runtime | undefined {
  const sessionId = ctx.sessionManager.getSessionId()
  // Developers and reviewers run inside their executor's process, which started with the store flag too
  const child = childBinding(sessionId)
  if (child !== undefined) {
    const { store, role, environment } = child

    return { store, repoRoot: dirname(dirname(store)), sessionId, role, environment }
  }
  if (storeFlag !== undefined) {
    const root = updateState(storeFlag, state => claimedRoot(state, sessionId))
    const bound = root?.claim?.pid === process.pid

    return {
      store: storeFlag,
      repoRoot: dirname(dirname(storeFlag)),
      sessionId,
      role: bound ? 'executor' : undefined,
      environment: bound ? loadEnvironment(storeFlag, root.id).changes : {},
    }
  }
  const repoRoot = findRepoRoot(ctx.cwd)
  if (repoRoot === undefined || !storeExists(storeDirectory(repoRoot))) {
    return undefined
  }
  const store = storeDirectory(repoRoot)
  let trustIssues: string[] = []
  const coordinates =
    ctx.hasUI &&
    resumesLease(readState(store), sessionId) &&
    updateState(store, state => {
      if (!resumesLease(state, sessionId)) {
        return false
      }
      state.lease = { sessionId, pid: process.pid }
      if (!ctx.isProjectTrusted()) {
        // Reconcile persisted project settings once trust is revoked so queued tasks cannot run untrusted setup
        const { config: baseConfig, issues } = loadConfig(repoRoot, false)
        const presetState = preservePresetState(baseConfig, state.presetState)
        state.baseConfig = baseConfig
        if (presetState === undefined) {
          delete state.presetState
        } else {
          state.presetState = presetState
        }
        state.config = resolveEffectiveConfig(baseConfig, presetState)
        if (issues.length > 0) {
          state.paused = true
          trustIssues = issues
        }
      }

      return true
    })
  if (trustIssues.length > 0) {
    ctx.ui.notify(
      `Project is untrusted and global config has issues; paused scheduling:\n${trustIssues.join('\n')}`,
      'warning',
    )
  }

  return { store, repoRoot, sessionId, role: coordinates ? 'coordinator' : undefined, environment: {} }
}

function fileVersion(path: string): string {
  const info = statSync(path, { throwIfNoEntry: false })

  return info === undefined ? 'missing' : `${info.mtimeMs}:${info.size}`
}

export default function taskGovernor(pi: ExtensionAPI): void {
  let runtime: Runtime | undefined
  let ui: ExtensionUIContext | undefined
  let pendingPresetState: RuntimePresetState | undefined
  let cachedPresetNames: string[] | undefined
  let ungovernedCache:
    | { cwd: string; repoRoot: string; projectTrusted: boolean; signature: string; names: string[] }
    | undefined
  let sessionContext: Pick<ExtensionContext, 'cwd' | 'isProjectTrusted'> | undefined

  function refreshStatus(): void {
    ui?.setStatus(extensionId, runtime?.role === 'coordinator' ? statusText(readState(runtime.store)) : undefined)
  }

  function getPresetNames(): string[] {
    try {
      if (runtime !== undefined) {
        if (cachedPresetNames === undefined) {
          const state = readState(runtime.store)
          cachedPresetNames = Object.keys((state.baseConfig ?? state.config).presets)
        }

        return cachedPresetNames
      }
      if (sessionContext === undefined) {
        return []
      }
      const cwd = sessionContext.cwd
      const projectTrusted = sessionContext.isProjectTrusted()
      const repoRoot = ungovernedCache?.cwd === cwd ? ungovernedCache.repoRoot : findRepoRoot(cwd)
      if (repoRoot === undefined) {
        return []
      }
      const paths = configPaths(repoRoot)
      const signature = `${fileVersion(paths.global)}|${projectTrusted ? fileVersion(paths.project) : 'untrusted'}`
      if (
        ungovernedCache?.cwd === cwd &&
        ungovernedCache.repoRoot === repoRoot &&
        ungovernedCache.projectTrusted === projectTrusted &&
        ungovernedCache.signature === signature
      ) {
        return ungovernedCache.names
      }
      const loaded = loadConfig(repoRoot, projectTrusted)
      const names = loaded.issues.length > 0 ? [] : Object.keys(loaded.config.presets)
      ungovernedCache = { cwd, repoRoot, projectTrusted, signature, names }

      return names
    } catch {
      return []
    }
  }

  const scheduler = createScheduler(
    {
      runtime: () => runtime,
      changed: refreshStatus,
    },
    (message, wake) =>
      pi.sendMessage(
        { customType: 'pi-task-governor:event', content: message, display: true },
        wake ? { triggerTurn: true, deliverAs: 'followUp' } : { triggerTurn: false },
      ),
  )
  const host = {
    runtime: () => runtime,
    changed: () => {
      refreshStatus()
      scheduler.tick()
    },
  }
  const presetController = {
    runtime: () => runtime,
    pending: () => pendingPresetState,
    setPending: (next: RuntimePresetState | undefined) => {
      pendingPresetState = next
    },
    changed: () => {
      cachedPresetNames = undefined
      host.changed()
    },
  }

  function govern(ctx: ExtensionContext, governed: Runtime): void {
    runtime = governed
    cachedPresetNames = undefined
    writeShims(governed.store)
    governBash(pi, ctx, host.runtime)
    governEdit(pi, ctx, host.runtime)
    governWrite(pi, ctx, host.runtime)
  }

  pi.registerFlag(storeFlagName, { description: 'Store of the task an executor session works on', type: 'string' })

  pi.on('session_start', (_event, ctx) => {
    ui = ctx.hasUI ? ctx.ui : undefined
    sessionContext = ctx
    const flag = pi.getFlag(storeFlagName)
    const resolved = resolveRuntime(ctx, typeof flag === 'string' ? flag : undefined)
    if (resolved === undefined) {
      return
    }
    govern(ctx, resolved)
    if (resolved.role === 'coordinator') {
      activateCoordinatorTools(pi)
      host.changed()
    }
    if (typeof flag === 'string' && resolved.role === undefined) {
      // Started with a store it holds no task in, such as by hand with an executor's session id: run nothing
      pi.on('input', () => ({ action: 'handled' }))
    }
  })

  pi.on('before_agent_start', (event): BeforeAgentStartEventResult | undefined => {
    if (runtime?.role === undefined) {
      return undefined
    }
    const options = event.systemPromptOptions
    const section = roleSection(runtime.role, readState(runtime.store).config)
    // Pi renders a prompt another extension forced, such as pi-magic-context's, as is and drops every section
    if (options.forceSystemPrompt !== undefined) {
      return { systemPrompt: `${event.systemPrompt}\n\n<governor_role>\n${section}\n</governor_role>` }
    }
    options.sections = { ...options.sections, governor_role: section }

    return undefined
  })

  // pi-permission-system forwards an executor process's asks to the session this names, which a handoff replaces
  pi.on('turn_start', () => {
    if (runtime?.role === undefined || runtime.role === 'coordinator') {
      return
    }
    const { lease } = readState(runtime.store)
    if (lease !== undefined) {
      process.env['PI_SUBAGENT_PARENT_SESSION'] = lease.sessionId
    }
  })

  // Counted in turns, since a context manager such as pi-magic-context may keep Pi from ever compacting
  let turns = 0
  let reminded = false
  pi.on('turn_end', () => {
    turns += 1
    if (
      runtime?.role === 'coordinator' &&
      !reminded &&
      turns >= readState(runtime.store).config.roles.coordinator.maxTurns
    ) {
      reminded = true
      ui?.notify(
        `This coordinator session has run ${turns} turns; /governor handoff continues in a fresh one seeded from the task board.`,
        'warning',
      )
    }
  })

  pi.events.on(mailEvent, () => scheduler.tick())

  pi.on('session_shutdown', async () => {
    if (runtime?.role === 'executor') {
      await announceExit(runtime)
    }
    runtime = undefined
    pendingPresetState = undefined
    cachedPresetNames = undefined
    ungovernedCache = undefined
    sessionContext = undefined
    refreshStatus()
    ui = undefined
  })

  registerGuard(pi, host.runtime)
  registerCoordinatorTools(pi, host)
  registerDeclareTools(pi, host)
  registerExecutor(pi, host)
  registerWorkTools(pi, host)
  registerReviewerTools(pi, host)

  pi.registerCommand('governor', {
    description: `Show the task tree, or ${governorSubcommands.join(' | ')}`,
    getArgumentCompletions: prefix => buildGovernorCompletions(prefix, getPresetNames),
    handler: async (args, ctx) => {
      // Headless runs such as `pi -p "/…"` have `hasUI === false`; interactive UI sessions in TUI or RPC may govern
      if (!ctx.hasUI) {
        return
      }
      const tokens = splitWords(args)
      const subcommand = tokens[0] ?? ''
      const restStart = subcommand === '' ? args.length : args.indexOf(subcommand) + subcommand.length
      const rest = args.slice(restStart).trimStart()
      const argument = tokens[1]
      try {
        switch (subcommand) {
          case '':
            ctx.ui.notify(
              runtime === undefined
                ? 'This repository is not governed; run /governor coordinate in its main workspace.'
                : renderBoard(readState(runtime.store)),
              'info',
            )
            break
          case 'coordinate': {
            if (tokens.length > 2) {
              throw new Error('Usage: /governor coordinate [preset]')
            }
            const result = coordinate(pi, ctx, {
              ...(argument === undefined ? {} : { preset: argument }),
              ...(argument === undefined && pendingPresetState !== undefined ? { pending: pendingPresetState } : {}),
            })
            govern(ctx, result.runtime)
            pendingPresetState = undefined
            const suffix =
              result.presetName !== undefined
                ? ` (preset: ${result.presetName}${result.modified ? ', modified' : ''})`
                : result.modified
                  ? ' (roles modified)'
                  : ''
            ctx.ui.notify(`This session now coordinates the repository${suffix}.`, 'info')
            break
          }
          case 'preset':
            await handlePresetCommand(rest, ctx, presetController)
            return
          case 'pause':
          case 'resume': {
            const { store } = requireRole(runtime, 'coordinator')
            updateState(store, state => {
              state.paused = subcommand === 'pause'
            })
            ctx.ui.notify(
              subcommand === 'pause' ? 'Paused launching executors.' : 'Resumed launching executors.',
              'info',
            )
            break
          }
          case 'unlock': {
            if (runtime === undefined) {
              throw new Error('This repository is not governed.')
            }
            if (runtime.role === 'coordinator') {
              throw new Error('The coordinator runs git, jj and pi unblocked.')
            }
            const { store, sessionId } = runtime
            const minutes = argument === undefined ? defaultUnlockMinutes : Number(argument)
            if (!Number.isFinite(minutes) || minutes < 0) {
              throw new Error('Usage: /governor unlock [minutes], where 0 locks again.')
            }
            updateState(store, state => {
              state.unlocks[sessionId] = Date.now() + minutes * 60_000
            })
            ctx.ui.notify(
              minutes === 0
                ? 'git and jj are blocked again in this session.'
                : `git and jj are unlocked in this session for ${minutes} minutes.`,
              'warning',
            )
            break
          }
          case 'handoff': {
            const { store } = requireRole(runtime, 'coordinator')
            const board = renderBoard(
              updateState(store, state => {
                state.lease!.handoff = true

                return state
              }),
            )
            const previous = ctx.sessionManager.getSessionId()
            await ctx.newSession({
              withSession: async next =>
                next.sendMessage(
                  { customType: 'pi-task-governor:handoff', content: handoffMessage(board, previous), display: true },
                  { triggerTurn: false },
                ),
            })

            return
          }
          default:
            ctx.ui.notify(`Usage: /governor [${governorSubcommands.join(' | ')}]`, 'warning')
        }
      } catch (error) {
        ctx.ui.notify(describeError(error), 'error')
      }
      host.changed()
    },
  })
}
