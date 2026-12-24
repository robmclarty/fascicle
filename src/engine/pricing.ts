/**
 * Pricing table and cost computation.
 *
 * DEFAULT_PRICING is frozen at module load. Per-engine overrides flow through
 * engine config or register_price; the defaults are never mutated.
 *
 * Cost math formula:
 *   input_usd        = (input_tokens - cached - cache_write) * input_per_million / 1e6
 *   cached_input_usd = cached                                * (cached_per_million ?? input_per_million) / 1e6
 *   cache_write_usd  = (cache_write - write_1h)              * (cache_write_per_million ?? input_per_million) / 1e6
 *                    + write_1h                              * (cache_write_1h_per_million ?? input_per_million * 2) / 1e6
 *   reasoning_usd    = reasoning                             * (reasoning_per_million   ?? output_per_million) / 1e6
 *   output_usd       = (output_tokens - reasoning)           * output_per_million / 1e6
 *
 * where write_1h = min(cache_write, cache_write_1h): the one-hour part of the
 * writes, priced at its own rate, or at twice the input rate
 * (CACHE_WRITE_1H_MULTIPLIER) when the row sets none.
 *
 * If reasoning_per_million is absent (the common case), reasoning tokens are
 * billed at the output rate and rolled into output_usd rather than surfacing
 * reasoning_usd separately.
 *
 * Fields on CostBreakdown are omitted (not zeroed) when the corresponding
 * usage field was 0 across the whole call. compute_cost is called per turn,
 * so it reports the fields that saw usage in THIS turn. The top-level
 * aggregation stage decides which fields to omit on the aggregated
 * CostBreakdown.
 *
 * A provider that reports its own charge (OpenRouter, the claude_cli) skips
 * the table: decompose_total_cost splits that total across the components by
 * token weight instead.
 */

import type { CostBreakdown, Pricing, PricingTable, UsageTotals } from './types.js'

export const FREE_PROVIDERS: ReadonlySet<string> = new Set(['ollama', 'lmstudio'])

export const CACHE_READ_MULTIPLIER = 0.1

export const CACHE_WRITE_MULTIPLIER = 1.25

export const CACHE_WRITE_1H_MULTIPLIER = 2

export const DEFAULT_PRICING: PricingTable = Object.freeze({
  // Anthropic list prices, checked 2026-10-18 against
  // https://platform.claude.com/docs/en/about-claude/pricing. A cache write is
  // the 5-minute write. A 1-hour write costs twice the input rate, which is
  // what compute_cost charges when a row sets no cache_write_1h_per_million.
  'anthropic:claude-fable-5-1': {
    input_per_million: 10.0,
    output_per_million: 50.0,
    cached_input_per_million: 0.25,
    cache_write_per_million: 12.5,
  },
  'anthropic:claude-fable-5': {
    input_per_million: 10.0,
    output_per_million: 50.0,
    cached_input_per_million: 1.0,
    cache_write_per_million: 12.5,
  },
  'anthropic:claude-opus-5-5': {
    input_per_million: 4.0,
    output_per_million: 20.0,
    cached_input_per_million: 0.2,
    cache_write_per_million: 5.0,
  },
  'anthropic:claude-opus-5': {
    input_per_million: 5.0,
    output_per_million: 25.0,
    cached_input_per_million: 0.5,
    cache_write_per_million: 6.25,
  },
  'anthropic:claude-opus-4-8': {
    input_per_million: 5.0,
    output_per_million: 25.0,
    cached_input_per_million: 0.5,
    cache_write_per_million: 6.25,
  },
  'anthropic:claude-opus-4-7': {
    input_per_million: 5.0,
    output_per_million: 25.0,
    cached_input_per_million: 0.5,
    cache_write_per_million: 6.25,
  },
  'anthropic:claude-opus-4-6': {
    input_per_million: 5.0,
    output_per_million: 25.0,
    cached_input_per_million: 0.5,
    cache_write_per_million: 6.25,
  },
  'anthropic:claude-sonnet-5-5': {
    input_per_million: 2.0,
    output_per_million: 10.0,
    cached_input_per_million: 0.1,
    cache_write_per_million: 2.5,
  },
  'anthropic:claude-sonnet-5': {
    input_per_million: 2.0,
    output_per_million: 10.0,
    cached_input_per_million: 0.2,
    cache_write_per_million: 2.5,
  },
  'anthropic:claude-sonnet-4-6': {
    input_per_million: 3.0,
    output_per_million: 15.0,
    cached_input_per_million: 0.3,
    cache_write_per_million: 3.75,
  },
  // The base tier, for a prompt of 100,000 tokens or fewer. A longer prompt
  // pays five times each rate, which this row under-counts.
  'anthropic:claude-haiku-5-5': {
    input_per_million: 0.1,
    output_per_million: 0.5,
    cached_input_per_million: 0.01,
    cache_write_per_million: 0.125,
  },
  'anthropic:claude-haiku-4-5': {
    input_per_million: 1.0,
    output_per_million: 5.0,
    cached_input_per_million: 0.1,
    cache_write_per_million: 1.25,
  },

  // OpenAI Standard-tier list prices, checked 2026-10-18 against
  // https://developers.openai.com/api/docs/pricing. The gpt-6 rows are the
  // short-context base tier (272K input tokens or fewer); a longer prompt
  // pays more, which these rows under-count.
  'openai:gpt-6-astra': {
    input_per_million: 10.0,
    output_per_million: 50.0,
    cached_input_per_million: 1.0,
    cache_write_per_million: 12.5,
  },
  'openai:gpt-6.1-sol': {
    input_per_million: 2.0,
    output_per_million: 10.0,
    cached_input_per_million: 0.1,
    cache_write_per_million: 2.5,
  },
  'openai:gpt-6-luna': {
    input_per_million: 0.1,
    output_per_million: 0.5,
    cached_input_per_million: 0.01,
    cache_write_per_million: 0.125,
  },
  'openai:gpt-4o': {
    input_per_million: 2.5,
    output_per_million: 10.0,
    cached_input_per_million: 1.25,
  },
  'openai:gpt-4o-mini': {
    input_per_million: 0.15,
    output_per_million: 0.6,
    cached_input_per_million: 0.075,
  },

  // Gemini paid-tier list prices, checked 2026-10-18 against
  // https://ai.google.dev/gemini-api/docs/pricing (last updated 2026-10-16).
  // A cached token is the context-caching rate; the hourly storage charge has
  // no field here. Text input rates, since audio costs more on some models.
  // Gemini 3.8 Flash's rates hold through 2026-12-31 and double on 2027-01-01
  // (1.50 / 7.50 / 0.15). Gemini 4 Argon's launch rates ended on 2026-11-30,
  // and since 2026-12-15 Gemini Carbon answers its id at Carbon's rates, the
  // same ones, checked 2026-12-24 against
  // https://aistudio.google.com/docs/models/gemini-4-argon.
  'google:gemini-4-argon': {
    input_per_million: 4.0,
    output_per_million: 20.0,
    cached_input_per_million: 0.2,
  },
  'google:gemini-3.8-flash': {
    input_per_million: 0.75,
    output_per_million: 3.75,
    cached_input_per_million: 0.075,
  },
  'google:gemini-3.5-flash-lite': {
    input_per_million: 0.3,
    output_per_million: 2.5,
    cached_input_per_million: 0.03,
  },
  // The base tier, for a prompt of 200,000 tokens or fewer. A longer prompt
  // pays more, which this row under-counts.
  'google:gemini-2.5-pro': {
    input_per_million: 1.25,
    output_per_million: 10.0,
    cached_input_per_million: 0.125,
  },
  'google:gemini-2.5-flash': {
    input_per_million: 0.3,
    output_per_million: 2.5,
    cached_input_per_million: 0.03,
  },
})

/**
 * Build the `provider:model_id` key used to look up a pricing table entry.
 */
export function pricing_key(provider: string, model_id: string): string {
  return `${provider}:${model_id}`
}

/**
 * Round a dollar amount to 6 decimal places.
 *
 * Per-token rates produce long floating-point tails; 6 places keeps
 * sub-cent precision without leaking binary rounding noise into reports.
 */
export function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6
}

/**
 * The breakdown for a turn whose model has no pricing entry.
 *
 * Free providers (ollama, lmstudio) still report an all-zero, estimated
 * breakdown; a priced provider missing a table entry returns undefined so the
 * caller can surface a `pricing_missing` event instead of a fake zero.
 */
function missing_pricing_breakdown(provider: string): CostBreakdown | undefined {
  if (!FREE_PROVIDERS.has(provider)) return undefined
  return {
    total_usd: 0,
    input_usd: 0,
    output_usd: 0,
    currency: 'USD',
    is_estimate: true,
  }
}

/**
 * Split reasoning tokens between a surfaced `reasoning_usd` field and the
 * output total.
 *
 * With a dedicated `reasoning_per_million` rate the reasoning cost is surfaced
 * separately and left out of output; without one it rolls into output at the
 * output rate. Absent reasoning tokens leave output untouched and surface
 * nothing.
 */
function apply_reasoning_cost(
  plain_output_usd_raw: number,
  reasoning: number,
  has_reasoning_rate: boolean,
  reasoning_usd_raw: number,
): { output_usd_raw: number; surface_reasoning_usd: number | undefined } {
  if (reasoning > 0) {
    if (has_reasoning_rate) {
      return { output_usd_raw: plain_output_usd_raw, surface_reasoning_usd: round6(reasoning_usd_raw) }
    }
    return {
      output_usd_raw: plain_output_usd_raw + reasoning_usd_raw,
      surface_reasoning_usd: undefined,
    }
  }
  return { output_usd_raw: plain_output_usd_raw, surface_reasoning_usd: undefined }
}

/**
 * Compute a CostBreakdown for a single turn's usage.
 *
 * Returns undefined when pricing is absent AND the provider is not free. Free
 * providers (ollama, lmstudio) return an all-zero breakdown even with no
 * pricing entry. Callers are responsible for deduplicating pricing_missing
 * trajectory events across turns within a single generate call.
 *
 * Fields are omitted (not zeroed) when the corresponding usage is 0 for the
 * input call.
 */
export function compute_cost(
  usage: UsageTotals,
  pricing: Pricing | undefined,
  provider: string,
): CostBreakdown | undefined {
  if (pricing === undefined) return missing_pricing_breakdown(provider)

  const cached = usage.cached_input_tokens ?? 0
  const cache_write = usage.cache_write_tokens ?? 0
  const write_1h = Math.min(cache_write, usage.cache_write_1h_tokens ?? 0)
  const reasoning = usage.reasoning_tokens ?? 0

  const fresh_input = Math.max(0, usage.input_tokens - cached - cache_write)
  const cached_rate = pricing.cached_input_per_million ?? pricing.input_per_million
  const cache_write_rate = pricing.cache_write_per_million ?? pricing.input_per_million
  const cache_write_1h_rate =
    pricing.cache_write_1h_per_million ?? pricing.input_per_million * CACHE_WRITE_1H_MULTIPLIER
  const reasoning_rate = pricing.reasoning_per_million ?? pricing.output_per_million

  const input_usd_raw = (fresh_input * pricing.input_per_million) / 1e6
  const cached_usd_raw = (cached * cached_rate) / 1e6
  const cache_write_usd_raw =
    ((cache_write - write_1h) * cache_write_rate + write_1h * cache_write_1h_rate) / 1e6
  const reasoning_usd_raw = (reasoning * reasoning_rate) / 1e6
  const plain_output_tokens = Math.max(0, usage.output_tokens - reasoning)
  const plain_output_usd_raw = (plain_output_tokens * pricing.output_per_million) / 1e6

  const { output_usd_raw, surface_reasoning_usd } = apply_reasoning_cost(
    plain_output_usd_raw,
    reasoning,
    pricing.reasoning_per_million !== undefined,
    reasoning_usd_raw,
  )

  const total_raw =
    input_usd_raw +
    cached_usd_raw +
    cache_write_usd_raw +
    (surface_reasoning_usd !== undefined ? reasoning_usd_raw : 0) +
    output_usd_raw

  const breakdown: CostBreakdown = {
    total_usd: round6(total_raw),
    input_usd: round6(input_usd_raw),
    output_usd: round6(output_usd_raw),
    currency: 'USD',
    is_estimate: true,
  }
  if (cached > 0) breakdown.cached_input_usd = round6(cached_usd_raw)
  if (cache_write > 0) breakdown.cache_write_usd = round6(cache_write_usd_raw)
  if (surface_reasoning_usd !== undefined) breakdown.reasoning_usd = surface_reasoning_usd
  return breakdown
}

/**
 * Split a reported total cost into an input/output cost breakdown, weighted
 * by token counts.
 *
 * Cache-read and cache-write tokens are cheaper and pricier respectively
 * than base input tokens, so they're weighted by `CACHE_READ_MULTIPLIER`
 * and `CACHE_WRITE_MULTIPLIER` (`CACHE_WRITE_1H_MULTIPLIER` for the
 * one-hour part of the writes) before the total is distributed
 * proportionally across all weighted components. The total is what the
 * provider charged and the split is estimated, so the breakdown keeps
 * `is_estimate: true`. Returns an all-zero estimate when there's no usage or
 * no cost to distribute.
 */
export function decompose_total_cost(
  total_cost_usd: number,
  usage: UsageTotals,
): CostBreakdown {
  const input = Math.max(0, usage.input_tokens)
  const output = Math.max(0, usage.output_tokens)
  const cached = Math.max(0, usage.cached_input_tokens ?? 0)
  const cache_write = Math.max(0, usage.cache_write_tokens ?? 0)
  const write_1h = Math.min(cache_write, Math.max(0, usage.cache_write_1h_tokens ?? 0))

  const base_input = Math.max(0, input - cached - cache_write)

  const input_weight = base_input
  const output_weight = output
  const cached_weight = cached * CACHE_READ_MULTIPLIER
  const cache_write_weight =
    (cache_write - write_1h) * CACHE_WRITE_MULTIPLIER + write_1h * CACHE_WRITE_1H_MULTIPLIER

  const total_weight = input_weight + output_weight + cached_weight + cache_write_weight

  if (total_weight === 0 || total_cost_usd === 0) {
    return {
      total_usd: total_cost_usd,
      input_usd: 0,
      output_usd: 0,
      currency: 'USD',
      is_estimate: true,
    }
  }

  const input_usd = (total_cost_usd * input_weight) / total_weight
  const output_usd = (total_cost_usd * output_weight) / total_weight
  const cached_usd_raw = (total_cost_usd * cached_weight) / total_weight
  const cache_write_usd_raw = (total_cost_usd * cache_write_weight) / total_weight

  const breakdown: CostBreakdown = {
    total_usd: total_cost_usd,
    input_usd,
    output_usd,
    currency: 'USD',
    is_estimate: true,
  }
  if (cached > 0) breakdown.cached_input_usd = cached_usd_raw
  if (cache_write > 0) breakdown.cache_write_usd = cache_write_usd_raw
  return breakdown
}
