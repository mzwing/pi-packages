import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  activePresetName,
  buildJsonSchema,
  configPaths,
  defaultConfig,
  hasRoleOverrides,
  isValidModelSelector,
  isValidPresetName,
  loadConfig,
  reservedPresetNames,
  resolveEffectiveConfig,
  unknownPresetMessage,
} from '../src/config.js'
import { initStore, readState } from '../src/tasks/store.js'
import { emptyState } from '../src/tasks/task.js'
import { useWorkspace, writeJson } from './helpers.js'

describe('config', () => {
  const workspace = useWorkspace()

  it('merges the project over the global file role by role, once the project is trusted', () => {
    const paths = configPaths(workspace.repo)
    writeJson(paths.global, { maxExecutors: 2, roles: { developer: { model: 'openai/gpt', maxTurns: 50 } } })
    writeJson(paths.project, { roles: { developer: { thinking: 'high' } }, env: { setup: ['pnpm install'] } })

    expect(loadConfig(workspace.repo, true)).toEqual({
      config: {
        ...defaultConfig,
        maxExecutors: 2,
        roles: { ...defaultConfig.roles, developer: { model: 'openai/gpt', maxTurns: 50, thinking: 'high' } },
        env: { provider: 'auto', setup: ['pnpm install'] },
      },
      issues: [],
    })
    expect(loadConfig(workspace.repo, false).config.env.setup).toEqual([])
  })

  it('falls back to the defaults and reports the issue when a file is invalid', () => {
    writeJson(configPaths(workspace.repo).global, { maxExecutors: 0 })

    const { config, issues } = loadConfig(workspace.repo, true)

    expect(config).toEqual(defaultConfig)
    expect(issues).toEqual([expect.stringContaining('maxExecutors')])
  })

  it('validates preset names and provider/id model selectors', () => {
    expect(isValidPresetName('fast')).toBe(true)
    expect(isValidPresetName('A')).toBe(true)
    expect(isValidPresetName('deep_v2-beta')).toBe(true)
    for (const invalid of ['', '1fast', '-fast', '_fast', 'fast mode', 'fast.v2', 'café']) {
      expect(isValidPresetName(invalid), invalid).toBe(false)
    }
    for (const reserved of reservedPresetNames) {
      expect(isValidPresetName(reserved), reserved).toBe(false)
      expect(isValidPresetName(reserved.toUpperCase()), reserved.toUpperCase()).toBe(false)
    }

    expect(isValidModelSelector('openai/gpt-5')).toBe(true)
    expect(isValidModelSelector('openrouter/anthropic/claude-sonnet')).toBe(true)
    for (const invalid of [
      '',
      'openai',
      '/gpt',
      'openai/',
      'openai/ ',
      ' /gpt',
      'openai/ gpt',
      'openai /gpt',
      'openai/gpt\tv2',
      'openai/gpt\nv2',
      'openai/gpt\rv2',
    ]) {
      expect(isValidModelSelector(invalid), JSON.stringify(invalid)).toBe(false)
    }
  })

  it('rejects invalid preset names, coordinator inside presets, and malformed model selectors', () => {
    const paths = configPaths(workspace.repo)

    writeJson(paths.global, { presets: { LIST: {} } })
    const reservedResult = loadConfig(workspace.repo, true)
    expect(reservedResult.config).toEqual(defaultConfig)
    expect(reservedResult.issues[0]).toContain('Preset name must start with a letter')

    writeJson(paths.global, { presets: { 'bad.name': {} } })
    expect(loadConfig(workspace.repo, true).issues[0]).toContain('bad.name')

    writeJson(paths.global, { presets: { fast: { coordinator: { maxTurns: 10 } } } })
    expect(loadConfig(workspace.repo, true).issues[0]).toContain('coordinator')

    writeJson(paths.global, { roles: { developer: { model: 'gpt-5' } } })
    expect(loadConfig(workspace.repo, true).issues[0]).toContain('Expected provider/id')

    writeJson(paths.global, { presets: { fast: { reviewer: { model: 'openai/ gpt-5' } } } })
    expect(loadConfig(workspace.repo, true).issues[0]).toContain('Expected provider/id')
  })

  it('reports unknown default presets with the scope path that set them', () => {
    const paths = configPaths(workspace.repo)

    writeJson(paths.global, { preset: 'missing' })
    const globalResult = loadConfig(workspace.repo, true)
    expect(globalResult.config).toEqual(defaultConfig)
    expect(globalResult.issues).toEqual([`${paths.global}: preset: unknown preset 'missing'`])

    writeJson(paths.global, { presets: { fast: {} } })
    writeJson(paths.project, { preset: 'deep' })
    const projectResult = loadConfig(workspace.repo, true)
    expect(projectResult.config).toEqual(defaultConfig)
    expect(projectResult.issues).toEqual([`${paths.project}: preset: unknown preset 'deep'`])

    writeJson(paths.global, { preset: 'projectOnly' })
    writeJson(paths.project, { presets: { projectOnly: { maxExecutors: 1 } } })
    expect(loadConfig(workspace.repo, true).issues).toEqual([])
    const untrustedResult = loadConfig(workspace.repo, false)
    expect(untrustedResult.config).toEqual(defaultConfig)
    expect(untrustedResult.issues).toEqual([`${paths.global}: preset: unknown preset 'projectOnly'`])
  })

  it('merges presets and clears base fields or preset via null without baking the preset into roles', () => {
    const paths = configPaths(workspace.repo)
    writeJson(paths.global, {
      preset: 'fast',
      roles: {
        coordinator: { instructions: 'be brief' },
        developer: { model: 'openai/gpt', thinking: 'high', instructions: 'base dev' },
      },
      presets: {
        fast: {
          maxExecutors: 5,
          developer: { model: 'openai/mini', thinking: 'low', instructions: null },
        },
        shared: {
          executor: { thinking: null, model: 'openai/base' },
        },
      },
    })
    writeJson(paths.project, {
      roles: {
        coordinator: { instructions: null },
        developer: { thinking: null },
      },
      presets: {
        ' fast ': {
          developer: { thinking: null },
        },
        shared: {
          executor: { thinking: 'medium' },
        },
        toString: {
          maxExecutors: 2,
        },
      },
    })

    const { config, issues } = loadConfig(workspace.repo, true)

    expect(issues).toEqual([])
    expect(config.preset).toBe('fast')
    expect(config.roles.coordinator).toEqual({ maxTurns: 100 })
    expect(Object.hasOwn(config.roles.coordinator, 'instructions')).toBe(false)
    expect(config.roles.developer).toEqual({ maxTurns: 100, model: 'openai/gpt', instructions: 'base dev' })
    expect(Object.hasOwn(config.roles.developer, 'thinking')).toBe(false)
    expect(config.presets).toEqual({
      fast: {
        maxExecutors: 5,
        developer: { model: 'openai/mini', thinking: null, instructions: null },
      },
      shared: {
        executor: { thinking: 'medium', model: 'openai/base' },
      },
      toString: {
        maxExecutors: 2,
      },
    })

    writeJson(paths.project, { preset: null })
    const cleared = loadConfig(workspace.repo, true)
    expect(cleared.issues).toEqual([])
    expect(Object.hasOwn(cleared.config, 'preset')).toBe(false)
  })

  it('resolves effective configs across default preset, switching, clearing, nulls, and role overrides', () => {
    const paths = configPaths(workspace.repo)
    writeJson(paths.global, {
      preset: 'fast',
      maxExecutors: 3,
      roles: {
        coordinator: { instructions: 'coord base', maxTurns: 80 },
        executor: { model: 'openai/exec', thinking: 'medium', maxTurns: 90 },
        developer: { model: 'openai/dev', thinking: 'high', instructions: 'dev base', maxTurns: 70 },
        reviewer: { model: 'openai/rev', thinking: 'high', maxTurns: 40 },
      },
      presets: {
        fast: {
          maxExecutors: 6,
          developer: { model: null, thinking: null, instructions: null, maxTurns: 50 },
          reviewer: { thinking: 'low' },
        },
        deep: {
          executor: { thinking: 'xhigh' },
        },
      },
    })

    const { config: base } = loadConfig(workspace.repo, true)
    const snapshot = structuredClone(base)

    expect(activePresetName(base)).toBe('fast')
    expect(activePresetName(base, { activePreset: 'deep' })).toBe('deep')
    expect(activePresetName(base, { activePreset: null })).toBeUndefined()
    expect(activePresetName(base, { activePreset: 'missing' })).toBeUndefined()
    expect(hasRoleOverrides()).toBe(false)
    expect(hasRoleOverrides({ roleOverrides: { developer: {} } })).toBe(false)
    expect(hasRoleOverrides({ roleOverrides: { developer: { model: null } } })).toBe(true)
    expect(hasRoleOverrides({ roleOverrides: { reviewer: { thinking: 'low' } } })).toBe(true)
    expect(unknownPresetMessage(defaultConfig, 'fast')).toBe("Unknown preset 'fast'. No presets are configured.")
    expect(unknownPresetMessage(base, 'slow')).toBe("Unknown preset 'slow'. Available presets: fast, deep.")

    const defaultEffective = resolveEffectiveConfig(base)
    expect(defaultEffective.maxExecutors).toBe(6)
    expect(defaultEffective.roles.coordinator).toEqual({ instructions: 'coord base', maxTurns: 80 })
    expect(defaultEffective.roles.executor).toEqual({ model: 'openai/exec', thinking: 'medium', maxTurns: 90 })
    expect(defaultEffective.roles.developer).toEqual({ maxTurns: 50 })
    expect(Object.hasOwn(defaultEffective.roles.developer, 'model')).toBe(false)
    expect(Object.hasOwn(defaultEffective.roles.developer, 'thinking')).toBe(false)
    expect(Object.hasOwn(defaultEffective.roles.developer, 'instructions')).toBe(false)
    expect(defaultEffective.roles.reviewer).toEqual({ model: 'openai/rev', thinking: 'low', maxTurns: 40 })

    const switched = resolveEffectiveConfig(base, {
      activePreset: 'deep',
      roleOverrides: {
        executor: { model: null },
        developer: { thinking: 'off', model: 'anthropic/sonnet' },
      },
    })
    expect(switched.maxExecutors).toBe(3)
    expect(switched.roles.executor).toEqual({ thinking: 'xhigh', maxTurns: 90 })
    expect(Object.hasOwn(switched.roles.executor, 'model')).toBe(false)
    expect(switched.roles.developer).toEqual({
      model: 'anthropic/sonnet',
      thinking: 'off',
      instructions: 'dev base',
      maxTurns: 70,
    })

    const cleared = resolveEffectiveConfig(base, { activePreset: null })
    expect(cleared).toEqual(base)
    expect(base).toEqual(snapshot)

    expect(() => resolveEffectiveConfig(base, { activePreset: 'missing' })).toThrow(
      "Unknown preset 'missing'. Available presets: fast, deep.",
    )
  })

  it('stores optional baseConfig and presetState without adding undefined keys', () => {
    const bare = emptyState(defaultConfig)
    expect(Object.hasOwn(bare, 'baseConfig')).toBe(false)
    expect(Object.hasOwn(bare, 'presetState')).toBe(false)

    const store = join(workspace.root, 'store')
    const presetState = { activePreset: null, roleOverrides: { developer: { thinking: 'low' as const } } }
    initStore(store, defaultConfig, defaultConfig, presetState)
    expect(readState(store)).toEqual({
      seq: 0,
      paused: false,
      tasks: {},
      unlocks: {},
      config: defaultConfig,
      baseConfig: defaultConfig,
      presetState,
    })
  })

  it('loads the shipped example config and resolves its presets', () => {
    const example: unknown = JSON.parse(readFileSync(new URL('../config/config.example.json', import.meta.url), 'utf8'))
    writeJson(configPaths(workspace.repo).project, example)

    const { config, issues } = loadConfig(workspace.repo, true)

    expect(issues).toEqual([])
    expect(activePresetName(config)).toBe('default')
    expect(resolveEffectiveConfig(config)).toMatchObject({
      maxExecutors: 3,
      roles: {
        executor: { model: 'deepseek/deepseek-v4-pro', thinking: 'high', maxTurns: 100 },
        developer: { model: 'openai-codex/gpt-6.1-sol', maxTurns: 100 },
        reviewer: { model: 'anthropic/claude-opus-5-5', thinking: 'high', maxTurns: 40 },
      },
    })
    expect(resolveEffectiveConfig(config, { activePreset: 'sensitive' })).toMatchObject({
      maxExecutors: 1,
      roles: {
        executor: { model: 'anthropic/claude-opus-5-5', thinking: 'high', maxTurns: 100 },
        developer: { model: 'anthropic/claude-opus-5-5', thinking: 'high', maxTurns: 100 },
        reviewer: { model: 'openai-codex/gpt-6.1-sol', thinking: 'high', maxTurns: 40 },
      },
    })
    expect(resolveEffectiveConfig(config, { activePreset: null }).roles.executor.model).toBeUndefined()
  })

  it('publishes the schema the config is validated with', () => {
    const published: unknown = JSON.parse(
      readFileSync(new URL('../schemas/config.schema.json', import.meta.url), 'utf8'),
    )

    expect(published).toEqual(buildJsonSchema())
  })
})
