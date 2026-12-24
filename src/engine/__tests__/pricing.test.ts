import { describe, expect, it } from 'vitest'
import {
  CACHE_READ_MULTIPLIER,
  CACHE_WRITE_1H_MULTIPLIER,
  CACHE_WRITE_MULTIPLIER,
  compute_cost,
  decompose_total_cost,
  DEFAULT_PRICING,
  FREE_PROVIDERS,
  pricing_key,
} from '../pricing.js'
import { to_raw_provider_usage } from '../providers/ai_sdk/invoke.js'
import { normalize_anthropic_usage } from '../providers/anthropic.js'
import { normalize_openai_usage } from '../providers/openai.js'
import type { Pricing, UsageTotals } from '../types.js'

const EPS = 1e-9

describe('DEFAULT_PRICING', () => {
  it('is frozen', () => {
    expect(Object.isFrozen(DEFAULT_PRICING)).toBe(true)
  })

  it('includes the documented anthropic / openai / google entries', () => {
    expect(DEFAULT_PRICING['anthropic:claude-opus-4-7']).toEqual({
      input_per_million: 5.0,
      output_per_million: 25.0,
      cached_input_per_million: 0.5,
      cache_write_per_million: 6.25,
    })
    expect(DEFAULT_PRICING['anthropic:claude-sonnet-4-6']).toEqual({
      input_per_million: 3.0,
      output_per_million: 15.0,
      cached_input_per_million: 0.3,
      cache_write_per_million: 3.75,
    })
    expect(DEFAULT_PRICING['anthropic:claude-haiku-4-5']).toEqual({
      input_per_million: 1.0,
      output_per_million: 5.0,
      cached_input_per_million: 0.1,
      cache_write_per_million: 1.25,
    })
    expect(DEFAULT_PRICING['openai:gpt-4o']).toEqual({
      input_per_million: 2.5,
      output_per_million: 10.0,
      cached_input_per_million: 1.25,
    })
    expect(DEFAULT_PRICING['openai:gpt-4o-mini']).toEqual({
      input_per_million: 0.15,
      output_per_million: 0.6,
      cached_input_per_million: 0.075,
    })
    expect(DEFAULT_PRICING['google:gemini-2.5-pro']).toEqual({
      input_per_million: 1.25,
      output_per_million: 10.0,
      cached_input_per_million: 0.125,
    })
    expect(DEFAULT_PRICING['google:gemini-2.5-flash']).toEqual({
      input_per_million: 0.3,
      output_per_million: 2.5,
      cached_input_per_million: 0.03,
    })
  })

  it('prices the current flagship of each provider at its checked list price', () => {
    expect(DEFAULT_PRICING['anthropic:claude-opus-5-5']).toStrictEqual({
      input_per_million: 4.0,
      output_per_million: 20.0,
      cached_input_per_million: 0.2,
      cache_write_per_million: 5.0,
    })
    expect(DEFAULT_PRICING['openai:gpt-6.1-sol']).toStrictEqual({
      input_per_million: 2.0,
      output_per_million: 10.0,
      cached_input_per_million: 0.1,
      cache_write_per_million: 2.5,
    })
    expect(DEFAULT_PRICING['google:gemini-4-argon']).toStrictEqual({
      input_per_million: 4.0,
      output_per_million: 20.0,
      cached_input_per_million: 0.2,
    })
  })

  it('costs Gemini 4 Argon as Google bills it since the launch price ended', () => {
    const usage = { input_tokens: 2_000_000, cached_input_tokens: 1_000_000, output_tokens: 1_000_000 }
    const cost = compute_cost(usage, DEFAULT_PRICING['google:gemini-4-argon'], 'google')
    expect(cost).toMatchObject({ input_usd: 4, cached_input_usd: 0.2, output_usd: 20, total_usd: 24.2 })
  })

  it.each(Object.entries(DEFAULT_PRICING))('%s prices input and output, with a cache read below input and a write at or above it', (_key, row) => {
    expect(row.input_per_million).toBeGreaterThan(0)
    expect(row.output_per_million).toBeGreaterThan(row.input_per_million)
    if (row.cached_input_per_million !== undefined) {
      expect(row.cached_input_per_million).toBeGreaterThan(0)
      expect(row.cached_input_per_million).toBeLessThan(row.input_per_million)
    }
    if (row.cache_write_per_million !== undefined) {
      expect(row.cache_write_per_million).toBeGreaterThanOrEqual(row.input_per_million)
    }
  })

  it('prices a tiered model at its base tier', () => {
    expect(DEFAULT_PRICING['anthropic:claude-haiku-5-5']).toStrictEqual({
      input_per_million: 0.1,
      output_per_million: 0.5,
      cached_input_per_million: 0.01,
      cache_write_per_million: 0.125,
    })
  })

  it('ships no ollama / lmstudio / openrouter entries', () => {
    for (const key of Object.keys(DEFAULT_PRICING)) {
      expect(key.startsWith('ollama:')).toBe(false)
      expect(key.startsWith('lmstudio:')).toBe(false)
      expect(key.startsWith('openrouter:')).toBe(false)
    }
  })
})

describe('FREE_PROVIDERS', () => {
  it('contains ollama and lmstudio', () => {
    expect(FREE_PROVIDERS.has('ollama')).toBe(true)
    expect(FREE_PROVIDERS.has('lmstudio')).toBe(true)
  })

  it('does not contain paid providers', () => {
    expect(FREE_PROVIDERS.has('anthropic')).toBe(false)
    expect(FREE_PROVIDERS.has('openai')).toBe(false)
    expect(FREE_PROVIDERS.has('google')).toBe(false)
    expect(FREE_PROVIDERS.has('openrouter')).toBe(false)
  })
})

describe('pricing_key', () => {
  it('formats as provider:model_id', () => {
    expect(pricing_key('anthropic', 'claude-opus-4-7')).toBe('anthropic:claude-opus-4-7')
  })
})

describe('compute_cost', () => {
  const fixture_sonnet: Pricing = {
    input_per_million: 3.0,
    output_per_million: 15.0,
    cached_input_per_million: 0.3,
    cache_write_per_million: 3.75,
  }

  it('computes full-usage breakdown with cache hits (Sonnet 1500 in / 1000 cached / 200 out)', () => {
    const cost = compute_cost(
      { input_tokens: 1500, cached_input_tokens: 1000, output_tokens: 200 },
      fixture_sonnet,
      'anthropic',
    )
    expect(cost).toBeDefined()
    // fresh input = 1500 - 1000 = 500 → 500 * 3 / 1e6 = 0.0015
    expect(cost?.input_usd).toBe(0.0015)
    // cached = 1000 * 0.3 / 1e6 = 0.0003
    expect(cost?.cached_input_usd).toBe(0.0003)
    // output = 200 * 15 / 1e6 = 0.003
    expect(cost?.output_usd).toBe(0.003)
    // total = 0.0015 + 0.0003 + 0.003 = 0.0048
    expect(cost?.total_usd).toBe(0.0048)
    expect(cost?.currency).toBe('USD')
    expect(cost?.is_estimate).toBe(true)
  })

  it('prices one-hour writes at twice the input rate and the rest at the write rate', () => {
    expect(CACHE_WRITE_1H_MULTIPLIER).toBe(2)
    // 1,000,000 writes, 400,000 of them for an hour: 600,000 * 3.75 / 1e6 = 2.25,
    // plus 400,000 * (3 * 2) / 1e6 = 2.4, so cache_write_usd is 4.65.
    const cost = compute_cost(
      { input_tokens: 1_000_000, output_tokens: 0, cache_write_tokens: 1_000_000, cache_write_1h_tokens: 400_000 },
      fixture_sonnet,
      'anthropic',
    )
    expect(cost?.cache_write_usd).toBe(4.65)
    expect(cost?.input_usd).toBe(0)
    expect(cost?.total_usd).toBe(4.65)
  })

  it("uses a row's own one-hour rate when it sets one", () => {
    const cost = compute_cost(
      { input_tokens: 1_000_000, output_tokens: 0, cache_write_tokens: 1_000_000, cache_write_1h_tokens: 1_000_000 },
      { ...fixture_sonnet, cache_write_1h_per_million: 7 },
      'anthropic',
    )
    expect(cost?.cache_write_usd).toBe(7)
  })

  it('caps the one-hour part at the writes, and prices a missing split at the write rate', () => {
    const capped = compute_cost(
      { input_tokens: 100_000, output_tokens: 0, cache_write_tokens: 100_000, cache_write_1h_tokens: 900_000 },
      fixture_sonnet,
      'anthropic',
    )
    // All 100,000 writes are one-hour writes: 100,000 * 6 / 1e6 = 0.6.
    expect(capped?.cache_write_usd).toBe(0.6)
    const unsplit = compute_cost(
      { input_tokens: 100_000, output_tokens: 0, cache_write_tokens: 100_000 },
      fixture_sonnet,
      'anthropic',
    )
    expect(unsplit?.cache_write_usd).toBe(0.375)
  })

  it('omits cache fields when the corresponding usage was zero', () => {
    const cost = compute_cost(
      { input_tokens: 1000, output_tokens: 500 },
      { input_per_million: 2.5, output_per_million: 10.0, cached_input_per_million: 1.25 },
      'openai',
    )
    expect(cost).toBeDefined()
    expect(cost?.input_usd).toBe(0.0025)
    expect(cost?.output_usd).toBe(0.005)
    expect(cost?.total_usd).toBe(0.0075)
    expect('cached_input_usd' in (cost as object)).toBe(false)
    expect('cache_write_usd' in (cost as object)).toBe(false)
    expect('reasoning_usd' in (cost as object)).toBe(false)
  })

  it('returns an all-zero breakdown for free providers without pricing', () => {
    const cost = compute_cost(
      { input_tokens: 500, output_tokens: 200 },
      undefined,
      'ollama',
    )
    expect(cost).toEqual({
      total_usd: 0,
      input_usd: 0,
      output_usd: 0,
      currency: 'USD',
      is_estimate: true,
    })
  })

  it('returns undefined for paid providers without pricing', () => {
    const cost = compute_cost(
      { input_tokens: 500, output_tokens: 200 },
      undefined,
      'openrouter',
    )
    expect(cost).toBeUndefined()
  })

  it('rounds to 6 decimal places', () => {
    const cost = compute_cost(
      { input_tokens: 1, output_tokens: 1 },
      { input_per_million: 3.0, output_per_million: 15.0 },
      'anthropic',
    )
    expect(cost?.input_usd).toBe(0.000003)
    expect(cost?.output_usd).toBe(0.000015)
    expect(cost?.total_usd).toBe(0.000018)
  })

  it('rolls reasoning tokens into output_usd when reasoning_per_million is absent', () => {
    const cost = compute_cost(
      { input_tokens: 100, output_tokens: 300, reasoning_tokens: 200 },
      { input_per_million: 2.5, output_per_million: 10.0 },
      'openai',
    )
    expect(cost).toBeDefined()
    // plain output tokens = 300 - 200 = 100 → 100 * 10 / 1e6 = 0.001
    // reasoning = 200 * 10 / 1e6 = 0.002 → folded into output_usd
    // output_usd total = 0.001 + 0.002 = 0.003
    expect(cost?.output_usd).toBe(0.003)
    expect('reasoning_usd' in (cost as object)).toBe(false)
    // total = 0.00025 + 0.003 = 0.00325
    expect(cost?.total_usd).toBe(0.00325)
  })

  it('surfaces reasoning_usd separately when reasoning_per_million is configured', () => {
    const cost = compute_cost(
      { input_tokens: 100, output_tokens: 300, reasoning_tokens: 200 },
      {
        input_per_million: 2.5,
        output_per_million: 10.0,
        reasoning_per_million: 20.0,
      },
      'openai',
    )
    expect(cost?.reasoning_usd).toBe(0.004)
    // plain output = 100 * 10 / 1e6 = 0.001
    expect(cost?.output_usd).toBe(0.001)
    expect(cost?.total_usd).toBe(0.00025 + 0.004 + 0.001)
  })

  it('uses input_per_million when cache_write_per_million is absent', () => {
    const cost = compute_cost(
      { input_tokens: 1000, cache_write_tokens: 500, output_tokens: 100 },
      { input_per_million: 3.0, output_per_million: 15.0 }, // no cache_write rate
      'anthropic',
    )
    // fresh_input = 1000 - 0 - 500 = 500 → 500 * 3 / 1e6 = 0.0015
    // cache_write = 500 * 3 / 1e6 = 0.0015 (falls back to input rate)
    // output = 100 * 15 / 1e6 = 0.0015
    expect(cost?.input_usd).toBe(0.0015)
    expect(cost?.cache_write_usd).toBe(0.0015)
    expect(cost?.output_usd).toBe(0.0015)
    expect(cost?.total_usd).toBe(0.0045)
  })
})

// The v7 SDK reports usage as cache-inclusive inputTokens / reasoning-inclusive
// outputTokens with nested inputTokenDetails / outputTokenDetails. compute_cost
// subtracts the granular fields back out of the totals, so these pipeline tests
// pin the whole chain (SDK shape → raw → normalize → cost) to concrete dollars:
// a wrong field read anywhere skews a value here rather than passing on shape.
describe('cost from the v7 nested usage shape, end to end', () => {
  it('prices an anthropic cache-heavy turn (1300 in = 100 fresh + 1000 read + 200 write)', () => {
    // @ai-sdk/anthropic reports inputTokens.total = no-cache + cache-read +
    // cache-write; anthropic never reports reasoning tokens separately.
    const sdk_usage = {
      inputTokens: 1300,
      inputTokenDetails: { noCacheTokens: 100, cacheReadTokens: 1000, cacheWriteTokens: 200 },
      outputTokens: 550,
      outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
      totalTokens: 1850,
    }
    const usage = normalize_anthropic_usage(to_raw_provider_usage(sdk_usage))
    expect(usage).toStrictEqual({
      input_tokens: 1300,
      output_tokens: 550,
      cached_input_tokens: 1000,
      cache_write_tokens: 200,
    })
    const cost = compute_cost(usage, DEFAULT_PRICING['anthropic:claude-sonnet-4-6'], 'anthropic')
    // fresh 100 * 3 / 1e6 = 0.0003; read 1000 * 0.3 / 1e6 = 0.0003;
    // write 200 * 3.75 / 1e6 = 0.00075; output 550 * 15 / 1e6 = 0.00825
    expect(cost).toStrictEqual({
      total_usd: 0.0096,
      input_usd: 0.0003,
      output_usd: 0.00825,
      cached_input_usd: 0.0003,
      cache_write_usd: 0.00075,
      currency: 'USD',
      is_estimate: true,
    })
  })

  it('prices an openai cached + reasoning turn (800 in = 200 fresh + 600 read; 400 out = 250 text + 150 reasoning)', () => {
    // @ai-sdk/openai reports prompt_tokens (cache-inclusive) as the total and
    // never a cacheWrite; reasoning rides completion_tokens.
    const sdk_usage = {
      inputTokens: 800,
      inputTokenDetails: { noCacheTokens: 200, cacheReadTokens: 600, cacheWriteTokens: undefined },
      outputTokens: 400,
      outputTokenDetails: { textTokens: 250, reasoningTokens: 150 },
      totalTokens: 1200,
    }
    const usage = normalize_openai_usage(to_raw_provider_usage(sdk_usage))
    expect(usage).toStrictEqual({
      input_tokens: 800,
      output_tokens: 400,
      reasoning_tokens: 150,
      cached_input_tokens: 600,
    })
    const cost = compute_cost(usage, DEFAULT_PRICING['openai:gpt-4o'], 'openai')
    // fresh 200 * 2.5 / 1e6 = 0.0005; read 600 * 1.25 / 1e6 = 0.00075; no
    // reasoning rate configured, so 400 output tokens all bill at 10 / 1e6.
    expect(cost).toStrictEqual({
      total_usd: 0.00525,
      input_usd: 0.0005,
      output_usd: 0.004,
      cached_input_usd: 0.00075,
      currency: 'USD',
      is_estimate: true,
    })
  })
})

describe('decompose_total_cost — component sum', () => {
  it('input_usd + output_usd ≈ total_usd within 1e-9 (no cache tokens)', () => {
    const cost = decompose_total_cost(0.0127, { input_tokens: 1000, output_tokens: 200 })
    expect(cost.total_usd).toBe(0.0127)
    expect(cost.currency).toBe('USD')
    expect(cost.is_estimate).toBe(true)
    const sum =
      cost.input_usd +
      cost.output_usd +
      (cost.cached_input_usd ?? 0) +
      (cost.cache_write_usd ?? 0)
    expect(Math.abs(sum - cost.total_usd)).toBeLessThan(EPS)
  })

  it('component sum holds with cache_read and cache_write tokens', () => {
    const usage: UsageTotals = {
      input_tokens: 500,
      output_tokens: 100,
      cached_input_tokens: 300,
      cache_write_tokens: 100,
    }
    const cost = decompose_total_cost(0.0234, usage)
    const sum =
      cost.input_usd +
      cost.output_usd +
      (cost.cached_input_usd ?? 0) +
      (cost.cache_write_usd ?? 0)
    expect(Math.abs(sum - 0.0234)).toBeLessThan(EPS)
    expect(cost.cached_input_usd).toBeGreaterThan(0)
    expect(cost.cache_write_usd).toBeGreaterThan(0)
  })

  it('component sum holds across many synthetic fixtures (property-style)', () => {
    const fixtures: Array<{ total: number; usage: UsageTotals }> = [
      { total: 0.0001, usage: { input_tokens: 10, output_tokens: 1 } },
      { total: 1.5, usage: { input_tokens: 99999, output_tokens: 33333 } },
      {
        total: 0.05,
        usage: {
          input_tokens: 1000,
          output_tokens: 250,
          cached_input_tokens: 400,
        },
      },
      {
        total: 0.125,
        usage: {
          input_tokens: 2000,
          output_tokens: 500,
          cache_write_tokens: 200,
        },
      },
      {
        total: 7.89,
        usage: {
          input_tokens: 10_000,
          output_tokens: 2_000,
          cached_input_tokens: 3_000,
          cache_write_tokens: 1_000,
        },
      },
    ]
    for (const { total, usage } of fixtures) {
      const cost = decompose_total_cost(total, usage)
      const sum =
        cost.input_usd +
        cost.output_usd +
        (cost.cached_input_usd ?? 0) +
        (cost.cache_write_usd ?? 0)
      expect(Math.abs(sum - total)).toBeLessThan(EPS)
    }
  })

  it('is_estimate is always true for a reported total', () => {
    const c = decompose_total_cost(0.01, { input_tokens: 100, output_tokens: 20 })
    expect(c.is_estimate).toBe(true)
  })

  it('omits cached_input_usd when cached_input_tokens is zero', () => {
    const c = decompose_total_cost(0.01, { input_tokens: 100, output_tokens: 20 })
    expect(c.cached_input_usd).toBeUndefined()
    expect(c.cache_write_usd).toBeUndefined()
  })

  it('total=0 returns zero breakdown without division by zero', () => {
    const c = decompose_total_cost(0, { input_tokens: 100, output_tokens: 20 })
    expect(c).toStrictEqual({
      total_usd: 0,
      input_usd: 0,
      output_usd: 0,
      currency: 'USD',
      is_estimate: true,
    })
  })

  it('total=0 leaves the cache fields out even when cache tokens were used', () => {
    const c = decompose_total_cost(0, {
      input_tokens: 100,
      output_tokens: 20,
      cached_input_tokens: 40,
      cache_write_tokens: 10,
    })
    expect('cached_input_usd' in c).toBe(false)
    expect('cache_write_usd' in c).toBe(false)
  })

  it('all zero tokens with nonzero total returns zero components', () => {
    const c = decompose_total_cost(0.01, { input_tokens: 0, output_tokens: 0 })
    expect(c.total_usd).toBe(0.01)
    expect(c.input_usd).toBe(0)
    expect(c.output_usd).toBe(0)
  })

  it('negative token counts are clamped to zero', () => {
    const c = decompose_total_cost(0.01, {
      input_tokens: -10,
      output_tokens: 100,
    })
    expect(c.input_usd).toBe(0)
    expect(c.output_usd).toBe(0.01)
  })
})

describe('decompose_total_cost weights', () => {
  it('weights cache reads and writes by their multipliers against base input and output', () => {
    expect(CACHE_READ_MULTIPLIER).toBe(0.1)
    expect(CACHE_WRITE_MULTIPLIER).toBe(1.25)
    // base input 100, output 50, cached 200 * 0.1 = 20, cache write 40 * 1.25 = 50:
    // a total weight of 220, so each component takes its weight's share of 0.22.
    const cost = decompose_total_cost(0.22, {
      input_tokens: 340,
      output_tokens: 50,
      cached_input_tokens: 200,
      cache_write_tokens: 40,
    })
    expect(cost.total_usd).toBe(0.22)
    expect(cost.input_usd).toBeCloseTo(0.1, 12)
    expect(cost.output_usd).toBeCloseTo(0.05, 12)
    expect(cost.cached_input_usd).toBeCloseTo(0.02, 12)
    expect(cost.cache_write_usd).toBeCloseTo(0.05, 12)
  })

  it('weights one-hour writes by CACHE_WRITE_1H_MULTIPLIER, capped at the writes', () => {
    // base input 100, cache writes 40 with 20 for an hour: 20 * 1.25 + 20 * 2 = 65,
    // a total weight of 165, so the writes take 65/165 of 0.33, which is 0.13.
    const cost = decompose_total_cost(0.33, {
      input_tokens: 140,
      output_tokens: 0,
      cache_write_tokens: 40,
      cache_write_1h_tokens: 20,
    })
    expect(cost.input_usd).toBeCloseTo(0.2, 12)
    expect(cost.cache_write_usd).toBeCloseTo(0.13, 12)
    // A split larger than the writes counts as all of them: 40 * 2 = 80 of 180.
    const capped = decompose_total_cost(0.18, {
      input_tokens: 140,
      output_tokens: 0,
      cache_write_tokens: 40,
      cache_write_1h_tokens: 400,
    })
    expect(capped.cache_write_usd).toBeCloseTo(0.08, 12)
    // A negative split counts as none: 40 * 1.25 = 50 of 150.
    const negative = decompose_total_cost(0.15, {
      input_tokens: 140,
      output_tokens: 0,
      cache_write_tokens: 40,
      cache_write_1h_tokens: -5,
    })
    expect(negative.cache_write_usd).toBeCloseTo(0.05, 12)
  })
})
