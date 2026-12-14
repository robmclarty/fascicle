/**
 * LM Studio provider adapter.
 *
 * Dispatches on `transport`: the default 'native' backend builds the lmstudio
 * dialect of the shared OpenAI-compatible core and needs no peer, while
 * 'ai_sdk' wraps @ai-sdk/openai-compatible as an optional peer. Native sends
 * no auth, `max_tokens` as
 * the token-limit field, and tolerant usage, since a local server that omits
 * or approximates token counts is a fact of local-first running, not a broken
 * response. LM Studio exposes an OpenAI-compatible local server; base_url is
 * required on both transports. Both branches declare `image_input`, because
 * each sends an image part as an `image_url` content part: through
 * @ai-sdk/openai-compatible on ai_sdk, and through the shared core on native.
 * Reasoning effort differs by transport: the
 * ai_sdk branch drops it and records `effort_ignored`, while the native
 * branch sends it as the flat `reasoning_effort` field through the shared
 * core and leaves the server to honor or ignore it.
 */

import type { EffortLevel, ProviderInit } from '../types.js'
import {
  LOCAL_TOOL_CALL_REPAIR_ATTEMPTS,
  load_optional_peer,
  missing_config_error,
  normalize_local_usage,
  read_init_fetch,
  resolve_transport,
  type AiSdkProviderAdapter,
  type EffortTranslation,
  type NativeProviderAdapter,
  type ProviderAdapter,
  type ProviderCapability,
} from './types.js'
import {
  create_openai_compatible_adapter,
  type OpenAICompatibleDialect,
} from './openai_compatible_native.js'

type OpenaiCompatibleSdk = {
  createOpenAICompatible: (config: {
    name: string
    baseURL: string
    apiKey?: string
    includeUsage?: boolean
    fetch?: typeof fetch
  }) => (model_id: string) => unknown
}

/**
 * LM Studio has no reasoning-effort control, so every non-`none` level is
 * reported as ignored and no provider option is emitted.
 */
export function translate_lmstudio_effort(effort: EffortLevel | undefined): EffortTranslation {
  const ignored = effort !== undefined && effort !== 'none'
  return { provider_options: {}, effort_ignored: ignored }
}

/**
 * Normalize LM Studio's raw usage payload into UsageTotals: the shared
 * local-backend mapper, since LM Studio never reports cache or reasoning
 * tokens.
 */
export const normalize_lmstudio_usage = normalize_local_usage

const SUPPORTED: ReadonlySet<ProviderCapability> = new Set([
  'text',
  'tools',
  'schema',
  'streaming',
  // LM Studio's OpenAI-compatible server supports native constrained decoding
  // via a json_schema response format, surfaced through the AI SDK
  // responseFormat. Prefer it over the unreliable text-extraction path.
  'structured_output',
  // @ai-sdk/openai-compatible carries an image part to the server as an
  // `image_url` content part. The capability says the transport carries an
  // image; reading it is up to the model that the server has loaded.
  'image_input',
])

/**
 * Build the LM Studio adapter, picking the native or ai_sdk backend per the
 * resolved `transport`.
 */
export const create_lmstudio_adapter = (init: ProviderInit): ProviderAdapter => {
  if (resolve_transport(init, 'lmstudio', 'native') === 'native') {
    return create_lmstudio_native_adapter(init)
  }
  return create_lmstudio_ai_sdk_adapter(init)
}

/**
 * Build the lmstudio dialect and hand it to the shared OpenAI-compatible
 * core: no auth, the `max_tokens` token-limit field, and tolerant usage. The
 * base_url guard mirrors the ai_sdk branch; the core has no api_key to check
 * under `auth: { kind: 'none' }`.
 */
const create_lmstudio_native_adapter = (init: ProviderInit): NativeProviderAdapter => {
  const base_url = typeof init.base_url === 'string' ? init.base_url : ''
  if (base_url.length === 0) {
    throw missing_config_error('lmstudio', 'base_url', 'http://localhost:1234/v1')
  }
  const dialect: OpenAICompatibleDialect = {
    name: 'lmstudio',
    base_url,
    auth: { kind: 'none' },
    token_limit_field: 'max_tokens',
    stream_include_usage: true,
    tolerant_usage: true,
    reports_cost: false,
    clamp_effort: true,
    structured_output: true,
    tool_call_repair_attempts: LOCAL_TOOL_CALL_REPAIR_ATTEMPTS,
    ...read_init_fetch(init),
  }
  return create_openai_compatible_adapter(dialect)
}

/**
 * Build the LM Studio ai_sdk adapter: validates the required base_url and
 * lazily loads @ai-sdk/openai-compatible to build models.
 */
const create_lmstudio_ai_sdk_adapter = (init: ProviderInit): AiSdkProviderAdapter => {
  const base_url = typeof init.base_url === 'string' ? init.base_url : ''
  if (base_url.length === 0) {
    throw missing_config_error('lmstudio', 'base_url', 'http://localhost:1234/v1')
  }

  return {
    kind: 'ai_sdk',
    name: 'lmstudio',
    async build_model(model_id: string): Promise<unknown> {
      const sdk = await load_optional_peer<OpenaiCompatibleSdk>('@ai-sdk/openai-compatible')
      // Without includeUsage the OpenAI streaming protocol omits usage from
      // SSE responses entirely (stream_options.include_usage), so streamed
      // calls would report zero tokens on spec-strict servers.
      const provider = sdk.createOpenAICompatible({
        name: 'lmstudio',
        baseURL: base_url,
        includeUsage: true,
        ...read_init_fetch(init),
      })
      return provider(model_id)
    },
    translate_effort: translate_lmstudio_effort,
    normalize_usage: normalize_lmstudio_usage,
    supports: (capability) => SUPPORTED.has(capability),
    tool_call_repair_attempts: LOCAL_TOOL_CALL_REPAIR_ATTEMPTS,
  }
}
