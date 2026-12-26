import { spawn } from 'node:child_process'
import process from 'node:process'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { logPath, spawnSession } from '../../src/sessions/spawn.js'
import { invalidSessionIds, useAgentDir } from '../helpers.js'

vi.mock('node:child_process', () => ({ spawn: vi.fn(() => ({ pid: 4242, on: vi.fn() })) }))

describe('spawnSession', () => {
  useAgentDir()

  beforeEach(() => {
    vi.mocked(spawn).mockClear()
  })

  it('starts a detached print-mode pi with stdin closed and the prompt behind --', () => {
    spawnSession({
      cwd: '/workspace',
      sessionId: 'task-1',
      prompt: '--help is a fine prompt here',
      name: 'T1 executor',
      model: 'faux/faux-1',
      tools: ['read', 'task_show'],
      args: ['--no-approve'],
    })

    expect(spawn).toHaveBeenCalledWith(
      process.execPath,
      [
        process.argv[1],
        '--print',
        '--session-id',
        'task-1',
        '--name',
        'T1 executor',
        '--model',
        'faux/faux-1',
        '--tools',
        'read,task_show',
        '--no-approve',
        '--',
        '--help is a fine prompt here',
      ],
      expect.objectContaining({
        cwd: '/workspace',
        detached: true,
        stdio: ['ignore', expect.any(Number), expect.any(Number)],
      }),
    )
  })

  it('sets its variables, and names the session it works for, which pi-permission-system sends its permission asks to', () => {
    spawnSession({
      cwd: '/workspace',
      sessionId: 'task-1',
      prompt: 'go',
      env: { TMPDIR: '/workspace.tmp' },
      parentSessionId: 'coordinator-1',
    })

    expect(vi.mocked(spawn).mock.calls.at(-1)?.[2]?.env).toMatchObject({
      PATH: process.env['PATH'],
      TMPDIR: '/workspace.tmp',
      PI_SUBAGENT_PARENT_SESSION: 'coordinator-1',
    })
  })

  it.each(invalidSessionIds)('rejects unsafe session id %j', sessionId => {
    expect(() => logPath(sessionId)).toThrow('Invalid session id')
    expect(() => spawnSession({ cwd: '/workspace', sessionId, prompt: 'go' })).toThrow('Invalid session id')
    expect(spawn).not.toHaveBeenCalled()
  })
})
