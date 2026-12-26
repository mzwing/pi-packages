import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CONFIG_DIR_NAME, getAgentDir } from '@earendil-works/pi-coding-agent'
import { toJsonSchema } from '@valibot/to-json-schema'
import * as v from 'valibot'

export const extensionId = 'pi-task-governor'
const configSchemaUrl =
  'https://raw.githubusercontent.com/mzwing/pi-packages/master/packages/pi-task-governor/schemas/config.schema.json'

const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const envProviders = ['auto', 'direnv', 'flake', 'none'] as const

const nonBlankSchema = v.pipe(v.string(), v.trim(), v.minLength(1))
const maxExecutorsSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(1))
// At its limit a coordinator is reminded to hand off, an executor hands off, and a developer or reviewer must finish
const turnsSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(2))

const coordinatorSchema = v.strictObject({
  instructions: v.optional(nonBlankSchema),
  maxTurns: v.optional(turnsSchema),
})

const roleSchema = v.strictObject({
  ...coordinatorSchema.entries,
  model: v.optional(nonBlankSchema),
  thinking: v.optional(v.picklist(thinkingLevels)),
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
  roles: v.optional(
    v.strictObject({
      coordinator: v.optional(coordinatorSchema),
      executor: v.optional(roleSchema),
      developer: v.optional(roleSchema),
      reviewer: v.optional(roleSchema),
    }),
  ),
  env: v.optional(envSchema),
  globalChecks: v.optional(v.array(checkSchema)),
})

const configSchema = v.strictObject({
  ...fileSchema.entries,
  maxExecutors: v.optional(maxExecutorsSchema, 3),
  defaultBookmark: v.optional(nonBlankSchema, 'main'),
  roles: v.optional(
    v.strictObject({
      coordinator: v.optional(
        v.strictObject({ ...coordinatorSchema.entries, maxTurns: v.optional(turnsSchema, 100) }),
        {},
      ),
      executor: v.optional(v.strictObject({ ...roleSchema.entries, maxTurns: v.optional(turnsSchema, 100) }), {}),
      developer: v.optional(v.strictObject({ ...roleSchema.entries, maxTurns: v.optional(turnsSchema, 100) }), {}),
      reviewer: v.optional(v.strictObject({ ...roleSchema.entries, maxTurns: v.optional(turnsSchema, 40) }), {}),
    }),
    {},
  ),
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

export type ThinkingLevel = (typeof thinkingLevels)[number]
export type EnvProvider = (typeof envProviders)[number]

interface CoordinatorConfig {
  /** Added to the role's built-in instructions in its system prompt */
  instructions?: string | undefined
  maxTurns: number
}

interface RoleConfig extends CoordinatorConfig {
  model?: string | undefined
  thinking?: ThinkingLevel | undefined
}

// `isolatedDeclarations` cannot emit a `v.InferOutput` of a private schema; `defaultConfig` keeps the two in step
export interface GovernorConfig {
  $schema?: string | undefined
  /** Where task workspaces go; defaults to `<repo>.tasks` beside the repository */
  workspaceRoot?: string | undefined
  maxExecutors: number
  defaultBookmark: string
  roles: {
    coordinator: CoordinatorConfig
    executor: RoleConfig
    developer: RoleConfig
    reviewer: RoleConfig
  }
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
 * Project fields override global ones, role by role. An untrusted project's file is left unread, and an unusable
 * scope leaves the defaults in force rather than half a config
 */
export function loadConfig(repoRoot: string, projectTrusted: boolean): LoadedConfig {
  const paths = configPaths(repoRoot)
  const issues: string[] = []
  const global = readScope(paths.global, issues)
  const project = projectTrusted ? readScope(paths.project, issues) : {}
  if (global === undefined || project === undefined) {
    return { config: defaultConfig, issues }
  }
  const config = v.parse(configSchema, {
    ...global,
    ...project,
    roles: {
      coordinator: { ...global.roles?.coordinator, ...project.roles?.coordinator },
      executor: { ...global.roles?.executor, ...project.roles?.executor },
      developer: { ...global.roles?.developer, ...project.roles?.developer },
      reviewer: { ...global.roles?.reviewer, ...project.roles?.reviewer },
    },
    env: { ...global.env, ...project.env },
  })

  return { config, issues }
}

export function buildJsonSchema(): Record<string, unknown> {
  const { $schema, ...schema } = toJsonSchema(configSchema, {
    target: 'draft-2020-12',
    typeMode: 'input',
    ignoreActions: ['trim'],
  })

  return { $schema, $id: configSchemaUrl, ...schema }
}
