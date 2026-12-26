import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CONFIG_DIR_NAME, getAgentDir } from '@earendil-works/pi-coding-agent'
import { toJsonSchema } from '@valibot/to-json-schema'
import * as v from 'valibot'

export const extensionId = 'pi-task-governor'
const configSchemaUrl =
  'https://raw.githubusercontent.com/mzwing/pi-packages/master/packages/pi-task-governor/schemas/config.schema.json'

export const workerRoles = ['executor', 'developer', 'reviewer'] as const
export const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export const reservedPresetNames = ['list', 'show', 'switch', 'clear', 'reset', 'role'] as const
const envProviders = ['auto', 'direnv', 'flake', 'none'] as const
const reservedPresetNameSet: ReadonlySet<string> = new Set(reservedPresetNames)

function isAsciiLetter(char: string): boolean {
  return (char >= 'A' && char <= 'Z') || (char >= 'a' && char <= 'z')
}

function isAsciiDigit(char: string): boolean {
  return char >= '0' && char <= '9'
}

export function isValidPresetName(name: string): boolean {
  const first = name[0]
  if (first === undefined || reservedPresetNameSet.has(name.toLowerCase()) || !isAsciiLetter(first)) {
    return false
  }
  for (let index = 1; index < name.length; index += 1) {
    const char = name[index]!
    if (!isAsciiLetter(char) && !isAsciiDigit(char) && char !== '-' && char !== '_') {
      return false
    }
  }

  return true
}

export function isValidModelSelector(value: string): boolean {
  const slash = value.indexOf('/')
  if (slash <= 0 || slash >= value.length - 1) {
    return false
  }
  if (value.includes(' ') || value.includes('\t') || value.includes('\n') || value.includes('\r')) {
    return false
  }
  const provider = value.slice(0, slash)
  const id = value.slice(slash + 1)

  return provider.length > 0 && provider === provider.trim() && id.length > 0 && id === id.trim()
}

const nonBlankSchema = v.pipe(v.string(), v.trim(), v.minLength(1))
const modelSchema = v.pipe(v.string(), v.trim(), v.minLength(3), v.check(isValidModelSelector, 'Expected provider/id'))
const presetNameSchema = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1),
  v.notValues([...reservedPresetNames]),
  v.check(isValidPresetName, 'Preset name must start with a letter and use only letters, digits, - or _'),
)
const maxExecutorsSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(1))
// At its limit a coordinator is reminded to hand off, an executor hands off, and a developer or reviewer must finish
const turnsSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(2))

const coordinatorSchema = v.strictObject({
  instructions: v.optional(v.nullable(nonBlankSchema)),
  maxTurns: v.optional(turnsSchema),
})

const presetRoleSchema = v.strictObject({
  instructions: v.optional(v.nullable(nonBlankSchema)),
  maxTurns: v.optional(turnsSchema),
  model: v.optional(v.nullable(modelSchema)),
  thinking: v.optional(v.nullable(v.picklist(thinkingLevels))),
})

const presetSchema = v.strictObject({
  maxExecutors: v.optional(maxExecutorsSchema),
  executor: v.optional(presetRoleSchema),
  developer: v.optional(presetRoleSchema),
  reviewer: v.optional(presetRoleSchema),
})

const envSchema = v.strictObject({
  provider: v.optional(v.picklist(envProviders)),
  setup: v.optional(v.array(nonBlankSchema)),
})

const checkSchema = v.strictObject({
  statement: nonBlankSchema,
  check: nonBlankSchema,
})

const fileSchema = v.strictObject({
  $schema: v.optional(v.pipe(v.string(), v.minLength(1))),
  workspaceRoot: v.optional(nonBlankSchema),
  maxExecutors: v.optional(maxExecutorsSchema),
  defaultBookmark: v.optional(nonBlankSchema),
  preset: v.optional(v.nullable(presetNameSchema)),
  roles: v.optional(
    v.strictObject({
      coordinator: v.optional(coordinatorSchema),
      executor: v.optional(presetRoleSchema),
      developer: v.optional(presetRoleSchema),
      reviewer: v.optional(presetRoleSchema),
    }),
  ),
  presets: v.optional(v.record(presetNameSchema, presetSchema)),
  env: v.optional(envSchema),
  globalChecks: v.optional(v.array(checkSchema)),
})

const nullToUndefined = v.transform((value: string | null) => value ?? undefined)
const nullableNonBlankOutputSchema = v.pipe(v.nullable(nonBlankSchema), nullToUndefined)
const nullableModelOutputSchema = v.pipe(v.nullable(modelSchema), nullToUndefined)
const nullableThinkingOutputSchema = v.pipe(
  v.nullable(v.picklist(thinkingLevels)),
  v.transform(value => value ?? undefined),
)

const configRoleEntries = {
  instructions: v.optional(nullableNonBlankOutputSchema),
  model: v.optional(nullableModelOutputSchema),
  thinking: v.optional(nullableThinkingOutputSchema),
}

const configSchema = v.strictObject({
  ...fileSchema.entries,
  maxExecutors: v.optional(maxExecutorsSchema, 3),
  defaultBookmark: v.optional(nonBlankSchema, 'main'),
  preset: v.optional(v.pipe(v.nullable(presetNameSchema), nullToUndefined)),
  roles: v.optional(
    v.strictObject({
      coordinator: v.optional(
        v.strictObject({
          instructions: v.optional(nullableNonBlankOutputSchema),
          maxTurns: v.optional(turnsSchema, 100),
        }),
        {},
      ),
      executor: v.optional(v.strictObject({ ...configRoleEntries, maxTurns: v.optional(turnsSchema, 100) }), {}),
      developer: v.optional(v.strictObject({ ...configRoleEntries, maxTurns: v.optional(turnsSchema, 100) }), {}),
      reviewer: v.optional(v.strictObject({ ...configRoleEntries, maxTurns: v.optional(turnsSchema, 40) }), {}),
    }),
    {},
  ),
  presets: v.optional(v.record(presetNameSchema, presetSchema), {}),
  env: v.optional(
    v.strictObject({
      provider: v.optional(v.picklist(envProviders), 'auto'),
      setup: v.optional(v.array(nonBlankSchema), []),
    }),
    {},
  ),
  globalChecks: v.optional(v.array(checkSchema), []),
})

type ConfigFile = v.InferOutput<typeof fileSchema>

export type WorkerRole = (typeof workerRoles)[number]
export type ThinkingLevel = (typeof thinkingLevels)[number]
export type EnvProvider = (typeof envProviders)[number]

interface CoordinatorConfig {
  /** Added to the role's built-in instructions in its system prompt */
  instructions?: string | undefined
  maxTurns: number
}

export interface RoleConfig extends CoordinatorConfig {
  model?: string | undefined
  thinking?: ThinkingLevel | undefined
}

interface PresetRoleConfig {
  instructions?: string | null | undefined
  maxTurns?: number | undefined
  model?: string | null | undefined
  thinking?: ThinkingLevel | null | undefined
}

interface PresetConfig {
  maxExecutors?: number | undefined
  executor?: PresetRoleConfig | undefined
  developer?: PresetRoleConfig | undefined
  reviewer?: PresetRoleConfig | undefined
}

export interface RoleOverride {
  model?: string | null | undefined
  thinking?: ThinkingLevel | null | undefined
}

export interface RuntimePresetState {
  activePreset?: string | null | undefined
  roleOverrides?: Partial<Record<WorkerRole, RoleOverride>> | undefined
}

// `isolatedDeclarations` cannot emit a `v.InferOutput` of a private schema; `defaultConfig` keeps the two in step
export interface GovernorConfig {
  $schema?: string | undefined
  /** Where task workspaces go; defaults to `<repo>.tasks` beside the repository */
  workspaceRoot?: string | undefined
  maxExecutors: number
  defaultBookmark: string
  preset?: string | undefined
  roles: {
    coordinator: CoordinatorConfig
    executor: RoleConfig
    developer: RoleConfig
    reviewer: RoleConfig
  }
  presets: Record<string, PresetConfig>
  env: { provider: EnvProvider; setup: string[] }
  globalChecks: { statement: string; check: string }[]
}

export const defaultConfig: GovernorConfig = v.parse(configSchema, {})

export interface LoadedConfig {
  config: GovernorConfig
  issues: string[]
}

// Defined here so scripts/generate-schema.ts can load config.ts under Node without rewriting `.js` imports
export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function omitUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T
}

function mergePresets(
  globalPresets: Record<string, PresetConfig> | undefined,
  projectPresets: Record<string, PresetConfig> | undefined,
): Record<string, PresetConfig> {
  const names = new Set([...Object.keys(globalPresets ?? {}), ...Object.keys(projectPresets ?? {})])
  const merged: Record<string, PresetConfig> = {}
  for (const name of names) {
    const globalPreset =
      globalPresets !== undefined && Object.hasOwn(globalPresets, name) ? globalPresets[name] : undefined
    const projectPreset =
      projectPresets !== undefined && Object.hasOwn(projectPresets, name) ? projectPresets[name] : undefined
    const maxExecutors = projectPreset?.maxExecutors ?? globalPreset?.maxExecutors
    const preset: PresetConfig = {
      ...(maxExecutors === undefined ? {} : { maxExecutors }),
    }
    for (const role of workerRoles) {
      const globalRole = globalPreset?.[role]
      const projectRole = projectPreset?.[role]
      if (globalRole !== undefined || projectRole !== undefined) {
        // Explicit `null` values stay in the merged preset so activation can clear inherited base fields
        preset[role] = { ...globalRole, ...projectRole }
      }
    }
    merged[name] = preset
  }

  return merged
}

function applyNullableField<T>(base: T | undefined, patch: T | null | undefined): T | undefined {
  return patch === undefined ? base : (patch ?? undefined)
}

export function activePresetName(baseConfig: GovernorConfig, presetState?: RuntimePresetState): string | undefined {
  if (presetState?.activePreset === null) {
    return undefined
  }
  const name = presetState?.activePreset ?? baseConfig.preset

  return name !== undefined && Object.hasOwn(baseConfig.presets, name) ? name : undefined
}

export function hasRoleOverrides(presetState?: RuntimePresetState): boolean {
  return workerRoles.some(role => {
    const override = presetState?.roleOverrides?.[role]

    return override?.model !== undefined || override?.thinking !== undefined
  })
}

export function unknownPresetMessage(baseConfig: GovernorConfig, name: string): string {
  const available = Object.keys(baseConfig.presets)

  return available.length === 0
    ? `Unknown preset '${name}'. No presets are configured.`
    : `Unknown preset '${name}'. Available presets: ${available.join(', ')}.`
}

function resolveWorkerRole(
  base: RoleConfig,
  presetRole: PresetRoleConfig | undefined,
  override: RoleOverride | undefined,
): RoleConfig {
  const instructions = applyNullableField(base.instructions, presetRole?.instructions)
  const maxTurns = presetRole?.maxTurns ?? base.maxTurns
  const model = applyNullableField(applyNullableField(base.model, presetRole?.model), override?.model)
  const thinking = applyNullableField(applyNullableField(base.thinking, presetRole?.thinking), override?.thinking)

  return {
    maxTurns,
    ...(instructions === undefined ? {} : { instructions }),
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking }),
  }
}

export function resolveEffectiveConfig(baseConfig: GovernorConfig, presetState?: RuntimePresetState): GovernorConfig {
  if (typeof presetState?.activePreset === 'string' && !Object.hasOwn(baseConfig.presets, presetState.activePreset)) {
    throw new Error(unknownPresetMessage(baseConfig, presetState.activePreset))
  }
  const presetName = activePresetName(baseConfig, presetState)
  const preset = presetName === undefined ? undefined : baseConfig.presets[presetName]

  return {
    ...baseConfig,
    maxExecutors: preset?.maxExecutors ?? baseConfig.maxExecutors,
    roles: {
      coordinator: { ...baseConfig.roles.coordinator },
      executor: resolveWorkerRole(baseConfig.roles.executor, preset?.executor, presetState?.roleOverrides?.executor),
      developer: resolveWorkerRole(
        baseConfig.roles.developer,
        preset?.developer,
        presetState?.roleOverrides?.developer,
      ),
      reviewer: resolveWorkerRole(baseConfig.roles.reviewer, preset?.reviewer, presetState?.roleOverrides?.reviewer),
    },
  }
}

function readScope(path: string, issues: string[]): ConfigFile | undefined {
  let source: string
  try {
    source = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {}
    }
    issues.push(`${path}: ${describeError(error)}`)

    return undefined
  }
  let value: unknown
  try {
    value = JSON.parse(source)
  } catch (error) {
    issues.push(`${path}: invalid JSON: ${describeError(error)}`)

    return undefined
  }
  const parsed = v.safeParse(fileSchema, value)
  if (!parsed.success) {
    const details = parsed.issues.map(issue => `${v.getDotPath(issue) ?? '(root)'}: ${issue.message}`)
    issues.push(`${path}: ${details.join('; ')}`)

    return undefined
  }

  return parsed.output
}

export function configPaths(repoRoot: string): { global: string; project: string } {
  return {
    global: join(getAgentDir(), 'extensions', extensionId, 'config.json'),
    project: join(repoRoot, CONFIG_DIR_NAME, 'extensions', extensionId, 'config.json'),
  }
}

/**
 * Project fields override global ones, role by role and preset by preset. An untrusted project's file is left unread,
 * and an unusable scope leaves the defaults in force rather than half a config
 */
export function loadConfig(repoRoot: string, projectTrusted: boolean): LoadedConfig {
  const paths = configPaths(repoRoot)
  const issues: string[] = []
  const global = readScope(paths.global, issues)
  const project = projectTrusted ? readScope(paths.project, issues) : {}
  if (global === undefined || project === undefined) {
    return { config: defaultConfig, issues }
  }
  const preset = Object.hasOwn(project, 'preset') ? (project.preset ?? undefined) : (global.preset ?? undefined)
  const merged = {
    ...global,
    ...project,
    roles: {
      coordinator: { ...global.roles?.coordinator, ...project.roles?.coordinator },
      executor: { ...global.roles?.executor, ...project.roles?.executor },
      developer: { ...global.roles?.developer, ...project.roles?.developer },
      reviewer: { ...global.roles?.reviewer, ...project.roles?.reviewer },
    },
    presets: mergePresets(global.presets, project.presets),
    env: { ...global.env, ...project.env },
  }
  if (preset === undefined) {
    delete merged.preset
  } else {
    merged.preset = preset
  }
  const parsed = v.parse(configSchema, merged)
  const config: GovernorConfig = {
    ...parsed,
    roles: {
      coordinator: omitUndefined(parsed.roles.coordinator),
      executor: omitUndefined(parsed.roles.executor),
      developer: omitUndefined(parsed.roles.developer),
      reviewer: omitUndefined(parsed.roles.reviewer),
    },
  }
  if (config.preset !== undefined && !Object.hasOwn(config.presets, config.preset)) {
    const presetSourcePath = Object.hasOwn(project, 'preset') ? paths.project : paths.global
    issues.push(`${presetSourcePath}: preset: unknown preset '${config.preset}'`)

    return { config: defaultConfig, issues }
  }

  return { config, issues }
}

export function buildJsonSchema(): Record<string, unknown> {
  const { $schema, ...schema } = toJsonSchema(configSchema, {
    target: 'draft-2020-12',
    typeMode: 'input',
    ignoreActions: ['trim', 'check'],
  })

  return { $schema, $id: configSchemaUrl, ...schema }
}
