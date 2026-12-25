# Troubleshooting

The errors you're most likely to hit on your first run, and what each one means.
Fascicle fails loudly with named error types instead of silent fallbacks, so the
error name usually points you straight at the cause.

## `Cannot find package '@ai-sdk/...'`: Peer Not Installed

Provider SDKs are optional peers that load on the first `generate` against that
provider. The error is descriptive and arrives at call time, not construction:

```text
missing peer dependency '@ai-sdk/anthropic'. Install it with your package manager, e.g., `pnpm add @ai-sdk/anthropic` or `npm install @ai-sdk/anthropic`. Cause: …
```

Install the peer for the provider you actually call, or drop that provider from
the config. Constructing an engine with several providers doesn't require all of
their SDKs. See [providers.md](./providers.md#optional-peer-loading).

## `provider_not_configured_error`

The error itself fires at call time. A misspelled provider fails earlier with
a different error, and the timing tells the two apart.

- **At construction**, a key in your `create_engine({ providers })` matches no
  built-in provider and no `custom_providers` entry, so the engine can't
  build an adapter for that name at all. That throws `engine_config_error`
  (`unknown provider '<name>': use a built-in provider (...), or register a
  factory for '<name>' in custom_providers`) rather than this error. Fix the
  spelling, or register the custom provider factory under `custom_providers`.
- **At call time**, the resolved `provider` for a `generate` call names an
  adapter that the engine wasn't configured with. Constructing an engine never
  fails for a *missing* provider; that failure is deferred to the first call
  against it. Add the provider to the config, or point `defaults.provider`
  (or the per-call `provider`) at one you did configure.

## `provider_required_error`

The engine couldn't pick a provider, because the call named none, no
`defaults.provider` is set, and more than one provider is configured, so
there's no sole candidate. The message is:

```text
no provider specified: pass `provider` to generate() or set `defaults.provider` (configured: anthropic, ollama)
```

No fallback provider exists. Pass `provider` on the call, or set
`defaults: { provider: '...' }` on the engine. An engine with exactly one
configured provider never throws this; the sole provider is used. The error
carries the configured provider names on `.configured`.

## `model_required_error`

No `model` was passed on the call and no `defaults.model` is set. Pass a model id,
or set `defaults: { model: '...' }`. Remember model ids are opaque and sent
verbatim, so use the provider's real id (`claude-sonnet-5-5`, `gpt-6.1-sol`, a Bedrock
inference profile, an Ollama tag). The one exception is `claude_cli`, where the
bare tokens `opus`/`sonnet`/`haiku` are resolved by the CLI itself. See
[configuration.md](./configuration.md#model-and-provider-two-axes).

## Duplicate Tool Names (`engine_config_error`)

A call passed two or more tools under one name, and the engine threw
`engine_config_error` before it sent anything. The message names each
duplicate and how many times it appears:

```text
duplicate tool names: search (2), read_file (3); give each tool its own name, or pass `name_prefix` to mcp_client for one server's tools
```

The loop and every transport look a tool up by its name, so a second tool
under the same name used to replace the first without a word, and the model
could never call the one that disappeared. Give one of them a name of its own.
Two MCP servers that advertise the same tool are the usual cause, and
`mcp_client(config, { name_prefix: 'gh_' })` puts a prefix on one server's
tools, exactly as you write it, so the model sees `gh_search` while the server
is still called with `search`. In an ACP session, a tool of your own under a
workspace tool's name throws the same way when both sit in one call (see
[acp-coding.md](./acp-coding.md#the-workspace-tools)).

## `ERR_PACKAGE_PATH_NOT_EXPORTED`: `require()` from CommonJS

Fascicle ships ESM only, but its `exports` map carries a `default` condition,
so a CommonJS consumer on Node >= 24 (the supported floor) can
`require('fascicle')` directly, since Node loads the ESM build through native
`require(esm)`. No CJS artifacts exist; the same files serve both.

Seeing this error:

```text
Error [ERR_PACKAGE_PATH_NOT_EXPORTED]: No "exports" main defined in .../node_modules/fascicle/package.json
```

means an older Fascicle (0.12.0 or earlier), whose exports map was
import-only. Upgrade, or import it (`import { run } from 'fascicle'`) from an
ES module.

- Check `node -v`. Fascicle requires Node >= 24; on an older Node you'll
  see syntax errors from modern language features long before anything
  Fascicle-specific.

## `not assignable to parameter of type 'never'` at `run()`

An unannotated `chain()` can't know its input type, so your first
`run(flow, input)` fails. Through 0.16.3 the type is `never`, and the error is
TS2345: `Argument of type '...' is not assignable to parameter of type 'never'`.
Later releases type it as `ChainInputUndeclared<"call .input<T>() on the chain to say what it takes">`, so the error says what to do. Either way,
state the input type when opening the chain, with `chain<Input>()`, or
`chain('name').input<Input>()` when the input binding is renamed.

## Provider Auth Failures (401 / 403)

A configured provider rejected the credentials. A 401 throws
`provider_auth_error` on either transport, and its message names the key to
check, as in `anthropic authentication failed (401): invalid x-api-key: check
providers.anthropic.api_key`. A 403 is a `provider_error` that says the
credentials lack access to the model or endpoint. Releases through 0.17.4 throw
the AI SDK's own `APICallError` for both on the `ai_sdk` transport, and leave
the fix out of the message on the native one. Check that the right environment
variable is set and passed into the config:

| Provider     | Credential                                                   |
| ------------ | ------------------------------------------------------------ |
| `anthropic`  | `ANTHROPIC_API_KEY`                                          |
| `openai`     | `OPENAI_API_KEY`                                             |
| `google`     | `GOOGLE_API_KEY`                                             |
| `openrouter` | `OPENROUTER_API_KEY`                                         |
| `bedrock`    | `region` (required) plus an AWS credential path              |
| `ollama` / `lmstudio` | no key; a reachable local `base_url`               |

A key with a line break in the middle, from a paste that wrapped or a file that
holds two keys, can't go in a request header. `create_engine` throws
`engine_config_error` for it, and the message names the setting without
repeating the key. A line break or a space at either end of a key does no harm,
since `create_engine` takes it off.

Neither `ollama` nor `lmstudio` sends credentials, so a 401 from either comes
from something in front of the server, such as a proxy, and its message says
to check that `base_url` reaches the server without one.

`bedrock` throws `engine_config_error` if `region` is missing entirely. The
adapter never reads `AWS_REGION` itself, so pass it in from your config
(`region: process.env.AWS_REGION`) if that's where it lives. Beyond that,
supply an `api_key`, explicit SigV4 keys, or `use_credential_chain: true`.
Omitting all three does *not* reach the AWS credential chain.
`@ai-sdk/amazon-bedrock` reads `AWS_ACCESS_KEY_ID` /
`AWS_SECRET_ACCESS_KEY` from the environment only and never opens
`~/.aws/credentials`, so a working `aws` CLI profile still fails with a SigV4
credentials error that looks like a missing IAM grant. Set
`use_credential_chain: true` (and install `@aws-sdk/credential-providers`) to
use the profile. For the per-provider notes, read [providers.md](./providers.md).

## A Provider Could Not Be Reached

A request that never got an answer fails with the URL that it went to, what
failed, and what to check:

```text
provider_error: network after 4 attempts: ollama could not be reached at http://localhost:11434/api/chat: fetch failed (ECONNREFUSED): check base_url, and that the server is running (ollama serve)
```

The engine retries a network failure before it gives up, so the error comes
after a pause. `ECONNREFUSED` means nothing is listening at that address, which
for a local server usually means that it isn't running, so start it, with
`ollama serve` for Ollama or `lms server start` for LM Studio. `ENOTFOUND` means
the host name doesn't resolve, and a timeout means that something on the way
dropped the request, so check `base_url` for a typo and that this machine can
reach it. The URL is your `base_url` with the provider's path on the end, and
the message leaves out any credentials or query in it. A connection that drops
after the response began says `connection dropped while reading the response`
instead, since the request reached the server. Releases through 0.17.4 say
only `ollama native: network failure: fetch failed` on the native transport,
and `fetch failed` on the `ai_sdk` one, without a retry.

## `UND_ERR_HEADERS_TIMEOUT`: The Server Was Silent for Five Minutes

The server took the request and then sent nothing for 300 seconds, which is
where Node's `fetch` gives up:

```text
provider_error: network after 4 attempts: ollama sent nothing for as long as fetch waits (UND_ERR_HEADERS_TIMEOUT), which is 300 seconds unless the app changed it: if the model is only slow, set turn_timeout_ms above 300000 and the turn waits that long
```

With a local model it's usually a long prompt on a slow machine, and every retry
can end the same way. Set `turn_timeout_ms` to more than five minutes and the
turn waits for all of it (see
[Waiting Longer Than Five Minutes](./configuration.md#waiting-longer-than-five-minutes)).
`UND_ERR_BODY_TIMEOUT` is the same silence later in the answer, such as the one
that Ollama leaves while a model writes a tool call. The option changes nothing
on the `ai_sdk` transport, so move the provider to `native` first.

## `provider_capability_error`: The Model Refused an Image

You sent an image part and the call failed on its first attempt with a message like this one:

```text
provider 'ollama' does not support 'image_input': the model refused the image (image input is not supported): send it to a model that takes images, or drop the image part
```

The server told the engine that the model cannot read images. Retrying would only get the same answer, so the engine stops after one attempt. This is common on a local runtime, where the model that you loaded decides whether it can read an image. It is not a problem with your image.

Two things cause it:

- **The model has no vision.** Pick a model that takes images (for Ollama, one whose `ollama show` output lists `vision`), or drop the image part.
- **The image is a URL that native Ollama won't fetch.** Every transport sends an image part, but native Ollama, its default, refuses an `http(s)` URL before any request goes out. Fetch the image yourself and pass its bytes, as [Sending an Image](./providers.md#sending-an-image) shows.

See [Refused Images](./providers.md#refused-images) and the [Capability Matrix](./providers.md#capability-matrix).

## `turn_timeout_error`

A single model turn took longer than `turn_timeout_ms` and the engine gave up on it. The message names the budget and the fix:

```text
turn exceeded turn_timeout_ms budget of 60000ms: raise turn_timeout_ms on the call or in the engine's defaults if the model needs longer
```

Set `turn_timeout_ms` on the call, or in `defaults` when you create the engine. A slow local model, or a long answer from a large model, is the usual cause. The engine treats an expiry as a `timeout` failure, so it retries the turn while `'timeout'` is in the retry policy's `retry_on` and attempts remain. If you narrowed `retry_on`, add `'timeout'` to it (see [Retry Policy](./configuration.md#retry-policy)). A turn that has already sent a chunk to your `on_chunk` does not retry. It fails as a `stream interrupted` `provider_error` instead.

## `claude_cli` Problems

| Symptom                                            | Cause and fix                                                                 |
| -------------------------------------------------- | ----------------------------------------------------------------------------- |
| `claude_cli_error` with `reason: 'binary_not_found'` | The `claude` binary isn't on `PATH`. Install Claude Code, or set `binary`. |
| `binary_not_found` whose message says `bwrap` found no binary | The `claude` binary sits outside the paths that the `bwrap` sandbox binds, such as in your home directory. Point `binary` at a `claude` under one of the paths that the message lists, or switch the sandbox to `kind: 'claude_code'`. The [roadmap](./roadmap.md#known-issues) tracks this. |
| `provider_auth_error` with `refresh_command: 'claude auth login'` | The CLI session is missing or expired. Run `claude auth login`. |
| `claude_cli_error` with `reason: 'startup_timeout' \| 'stall_timeout'` | No first chunk within 120s, or a 300s gap mid-stream. Check connectivity; raise `startup_timeout_ms` / `stall_timeout_ms`. |
| `claude_cli_error` with `reason: 'sandbox_unavailable'` | A `claude_code` sandbox can't start, so on Linux and WSL2 install `bubblewrap` and `socat`. Or Claude Code is older than 2.1.314, so run `claude update`. Under the deprecated `bwrap` and `greywall` kinds, the wrapper isn't installed. |
| `claude_cli_error` with `reason: 'subprocess_exit'` | The CLI exited non-zero for a reason that the adapter doesn't recognize. The message carries what the CLI wrote, or says that it printed no reason. Run `claude -p hello` in the same directory to see whether the CLI works by itself. |
| `claude_cli_error` with `reason: 'no_result_event'` | The CLI exited cleanly and never wrote its result event, so the call has no answer to return. Retry the call. When it happens again, run `claude update`, since an older CLI may not write one. |
| `claude_cli_error` with `reason: 'result_error'` | The CLI reported the run as failed, and the message gives the CLI's own text after `claude CLI returned an error result`. Set `trajectory` on the call to see the turns that led to it. |
| A sandboxed Bash command fails with "the read block does not allow without asking" | Under a `claude_code` sandbox, a command that names a path outside the working directories is refused before it runs, `/dev/null` included. Point the output at a file inside the working directory, or add the directory that it names with `--add-dir` in `extra_args`. |
| Your tools silently do nothing                     | Default `tool_bridge: 'allowlist_only'` drops `execute` closures and records a `cli_tool_bridge_allowlist_only` trajectory event. Use `tool_bridge: 'forbid'` to turn that into an error. |

Releases after 0.17.4 put the fix in the message as well: a missing binary
says to install Claude Code or set `providers.claude_cli.binary`, an auth
failure ends `run claude auth login`, and a timeout names the option to raise.
From 0.19.0 on they do the same for the rest of the table. The `bwrap` and
missing-wrapper messages name the config to change, an exit that printed no
reason says so, and the exit, missing-result, and error-result messages each
end with the check or the retry that the table gives.
Every `claude_cli_error` carries a `stderr_snippet` (first 512 bytes of stderr).
The full guide is [cli.md](./cli.md).

## A Cancelled Run Keeps Consuming Tokens or Holding Resources

Cancellation is cooperative and not preemptive, so `timeout(inner, ms)` and a SIGINT/SIGTERM
abort both signal `ctx.abort`, but neither can force a step that ignores that signal to
stop. `run(...)` returns (or throws `timeout_error`/`aborted_error`) on schedule, while
the abandoned step (a `model_call` whose transport never saw the signal, a tight loop
that never checks `ctx.abort.aborted`, a subprocess started without it) keeps running in
the background. For a model call this means the provider keeps generating, and billing,
tokens for a response nothing will read.

No fix exists on Fascicle's side, because JavaScript has no way to preempt a promise it
does not control. The fix is in the step, so pass `ctx.abort` to every `fetch`, `child_process`,
or other abortable call that the step makes, and check `ctx.abort.aborted` between iterations
of any loop that doesn't otherwise await something abortable. See
[concepts.md](./concepts.md#cancellation-is-cooperative).

## Streaming Stops Retrying / Logs Look out of Order

- Retries don't resume past the first chunk that reached your `on_chunk`. Once
  you've seen part of a stream, a failure partway through it isn't retried,
  since a retry would hand you that part again; the orchestrator enforces that
  boundary. With no `on_chunk`, nothing reached you, so a turn that fails
  mid-stream retries the whole turn. The failure is a `provider_error` that
  opens `stream interrupted`, and from 0.19.0 on it ends by saying
  that it wasn't retried because `on_chunk` had already received output, so
  retry the whole call yourself when a repeated first half is acceptable. To
  show a user the server's own reason, read `provider_message` off the error
  in place of cutting it out of the message. See
  [configuration.md](./configuration.md#retry-policy).
- The bundled `filesystem_logger` writes synchronously, so it's meant for dev
  tools and short runs; roll your own `TrajectoryLogger` for a long-running
  server. Span parentage is threaded by the runner (`parent_span_id`), so span
  trees are correct under `parallel`/`map` concurrency; only the spans that are
  emitted without a parent (a logger driven directly, outside a run) fall back
  to a best-effort in-memory stack. See
  [concepts.md](./concepts.md#adapter-limits).

## `GenerateResult.cost` Is Missing

Cost is populated when the resolved `provider:model_id` has a row in the pricing
table, or when the provider reports what the call cost, as OpenRouter does on
its native transport, which is its default. An unpriced model returns usage without cost, which isn't
an error. Add a row with `engine.register_price(provider, model_id, { ... })` or
the `pricing` config key. The `ai_sdk` transport's `openrouter` reads no reported
cost, so it needs a row like any other provider. `is_estimate` is always `true`,
a reported total included. That total is what OpenRouter charged, but Fascicle
splits it across input, output, and cache tokens by their weight, and the split
is an estimate. Treat a number that a pricing row produced as a budget signal.
See [configuration.md](./configuration.md#pricing).

## `GenerateResult.provider_reported` Is Missing

The field is present only when the provider volunteered detail on that call, and
it's keyed by provider name, so read `provider_reported.bedrock`, not
`provider_reported.trace`. For Bedrock guardrails the assessment arrives only
with `trace: 'enabled'` in `guardrailConfig`; without it AWS sends no trace and
the field carries the rest of the metadata or nothing at all. A guardrail whose
PII action is `NONE` rewrites nothing, so the trace is the only in-process
evidence it ran. See
[providers.md](./providers.md#provider-reported-detail).

## A Bedrock Guardrail Seems Ignored and the Output Is Unchanged

Check what the guardrail is configured to *do* before suspecting the wiring. A
PII action of `NONE` detects and reports without rewriting, so unchanged output
is the expected result rather than a dropped config. A benign prompt can't
distinguish "attached and detecting" from "not attached" at all, because with
`trace: 'enabled'`, `provider_reported.bedrock.trace` is the only in-process
difference between the two.

To test the wiring rather than the policy, pass a deliberately invalid
`guardrailIdentifier`. AWS answers `The provided guardrail identifier is
invalid.` only if the config actually reached the Converse command, whereas a
silently dropped `provider_options.bedrock.guardrailConfig` produces a call that
*succeeds*. Success is the failure signal. The probe needs no guardrail to
exist, so it works before one is provisioned.

To test enforcement instead, trip the policy. On a call without a `schema`,
expect `finish_reason: 'content_filter'` and the guardrail's own block message as
the content. With a `schema` set the same block throws
`incomplete_generation_error` instead, carrying that message on `raw_text` and
the trace on `provider_reported`. See [providers.md](./providers.md#bedrock).

## A Bedrock Turn Fails with a 403 That Names `InvokeModelWithResponseStream`

Every turn streams, so the Bedrock peer calls ConverseStream, and AWS checks
the IAM action `bedrock:InvokeModelWithResponseStream` for that, not the
`bedrock:InvokeModel` that Converse takes. A least-privilege role that a
whole-body turn ran under answers every turn with a 403 `AccessDeniedException`
that says the caller isn't authorized to perform
`bedrock:InvokeModelWithResponseStream` on the model's resource. Add that
action to the role's policy for the same models, beside `bedrock:InvokeModel`.
A 403 is never retried, so the first turn fails at once. If the model works
until you hand it tools, check AWS's list of which models support tool use
while streaming. See [providers.md](./providers.md#bedrock).

## A Turn Cost Far More Than the One Before

In a cached tool loop, every turn after the first should read most of its
input back from the provider's cache. A turn whose cost jumps back up to the
full input price read nothing, and the trajectory says so with a
`cache_miss` event, whose `previous_cached_tokens` is the size of the prefix
that the turn expected to find. The usual reasons:

- **The cache expired.** A five-minute entry counts its lifetime from the
  start of the request that last read or wrote it, so a long generation
  shortens the time that the next request has to start in, and so does a slow
  tool or a person who takes a while to reply. `cache: '1h'` gives a slow
  loop an hour.
- **Something changed the top of the array.** The cache matches by prefix,
  so a system prompt that changed, a tool list that changed, or an earlier
  message that was rewritten sends everything after it at the full price.
  When `after_prepare_step` is `true`, look at your `prepare_step` first: a
  sliding window rewrites the prefix on every turn once it engages.
  `assert_prefix_stable` in `fascicle/testing` catches this in a test.
- **The prefix fell out of the window that the cache checks.** Anthropic checks at most 20
  positions back from the breakpoint. Only the Claude API promises to count a
  run of tool calls, or of tool results, as one position, so on Vertex AI or
  Bedrock a wide parallel turn can push the cached prefix out of reach.
- **A different upstream served the turn.** A cache lives with the upstream
  that wrote it, and a router such as OpenRouter can send each request of a
  loop somewhere else, so a turn that lands on a new upstream finds nothing
  to read. On OpenRouter, a top-level `session_id` under
  `provider_options.openrouter` (or `provider_options.anthropic` through its
  Messages endpoint) keeps a session's requests on one upstream, and
  `provider: { order: [name], allow_fallbacks: false }` pins one.

See [providers.md](./providers.md#prompt-caching).

## A Tool Loop Ends on `length` with No Tool Call

A tool loop stops at the first turn that makes no tool call, whatever that
turn's finish reason. So a turn that reaches `max_tokens` before it makes a
call ends the loop with `finish_reason: 'length'`, and the rest of the session
never runs. A thinking model does this when it reasons for longer than the
limit allows, and on Ollama it's likely, since Ollama counts the model's
thinking against `num_predict`, which is where `max_tokens` goes. A turn like
that usually comes back with no text at all. A model that's writing a long file
does it too, since the file's text is in the call's arguments, and a call that's
cut off there was never made.

Set `truncated_turn_policy: 'continue'` and the loop goes on past such a turn
instead. It sends back whatever text the turn showed, leaves out the reasoning
that was cut off, and adds a user message that says the turn was cut off and
asks for a shorter one. The turn counts toward `max_steps`, its `StepRecord`
says `truncated: true`, and the trajectory records a `turn_truncated` event,
so you can count how often it happens. A turn that's cut off on the last step
still ends the loop with `length`. See
[configuration.md](./configuration.md#local-runtime-tool-reliability).

## `web_fetch` Refused a URL

`web_fetch` throws when it won't fetch a URL. Under the default
`tool_error_policy` the message goes back to the model as the call's error and
the loop carries on, so you find the refusal in the trajectory, or in an answer
that says a page couldn't be read. The message names the option that decided
it:

```text
docs.example.com is not on allow_hosts (nodejs.org, developer.mozilla.org), so web_fetch won't fetch https://docs.example.com/guide
wiki.internal resolves to 10.0.0.12, a loopback, private, or link-local address, so web_fetch won't reach it; set allow_private to read a server on your own network
https://example.com/report.pdf is application/pdf, and web_fetch reads only text (HTML, plain text, markdown, JSON, or XML)
```

- **`is not on allow_hosts`.** The host isn't one that you named when you
  called `web_tools`. A name covers its subdomains, so add the host or a
  parent of it. A redirect goes through the same check, and a refused one
  opens its message with `redirect 1 (...) was refused:`.
- **`a loopback, private, or link-local address`.** The host resolved to an
  address on your own machine or network, which `web_fetch` refuses so that a
  page can't point the model at them. `localhost` lands here, and so does the
  metadata address `169.254.169.254`. For a docs server on your own network,
  set `allow_private: true` and pass an `allow_hosts` that names the server,
  because `allow_private` turns the check off for every host.
- **`reads only text`.** The response is a PDF, an image, or some other
  binary type, and no option changes that. Point the model at a text version
  of the page, or give it a tool of your own for that type.

A host list entry that's written as a URL or with a `*` fails sooner, when the
app calls `web_tools`, and the message names the host to write:

```text
web_tools needs each allow_hosts entry as a bare host name such as "example.com", and got "https://example.com"; write "example.com", which covers its subdomains too
```

See [web.md](./web.md#web_fetch).

## `web_search` Fails with a 403 or a 422

The two search adapters in `fascicle/web` each have a status that doesn't mean
what it looks like, and the message says what it does mean:

```text
SearXNG at http://localhost:8888 answered 403, most likely because json is not among its search.formats; add json under search.formats in settings.yml and restart the server
Brave search answered 422 (SUBSCRIPTION_TOKEN_INVALID: …); check the api_key passed to brave_search
```

A SearXNG server answers in HTML alone until `json` is listed under
`search.formats` in its `settings.yml`, and it answers a JSON request with 403
until then. Add `json` there and restart the server. Brave answers a key that
it doesn't know with 422, where you'd expect a 401, so check the key that you
passed, and that the variable it comes from reached the process. An empty key
fails sooner, when the app calls `brave_search`. Like a refused fetch, a
failed search goes back to the model as the call's error. See
[web.md](./web.md#web_search).

## A 400 That Names `cache_control`

An Anthropic tool loop caches by default on either transport, so its request
carries a top-level `cache_control`, and a few setups refuse that field with a
400 whose message names it:

- **The legacy Amazon Bedrock integration.** A gateway that routes the request
  to Bedrock's older integration of Claude (Opus 4.6 and earlier) rejects the
  top-level field outright.
- **Four explicit breakpoints.** Automatic caching takes one of the four
  breakpoint slots that a request has, so a request whose blocks you already
  marked four times through `provider_options.anthropic` has none left for it.
- **A one-hour entry after a five-minute one.** A block that you marked with
  `ttl: '1h'` can't come after one marked with the five-minute default.
- **A lifetime that disagrees.** When the last block that the request can cache
  carries an explicit `cache_control` of its own, its lifetime has to match the
  top-level one.

Set `cache: 'off'` on the call, or as the engine default, and the engine sends
no `cache_control` of its own. A raw top-level `cache_control` that you put
under `provider_options.anthropic` still goes out, because an explicit wire key
always wins over the setting, so drop that key too. See
[providers.md](./providers.md#prompt-caching).

The `bedrock` provider sends the field only when you ask, so there the 400 is a
`ValidationException` on a call that set `cache` (or inherited it from
`defaults.cache`) and went to a model that doesn't take the field. That's an
older Claude model, or any model that isn't Claude. Take `cache` off that call,
and keep it on the calls that go to a Claude model that supports automatic
caching. A `cache_control` that you put in
`provider_options.bedrock.additionalModelRequestFields` yourself (or under
`amazonBedrock`, if that's where you pass your options) goes out whatever the
setting says, so check for that key too. See the
[`bedrock`](./providers.md#bedrock) section.

## The Model Ignored an Instruction

Before you blame the model, read the request that it answered. An
instruction can fail to reach a turn in ways that the code doesn't make
obvious: a `prepare_step` window that dropped the message that held it, a
system prompt that came from the engine's `defaults` when you expected the
call's own, or a tool description that says something else. Turn on
`capture: 'turns'` for the call, run it again with a trajectory attached, and
read each turn's request:

```ts
await engine.generate({ prompt, tools, capture: 'turns', trajectory });
```

The first turn's `request_sent` carries the call's `settings`, its `tools`,
and every message that it sent, the system prompt included, and each later
turn carries the messages that it added. A turn marked `reshaped` sent a
whole array that didn't extend the turn before it, which is the sign that a
`prepare_step` changed what the model saw. `response_received.content` holds
what the model said back. If the instruction is in the request and the reply
still ignores it, the model is the problem, and a clearer instruction, a
schema, or a different model is the fix. See
[concepts.md](./concepts.md#what-gets-recorded) for the shapes.

To try a fix without running the whole loop again, rebuild the turn and
send it once more. `captured_turns(events)` folds the trajectory's deltas
back into each turn's full request, and `replay_turn` sends one of them as a
single turn that can't run a tool, with an `edit` that rewords the
instruction:

```ts
const turn = captured_turns(events).find((t) => t.step_index === 3);
if (turn !== undefined) {
  const reply = await replay_turn(engine, turn, {
    edit: (t) => ({ ...t, messages: [...t.messages.slice(0, -1), reworded] }),
  });
}
```

See [api-reference.md](./api-reference.md#rebuilding-and-replaying-a-captured-turn)
for what a replay sends.

## `schema_validation_error`

The model returned text that failed your `schema` after the repair passes
(`schema_repair_attempts`, default 1). The error carries `.schema_issues` (the
vendor-neutral issue list) and the raw text. Loosen the schema, raise the
repair budget, or pick a more capable model.

## `incomplete_generation_error`

A call with a `schema` finished for a reason other than `stop` (a content
filter fired, the token limit truncated the response, or the step cap ended the
loop), so no schema-valid value exists. No repair is attempted, because re-prompting a
model that was blocked or cut off doesn't produce the missing value.

Read `finish_reason` to tell the cases apart, `raw_text` for whatever text did
arrive (a half-written JSON object on `length`, a block message on
`content_filter`), and `provider_reported` for the provider's own account,
including a Bedrock guardrail trace. Raise `max_tokens` for `length`, raise
`max_steps` for `max_steps`, and treat `content_filter` as a policy outcome to
report rather than a failure to retry.

Without a `schema`, these finish reasons still return normally with the partial
text as `content`. The throw exists because the alternative is returning an
unvalidated string typed as your schema, which reads downstream as a valid
low-risk answer.

## `engine_disposed_error`

You called `generate` after `engine.dispose()`. `dispose()` is terminal and
idempotent; construct a fresh engine if you need to keep going. Subprocess
providers (`claude_cli`) abort in-flight children on dispose.

## My Run Threw `suspended_error`

A `suspend` gate fired during a plain `run(...)`, which has no way to represent
a pause and so signals it as a throw. Drive suspend-bearing flows with
`run.until_suspended` instead, where a pause resolves as
`{ kind: 'suspended', id, resume }`, and calling the returned `resume(data)`
closure re-runs the flow with the decision. Completion is
`{ kind: 'done', output }`; real errors still throw. See
[human-in-the-loop.md](./human-in-the-loop.md).

## My Resumed Gate Threw `gate_result_error`

A `gate` resumed and couldn't serve the result that it showed the approver. It
won't run its inner step again to make another one, because the approval
covers the result that the approver saw and nothing else. The error's `reason`
says which of three things went wrong:

- **`read_error`.** The store threw when the gate read the result back, and
  the store's error is the `cause`. The approval is still in the run's resume
  data, so resume the run again once the store reads. Under `durable`, the
  failure marks the run failed, and a `resume` with no new data drives it
  again.
- **`missing`.** The store answered, but the result isn't there any more,
  because the store was cleared, the gate's store changed, or the entry
  expired. Nothing can serve what the approver saw, so delete the run and
  start it again. A gate that's handed its approval through `resume_data`
  before it ever suspended lands here too, since it never stored anything for
  anyone to see.
- **`no_store`.** The gate has no store, so it had nowhere to keep the result.
  Give the gate a `store`, or give the run a `checkpoint_store`, or use a plain
  `suspend` when the step is cheap and deterministic enough to run again on
  every resume.

See [human-in-the-loop.md](./human-in-the-loop.md).

## My Run Threw `duplicate_suspend_id_error`

Resume data is keyed by suspend id, so one id takes one decision per run, and
this error says that your flow asks it for two. Its `reason` says how:

- **`declared_twice`.** The flow holds one id in two places, and the run
  refused it before any step ran. The message and `paths` name each place. A
  `gate` counts through the `suspend` inside it, one `suspend` value placed
  twice counts twice, and two arms of a `branch` count too, since a resume
  replays the branch's condition and could hand one arm's approval to the
  other. Give each `suspend` and `gate` an id of its own. A durable run that
  this failed has to be deleted with `runs.delete(run_id)` before you start it
  again on the fixed flow, because renaming an id changes the flow's
  fingerprint, and the old run would throw `flow_changed_error`.
- **`reached_twice`.** The run reached one `suspend` or `gate` again with
  another input, in a later round of a `loop`, for the next item of a `map`,
  or through a `ctx.call` that the flow's tree doesn't show. Its datum
  answered a question about the first input, so it can't answer this one. A
  `retry` that runs the step again on the same input still passes. An input
  counts as the same when it holds the same as it did the first time. So an
  object that was changed in place in between counts as another, and so does a
  new `File` or a new function, since neither shows what it holds. Make such a
  part once, before the `retry`, and each try reaches the gate with the same
  one. To decide once for all of them, approve a map's batch at a gate before
  the `map`, or a loop's result at a gate after the `loop`. A `map` with
  `settle: true` settles the second item as this error instead of failing the
  run.

## Durable Run Problems

These three come from `durable({ store })`. See [Durable Runs](./durable-runs.md) for the full guide.

### `flow_changed_error`

You resumed a run on a flow that does not have the shape the run started with. The message carries both fingerprints and the three ways out:

```text
durable run <run_id> started on a flow of another shape (<started_on>, now <continued_on>): finish it on the flow it started with, delete it, or drive it with on_flow_change: 'replay'
```

Someone changed the flow between the first `start` and a later `resume`. The run's saved steps no longer line up with the code. Finish the run on the old code, call `delete(run_id)` and start again, or pass `on_flow_change: 'replay'` to `durable` so it takes the new shape, records a `flow_changed` event, and drives on. Replay is safe only when you know the old and new flows agree about the steps that already ran.

### `run_not_found_error`

```text
no durable run <run_id>: start it before resuming it
```

You called `resume` with a `run_id` that the store has never seen, or one that `delete` removed. Call `start(run_id, flow, input)` first. A run id that differs by one character, or a store pointed at a different directory, bucket, or `prefix`, produces the same error.

### A Custom Store Fails Under `durable`

Since 0.19.0, `durable` needs a store whose scopes have `claim`, `release`, `get_versioned`, and `set_if`, because every write to a run's record is a compare-and-set. A store that only has `get`, `set`, and `delete` works with `checkpoint` and not with `durable`. TypeScript rejects it at `durable({ store })`, and in plain JavaScript the first `start` throws a `TypeError` that names the missing method. Add the methods, then prove the store keeps the contract with `checkpoint_store_conformance` from `fascicle/testing`. The table in [Checkpoint Store Capabilities](./api-reference.md#checkpoint-store-capabilities) lists what each method must do.

## A `sequence` Type Error Disappeared after a Refactor

Literal `sequence` tuples are joint-checked at compile time, so each child must
accept its predecessor's output, and a mismatch errors on the offending
element. Arrays built at runtime (a `.map(...)`, a spread, a variable of plain
array type) can't be joint-checked and degrade to unknown boundaries. So a
flow that stopped type-erroring after a refactor to a runtime-built array did
not become correct; it became unchecked. Annotate the outer `Step<In, Out>` to
restore the check at the flow's boundary.

## `TypeError: pipe is not variadic`

`pipe(inner, fn)` takes exactly one Step and one plain mapping function. Passing
a Step where `fn` belongs (for example, `pipe(a, b, c)`) throws this `TypeError`
at flow construction. To chain Steps, use `sequence([a, b, c])`. `sequence` likewise
rejects non-Step children at construction, so wrap plain functions with `step(fn)`.

## `TypeError: ... is not a valid identifier`

Every id in a flow has to be readable back as a property name, because ids are
keys: a `chain` binding merges its result into the growing record under its
name, and a name you cannot destructure is a name the record cannot offer. So
`step`, `chain.step`, `chain`'s input name, `define_agent`, `suspend`, and
`gate` all hold ids to the same rule, and all six throw at construction when it
is broken. A `suspend` or `gate` id is a key as well, since that's the name its
resume data arrives under, and its label goes in `name`.

```text
step id "fetch the manifest" is not a valid identifier: ids are read back as
property names, so use fetch_the_manifest and put the label in meta.name
```

Nothing rewrites the id for you. Normalizing would quietly map `my-id`, `my.id`,
and `my id` onto one key, so the failure names the spelling it would have picked
and leaves the choice with you.

The prose has its own home, and it is unconstrained:

```ts
step('fetch_manifest', fetch_it, { name: 'Fetch the package manifest' })

chain('email').input<string>()
  .step('user_id', ({ email }) => find_user(email), { name: 'Look up the user' })

define_agent({ md_path, schema, engine, id: 'change_triage', name: 'Change Triage' })
```

Display labels on composers (`sequence`, `loop`, `compose`, and the rest) were
never ids and stay free-form.

## Locating a Failure: Reading `.path`

Errors thrown from inside a run carry a `path` array that names the chain of
step ids that led to the failure, outermost first:

```ts
import { error_path } from 'fascicle';

try {
  await run(flow, input);
} catch (err) {
  console.error(error_path(err)); // e.g. ['chain_1', 'enrich']
  throw err;
}
```

`error_path` narrows any thrown value; the Fascicle error classes also
declare `path`, so after an `instanceof` check `err.path` typechecks with no
cast.

The last element is the failing leaf. Auto-derived ids (a `model_call` without
an explicit id gets one like `model_call_a1b2c3_2`) make a path hard to read
when a flow holds several model calls; set `id:` on each `model_call` /
`model_step` so the path names the role (`['review', 'critic']` instead of
`['review', 'model_call_a1b2c3_2']`).

## Still Stuck

Attach a `trajectory` logger and re-run. The event stream usually shows exactly
where a flow diverged. Then open a bug report with the trajectory excerpt and your
Node and Fascicle versions.
