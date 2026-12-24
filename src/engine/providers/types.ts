/**
 * Shared provider-adapter shape.
 *
 * Each file under src/engine/providers/ exports a factory that accepts a
 * ProviderInit shape and returns a ProviderAdapter. Factories are
 * synchronous; build_model is async so SDK loading is deferred until a model
 * is actually needed. A missing peer dependency surfaces on the first
 * build_model call as a plain Error naming the peer and its install command
 * (see missing_peer_error).
 *
 * Only the ai_sdk transport module (providers/ai_sdk/invoke.ts) may import
 * from `ai` or invoke generateText/streamText. ai_sdk adapters build the
 * provider model and translate parameters; they do not orchestrate the call.
 */

import type {
  CacheSetting,
  ResolvedModel,
  EffortLevel,
  GenerateOptions,
  GenerateResult,
  ProviderInit,
  TurnRequest,
  TurnResult,
  UsageTotals,
} from '../types.js'
import { engine_config_error } from '../errors.js'

/**
 * Which backend a provider factory returns: 'ai_sdk' wraps the Vercel AI SDK
 * provider package, 'native' talks to the provider's HTTP API directly. The
 * provider name stays the same across transports so pricing keys and usage
 * fields carry over; only the wire implementation changes.
 */
export type ProviderTransport = 'ai_sdk' | 'native'

/**
 * Read the `transport` selector off a provider init, returning `fallback`
 * when it is unset.
 *
 * Each factory names its own fallback, since the default transport differs
 * by provider. An explicit `transport` comes back untouched, and anything but
 * the two known backends throws at construction so a typo fails loud instead
 * of silently running the default.
 */
export function resolve_transport(
  init: ProviderInit,
  provider: string,
  fallback: ProviderTransport,
): ProviderTransport {
  const raw = init['transport']
  if (raw === undefined) return fallback
  if (raw === 'ai_sdk' || raw === 'native') return raw
  throw new engine_config_error(
    `${provider} provider: transport must be 'ai_sdk' or 'native', got ${JSON.stringify(raw)}`,
    provider,
  )
}

export type EffortTranslation = {
  // Outer keys are provider names, inner records hold per-provider settings,
  // matching the two-level shape merge_provider_options expects.
  provider_options: Record<string, Record<string, unknown>>
  effort_ignored: boolean
  // A level for the AI SDK's own `reasoning` call option, which the provider
  // package maps per model. Left out, the SDK uses the provider's default.
  reasoning?: EffortLevel | 'provider-default'
  // One option the adapter cannot carry, with the reason naming any keys it
  // groups. generate emits it through the per-call option_ignored dedup.
  option_ignored?: { option: string; reason?: string }
}

/**
 * Hand effort to the AI SDK's `reasoning` option and build no provider
 * options of its own, so the provider package maps each level per model from
 * the capability table it keeps (adaptive thinking or a budget for Claude,
 * `thinkingLevel` or a budget for Gemini, `reasoningEffort` for OpenAI).
 * Unset and `none` send neither, leaving the SDK's provider default in place.
 * The anthropic ai_sdk adapter translates this way directly. An adapter with
 * its own off field uses this mapping for unset and for every other level.
 */
export function translate_effort_to_sdk_reasoning(effort: EffortLevel | undefined): EffortTranslation {
  if (effort === undefined || effort === 'none') return { provider_options: {}, effort_ignored: false }
  return { provider_options: {}, effort_ignored: false, reasoning: effort }
}

export type ProviderCapability =
  | 'text'
  | 'tools'
  | 'schema'
  | 'streaming'
  | 'image_input'
  | 'reasoning'
  // Provider performs native constrained decoding (the AI SDK responseFormat /
  // Output.object path), as opposed to the prompt-for-JSON-then-extract path.
  // Distinct from 'schema': every provider can satisfy a schema via repair, but
  // only some constrain the decode to it.
  | 'structured_output'

/**
 * How an adapter caches prompts, which decides what a call's `cache` setting
 * does on it. `'with_tools'` caches for five minutes by default on a call
 * with tools, `'opt_in'` caches only when the call or the engine asks, and
 * `'automatic'` marks a provider that caches on its own, so an explicit
 * setting is ignored. An adapter that declares nothing requests no caching.
 */
type PromptCacheDeclaration = 'with_tools' | 'opt_in' | 'automatic'

export type RawProviderUsage = {
  input_tokens?: number
  output_tokens?: number
  reasoning_tokens?: number
  cached_input_tokens?: number
  cache_write_tokens?: number
  // The Vercel AI SDK also surfaces details via *Details containers; adapters
  // accept the flattened shape above for testability.
  input_token_details?: {
    cached_tokens?: number
    cache_creation_input_tokens?: number
  }
  output_token_details?: {
    reasoning_tokens?: number
  }
  [k: string]: unknown
}

export type AiSdkProviderAdapter = {
  readonly kind: 'ai_sdk'
  readonly name: string
  // The key the adapter's package writes providerMetadata under, which is
  // the only key a reasoning part may carry to be sent back. Defaults
  // to `name`; a custom adapter over a built-in package (@ai-sdk/anthropic on
  // Vertex, say) can't take the built-in name, so it sets the package's key.
  readonly metadata_key?: string
  readonly build_model: (model_id: string) => Promise<unknown>
  readonly translate_effort: (
    effort: EffortLevel | undefined,
    provider_options?: Readonly<Record<string, unknown>>,
  ) => EffortTranslation
  /**
   * Map the SDK's usage to UsageTotals. The engine also hands it the step's
   * `providerMetadata`, for a split that the SDK's usage object leaves out.
   */
  readonly normalize_usage: (raw: RawProviderUsage | undefined, provider_metadata?: unknown) => UsageTotals
  readonly supports: (capability: ProviderCapability) => boolean
  readonly prompt_cache?: PromptCacheDeclaration
  /**
   * The salvage budget a call on this adapter gets when neither the call nor
   * the engine's defaults set `tool_call_repair_attempts`. An adapter that
   * declares nothing gets 0, which is salvage off.
   */
  readonly tool_call_repair_attempts?: number
  /**
   * Turn the call's resolved cache setting into call-level provider options,
   * given the caller's own (engine defaults merged with the call's). The
   * engine lays the result over the caller's options, key by key under each
   * provider, so a key the hook returns replaces the caller's value for it.
   * Precedence is the hook's to settle: it returns nothing for a key the
   * caller's value should win, and folds the caller's entries into an object
   * it returns when both have to reach the wire. An adapter that declares
   * `'with_tools'` or `'opt_in'` without this hook asks for no cache, as one
   * that declares nothing.
   */
  readonly translate_cache?: (
    cache: CacheSetting,
    provider_options: Readonly<Record<string, unknown>> | undefined,
  ) => Record<string, Record<string, unknown>>
}

/**
 * Raw-HTTP transport: implements a single turn against a provider's own
 * API with zero `ai` / `@ai-sdk/*` in its module graph. generate.ts wraps
 * invoke_turn in retry + classification + abort, so a native adapter owns only
 * request/response mapping (and streaming via TurnRequest.dispatch_chunk); it
 * MUST NOT implement its own retry. classify_error optionally overrides the
 * shared classifier; dispose is optional (keep-alive agents, connection pools).
 */
export type NativeProviderAdapter = {
  readonly kind: 'native'
  readonly name: string
  readonly invoke_turn: (req: TurnRequest) => Promise<TurnResult>
  readonly supports: (capability: ProviderCapability) => boolean
  readonly prompt_cache?: PromptCacheDeclaration
  /** The salvage budget this adapter declares, as on AiSdkProviderAdapter. */
  readonly tool_call_repair_attempts?: number
  readonly dispose?: () => Promise<void>
  readonly classify_error?: (err: unknown) => unknown
}

export type ExternalAgentAdapter = {
  readonly kind: 'external'
  readonly name: string
  readonly generate: <t>(
    opts: GenerateOptions<t>,
    resolved: ResolvedModel,
  ) => Promise<GenerateResult<t>>
  readonly dispose: () => Promise<void>
  readonly supports: (capability: ProviderCapability) => boolean
}

export type ProviderAdapter =
  | AiSdkProviderAdapter
  | NativeProviderAdapter
  | ExternalAgentAdapter

export type ProviderFactory = (init: ProviderInit) => ProviderAdapter

/**
 * Map raw provider usage to UsageTotals, the mapper most adapters share.
 *
 * Missing usage zeroes the totals. Optional fields (reasoning and cache
 * tokens) are set only when the raw payload carries them, reading the
 * flattened field first and the AI SDK's *_details container second.
 */
export function default_normalize_usage(
  raw: RawProviderUsage | undefined,
): UsageTotals {
  if (raw === undefined) return { input_tokens: 0, output_tokens: 0 }
  const input_tokens = typeof raw.input_tokens === 'number' ? raw.input_tokens : 0
  const output_tokens = typeof raw.output_tokens === 'number' ? raw.output_tokens : 0
  const totals: UsageTotals = { input_tokens, output_tokens }
  if (typeof raw.reasoning_tokens === 'number') totals.reasoning_tokens = raw.reasoning_tokens
  else if (typeof raw.output_token_details?.reasoning_tokens === 'number') {
    totals.reasoning_tokens = raw.output_token_details.reasoning_tokens
  }
  if (typeof raw.cached_input_tokens === 'number') totals.cached_input_tokens = raw.cached_input_tokens
  else if (typeof raw.input_token_details?.cached_tokens === 'number') {
    totals.cached_input_tokens = raw.input_token_details.cached_tokens
  }
  if (typeof raw.cache_write_tokens === 'number') totals.cache_write_tokens = raw.cache_write_tokens
  else if (typeof raw.input_token_details?.cache_creation_input_tokens === 'number') {
    totals.cache_write_tokens = raw.input_token_details.cache_creation_input_tokens
  }
  return totals
}

/**
 * The salvage budget that the local backends (Ollama, LM Studio) declare. A
 * local runtime is where a model writes its tool call into the text, so
 * salvage is on there unless a call or the engine's defaults say otherwise.
 * Each salvaged turn spends one, so three covers a model that slips now and
 * then, and a runtime that never returns a structured call still runs out.
 */
export const LOCAL_TOOL_CALL_REPAIR_ATTEMPTS = 3

/**
 * Usage mapper for local backends (Ollama, LM Studio) whose servers never
 * report cache or reasoning tokens: default-normalize, then strip those
 * fields so a stray *_details container cannot invent them.
 */
export function normalize_local_usage(raw: RawProviderUsage | undefined): UsageTotals {
  const base = default_normalize_usage(raw)
  delete base.cached_input_tokens
  delete base.cache_write_tokens
  delete base.cache_write_1h_tokens
  delete base.reasoning_tokens
  return base
}

/**
 * Read the `fetch` a provider was configured with, as a record to spread
 * into whatever makes the requests: a native turn's request, a dialect, or
 * an AI SDK factory's config, all of which spell the key `fetch`. The record
 * is empty when the init carries none, which leaves the global in use.
 */
export function read_init_fetch(init: ProviderInit): { fetch?: typeof fetch } {
  return typeof init.fetch === 'function' ? { fetch: init.fetch } : {}
}

/**
 * The error for a provider config that's missing a value the provider can't
 * run without. It names the key to pass to create_engine and where the value
 * usually comes from, an environment variable or a local server's address.
 * It says "pass" because the engine never reads the environment itself.
 */
export function missing_config_error(
  provider: string,
  key: string,
  usual: string,
): engine_config_error {
  return new engine_config_error(
    `${provider} provider requires a non-empty ${key}: pass providers.${provider}.${key} to create_engine, usually ${usual}`,
    provider,
  )
}

/** The built-in providers that send no credentials of their own. */
const KEYLESS_PROVIDERS: ReadonlySet<string> = new Set(['ollama', 'lmstudio'])

/**
 * Whether `base_url` puts a user name or password before its host, with a
 * scheme or without one, as `http://user:pass@host` and `user@host:11434`
 * do. Only the authority counts, the part before the first `/`, `?`, or `#`,
 * so an `@` in a path or a query isn't one.
 */
function has_userinfo(base_url: string): boolean {
  const scheme_end = base_url.indexOf('://')
  const rest = scheme_end === -1 ? base_url : base_url.slice(scheme_end + 3)
  const authority_end = rest.search(/[/?#]/)
  const authority = authority_end === -1 ? rest : rest.slice(0, authority_end)
  return authority.includes('@')
}

/**
 * Throw `engine_config_error` for a built-in provider whose `base_url` holds
 * a user name or password. Node's fetch refuses to send a request to such a
 * URL, and its error repeats the whole URL, credentials included, so the
 * engine refuses it as it's built, without repeating the URL.
 */
export function refuse_credentials_in_base_url(provider: string, init: ProviderInit): void {
  const base_url: unknown = init.base_url
  if (typeof base_url !== 'string' || !has_userinfo(base_url)) return
  const fix = KEYLESS_PROVIDERS.has(provider)
    ? `since the ${provider} provider sends no credentials`
    : `and pass the key as providers.${provider}.api_key`
  throw new engine_config_error(
    `${provider} provider's base_url holds a user name or password, which fetch refuses to send: take them out of base_url, ${fix}`,
    provider,
  )
}

/** The config fields that go out in a header and that nobody should see. */
const HEADER_CREDENTIALS = ['api_key', 'session_token'] as const

/**
 * A provider's init with the space around its key and session token taken
 * off, or the init itself when none is there.
 *
 * A key that was pasted, or read from a file, can bring a line break along at
 * either end. `fetch` trims a header, which is enough for a key that is sent
 * alone. One that goes after `Bearer ` has the break in the middle, and the
 * header is refused with an error that quotes the whole key.
 */
export function trim_credentials(init: ProviderInit): ProviderInit {
  let trimmed = init
  for (const field of HEADER_CREDENTIALS) {
    const value: unknown = init[field]
    if (typeof value !== 'string' || value === value.trim()) continue
    trimmed = { ...trimmed, [field]: value.trim() }
  }
  return trimmed
}

/**
 * Throw `engine_config_error` for a built-in provider whose key or session
 * token can't go in a header, such as one with a line break inside it. A
 * header refuses such a value with an error that quotes the whole of it, on
 * either transport, so the engine refuses it as it's built, without
 * repeating it. A line break at either end is off by then, since the engine
 * calls `trim_credentials` first.
 */
export function refuse_unsendable_credentials(provider: string, init: ProviderInit): void {
  for (const field of HEADER_CREDENTIALS) {
    const value: unknown = init[field]
    if (typeof value !== 'string') continue
    try {
      new Headers().set('authorization', value)
    } catch {
      throw new engine_config_error(
        `${provider} provider's ${field} holds a line break or another character that can't go in a header: check where providers.${provider}.${field} is read from`,
        provider,
      )
    }
  }
}

/**
 * Build the standard missing-peer error: names the package and the install
 * command so a missing peer is diagnosable from the message alone. Shared so
 * every optional-peer failure reads identically, whether the failing
 * `import()` names the peer directly (load_optional_peer below) or a local
 * module that reaches the peer through its own static import (the ai_sdk
 * turn seam in generate.ts, whose dynamic import must stay written in
 * generate.ts for its relative specifier to resolve correctly).
 */
export function missing_peer_error(peer_name: string, cause: unknown): Error {
  const detail = cause instanceof Error ? cause.message : JSON.stringify(cause)
  const message =
    `missing peer dependency '${peer_name}'. Install it with your package manager, e.g., \`pnpm add ${peer_name}\` or \`npm install ${peer_name}\`. Cause: ${detail}`
  return new Error(message, { cause })
}

/**
 * Dynamically import an optional peer dependency, rethrowing an import
 * failure via missing_peer_error so a missing peer is diagnosable from the
 * message alone.
 */
export async function load_optional_peer<t>(
  specifier: string,
): Promise<t> {
  let mod: unknown
  try {
    mod = await import(specifier)
  } catch (err: unknown) {
    throw missing_peer_error(specifier, err)
  }
  // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion
  return mod as t
}
