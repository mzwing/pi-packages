import type { ChildBinding } from '../../src/sessions/children.js'
import type { Runtime } from '../../src/sessions/runtime.js'
import type { ExtensionAPI, ToolCallEventResult, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { defaultConfig } from '../../src/config.js'
import {
  governBash,
  governEdit,
  governWrite,
  registerGuard,
  shimDirectory,
  writeRefusal,
  writeShims,
} from '../../src/sessions/guard.js'
import { initStore, readState, storeDirectory, updateState } from '../../src/tasks/store.js'
import { claimRoot, declareRoot } from '../../src/tasks/task.js'
import { parserSpec, useWorkspace } from '../helpers.js'

describe('guard', () => {
  const workspace = useWorkspace()

  function governedStore(taskPath = '/ws/T1'): string {
    const store = storeDirectory(workspace.repo)
    initStore(store, defaultConfig)
    updateState(store, state => {
      declareRoot(state, parserSpec, 'main', [], 'boss', 1)
      claimRoot(
        state,
        'T1',
        { sessionId: 'executor', pid: 1, workspace: { name: 'task-T1', path: taskPath }, sessions: 0 },
        2,
      )
    })
    writeShims(store)

    return store
  }

  function runtime(store: string, role: Runtime['role']): Runtime {
    return { store, repoRoot: workspace.repo, sessionId: 'me', role, environment: {} }
  }

  async function runBash(current: Runtime, command: string): Promise<string> {
    let bash: ToolDefinition | undefined
    const pi = { registerTool: (tool: ToolDefinition) => (bash = tool) }
    const context = {
      cwd: workspace.repo,
      isProjectTrusted: () => false,
      sessionManager: { getSessionId: () => 'me', getSessionFile: () => undefined },
      model: undefined,
    }
    governBash(pi as unknown as ExtensionAPI, context as never, () => current)
    const result = await bash!.execute('call', { command }, undefined, undefined, context as never)

    return (result.content[0] as { text: string }).text
  }

  it('answers git, jj and pi from the shims, however they are reached through PATH', () => {
    const store = governedStore()
    const env = { ...process.env, PATH: `${shimDirectory(store)}:${process.env['PATH']}` }

    for (const command of ['git status', 'jj log', 'sh -c "pi -p hi"', 'echo x | xargs git add']) {
      const result = spawnSync('sh', ['-c', command], { env, encoding: 'utf8' })
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain('blocked in this governed session')
    }
  })

  it('keeps writes out of task workspaces and version-control metadata, including through symlinks', () => {
    const taskPath = join(workspace.root, 'task')
    mkdirSync(join(taskPath, '.jj'), { recursive: true })
    symlinkSync(join(taskPath, '.jj'), join(taskPath, 'vcs-link'))
    symlinkSync(join(taskPath, '.jj', 'new-file'), join(taskPath, 'dangling-vcs'))
    symlinkSync('/project/outside.txt', join(taskPath, 'escape-file'))
    symlinkSync('/usr', join(taskPath, 'escape-dir'))
    symlinkSync('/usr/share', join(taskPath, 'usr-link'))
    symlinkSync('usr-link/../nonexistent', join(taskPath, 'rel-escape'))
    symlinkSync(join(taskPath, 'loop'), join(taskPath, 'loop'))
    const state = readState(governedStore(taskPath))
    const coordinator = runtime('', 'coordinator')
    const developer = runtime('', 'developer')

    expect(writeRefusal(state, coordinator, join(taskPath, 'src', 'a.ts'), undefined)).toContain(
      'belong to their executors',
    )
    expect(writeRefusal(state, coordinator, join(taskPath, '..settings'), undefined)).toContain(
      'belong to their executors',
    )
    expect(writeRefusal(state, coordinator, '/project/src/a.ts', undefined)).toBeUndefined()
    expect(writeRefusal(state, coordinator, '/project/.jj/repo/store', undefined)).toContain('metadata')
    expect(writeRefusal(state, coordinator, '/project/.JJ/repo/store', undefined)).toContain('metadata')
    expect(writeRefusal(state, developer, join(taskPath, 'src', 'a.ts'), taskPath)).toBeUndefined()
    expect(writeRefusal(state, developer, join(tmpdir(), 'scratch.txt'), taskPath)).toBeUndefined()
    expect(writeRefusal(state, developer, '/project/src/a.ts', taskPath)).toContain('only inside its task workspace')
    expect(writeRefusal(state, developer, join(taskPath, '.git', 'config'), taskPath)).toContain('metadata')
    expect(writeRefusal(state, developer, join(taskPath, 'vcs-link', 'config'), taskPath)).toContain('metadata')
    expect(writeRefusal(state, developer, join(taskPath, 'dangling-vcs'), taskPath)).toContain('metadata')
    expect(writeRefusal(state, developer, join(taskPath, 'escape-file'), taskPath)).toContain(
      'only inside its task workspace',
    )
    expect(writeRefusal(state, developer, join(taskPath, 'escape-dir', 'outside.txt'), taskPath)).toContain(
      'only inside its task workspace',
    )
    expect(writeRefusal(state, developer, join(taskPath, 'rel-escape'), taskPath)).toContain(
      'only inside its task workspace',
    )
    expect(writeRefusal(state, developer, join(taskPath, 'loop'), taskPath)).toContain('refusing write')
  })

  it('preserves a leading @ when checking tool_call paths', () => {
    const taskPath = join(workspace.root, 'task')
    mkdirSync(join(taskPath, '.jj'), { recursive: true })
    symlinkSync(join(taskPath, '.jj'), join(taskPath, '@types'))
    const store = governedStore(taskPath)
    let toolCall: ((event: unknown, ctx: unknown) => ToolCallEventResult | undefined) | undefined
    const pi = { on: (_name: string, handler: typeof toolCall) => (toolCall = handler) }
    const binding: ChildBinding = {
      role: 'developer',
      store,
      taskId: 'T1',
      workspace: { name: 'task-T1', path: taskPath },
      environment: {},
      commit: 'c0',
      checks: {},
    }
    const global = globalThis as Record<symbol, Map<string, ChildBinding> | undefined>
    const key = Symbol.for('pi-task-governor:children')
    global[key] ??= new Map()
    global[key].set('dev-1', binding)
    try {
      registerGuard(pi as unknown as ExtensionAPI, () => ({ ...runtime(store, 'developer'), sessionId: 'dev-1' }))

      const blocked = toolCall!({ toolName: 'write', input: { path: '@types/a.d.ts' } }, { cwd: taskPath })
      expect(blocked?.block).toBe(true)
      expect(blocked?.reason).toContain('metadata')
      unlinkSync(join(taskPath, '@types'))
      mkdirSync(join(taskPath, '@types'))
      symlinkSync(join(taskPath, '.jj'), join(taskPath, 'types'))
      expect(toolCall!({ toolName: 'write', input: { path: '@types/a.d.ts' } }, { cwd: taskPath })).toBeUndefined()
      expect(
        toolCall!(
          { toolName: 'write', input: { path: `${pathToFileURL(join(taskPath, '.jj', 'x')).href}` } },
          { cwd: taskPath },
        ),
      )?.toMatchObject({ block: true })
      expect(
        toolCall!({ toolName: 'write', input: { path: `file://${join(taskPath, '%2ejj', 'x')}` } }, { cwd: taskPath }),
      )?.toMatchObject({ block: true })
      expect(toolCall!({ toolName: 'write', input: { path: 'file://%ZZ' } }, { cwd: taskPath }))?.toMatchObject({
        block: true,
      })
      // Mixed-case FILE:// is treated as a literal relative path by Pi 1.12, not a file URL
      expect(
        toolCall!(
          { toolName: 'write', input: { path: `FILE://${join(taskPath, 'src', 'a.ts')}#../../.jj/x` } },
          { cwd: taskPath },
        ),
      )?.toMatchObject({ block: true })
      expect(
        toolCall!({ toolName: 'write', input: { path: `FILE://${workspace.root}/outside.txt` } }, { cwd: taskPath }),
      ).toBeUndefined()
    } finally {
      global[key].delete('dev-1')
    }
  })

  it('refuses governed writes targeting outside the workspace or VCS metadata through symlinks', async () => {
    const taskPath = join(workspace.root, 'task')
    mkdirSync(join(taskPath, '.jj'), { recursive: true })
    symlinkSync('/project/outside-dir', join(taskPath, 'escape-dir'))
    symlinkSync(join(taskPath, '.jj'), join(taskPath, 'vcs-link'))
    const store = governedStore(taskPath)
    let write: ToolDefinition | undefined
    const pi = { registerTool: (tool: ToolDefinition) => (write = tool) }
    const context = {
      cwd: taskPath,
      isProjectTrusted: () => false,
      sessionManager: { getSessionId: () => 'dev-1', getSessionFile: () => undefined },
      model: undefined,
    }
    const binding: ChildBinding = {
      role: 'developer',
      store,
      taskId: 'T1',
      workspace: { name: 'task-T1', path: taskPath },
      environment: {},
      commit: 'c0',
      checks: {},
    }
    const global = globalThis as Record<symbol, Map<string, ChildBinding> | undefined>
    const key = Symbol.for('pi-task-governor:children')
    global[key] ??= new Map()
    global[key].set('dev-1', binding)
    try {
      governWrite(pi as unknown as ExtensionAPI, context as never, () => ({
        ...runtime(store, 'developer'),
        sessionId: 'dev-1',
      }))
      await expect(
        write!.execute(
          'call',
          { path: 'escape-dir/new/file.txt', content: 'nope' },
          undefined,
          undefined,
          context as never,
        ),
      ).rejects.toThrow('only inside its task workspace')
      await expect(
        write!.execute(
          'call',
          { path: 'vcs-link/new-sub/file.txt', content: 'nope' },
          undefined,
          undefined,
          context as never,
        ),
      ).rejects.toThrow('metadata')
      expect(existsSync(join(taskPath, '.jj', 'new-sub'))).toBe(false)
      await write!.execute('call', { path: 'src/ok.txt', content: 'ok' }, undefined, undefined, context as never)
      expect(readFileSync(join(taskPath, 'src', 'ok.txt'), 'utf8')).toBe('ok')
    } finally {
      global[key].delete('dev-1')
    }
  })

  it('refuses edits that fall back to a Unicode-variant symlink targeting VCS metadata', async () => {
    const taskPath = join(workspace.root, 'task')
    const vcsTarget = join(taskPath, '.jj', 'target.txt')
    mkdirSync(join(taskPath, '.jj'), { recursive: true })
    writeFileSync(vcsTarget, 'original\n')
    symlinkSync(vcsTarget, join(taskPath, 'it\u2019s.txt'))
    const store = governedStore(taskPath)
    let edit: ToolDefinition | undefined
    const pi = { registerTool: (tool: ToolDefinition) => (edit = tool) }
    const context = {
      cwd: taskPath,
      isProjectTrusted: () => false,
      sessionManager: { getSessionId: () => 'dev-1', getSessionFile: () => undefined },
      model: undefined,
    }
    const binding: ChildBinding = {
      role: 'developer',
      store,
      taskId: 'T1',
      workspace: { name: 'task-T1', path: taskPath },
      environment: {},
      commit: 'c0',
      checks: {},
    }
    const global = globalThis as Record<symbol, Map<string, ChildBinding> | undefined>
    const key = Symbol.for('pi-task-governor:children')
    global[key] ??= new Map()
    global[key].set('dev-1', binding)
    try {
      governEdit(pi as unknown as ExtensionAPI, context as never, () => ({
        ...runtime(store, 'developer'),
        sessionId: 'dev-1',
      }))
      await expect(
        edit!.execute(
          'call',
          { path: "it's.txt", edits: [{ oldText: 'original', newText: 'changed' }] },
          undefined,
          undefined,
          context as never,
        ),
      ).rejects.toThrow('metadata')
      expect(readFileSync(vcsTarget, 'utf8')).toBe('original\n')
    } finally {
      global[key].delete('dev-1')
    }
  })

  it('runs bash with the shims first on PATH and the task environment applied', async () => {
    const store = governedStore()
    vi.stubEnv('HOME_HINT', 'set')
    const output = await runBash(
      { ...runtime(store, 'developer'), environment: { TASK_FLAG: 'on', HOME_HINT: null } },
      'printf "%s\\n%s\\n" "$PATH" "$TASK_FLAG"; printenv HOME_HINT || echo unset',
    )
    const [path, flag, hint] = output.split('\n')

    expect(path?.startsWith(`${shimDirectory(store)}:`)).toBe(true)
    expect(flag).toBe('on')
    expect(hint).toBe('unset')
  })

  it('keeps the coordinator, and a session a human unlocked, off the shims', async () => {
    const store = governedStore()
    const path = async (role: Runtime['role']): Promise<string> => runBash(runtime(store, role), 'printf %s "$PATH"')

    expect(await path('coordinator')).not.toContain(shimDirectory(store))
    expect(await path(undefined)).toContain(shimDirectory(store))
    updateState(store, state => {
      state.unlocks['me'] = Date.now() + 60_000
    })
    expect(await path(undefined)).not.toContain(shimDirectory(store))
  })
})
