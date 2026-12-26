import { join } from 'node:path'
import { expect, it } from 'vitest'
import { readUserAuthoredFields } from '../../src/providers/models-json.js'
import { useWorkspace, writeFile } from '../helpers.js'

const workspace = useWorkspace()

// A definition with no tracked field still says models.json defines the provider's chat list, which rules out
// completing it through a lazy wrapper
it('records the overwritable fields each chat definition hand-writes, and every chat definition even with none', () => {
  writeFile(join(workspace.agentDir, 'models.json'), {
    providers: {
      relay: {
        models: [
          { id: 'gpt-5.5', contextWindow: 200_000, baseUrl: 'ignored', api: 'ignored' },
          { id: 'explicit-chat', type: 'chat', reasoning: true },
          { id: 'bare' },
        ],
      },
    },
  })

  expect(readUserAuthoredFields()).toEqual(
    new Map([
      [
        'relay',
        new Map([
          ['gpt-5.5', new Set(['contextWindow'])],
          ['explicit-chat', new Set(['reasoning'])],
          ['bare', new Set()],
        ]),
      ],
    ]),
  )
})

it('ignores non-chat entries and non-chat override maps', () => {
  writeFile(join(workspace.agentDir, 'models.json'), {
    providers: {
      shared: {
        models: [
          { id: 'gpt-5.5', contextWindow: 200_000 },
          { id: 'gpt-5.5', type: 'image', api: 'openrouter-images' },
          { id: 'gpt-5.5', type: 'classifier', api: 'typesafe-system-one' },
        ],
      },
      nonChatOnly: {
        models: [
          { id: 'img', type: 'image', api: 'openrouter-images' },
          { id: 'cls', type: 'classifier', api: 'typesafe-system-one' },
        ],
        imageModelOverrides: { img: { name: 'Custom Image' } },
        classifierModelOverrides: { cls: { contextWindow: 8_192 } },
      },
    },
  })

  expect(readUserAuthoredFields()).toEqual(new Map([['shared', new Map([['gpt-5.5', new Set(['contextWindow'])]])]]))
})
