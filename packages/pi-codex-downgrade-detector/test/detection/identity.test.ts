import { describe, expect, it } from 'vitest'
import { createIdentityResolver } from '../../src/detection/identity.js'

describe('createIdentityResolver', () => {
  const identify = createIdentityResolver({}, [])

  it('resolves a server-side suffix to its longest recorded base across hyphen or underscore boundaries', () => {
    expect(identify('gpt-5.4-mini-2026')).toMatchObject({ known: true, base: 'gpt-5.4-mini', tier: 25 })
    expect(identify('gpt-5.4_2026')).toMatchObject({ known: true, base: 'gpt-5.4', tier: 38 })
    expect(identify('gpt-5.4x')).toMatchObject({ known: false, base: undefined, tier: undefined })
  })

  it('parses slug delimiters, optional v prefixes, and trailing letter suffixes into shape fields', () => {
    expect(identify('openai/gpt-v5.6_sol:fast')).toMatchObject({
      vendor: 'other',
      family: 'openai',
      version: [5, 6],
      variant: 'sol-fast',
      sizeMarker: 'fast',
    })
    expect(identify('gpt-4o-mini')).toMatchObject({
      vendor: 'openai',
      family: 'gpt',
      version: [4],
      variant: 'o-mini',
      sizeMarker: 'mini',
    })
  })

  it('treats Unicode whitespace as a slug delimiter so class markers remain visible', () => {
    expect(identify('gpt-6-luna\u00A02026')).toMatchObject({
      vendor: 'openai',
      family: 'gpt',
      version: [6],
      classRank: 0,
      variant: 'luna-2026',
    })
  })

  it('rejects malformed version tokens instead of recording partial numbers', () => {
    for (const slug of ['gpt-5.', 'gpt-5..6', 'gpt-5.6a1', 'gpt-v']) {
      expect(identify(slug).version).toEqual([])
    }
  })
})
