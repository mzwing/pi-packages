import type { HeaderObservation } from './detection/observe.js'
import type { Verdict } from './detection/verdict.js'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { ExtensionAPI, ModelRegistry } from '@earendil-works/pi-coding-agent'
import { existsSync } from 'node:fs'
import { configPaths, defaultConfig, extensionId, loadConfig } from './config.js'
import { createIdentityResolver } from './detection/identity.js'
import { observeHeaders, observeSentEffort, observeTurn } from './detection/observe.js'
import { isSubstitution, judgeTurn } from './detection/verdict.js'
import {
  renderAlert,
  renderConfig,
  renderDetail,
  renderReport,
  renderStatus,
  renderWaitingStatus,
} from './ui/render.js'

const commandName = 'codex-downgrade'
const maxVerdictHistory = 50

/** A `null` entry marks the level unsupported: Pi substitutes one of its own, so there is nothing to compare */
function expectedEffort(registry: ModelRegistry, message: AssistantMessage): string | undefined {
  if (message.thinkingLevel === undefined) {
    return undefined
  }
  const mapped = registry.find(message.provider, message.model)?.thinkingLevelMap?.[message.thinkingLevel]

  return mapped === null ? undefined : (mapped ?? message.thinkingLevel)
}

export default function codexDowngradeDetector(pi: ExtensionAPI): void {
  let config = defaultConfig
  let identify = createIdentityResolver({}, [])
  let verdicts: Verdict[] = []
  let pendingHeaders: HeaderObservation | undefined
  let pendingEffort: string | undefined
  const notified = new Set<string>()

  function reset(): void {
    verdicts = []
    pendingHeaders = undefined
    pendingEffort = undefined
    notified.clear()
  }

  function watches(provider: string): boolean {
    return config.providers.length === 0 || config.providers.includes(provider)
  }

  pi.on('session_start', (_event, ctx) => {
    reset()
    const projectTrusted = ctx.isProjectTrusted()
    const paths = configPaths(ctx.cwd)
    if (!projectTrusted && existsSync(paths.project)) {
      console.warn(`[${extensionId}] ${paths.project} is ignored until Pi trusts this project`)
    }
    const loaded = loadConfig(ctx.cwd, projectTrusted)
    for (const issue of loaded.issues) {
      console.warn(`[${extensionId}] config issue at ${issue}`)
    }
    config = loaded.config
    // Slugs the provider can actually offer, so a relay-added model is not called a stranger
    const offered: string[] = []
    for (const model of ctx.modelRegistry.getAll()) {
      if (watches(model.provider)) {
        offered.push(model.id)
      }
    }
    identify = createIdentityResolver(config.tiers, offered)
    if (ctx.hasUI) {
      ctx.ui.setStatus(extensionId, renderWaitingStatus(ctx.ui.theme))
      ctx.ui.setWidget(extensionId, undefined)
    }
  })

  pi.on('before_provider_request', event => {
    pendingEffort = observeSentEffort(event.payload)
  })

  pi.on('after_provider_response', event => {
    pendingHeaders = observeHeaders(event.headers)
  })

  pi.on('message_end', (event, ctx) => {
    const { message } = event
    const headers = pendingHeaders
    const sentEffort = pendingEffort
    pendingHeaders = undefined
    pendingEffort = undefined
    // A turn a virtual model failed to route never reached a provider
    if (message.role !== 'assistant' || message.api === 'pi-virtual' || !watches(message.provider)) {
      return
    }

    const turn = observeTurn({
      message,
      headers,
      sentEffort,
      expectedEffort: config.checkEffort ? expectedEffort(ctx.modelRegistry, message) : undefined,
    })
    const verdict = judgeTurn(turn, identify)
    verdicts.push(verdict)
    if (verdicts.length > maxVerdictHistory) {
      verdicts.shift()
    }
    if (ctx.hasUI) {
      ctx.ui.setStatus(extensionId, renderStatus(verdict, ctx.ui.theme))
      ctx.ui.setWidget(extensionId, renderDetail(verdict, ctx.ui.theme))

      const pair = `${turn.requestedModel}->${turn.servedModel}`
      if (config.notify && isSubstitution(verdict) && !notified.has(pair)) {
        notified.add(pair)
        ctx.ui.notify(renderAlert(verdict), 'error')
      }
    }
  })

  pi.on('session_shutdown', (_event, ctx) => {
    if (ctx.hasUI) {
      ctx.ui.setStatus(extensionId, undefined)
      ctx.ui.setWidget(extensionId, undefined)
    }
    reset()
  })

  pi.registerCommand(commandName, {
    description: 'Report which model actually served each turn in this session',
    getArgumentCompletions: prefix =>
      'show'.startsWith(prefix.trim())
        ? [{ value: 'show', label: 'show', description: 'Show the resolved config and where it came from' }]
        : null,
    handler: async (args, ctx) => {
      if (!ctx.hasUI) {
        return
      }
      const argument = args.trim().toLowerCase()
      if (argument === '') {
        ctx.ui.notify(renderReport(verdicts), 'info')
      } else if (argument === 'show') {
        ctx.ui.notify(renderConfig(config, configPaths(ctx.cwd), ctx.isProjectTrusted()), 'info')
      } else {
        ctx.ui.notify(`Usage: /${commandName} [show]`, 'warning')
      }
    },
  })
}
