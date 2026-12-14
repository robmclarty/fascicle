import { describe, expect, it, vi } from 'vitest'
import type { ProviderInit } from '../../types.js'
import { create_lmstudio_adapter } from '../lmstudio.js'
import { engine_config_error } from '../../errors.js'

const { captured } = vi.hoisted(() => {
  const value: { config: Record<string, unknown> | undefined, model_id: unknown } = {
    config: undefined,
    model_id: undefined,
  }
  return { captured: value }
})
vi.mock('@ai-sdk/openai-compatible', () => ({
  createOpenAICompatible: (config: Record<string, unknown>) => {
    captured.config = config
    return (model_id: unknown) => {
      captured.model_id = model_id
      return { mock_model: true }
    }
  },
}))

describe('create_lmstudio_adapter config assembly', () => {
  it("is an ai_sdk adapter named lmstudio under transport: 'ai_sdk'", () => {
    const adapter = create_lmstudio_adapter({ base_url: 'http://localhost:1234/v1', transport: 'ai_sdk' })
    expect(adapter.kind).toBe('ai_sdk')
    expect(adapter.name).toBe('lmstudio')
  })

  it('rejects a missing or non-string base_url with a tagged engine_config_error', () => {
    for (const init of [{}, { base_url: '' }, { base_url: 123 }]) {
      let err: unknown
      try {
        create_lmstudio_adapter(init as unknown as ProviderInit)
      } catch (e) {
        err = e
      }
      expect(err).toBeInstanceOf(engine_config_error)
      expect((err as engine_config_error).message).toBe('lmstudio provider requires a non-empty base_url: pass providers.lmstudio.base_url to create_engine, usually http://localhost:1234/v1')
      expect((err as engine_config_error).provider).toBe('lmstudio')
    }
  })

  it('forwards the lmstudio name, base URL, and streaming-usage opt-in to the SDK', async () => {
    const adapter = create_lmstudio_adapter({ base_url: 'http://localhost:1234/v1', transport: 'ai_sdk' })
    if (adapter.kind !== 'ai_sdk') throw new Error('expected the ai_sdk adapter')
    const model = await adapter.build_model('local-model')
    expect(model).toBeDefined()
    expect(captured.config).toEqual({
      name: 'lmstudio',
      baseURL: 'http://localhost:1234/v1',
      includeUsage: true,
    })
    expect(captured.model_id).toBe('local-model')
  })
})

describe('create_lmstudio_adapter with a configured fetch', () => {
  it('forwards the fetch to the SDK', async () => {
    const own: typeof fetch = async () => new Response('{}')
    const adapter = create_lmstudio_adapter({ base_url: 'http://localhost:1234/v1', transport: 'ai_sdk', fetch: own })
    if (adapter.kind !== 'ai_sdk') throw new Error('expected the ai_sdk adapter')
    await adapter.build_model('local')
    expect(captured.config?.['fetch']).toBe(own)
  })

  it('leaves fetch out when it is absent or not a function', async () => {
    for (const init of [
      { base_url: 'http://localhost:1234/v1', transport: 'ai_sdk' },
      { base_url: 'http://localhost:1234/v1', transport: 'ai_sdk', fetch: 'nope' },
    ]) {
      const adapter = create_lmstudio_adapter(init as unknown as ProviderInit)
      if (adapter.kind !== 'ai_sdk') throw new Error('expected the ai_sdk adapter')
      // oxlint-disable-next-line no-await-in-loop
      await adapter.build_model('local')
      expect(captured.config).not.toHaveProperty('fetch')
    }
  })
})
