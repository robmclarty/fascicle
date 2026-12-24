/**
 * Unit tests for create_engine.
 */

import { describe, expect, it } from 'vitest'
import { create_engine } from '../create_engine.js'
import { pricing_key } from '../pricing.js'
import {
  engine_config_error,
  model_required_error,
  provider_not_configured_error,
} from '../errors.js'

describe('create_engine refuses a base_url that holds credentials', () => {
  const SECRET = 'sk-secret'

  it('refuses it for every built-in provider that takes a base_url, on either transport, never repeating it', () => {
    const configs: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ['anthropic', { api_key: 'k' }],
      ['anthropic', { api_key: 'k', transport: 'native' }],
      ['openai', { api_key: 'k' }],
      ['openai', { api_key: 'k', transport: 'native' }],
      ['google', { api_key: 'k' }],
      ['openrouter', { api_key: 'k', transport: 'native' }],
      ['bedrock', { region: 'us-east-1', api_key: 'k' }],
      ['ollama', {}],
      ['lmstudio', { transport: 'native' }],
    ]
    for (const [provider, init] of configs) {
      const label = `${provider} ${init['transport'] === 'native' ? 'native' : 'ai_sdk'}`
      let caught: unknown
      try {
        create_engine({ providers: { [provider]: { ...init, base_url: `http://user:${SECRET}@localhost:11999/v1` } } })
      } catch (err: unknown) {
        caught = err
      }
      expect(caught, label).toBeInstanceOf(engine_config_error)
      expect((caught as engine_config_error).provider, label).toBe(provider)
      expect((caught as Error).message, label).toMatch(
        new RegExp(`^${provider} provider's base_url holds a user name or password, which fetch refuses to send: take them out of base_url, `),
      )
      expect((caught as Error).message, label).not.toContain(SECRET)
    }
  })

  it("leaves a custom provider's base_url to the custom adapter", () => {
    const engine = create_engine({
      providers: { acme: { base_url: `http://user:${SECRET}@localhost:11999/v1` } },
      custom_providers: {
        acme: () => ({
          kind: 'native',
          name: 'acme',
          invoke_turn: async () => {
            throw new Error('unused')
          },
          supports: () => false,
        }),
      },
    })
    expect(engine).toBeDefined()
  })
})

describe("create_engine refuses a key that can't go in a header", () => {
  const WRAPPED = 'sk-first-half\nsecond-half'

  it('refuses it as the engine is built, without repeating it', () => {
    expect(() => create_engine({ providers: { openai: { api_key: WRAPPED } } })).toThrow(
      "openai provider's api_key holds a line break or another character that can't go in a header",
    )
  })

  it("leaves a custom provider's key to the custom adapter", () => {
    const engine = create_engine({
      providers: { acme: { api_key: WRAPPED } },
      custom_providers: {
        acme: () => ({
          kind: 'native',
          name: 'acme',
          invoke_turn: async () => {
            throw new Error('unused')
          },
          supports: () => false,
        }),
      },
    })
    expect(engine).toBeDefined()
  })
})

describe('create_engine', () => {
  it('rejects an empty Anthropic api_key at construction', () => {
    expect(() =>
      create_engine({ providers: { anthropic: { api_key: '' } } }),
    ).toThrow(engine_config_error)
  })

  it('merges user pricing over the defaults', () => {
    const engine = create_engine({
      providers: { anthropic: { api_key: 'k' } },
      pricing: { 'custom:model-x': { input_per_million: 1, output_per_million: 2 } },
    })
    expect(engine.resolve_price('custom', 'model-x')).toEqual({
      input_per_million: 1,
      output_per_million: 2,
    })
    expect(engine.resolve_price('anthropic', 'claude-opus-4-8')).toBeDefined()
  })

  it('list_prices returns a defensive copy', () => {
    const engine = create_engine({ providers: { anthropic: { api_key: 'k' } } })
    const prices_before = engine.list_prices() as Record<
      string,
      { input_per_million: number; output_per_million: number }
    >
    prices_before['custom:z'] = { input_per_million: 99, output_per_million: 99 }
    expect(engine.resolve_price('custom', 'z')).toBeUndefined()
  })

  it('list_prices returns the populated pricing table, not an empty object', () => {
    const engine = create_engine({ providers: { anthropic: { api_key: 'k' } } })
    // A defensive copy still has to carry the defaults: the copied table
    // contains a known built-in key with its concrete pricing.
    expect(engine.list_prices()[pricing_key('anthropic', 'claude-opus-4-8')]).toBeDefined()
  })

  it('throws engine_config_error with a message when providers is null', () => {
    expect(() => create_engine({ providers: null as never })).toThrow(engine_config_error)
    expect(() => create_engine({ providers: null as never })).toThrow(
      'EngineConfig.providers is required: pass create_engine({ providers }) an object keyed by provider name, such as { anthropic: { api_key } }',
    )
  })

  it('throws when providers is a non-object', () => {
    // typeof-guard branch: a string is neither null nor an object.
    expect(() => create_engine({ providers: 'nope' as never })).toThrow(
      'EngineConfig.providers is required: pass create_engine({ providers }) an object keyed by provider name, such as { anthropic: { api_key } }',
    )
  })

  it('throws provider_not_configured_error at generate time for an unconfigured provider', async () => {
    const engine = create_engine({ providers: { anthropic: { api_key: 'k' } } })
    await expect(
      engine.generate({ model: 'gpt-4o', provider: 'openai', prompt: 'hi' }),
    ).rejects.toBeInstanceOf(provider_not_configured_error)
  })

  it('surfaces the not-configured message at generate time, not the construction typo one', async () => {
    const engine = create_engine({ providers: { anthropic: { api_key: 'k' } } })
    await expect(
      engine.generate({ model: 'gpt-4o', provider: 'openai', prompt: 'hi' }),
    ).rejects.toThrow(
      "provider 'openai' is not configured on this engine: pass it to create_engine({ providers }) (configured: anthropic)",
    )
  })

  it('throws engine_config_error at construction for a misspelled provider name', () => {
    let err: unknown
    try {
      create_engine({ providers: { anthropc: {} } })
    } catch (e) {
      err = e
    }
    // A typo at construction is a config error naming the real registry, not
    // a call-time "not configured on this engine" routing failure.
    expect(err).toBeInstanceOf(engine_config_error)
    expect((err as engine_config_error).message).toBe(
      "unknown provider 'anthropc': use a built-in provider (anthropic, openai, google, ollama, lmstudio, openrouter, bedrock, claude_cli), or register a factory for 'anthropc' in custom_providers",
    )
    expect((err as engine_config_error).provider).toBe('anthropc')
    expect(err).not.toBeInstanceOf(provider_not_configured_error)
  })

  it('passes any model id straight through to the chosen provider', async () => {
    const engine = create_engine({ providers: { anthropic: { api_key: 'k' } } })
    // The model string is opaque; it rides through to the (here unconfigured)
    // provider, which surfaces provider_not_configured_error before any call.
    await expect(
      engine.generate({ model: 'mystery-model-x', provider: 'openai', prompt: 'hi' }),
    ).rejects.toBeInstanceOf(provider_not_configured_error)
  })

  it('register_price overrides default pricing', () => {
    const engine = create_engine({ providers: { anthropic: { api_key: 'k' } } })
    engine.register_price('anthropic', 'claude-opus-4-7', {
      input_per_million: 0,
      output_per_million: 0,
    })
    expect(engine.resolve_price('anthropic', 'claude-opus-4-7')).toEqual({
      input_per_million: 0,
      output_per_million: 0,
    })
  })

  describe('defaults', () => {
    it('throws model_required_error when no model is given and no default is set', async () => {
      const engine = create_engine({ providers: { anthropic: { api_key: 'k' } } })
      await expect(engine.generate({ prompt: 'hi' })).rejects.toBeInstanceOf(
        model_required_error,
      )
    })

    it('applies defaults.model and defaults.provider when the call omits them', async () => {
      const engine = create_engine({
        providers: { anthropic: { api_key: 'k' } },
        defaults: { model: 'some-model', provider: 'openai' },
      })
      // Reaching provider_not_configured_error (not model_required_error) proves
      // both defaults landed: the model default avoided the required-model throw,
      // and the provider default routed to the unconfigured 'openai'.
      await expect(engine.generate({ prompt: 'hi' })).rejects.toBeInstanceOf(
        provider_not_configured_error,
      )
    })

    it('per-call model/provider win over defaults', async () => {
      const engine = create_engine({
        providers: { anthropic: { api_key: 'k' } },
        defaults: { model: 'some-model', provider: 'anthropic' },
      })
      await expect(
        engine.generate({ model: 'gpt-4o', provider: 'openai', prompt: 'hi' }),
      ).rejects.toBeInstanceOf(provider_not_configured_error)
    })

    it('rejects a defaults.max_tool_calls_per_step below 1 at construction', () => {
      expect(() =>
        create_engine({
          providers: { anthropic: { api_key: 'k' } },
          defaults: { max_tool_calls_per_step: 0 },
        }),
      ).toThrow(engine_config_error)
    })

    it('rejects a negative defaults.tool_call_repair_attempts at construction', () => {
      expect(() =>
        create_engine({
          providers: { anthropic: { api_key: 'k' } },
          defaults: { tool_call_repair_attempts: -1 },
        }),
      ).toThrow(engine_config_error)
    })

    it('accepts valid salvage and clamp defaults', () => {
      expect(() =>
        create_engine({
          providers: { anthropic: { api_key: 'k' } },
          defaults: { tool_call_repair_attempts: 2, max_tool_calls_per_step: 1 },
        }),
      ).not.toThrow()
    })

    it('accepts a defaults.tool_call_repair_attempts of 0 (the boundary is < 0, not <= 0)', () => {
      expect(() =>
        create_engine({
          providers: { anthropic: { api_key: 'k' } },
          defaults: { tool_call_repair_attempts: 0 },
        }),
      ).not.toThrow()
    })

    it('surfaces the exact message for each rejected defaults knob', () => {
      expect(() =>
        create_engine({
          providers: { anthropic: { api_key: 'k' } },
          defaults: { tool_call_repair_attempts: -1 },
        }),
      ).toThrow('defaults.tool_call_repair_attempts must be >= 0, got -1')
      expect(() =>
        create_engine({
          providers: { anthropic: { api_key: 'k' } },
          defaults: { max_tool_calls_per_step: 0 },
        }),
      ).toThrow('defaults.max_tool_calls_per_step must be >= 1, got 0')
      expect(() =>
        create_engine({
          providers: { anthropic: { api_key: 'k' } },
          defaults: { turn_timeout_ms: 0 },
        }),
      ).toThrow('defaults.turn_timeout_ms must be > 0, got 0')
    })

    it('defaults.retry_policy layers as the fallback over legacy default_retry', () => {
      const custom_retry = {
        max_attempts: 7,
        initial_delay_ms: 100,
        max_delay_ms: 500,
        retry_on: ['rate_limit' as const],
      }
      // Smoke: constructing the engine should not throw with both forms set.
      expect(() =>
        create_engine({
          providers: { anthropic: { api_key: 'k' } },
          defaults: { retry_policy: custom_retry },
          default_retry: {
            max_attempts: 2,
            initial_delay_ms: 10,
            max_delay_ms: 20,
            retry_on: ['network' as const],
          },
        }),
      ).not.toThrow()
    })
  })
})
