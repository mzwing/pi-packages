import type { AutoReviewConfig } from '../config/config.js'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { ModelRegistry } from '@earendil-works/pi-coding-agent'
import { codexAutoReviewModel, codexProvider } from '../config/config.js'

export type ResolveReviewModelResult =
  | { ok: true; value: Model<Api> }
  | { ok: false; category: 'provider-unresolved' | 'model-unresolved' }

const codexApi = 'openai-codex-responses'

/** `codex-auto-review` is hidden from the registry, so it is derived from another model of the Codex provider */
export function resolveReviewModel(registry: ModelRegistry, config: AutoReviewConfig): ResolveReviewModelResult {
  const provider = registry.getProvider(config.provider)
  if (provider === undefined) {
    return { ok: false, category: 'provider-unresolved' }
  }
  const registered = registry.find(config.provider, config.model)
  if (registered !== undefined) {
    return { ok: true, value: registered }
  }
  if (config.provider !== codexProvider || config.model !== codexAutoReviewModel) {
    return { ok: false, category: 'model-unresolved' }
  }

  const template =
    registry.getAll().find(model => model.provider === codexProvider && model.api === codexApi) ??
    provider.getModels().find(model => model.api === codexApi)

  return template === undefined
    ? { ok: false, category: 'model-unresolved' }
    : {
        ok: true,
        value: {
          ...template,
          id: codexAutoReviewModel,
          name: 'Codex Auto Review',
          reasoning: true,
          input: ['text'],
        },
      }
}
