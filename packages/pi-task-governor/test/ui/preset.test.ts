import { chmodSync, existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { configPaths } from '../../src/config.js'
import { readState, storeDirectory } from '../../src/tasks/store.js'
import { buildGovernorCompletions } from '../../src/ui/preset.js'
import { useWorkspace, writeJson } from '../helpers.js'
import { loadGovernor } from '../pi.js'

const sampleConfig = {
  preset: 'fast',
  maxExecutors: 3,
  roles: {
    executor: { model: 'anthropic/claude-sonnet-4-5', thinking: 'medium', maxTurns: 80 },
    developer: { model: 'openai/gpt-5', thinking: 'low', maxTurns: 60 },
    reviewer: { model: 'anthropic/claude-opus-4-6', thinking: 'high', maxTurns: 40 },
  },
  presets: {
    fast: {
      maxExecutors: 4,
      executor: { model: 'anthropic/claude-haiku-4-5', thinking: 'low' },
    },
    sensitive: {
      maxExecutors: 1,
      executor: { model: 'anthropic/claude-opus-4-6', thinking: 'high' },
      reviewer: { thinking: 'xhigh' },
    },
  },
}

function writeProjectConfig(repo: string, value: unknown = sampleConfig): string {
  const path = configPaths(repo).project
  writeJson(path, value)

  return path
}

describe('buildGovernorCompletions', () => {
  it('completes subcommands, coordinate presets, preset actions, switch presets, and role names', () => {
    const presets = (): string[] => ['fast', 'sensitive']

    expect(buildGovernorCompletions('', presets)?.map(item => item.value)).toEqual([
      'coordinate',
      'preset',
      'pause',
      'resume',
      'unlock',
      'handoff',
    ])
    expect(buildGovernorCompletions('p', presets)?.map(item => item.value)).toEqual(['preset', 'pause'])
    expect(buildGovernorCompletions('coordinate ', presets)).toEqual([
      { value: 'coordinate fast', label: 'fast' },
      { value: 'coordinate sensitive', label: 'sensitive' },
    ])
    expect(buildGovernorCompletions('coordinate s', presets)).toEqual([
      { value: 'coordinate sensitive', label: 'sensitive' },
    ])
    expect(buildGovernorCompletions('preset ', presets)?.map(item => item.value)).toEqual([
      'preset fast',
      'preset sensitive',
      'preset list',
      'preset show',
      'preset switch',
      'preset clear',
      'preset reset',
      'preset role',
    ])
    expect(buildGovernorCompletions('preset s', presets)?.map(item => item.value)).toEqual([
      'preset sensitive',
      'preset show',
      'preset switch',
    ])
    expect(buildGovernorCompletions('preset switch ', presets)).toEqual([
      { value: 'preset switch fast', label: 'fast' },
      { value: 'preset switch sensitive', label: 'sensitive' },
    ])
    expect(buildGovernorCompletions('preset switch f', presets)).toEqual([
      { value: 'preset switch fast', label: 'fast' },
    ])
    expect(buildGovernorCompletions('preset role ', presets)).toEqual([
      { value: 'preset role executor', label: 'executor' },
      { value: 'preset role developer', label: 'developer' },
      { value: 'preset role reviewer', label: 'reviewer' },
    ])
    expect(buildGovernorCompletions('preset role d', presets)).toEqual([
      { value: 'preset role developer', label: 'developer' },
    ])
    expect(buildGovernorCompletions('preset role executor extra', presets)).toBeNull()
    expect(buildGovernorCompletions('pause ', presets)).toBeNull()
  })
})

describe('governor preset command', () => {
  const workspace = useWorkspace()

  it('switches, clears, resets, and shows presets without modifying a read-only config.json', async () => {
    const configPath = writeProjectConfig(workspace.repo)
    const originalBytes = readFileSync(configPath)
    chmodSync(configPath, 0o444)
    try {
      const governor = loadGovernor({ cwd: workspace.repo, sessionId: 'boss' })
      await governor.start()
      await governor.command('coordinate')

      const store = storeDirectory(workspace.repo)
      expect(readState(store).presetState).toBeUndefined()
      expect(readState(store).config.roles.executor.model).toBe('anthropic/claude-haiku-4-5')
      expect(governor.statuses.at(-1)).toBe('governor 0/4 · preset fast')

      await governor.command('preset sensitive')
      expect(readState(store).presetState).toEqual({ activePreset: 'sensitive' })
      expect(readState(store).config.maxExecutors).toBe(1)
      expect(readState(store).config.roles.reviewer.thinking).toBe('xhigh')
      expect(governor.statuses.at(-1)).toBe('governor 0/1 · preset sensitive')

      await governor.command('preset switch fast')
      expect(readState(store).presetState).toEqual({ activePreset: 'fast' })

      await governor.command('preset clear')
      expect(readState(store).presetState).toEqual({ activePreset: null })
      expect(readState(store).config.maxExecutors).toBe(3)
      expect(readState(store).config.roles.executor.model).toBe('anthropic/claude-sonnet-4-5')
      expect(governor.statuses.at(-1)).toBe('governor 0/3')

      await governor.command('preset show')
      const shown = governor.notices.at(-1)!
      expect(shown.type).toBe('info')
      expect(shown.message).toContain('Active preset: base roles (default: fast)')
      expect(shown.message).toContain('Presets: fast, sensitive')
      expect(shown.message).toContain('executor: anthropic/claude-sonnet-4-5 · medium · maxTurns 80')

      await governor.command('preset reset')
      expect(readState(store).presetState).toBeUndefined()
      expect(readState(store).config.maxExecutors).toBe(4)
      expect(readState(store).config.roles.executor.model).toBe('anthropic/claude-haiku-4-5')
      expect(governor.statuses.at(-1)).toBe('governor 0/4 · preset fast')

      await governor.command('preset list')
      expect(governor.notices.at(-1)?.message).toContain('Active preset: fast (default: fast)')
      expect(governor.notices.at(-1)?.message).toContain('fast (active)')
      expect(readFileSync(configPath)).toEqual(originalBytes)
    } finally {
      chmodSync(configPath, 0o644)
    }
  })

  it('rejects unknown presets and invalid arguments without mutating state', async () => {
    writeProjectConfig(workspace.repo)
    const governor = loadGovernor({ cwd: workspace.repo, sessionId: 'boss' })
    await governor.start()
    await governor.command('coordinate unknown')
    expect(existsSync(storeDirectory(workspace.repo))).toBe(false)
    expect(governor.notices.at(-1)).toEqual({
      message: "Unknown preset 'unknown'. Available presets: fast, sensitive.",
      type: 'error',
    })

    await governor.command('coordinate fast extra')
    expect(governor.notices.at(-1)?.type).toBe('error')

    await governor.command('coordinate fast')
    const store = storeDirectory(workspace.repo)
    const before = readState(store).presetState

    for (const command of [
      'preset missing',
      'preset switch',
      'preset switch fast extra',
      'preset fast extra',
      'preset show extra',
      'preset clear extra',
      'preset reset extra',
      'preset role coordinator model openai/gpt-5',
      'preset role executor bad:high',
      'preset role executor thinking bogus',
      'preset role executor model invalid',
      'preset role executor openai/gpt-5 bogus',
      'preset role executor openai/gpt-5 high extra',
      'preset role executor clear extra',
    ]) {
      await governor.command(command)
      expect(governor.notices.at(-1)?.type, command).toBe('error')
    }
    expect(readState(store).presetState).toEqual(before)
  })

  it('parses all role override forms including model ids containing colons', async () => {
    writeProjectConfig(workspace.repo)
    const governor = loadGovernor({ cwd: workspace.repo, sessionId: 'boss' })
    await governor.start()
    await governor.command('coordinate sensitive')
    const store = storeDirectory(workspace.repo)

    await governor.command('preset role executor openrouter/meta-llama/llama-3:free')
    expect(readState(store).config.roles.executor).toMatchObject({
      model: 'openrouter/meta-llama/llama-3:free',
      thinking: 'high',
    })

    await governor.command('preset role executor thinking xhigh')
    expect(readState(store).config.roles.executor).toMatchObject({
      model: 'openrouter/meta-llama/llama-3:free',
      thinking: 'xhigh',
    })
    expect(governor.statuses.at(-1)).toBe('governor 0/1 · preset sensitive (modified)')

    await governor.command('preset role executor thinking default')
    expect(readState(store).config.roles.executor.thinking).toBeUndefined()
    expect(readState(store).config.roles.executor.model).toBe('openrouter/meta-llama/llama-3:free')

    await governor.command('preset role executor model default')
    expect(readState(store).config.roles.executor.model).toBeUndefined()
    expect(readState(store).presetState?.roleOverrides?.executor).toEqual({ model: null, thinking: null })

    await governor.command('preset role developer openai/gpt-5:max')
    expect(readState(store).config.roles.developer).toMatchObject({ model: 'openai/gpt-5', thinking: 'max' })

    await governor.command('preset role reviewer anthropic/claude-opus-4-6 low')
    expect(readState(store).config.roles.reviewer).toMatchObject({
      model: 'anthropic/claude-opus-4-6',
      thinking: 'low',
    })

    await governor.command('preset role executor clear')
    await governor.command('preset role developer reset')
    await governor.command('preset role reviewer reset')
    expect(readState(store).presetState).toEqual({ activePreset: 'sensitive' })
    expect(governor.statuses.at(-1)).toBe('governor 0/1 · preset sensitive')

    await governor.command('preset clear')
    await governor.command('preset role executor thinking max')
    expect(governor.statuses.at(-1)).toBe('governor 0/3 · roles modified')
  })

  it('switches presets in one step and loops across role edits in the interactive menu', async () => {
    writeProjectConfig(workspace.repo)
    const switcher = loadGovernor({
      cwd: workspace.repo,
      sessionId: 'boss',
      selectResponses: [
        'Preset: sensitive — max 1, executor: anthropic/claude-opus-4-6 · high, reviewer: anthropic/claude-opus-4-6 · xhigh',
      ],
    })
    await switcher.start()
    await switcher.command('coordinate fast')
    await switcher.command('preset')
    expect(switcher.selectCalls).toHaveLength(1)
    expect(switcher.selectCalls[0]?.title).toBe('Governor preset (active: fast)')
    expect(readState(storeDirectory(workspace.repo)).presetState).toEqual({ activePreset: 'sensitive' })

    const editor = loadGovernor({
      cwd: workspace.repo,
      sessionId: 'boss',
      models: [
        { provider: 'openai', id: 'gpt-5' },
        { provider: 'anthropic', id: 'claude-opus-4-6' },
        { provider: 'openai', id: 'gpt-5' },
      ],
      selectResponses: [
        'Edit executor: anthropic/claude-opus-4-6 · high',
        'Select model...',
        'Enter custom provider/id...',
        'Select thinking level...',
        'max',
        'Back',
        'Edit reviewer: anthropic/claude-opus-4-6 · xhigh',
        'Select model...',
        'Inherit session model (unset)',
        'Back',
        'Done',
      ],
      inputResponses: ['custom/model-x'],
    })
    await editor.start()
    await editor.command('preset')
    const store = storeDirectory(workspace.repo)
    expect(readState(store).presetState).toEqual({
      activePreset: 'sensitive',
      roleOverrides: {
        executor: { model: 'custom/model-x', thinking: 'max' },
        reviewer: { model: null },
      },
    })
    expect(readState(store).config.roles.executor).toMatchObject({ model: 'custom/model-x', thinking: 'max' })
    expect(readState(store).config.roles.reviewer.model).toBeUndefined()
    // Ensure model picker deduplicated and sorted registry entries
    const modelMenu = editor.selectCalls.find(call => call.title === 'Select model for executor')
    expect(modelMenu?.options).toEqual([
      'Inherit session model (unset)',
      'anthropic/claude-opus-4-6',
      'openai/gpt-5',
      'Enter custom provider/id...',
    ])

    const directRoleEditor = loadGovernor({
      cwd: workspace.repo,
      sessionId: 'boss',
      selectResponses: ['Reset executor override', 'Back'],
    })
    await directRoleEditor.start()
    await directRoleEditor.command('preset role executor')
    expect(readState(store).presetState).toEqual({
      activePreset: 'sensitive',
      roleOverrides: { reviewer: { model: null } },
    })

    const clearOverrides = loadGovernor({
      cwd: workspace.repo,
      sessionId: 'boss',
      selectResponses: ["Clear role overrides (keep preset 'sensitive')"],
    })
    await clearOverrides.start()
    await clearOverrides.command('preset')
    expect(readState(store).presetState).toEqual({ activePreset: 'sensitive' })
  })

  it('buffers preset changes before coordination and reports disk config issues during show', async () => {
    const configPath = writeProjectConfig(workspace.repo)
    const governor = loadGovernor({ cwd: workspace.repo, sessionId: 'boss' })
    await governor.start()

    expect((await governor.completions('preset '))?.map(item => item.value)).toContain('preset sensitive')

    await governor.command('preset sensitive')
    expect(governor.notices.at(-1)?.message).toContain('(applies on /governor coordinate)')
    await governor.command('preset role executor thinking xhigh')
    expect(existsSync(storeDirectory(workspace.repo))).toBe(false)

    await governor.command('coordinate')
    const store = storeDirectory(workspace.repo)
    expect(readState(store).presetState).toEqual({
      activePreset: 'sensitive',
      roleOverrides: { executor: { thinking: 'xhigh' } },
    })
    expect(readState(store).config.roles.executor).toMatchObject({
      model: 'anthropic/claude-opus-4-6',
      thinking: 'xhigh',
    })
    expect(governor.notices.at(-1)?.message).toBe(
      'This session now coordinates the repository (preset: sensitive, modified).',
    )

    writeJson(configPath, { badField: true })
    await governor.command('preset show')
    expect(governor.notices.at(-1)?.type).toBe('info')
    expect(governor.notices.at(-1)?.message).toContain('Active preset: sensitive, modified')
    expect(governor.notices.at(-1)?.message).toContain('Config issues (stored state shown):')

    expect(await governor.completions('coordinate ')).toEqual([
      { value: 'coordinate fast', label: 'fast' },
      { value: 'coordinate sensitive', label: 'sensitive' },
    ])
  })

  it('allows non-coordinators to inspect presets while rejecting mutations', async () => {
    writeProjectConfig(workspace.repo)
    const boss = loadGovernor({ cwd: workspace.repo, sessionId: 'boss' })
    await boss.start()
    await boss.command('coordinate sensitive')

    const bystander = loadGovernor({ cwd: workspace.repo, sessionId: 'bystander' })
    await bystander.start()

    await bystander.command('preset show')
    expect(bystander.notices.at(-1)?.type).toBe('info')
    expect(bystander.notices.at(-1)?.message).toContain('Active preset: sensitive')

    for (const command of [
      'preset fast',
      'preset clear',
      'preset reset',
      'preset role executor thinking low',
      'preset',
    ]) {
      await bystander.command(command)
      expect(bystander.notices.at(-1)?.type, command).toBe('error')
      expect(bystander.notices.at(-1)?.message, command).toContain('Only the coordinator session')
    }
    expect(readState(storeDirectory(workspace.repo)).presetState).toEqual({ activePreset: 'sensitive' })
  })

  it('allows interactive preset commands and picker in rpc mode and ignores headless runs', async () => {
    writeProjectConfig(workspace.repo)
    const rpc = loadGovernor({
      cwd: workspace.repo,
      sessionId: 'rpc-boss',
      mode: 'rpc',
      selectResponses: [
        'Preset: sensitive — max 1, executor: anthropic/claude-opus-4-6 · high, reviewer: anthropic/claude-opus-4-6 · xhigh',
      ],
    })
    await rpc.start()
    await rpc.command('coordinate fast')
    await rpc.command('preset')
    expect(rpc.selectCalls).toHaveLength(1)
    expect(readState(storeDirectory(workspace.repo)).presetState).toEqual({ activePreset: 'sensitive' })

    await rpc.command('preset role executor thinking max')
    expect(readState(storeDirectory(workspace.repo)).config.roles.executor.thinking).toBe('max')

    for (const mode of ['print', 'json'] as const) {
      const headless = loadGovernor({ cwd: workspace.repo, sessionId: `headless-${mode}`, mode })
      await headless.start()
      await headless.command('preset')
      await headless.command('preset fast')
      await headless.command('preset show')
      expect(headless.selectCalls).toEqual([])
      expect(headless.notices).toEqual([])
    }
    expect(readState(storeDirectory(workspace.repo)).presetState).toEqual({
      activePreset: 'sensitive',
      roleOverrides: { executor: { thinking: 'max' } },
    })
  })
})
