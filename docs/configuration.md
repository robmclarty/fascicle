# Configuration

Configuring the engine layer, so `create_engine(config)`, pricing, defaults, retry policy, and how per-call options merge over engine defaults.

## The Config Shape

```ts
type EngineConfig = {
  providers: ProviderConfigMap;
  custom_providers?: Record<string, ProviderFactory>;
  pricing?: PricingTable;
  defaults?: EngineDefaults;
  redact_capture?: (payload: CapturePayload) => unknown;   // scrub what `capture` records; see below

  // Legacy top-level defaults; prefer `defaults: { ... }`.
  default_retry?: RetryPolicy;
  default_effort?: EffortLevel;
  default_max_steps?: number;
};
```

Only `providers` is required.

`redact_capture` sees every payload that `capture` records before the trajectory does, for every call on the engine. That's each turn's `request_sent.request` and each reply's `response_received.content`, handed over as `{ kind: 'request' | 'response', step_index, data }`, where `data` is a fresh copy that you can change in place. Return what to record in its place, or `undefined` to record nothing:

```ts
const engine = create_engine({
  providers,
  redact_capture: ({ kind, data }) => (kind === 'request' ? scrub_emails(data) : data),
});
```

Under `'wire'` it also sees each body that goes out, as `{ kind: 'wire', step_index, data: { url, body } }`, and `request_wire` records the `url` and `body` of the object that it returns, so leaving out `url` drops a URL that carries a credential. Nothing it changes reaches the wire, since it works on a copy. It fails closed. A redactor that throws, or that returns a promise, records nothing for that payload, and the turn records `capture_redaction_failed` with the payload's kind, so nothing that it would have scrubbed gets written. It runs synchronously because the engine records as the turn goes out. It covers only what `capture` adds. A run's `model_chunk` events, a tool call's `input` and its result's `output`, and the `raw_text` that `schema_validation_failed` and `tool_call_salvaged` carry are recorded whether or not you capture, and never pass through it.

## Providers

`providers` is a name-keyed map of provider inits, and these are the eight built-in names:

```ts
type ProviderConfigMap = {
  anthropic?:   { api_key: string; base_url?: string; transport?: 'ai_sdk' | 'native'; fetch?: typeof fetch };
  openai?:      { api_key: string; base_url?: string; organization?: string; transport?: 'ai_sdk' | 'native'; fetch?: typeof fetch };
  google?:      { api_key: string; base_url?: string };
  ollama?:      { base_url: string; transport?: 'ai_sdk' | 'native'; fetch?: typeof fetch };
  lmstudio?:    { base_url: string; transport?: 'ai_sdk' | 'native'; fetch?: typeof fetch };
  openrouter?:  { api_key: string; base_url?: string; http_referer?: string; x_title?: string; transport?: 'ai_sdk' | 'native'; fetch?: typeof fetch };
  bedrock?:     { region: string; api_key?: string; access_key_id?: string; secret_access_key?: string; session_token?: string; base_url?: string; use_credential_chain?: boolean; credential_provider?: BedrockCredentialProvider };
  claude_cli?:  ClaudeCliProviderConfig;
};
```

`claude_cli` runs the `claude` binary as a subprocess, so it has settings the others don't, such as `omit_env` (names the subprocess never sees) and `sandbox` (hold its commands to a list of domains and the working directory). [cli.md](./cli.md#provider-config) lists every field, [Env Inheritance](./cli.md#env-inheritance) explains what the subprocess inherits, and [Sandboxing](./cli.md#sandboxing) covers the policy.

A provider that's absent from `providers` throws `provider_not_configured_error` at call time. Constructing an engine without a provider doesn't fail, and the failure is deferred to the first `generate` against it.

Five providers take an optional `transport` selector. `'native'` talks to the provider's own API directly over `fetch` with no peer to install, and `'ai_sdk'` wraps that provider's AI SDK peer. `anthropic`, `openrouter`, `ollama`, and `lmstudio` run on `'native'` when you leave it out, and `openai` runs on `'ai_sdk'`. `anthropic` native targets the Messages API. `openai`, `openrouter`, and `lmstudio` native ride a shared OpenAI Chat Completions core, and `ollama` native targets its own `/api/chat` endpoint. The provider name, pricing keys, and effort levels are the same on either transport, though each one puts a level on the wire its own way. See [providers.md](./providers.md#transport-picking-a-depth-1-backend).

The same five take an optional `fetch`, which makes the provider's requests in place of the global one on either transport. See [providers.md](./providers.md#fetch-reading-a-responses-headers).

Every provider's SDK is an optional peer dependency that loads on the first `generate` that runs on `ai_sdk`, and so is the shared `ai` package that the `ai_sdk` adapters wrap. The four providers that default to native load none of them unless you set `transport: 'ai_sdk'`. Install `ai` alongside the per-provider package rather than the per-provider package alone: the official `@ai-sdk/*` packages peer-depend on `zod`, not on `ai`, so nothing pulls it in for you. Install only the providers you use.

```bash
# install peers as needed
pnpm add ai @ai-sdk/openai
pnpm add ai @ai-sdk/google
pnpm add ai @ai-sdk/amazon-bedrock        # bedrock
# only with transport: 'ai_sdk', since these four default to native
pnpm add ai @ai-sdk/anthropic
pnpm add ai @openrouter/ai-sdk-provider   # openrouter
pnpm add ai ai-sdk-ollama
pnpm add ai @ai-sdk/openai-compatible     # lmstudio
# nothing to install on a native transport, or for claude_cli, which spawns the `claude` binary
```

Full per-provider notes live in [providers.md](./providers.md). The `claude_cli` adapter has its own guide in [cli.md](./cli.md).

## Custom Providers

`custom_providers` registers your own provider factories beyond the built-in set at construction time. For a server that speaks OpenAI's Chat Completions, `openai_compatible` makes the factory for you (see [providers.md](./providers.md#openai-compatible-servers-the-compat-recipe)). Keys are provider names, and each factory receives the same-named entry from `providers` as its init and may return an adapter of any kind: `ai_sdk` (wrap an AI SDK provider), `native` (raw HTTP implementing one model turn), or `external` (a backend that runs its own loop). The kinds and their contracts are documented in [providers.md](./providers.md#three-integration-depths); the example below returns an `ai_sdk` adapter, with `native` and `external` sketches under [Writing your own](./providers.md#writing-your-own).

```ts
import {
  create_engine,
  default_normalize_usage,
  type ProviderFactory,
} from 'fascicle';

const create_acme_adapter: ProviderFactory = (init) => {
  if (typeof init.api_key !== 'string' || init.api_key.length === 0) {
    throw new Error('acme requires api_key');
  }
  return {
    kind: 'ai_sdk',
    name: 'acme',
    build_model: async (model_id) => {
      const { createAcme } = await import('@acme/ai-sdk-provider');
      return createAcme({ apiKey: init.api_key })(model_id);
    },
    // effort is undefined when neither the call nor the engine defaults set it.
    translate_effort: (effort) => ({
      provider_options: {},
      effort_ignored: effort !== undefined && effort !== 'none',
    }),
    normalize_usage: default_normalize_usage,
    supports: (capability) =>
      capability === 'text' || capability === 'tools' || capability === 'streaming',
  };
};

const engine = create_engine({
  providers: { acme: { api_key: process.env.ACME_API_KEY ?? '' } },
  custom_providers: { acme: create_acme_adapter },
});
```

The rules:

- **Custom-first resolution.** A `providers` key is resolved against `custom_providers` first, then the built-ins.
- **Shadowing a built-in throws.** A `custom_providers` key that matches a built-in name (`anthropic`, `openai`, ...) throws `engine_config_error` at construction; there's no silent override.
- **Construction-time only.** Nothing registers at runtime, and your config object is the whole registry extension.
- **Validated like built-ins.** Factories run synchronously at `create_engine`, so throw from your factory on a bad init. Defer SDK or resource loading to the first call (`build_model` for `ai_sdk`-kind, `invoke_turn` for `native`-kind, `generate` for `external`-kind).

The factory and adapter types (`ProviderFactory`, `ProviderAdapter`, `AiSdkProviderAdapter`, `NativeProviderAdapter`, `ExternalAgentAdapter`, `ProviderCapability`, `ProviderTransport`) are exported from `fascicle`, alongside the neutral turn types (`TurnRequest`, `TurnResult`) and the `default_normalize_usage` helper, so a `kind: 'native'` adapter can be typed explicitly as `NativeProviderAdapter` rather than checked contextually through `ProviderFactory`. Because registration is plain config, a proprietary or workplace-private provider lives entirely in the consuming repo and never needs to enter the Fascicle tree.

## Registering a Provider after Construction: `with_providers`

No mutable runtime registry exists. When a provider only becomes known to you *after* the engine is built (a plugin that loads late, a tenant-supplied backend, a credential resolved by an async bootstrap), derive a new engine instead of mutating the old one:

```ts
const base = create_engine({
  providers: { anthropic: { api_key: process.env.ANTHROPIC_API_KEY ?? '' } },
});

// ...later, once the plugin's config is known:
const extended = base.with_providers(
  { acme: { api_key: pluginConfig.acmeKey } },
  { acme: create_acme_adapter },
);
```

`with_providers(providers, custom_providers?)` returns a **new** engine whose config is the base engine's config with `providers` and `custom_providers` shallow-merged by name over the originals (a same-named entry overrides). This keeps engines value-like: a mutable registry would make an engine's behavior depend on *when* you call it and blur which engine owns which adapters, so derivation is the answer instead.

- **The original engine is untouched.** `base` keeps exactly the providers, adapters, and pricing it had, and only `extended` sees the additions.
- **Everything else carries forward.** Construction-time pricing, `defaults`, and retry policy are inherited unchanged. (Runtime `register_price` mutations are *not*, because derivation is a pure function of the construction config, so re-register on the derived engine if you need them.)
- **Same rules re-run.** The merged config is re-validated with the same custom-first resolution and the same built-in shadow-throw; adding `{ openai: … }` to `custom_providers` still throws `engine_config_error`.
- **Fresh adapters, independent disposal.** Every adapter in the derived engine is constructed fresh from the merged config, including the ones the base already had. `extended.dispose()` tears down only the derived engine's adapters; `base` stays live, and vice versa. Dispose each engine you build.

## Reading Credentials from Env

The engine doesn't read `process.env`. Reading credentials from the environment is your harness's job, done once at its boundary and passed in as an explicit config object. The idiomatic pattern is a plain read of `process.env`:

```ts
import { create_engine } from 'fascicle';

const anthropic_key = process.env.ANTHROPIC_API_KEY;
const openai_key    = process.env.OPENAI_API_KEY;
const ollama_url    = process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434';

const engine = create_engine({
  providers: {
    ...(anthropic_key ? { anthropic: { api_key: anthropic_key } } : {}),
    ...(openai_key    ? { openai:    { api_key: openai_key    } } : {}),
    ollama: { base_url: ollama_url },
  },
  // More than one provider may be configured here, so name the default
  // explicitly; calls without a `provider` would otherwise throw
  // provider_required_error.
  defaults: { provider: 'ollama' },
});
```

The published library stays free of ambient env reads (the `no-process-env-in-core` rule enforces that inside `src/`), but your own harness is under no such constraint. The rule exists to keep `fascicle` itself env-free, not to dictate how you wire your program.

## Model and Provider: Two Axes

A model call has two orthogonal inputs, and they're the *only* inputs. No name resolution, alias table, or family catalog sits in between:

- **`model`**: *which* model, as an **opaque string** passed verbatim to the provider as its `model_id`. Use whatever id the provider expects (`claude-opus-5-5`, `gpt-6.1-sol`, `us.anthropic.claude-sonnet-4-20250514-v1:0`, `qwen3-coder:30b`). Fascicle doesn't interpret, rewrite, or maintain model names; a bad id surfaces as the provider's own "not found" error.
- **`provider`**: *how* to reach it (the transport), so `anthropic`, `openai`, `google`, `ollama`, `lmstudio`, `openrouter`, `bedrock`, `claude_cli`.

Both are accepted per-call on `generate(opts)` / `model_call({ ... })` and as engine defaults (`defaults.model`, `defaults.provider`). The remaining caller-shaped generation knobs (`temperature`, `max_tokens`, `top_p`, `turn_timeout_ms`, `prepare_step`) also ride per-call on both; all but `prepare_step` can be set as engine defaults too, with the per-call value winning.

### Resolution

No resolution step runs. `model` is sent straight through as the provider's `model_id`, and `provider` selects the adapter. The provider axis is resolved first, in this order: per-call `provider`, else `defaults.provider`, else the sole configured provider. With several providers configured and neither a per-call `provider` nor a default, nothing falls back. `generate` throws `provider_required_error` ("no provider specified: pass `provider` to generate() or set `defaults.provider`", naming the configured providers). If `model` is omitted and no `defaults.model` is set, `generate` throws `model_required_error`. A `provider` with no adapter configured on the engine throws `provider_not_configured_error`.

Neither a `provider:model` colon shorthand nor an `opus`/`sonnet` family shorthand exists, so pass the provider's real id (look it up in the provider's own docs). One exception: the `claude_cli` transport forwards the bare token to the CLI, which resolves `opus`/`sonnet`/`haiku` to the latest itself, so those still work for that provider.

If you want short names of your own, keep a plain map in your harness and look the id up before you call `generate`. Fascicle owns no such table on purpose.

## Pricing

Cost accounting is estimated per call from a `PricingTable` keyed by `provider:model_id`:

```ts
type Pricing = {
  input_per_million: number;
  output_per_million: number;
  cached_input_per_million?: number;
  cache_write_per_million?: number;
  cache_write_1h_per_million?: number;   // a one-hour cache write; twice the input price when unset
  reasoning_per_million?: number;
};
```

Default pricing ships for a set of common concrete ids (current Claude, GPT, and Gemini models), and you override or extend it:

```ts
const engine = create_engine({
  providers: { ... },
  pricing: {
    'anthropic:claude-opus-5-5': {
      input_per_million: 4,
      output_per_million: 20,
      cache_write_per_million: 5,
      cached_input_per_million: 0.2,
    },
  },
});

engine.register_price('openai', 'gpt-6.1-sol', {
  input_per_million: 2,
  output_per_million: 10,
});
```

Unpriced models hand you usage without cost. If a provider reports what a call cost, you don't need a row for it. `openrouter` on `transport: 'native'` records the charge that OpenRouter reports, and that charge wins over a row for the same model (see [providers.md](./providers.md#cost-estimation)). The `is_estimate: true` flag is always set, a reported total included. Pricing tables drift, and a reported total arrives as one number that Fascicle splits across input, output, and cache tokens by their weight, so the total is exact while the split is an estimate. Your accounting is the source of truth.

## Engine Defaults

`defaults` pre-fills per-call options so your `generate(...)` sites stay terse:

```ts
type EngineDefaults = {
  model?: string;
  provider?: string;
  system?: string;
  effort?: EffortLevel;
  cache?: 'off' | '5m' | '1h';                  // prompt caching; see "generate Options" below
  capture?: 'off' | 'turns' | 'wire';           // what a call records of its requests; see "generate Options" below
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  max_steps?: number;
  turn_timeout_ms?: number;
  retry_policy?: RetryPolicy;
  tool_error_policy?: 'feed_back' | 'throw';
  schema_repair_attempts?: number;
  tool_call_repair_attempts?: number;
  max_tool_calls_per_step?: number;
  truncated_turn_policy?: 'stop' | 'continue';
  provider_options?: Record<string, Record<string, unknown>>;
  ai_sdk_telemetry?: AiSdkTelemetrySettings;   // opt-in OTel for the ai_sdk transport; see "OpenTelemetry" below
};
```

Example:

```ts
const engine = create_engine({
  providers: { claude_cli: { auth_mode: 'oauth' } },
  defaults: {
    provider: 'claude_cli',
    model: 'sonnet',
    system: 'Reply in one short sentence. No preamble.',
    max_steps: 8,
    provider_options: {
      claude_cli: { tool_bridge: 'allowlist_only' },
    },
  },
});

// model and system are optional now:
const result = await engine.generate({ prompt: 'hello' });
```

### How Per-Call Options Win over Defaults

| Field                                                                              | Rule                                            |
| ---------------------------------------------------------------------------------- | ----------------------------------------------- |
| `model`                                                                            | per-call wins, else default, else throws `model_required_error` |
| `provider`                                                                         | per-call wins, else default, else sole provider, else throws `provider_required_error` |
| `system`, `effort`, `cache`, `capture`, `temperature`, `max_tokens`, `top_p`, `max_steps`, `turn_timeout_ms`, `tool_error_policy`, `schema_repair_attempts`, `tool_call_repair_attempts`, `max_tool_calls_per_step`, `truncated_turn_policy` | per-call wins via nullish coalesce |
| `retry`                                                                            | per-call replaces wholesale                     |
| `provider_options`                                                                 | two-level, so a per-provider key, shallow-merged     |
| `prepare_step`, `prompt`, `tools`, `schema`, `abort`, `trajectory`, `on_chunk`, `on_tool_approval` | not defaultable; always call-supplied |

Two-level merge for `provider_options` means the outer key is the provider name and each inner record is shallow-merged. Deeper structures replace wholesale.

```ts
// defaults:    { anthropic: { thinking: { type: 'adaptive', display: 'summarized' } } }
// per-call:    { anthropic: { extra_header: 'x' } }
// effective:   { anthropic: { thinking: { type: 'adaptive', display: 'summarized' }, extra_header: 'x' } }

// per-call replacing an inner key:
// defaults:    { anthropic: { thinking: { type: 'adaptive', display: 'summarized' } } }
// per-call:    { anthropic: { thinking: { type: 'disabled' } } }
// effective:   { anthropic: { thinking: { type: 'disabled' } } }  // wholesale replace of `thinking`
```

The legacy top-level `default_retry`, `default_effort`, and `default_max_steps` still work, but prefer `defaults: { ... }` for new code.

## Retry Policy

Retries apply only to provider-side failures: 429 rate limits, 5xx errors, network failures, and turn-timeout expiry. The built-in default is below. It is not exported, so copy the values into your own `RetryPolicy` if you want to start from them:

```ts
// the built-in default (not exported)
const DEFAULT_RETRY: RetryPolicy = {
  max_attempts: 4,
  initial_delay_ms: 1_000,
  max_delay_ms: 30_000,
  retry_on: ['rate_limit', 'provider_5xx', 'network', 'timeout'],
};
```

`max_attempts` counts the first try, so the default waits three times, for 1 to 2 s, then 2 to 3 s, then 4 to 5 s, which comes to 7 to 10 s in all before the turn throws. That rides out a short blip. A provider that answers 503 for tens of seconds at a time, as Bedrock can, wants more attempts or a longer base, and a call that passes its own `abort` is cut off mid-wait whatever the policy says.

![Knocks on a door with growing gaps between them](./images/knocks-on-a-door.svg)

*`DEFAULT_RETRY` knocks four times with growing, jittered gaps, a `Retry-After` sign makes it wait longer, and once a chunk reaches `on_chunk` it stops knocking.*

Override it per engine or per call:

```ts
const engine = create_engine({
  providers: { anthropic: { api_key } },
  defaults: {
    retry_policy: {
      max_attempts: 5,
      initial_delay_ms: 250,
      max_delay_ms: 10_000,
      retry_on: ['rate_limit'],
    },
  },
});

await engine.generate({
  prompt: '...',
  retry: { max_attempts: 1, initial_delay_ms: 0, max_delay_ms: 0, retry_on: [] },
});
```

The rules:

- Backoff is exponential with jitter (`initial_delay_ms * 2^attempt + jitter`), capped at `max_delay_ms`. A `Retry-After` on a 429 or a 5xx outranks that cap, so you wait the longer of the computed backoff and the server's value. HTTP defines the header for a 503 as well as a 429, and a server that's shedding load uses it to tell you when to come back.
- A network failure is one whose error, or an error down its chain of `cause`s, carries the code of a connection that was refused, reset, or timed out, or of a host that didn't resolve, with undici's `UND_ERR_HEADERS_TIMEOUT`, `UND_ERR_BODY_TIMEOUT`, and `UND_ERR_SOCKET` among them. The AI SDK wraps a failed fetch in an error that keeps undici's as its `cause`, so when your `ai_sdk` turn times out waiting for headers, it retries the way a native one does.
- Abort interrupts backoff waits and throws `aborted_error`.
- **With `on_chunk`:** a turn doesn't retry once a chunk has reached your callback, since a retry would hand you output that you already have. The orchestrator enforces that boundary, and the turn fails with a `provider_error` whose message opens `stream interrupted` and ends by saying that it wasn't retried because `on_chunk` had already received output, so the whole call is yours to retry. When the server itself reported the failure in its stream, the native transports keep its words on the error as `.provider_message`, with nothing of the engine's around them, so you can show them as they are. The error that the adapter threw is the `.cause`.
- **Without `on_chunk`:** nothing reached you, so a turn that fails partway through its stream retries like any other failure, and a stream that ends before its closing event counts as a network failure.
- Every `ai_sdk` and native turn asks for a stream, whether or not you pass `on_chunk` (a native one when its adapter supports streaming). Node's `fetch` gives up on a server that sends nothing for 300 seconds, and a turn that streams keeps sending, so a long answer outlives that limit. A slow model can still run into it before its first word. See [Waiting Longer Than Five Minutes](#waiting-longer-than-five-minutes).
- Exhaustion throws `rate_limit_error` (for 429s) or `provider_error` (for 5xx / network). Both carry `.status`, `.attempts`, and `.cause`, which is the error that the last attempt threw, and `provider_error` carries the response `.body` and `.cause_kind` as well. The message says what the retry did, then the status, then what the provider said, as in `provider_5xx after 4 attempts (status 503): Service Unavailable`. On the `ai_sdk` transport `.cause` is the SDK's `APICallError`, which holds the request it sent, so scrub it before you log it whole.
- A failure whose kind `retry_on` leaves out throws the same typed error after one attempt. Its message says so and ends with the kind to add, as in `provider_5xx left out of retry_on (status 503): Service Unavailable: add 'provider_5xx' to retry.retry_on to retry it`. Two failures arrive as errors of their own and are rethrown as they are, without that ending. One is `turn_timeout_error`, and the other is a native transport's connection failure, whose message opens `<provider> native: network failure`. When you see either with a narrowed `retry_on`, the kind to add is `'timeout'` or `'network'`.
- A status that a retry won't fix, any 4xx but a 429, throws at once on either transport. A 401 throws `provider_auth_error`, and the rest throw `provider_error` with `.status` and `.body`. The message says what to check where the status tells it, such as the key for a 401 or the model id and `base_url` for a 404, and on the `ai_sdk` transport `.cause` is the SDK's `APICallError` here too.
- A run that fails this way ends with `error_status`, `error_attempts`, `error_cause_kind`, and `error_retry_after_ms` beside the `error` message on its `run_end`, and on the `span_end` of each span that the error crossed, `engine.generate` and `engine.generate.step` among them. A dashboard can count the 503s that outlasted their retries without parsing a message.

## Turn Timeout Budgets

`turn_timeout_ms` puts a per-turn wall-clock budget on every depth-1 model turn. The engine composes a timeout signal with your `abort` around each `invoke_turn`, so it protects both the `ai_sdk` and `native` transports (and local runtimes that hang), without any adapter owning the deadline:

```ts
const engine = create_engine({
  providers: { anthropic: { api_key: process.env.ANTHROPIC_API_KEY! } },
  defaults: { turn_timeout_ms: 60_000 },   // engine-wide default
});

await engine.generate({
  prompt: '...',
  turn_timeout_ms: 15_000,                 // per-call override (wins over the default)
});
```

- **Scope is one turn, not the whole call.** A multi-step tool loop resets the budget for each turn; the option bounds any single model round-trip, not the aggregate run. Wrap the whole call in your own `AbortSignal` (or the `timeout` composer) if you need a call-level ceiling.
- **Expiry is a typed, retryable timeout.** Unless a chunk has reached your `on_chunk`, expiry throws `turn_timeout_error`, which the shared classifier treats as retryable, so the retry policy re-attempts it exactly like a 5xx. A `retry_on` that leaves out `'timeout'` lets it reach you as it is, so catch it by class, and a call whose every attempt timed out fails with a `provider_error`. Either way the message names `turn_timeout_ms` as the option to raise, on the call or in the engine's `defaults`, when the model needs longer.
- **Expiry after your `on_chunk` saw a chunk doesn't retry.** Once a chunk has reached a consumer, a timeout becomes a non-retryable stream interruption, matching the same first-chunk boundary that the retry policy enforces. With no consumer, a turn that times out partway through its stream retries.
- **Must be `> 0`.** `undefined` (the default) sets no budget; `defaults.turn_timeout_ms` sets the baseline and the per-call value wins via nullish coalesce.

### Waiting Longer Than Five Minutes

Node's `fetch` gives up on a server that sends nothing for 300 seconds, and it has no option for that. A cloud provider hardly ever comes near it. A model on your own machine can, because Ollama sends nothing while it reads the prompt, and nothing while the model writes a tool call. So a long session on a small machine can fail with `UND_ERR_HEADERS_TIMEOUT`, and then fail the same way on every retry.

Give the turn a budget above 300,000 and it waits that long:

```ts
const engine = create_engine({
  providers: { ollama: { base_url: 'http://localhost:11434' } },
  defaults: { turn_timeout_ms: 30 * 60_000 },   // half an hour to read and to answer
});
```

A native turn with such a budget goes over Node's `http` module instead of `fetch`, which waits for a silent server until the budget or your own `abort` ends the turn. The budget is for the whole turn, so leave room for the answer as well as for the reading. A connection still has ten seconds to open, as it has with `fetch`, so a turn on a machine that's switched off still fails soon. A redirect is followed when it stays on the same host and port, or when it goes from `http` to `https` and both use their usual port, so your key goes nowhere else.

A `fetch` that you gave the provider is still used, and so is one that you put in the place of the global after Fascicle was loaded. One that was there before passes for Node's own, so give that one to the provider. A dispatcher that you set through the `undici` package isn't used, because only `fetch` reads it. If you need yours, for a proxy say, pass `fetch: (input, init) => fetch(input, init)` to the provider. On the `ai_sdk` transport the 300 seconds stay.

## Reshaping Each Turn: `prepare_step`

`prepare_step` is a per-turn hook that the tool loop calls before each model turn, on both depth-1 transports. It receives the step index and the would-be request messages (the full accumulated transcript at that point) and may return replacement messages to prune, summarize, or window what's sent to the model for that turn only:

```ts
const LIMIT = 4_000;

await engine.generate({
  prompt: '...',
  tools,
  max_steps: 20,
  prepare_step: ({ messages }) => ({
    // Each message comes out the same on every turn, so the cached prefix holds.
    messages: messages.map((m) =>
      m.role === 'tool' && m.content.length > LIMIT
        ? { ...m, content: `${m.content.slice(0, LIMIT)}\n[cut ${m.content.length - LIMIT} characters]` }
        : m,
    ),
  }),
});
```

This hook cuts any tool result over 4,000 characters and marks the cut, and it spreads the message that it changes, so `is_error` and the rest of the message survive. Because it maps each message on its own, a message reads the same on every turn, and the prefix that the provider cached stays the same. A sliding window that keeps only the last few messages breaks the [prompt cache](./providers.md#prompt-caching): once it starts dropping messages, the top of the array changes on every turn, and every turn after that pays the full input price. The trajectory shows it as `cache_miss` events that carry `after_prepare_step: true`.

- **The canonical transcript is untouched.** Returned messages reshape only what that one turn sends to the model; the history that the loop appends to (and the trajectory) keeps the real transcript, so salvage, approval, `Tool.ends_turn`, and schema-repair keep operating on the true history.- **Return `undefined` for a no-op.** Returning `undefined`, or an object without `messages`, leaves the turn's request unchanged.
- **Every replaced turn is legible.** A `step_prepared` trajectory event records each turn the hook modified, so mid-loop pruning stays visible in the trajectory.
- **Sync or async.** The hook may return a promise; the loop awaits it before dispatching the turn.
- **Not defaultable.** `prepare_step` is call-supplied only (it isn't on `EngineDefaults`). Per-step model and effort switching is out of scope for now, on purpose.

## `generate` Options

The full per-call surface:

```ts
type GenerateOptions<t = string> = {
  model?: string;
  provider?: string;
  prompt: string | Message[];
  system?: string;
  schema?: ToolSchema<t>;
  tools?: Tool[];
  effort?: EffortLevel;
  cache?: CacheSetting;   // 'off' | '5m' | '1h'
  capture?: CaptureLevel; // 'off' | 'turns' | 'wire'
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  max_steps?: number;
  turn_timeout_ms?: number;
  abort?: AbortSignal;
  trajectory?: TrajectoryLogger;
  on_chunk?: (chunk: StreamChunk) => void | Promise<void>;
  retry?: RetryPolicy;
  tool_error_policy?: 'feed_back' | 'throw';
  schema_repair_attempts?: number;
  tool_call_repair_attempts?: number;
  max_tool_calls_per_step?: number;
  truncated_turn_policy?: 'stop' | 'continue';
  on_tool_approval?: ToolApprovalHandler;
  prepare_step?: PrepareStepHook;
  provider_options?: Record<string, unknown>;
};

// ToolSchema<t> = StandardSchemaV1<unknown, t> & StandardJSONSchemaV1
```

A few highlights:

- `effort: 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'` is translated per-provider. Leaving it unset keeps the provider's own default, while explicit `'none'` asks for thinking off where the provider has an off switch. OpenAI, Gemini, Bedrock, and OpenRouter can refuse `'none'` with a 400 on a model that cannot turn reasoning off. On the `ai_sdk` transport, LM Studio is the one adapter that still drops a defined level other than `'none'` and records `effort_ignored` on the trajectory. See [providers.md](./providers.md#effort-translation) for the mapping on both transports.
- `cache: 'off' | '5m' | '1h'` asks the provider to cache the prompt for five minutes or an hour, so the next turn of a tool loop reads the conversation back instead of paying for it again. Left unset, Anthropic caches for five minutes on a call that has tools, on either transport, and every other adapter asks for no cache. `'off'` turns it off, and any other value throws `engine_config_error`. A provider that caches on its own, or an adapter that can't ask for a cache, records `option_ignored` with the reason. See [providers.md](./providers.md#prompt-caching).
- `capture: 'off' | 'turns' | 'wire'` records what each turn sent the model and what came back, so you can read the request that the model answered instead of guessing at it. `'turns'` puts the request on each turn's `request_sent` event, the first turn whole and each later turn as the messages that it added, and puts the reply on `response_received` as its `content`. `'wire'` records all of that and the exact body that each attempt sends, as a `request_wire` event, which needs a native transport. On the `ai_sdk` transport the SDK builds the body, so `'wire'` records `option_ignored` there and captures as `'turns'`. Capture is off by default, because a request carries everything your users typed, so turn it on where the trajectory can hold that data. Any other value throws `engine_config_error`, and `claude_cli`, which builds its own requests, records `option_ignored`. Under `'turns'` a captured trajectory grows with the conversation, since each message is written once. Under `'wire'` it grows with the square of the conversation, since every body repeats the whole array, so save it for the turn that you're debugging. See [concepts.md](./concepts.md#what-gets-recorded) for the shapes.
- `schema` is any [Standard Schema](https://standardschema.dev) that also carries a JSON Schema (zod, ArkType, Valibot, ...): the printed `ToolSchema<t>` is `StandardSchemaV1<unknown, t> & StandardJSONSchemaV1`. The engine shows the model that JSON Schema in its instruction to reply with JSON, so a field's `.describe()` text reaches the model, and a schema that JSON Schema can't express (one that holds a `Date`, say) gets the instruction without it and still validates the reply. On failure, the engine attempts `schema_repair_attempts` repair passes (default 1) before throwing `schema_validation_error`. If the call instead finishes on a non-`stop` reason (content filter, token limit, step cap) no valid value can exist, so it throws `incomplete_generation_error` without attempting repair.
- `tools` is the agentic tool-use surface; tools have a Standard Schema `input_schema` and an `execute` closure. See the cookbook for tool loops, and [web.md](./web.md) for the two shipped tools that let a model search the web and read a page.
- `turn_timeout_ms` bounds each model turn's wall-clock; expiry throws a retryable timeout. See [Turn timeout budgets](#turn-timeout-budgets).
- `prepare_step` reshapes the messages sent to the model before each turn without mutating the transcript. See [Reshaping each turn: `prepare_step`](#reshaping-each-turn-prepare_step).
- `provider_options` is a two-level record keyed by provider name, merged over `defaults.provider_options`.

### Local-Runtime Tool Reliability

Local runtimes (Ollama's native API, LM Studio's `/v1`) frequently mis-serialize tool definitions, so the model writes its tool call into the assistant text instead of the structured `tool_calls` array. Three options make agentic tool loops survivable there, and all three work on any provider. The first is already on for `ollama` and `lmstudio`, and the other two stay off until you set them.

- `tool_call_repair_attempts` budgets salvage passes. It defaults to `3` on `ollama` and `lmstudio`, on either transport, and to `0` (off) on every other provider, which includes the `openai` provider pointed at a local server. A server that you register with [`openai_compatible`](./providers.md#openai-compatible-servers-the-compat-recipe) can bring a default of its own. A value on the call wins, then `defaults.tool_call_repair_attempts`, so a `0` at either place turns salvage off on those two as well. When a step returns text but no structured calls, the engine scans the text for a call in Hermes (`<tool_call>{...}</tool_call>`), bare/`json`-fenced (`{"name":..., "arguments":{...}}`), or Qwen3-Coder XML form. A candidate runs only if its name resolves in that call's tools **and** its arguments validate against the tool's `input_schema`, so an ordinary answer that merely contains JSON never triggers it. A salvaged call runs the normal execute path and is marked `salvaged` on its `ToolCallRecord` (with `salvaged_format`) and via a `tool_call_salvaged` trajectory event. The budget is shared across the whole `generate` call, including schema-repair passes, and each salvaged turn spends one of it. A runtime that never returns a structured call spends the default in three turns, so give it a budget the size of the loop.
- `max_tool_calls_per_step` (default unlimited, must be `>= 1`) executes only the first N calls of a step and drops the rest for that turn. A call to a tool that's flagged `read_only: true` doesn't count, so a turn can make several reads and still make only one write or command. The first counted call past the cap is dropped, and so is every call after it, read-only or not, so what runs is always the start of what the model asked for. Dropped calls surface as `ToolCallRecord`s with `error.message: 'dropped_max_tool_calls_per_step'` and a `tool_calls_dropped` event. When the loop goes on, one user message after the step's tool results names each dropped call with its input, so the model knows what didn't run, as in `1 call didn't run, because max_tool_calls_per_step allows 1 per turn: write_file({"path":"a.ts"}). Make it again, no more than 1 per turn.` Set it to `1` for runtimes that mishandle parallel tool calls.
- `truncated_turn_policy` (default `'stop'`) decides what happens to a turn that reaches its output limit before it makes a tool call. The loop stops at the first turn that makes no call, so under `'stop'` such a turn ends the session with `finish_reason: 'length'`, which makes `max_tokens` useless as a per-turn cap on a thinking model. On a native transport, a call that the limit cut off before its arguments were whole doesn't count as made, and it never runs. Under `'continue'`, on a call with tools and with a step left, the loop sends back whatever text the turn showed (never its reasoning, and nothing at all when it showed only whitespace). It adds a user message that says the turn was cut off at the limit and asks for the next tool call or the final answer, and then it asks for another turn, which counts toward `max_steps`. The turn's `StepRecord` says `truncated: true`, and a `turn_truncated` event records its `output_tokens` and the `max_tokens` that the call set. Ollama counts a model's thinking against `num_predict`, which is where `max_tokens` goes, so on Ollama a capped turn usually comes back with no text at all.

Use positive safe integers for `max_steps`, `max_tool_calls_per_step` and
`retry.max_attempts`. Both repair counts accept zero to disable repair.
Timers take whole milliseconds up to 2,147,483,647. A turn timeout starts
at one and retry delays can be zero. Omit an unset option. Passing `NaN`
(e.g., from converting a missing environment variable) raises
`engine_config_error` before the first request. These rules apply to
defaults and call overrides alike.

Another lever lives on the tool itself instead of in `generate` options. Flag a designated `finish` tool `ends_turn: true` and a successful call to it ends the loop deterministically instead of feeding the result back for another model turn. This turns a soft `finish` convention into a hard stop, which matters most for weak local models that otherwise waste a turn (or fail to stop). A denied, invalid, dropped, or throwing terminal call doesn't end the loop; only a successful one does, and it wins over a coincident `max_steps` cap. See the [cookbook](./cookbook.md#tool-loops).

The remaining calls in the same batch still run in order. A schema checks
the model's text once after a terminal success. If validation fails, the
engine throws `schema_validation_error` without another model turn. The
tool's output lives in its call record. Retrying the whole step can run
that tool again.

Recommended local preset:

```ts
await engine.generate({
  prompt: '...',
  tools,
  tool_call_repair_attempts: 2,
  max_tool_calls_per_step: 1,
});
```

On `ollama` and `lmstudio` the first of those two lines only changes the budget, since salvage is on there without it.

External-kind providers (`claude_cli`) don't run the shared tool loop, so they ignore all three options and record `option_ignored` for each.

## OpenTelemetry

Fascicle exposes OpenTelemetry in two independent layers with a clean seam between them. Both are opt-in and neither pulls an OTel package into a program that doesn't use it.

### Layer 1: The `fascicle/otel` Trajectory Bridge (Transport-Neutral)

`fascicle/otel` turns the engine's own trajectory (spans + events) into OpenTelemetry spans. Because it rides the events that the engine already emits, it produces traces for **every** transport (`ai_sdk`, `native`, and `external` alike) with no AI SDK involvement. It takes `@opentelemetry/api` as an optional peer, and it lives on its own subpath so importing `fascicle` pulls in zero OTel packages; only `import 'fascicle/otel'` does.

```bash
pnpm add @opentelemetry/api
```

```ts
import { create_otel_trajectory_logger } from 'fascicle/otel';

// A plain TrajectoryLogger — pass it wherever a trajectory is accepted.
const trajectory = create_otel_trajectory_logger();
// resolves against whatever global TracerProvider your host has registered;
// pass { tracer } to target a specific one, or { attribute_prefix } to change
// the default `fascicle.` attribute namespace.

await engine.generate({ prompt: '...', trajectory });
```

The bridge maps the `engine.generate` span to an OTel root span, each step to a child span, and every recorded event (tool_call, tool_result, cost, ...) to a span event on the open span. `dispose()` isn't required; spans end as the trajectory closes them.

The span attributes stay flat on purpose. Object-valued span metadata (the per-turn and per-call `usage`, `model_resolved`) spreads one level into dotted keys such as `fascicle.usage.input_tokens`, so a dashboard can aggregate the numbers directly; event payloads that carry arbitrary structure (a tool call's input) stay JSON strings, since attribute-per-key over user data would explode cardinality. A payload that `capture` records reaches OTel only as its size: the bridge leaves `request_sent.request`, `response_received.content`, and `request_wire.body` off the span event and records `fascicle.capture.bytes` (under your `attribute_prefix`), the UTF-8 length of the payload's JSON, so a captured conversation never lands in your tracing backend. Every turn lands a `response_received` span event that carries flat token counts and the engine-measured timing (`duration_ms`, plus `first_chunk_ms` when the turn streamed, as every `ai_sdk` and native turn does), every absorbed retry lands a `turn_retry` event with the classified failure kind, HTTP status, and honored backoff delay, and the closing `engine.generate` span reports `step_count` and `tool_call_count` for the call.

Pass `metrics` to record OTel metric instruments from the same stream, which is what a Grafana or Prometheus pipeline reads without any spans-to-metrics processing:

```ts
const trajectory = create_otel_trajectory_logger({ metrics: true });
// `true` resolves the global MeterProvider's `fascicle` meter;
// pass { metrics: { meter } } to target a specific Meter.
```

The instruments follow the GenAI semantic conventions where the conventions cover the data: `gen_ai.client.token.usage` (split by `gen_ai.token.type`), `gen_ai.client.operation.duration`, `gen_ai.client.operation.time_to_first_chunk`, and `gen_ai.execute_tool.duration`, each tagged with `gen_ai.provider.name` and `gen_ai.request.model` from the enclosing generate call. Two Fascicle-named instruments cover what the conventions do not yet: the `fascicle.client.operation.cost` histogram and the `fascicle.client.turn_retries` counter, tagged `error.type` with the failure kind. The conventions are still experimental, so a future revision may rename instruments; the bridge tracks the names as of mid-2026.

[grafana.md](./grafana.md) is the end-to-end walkthrough for this layer: it wires the OpenTelemetry SDK, ships a keyless example's runs to a local Grafana stack, and builds the dashboard panels that read these instruments.

### Layer 2: `ai_sdk` Transport Telemetry (Turn-Internal)

For turn-internal detail on the `ai_sdk` transport only, opt into `@ai-sdk/otel` via `defaults.ai_sdk_telemetry`. This instruments the single `streamText` call below the turn seam, so its spans read `ai.streamText`; native transports ignore it and record `option_ignored` on each call while it's enabled (their loop-level story is Layer 1).

```bash
pnpm add @ai-sdk/otel
```

```ts
const engine = create_engine({
  providers: { openai: { api_key: process.env.OPENAI_API_KEY! } },
  defaults: {
    ai_sdk_telemetry: {
      enabled: true,
      function_id: 'my-agent',      // optional label
      record_inputs: false,         // default true; turn off to keep prompts out of spans
      record_outputs: false,
    },
  },
});
```

The two layers compose, so run Layer 1 for a transport-neutral trace of the whole loop and enable Layer 2 for extra spans inside `ai_sdk` turns. `AiSdkTelemetrySettings` is exported from `fascicle` for typing the settings object; `create_otel_trajectory_logger` and `OtelTrajectoryLoggerOptions` are exported from `fascicle/otel`. `@ai-sdk/otel` is adopted only below the seam, for the reasons in [the agent-layer boundary](./providers.md#the-agent-layer-boundary).

## Lifecycle

```ts
const engine = create_engine(config);
try {
  const out = await engine.generate({ ... });
} finally {
  await engine.dispose();
}
```

- Construct once per process (or per HTTP request for server harnesses with per-request providers).
- `dispose()` is idempotent; calling it twice returns the same promise.
- After `dispose()`, every `generate` throws `engine_disposed_error`.
- `dispose()` is awaited on every adapter that defines one. `claude_cli` aborts its in-flight subprocesses, and a custom native adapter can tear down connection pools the same way. Adapters without a `dispose` need no extra teardown.

## Examples

Minimal Anthropic:

```ts
import { create_engine } from 'fascicle';

const engine = create_engine({
  providers: { anthropic: { api_key: process.env.ANTHROPIC_API_KEY! } },
});
```

Multi-provider with defaults. With several providers configured, set `defaults.provider` (or pass `provider` per call); there's no fallback, and a call that names neither throws `provider_required_error`:

```ts
const engine = create_engine({
  providers: {
    anthropic: { api_key: process.env.ANTHROPIC_API_KEY! },
    openai:    { api_key: process.env.OPENAI_API_KEY! },
    ollama:    { base_url: 'http://localhost:11434' },
  },
  defaults: {
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    effort: 'low',
    max_steps: 8,
    retry_policy: { max_attempts: 5, initial_delay_ms: 250, max_delay_ms: 10_000, retry_on: ['rate_limit', 'provider_5xx'] },
  },
});
```

Local-only, no network:

```ts
const engine = create_engine({
  providers: {
    ollama:   { base_url: 'http://localhost:11434' },
    lmstudio: { base_url: 'http://localhost:1234/v1' },
  },
  defaults: { provider: 'ollama', model: 'llama3.2:3b' },
});
```
