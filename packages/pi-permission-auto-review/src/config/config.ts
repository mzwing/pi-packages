import { toJsonSchema } from '@valibot/to-json-schema'
import * as v from 'valibot'

export const extensionId = 'pi-permission-auto-review'
export const codexProvider = 'openai-codex'
export const codexAutoReviewModel = 'codex-auto-review'
const maxTimeoutMs = 300_000
export const configSchemaUrl =
  'https://raw.githubusercontent.com/mzwing/pi-packages/master/packages/pi-permission-auto-review/schemas/config.schema.json'

export const presetNames = ['codex', 'claude-code'] as const
export const reasoningLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export const followUpReviewModes = ['auto', 'always', 'off'] as const
/** Claude Code's own `autoMode` keys, so a block copied from its settings pastes in */
export const ruleLists = ['environment', 'allow', 'soft_deny', 'hard_deny'] as const
/** Stands for the preset's built-in entries of a rule list, spliced in where it appears */
export const defaultsEntry = '$defaults'

export type PresetName = (typeof presetNames)[number]
export type ReasoningLevel = (typeof reasoningLevels)[number]
export type RuleListName = (typeof ruleLists)[number]

export const presetDefaults: Readonly<
  Record<PresetName, { provider: string; model: string; reasoning: ReasoningLevel }>
> = {
  codex: { provider: codexProvider, model: codexAutoReviewModel, reasoning: 'low' },
  // Used by the second pass alone, at Sonnet's own default effort
  'claude-code': { provider: 'anthropic', model: 'claude-sonnet-5', reasoning: 'high' },
}

const nonBlankSchema = v.pipe(v.string(), v.trim(), v.minLength(1))
const timeoutSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(maxTimeoutMs))
const maxRetriesSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(20))
const rulesSchema = v.array(nonBlankSchema)
const builtInRulesSchema = v.optional(rulesSchema, () => [defaultsEntry])

const fileSchema = v.strictObject({
  $schema: v.optional(v.pipe(v.string(), v.minLength(1))),
  preset: v.optional(v.picklist(presetNames)),
  provider: v.optional(nonBlankSchema),
  model: v.optional(nonBlankSchema),
  reasoning: v.optional(v.picklist(reasoningLevels)),
  timeoutMs: v.optional(timeoutSchema),
  maxRetries: v.optional(maxRetriesSchema),
  attemptTimeoutMs: v.optional(timeoutSchema),
  followUpReviews: v.optional(v.picklist(followUpReviewModes)),
  autoMode: v.optional(
    v.strictObject({
      environment: v.optional(rulesSchema),
      allow: v.optional(rulesSchema),
      soft_deny: v.optional(rulesSchema),
      hard_deny: v.optional(rulesSchema),
    }),
  ),
})

const configSchema = v.pipe(
  v.strictObject({
    ...fileSchema.entries,
    preset: v.optional(v.picklist(presetNames), 'codex'),
    timeoutMs: v.optional(timeoutSchema, 90_000),
    maxRetries: v.optional(maxRetriesSchema, 2),
    followUpReviews: v.optional(v.picklist(followUpReviewModes), 'auto'),
    autoMode: v.optional(
      v.strictObject({
        environment: builtInRulesSchema,
        allow: builtInRulesSchema,
        soft_deny: builtInRulesSchema,
        hard_deny: builtInRulesSchema,
      }),
      {},
    ),
  }),
  // The published JSON Schema stops before this step, so these fields list no default there
  v.transform(config => ({
    ...config,
    provider: config.provider ?? presetDefaults[config.preset].provider,
    model: config.model ?? presetDefaults[config.preset].model,
    reasoning: config.reasoning ?? presetDefaults[config.preset].reasoning,
  })),
)

// `isolatedDeclarations` cannot emit a `v.InferOutput` of a private schema; `defaultConfig` keeps the two in step
export interface AutoReviewConfig {
  $schema?: string | undefined
  preset: PresetName
  provider: string
  model: string
  reasoning: ReasoningLevel
  timeoutMs: number
  maxRetries: number
  attemptTimeoutMs?: number | undefined
  followUpReviews: (typeof followUpReviewModes)[number]
  /** Each list still holds `defaultsEntry` where the preset's built-in entries belong */
  autoMode: Record<RuleListName, string[]>
}

export type AutoReviewConfigFile = {
  [K in Exclude<keyof AutoReviewConfig, 'autoMode'>]?: AutoReviewConfig[K] | undefined
} & { autoMode?: { [L in RuleListName]?: string[] | undefined } | undefined }

export const defaultConfig: AutoReviewConfig = v.parse(configSchema, {})

export type ParseResult<T> = { ok: true; config: T } | { ok: false; issue: string }

function formatIssues(issues: v.BaseIssue<unknown>[]): string {
  return issues.map(issue => `${v.getDotPath(issue) ?? '(root)'}: ${issue.message}`).join('; ')
}

export function validateConfigFile(value: unknown): ParseResult<AutoReviewConfigFile> {
  const parsed = v.safeParse(fileSchema, value)

  return parsed.success ? { ok: true, config: parsed.output } : { ok: false, issue: formatIssues(parsed.issues) }
}

export function parseConfigFile(source: string): ParseResult<AutoReviewConfigFile> {
  let value: unknown
  try {
    value = JSON.parse(source)
  } catch (error) {
    return { ok: false, issue: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` }
  }

  return validateConfigFile(value)
}

/** Project fields override global ones, and a project rule list the global list of its name */
export function mergeConfig(global: AutoReviewConfigFile, project: AutoReviewConfigFile): AutoReviewConfig {
  return v.parse(configSchema, { ...global, ...project, autoMode: { ...global.autoMode, ...project.autoMode } })
}

export function buildJsonSchema(): Record<string, unknown> {
  const { $schema, ...schema } = toJsonSchema(configSchema, {
    target: 'draft-2020-12',
    typeMode: 'input',
    ignoreActions: ['trim'],
  })

  return { $schema, $id: configSchemaUrl, ...schema }
}
