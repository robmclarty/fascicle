/**
 * A Chat Completions server under a name of its own.
 *
 * `openai_compatible` makes a factory for `custom_providers`, so that a gateway
 * or a server on your own machine doesn't have to pass for `openai`. The name
 * goes on its prices, its events, its errors, and its `provider_options`, and
 * one engine can hold several such servers.
 *
 * It builds a dialect of the shared native core with what most of these servers
 * take: `max_tokens` for the token limit, and usage that's asked for on a stream
 * and may be missing. The key is optional, since a local server rarely asks for
 * one. It checks the address and the key the way the engine checks those of a
 * built-in provider, because the engine hands a custom factory its config as it
 * is.
 */

import type { ProviderInit } from '../types.js'
import { read_dialect_init } from './native_shared.js'
import { create_openai_compatible_adapter } from './openai_compatible_native.js'
import {
  missing_config_error,
  read_init_fetch,
  refuse_credentials_in_base_url,
  refuse_unsendable_credentials,
  trim_credentials,
  type ProviderFactory,
} from './types.js'

/**
 * What a Chat Completions server is called, and what it can do beyond the
 * common ground. The address and the key can wait for `create_engine`, whose
 * `providers.<name>` takes `base_url`, `api_key`, and `fetch`.
 */
export type OpenAICompatibleConfig = {
  /** The name that you register the provider under. */
  readonly name: string
  /**
   * The server's address, with the `/v1` that most of them end on. A `base_url`
   * under `providers.<name>` takes its place.
   */
  readonly base_url?: string
  /**
   * Whether the server can hold its answer to a JSON schema. A call with a
   * schema and no tools then sends it as `response_format`. Without this the
   * schema goes in the prompt alone, since a server that doesn't know the field
   * may refuse the call.
   */
  readonly structured_output?: boolean
  /**
   * How many turns may have a tool call read out of the model's text, when
   * neither the call nor the engine's defaults say. It's 0 without this, and
   * `ollama` and `lmstudio` have 3.
   */
  readonly tool_call_repair_attempts?: number
}

/**
 * Make the factory for a server that speaks OpenAI's Chat Completions, to
 * register under `custom_providers` by the name in `config`. The key goes out
 * as a bearer token when `providers.<name>.api_key` holds one, and no
 * `authorization` header goes out otherwise.
 */
export function openai_compatible(config: OpenAICompatibleConfig): ProviderFactory {
  const { name, base_url: usual_base_url = '', ...abilities } = config
  return (init: ProviderInit) => {
    const { api_key, base_url } = read_dialect_init(trim_credentials(init), usual_base_url)
    if (base_url.length === 0) {
      throw missing_config_error(name, 'base_url', 'an address that ends in /v1')
    }
    refuse_credentials_in_base_url(name, { base_url })
    refuse_unsendable_credentials(name, { api_key })
    return create_openai_compatible_adapter({
      ...abilities,
      name,
      base_url,
      auth: api_key.length > 0 ? { kind: 'bearer', api_key } : { kind: 'none' },
      token_limit_field: 'max_tokens',
      stream_include_usage: true,
      tolerant_usage: true,
      reports_cost: false,
      ...read_init_fetch(init),
    })
  }
}
