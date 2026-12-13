/**
 * Google Gemini provider adapter.
 *
 * Wraps @ai-sdk/google as an optional peer. Levels go through the AI SDK's
 * own `reasoning` option, which @ai-sdk/google maps per model: `thinkingLevel`
 * on Gemini 3 and a `thinkingBudget` on Gemini 2.5. Explicit `'none'` derives
 * a zero budget directly because the peer would downgrade portable `none`.
 */

import type { EffortLevel, ProviderInit, UsageTotals } from '../types.js'
import {
  default_normalize_usage,
  load_optional_peer,
  missing_config_error,
  translate_effort_to_sdk_reasoning,
  type AiSdkProviderAdapter,
  type ProviderCapability,
  type RawProviderUsage,
} from './types.js'

type GoogleSdk = {
  createGoogleGenerativeAI: (config: {
    apiKey?: string
    baseURL?: string
  }) => (model_id: string) => unknown
}

/**
 * Normalize Google's raw usage payload into UsageTotals.
 */
export function normalize_google_usage(raw: RawProviderUsage | undefined): UsageTotals {
  // Google never reports cache-write tokens, and `default_normalize_usage` only
  // sets that field when the raw payload carries it, so the default is exact.
  return default_normalize_usage(raw)
}

/**
 * Translate an effort for Google's ai_sdk peer. Portable `none` becomes the
 * lowest level on this peer, so an explicit off request instead derives a zero
 * thinking budget beneath the caller's provider options.
 */
function translate_google_effort(effort: EffortLevel | undefined) {
  if (effort === 'none') {
    return {
      provider_options: { google: { thinkingConfig: { thinkingBudget: 0 } } },
      effort_ignored: false,
    }
  }
  return translate_effort_to_sdk_reasoning(effort)
}

const SUPPORTED: ReadonlySet<ProviderCapability> = new Set([
  'text',
  'tools',
  'schema',
  'streaming',
  'image_input',
  'reasoning',
])

/**
 * Build the Google ai_sdk adapter: validates the required api_key and lazily
 * loads @ai-sdk/google to build models.
 */
export const create_google_adapter = (init: ProviderInit): AiSdkProviderAdapter => {
  const api_key = typeof init.api_key === 'string' ? init.api_key : ''
  if (api_key.length === 0) {
    throw missing_config_error('google', 'api_key', 'process.env.GOOGLE_API_KEY')
  }
  const base_url = typeof init.base_url === 'string' ? init.base_url : undefined

  return {
    kind: 'ai_sdk',
    name: 'google',
    async build_model(model_id: string): Promise<unknown> {
      const sdk = await load_optional_peer<GoogleSdk>('@ai-sdk/google')
      const config: { apiKey: string; baseURL?: string } = { apiKey: api_key }
      if (base_url !== undefined) config.baseURL = base_url
      const provider = sdk.createGoogleGenerativeAI(config)
      return provider(model_id)
    },
    translate_effort: translate_google_effort,
    normalize_usage: normalize_google_usage,
    supports: (capability) => SUPPORTED.has(capability),
    prompt_cache: 'automatic',
  }
}
