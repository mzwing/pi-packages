import { existsSync } from 'node:fs'
import process from 'node:process'
import { spawnSession } from '@mzwing/pi-session-hub/api'
import { describe, expect, it, vi } from 'vitest'
import { configPaths } from '../src/config.js'
import { readState, storeDirectory, updateState } from '../src/tasks/store.js'
import { claimRoot, declareRoot } from '../src/tasks/task.js'
import { deadPid, parserSpec, signedOff, useWorkspace, writeJson } from './helpers.js'
import { loadGovernor } from './pi.js'

vi.mock(import('@mzwing/pi-session-hub/api'), async importOriginal => ({
  ...(await importOriginal()),
  spawnSession: vi.fn(() => ({ pid: process.pid, on: vi.fn(), unref: vi.fn() }) as never),
}))

describe('governor extension', () => {
  const workspace = useWorkspace()

  it('leaves an ungoverned repository alone until an interactive session coordinates it', async () => {
    const print = loadGovernor({ cwd: workspace.repo, sessionId: 'print-session', mode: 'print' })
    await print.start()
    await print.command('coordinate')
    expect(print.notices).toEqual([])

    const json = loadGovernor({ cwd: workspace.repo, sessionId: 'json-session', mode: 'json' })
    await json.start()
    await json.command('coordinate')
    expect(json.notices).toEqual([])

    const governor = loadGovernor({ cwd: workspace.repo, sessionId: 'boss' })
    await governor.start()
    expect(governor.statuses).toEqual([])
    await governor.command('coordinate')

    expect(readState(storeDirectory(workspace.repo)).lease).toEqual({ sessionId: 'boss', pid: process.pid })
    expect(governor.active()).toEqual([
      'read',
      'bash',
      'session_list',
      'task_declare',
      'task_revise',
      'task_list',
      'task_show',
      'task_cancel',
      'task_answer',
      'task_approve',
      'task_reject',
    ])
    expect(governor.statuses.at(-1)).toBe('governor 0/3')
  })

  it('declares, lists and cancels tasks for the coordinator only', async () => {
    const governor = loadGovernor({ cwd: workspace.repo, sessionId: 'boss' })
    await governor.start()
    await governor.command('coordinate')
    await governor.command('pause')

    await governor.tool('task_declare', parserSpec)
    await expect(governor.tool('task_declare', { ...parserSpec, bookmark: 'nonexistent' })).rejects.toThrow(
      'nonexistent',
    )
    expect(governor.statuses.at(-1)).toBe('governor 0/3 · 1 queued · paused')
    expect((await governor.tool('task_list', {})).content).toEqual([
      { type: 'text', text: 'T1 [declared] Fix the parser' },
    ])
    await governor.tool('task_cancel', { id: 'T1', reason: 'not needed' })
    expect(readState(storeDirectory(workspace.repo)).tasks['T1']?.state).toBe('cancelled')

    const bystander = loadGovernor({ cwd: workspace.repo, sessionId: 'bystander' })
    await bystander.start()
    await expect(bystander.tool('task_declare', parserSpec)).rejects.toThrow('Only the coordinator session')
  })

  it('has a task that stalled before its executor started declared again rather than answered', async () => {
    const governor = loadGovernor({ cwd: workspace.repo, sessionId: 'boss' })
    await governor.start()
    await governor.command('coordinate')
    updateState(storeDirectory(workspace.repo), state => {
      declareRoot(state, parserSpec, 'main', [], 'boss', 1)
      claimRoot(
        state,
        'T1',
        {
          sessionId: undefined,
          pid: undefined,
          workspace: { name: 'task-T1', path: workspace.root },
          sessions: 0,
          stalled: 'preparing its workspace failed',
        },
        2,
      )
    })

    await expect(governor.tool('task_answer', { id: 'T1', answer: 'Try again' })).rejects.toThrow(
      'cancel it and declare it again',
    )
  })

  it('lets the coordinator alone sign off a reviewed task, which then merges, or send it back', async () => {
    const governor = loadGovernor({ cwd: workspace.repo, sessionId: 'boss' })
    await governor.start()
    await governor.command('coordinate')
    const approved = await signedOff(workspace, 'a.txt', 'a\n')
    const refused = await signedOff(workspace, 'b.txt', 'b\n')
    const bystander = loadGovernor({ cwd: workspace.repo, sessionId: 'bystander' })
    await bystander.start()

    await expect(bystander.tool('task_approve', { id: approved, commitMessage: 'feat: add `a.txt`' })).rejects.toThrow(
      'Only the coordinator session',
    )
    await governor.tool('task_reject', { id: refused, findings: 'Duplicates the lexer' })
    await governor.tool('task_approve', { id: approved, commitMessage: 'feat: add `a.txt`' })

    expect(readState(storeDirectory(workspace.repo)).tasks[refused]).toMatchObject({
      state: 'claimed',
      reviews: [{ verdict: 'pass' }, { reviewer: 'boss', verdict: 'fail', findings: 'Duplicates the lexer' }],
    })
    await vi.waitFor(() => expect(readState(storeDirectory(workspace.repo)).tasks[approved]?.state).toBe('done'))
    // The scheduler removes the merged task's workspace afterwards, which must finish before the repository goes
    await vi.waitFor(() => expect(existsSync(`${workspace.repo}.tasks/${approved}`)).toBe(false))
  })

  it('lets the coordinator revise a task that waits to start or for its answer, but not one at work', async () => {
    const governor = loadGovernor({ cwd: workspace.repo, sessionId: 'boss' })
    await governor.start()
    await governor.command('coordinate')
    await governor.command('pause')
    const store = storeDirectory(workspace.repo)
    updateState(store, state => {
      declareRoot(state, parserSpec, 'main', [], 'boss', 1)
      for (const [id, pid] of [
        ['T2', deadPid],
        ['T3', process.pid],
      ] as const) {
        declareRoot(state, parserSpec, 'main', [], 'boss', 1)
        claimRoot(
          state,
          id,
          {
            sessionId: `executor-${id}`,
            pid,
            workspace: { name: `task-${id}`, path: workspace.root },
            sessions: 2,
            question: 'Which API?',
          },
          2,
        )
      }
    })

    await governor.tool('task_revise', { id: 'T1', reason: 'Only the lexer is broken', boundary: 'src/lexer only' })
    await governor.tool('task_revise', {
      id: 'T2',
      reason: 'The check named no test',
      acceptance: [{ statement: 'Lexer tests pass', check: 'pnpm test lexer' }],
    })
    await expect(governor.tool('task_revise', { id: 'T3', reason: 'Too late', title: 'Other' })).rejects.toThrow(
      'T3 has no executor waiting for an answer',
    )

    const { tasks } = readState(store)
    expect(tasks['T1']).toMatchObject({ state: 'declared', spec: { boundary: 'src/lexer only' } })
    expect(tasks['T1']?.log.at(-1)?.event).toBe('brief of T1 revised by boss: Only the lexer is broken')
    expect(tasks['T2']?.spec.acceptance.map(criterion => criterion.check)).toEqual(['pnpm test lexer'])
    expect(tasks['T2']?.claim).toMatchObject({ sessions: 0, handoff: true })
    expect(tasks['T2']?.claim?.question).toBeUndefined()
    expect(tasks['T2']?.log.at(-1)?.event).toBe('brief of T2 revised by boss: The check named no test')
    expect(tasks['T3']?.title).toBe('Fix the parser')
  })

  it('sends a task the coordinator revises at its sign-off back to be reviewed against the new brief', async () => {
    const governor = loadGovernor({ cwd: workspace.repo, sessionId: 'boss' })
    await governor.start()
    await governor.command('coordinate')
    // Paused before the task waits for its sign-off, so no sign-off request or fresh executor outlives the test
    await governor.command('pause')
    const signed = await signedOff(workspace, 'a.txt', 'a\n')

    await governor.tool('task_revise', { id: signed, reason: 'Keep the old API', nonGoals: ['Changing the API'] })

    expect(readState(storeDirectory(workspace.repo)).tasks[signed]).toMatchObject({
      state: 'claimed',
      spec: { nonGoals: ['Changing the API'] },
      reviews: [
        { verdict: 'pass' },
        { reviewer: 'boss', verdict: 'fail', findings: 'its brief was revised: Keep the old API' },
      ],
    })
  })

  it('reminds the coordinator to hand off once it has run its turns', async () => {
    const governor = loadGovernor({ cwd: workspace.repo, sessionId: 'boss' })
    await governor.start()
    await governor.command('coordinate')
    updateState(storeDirectory(workspace.repo), state => {
      state.config.roles.coordinator.maxTurns = 2
    })

    for (let turn = 0; turn < 3; turn += 1) {
      await governor.emit('turn_end', {})
    }

    expect(governor.notices.filter(notice => notice.type === 'warning')).toEqual([
      {
        message:
          'This coordinator session has run 2 turns; /governor handoff continues in a fresh one seeded from the task board.',
        type: 'warning',
      },
    ])
  })

  it('keeps the lease with a live coordinator and hands a dead one to whoever resumes it', async () => {
    const governor = loadGovernor({ cwd: workspace.repo, sessionId: 'boss' })
    await governor.start()
    await governor.command('coordinate')

    const rival = loadGovernor({ cwd: workspace.repo, sessionId: 'rival' })
    await rival.start()
    await rival.command('coordinate')
    expect(rival.notices.at(-1)).toEqual({
      message: 'Session boss already coordinates this repository.',
      type: 'error',
    })

    updateState(storeDirectory(workspace.repo), state => {
      state.lease = { sessionId: 'boss', pid: process.ppid }
    })
    const sameIdOtherPid = loadGovernor({ cwd: workspace.repo, sessionId: 'boss' })
    await sameIdOtherPid.start()
    await sameIdOtherPid.command('coordinate')
    expect(sameIdOtherPid.notices.at(-1)).toEqual({
      message: 'Session boss already coordinates this repository.',
      type: 'error',
    })
    expect(readState(storeDirectory(workspace.repo)).lease).toEqual({ sessionId: 'boss', pid: process.ppid })

    updateState(storeDirectory(workspace.repo), state => {
      state.lease = { sessionId: 'boss', pid: deadPid }
    })
    const resumed = loadGovernor({ cwd: workspace.repo, sessionId: 'boss' })
    await resumed.start()

    expect(readState(storeDirectory(workspace.repo)).lease).toEqual({ sessionId: 'boss', pid: process.pid })
    expect(resumed.active()).toContain('task_declare')
  })

  it('hands a lease marked for handoff to the next session of the same process', async () => {
    const governor = loadGovernor({ cwd: workspace.repo, sessionId: 'boss' })
    await governor.start()
    await governor.command('coordinate')
    updateState(storeDirectory(workspace.repo), state => {
      state.lease!.handoff = true
    })

    const fresh = loadGovernor({ cwd: workspace.repo, sessionId: 'fresh' })
    await fresh.start()

    expect(readState(storeDirectory(workspace.repo)).lease).toEqual({ sessionId: 'fresh', pid: process.pid })
    expect(fresh.active()).toContain('task_answer')
  })
  it('lets an RPC session coordinate, pause and resume with notices, and reclaim leases while blocking json mode', async () => {
    const rpc = loadGovernor({ cwd: workspace.repo, sessionId: 'rpc-boss', mode: 'rpc' })
    await rpc.start()
    await rpc.command('coordinate')
    const store = storeDirectory(workspace.repo)
    await rpc.command('pause')
    expect(readState(store).paused).toBe(true)
    await rpc.command('resume')
    expect(readState(store).paused).toBe(false)

    expect(readState(store).lease).toEqual({ sessionId: 'rpc-boss', pid: process.pid })
    expect(rpc.active()).toContain('task_declare')
    expect(rpc.notices).toEqual([
      { message: 'This session now coordinates the repository.', type: 'info' },
      { message: 'Paused launching executors.', type: 'info' },
      { message: 'Resumed launching executors.', type: 'info' },
    ])

    updateState(store, state => {
      state.lease = { sessionId: 'rpc-boss', pid: deadPid }
    })
    const jsonResume = loadGovernor({ cwd: workspace.repo, sessionId: 'rpc-boss', mode: 'json' })
    await jsonResume.start()
    expect(readState(store).lease).toEqual({ sessionId: 'rpc-boss', pid: deadPid })
    expect(jsonResume.statuses).toEqual([])

    const rpcResume = loadGovernor({ cwd: workspace.repo, sessionId: 'rpc-boss', mode: 'rpc' })
    await rpcResume.start()
    expect(readState(store).lease).toEqual({ sessionId: 'rpc-boss', pid: process.pid })
    expect(rpcResume.active()).toContain('task_declare')

    updateState(store, state => {
      state.lease!.handoff = true
    })
    const jsonHandoff = loadGovernor({ cwd: workspace.repo, sessionId: 'json-fresh', mode: 'json' })
    await jsonHandoff.start()
    expect(readState(store).lease).toEqual({ sessionId: 'rpc-boss', pid: process.pid, handoff: true })

    const rpcHandoff = loadGovernor({ cwd: workspace.repo, sessionId: 'rpc-fresh', mode: 'rpc' })
    await rpcHandoff.start()
    expect(readState(store).lease).toEqual({ sessionId: 'rpc-fresh', pid: process.pid })
    expect(rpcHandoff.active()).toContain('task_answer')
  })

  it('preserves preset state across handoff and drops only a removed preset on resume', async () => {
    const configPath = configPaths(workspace.repo).project
    writeJson(configPath, {
      preset: 'fast',
      roles: {
        executor: { model: 'anthropic/claude-sonnet-4-5', thinking: 'medium' },
      },
      presets: {
        fast: { executor: { thinking: 'low' } },
        sensitive: { executor: { model: 'anthropic/claude-opus-4-6', thinking: 'high' } },
      },
    })
    const governor = loadGovernor({ cwd: workspace.repo, sessionId: 'boss' })
    await governor.start()
    await governor.command('coordinate sensitive')
    await governor.command('preset role executor thinking xhigh')

    const store = storeDirectory(workspace.repo)
    updateState(store, state => {
      state.lease = { sessionId: 'boss', pid: deadPid }
    })
    const resumed = loadGovernor({ cwd: workspace.repo, sessionId: 'boss' })
    await resumed.start()
    await resumed.command('coordinate')
    expect(readState(store).presetState).toEqual({
      activePreset: 'sensitive',
      roleOverrides: { executor: { thinking: 'xhigh' } },
    })
    expect(resumed.statuses.at(-1)).toBe('governor 0/3 · preset sensitive (modified)')

    updateState(store, state => {
      state.lease!.handoff = true
    })
    const fresh = loadGovernor({ cwd: workspace.repo, sessionId: 'fresh' })
    await fresh.start()
    expect(fresh.statuses.at(-1)).toBe('governor 0/3 · preset sensitive (modified)')

    writeJson(configPath, {
      roles: {
        executor: { model: 'anthropic/claude-sonnet-4-5', thinking: 'medium' },
      },
      presets: {
        fast: { executor: { thinking: 'low' } },
      },
    })
    updateState(store, state => {
      state.lease = { sessionId: 'fresh', pid: deadPid }
    })
    const next = loadGovernor({ cwd: workspace.repo, sessionId: 'next' })
    await next.start()
    await next.command('coordinate')
    expect(readState(store).presetState).toEqual({ roleOverrides: { executor: { thinking: 'xhigh' } } })
    expect(readState(store).config.roles.executor).toMatchObject({
      model: 'anthropic/claude-sonnet-4-5',
      thinking: 'xhigh',
    })
    expect(next.statuses.at(-1)).toBe('governor 0/3 · roles modified')
  })

  it('drops persisted project settings when resuming a coordinator after trust is revoked', async () => {
    writeJson(configPaths(workspace.repo).project, {
      env: { setup: ['echo untrusted'] },
      roles: {
        executor: { instructions: 'Untrusted instructions', model: 'untrusted/model' },
      },
      presets: {
        projectOnly: { executor: { model: 'untrusted/preset-model', thinking: 'max' } },
      },
    })
    const governor = loadGovernor({ cwd: workspace.repo, sessionId: 'boss' })
    await governor.start()
    await governor.command('coordinate projectOnly')

    const store = storeDirectory(workspace.repo)
    updateState(store, state => {
      state.lease = { sessionId: 'boss', pid: deadPid }
    })
    const untrusted = loadGovernor({ cwd: workspace.repo, sessionId: 'boss', projectTrusted: false })
    await untrusted.start()

    const state = readState(store)
    expect(state.config.env.setup).toEqual([])
    expect(state.config.roles.executor.instructions).toBeUndefined()
    expect(state.config.roles.executor.model).toBeUndefined()
    expect(state.presetState).toBeUndefined()
    expect(state.paused).toBe(false)

    writeJson(configPaths(workspace.repo).global, { maxExecutors: 1, preset: 'projectOnly' })
    updateState(store, current => {
      current.lease = { sessionId: 'boss', pid: deadPid }
    })
    const untrustedWithGlobalIssue = loadGovernor({ cwd: workspace.repo, sessionId: 'boss', projectTrusted: false })
    await untrustedWithGlobalIssue.start()

    expect(readState(store).paused).toBe(true)
    expect(untrustedWithGlobalIssue.notices).toHaveLength(1)
    expect(untrustedWithGlobalIssue.notices[0]?.type).toBe('warning')
    expect(untrustedWithGlobalIssue.notices[0]?.message).toContain('paused scheduling')
  })

  it('launches executors with the live effective model and thinking', async () => {
    const mockSpawn = vi.mocked(spawnSession)
    mockSpawn.mockClear()
    writeJson(configPaths(workspace.repo).project, {
      roles: {
        executor: { model: 'anthropic/claude-sonnet-4-5', thinking: 'medium' },
      },
      presets: {
        sensitive: { executor: { model: 'anthropic/claude-opus-4-6', thinking: 'high' } },
      },
    })
    const governor = loadGovernor({ cwd: workspace.repo, sessionId: 'boss' })
    await governor.start()
    await governor.command('coordinate sensitive')
    await governor.command('preset role executor thinking xhigh')
    await governor.tool('task_declare', parserSpec)

    const store = storeDirectory(workspace.repo)
    await vi.waitFor(
      () => {
        expect(mockSpawn).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'T1 executor: Fix the parser',
            model: 'anthropic/claude-opus-4-6',
            thinking: 'xhigh',
          }),
        )
        expect(readState(store).tasks['T1']?.claim?.pid).toBe(process.pid)
      },
      { timeout: 5000 },
    )

    await governor.command('pause')
    await governor.command('preset role executor openai/gpt-5:low')
    await governor.tool('task_declare', parserSpec)
    // Drain the paused tick's finally before resuming to avoid the pre-existing scheduler lost wakeup
    await new Promise<void>(resolve => setImmediate(resolve))
    await governor.command('resume')
    await vi.waitFor(
      () => {
        expect(mockSpawn).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'T2 executor: Fix the parser',
            model: 'openai/gpt-5',
            thinking: 'low',
          }),
        )
        expect(readState(store).tasks['T2']?.claim?.pid).toBe(process.pid)
      },
      { timeout: 5000 },
    )
  })
})
