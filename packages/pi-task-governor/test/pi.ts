import type { AgentToolResult, ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { Mock } from 'vitest'
import { vi } from 'vitest'
import taskGovernor from '../src/index.js'

type Handler = (event: unknown, context: unknown) => unknown
interface CompletionItem {
  value: string
  label: string
}
interface Command {
  getArgumentCompletions?: (prefix: string) => CompletionItem[] | null | Promise<CompletionItem[] | null>
  handler: (args: string, context: unknown) => Promise<void>
}

export interface SessionOptions {
  cwd: string
  sessionId: string
  mode?: string
  hasUI?: boolean
  /** Value of the --governor-store flag, as an executor is started with */
  store?: string
  selectResponses?: (string | undefined)[]
  inputResponses?: (string | undefined)[]
  models?: { provider: string; id: string }[]
  projectTrusted?: boolean
}

export interface Governor {
  notices: { message: string; type: string }[]
  statuses: (string | undefined)[]
  sent: { message: { content: string }; options: unknown }[]
  selectCalls: { title: string; options: string[] }[]
  inputCalls: { title: string; placeholder: string | undefined }[]
  abort: Mock<() => void>
  tools: Map<string, ToolDefinition>
  active: () => string[]
  emit: (name: string, event?: unknown) => Promise<unknown[]>
  start: () => Promise<unknown[]>
  command: (args: string) => Promise<void>
  completions: (prefix: string) => Promise<CompletionItem[] | null>
  tool: (name: string, params: object) => Promise<AgentToolResult<unknown>>
}

/** The governor loaded into a fake Pi session, with what it shows and sends recorded */
export function loadGovernor(options: SessionOptions): Governor {
  const handlers = new Map<string, Handler[]>()
  const eventHandlers = new Map<string, Handler[]>()
  const tools = new Map<string, ToolDefinition>()
  const commands = new Map<string, Command>()
  let active = ['read', 'bash', 'edit', 'write', 'session_list', 'session_spawn', 'subagent']
  const notices: { message: string; type: string }[] = []
  const statuses: (string | undefined)[] = []
  const sent: { message: { content: string }; options: unknown }[] = []
  const selectCalls: { title: string; options: string[] }[] = []
  const inputCalls: { title: string; placeholder: string | undefined }[] = []
  const selectQueue = [...(options.selectResponses ?? [])]
  const inputQueue = [...(options.inputResponses ?? [])]
  const abort = vi.fn<() => void>()
  const mode = options.mode ?? 'tui'
  const context = {
    cwd: options.cwd,
    mode,
    hasUI: options.hasUI ?? (mode === 'tui' || mode === 'rpc'),
    abort,
    ui: {
      notify: (message: string, type: string) => notices.push({ message, type }),
      setStatus: (_key: string, text: string | undefined) => statuses.push(text),
      select: async (title: string, choices: string[]) => {
        selectCalls.push({ title, options: choices })

        return selectQueue.shift()
      },
      input: async (title: string, placeholder?: string) => {
        inputCalls.push({ title, placeholder })

        return inputQueue.shift()
      },
    },
    sessionManager: {
      getSessionId: () => options.sessionId,
      getSessionFile: () => undefined,
    },
    model: undefined,
    modelRegistry: {
      getAll: () => options.models ?? [],
    },
    isProjectTrusted: () => options.projectTrusted ?? true,
  }
  const pi = {
    on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    events: {
      on: (name: string, handler: Handler) => eventHandlers.set(name, [...(eventHandlers.get(name) ?? []), handler]),
    },
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: Command) => commands.set(name, command),
    registerFlag: () => {},
    getFlag: () => options.store,
    getActiveTools: () => active,
    setActiveTools: (names: string[]) => {
      active = names
    },
    sendMessage: (message: { content: string }, sendOptions: unknown) => sent.push({ message, options: sendOptions }),
  }
  taskGovernor(pi as unknown as ExtensionAPI)

  async function emit(name: string, event: unknown = {}): Promise<unknown[]> {
    const results: unknown[] = []
    for (const handler of handlers.get(name) ?? []) {
      results.push(await handler(event, context))
    }

    return results
  }

  return {
    notices,
    statuses,
    sent,
    selectCalls,
    inputCalls,
    abort,
    tools,
    active: () => active,
    emit,
    start: async () => emit('session_start', { reason: 'startup' }),
    command: async (args: string) => commands.get('governor')!.handler(args, context),
    completions: async (prefix: string) => (await commands.get('governor')!.getArgumentCompletions?.(prefix)) ?? null,
    tool: async (name: string, params: object) =>
      tools.get(name)!.execute('call', params, undefined, undefined, context as never),
  }
}
