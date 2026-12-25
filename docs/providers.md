# Providers

Per-provider adapter notes, covering installation, capabilities, credentials, effort mapping, and gotchas.

Eight adapters ship with the engine layer, and you install a peer only for the ones you use. The last column says whether you can run a provider with no AI SDK packages at all.

| Name          | Kind                 | Peer dep                      | Credentials required     | Runs with no SDK? |
| ------------- | -------------------- | ----------------------------- | ------------------------ | ----------------- |
| `anthropic`   | `native` (default) or `ai_sdk` | `ai` + `@ai-sdk/anthropic` (ai_sdk only) | `api_key`  | yes, by default (Messages API) |
| `openai`      | `ai_sdk` (default) or `native` | `ai` + `@ai-sdk/openai` (ai_sdk only)    | `api_key`  | yes, on `native` (Chat Completions) |
| `google`      | `ai_sdk`             | `ai` + `@ai-sdk/google`       | `api_key`                | no |
| `openrouter`  | `native` (default) or `ai_sdk` | `ai` + `@openrouter/ai-sdk-provider` (ai_sdk only) | `api_key` | yes, by default (Chat Completions) |
| `bedrock`     | `ai_sdk`             | `ai` + `@ai-sdk/amazon-bedrock` | `region` + AWS creds   | no |
| `ollama`      | `native` (default) or `ai_sdk` | `ai` + `ai-sdk-ollama` (ai_sdk only) | none, `base_url` only | yes, by default (`/api/chat`) |
| `lmstudio`    | `native` (default) or `ai_sdk` | `ai` + `@ai-sdk/openai-compatible` (ai_sdk only) | none, `base_url` only | yes, by default (Chat Completions) |
| `claude_cli`  | `external`           | none (spawns `claude`)        | `oauth` session or key   | yes, always |

The `ai_sdk` adapters wrap Vercel's AI SDK, so you install two things: the shared `ai` package, and the package that belongs to your provider. That means `pnpm add ai @ai-sdk/anthropic`, not `@ai-sdk/anthropic` alone.

Six providers need none of that. Five of them get there through the native transport, where Fascicle talks to the provider's HTTP API itself, and four of those five (`anthropic`, `openrouter`, `ollama`, and `lmstudio`) run that way unless you say otherwise. `openai` needs `transport: 'native'` set by hand. `anthropic` uses the Messages API. `openai`, `openrouter`, and `lmstudio` share one OpenAI Chat Completions core. `ollama` uses its own `/api/chat` endpoint. (See [`transport`](#transport-picking-a-depth-1-backend) for how to switch.) The sixth is `claude_cli`, which spawns the `claude` binary and reads its `--output-format stream-json` output instead of calling an SDK. [cli.md](./cli.md) has the full guide.

`google` and `bedrock` have no native transport, so they always need `ai`.

## Three Integration Depths

The engine runs the same tool loop, approvals, retries and schema repair
on both the native and AI SDK transports. An external adapter runs its own
loop. You can see which features each adapter declares in the
[compatibility tables](./compatibility.md).

![One laptop plugged in three different ways](./images/plug-adapters.svg)

*Both depth-1 kinds share one charger (the Fascicle loop with retry, salvage, and cost), while `claude_cli` hands the whole job to an agent and the engine's loop sits out.*

| Kind       | Depth | Contract                                        | You own                          | The engine owns                                    |
| ---------- | ----- | ----------------------------------------------- | -------------------------------- | -------------------------------------------------- |
| `ai_sdk`   | 1     | `build_model`, `translate_effort`, `normalize_usage` | model construction + parameter translation | the SDK call, plus everything below |
| `native`   | 1     | `invoke_turn(TurnRequest) -> TurnResult`        | request/response mapping over raw HTTP | retry, error classification, abort, plus everything below |
| `external` | 2     | `generate(opts, resolved) -> GenerateResult`    | the entire loop                  | nothing below the call                              |

- **Depth 1, `ai_sdk` kind.** The adapter builds an AI SDK model object and translates Fascicle parameters, and the actual `streamText` call, which every turn makes, lives in one engine-internal module (`src/engine/providers/ai_sdk/invoke.ts`), the only place in the engine that's allowed to import from `ai` (rule-enforced). `generate.ts` itself is SDK-agnostic.
- **Depth 1, `native` kind.** The adapter implements a single model turn against the provider's own API using the provider's `fetch` (the global one unless you pass your own, see [`fetch`](#fetch-reading-a-responses-headers)) and hand-rolled streaming, with zero `ai` / `@ai-sdk/*` imports (also rule-enforced). The engine wraps `invoke_turn` in retry, shared error classification, and abort; a native adapter must never retry internally. It may override classification via an optional `classify_error`, and may define `dispose` for connection teardown.
- **Depth 2, `external` kind.** The adapter owns the whole generate call, including any looping. This is for backends that are themselves agents, which today means the `claude_cli` subprocess. A remote A2A agent doesn't come in this way. It's a step in your flow, [`a2a_step`](./a2a.md#calling-a-remote-agent), because a remote agent can stop to ask a question, and only a step can suspend the run for the answer. The engine's shared tool loop doesn't run, so loop-level options like `tool_call_repair_attempts` are ignored and recorded as `option_ignored`.

Both depth-1 kinds produce the same neutral `TurnResult`, which is what lets one loop serve every transport.

## `transport`: Picking a Depth-1 Backend

Providers that implement more than one depth-1 backend expose a `transport` field on their init. Five do today, and they are `anthropic`, `openai`, `openrouter`, `lmstudio`, and `ollama`.

```ts
const engine = create_engine({
  providers: {
    anthropic: {
      api_key: process.env.ANTHROPIC_API_KEY!,
      transport: 'ai_sdk',   // 'native' (the default here) | 'ai_sdk'
    },
  },
});
```

The provider name stays stable across transports, so your pricing keys (`<provider>:<model-id>`), usage fields, and effort levels carry over unchanged, and only the wire implementation swaps. Each transport puts an effort level on the wire its own way, which [Effort Translation](#effort-translation) lays out. Each provider has its own default, and any value other than the two throws `engine_config_error` at construction:

| Provider | Default transport | Why |
| --- | --- | --- |
| `anthropic`, `openrouter`, `ollama`, `lmstudio` | `native` | The wire is simple enough that Fascicle speaks it itself, so no peer sits between you and the provider. |
| `openai` | `ai_sdk` | The native transport speaks Chat Completions and not the Responses API, which the peer calls. |
| `google`, `bedrock` | `ai_sdk` | It's the only transport they have. |

An explicit `transport` always wins, so an app that names one behaves the same whichever default its provider has. Per-provider differences on the native transport (and the raw `provider_options.<provider>` wire-format passthrough each one accepts) are listed in that provider's section below.

`openai`, `openrouter`, and `lmstudio` native all ride one shared OpenAI Chat Completions core, parameterized per dialect (auth, attribution headers, token-limit field, usage tolerance, effort field, reasoning field, reported cost); `ollama` native is a separate adapter on its own `/api/chat` wire. `google` and `bedrock` remain `ai_sdk`-only (SigV4 and low leverage, respectively).

### Native vs `ai_sdk`: When to Pick Which

Both transports run the same loop, so your flow does not change. What changes is the code under one model turn.

| You want | Pick | Why |
| --- | --- | --- |
| The fewest packages to install | `native` | No `ai` and no `@ai-sdk/*` package, only `fetch`. |
| A provider that has no native transport (`google`, `bedrock`) | `ai_sdk` | It is the only transport there. |
| Prompt caching on Anthropic with the fewest moving parts | either | Both declare `'with_tools'` and send the same `cache_control`. |
| The raw wire format on your own options (`provider_options`) | `native` | You see the exact fields that go out, and `capture: 'wire'` records the body. |
| OpenRouter's reported cost without a pricing row | `native` | Only the native transport reads the cost that OpenRouter reports. |
| Whatever the AI SDK community already supports | `ai_sdk` | A new provider package often works with no code of yours. |

When you cannot decide, keep the provider's default, and move off it when a row above applies to you.

### Moving off the Old `ai_sdk` Default

Before this release every provider ran on `ai_sdk` unless you set `transport`. An app on `anthropic`, `openrouter`, `ollama`, or `lmstudio` that never set one now runs on native, and `transport: 'ai_sdk'` puts it back where it was. Moving with the default costs you a few things that only the SDK path has:

- **Part-level `provider_options`.** The native wires read only the call's `provider_options`, so options that you hung on a single message part don't reach the provider. A call that carries one on a user part records `option_ignored` for `part_provider_options`, so the trajectory tells you which calls lost something.
- **An Ollama image URL.** Native Ollama refuses an `http(s)` image URL instead of fetching it for you. Fetch it yourself and pass the bytes, as [Sending an Image](#sending-an-image) shows in two lines.
- **The AI SDK's telemetry spans.** `defaults.ai_sdk_telemetry` instruments only the SDK's own call, so on native you get the `fascicle/otel` spans and metrics and no `ai.streamText` spans (see [configuration.md](./configuration.md#opentelemetry)). While the default is enabled, each native call records `option_ignored` for `ai_sdk_telemetry`.

Two things change on the wire as well. OpenRouter's explicit `cache: '5m'` or `'1h'` now sends `cache_control`, where the ai_sdk transport ignored it and recorded `option_ignored`, and `cache: 'off'` keeps the old wire. `provider_options` now hold the provider's own snake_case fields instead of the SDK's camelCase ones, so a key that the SDK used to translate reaches the provider as written. Anthropic refuses a key that it doesn't know with a 400 that names it. OpenRouter doesn't: a request carrying three camelCase keys came back 200 with the keys dropped, so nothing tells you that a setting stopped working. Read what you pass under `provider_options` against the provider's own docs before you move. The common renames are these:

| On `ai_sdk` | On native |
| --- | --- |
| `provider_options.anthropic.thinking: { type: 'enabled', budgetTokens: n }` | `provider_options.anthropic.thinking: { type: 'enabled', budget_tokens: n }` |
| `provider_options.anthropic.sendReasoning` | nothing, since native sends a turn's thinking back by itself |
| `provider_options.anthropic.cacheControl` | the engine's `cache` option |
| `provider_options.openrouter.cacheControl` | the engine's `cache` option |

## OpenAI-Compatible Servers (the Compat Recipe)

Any server that speaks the OpenAI Chat Completions wire can be a provider of your engine, with no adapter to write and no peer to install. `openai_compatible` registers it under a name of its own:

```ts
import { create_engine, openai_compatible } from 'fascicle';

const engine = create_engine({
  providers: {
    gateway: {
      base_url: 'http://localhost:8000/v1',        // vLLM, LiteLLM, or any other gateway
      api_key: process.env.GATEWAY_API_KEY ?? '',  // leave it out for a server that asks for none
    },
  },
  custom_providers: { gateway: openai_compatible({ name: 'gateway' }) },
});

await engine.generate({
  provider: 'gateway',
  model: 'qwen3:8b',                               // the server's own id for the model
  prompt: 'write a haiku',
});
```

Give the function the name that you register the server under. That name goes on the call's cost, its trajectory events, and its errors, and it's the key that `provider_options` are read from. An engine can hold several servers, each with a name.

| Setting | What it's for |
| --- | --- |
| `name` | the name that you register the server under |
| `base_url` | the address, when `providers.<name>` gives none (that entry is `{}` then, since the engine builds only what's in `providers`) |
| `structured_output` | set it to `true` for a server that can hold an answer to a JSON schema (Ollama, LM Studio, and vLLM can), and a call with a schema and no tools sends it as `response_format` |
| `tool_call_repair_attempts` | how many turns may have a [tool call read out of the text](./configuration.md#local-runtime-tool-reliability), which is worth having in front of a small local model |

The server gets `max_tokens` as its token limit and every effort level as `reasoning_effort`, `none` among them. It may leave the token counts out of its answer, and they then read as 0. A model on it has no pricing row, so each call records `pricing_missing` until you add one for `<name>:<model>`, with zeros in it if the machine is yours.

A thinking model behind such a server streams what it thinks. Ollama's `/v1` endpoint sends it as a `reasoning` string beside `content` in each delta, and the core passes each one to `on_chunk` as a `reasoning` chunk, ahead of the text. The text isn't kept on the turn, since the server takes none of it back.

You can also point the `openai` provider at such a server, with its `base_url` and `transport: 'native'`. It then takes the server for OpenAI. It needs a key that isn't empty, sends the token limit as `max_completion_tokens`, fails a turn that comes back without token counts, and leaves tool-call salvage off.

![A foreman reading a scribbled tool call](./images/salvage-foreman.svg)

*Tool-call salvage reads a call the model wrote into its text and files it properly, with three tries by default on `ollama` and `lmstudio` and none anywhere else until you ask for it.*

## `fetch`: Reading a Response's Headers

The `anthropic`, `openai`, `openrouter`, `ollama`, and `lmstudio` providers take an optional `fetch`, and so does a server that you register with `openai_compatible`. They use it for every request in place of the global one. Wrap the global to read what a server put in a response header, such as where a gateway placed the request:

```ts
const engine = create_engine({
  providers: {
    openai: {
      api_key: process.env.GATEWAY_API_KEY!,
      base_url: 'https://gateway.example/v1',
      transport: 'native',
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        console.log(response.headers.get('x-served-by'));
        return response;
      },
    },
  },
});
```

The function is called once for each request, so a turn that the engine retries calls it again. The engine reads the response that it returns, so a wrapper that wants the body reads it from `response.clone()` and returns the original. It works on both transports, since `native` calls it directly and `ai_sdk` hands it to the SDK. It is one function for every call the engine makes, so telling one call's response from another's is up to the wrapper.

A test can pass a function that returns a `Response` of its own, and needs no server. The function is handed the request's headers, the key among them, so don't log `init.headers`.

## The Agent-Layer Boundary

Fascicle uses the AI SDK strictly as a single-turn provider layer, so every AI SDK call is a `streamText` pinned to one model turn, issued from the one `ai_sdk` transport module, and the loop above it (multi-turn execution, tool approval, salvage, `ends_turn`, cost, retry, trajectory) is Fascicle's own. The SDK's agent layer (`ToolLoopAgent`, `WorkflowAgent`, `HarnessAgent`, `toolApproval`, scoped tool context, `@ai-sdk/otel`) is declined by design; the litmus test is that a framework must let you call one turn below its own loop. Anything the agent layer would own belongs above the seam, in Fascicle's composition surface, so that swapping a provider never means swapping a loop.

## Capability Matrix

| Provider            | text | tools | schema | streaming | image_input | reasoning |
| ------------------- | ---- | ----- | ------ | --------- | ----------- | --------- |
| anthropic (ai_sdk)  | ✅   | ✅    | ✅     | ✅        | ✅          | ✅        |
| anthropic (native)  | ✅   | ✅    | ✅     | ✅        | ✅          | ✅        |
| openai              | ✅   | ✅    | ✅     | ✅        | ✅          | ✅        |
| openai (native)     | ✅   | ✅    | ✅     | ✅        | ✅          | ✅        |
| google              | ✅   | ✅    | ✅     | ✅        | ✅          | ✅        |
| openrouter (ai_sdk) | ✅   | ✅    | ✅     | ✅        | ✅          | ✅        |
| openrouter (native) | ✅   | ✅    | ✅     | ✅        | ✅          | ✅        |
| bedrock             | ✅   | ✅    | ✅     | ✅        | ✅          | ✅        |
| ollama (ai_sdk)     | ✅   | ✅    | ✅     | ✅        | ✅          | ✅        |
| ollama (native)     | ✅   | ✅    | ✅     | ✅        | ✅          | ✅        |
| lmstudio (ai_sdk)   | ✅   | ✅    | ✅     | ✅        | ✅          | ❌        |
| lmstudio (native)   | ✅   | ✅    | ✅     | ✅        | ✅          | ✅        |
| claude_cli          | ✅   | ✅    | ✅     | ✅        | ❌          | ✅        |

Call `supports(capability)` on any adapter and you get this table back. A row with no transport in its name is that provider's only transport, or `openai`'s default `ai_sdk`. For the other four, the `(native)` row is the default. Four things are worth reading off it.

**Every native transport claims `image_input`.** Each one maps an image part onto its own wire instead of throwing before the request. [Sending an Image](#sending-an-image) shows the four input shapes and what each wire sends. The model still decides whether it can read the image, and a refusal becomes `provider_capability_error` (see [Refused Images](#refused-images)).

**On `ollama` and `lmstudio`, the claim covers the transport and not the model.** The model you loaded decides whether it can read the image. A model without vision answers with an error of its own, and the engine turns that into a `provider_capability_error` after one attempt (see [Refused Images](#refused-images)).

**The OpenAI-compatible core forwards a defined effort level.** That core serves `openai`, `openrouter`, and `lmstudio` on native, so those three report `reasoning` on native even where their `ai_sdk` row does not. A model that does not reason, a local one included, drops the field on the server. `ollama` also claims `reasoning` on both transports now that each one maps effort onto the daemon's `think` field.

**The table leaves out `structured_output`.** That capability means the provider constrains decoding to your schema. Every provider satisfies `schema`, through the engine's prompt, parse, and repair loop when the provider cannot constrain the decode. All five native transports now declare `structured_output` and send the schema on a call without tools. The prompt and repair loop still stay in place, and a schema or request that misses a provider's limits uses that loop alone. Each native section below names its field and its limits.

The `reasoning` column says that a provider takes `effort`. Seeing what the model reasoned is a separate matter. `openrouter` and `anthropic` on native stream it to `on_chunk` as `reasoning` chunks whenever the model sends some text, the way the `ai_sdk` transport does, and inside a tool loop they send it back to the model with the next request (see [Reasoning in a Tool Loop](#reasoning-in-a-tool-loop)). `openai` and `lmstudio` native stream a `delta.reasoning` string as `reasoning` chunks when the server sends one, which Ollama's `/v1` endpoint does for a thinking model and OpenAI's own API doesn't. They keep none of it on the turn and send none of it back, and a response that isn't streamed carries no reasoning. `ollama` native streams the daemon's `message.thinking` as `reasoning` chunks and sends none of it back.

## Sending an Image

A user message's `content` array takes image parts beside its text parts. The `image` field accepts bytes as a `Uint8Array`, a bare base64 string, a data URL, or an `http(s)` URL. Bare base64 is also the shape that MCP sampling and a captured turn's replay carry. Set `media_type` when you know it; otherwise Fascicle reads PNG, JPEG, GIF, or WebP from the first bytes and throws `engine_config_error` for a format it can't identify.

```ts
import { readFileSync } from 'node:fs';

const bytes = readFileSync('./chart.png');
const base64 = bytes.toString('base64');
const images = [
  { type: 'image', image: bytes },
  { type: 'image', image: base64 },
  { type: 'image', image: `data:image/png;base64,${base64}` },
  { type: 'image', image: 'https://example.com/chart.png' },
];

await engine.generate({
  model: 'your-vision-model',
  prompt: [{ role: 'user', content: [{ type: 'text', text: 'Read this chart.' }, ...images] }],
});
```

Each native wire keeps the image in its own shape. The `ai_sdk` transport forwards the part to its provider package.

| Native transport | Bytes, bare base64, or a data URL | An `http(s)` URL |
| --- | --- | --- |
| `anthropic` | An `image` block with a `base64` source and its media type | An `image` block with a `url` source |
| `openai`, `openrouter`, `lmstudio` | An `image_url` part whose URL is a data URL | An `image_url` part with the URL unchanged |
| `ollama` | Base64 in the message's `images` array, with no data-URL prefix | Refused with `provider_capability_error` |

Native Ollama doesn't fetch an image URL, since that would add a network call you didn't ask for. Fetch it yourself and pass the bytes instead:

```ts
const response = await fetch(image_url);
const image = new Uint8Array(await response.arrayBuffer());
```

Fascicle does no resizing, re-encoding, or format conversion. Your bytes go out as they came, and the provider's own size limits and server-side downscaling apply. Shrink an image before the call when your app needs a smaller one.

## Provider by Feature

Use this table when you are choosing a provider and want to see what each one needs and gives you. The Capability Matrix above covers what `supports()` says. This one adds the practical side.

| Provider | Needs a peer | Vision | Reasoning (`effort`) | Salvage on by default | Prompt caching | Reports its own cost |
| --- | --- | --- | --- | --- | --- | --- |
| `anthropic` | `ai_sdk` only, not by default | yes | yes | no | `'with_tools'` | no |
| `openai` | `ai_sdk` only | yes | yes | no | `'automatic'` | no |
| `google` | yes | yes | yes | no | `'automatic'` | no |
| `openrouter` | `ai_sdk` only, not by default | yes | yes | no | `'opt_in'` on `native` (the default), none on `ai_sdk` | `native` only |
| `bedrock` | yes | yes | yes | no | `'opt_in'` | no |
| `ollama` | `ai_sdk` only, not by default | yes (the model decides) | yes | yes, budget 3 | none | no |
| `lmstudio` | `ai_sdk` only, not by default | yes (the model decides) | on `native` (the default) | yes, budget 3 | none | no |
| `claude_cli` | none | no | yes | not applicable | the CLI caches itself | yes |

"Salvage" means pulling a tool call out of the model's text when the model wrote it there instead of returning it properly (see [`tool_call_repair_attempts`](./configuration.md#local-runtime-tool-reliability)). "Needs a peer" means an npm package you install yourself. The `claude_cli` row follows its own rules, so read [cli.md](./cli.md) before you count on it.

## Refused Images

Sometimes you send an image to a model that cannot read one. Local runtimes are the usual case, since the model you loaded decides. The server answers with an error such as `image input is not supported` or `does not support images`, and the status may be a 500.

On either transport the engine runs the same check for refusal phrasings such as `image input is not supported` and `does not support images`. It knows those phrasings, not every wording every server can choose. A match throws `provider_capability_error` after the first attempt instead of retrying, because the same request would fail the same way. An unfamiliar wording keeps the ordinary error classification and retry policy. The capability error message reads:

```text
provider 'ollama' does not support 'image_input': the model refused the image (image input is not supported): send it to a model that takes images, or drop the image part
```

The provider name and the server's own words change, and the rest stays. The error has `provider` and `capability` fields, and the server's error is kept as its `cause`. The fix is to pick a model that takes images, or to remove the image part.

## Effort Translation

`effort: 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'` is your provider-neutral knob for reasoning depth. Leaving it unset keeps the provider's own default, while an explicit `'none'` asks for thinking off. The table shows what each `ai_sdk` adapter sends for unset, `'none'`, and `low`/`medium`/`high`; `xhigh` and `max` extend the same axis (see the note below).

| Provider     | unset | `'none'` | `low`     | `medium`  | `high`    | When unsupported                     |
| ------------ | ----- | -------- | --------- | --------- | --------- | ------------------------------------ |
| anthropic    | no reasoning | no reasoning | `reasoning: 'low'` | `reasoning: 'medium'` | `reasoning: 'high'` | the peer maps the level per model |
| openai       | no reasoning | `reasoningEffort: 'none'` | `reasoning: 'low'` | `reasoning: 'medium'` | `reasoning: 'high'` | non-reasoning models silently drop a level; a model that cannot turn reasoning off can refuse `'none'` |
| google       | no reasoning | `thinkingConfig.thinkingBudget: 0` | `reasoning: 'low'` | `reasoning: 'medium'` | `reasoning: 'high'` | the peer maps the level per model; a model that cannot turn reasoning off can refuse `'none'` |
| openrouter   | no reasoning | `reasoning.effort: none` | `reasoning.effort: low` | `reasoning.effort: medium` | `reasoning.effort: high` | the upstream model drops a level or refuses `'none'` |
| bedrock      | no reasoning | `reasoningConfig.type: disabled` | `reasoning: 'low'` | `reasoning: 'medium'` | `reasoning: 'high'` | non-reasoning models drop a level; a model that cannot turn reasoning off can refuse `'none'` |
| ollama       | no reasoning | `reasoning: 'none'` (the peer sends `think: false`) | `reasoning: 'low'` | `reasoning: 'medium'` | `reasoning: 'high'` | the model decides whether it thinks |
| lmstudio     | dropped | dropped | dropped | dropped | dropped | records `effort_ignored` for a defined level other than `'none'` |
| claude_cli   | no env var | no env var | `CLAUDE_CODE_EFFORT_LEVEL=low` | `CLAUDE_CODE_EFFORT_LEVEL=medium` | `CLAUDE_CODE_EFFORT_LEVEL=high` | the CLI has no off level |

For `low` through `max` on the `ai_sdk` transport, `anthropic`, `openai`, `google`, and `bedrock` hand the level to the AI SDK's own `reasoning` call option and build none of it into their provider options. Each peer then maps the level per model from a table that it keeps. `@ai-sdk/anthropic` and Bedrock's peer send adaptive thinking with an effort to Claude 4.6 and later, and a thinking budget to older Claude models. `@ai-sdk/google` sends a `thinkingLevel` to Gemini 3 and a `thinkingBudget` to Gemini 2.5, and `@ai-sdk/openai` passes the level on as `reasoningEffort`. Fascicle keeps no table of its own for these four, so a new model works as soon as its peer knows it. Your own `provider_options` still merge over the translation, and the peers let them win: `@ai-sdk/anthropic`, for one, maps the level only when you've set no `effort` of your own, and it keeps a `thinking` that you set.

`xhigh` and `max` extend the same axis. `openrouter` forwards them verbatim, and so does `claude_cli` (the env var takes `xhigh` / `max` as-is). On the four providers that the AI SDK maps, the peer decides what a level becomes. A model that lacks a level gets the nearest one or none, and the SDK's warning about it doesn't reach the trajectory. `@ai-sdk/openai` passes both through. The Anthropic and Bedrock peers, and Google's for Gemini 3, have no mapping for `max` (as of `@ai-sdk/anthropic` 4.0.39), so a Claude call at `max` runs at the model's default effort. Pass `provider_options.anthropic.effort: 'max'` to be sure of it. Ollama clamps `max` to `xhigh` on `ai_sdk`, because its peer would otherwise fall back to the model default; native clamps both `xhigh` and `max` to `high`.

The table above is the `ai_sdk` mapping. On `transport: 'native'`:

- **`openrouter`** sends OpenRouter's nested `reasoning: { effort }`, the same field that its `ai_sdk` row sends, with every level passed through, `xhigh` and `max` included. Unset sends no `reasoning`, and `'none'` sends `reasoning: { effort: 'none' }`.
- **`openai`** sends the flat `reasoning_effort` string with the level as it is, `xhigh` and `max` included, since OpenAI's Chat Completions reference lists every level from `none` through `max` for that field. Unset omits the field, and `'none'` sends `reasoning_effort: 'none'`. Not every model takes every level, and OpenAI's reasoning guide says which ones each model takes, so check it before you reach for `xhigh` or `max`. A model that doesn't reason ignores a level server-side, and one that cannot turn reasoning off can refuse `'none'` with a 400.
- **`lmstudio`** sends the same flat field, with `xhigh` and `max` clamped to `high`, since a local server takes only `low`, `medium`, and `high`. So `lmstudio` native forwards effort where its `ai_sdk` row drops it. Unset and `'none'` both omit the field, since this dialect has no off level.
- **`anthropic`** turns `low` through `max` into adaptive thinking, `thinking: { type: 'adaptive', display: 'summarized' }`, plus `output_config: { effort }` with the level as it is, since the two scales match one for one. It reads no model id to do it. Unset and `'none'` both send neither field, so sampling parameters apply in either case. Every Claude model from 4.6 on takes adaptive thinking, and from 4.7 on they refuse the old `thinking: { type: 'enabled', budget_tokens }` with a 400. A model older than 4.6 refuses `adaptive`, so its caller sets `effort: 'none'` and passes a budget as `provider_options.anthropic.thinking`, or takes the `ai_sdk` transport, whose peer still sends that model a budget. The same passthrough can send `thinking: { type: 'disabled' }` where the model accepts it.
- **`ollama`** sends `think: false` for `'none'`, the level itself for `low` through `high`, and `'high'` for `xhigh` and `max`. Unset omits `think`, and an explicit `provider_options.ollama.think` replaces whatever effort derived. What the model thinks streams to `on_chunk` as `reasoning` chunks, and no later request sends it back.

An unset effort sends no effort field anywhere and keeps the provider's default. An explicit `'none'` instead asks for off, which can move a call that used to leave the model at its default. OpenAI, Gemini, Bedrock, and OpenRouter can answer with a 400 when the model cannot turn reasoning off. Native Anthropic and LM Studio send the same body for `'none'` as for unset because they have no portable off switch to send. On native Anthropic, sampling parameters apply for both, and `provider_options.anthropic.thinking` remains the way to send `disabled` or a budget by hand. The adapter asks for a thinking summary only when effort is set, because asking takes a `thinking` field, which would turn thinking on for Claude 4.6 through 4.8.

## Reasoning in a Tool Loop

A model that reasons inside a tool loop expects its reasoning back with the next request. Anthropic checks that every thinking block in a tool-use turn comes back unmodified and in its place. Gemini 3 refuses a function call whose thought signature is missing. And a model that has lost its earlier reasoning writes more to make up for it. So the tool loop keeps each turn's parts in the order that the provider sent them, reasoning included, and builds the next request's assistant message from them. Each part keeps the data that its provider wants back in `provider_options`, keyed by provider name: a thinking block's signature, an OpenRouter `reasoning_details` entry, or Gemini's thought signature on a tool call.

- **Each provider gets back its own reasoning and nothing else.** An adapter sends a reasoning part back only when the part carries that provider's key. A `fallback` from one provider to another then never hands the second vendor a signature that the first one issued, and a part with no data never reaches a wire that would refuse it. On the `ai_sdk` transport the key is the adapter's `metadata_key` (see [Writing Your Own](#writing-your-own)).
- **A `prepare_step` hook that rebuilds the messages has to keep the parts' `provider_options`, and a tool message's `is_error`.** A hook that maps an assistant message to its text, or copies its parts without their data, strips what the provider needs. A thinking model then loses its reasoning, and Gemini 3, or an older Claude model on a thinking budget, refuses the request. A hook that rebuilds a tool message from its `content` drops `is_error`, so a failed call goes back to an Anthropic model looking like a success. Spread a tool message that you change (`{ ...m, content }`), and the flag stays. An assistant turn that carries reasoning or provider data reaches the hook as an array of parts even when it called no tools, so don't assume that its content is a string.
- **Reasoning stays inside one `generate` call.** `GenerateResult` doesn't carry it, so a conversation that you continue across calls sends its earlier turns as text, and the model never sees what it reasoned in an earlier call. Anthropic allows that outside a tool-use turn.

**A current Claude model's thinking text.** Claude 4.7 and later send their thinking blocks with empty text unless the request asks for a summary, though each block keeps its signature and goes back all the same. `anthropic` native asks for the summary whenever effort is set. On `ai_sdk` the display is the peer's call: `@ai-sdk/anthropic` 4.0.39 asks for the summary when it maps an effort level onto adaptive thinking, and Bedrock's peer doesn't ask. To be sure of the text there, ask for it yourself:

```ts
await engine.generate({
  prompt: 'plan the migration',
  tools,
  effort: 'high',
  provider_options: {
    anthropic: { thinking: { type: 'adaptive', display: 'summarized' } },
    // on Bedrock, the same request goes in its reasoningConfig:
    bedrock: { reasoningConfig: { type: 'adaptive', display: 'summarized' } },
  },
});
```

**OpenAI on `ai_sdk` and stored responses.** `@ai-sdk/openai` calls the Responses API, which tags every part with an item id, and the tool loop gives those ids back. While `store` is on, which is the peer's default, the peer sends each earlier part as a reference to the response that OpenAI stored instead of sending its content, and that's what keeps OpenAI's reasoning across a loop. It works only while OpenAI keeps the response. If your organization doesn't store responses, set `provider_options.openai.store: false`, and the peer sends the content and the encrypted reasoning itself.

## `anthropic`

`anthropic` runs on the native transport by default, which the section below it covers and which needs nothing beyond `fascicle`. This part is about `transport: 'ai_sdk'`, which goes through `@ai-sdk/anthropic` and needs its peer:

```bash
pnpm add ai @ai-sdk/anthropic
```

```ts
import { create_engine } from 'fascicle';

const engine = create_engine({
  providers: {
    anthropic: {
      api_key: process.env.ANTHROPIC_API_KEY!,
      base_url: process.env.ANTHROPIC_BASE_URL, // optional
      transport: 'ai_sdk',
    },
  },
});

await engine.generate({
  model: 'claude-sonnet-5-5',     // or 'claude-opus-5-5', 'claude-haiku-5-5', ...
  system: 'Be terse.',
  prompt: 'say hi',
  effort: 'medium',               // the peer maps it per model
});
```

A call with tools caches for five minutes by default on both transports, and `cache: 'off'` turns that off (see [Prompt Caching](#prompt-caching)).

Effort goes to the AI SDK's `reasoning` option, and `@ai-sdk/anthropic` maps it per model: adaptive thinking at that effort for Claude 4.6 and later, and a thinking budget for older models. Unset and `'none'` both leave the reasoning option out, and the model keeps its own default. [Effort Translation](#effort-translation) covers `xhigh` and `max`, and [Reasoning in a Tool Loop](#reasoning-in-a-tool-loop) covers how to see a current model's thinking text.

Current Claude models refuse a non-default `temperature`, `top_p`, or `top_k`. Claude 4.7 and every later model return a 400 for one, on either transport, and Fascicle reads no model id, so it can't drop them for you. Leave `temperature` and `top_p` unset for those models, and keep `top_k` out of `provider_options.anthropic`.

Pass a concrete model id of your own (`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`, …). Fascicle doesn't expand `opus`/`sonnet` shorthands on this transport, so the `model` string is sent to the API verbatim.

### `transport: 'native'`

The native transport is the default. It talks to the Messages API directly over `fetch` (the global one unless you pass your own), with no `@ai-sdk/anthropic` peer to install and zero AI SDK code in the path:

```ts
const engine = create_engine({
  providers: {
    anthropic: {
      api_key: process.env.ANTHROPIC_API_KEY!,
      transport: 'native',
      base_url: process.env.ANTHROPIC_BASE_URL, // optional; defaults to https://api.anthropic.com/v1
    },
  },
});
```

Everything call-facing carries over, with the same provider name, the same pricing keys, the same effort levels, the same usage fields, and streamed results equal non-streamed results for the same input. Differences to know about:

- **Image input maps to Messages blocks.** Bytes, bare base64, and a data URL become an `image` block with a `base64` source, and an `http(s)` URL becomes a `url` source. See [Sending an Image](#sending-an-image).
- **A fit schema constrains decoding.** A call without tools sends `output_config.format: { type: 'json_schema', schema }` beside any derived `output_config.effort`, and the adapter declares `structured_output`. The prompt instruction and the engine's validation and repair stay in place. The model must be a generation that `@ai-sdk/anthropic` marks as supporting native structured output, so Claude 4.0 and unknown generations stay on prompt and repair. Citations and an assistant prefill also stay there, as does a schema that can't become JSON Schema. Recursive or unresolved references, `oneOf`, `not`, numeric and string-length constraints, `pattern`, an unsupported string format, `minItems` above 1, `maxItems`, `uniqueItems`, object-property constraints, open or pattern-keyed objects, and more than ten optional properties all leave `effort` in place but omit `format`. A passthrough `provider_options.anthropic.output_config` replaces the whole derived object.
- **Effort is adaptive thinking.** `low` through `max` become `thinking: { type: 'adaptive', display: 'summarized' }` and `output_config: { effort }`. Unset and `'none'` send neither field, and sampling parameters apply in either case. A model older than Claude 4.6 takes a budget through `provider_options.anthropic.thinking` instead (see [Effort Translation](#effort-translation)).
- **Thinking blocks go back as they came.** Each `thinking` and `redacted_thinking` block becomes a reasoning part, with its signature or its data under the keys that `@ai-sdk/anthropic` uses (`signature` and `redactedData` under `anthropic`), so a transcript moves between Anthropic's two transports. Inside a tool loop each block goes back with the next request, unmodified and in its place.
- **Blocks it doesn't read go back as they came.** A server tool's call and result (`server_tool_use`, `web_search_tool_result`, and the like), and any block type the adapter doesn't know, become an `opaque` part that holds the block whole under `provider_options.anthropic.block`, and the next request sends the block back unchanged and in its place. A streamed opaque block starts from its `content_block_start` payload, takes its `input` from the deltas that spell it out, and dispatches no chunk. Every other transport skips an opaque part. Today you reach server tools only by setting `tools` through `provider_options.anthropic`, so what this buys is a transcript that keeps the server tool's state. For a search that runs in your own process instead, on every provider that the tool loop drives, see [web.md](./web.md).
- **Citations stay with their text.** A text block's `citations` ride its text part as `provider_options.anthropic.citations`, read from a whole response or built up from a stream's `citations_delta` events, and go back on the block. A multi-turn web search needs that, since each citation's `encrypted_index` has to come back.
- **A paused turn continues.** When a long server-tool turn stops with `pause_turn`, the turn keeps `finish_reason: 'stop'` and sets `paused`, and the loop sends its assistant message back with nothing after it, which is how Anthropic says to resume, and asks for another turn. That turn counts toward `max_steps`, a pause on the last model turn that `max_steps` allows ends with `'max_steps'` and the paused turn's text, and the call's text joins the paused turns' texts with the final one's. The `ai_sdk` transport doesn't continue a paused turn, so there a pause still ends the call.
- **A tool loop caches by default.** A call with tools sends a top-level `cache_control: { type: 'ephemeral' }`, so every turn after the first reads the conversation back from Anthropic's cache instead of paying the full input price for it again. A call without tools asks for no cache unless you set `cache`. [Prompt Caching](#prompt-caching) covers the option, and `cache: 'off'` turns it off.
- **`max_tokens` defaults to the most that the model can write.** The Messages API requires `max_tokens` on every request, so a call that sets none gets its model's ceiling, which is the number that `@ai-sdk/anthropic` sends on the `ai_sdk` transport. That's 128000 for Claude 5 models and for Claude 4.6 through 4.8, 64000 for the Claude 4.5 models and Claude Sonnet 4, and 32000 for Claude Opus 4 and 4.1. Thinking spends from the same number. The adapter reads the generation off the model id. An id that it doesn't know gets 4096, whether that's an older model or a gateway's own spelling such as `anthropic/claude-sonnet-4.5`, because Anthropic refuses a number above a model's ceiling. With effort set, that small default adds room for thinking on top: 1024 for `low`, 5000 for `medium`, 20000 for `high`, 32000 for `xhigh`, and 64000 for `max`. Pass `max_tokens` explicitly to override either one.
- **A reply that comes whole and stops at `max_tokens` loses its last tool call.** The API doesn't say whether that call's input is all there, and Anthropic's guide takes the call for cut off, so it doesn't run (see [`truncated_turn_policy`](./configuration.md#local-runtime-tool-reliability)). A streamed reply shows where each call ends, and there a call whose input is all there still runs.
- **`provider_options.anthropic` is raw wire format.** On the native transport, keys under `provider_options.anthropic` are Messages-API fields as Anthropic documents them (snake_case: `thinking`, `max_tokens`, `top_k`, `stop_sequences`, ...), shallow-merged last over the engine-computed request body. An explicit key beats every derived field, including the `thinking` and `output_config` that effort sets and the `max_tokens` default. Keys don't port verbatim from the `ai_sdk` transport, which uses `@ai-sdk/anthropic`'s camelCase spellings, so `budgetTokens` there is `thinking: { type: 'enabled', budget_tokens: n }` here. The merge is shallow and unreconciled: pass a whole `thinking` object, not a fragment, and combinations that the API rejects (say, `temperature` alongside thinking) are rejected by the API, not repaired by Fascicle.
- **Auth headers are `x-api-key` plus `anthropic-version`.** OAuth isn't supported here, and that's `claude_cli` territory.
- **Retry belongs to the engine.** 429 and 5xx (each honoring `retry-after`) and network failures are classified by the shared classifier and retried by the engine's retry policy, exactly as on the `ai_sdk` transport.

## `openai`

```bash
pnpm add ai @ai-sdk/openai
```

```ts
const engine = create_engine({
  providers: {
    openai: {
      api_key: process.env.OPENAI_API_KEY!,
      base_url: process.env.OPENAI_BASE_URL,     // optional (e.g. Azure proxy)
      organization: process.env.OPENAI_ORGANIZATION,
    },
  },
});
```

For `low` through `max`, effort goes to the AI SDK's `reasoning` option, which `@ai-sdk/openai` passes on as `reasoningEffort`, and non-reasoning models drop it silently. Unset sends no reasoning field. Explicit `'none'` instead derives `reasoningEffort: 'none'` beneath your `provider_options`, and a model that cannot turn reasoning off can refuse it with a 400. Inside a tool loop, earlier turns go back as references to the responses that OpenAI stored, so read [Reasoning in a Tool Loop](#reasoning-in-a-tool-loop) if your organization doesn't store them.

Pass a concrete model id like `gpt-6.1-sol` or `gpt-6-luna`, and your `model` string reaches the API verbatim.

### `transport: 'native'`

Set `transport: 'native'` to talk to the Chat Completions API directly over `fetch`, with no `@ai-sdk/openai` peer and zero AI SDK code in the path. It rides the shared OpenAI-compatible core with the openai dialect: `Authorization: Bearer`, the optional `OpenAI-Organization` header, `max_completion_tokens` as the token-limit field, and `reasoning_effort` from `effort` (see [Effort Translation](#effort-translation)).

```ts
const engine = create_engine({
  providers: {
    openai: {
      api_key: process.env.OPENAI_API_KEY!,
      transport: 'native',
      base_url: process.env.OPENAI_BASE_URL,        // optional; defaults to https://api.openai.com/v1
      organization: process.env.OPENAI_ORGANIZATION, // optional; sent as OpenAI-Organization
    },
  },
});
```

Everything call-facing carries over, with the same provider name, the same pricing keys, the same effort levels, the same usage fields, and streamed results equal non-streamed results. Differences and knobs:

- **Image input maps to `image_url` parts.** Bytes, bare base64, and a data URL go out as a data URL, and an `http(s)` URL goes out unchanged. See [Sending an Image](#sending-an-image).
- **A schema can constrain decoding.** A call without tools sends `response_format: { type: 'json_schema', json_schema: { name: 'response', schema, strict: false } }`, and the adapter declares `structured_output`. `strict` stays false because strict mode wants every property required. The field goes only with a schema whose root is an object, because OpenAI refuses any other root (an array, an enum, a union) with a 400 error. That schema sends no field and stays on prompt and repair, as does a call with tools or a schema that can't become JSON Schema, and a passthrough `provider_options.openai.response_format` replaces the derived field. The model must support this Chat Completions field.
- **`provider_options.openai` is raw wire format.** On the native transport, keys under `provider_options.openai` are Chat Completions fields exactly as OpenAI documents them (**snake_case**: `reasoning_effort`, `max_completion_tokens`, `top_p`, `stop`, `logprobs`, `response_format`, ...), shallow-merged last over the engine-computed body, so an explicit key beats every derived field (the effort-derived `reasoning_effort`, the token limit, sampling params). Keys do **not** port from the `ai_sdk` transport, which uses `@ai-sdk/openai`'s camelCase spellings: `reasoningEffort` there is `reasoning_effort` here, and the SDK's `maxOutputTokens` is `max_completion_tokens` on the wire. The merge is shallow and unreconciled: pass whole objects, and combinations that the API rejects are rejected by the API, not repaired by Fascicle.
- **Retry belongs to the engine.** 429 and 5xx (each honoring `Retry-After`) and network failures, undici's timeout and socket codes included, are classified by the shared classifier and retried by the engine's policy, exactly as on `ai_sdk`. A 401 throws `provider_auth_error` without a retry, as it does on `ai_sdk`, and its message names the key to check.

The same core powers any OpenAI-compatible server via `base_url` (see [the compat recipe](#openai-compatible-servers-the-compat-recipe)).

## `google`

```bash
pnpm add ai @ai-sdk/google
```

```ts
const engine = create_engine({
  providers: {
    google: {
      api_key: process.env.GOOGLE_API_KEY!,
      base_url: process.env.GOOGLE_BASE_URL,
    },
  },
});
```

For `low` through `max`, effort goes to the AI SDK's `reasoning` option, which `@ai-sdk/google` maps per model, as a `thinkingLevel` for Gemini 3 and a `thinkingBudget` for Gemini 2.5. Unset sends no reasoning field, and explicit `'none'` derives `thinkingConfig.thinkingBudget: 0` beneath your `provider_options`. A model that cannot turn reasoning off can refuse that request with a 400. Google doesn't report cache-write tokens; the adapter strips `cache_write_tokens` when absent.

Pass a concrete model id like `gemini-2.5-pro` or `gemini-2.5-flash`, and your `model` string reaches the API verbatim.

## `openrouter`

`openrouter` runs on the native transport by default, which the section below it covers. This part is about `transport: 'ai_sdk'`, which goes through `@openrouter/ai-sdk-provider` and needs its peer:

```bash
pnpm add ai @openrouter/ai-sdk-provider
```

```ts
const engine = create_engine({
  providers: {
    openrouter: {
      api_key: process.env.OPENROUTER_API_KEY!,
      transport: 'ai_sdk',
      base_url: process.env.OPENROUTER_BASE_URL,
      http_referer: 'https://your-app.example.com', // sent as HTTP-Referer
      x_title: 'your-app',                           // sent as X-Title
    },
  },
});

await engine.generate({
  provider: 'openrouter',
  model: 'anthropic/claude-sonnet-5.5',
  prompt: 'hi',
});
```

Model ids use the `provider/model` slug OpenRouter expects (for example, `anthropic/claude-sonnet-5.5`), and you pass it as `model` with `provider: 'openrouter'`. Effort maps to the OpenRouter `reasoning.effort` field, and whether the upstream honours a level depends on the model. Unset sends no `reasoning`, while explicit `'none'` sends `reasoning: { effort: 'none' }` on either transport. A model that cannot turn reasoning off can refuse it with a 400.

Pass the full OpenRouter slug as `model` with `provider: 'openrouter'`, for example `{ provider: 'openrouter', model: 'meta-llama/llama-3.3-70b-instruct' }`.

### `transport: 'native'`

The native transport is the default. It talks to OpenRouter's Chat Completions API directly over `fetch`, with no `@openrouter/ai-sdk-provider` peer. It rides the shared OpenAI-compatible core with the openrouter dialect: `Authorization: Bearer`, the optional `HTTP-Referer` / `X-Title` attribution headers (from `http_referer` / `x_title` on the init), `max_tokens` as the token-limit field, and OpenRouter's nested `reasoning: { effort }` from `effort`, with every level passed through as the `ai_sdk` transport sends it.

```ts
const engine = create_engine({
  providers: {
    openrouter: {
      api_key: process.env.OPENROUTER_API_KEY!,
      transport: 'native',
      http_referer: 'https://your-app.example.com', // optional; sent as HTTP-Referer
      x_title: 'your-app',                           // optional; sent as X-Title
    },
  },
});
```

Same provider name, pricing keys, usage fields, and streamed-equals-non-streamed guarantee as the `ai_sdk` transport. Differences and knobs:

- **Image input maps to `image_url` parts.** Bytes, bare base64, and a data URL go out as a data URL, and an `http(s)` URL goes out unchanged. See [Sending an Image](#sending-an-image).
- **A schema can constrain decoding.** A call without tools sends the same `response_format` shape as `openai` native, with `strict: false`, and the adapter declares `structured_output`. A call with tools, a schema whose root isn't an object, or a schema that can't become JSON Schema sends none and stays on prompt and repair. Whether the upstream honors the field depends on the model. A model that ignores it keeps today's prompt-and-repair behavior, and one that refuses it can drop the field with `provider_options.openrouter.response_format: undefined` or run on `transport: 'ai_sdk'`. A passthrough `response_format` replaces the derived field.
- **`provider_options.openrouter` is raw wire format.** Keys are OpenRouter Chat Completions fields exactly as documented (**snake_case**: `reasoning`, `max_tokens`, `top_p`, `provider`, `models`, `transforms`, ...), shallow-merged last over the engine-computed body. Effort arrives as the **nested** `reasoning: { effort: 'high' }` object on both transports, and the shallow merge replaces it whole, so to override reasoning on native, pass the whole `reasoning` object.
- **Reasoning streams, and it goes back.** Each `reasoning_details` entry that OpenRouter sends streams its text to `on_chunk` as `reasoning` chunks and becomes a reasoning part, with the entry itself under `provider_options.openrouter.detail`. Inside a tool loop the next request carries the turn's entries back as `reasoning_details`, all of them, once, and in order, which is what keeps a Claude loop's thinking and Gemini 3's thought signatures from one step to the next. An encrypted entry has no text to stream, and it goes back all the same.
- **The cost is the one OpenRouter reports.** Each step records what OpenRouter charged for it, with no pricing row needed (see [Cost Estimation](#cost-estimation)).
- **Caching is opt-in, and it's meant for Claude.** OpenRouter takes Anthropic's top-level `cache_control` for a Claude model, wherever it routes the model, so a call that sets `cache: '5m'` or `'1h'` sends that field, and a call that sets none sends nothing. On another vendor's model OpenRouter takes the request and ignores the field, so nothing fails, and a model that caches by itself (an OpenAI model does) still reports what it read. The engine reads no model id, so set `cache` on the calls that go to a Claude model, where it does something, rather than as an engine default. See [Prompt Caching](#prompt-caching). The `ai_sdk` transport doesn't request a cache.
- **Retry belongs to the engine** (429 / 5xx / network, with a 429's or a 5xx's `Retry-After` honored), identical to `ai_sdk`, and a 401 throws `provider_auth_error` without a retry, with a message that names the key to check. OpenRouter can report a failure inside a stream that has already begun, as a frame that carries an `error` object, and the core throws it with OpenRouter's message. A 429 or a 5xx code in that frame retries like the same HTTP status, unless a chunk has already reached your `on_chunk`, in which case the turn fails as a stream interruption.

## `bedrock`

```bash
pnpm add ai @ai-sdk/amazon-bedrock
```

Reaches Anthropic, Llama, Nova, and other models hosted on AWS Bedrock through the official AI SDK provider.

```ts
const engine = create_engine({
  providers: {
    bedrock: {
      region: process.env.BEDROCK_REGION ?? process.env.AWS_REGION!,
      // pick ONE auth path:
      api_key: process.env.AWS_BEARER_TOKEN_BEDROCK,        // Bedrock API key (bearer); wins over SigV4
      access_key_id: process.env.AWS_ACCESS_KEY_ID,         // SigV4
      secret_access_key: process.env.AWS_SECRET_ACCESS_KEY,
      session_token: process.env.AWS_SESSION_TOKEN,         // optional, for temporary creds
      use_credential_chain: true,                           // or: resolve via the AWS credential chain
    },
  },
});

await engine.generate({
  provider: 'bedrock',
  model: 'us.anthropic.claude-sonnet-4-20250514-v1:0',  // region-prefixed inference profile
  prompt: 'say hi',
  effort: 'low',
});
```

`region` is required, and the adapter throws `engine_config_error` without one. It reads no environment variable itself, so a harness that wants `BEDROCK_REGION` or `AWS_REGION` passes it in, as the example above does. Credentials resolve down this ladder:

| Config | Credential source |
| --- | --- |
| `api_key` | Bedrock bearer token. Replaces SigV4 entirely, so it wins over everything below. |
| `access_key_id` / `secret_access_key` / `session_token` | Explicit SigV4 keys. Any one of them present means you're driving credentials, so no dynamic source is attached. |
| `use_credential_chain: true` | The AWS credential chain, which covers env vars, `~/.aws/credentials` and `~/.aws/config` profiles, SSO, and ECS/EC2 instance roles. Requires the `@aws-sdk/credential-providers` optional peer. |
| `credential_provider` | A function you supply, called once per request, returning `{ accessKeyId, secretAccessKey, sessionToken? }`. The escape hatch for assume-role flows that already hold a provider. |
| none of the above | `@ai-sdk/amazon-bedrock` reads `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` **from the environment only**, and throws if they're unset. |

> **Omitting credentials is not the credential chain.** `@ai-sdk/amazon-bedrock` reads the two AWS env vars and nothing else, and it never opens `~/.aws/credentials`. A profile that works with `aws` CLI commands will still fail here unless you set `use_credential_chain: true` or export the keys into the environment first. The failure surfaces as a SigV4 credentials error that reads like a missing IAM grant.

```bash
pnpm add @aws-sdk/credential-providers   # only needed for use_credential_chain
```

Every turn streams, so the peer calls Bedrock's ConverseStream, and the IAM role or user behind your credentials needs `bedrock:InvokeModelWithResponseStream` on the model, not only the `bedrock:InvokeModel` that Converse takes. Without it every turn fails with a 403 (see [troubleshooting.md](./troubleshooting.md#a-bedrock-turn-fails-with-a-403-that-names-invokemodelwithresponsestream)). AWS lists, model by model, which models support tool use while streaming, so check that list before you hand a model tools.

`use_credential_chain` is a fallback rather than an override, so it's safe to set unconditionally. On a laptop it picks up your profile, and in Lambda the execution role's env-var credentials take precedence if you forward them. Setting both `use_credential_chain` and `credential_provider` is an `engine_config_error`, because they're two answers to the same question, not a fallback pair.

Model ids are AWS Bedrock ids passed verbatim, such as on-demand ids like `anthropic.claude-3-5-sonnet-20241022-v2:0` or cross-region inference profiles like `us.anthropic.claude-sonnet-4-20250514-v1:0`. The trailing `:0` version suffix rides through untouched. For `low` through `max`, effort goes to the AI SDK's `reasoning` option, which the Bedrock peer turns into a `reasoningConfig` per model: adaptive thinking with an effort for Claude 4.6 and later, a thinking budget for older Claude models, and an effort for the other models that reason. Models without reasoning drop a level. Unset sends no reasoning field, and explicit `'none'` derives `reasoningConfig.type: 'disabled'` beneath your `provider_options`. A model that cannot turn reasoning off can refuse it with a 400.

Guardrails ride `provider_options.bedrock.guardrailConfig`, engine-wide via `defaults` or per call. The two-level merge keeps it beside any other `bedrock` key you pass, the peer adds the `reasoningConfig` that effort asks for, and the guardrail lands at the top level of the Converse request:

```ts
const engine = create_engine({
  providers: { bedrock: { region: 'us-east-1' } },
  defaults: {
    provider_options: {
      bedrock: {
        guardrailConfig: {
          guardrailIdentifier: 'arn:aws:bedrock:us-east-1:123456789012:guardrail/abc123',
          guardrailVersion: '1',
          trace: 'enabled',
        },
      },
    },
  },
});
```

A guardrail intervention surfaces as `finish_reason: 'content_filter'`, so treat that as its own outcome rather than a normal completion. With `trace: 'enabled'`, the assessment that AWS returns alongside the response lands on `provider_reported.bedrock.trace` (and under the peer's own `amazonBedrock` alias); see [Provider-reported detail](#provider-reported-detail):

```ts
type GuardrailReport = { trace?: unknown };

const res = await engine.generate({ prompt: 'summarize this ticket' });
if (res.finish_reason === 'content_filter') {
  // provider_reported is absent when the provider reported nothing, and opaque
  // when present: read it optionally, and give it a shape at the use site.
  const reported = res.provider_reported?.['bedrock'] as GuardrailReport | undefined;
  console.log(reported?.trace);
}
```

Set a `schema` and the same intervention arrives as a throw instead, because a blocked call produces no schema-valid value, so the engine raises `incomplete_generation_error` rather than handing back the block message typed as your schema. The trace stays reachable, on the error:

```ts
import { incomplete_generation_error } from 'fascicle';

try {
  const res = await engine.generate({ prompt: 'triage this ticket', schema: TriageSchema });
  score(res.content);
} catch (err) {
  if (!(err instanceof incomplete_generation_error)) throw err;
  const reported = err.provider_reported?.['bedrock'] as GuardrailReport | undefined;
  console.log(err.finish_reason, reported?.trace, err.raw_text);
}
```

The trace is worth reading on ordinary completions too, not just interventions. It's the only in-process signal for a PII action of `NONE`, which detects and reports **without** rewriting: the model output is byte-identical whether such a guardrail is attached and detecting or absent entirely, so a caller reading only `content` and `finish_reason` can't tell the two apart. If a guardrail looks ignored, [troubleshooting.md](./troubleshooting.md#a-bedrock-guardrail-seems-ignored-and-the-output-is-unchanged) separates that case from a genuinely dropped config.

The pass-through relies on `@ai-sdk/amazon-bedrock` spreading unknown provider-option keys into the Converse command (its documented options schema omits `guardrailConfig`); a wire contract test pins that seam in this repo, but pin your own peer version and verify with `trace: 'enabled'` on first deploy.

A guardrail attached this way checks the whole user turn. That hurts a retrieval call, which puts the question and its retrieved passages in one turn: a passage that happens to quote an instruction can trip the prompt-attack filter on a question that's perfectly benign. Bedrock's answer is guard content. You mark the parts that the guardrail should check, and its input check reads only those. Every user content part can carry its own `provider_options`. It's keyed by provider name, the same as the call-level field, and the `ai_sdk` transport hands it to the peer as that part's `providerOptions`:

```ts
const res = await engine.generate({
  prompt: [
    {
      role: 'user',
      content: [
        { type: 'text', text: passages },
        { type: 'text', text: question, provider_options: { bedrock: { guardContent: true } } },
      ],
    },
  ],
});
```

Add `guardContentQualifiers` to say what a marked part is for. `'grounding_source'` and `'query'` feed the contextual grounding check, and `'guard_content'` is the plain mark. Image parts take `guardContent` too. Releases of `@ai-sdk/amazon-bedrock` before 5.0.65 ignore part-level options and send a marked part as ordinary text, so the guardrail goes back to checking the whole turn. An old peer errs toward the broader check, not a narrower one.

Prompt caching is opt-in on Bedrock. A call that sets `cache: '5m'` sends `cache_control: { type: 'ephemeral' }` inside `additionalModelRequestFields`, and `'1h'` adds `ttl: '1h'`. That one model field turns on Bedrock's automatic caching on the Claude models that support it, and automatic caching puts the breakpoint on the last block that the request can cache and moves it forward as the conversation grows. The adapter keeps whatever else you put in `additionalModelRequestFields` beside it, and a `cache_control` of your own there wins over the one that the setting derives. If you pass your options under `amazonBedrock` and not `bedrock`, the field goes there too, because the peer reads only the first of the two.

```ts
await engine.generate({
  provider: 'bedrock',
  model: 'us.anthropic.claude-sonnet-5-5',
  prompt: 'What changed in this diff?',
  tools,
  cache: '5m',
});
```

It's opt-in because only some models take the field. Recent Claude models do, and AWS keeps the list on its [prompt caching page](https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html). Every other model on Bedrock, an older Claude model included, answers a top-level `cache_control` with a `ValidationException`. The adapter reads no model id, so it can't tell which kind of model a call is going to. Set `cache` on the calls that go to a model on that list. On an engine that also calls Llama, Nova, or an older Claude model, don't set it as `defaults.cache`, since the default would reach those calls too.

Three things about Bedrock's cache are worth knowing before you read the usage numbers:

- **A short prefix isn't cached.** Each model has a minimum length for a cached prefix, from 512 tokens on the newest Claude models to 4,096 on Claude Opus 4.7 and Claude Haiku 4.5. A request under it goes through as an ordinary one, with no error and no cache tokens in `usage`.
- **A cross-region profile can write twice.** A cache lives in the region that wrote it, so when an inference profile like `us.anthropic...` serves the next request from another region, that request writes the prefix again.
- **A one-hour write is priced as one.** Converse reports its cache writes by lifetime in `cacheDetails`, and the adapter reads the one-hour part from it into `usage.cache_write_1h_tokens`, so a `'1h'` write is estimated at the one-hour rate.

No default pricing ships for Bedrock (ids are region- and profile-specific). Add your own with `engine.register_price('bedrock', '<model-id>', { ... })`; until then cost is omitted, not an error.

## `ollama`

`ollama` runs on the native transport by default, which the section below it covers and which needs nothing beyond `fascicle`. This part is about `transport: 'ai_sdk'`, which goes through `ai-sdk-ollama` and needs its peer:

```bash
pnpm add ai ai-sdk-ollama
```

Local only. Requires Ollama running and the model pulled. A model that isn't pulled fails with a 404 whose message says `run ollama pull <model>`, and a daemon that isn't running fails, after its retries, with a message that names the URL and says to run `ollama serve`, on either transport.

```ts
const engine = create_engine({
  providers: {
    ollama: { base_url: process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434', transport: 'ai_sdk' },
  },
});

await engine.generate({
  provider: 'ollama',
  model: 'llama3.2:3b',          // the exact tag you pulled, colons and all
  prompt: 'write a haiku',
});
```

No API key; `base_url` is required (the adapter throws `engine_config_error` otherwise). Effort reaches the AI SDK's `reasoning` option: unset sends none, `'none'` makes the peer send `think: false`, and `max` goes as `xhigh` so the peer sends `think: 'high'`. Image parts are forwarded as the daemon's `images` field, so a vision model (one whose `ollama show` lists the `vision` capability) reads them. A model without vision is refused by the daemon with a 500 that says `image input is not supported`. The engine reads that message and throws `provider_capability_error` after one attempt, with no retries, because no retry can give the model eyes (see [Refused Images](#refused-images)). Cache tokens are stripped from usage, because local models don't report them. The daemon's own `eval_duration` reaches `provider_reported.ollama` from the provider's metadata, and `throughput()` takes it as each step's window.

`provider_options.ollama.think` wins over neutral effort on this transport. `false` turns thinking off, `true` keeps the model's default, and a level string selects that level, with `'max'` clamped to `xhigh`. The peer reads no other key under `provider_options.ollama` at call time, so options such as `keep_alive` never reach the wire there. One `option_ignored` event names every key it dropped. Use the native transport for those raw `/api/chat` fields.

Tool-call salvage is on by default here, with a budget of 3, because a local runtime is where a model writes its call into the text instead of returning it. [`tool_call_repair_attempts`](./configuration.md#local-runtime-tool-reliability) changes the budget, and `0` turns it off.

### `transport: 'native'`

Ollama's native transport, the default, targets its own `/api/chat` endpoint (NDJSON streaming), **not** the OpenAI-compatible core, because that endpoint exposes what the compat `/v1` tail hides: the `options` runtime bag (`num_predict`, `temperature`, `top_p`, and every other knob), `keep_alive`, and `think`. If you only want OpenAI-compatible behavior against Ollama, the [compat recipe](#openai-compatible-servers-the-compat-recipe) via the `openai` provider is the simpler path; go native here when you need those raw Ollama knobs.

```ts
const engine = create_engine({
  providers: {
    ollama: {
      base_url: process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434',
      transport: 'native',
    },
  },
});
```

- **No auth, `base_url` still required.** Same local-runtime constraints as the `ai_sdk` transport.
- **Image input maps to the message's `images` array.** Bytes, bare base64, and a data URL go out as base64 with no data-URL prefix. An `http(s)` URL is refused with `provider_capability_error`, so fetch it and pass the bytes as [Sending an Image](#sending-an-image) shows.
- **A schema can constrain decoding.** A call without tools sends the composed JSON schema as the daemon's `format` field, and the adapter declares `structured_output`. The prompt instruction and the engine's validation and repair stay in place. A call with tools or a schema that can't become JSON Schema sends no `format` and stays on that path, and a passthrough `provider_options.ollama.format` replaces the derived field.
- **Effort maps onto `think`.** Unset omits the field, `'none'` sends `think: false`, `low` through `high` send their level, and `xhigh` and `max` send `'high'`. An explicit `provider_options.ollama.think` wins over the derived value. What the model thinks streams to `on_chunk` as `reasoning` chunks, so it reaches the trajectory too, and it isn't sent back with the next request.
- **Usage degrades gracefully.** `prompt_eval_count` / `eval_count` map to input/output tokens; when the runtime omits them the totals are zeroed rather than throwing.
- **The daemon's own timings pass through.** The nanosecond duration fields that `/api/chat` reports (`total_duration`, `load_duration`, `prompt_eval_duration`, `eval_duration`) land verbatim on `provider_reported.ollama`, so `eval_count` over `eval_duration` gives you the daemon's own decode rate. [`throughput()`](./api-reference.md#timing-and-tokens-per-second) takes `eval_duration` as an Ollama step's window for the same reason.
- **`provider_options.ollama` is raw `/api/chat` wire format.** Keys are Ollama's own native fields, shallow-merged last over the engine-computed body: `think`, `keep_alive`, `format`, and the nested `options` bag (`num_predict`, `temperature`, `top_p`, `num_ctx`, ...). These are **not** OpenAI-compatible keys: there's no `max_tokens` or `reasoning_effort` here (the engine writes the token limit into `options.num_predict`); pass a whole `options` object, since the shallow merge replaces it wholesale rather than deep-merging derived sampling params.

## `lmstudio`

LM Studio exposes an OpenAI-compatible server on a local port. `lmstudio` runs on the native transport by default, which the section below it covers. This part is about `transport: 'ai_sdk'`, which goes through `@ai-sdk/openai-compatible` and needs its peer:

```bash
pnpm add ai @ai-sdk/openai-compatible
```

```ts
const engine = create_engine({
  providers: {
    lmstudio: { base_url: 'http://localhost:1234/v1', transport: 'ai_sdk' },
  },
});

await engine.generate({
  provider: 'lmstudio',
  model: 'qwen2.5-coder-7b-instruct',
  prompt: 'refactor this function',
});
```

Same constraints as Ollama, so no API key, `base_url` required, no reasoning on `ai_sdk`, and cache tokens stripped. Tool-call salvage is on by default here too, with the same budget of 3. Image parts are forwarded as `image_url` content parts, and the model that the server has loaded decides whether it can read them.

### `transport: 'native'`

The native transport is the default. It talks to LM Studio's OpenAI-compatible server directly over `fetch`, with no `@ai-sdk/openai-compatible` peer. It rides the shared OpenAI-compatible core with the lmstudio dialect: **no auth**, `max_tokens` as the token-limit field, and **tolerant usage**. LM Studio often omits or approximates token counts, so the mapper zeroes the totals instead of throwing.

```ts
const engine = create_engine({
  providers: {
    lmstudio: { base_url: 'http://localhost:1234/v1', transport: 'native' },
  },
});
```

- **Image input maps to `image_url` parts.** Bytes, bare base64, and a data URL go out as a data URL, and an `http(s)` URL goes out unchanged. See [Sending an Image](#sending-an-image). Check that your LM Studio version and model accept the data-URL shape.
- **A schema can constrain decoding.** A call without tools sends the same `response_format` shape as `openai` native, with `strict: false`, and the adapter declares `structured_output`. A call with tools, a schema whose root isn't an object, or a schema that can't become JSON Schema sends none and stays on prompt and repair, and a passthrough `provider_options.lmstudio.response_format` replaces the derived field. This is the OpenAI-compatible dialect's shape, so check that your LM Studio version and model accept it.
- **Reasoning levels are forwarded, not dropped.** Unlike the `ai_sdk` transport, the native core maps a defined level to the flat `reasoning_effort`, as it does for `openai`, with `xhigh` and `max` clamped to `high`, and a model that doesn't reason simply ignores it server-side. Unset and `'none'` both omit the field.
- **`provider_options.lmstudio` is raw OpenAI-compatible wire format.** Keys are Chat Completions fields (**snake_case**: `max_tokens`, `reasoning_effort`, `top_p`, `stop`, ...), shallow-merged last over the engine-computed body. As with `openai` native, these don't port from the camelCase `ai_sdk` spellings.

## `claude_cli`

Spawns the `claude` binary and piggybacks on your local authenticated session.

```ts
const engine = create_engine({
  providers: {
    claude_cli: { auth_mode: 'oauth' },   // default is 'auto'; explicit is clearer
  },
  defaults: { provider: 'claude_cli', model: 'sonnet' },
});

await engine.generate({ prompt: 'say hi' });
```

The full guide is [cli.md](./cli.md).

The CLI resolves the bare tokens `opus`/`sonnet`/`haiku` to the latest itself, so passing one as `model` works for this transport. It's the single place where a short name is honored. Concrete ids pass through too.

## Model and Provider Resolution

`model` is an opaque string sent to the provider verbatim as its `model_id`; `provider` names the transport. Both can be set per call and as engine `defaults`. No resolution step runs, so there's no colon shorthand, no family expansion, and no alias table:

- `provider` resolves in this order: per-call `provider`, else `defaults.provider`, else the sole configured provider. Nothing falls back beyond that. With several providers configured and neither a per-call `provider` nor a default, `generate` throws `provider_required_error` ("no provider specified: pass `provider` to generate() or set `defaults.provider`", naming the configured providers).
- `model` resolves in this order: per-call `model`, else `defaults.model`, else a thrown `model_required_error`.

The provider receives `model` as-is and rejects an unknown id itself (a 404 or validation error). A 404's message says to check the id against the provider's model list and that `base_url` points at its API, and a 400 passes on the provider's own reason. A `provider` with no adapter registered on the engine throws `provider_not_configured_error`. (Exception: the `claude_cli` transport forwards `opus`/`sonnet`/`haiku` to the CLI, which resolves them to the latest.)

Need short names? Keep a plain `Record<string, string>` in your own code and resolve it before calling `generate`. Fascicle owns no model-name catalog.

## Optional Peer Loading

Every peer is loaded lazily on first `generate` against that provider. Missing peers throw a descriptive error at call time, not at construction:

```text
missing peer dependency '@ai-sdk/anthropic'. Install it with your package manager, e.g., `pnpm add @ai-sdk/anthropic` or `npm install @ai-sdk/anthropic`. Cause: …
```

This means constructing an engine with all eight providers doesn't force you to install their seven SDKs, only the ones you actually call. `ai`, the package that the `ai_sdk` kind calls `streamText` on, is itself an optional peer for the same reason: it's only imported from the one `ai_sdk` turn seam, so a `transport: 'native'` or `claude_cli` call never loads it. Missing it reports the same way:

```text
missing peer dependency 'ai'. Install it with your package manager, e.g., `pnpm add ai` or `npm install ai`. Cause: …
```

`pnpm add fascicle` alone, with no AI SDK peer of any kind installed, builds and runs a flow against `anthropic`/`openai`/`openrouter`/`lmstudio`/`ollama` on `transport: 'native'` or against `claude_cli`.

## Usage Normalization

Every adapter normalizes its provider's raw usage into a consistent `UsageTotals`:

```ts
type UsageTotals = {
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens?: number;
  cached_input_tokens?: number;
  cache_write_tokens?: number;
  cache_write_1h_tokens?: number; // the part of cache_write_tokens written for an hour
};
```

Fields that a provider can't report are absent from the result (not zero). `cache_write_1h_tokens` comes from Anthropic's `cache_creation` split, on the native transport and, through the raw usage that `@ai-sdk/anthropic` keeps in its metadata, on the `ai_sdk` transport too. On `bedrock` it comes from the `cacheDetails` that Converse reports. A write that no provider splits out counts as a five-minute write. `GenerateResult.usage` is the sum across all model turns, and each model turn's own totals live in `steps[i].usage`.

## Provider-Reported Detail

Providers volunteer detail beyond text, usage, and finish reason, like Bedrock's guardrail trace, Anthropic's cache breakdown, OpenAI's service tier. All of it arrives on `GenerateResult.provider_reported`, keyed by provider name and otherwise untranslated:

```ts
const res = await engine.generate({ prompt: 'hi', max_tokens: 64 });
const bedrock = res.provider_reported?.['bedrock']; // opaque: narrow at the use site
```

The keys are the provider's own and the payloads are opaque, so the engine models neither. The field is absent, never an empty object, when a provider reported nothing on that call.

Two properties are worth knowing:

- **Per turn and per call.** Every step keeps its own payload in `steps[i].provider_reported`. The call-level field carries the payload of the last step that reported one, the same way `content` and `finish_reason` reflect the final turn. Opaque payloads can't be summed the way usage and cost are, and a provider reports the same keys on every turn, so merging them would overwrite rather than combine.
- **The same under streaming.** A streamed run and a plain run of the same call report the same payload, because the AI SDK carries it on the streamed step-finish as well as on the plain result.

For an `ai_sdk` provider this is the SDK's `providerMetadata` passed through, so it works for every provider on that transport, including custom ones, with no per-provider code. A `native` adapter fills the same field by setting `provider_reported` on the `TurnResult` it returns. The `claude_cli` provider, which owns its whole loop, reports `session_id`, `duration_ms`, and (when the CLI reports it) `duration_api_ms` under a `claude_cli` key, and `claude_cli_reported(result)` reads that entry back already typed (see [cli.md](./cli.md#multi-turn-is-via-session_id)).

One gap is worth naming. When the AI SDK rejects a structured-output response before Fascicle's own schema repair sees it, the recovered turn has no payload to report, because the SDK's error doesn't carry one. The repair turn that follows reports normally. On the `ai_sdk` transport this affects only the providers that declare the `structured_output` capability (`ollama`, `lmstudio`). A native transport sends its own field and reports the turn as usual. On those two `ai_sdk` providers, if the recovered turn also carries a non-`stop` finish reason there's no repair turn at all, and the call throws `incomplete_generation_error` with `provider_reported` undefined for the same reason.

## Prompt Caching

A model API keeps nothing between requests, so every turn of a tool loop sends the whole conversation again. Without a cache, a long loop pays the full input price for the same prefix on every turn, and its input cost grows with the square of its length. The `cache` option asks the provider to keep that prefix for a while, so the next turn reads it back at a fraction of the price. It takes `'off'`, `'5m'` (a five-minute lifetime), or `'1h'` (a one-hour one), on a call or as an engine default, and a call's own value wins over the default:

```ts
const engine = create_engine({
  providers: { anthropic: { api_key: process.env.ANTHROPIC_API_KEY!, transport: 'native' } },
  defaults: { cache: '1h' },
});

await engine.generate({ model: 'claude-sonnet-5-5', prompt: 'hi', cache: 'off' });
```

Any other value throws `engine_config_error`, at `create_engine` for a default and at `generate` for a call.

What the setting does depends on how the provider caches, which its adapter declares in a `prompt_cache` field. The engine reads that declaration beside the setting the call asked for (its own `cache`, or the engine's default when it sets none):

| The adapter declares | What the call gets |
| --- | --- |
| `'with_tools'` | the setting it asked for, or else a five-minute cache when it has tools and none when it doesn't |
| `'opt_in'` | the setting it asked for, or else no cache |
| `'automatic'` | no cache request, and an explicit `'5m'` or `'1h'` records `option_ignored` with the reason "the provider caches on its own" |
| nothing | no cache request, and an explicit `'5m'` or `'1h'` records `option_ignored` with the reason "this adapter doesn't request prompt caching" |

The default follows the price. A cache write costs more than reading the same tokens plainly (1.25 times the input price for a five-minute write on Anthropic, and twice the input price for a one-hour one), and it pays back only when a later request reads it. A one-shot call never does, so it doesn't cache unless it asks. A tool loop reads its prefix back on every turn after the first, which is why tools turn caching on where the adapter declares `'with_tools'`.

![A coat check with short and long tickets](./images/coat-check-cache.svg)

*Prompt caching works like a coat check: checking the prefix in costs extra, every later turn picks it up cheaply, and a router that sends a turn to another upstream finds nothing there.*

The built-in adapters declare this:

| Provider | How it caches |
| --- | --- |
| `anthropic` | Both transports declare `'with_tools'`. The native one sends a top-level `cache_control`, and the `ai_sdk` one sets the call-level `cacheControl`, which `@ai-sdk/anthropic` sends as that same field. |
| `openai` | Both transports declare `'automatic'`, since OpenAI caches a long prompt on its own. |
| `google` | Declares `'automatic'`, since Gemini 2.5 and later cache on their own. |
| `openrouter` | `transport: 'native'` declares `'opt_in'` and sends the same top-level `cache_control` that Anthropic takes, which is meant for Claude models (see [`openrouter`](#openrouter)). The `ai_sdk` transport declares nothing. |
| `bedrock` | Declares `'opt_in'` and sends a `cache_control` inside `additionalModelRequestFields`, which only the Claude models that support automatic caching take (see [`bedrock`](#bedrock)). |
| `ollama`, `lmstudio` | Declare nothing on either transport. |
| `claude_cli` | Claude Code caches its own prompts, so a per-call `cache`, `'off'` included, records `option_ignored` with the reason "the provider caches on its own". |

A custom adapter can declare any of the three values (see [Writing Your Own](#writing-your-own)), and one that declares nothing asks for no cache. An `ai_sdk` adapter that declares `'with_tools'` or `'opt_in'` also needs a `translate_cache`, which turns the setting into call-level provider options, since the engine can't know where a provider package reads one. The engine lays what it returns over the caller's `provider_options`, key by key under each provider, so the hook receives those options and leaves out any key that the caller's value should win. Without a `translate_cache`, the adapter counts as declaring nothing.

On Anthropic's native transport, a setting of `'5m'` sends `cache_control: { type: 'ephemeral' }` at the top of the request, and `'1h'` adds `ttl: '1h'`. That one field turns on Anthropic's automatic caching, which puts the breakpoint on the last block that the request can cache and moves it forward as the conversation grows. A `cache_control` of your own under `provider_options.anthropic` wins over the one that the setting derives, since an explicit wire key always does. The `ai_sdk` transport sends the same field through `@ai-sdk/anthropic`'s `cacheControl`, and a `cacheControl` of your own under `provider_options.anthropic` wins there. That package drops a call-level `cache_control`, so if you spell it that way, the adapter sends it as `cacheControl` for you. OpenRouter's native transport sends the same field, and a `cache_control` under `provider_options.openrouter` wins over it. If the API answers with a 400 that names `cache_control`, see [troubleshooting](./troubleshooting.md#a-400-that-names-cache_control).

Cost estimation prices each kind of cache traffic at its own rate. A read costs the row's `cached_input_per_million`, a five-minute write its `cache_write_per_million`, and a one-hour write its `cache_write_1h_per_million`, or twice `input_per_million` when the row sets none, which is Anthropic's rate. The one-hour part is `usage.cache_write_1h_tokens`, so on a provider that doesn't report the split, every write prices at the five-minute rate. A one-hour cache pays for itself when a loop's turns come more than five minutes apart, as a human's replies often do.

A prompt shorter than the model's minimum doesn't cache, and nothing fails to say so. Anthropic's minimum runs from 512 to 4,096 tokens, depending on the model, and below it the request goes through uncached, with no write and no read in its usage. A short system prompt and a first question often fall under it, so a loop starts caching only once its conversation grows past the minimum.

Two things in the trajectory say whether the cache is working. Each turn's `response_received` carries `cache_hit_ratio`, the share of its input that it read from the cache (`cached_input_tokens / input_tokens`, to three decimals), on every turn that had cache traffic, so a turn that only wrote reads 0, and a loop that caches well climbs toward 1 from its second turn on. When a turn reads nothing from the cache right after a turn of the same call that read or wrote some, the loop also records `{ kind: 'cache_miss', step_index, span_id, previous_cached_tokens, input_tokens, after_prepare_step }`. `previous_cached_tokens` is the previous turn's reads plus its writes, the prefix that this turn expected to find, and `after_prepare_step` says whether a `prepare_step` hook replaced this turn's messages. The rule needs no model's minimum and no knowledge of the provider, so a miss is worth reading wherever it fires.

A miss usually has one of four causes:

- **The cache expired.** A five-minute entry lives five minutes from the start of the request that last wrote or read it, not from the end of its response, so a long generation eats into the time that the next request has, and so does a slow tool or a human's reply. `'1h'` gives a slow loop more room.
- **Something changed the top of the array.** The cache matches a request by its prefix, so a new system prompt, a tool list that changed, or an earlier message rewritten sends the whole prefix again. A `prepare_step` that keeps a sliding window does this on every turn once it engages, and `assert_prefix_stable` in `fascicle/testing` catches it in a test.
- **The prefix fell out of the window that the cache checks.** Anthropic checks at most 20 positions back from the breakpoint for an earlier entry. Its docs promise to count a run of tool calls, or of tool results, as one position only on the Claude API, so on Vertex AI or Bedrock, a wide parallel turn's calls and results can push the cached prefix out of reach.
- **The request went somewhere else.** A cache lives with the upstream that wrote it, so a router that sends the next turn to a different upstream (OpenRouter can) finds nothing there. A loop that sends a `session_id` under `provider_options.openrouter` (or under `provider_options.anthropic` when `anthropic` points at OpenRouter's Messages endpoint) stayed on one upstream for every turn when I ran it. A loop that has to stay put can name its upstream, with `provider: { order: ['Amazon Bedrock'], allow_fallbacks: false }` in the same place.

## Cost Estimation

`GenerateResult.cost` is populated when the resolved `provider:model_id` has a pricing row in the engine's `PricingTable`, or when the provider reports what the call cost. Missing rows simply omit `cost`, and the run doesn't fail. `is_estimate: true` is always set; pricing tables drift, treat the number as a budget signal, not an invoice.

The default table has rows for the current Claude, OpenAI, and Gemini models at the list prices that were checked on 2026-10-18 (Gemini 4 Argon's on 2026-12-24), and `src/engine/pricing.ts` names the page that each provider's rows came from. A model whose price rises with the length of the prompt gets its base tier, so a long prompt to Claude Haiku 5.5, a `gpt-6` model, or Gemini 2.5 Pro costs more than its row says. Gemini 3.8 Flash's price doubles on 2027-01-01, so register your own price for it after that date.

`openrouter` on `transport: 'native'` needs no row. OpenRouter reports its charge on every response, streamed or not, and each step records that figure as its cost, with the `cost` event's `source` set to `'provider_reported'` and no `pricing_missing` event. A reported charge wins over a pricing row for the same model, because it's what you were charged, and a row for an OpenRouter model id would be a guess at a price that OpenRouter can change. A tool loop's `GenerateResult.cost` is then the sum of what each request cost. OpenRouter reports one total, so Fascicle splits it across input, output, and cache tokens by their weight, the way it splits the total that `claude_cli` reports. The total is exact and the split is an estimate, which is why `is_estimate` stays `true` here too.

On a request that used your own provider key (BYOK), OpenRouter's `cost` is only its fee, and the provider's charge arrives beside it as `cost_details.upstream_inference_cost`. The step's cost adds the two, since a budget means what the request cost you, and an upstream cost of `null` counts as nothing. `provider_reported.openrouter` keeps `cost`, `is_byok`, and `cost_details` as OpenRouter sent them, if you want the raw figures. The `ai_sdk` transport's `openrouter` reads no reported cost, so it still needs a pricing row like any other provider.

## Writing Your Own

For a server that speaks OpenAI's Chat Completions there's nothing to write, because `openai_compatible` makes [the factory](#openai-compatible-servers-the-compat-recipe).

A custom provider is a `ProviderFactory`, a synchronous function that takes the init object from `providers` and returns an adapter of any kind. Register it under `custom_providers` at construction; no fork or upstream change is needed, and a private provider lives entirely in your own repo. The registration mechanics (custom-first resolution, shadow-throws, construction-time only) are documented in [configuration.md](./configuration.md#custom-providers).

Pick the kind by how much of the loop you want to inherit (see [Three integration depths](#three-integration-depths)); whichever you pick, the adapter plugs into the same `generate`, tool loop, cost accounting, and trajectory.

A call that asks for something your adapter's `supports` denies fails before any request goes out. It throws `provider_capability_error` for `schema`, `tools`, or `streaming`, and the message names the call option to drop (`schema`, `tools`, or `on_chunk`) or says to route the call to a provider that supports it. Every built-in adapter supports all three, so only a custom provider's callers see these.

An `ai_sdk` or `native` adapter that fronts a local runtime can declare `tool_call_repair_attempts`, the salvage budget that its calls get when neither the call nor the engine's defaults set one. The built-in `ollama` and `lmstudio` adapters declare 3, and an adapter that declares nothing gets 0.

### `kind: 'ai_sdk'`: Wrap an AI SDK Community Provider

Implement `build_model` (return the SDK's model object, loading the SDK lazily inside it), `translate_effort`, `normalize_usage` (the exported `default_normalize_usage` covers the standard v7 usage shape), and `supports`. A complete worked example lives in [configuration.md](./configuration.md#custom-providers).

`translate_effort(effort, provider_options?)` returns an `EffortTranslation`. The first argument is `undefined` when neither the call nor the engine defaults set an effort, so handle that case before mapping a level. The second holds the caller's options merged over the engine defaults, and most adapters can ignore it. When your provider package reads the AI SDK's `reasoning` option, put the level in the translation's `reasoning` field and leave `provider_options` empty, as the built-in `anthropic`, `bedrock`, `google`, and `openai` adapters do, and the package maps it per model. When the package doesn't read the option, build the level into `provider_options` yourself, as `openrouter` does.

The transport calls `streamText` for every turn, whatever your adapter's `supports('streaming')` says, so the model your `build_model` returns has to implement `doStream`, as every AI SDK model does. On this kind, `supports('streaming')` decides only whether a caller may pass `on_chunk`.

The transport keeps each part's `providerMetadata` as its `provider_options` and gives it back on the next request, with no code of yours. It sends a reasoning part back only when the part carries data under the adapter's `metadata_key`, which defaults to its `name`. A custom provider can't take a built-in name, so if yours wraps `@ai-sdk/anthropic` (on Vertex, say) under a name of its own, set `metadata_key: 'anthropic'`, the key that the package writes under, or every turn's reasoning stays behind.

### `kind: 'native'`: Raw HTTP against a Provider's Own API

Implement a single model turn; the engine supplies retry, error classification, abort, streaming dispatch, and the whole tool loop above it.

```ts
import { create_engine, type ProviderFactory } from 'fascicle';

const create_acme_native: ProviderFactory = (init) => ({
  kind: 'native',
  name: 'acme',
  async invoke_turn(req) {
    // req: one resolved turn (messages, tools, model_id, system, effort,
    // sampling params, abort signal). Map it to your wire format:
    const response = await fetch('https://api.acme.dev/v1/chat', {
      method: 'POST',
      headers: { authorization: `Bearer ${init.api_key}` },
      body: JSON.stringify(to_acme_body(req)),
      signal: req.abort,
    });
    if (!response.ok) throw await to_classifiable_error(response);
    // When req.stream is true (every turn, if supports('streaming') is), emit
    // StreamChunks through req.dispatch_chunk as they arrive AND return the
    // fully aggregated result.
    return from_acme_response(await response.json()); // -> { text, tool_calls, finish_reason, usage }
  },
  supports: (c) => c === 'text' || c === 'tools' || c === 'schema' || c === 'streaming',
});

const engine = create_engine({
  providers: { acme: { api_key: process.env.ACME_API_KEY ?? '' } },
  custom_providers: { acme: create_acme_native },
});
```

Rules of the road for native adapters:

- **Never retry internally.** Throw failures in classifiable shapes (`status` and `responseHeaders` for HTTP errors) and let the engine's retry policy own attempts; hidden retries are exactly the illegibility that the engine refuses. An optional `classify_error(err)` overrides the shared classifier when your provider's error shapes need it.
- **Streaming means both.** When `req.stream` is true, push chunks through `req.dispatch_chunk` and still return the aggregated `TurnResult`; streamed and non-streamed results for the same input must be equal. An adapter whose `supports('streaming')` is true gets `stream: true` on every turn, whether or not the caller passed `on_chunk`, and the engine passes the chunks on only to a consumer. One that doesn't support streaming keeps whole-body turns, and with them Node's limit, since `fetch` gives up on a response whose headers take more than 300 seconds.
- **Throw a cut-off stream as a network failure.** A stream that ends before its closing event is a dropped connection, so throw it in the `{ kind: 'network' }` shape, and the engine retries it when nothing consumed the chunks. A streamed request that gets a JSON reply back should read it as a whole body, the way the built-in adapters do.
- **Skip `structured_output` unless you truly constrain decoding.** Claiming `schema` is enough; the engine's repair loop does the rest.
- **Return what the provider wants back.** When a turn holds reasoning, or a part that carries your provider's data, set `TurnResult.content` to the turn's parts in the order that the provider sent them, with that data under your provider's name in each part's `provider_options`. Leave it out otherwise. The tool loop builds the next assistant message from it, and `text` and `tool_calls` stay what everything else reads.
- **Give the `reasoning` and `opaque` part kinds branches of their own.** An assistant message's parts are `text`, `tool_call`, `reasoning`, and `opaque`. A mapper that's written as `if (part.type === 'text') … else` sends a reasoning or opaque part down its tool-call branch, which TypeScript usually catches, since neither part has an `id`. Send an opaque part back only when it carries a block under your provider's name, and skip it otherwise. Send a reasoning part back only when `part.provider_options?.[your_name]` is set, and drop it otherwise, so another vendor's signature, or text with no signature, never reaches your wire.
- **Say when a turn was paused.** If your provider can stop a turn partway through its response and expect you to continue it, set `TurnResult.paused: true` and leave `finish_reason` at `'stop'`. The loop sends the turn's assistant message back with nothing after it and asks for another turn.
- **Put a mid-stream server message on `provider_message`.** When the provider sends an error event in the middle of a stream, throw an error that carries the event's own text, and nothing else, as `provider_message` (for a status the engine retries, `Object.assign(new Error(detail), { status, provider_message })`; otherwise `new provider_error(detail, { provider_message })`). A caller who wants to show the server's own reason reads that field off the final error. The built-in `anthropic`, `openai`, and `ollama` native adapters all do this.
- **Take the caller's `fetch`.** `ProviderInit` has an optional `fetch`. Call `(init.fetch ?? fetch)(...)` where the example above calls `fetch(...)`, so a caller can read a response's headers, or a test can answer without a server, the way they can with the built-in adapters (see [`fetch`](#fetch-reading-a-responses-headers)).
- **Wait as long as the turn may take.** `req.turn_timeout_ms` is the turn's budget when it has one, and `req.abort` already ends the turn when it's spent. `fetch` still gives up on a server that's silent for 300 seconds, so an adapter for a slow server sends a turn with a longer budget another way, as the built-in ones do (see [Waiting Longer Than Five Minutes](./configuration.md#waiting-longer-than-five-minutes)).
- **Hand every body you send to `req.on_wire`.** When a call captures at `'wire'`, the request carries `on_wire`. Call `req.on_wire?.({ url, body })` with the body object just before you serialize it, once for each attempt, and never pass a header, since a header carries the key. The loop records it as `request_wire` from a copy, so nothing that a redactor does reaches your request. An adapter that never calls it simply records no body.
- **Report a cost you're given.** If your provider reports what a turn cost, set `TurnResult.reported_cost_usd` in US dollars. The loop records it in place of a pricing-table estimate, split across the token types by their weight.
- `NativeProviderAdapter`, `TurnRequest`, and `TurnResult` are exported from `fascicle`, so you can type the adapter and its mapping helpers explicitly instead of relying on `ProviderFactory`'s contextual check, and so are `AssistantContentPart` and `ProviderOptions` for the parts.

### `kind: 'external'`: Delegate to Something That Is Already an Agent

Implement `generate(opts, resolved)` returning a full `GenerateResult`, plus `dispose` and `supports` (see the exported `ExternalAgentAdapter` type). The engine hands over the entire call: your adapter owns any looping, and loop-level options like `tool_call_repair_attempts` don't apply. The in-tree reference is the `claude_cli` adapter.

No *mutable* runtime registry exists, but a provider that only becomes known after construction is still first-class, because `engine.with_providers(providers, custom_providers?)` returns a new engine with the extra providers merged in, leaving the original untouched. See [configuration.md](./configuration.md#registering-a-provider-after-construction-with_providers).
