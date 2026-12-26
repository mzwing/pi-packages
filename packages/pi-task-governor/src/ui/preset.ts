import type {
  GovernorConfig,
  RoleConfig,
  RoleOverride,
  RuntimePresetState,
  ThinkingLevel,
  WorkerRole,
} from '../config.js'
import type { Runtime } from '../sessions/runtime.js'
import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent'
import {
  activePresetName,
  hasRoleOverrides,
  isValidModelSelector,
  loadConfig,
  reservedPresetNames,
  resolveEffectiveConfig,
  thinkingLevels,
  unknownPresetMessage,
  workerRoles,
} from '../config.js'
import { requireRole } from '../sessions/runtime.js'
import { findRepoRoot, readState, updateState } from '../tasks/store.js'

export const governorSubcommands: readonly string[] = ['coordinate', 'preset', 'pause', 'resume', 'unlock', 'handoff']

const workerRoleSet: ReadonlySet<string> = new Set(workerRoles)
const thinkingLevelSet: ReadonlySet<string> = new Set(thinkingLevels)
const presetUsage =
  'Usage: /governor preset [show | list | clear | reset | switch <name> | <name> | role <executor|developer|reviewer> ...]'
const roleUsage = `Usage: /governor preset role <${workerRoles.join('|')}> [clear | reset | model <provider/id|default> | thinking <level|default> | <provider/id>[:<level|default>] [<level|default>]]`

export interface PresetController {
  runtime: () => Runtime | undefined
  pending: () => RuntimePresetState | undefined
  setPending: (next: RuntimePresetState | undefined) => void
  changed: () => void
}

interface PresetSnapshot {
  baseConfig: GovernorConfig
  presetState: RuntimePresetState | undefined
  effective: GovernorConfig
  diskIssues: string[]
  missingPendingPreset: string | undefined
}

export function splitWords(text: string): string[] {
  const words: string[] = []
  let index = 0
  while (index < text.length) {
    while (index < text.length && text[index]!.trim() === '') {
      index += 1
    }
    const start = index
    while (index < text.length && text[index]!.trim() !== '') {
      index += 1
    }
    if (index > start) {
      words.push(text.slice(start, index))
    }
  }

  return words
}

function isWorkerRole(value: string): value is WorkerRole {
  return workerRoleSet.has(value)
}

function isThinkingLevel(value: string): value is ThinkingLevel {
  return thinkingLevelSet.has(value)
}

function requireKnownPreset(baseConfig: GovernorConfig, name: string): void {
  if (!Object.hasOwn(baseConfig.presets, name)) {
    throw new Error(unknownPresetMessage(baseConfig, name))
  }
}

function roleHasOverride(presetState: RuntimePresetState | undefined, role: WorkerRole): boolean {
  const override = presetState?.roleOverrides?.[role]

  return override?.model !== undefined || override?.thinking !== undefined
}

function withRoleOverride(
  presetState: RuntimePresetState | undefined,
  role: WorkerRole,
  patch: RoleOverride,
): RuntimePresetState {
  const merged: RoleOverride = {
    ...presetState?.roleOverrides?.[role],
    ...(patch.model === undefined ? {} : { model: patch.model }),
    ...(patch.thinking === undefined ? {} : { thinking: patch.thinking }),
  }
  const activePreset = presetState?.activePreset

  return {
    ...(activePreset === undefined ? {} : { activePreset }),
    roleOverrides: {
      ...presetState?.roleOverrides,
      [role]: merged,
    },
  }
}

function withoutRoleOverride(
  presetState: RuntimePresetState | undefined,
  role: WorkerRole,
): RuntimePresetState | undefined {
  const remaining: Partial<Record<WorkerRole, RoleOverride>> = { ...presetState?.roleOverrides }
  delete remaining[role]
  const hasRemaining = Object.keys(remaining).length > 0
  const activePreset = presetState?.activePreset
  if (activePreset === undefined && !hasRemaining) {
    return undefined
  }

  return {
    ...(activePreset === undefined ? {} : { activePreset }),
    ...(hasRemaining ? { roleOverrides: remaining } : {}),
  }
}

function withoutAllOverrides(presetState: RuntimePresetState | undefined): RuntimePresetState | undefined {
  const activePreset = presetState?.activePreset

  return activePreset === undefined ? undefined : { activePreset }
}

function loadValidBaseConfig(repoRoot: string, projectTrusted: boolean): GovernorConfig {
  const { config, issues } = loadConfig(repoRoot, projectTrusted)
  if (issues.length > 0) {
    throw new Error(`Fix the config first:\n${issues.join('\n')}`)
  }

  return config
}

function readSnapshot(ctx: ExtensionCommandContext, controller: PresetController): PresetSnapshot {
  const runtime = controller.runtime()
  if (runtime !== undefined) {
    const state = readState(runtime.store)
    const loaded = loadConfig(runtime.repoRoot, ctx.isProjectTrusted())

    return {
      baseConfig: state.baseConfig ?? state.config,
      presetState: state.presetState,
      effective: state.config,
      diskIssues: loaded.issues,
      missingPendingPreset: undefined,
    }
  }
  const repoRoot = findRepoRoot(ctx.cwd) ?? ctx.cwd
  const loaded = loadConfig(repoRoot, ctx.isProjectTrusted())
  const pending = controller.pending()
  const missingPendingPreset =
    typeof pending?.activePreset === 'string' && !Object.hasOwn(loaded.config.presets, pending.activePreset)
      ? pending.activePreset
      : undefined
  const safePending =
    missingPendingPreset === undefined
      ? pending
      : pending?.roleOverrides === undefined
        ? undefined
        : { roleOverrides: pending.roleOverrides }

  return {
    baseConfig: loaded.config,
    presetState: safePending,
    effective: resolveEffectiveConfig(loaded.config, safePending),
    diskIssues: loaded.issues,
    missingPendingPreset,
  }
}

function formatRoleBrief(roleConfig: RoleConfig): string {
  return `${roleConfig.model ?? 'session model'} · ${roleConfig.thinking ?? 'model default'}`
}

function summarizePreset(baseConfig: GovernorConfig, name: string): string {
  const preset = baseConfig.presets[name]!
  const preview = resolveEffectiveConfig(baseConfig, { activePreset: name })
  const parts: string[] = []
  if (preset.maxExecutors !== undefined) {
    parts.push(`max ${preset.maxExecutors}`)
  }
  for (const role of workerRoles) {
    if (preset[role] !== undefined) {
      parts.push(`${role}: ${formatRoleBrief(preview.roles[role])}`)
    }
  }

  return parts.length === 0 ? 'base roles' : parts.join(', ')
}

function activeLabel(baseConfig: GovernorConfig, presetState: RuntimePresetState | undefined): string {
  const name = activePresetName(baseConfig, presetState)
  const modified = hasRoleOverrides(presetState)
  if (name !== undefined) {
    return modified ? `${name}, modified` : name
  }

  return modified ? 'base roles, modified' : 'base roles'
}

function formatSummary(snapshot: PresetSnapshot, governed: boolean): string {
  const { baseConfig, presetState, effective, diskIssues, missingPendingPreset } = snapshot
  const activeName = activePresetName(baseConfig, presetState)
  const presetNames = Object.keys(baseConfig.presets)
  const defaultSuffix = baseConfig.preset === undefined ? '' : ` (default: ${baseConfig.preset})`
  const lines = [
    `Active preset: ${activeLabel(baseConfig, presetState)}${defaultSuffix}`,
    `Presets: ${presetNames.length === 0 ? 'none' : presetNames.map(name => (name === activeName ? `${name} (active)` : name)).join(', ')}`,
    `Effective maxExecutors: ${effective.maxExecutors}`,
    ...workerRoles.map(role => {
      const roleConfig = effective.roles[role]
      const tag = roleHasOverride(presetState, role) ? ' [override]' : ''

      return `${role}: ${formatRoleBrief(roleConfig)} · maxTurns ${roleConfig.maxTurns}${tag}`
    }),
  ]
  if (!governed) {
    lines.push('(Not governed yet; changes apply on /governor coordinate.)')
  }
  if (missingPendingPreset !== undefined) {
    lines.push(`Pending preset '${missingPendingPreset}' is not in the current config.`)
  }
  if (diskIssues.length > 0) {
    lines.push(
      `${governed ? 'Config issues (stored state shown):' : 'Config issues (defaults shown):'}\n${diskIssues.join('\n')}`,
    )
  }

  return lines.join('\n')
}

function ensureEditable(ctx: ExtensionCommandContext, controller: PresetController): void {
  const runtime = controller.runtime()
  if (runtime !== undefined) {
    requireRole(runtime, 'coordinator')
    loadValidBaseConfig(runtime.repoRoot, ctx.isProjectTrusted())

    return
  }
  loadValidBaseConfig(findRepoRoot(ctx.cwd) ?? ctx.cwd, ctx.isProjectTrusted())
}

function applyChange(
  ctx: ExtensionCommandContext,
  controller: PresetController,
  computeNext: (baseConfig: GovernorConfig, current: RuntimePresetState | undefined) => RuntimePresetState | undefined,
  describeMessage: (baseConfig: GovernorConfig, next: RuntimePresetState | undefined) => string,
): void {
  const runtime = controller.runtime()
  if (runtime !== undefined) {
    requireRole(runtime, 'coordinator')
    const baseConfig = loadValidBaseConfig(runtime.repoRoot, ctx.isProjectTrusted())
    const next = updateState(runtime.store, state => {
      const updated = computeNext(baseConfig, state.presetState)
      const effective = resolveEffectiveConfig(baseConfig, updated)
      state.baseConfig = baseConfig
      if (updated === undefined) {
        delete state.presetState
      } else {
        state.presetState = updated
      }
      state.config = effective

      return updated
    })
    controller.changed()
    ctx.ui.notify(describeMessage(baseConfig, next), 'info')

    return
  }
  const baseConfig = loadValidBaseConfig(findRepoRoot(ctx.cwd) ?? ctx.cwd, ctx.isProjectTrusted())
  const next = computeNext(baseConfig, controller.pending())
  resolveEffectiveConfig(baseConfig, next)
  controller.setPending(next)
  ctx.ui.notify(`${describeMessage(baseConfig, next)} (applies on /governor coordinate)`, 'info')
}

function modelChoices(ctx: ExtensionCommandContext, currentModel: string | undefined): string[] {
  const registry: { getAll: () => { provider: string; id: string }[] } | undefined = ctx.modelRegistry
  const ids = new Set<string>()
  for (const model of registry?.getAll() ?? []) {
    ids.add(`${model.provider}/${model.id}`)
  }
  if (currentModel !== undefined) {
    ids.add(currentModel)
  }

  return [...ids].sort((left, right) => left.localeCompare(right))
}

async function selectRoleModel(
  ctx: ExtensionCommandContext,
  role: WorkerRole,
  currentModel: string | undefined,
): Promise<string | null | undefined> {
  const inheritOption = 'Inherit session model (unset)'
  const customOption = 'Enter custom provider/id...'
  const models = modelChoices(ctx, currentModel)
  const choice = await ctx.ui.select(`Select model for ${role}`, [inheritOption, ...models, customOption])
  if (choice === undefined) {
    return undefined
  }
  if (choice === inheritOption) {
    return null
  }
  if (choice === customOption) {
    const raw = await ctx.ui.input(`Enter model for ${role}`, 'provider/id')
    if (raw === undefined) {
      return undefined
    }
    const trimmed = raw.trim()
    if (!isValidModelSelector(trimmed)) {
      ctx.ui.notify(`Invalid model '${trimmed}'. Expected provider/id.`, 'error')

      return undefined
    }

    return trimmed
  }

  return choice
}

async function selectRoleThinking(
  ctx: ExtensionCommandContext,
  role: WorkerRole,
): Promise<ThinkingLevel | null | undefined> {
  const defaultOption = 'Model default (unset)'
  const choice = await ctx.ui.select(`Select thinking level for ${role}`, [defaultOption, ...thinkingLevels])
  if (choice === undefined) {
    return undefined
  }
  if (choice === defaultOption) {
    return null
  }

  return isThinkingLevel(choice) ? choice : undefined
}

async function editRole(role: WorkerRole, ctx: ExtensionCommandContext, controller: PresetController): Promise<void> {
  for (;;) {
    const { presetState, effective } = readSnapshot(ctx, controller)
    const roleConfig = effective.roles[role]
    const modelOption = 'Select model...'
    const thinkingOption = 'Select thinking level...'
    const resetOption = `Reset ${role} override`
    const backOption = 'Back'
    const options = [
      modelOption,
      thinkingOption,
      ...(roleHasOverride(presetState, role) ? [resetOption] : []),
      backOption,
    ]
    const title = `Edit ${role} (${formatRoleBrief(roleConfig)}${roleHasOverride(presetState, role) ? ' [override]' : ''})`
    const choice = await ctx.ui.select(title, options)
    if (choice === undefined || choice === backOption) {
      return
    }
    if (choice === modelOption) {
      const model = await selectRoleModel(ctx, role, roleConfig.model)
      if (model !== undefined) {
        applyChange(
          ctx,
          controller,
          (_base, current) => withRoleOverride(current, role, { model }),
          () => `Set ${role} model to ${model ?? 'session model'}.`,
        )
      }
      continue
    }
    if (choice === thinkingOption) {
      const thinking = await selectRoleThinking(ctx, role)
      if (thinking !== undefined) {
        applyChange(
          ctx,
          controller,
          (_base, current) => withRoleOverride(current, role, { thinking }),
          () => `Set ${role} thinking to ${thinking ?? 'model default'}.`,
        )
      }
      continue
    }
    if (choice === resetOption) {
      applyChange(
        ctx,
        controller,
        (_base, current) => withoutRoleOverride(current, role),
        () => `Reset ${role} override.`,
      )
    }
  }
}

function resetMessage(baseConfig: GovernorConfig): string {
  return baseConfig.preset === undefined
    ? 'Reset preset state (using base roles).'
    : `Reset to configured default preset '${baseConfig.preset}'.`
}

function clearPreset(ctx: ExtensionCommandContext, controller: PresetController): void {
  applyChange(
    ctx,
    controller,
    () => ({ activePreset: null }),
    () => 'Cleared active preset and role overrides (using base roles).',
  )
}

function resetPreset(ctx: ExtensionCommandContext, controller: PresetController): void {
  applyChange(ctx, controller, () => undefined, resetMessage)
}

async function openPresetMenu(ctx: ExtensionCommandContext, controller: PresetController): Promise<void> {
  for (;;) {
    const { baseConfig, presetState, effective } = readSnapshot(ctx, controller)
    const activeName = activePresetName(baseConfig, presetState)
    const modified = hasRoleOverrides(presetState)
    const options: string[] = []
    const actions = new Map<string, () => Promise<'exit' | 'continue'>>()

    for (const name of Object.keys(baseConfig.presets)) {
      const isCleanActive = name === activeName && !modified
      const label = `Preset: ${name}${isCleanActive ? ' (active)' : ''} — ${summarizePreset(baseConfig, name)}`
      options.push(label)
      actions.set(label, async () => {
        switchPreset(name, ctx, controller)

        return 'exit'
      })
    }
    if (activeName !== undefined || modified) {
      const clearLabel = 'Clear preset & overrides (use base roles)'
      options.push(clearLabel)
      actions.set(clearLabel, async () => {
        clearPreset(ctx, controller)

        return 'exit'
      })
    }
    if (activeName !== undefined && modified) {
      const clearOverridesLabel = `Clear role overrides (keep preset '${activeName}')`
      options.push(clearOverridesLabel)
      actions.set(clearOverridesLabel, async () => {
        applyChange(
          ctx,
          controller,
          (_base, current) => withoutAllOverrides(current),
          () => `Cleared role overrides (keeping preset '${activeName}').`,
        )

        return 'exit'
      })
    }
    if (baseConfig.preset !== undefined && presetState !== undefined) {
      const resetLabel = `Reset to configured default ('${baseConfig.preset}')`
      options.push(resetLabel)
      actions.set(resetLabel, async () => {
        resetPreset(ctx, controller)

        return 'exit'
      })
    }
    for (const role of workerRoles) {
      const roleLabel = `Edit ${role}: ${formatRoleBrief(effective.roles[role])}${roleHasOverride(presetState, role) ? ' [override]' : ''}`
      options.push(roleLabel)
      actions.set(roleLabel, async () => {
        await editRole(role, ctx, controller)

        return 'continue'
      })
    }
    const doneLabel = 'Done'
    options.push(doneLabel)

    const choice = await ctx.ui.select(`Governor preset (active: ${activeLabel(baseConfig, presetState)})`, options)
    if (choice === undefined || choice === doneLabel) {
      return
    }
    const action = actions.get(choice)
    if (action !== undefined && (await action()) === 'exit') {
      return
    }
  }
}

function parseThinkingArg(value: string): ThinkingLevel | null {
  if (value === 'default') {
    return null
  }
  if (isThinkingLevel(value)) {
    return value
  }
  throw new Error(`Invalid thinking level '${value}'. Expected ${thinkingLevels.join(', ')}, or default.`)
}

function parseModelArg(value: string): string | null {
  if (value === 'default') {
    return null
  }
  if (isValidModelSelector(value)) {
    return value
  }
  throw new Error(`Invalid model '${value}'. Expected provider/id or default.`)
}

function requireValidModel(value: string): string {
  if (!isValidModelSelector(value)) {
    throw new Error(`Invalid model '${value}'. Expected provider/id.`)
  }

  return value
}

function parseRolePatch(rest: string[]): RoleOverride {
  if (rest.length > 2) {
    throw new Error(roleUsage)
  }
  const first = rest[0]!
  if (rest.length === 2) {
    return { model: requireValidModel(first), thinking: parseThinkingArg(rest[1]!) }
  }
  // Only split a trailing thinking suffix after `/`, so model ids like `openrouter/meta-llama/llama-3:free` stay intact
  const slash = first.indexOf('/')
  const colon = first.lastIndexOf(':')
  if (slash >= 0 && colon > slash) {
    const suffix = first.slice(colon + 1)
    if (suffix === 'default' || isThinkingLevel(suffix)) {
      return { model: requireValidModel(first.slice(0, colon)), thinking: suffix === 'default' ? null : suffix }
    }
  }

  return { model: requireValidModel(first) }
}

function describeRolePatch(role: WorkerRole, patch: RoleOverride): string {
  const parts: string[] = []
  if (patch.model !== undefined) {
    parts.push(`model=${patch.model ?? 'session model'}`)
  }
  if (patch.thinking !== undefined) {
    parts.push(`thinking=${patch.thinking ?? 'model default'}`)
  }

  return `Updated ${role}: ${parts.join(', ')}.`
}

function switchPreset(name: string, ctx: ExtensionCommandContext, controller: PresetController): void {
  applyChange(
    ctx,
    controller,
    base => {
      requireKnownPreset(base, name)

      return { activePreset: name }
    },
    () => `Switched to preset '${name}'.`,
  )
}

async function handleRoleCommand(
  rest: string[],
  ctx: ExtensionCommandContext,
  controller: PresetController,
): Promise<void> {
  const roleArg = rest[0]
  if (roleArg === undefined) {
    throw new Error(roleUsage)
  }
  if (!isWorkerRole(roleArg)) {
    throw new Error(`Unknown role '${roleArg}'. Expected ${workerRoles.join(', ')}.`)
  }
  const args = rest.slice(1)
  if (args.length === 0) {
    ensureEditable(ctx, controller)
    await editRole(roleArg, ctx, controller)

    return
  }
  const first = args[0]!
  if (first === 'clear' || first === 'reset') {
    if (args.length !== 1) {
      throw new Error(roleUsage)
    }
    applyChange(
      ctx,
      controller,
      (_base, current) => withoutRoleOverride(current, roleArg),
      () => `Reset ${roleArg} override.`,
    )

    return
  }
  if (first === 'thinking') {
    if (args.length !== 2) {
      throw new Error(roleUsage)
    }
    const thinking = parseThinkingArg(args[1]!)
    const patch: RoleOverride = { thinking }
    applyChange(
      ctx,
      controller,
      (_base, current) => withRoleOverride(current, roleArg, patch),
      () => describeRolePatch(roleArg, patch),
    )

    return
  }
  if (first === 'model') {
    if (args.length !== 2) {
      throw new Error(roleUsage)
    }
    const model = parseModelArg(args[1]!)
    const patch: RoleOverride = { model }
    applyChange(
      ctx,
      controller,
      (_base, current) => withRoleOverride(current, roleArg, patch),
      () => describeRolePatch(roleArg, patch),
    )

    return
  }
  const patch = parseRolePatch(args)
  applyChange(
    ctx,
    controller,
    (_base, current) => withRoleOverride(current, roleArg, patch),
    () => describeRolePatch(roleArg, patch),
  )
}

export async function handlePresetCommand(
  args: string,
  ctx: ExtensionCommandContext,
  controller: PresetController,
): Promise<void> {
  const tokens = splitWords(args)
  if (tokens.length === 0) {
    ensureEditable(ctx, controller)
    await openPresetMenu(ctx, controller)

    return
  }
  const head = tokens[0]!
  switch (head) {
    case 'show':
    case 'list':
      if (tokens.length > 1) {
        throw new Error('Usage: /governor preset [show | list]')
      }
      ctx.ui.notify(formatSummary(readSnapshot(ctx, controller), controller.runtime() !== undefined), 'info')
      return
    case 'clear':
      if (tokens.length > 1) {
        throw new Error('Usage: /governor preset clear')
      }
      clearPreset(ctx, controller)
      return
    case 'reset':
      if (tokens.length > 1) {
        throw new Error('Usage: /governor preset reset')
      }
      resetPreset(ctx, controller)
      return
    case 'switch':
      if (tokens.length !== 2) {
        throw new Error('Usage: /governor preset switch <name>')
      }
      switchPreset(tokens[1]!, ctx, controller)
      return
    case 'role':
      await handleRoleCommand(tokens.slice(1), ctx, controller)
      return
    default:
      if (tokens.length > 1) {
        throw new Error(presetUsage)
      }
      switchPreset(head, ctx, controller)
  }
}

function completionItems(
  valuePrefix: string,
  candidates: readonly string[],
  partial: string,
): { value: string; label: string }[] | null {
  const items = candidates
    .filter(candidate => candidate.startsWith(partial))
    .map(candidate => ({ value: `${valuePrefix}${candidate}`, label: candidate }))

  return items.length === 0 ? null : items
}

export function buildGovernorCompletions(
  prefix: string,
  getPresetNames: () => string[],
): { value: string; label: string }[] | null {
  const hasTrailingSpace = prefix.length > 0 && prefix[prefix.length - 1]!.trim() === ''
  const tokens = splitWords(prefix)
  if (tokens.length === 0 || (tokens.length === 1 && !hasTrailingSpace)) {
    return completionItems('', governorSubcommands, tokens[0] ?? '')
  }
  const head = tokens[0]!
  if (head === 'coordinate') {
    if ((tokens.length === 1 && hasTrailingSpace) || (tokens.length === 2 && !hasTrailingSpace)) {
      return completionItems('coordinate ', getPresetNames(), tokens[1] ?? '')
    }

    return null
  }
  if (head !== 'preset') {
    return null
  }
  if ((tokens.length === 1 && hasTrailingSpace) || (tokens.length === 2 && !hasTrailingSpace)) {
    return completionItems('preset ', [...getPresetNames(), ...reservedPresetNames], tokens[1] ?? '')
  }
  const action = tokens[1]!
  if (
    action === 'switch' &&
    ((tokens.length === 2 && hasTrailingSpace) || (tokens.length === 3 && !hasTrailingSpace))
  ) {
    return completionItems('preset switch ', getPresetNames(), tokens[2] ?? '')
  }
  if (action === 'role' && ((tokens.length === 2 && hasTrailingSpace) || (tokens.length === 3 && !hasTrailingSpace))) {
    return completionItems('preset role ', workerRoles, tokens[2] ?? '')
  }

  return null
}
