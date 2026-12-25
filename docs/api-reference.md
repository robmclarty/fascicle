# API Reference

A one-page map of the public surface. It's a precursor to a generated
reference, so for full option shapes and behavior follow the links into
[configuration.md](./configuration.md), [providers.md](./providers.md),
[leaf-arm-spine.md](./leaf-arm-spine.md), and
[cookbook.md](./cookbook.md).

You import everything from the umbrella entry point and its subpaths:

```ts
import { /* composition + engine */ } from 'fascicle';
import { /* loggers + stores */ } from 'fascicle/adapters';
import { /* define_agent */ } from 'fascicle/agents';
import { /* MCP bridge */ } from 'fascicle/mcp';
import { /* ACP agent server */ } from 'fascicle/acp';
import { /* A2A agent server and a step that calls one */ } from 'fascicle/a2a';
import { /* stdio child contract */ } from 'fascicle/stdio';
import { /* OpenTelemetry bridge */ } from 'fascicle/otel';
import { /* stub, script, capture, and loop engines */ } from 'fascicle/testing';
import { /* useChat stream adapters */ } from 'fascicle/ui';
import { /* web_fetch and web_search tools */ } from 'fascicle/web';
import { /* trajectory viewer server */ } from 'fascicle/viewer';
```

Fascicle is ESM-only and needs Node >= 24. It has no default exports, and no
classes other than `Error` subclasses.

`fascicle` itself has no mandatory peers. Five subpaths need one to do their
work. `fascicle/mcp` needs `@modelcontextprotocol/sdk`, which it loads
dynamically and reports as `mcp_sdk_missing_error` when absent.
`fascicle/acp` needs `@agentclientprotocol/sdk`, at 1.8 or any 2.x, and the
`zod` that the SDK imports, which it loads the same way and reports as `acp_sdk_missing_error`.
`fascicle/a2a` needs `@a2a-js/sdk`, at 1.3 or later, loaded the same way and
reported as `a2a_sdk_missing_error`.
`fascicle/otel` needs `@opentelemetry/api`. `fascicle/ui` needs `ai`, which it
imports statically because it speaks the AI SDK's UI message-stream protocol,
so a missing `ai` fails at module resolution rather than with a Fascicle error.

## Running a Flow

| Export | Shape | Notes |
| --- | --- | --- |
| `run(flow, input, options?)` | `Promise<output>` | Execute a step. `options`: `{ trajectory?, checkpoint_store?, abort?, resume_data?, install_signal_handlers?, record_chunks? }`. `record_chunks: true` records each model call's chunks as `model_chunk` events on `trajectory`, as `run.stream` does, without the stream. |
| `run.stream(flow, input, options?)` | `{ events, result }` | Same graph as `run`; `events` is an async iterable of `TrajectoryEvent`, `result` resolves to the output. |
| `run.until_suspended(flow, input, options?)` | `Promise<RunOutcome<output>>` | Same graph as `run`, but a `suspend` gate resolves `{ kind: 'suspended', id, payload, deadline_ms?, resume }` instead of throwing; `payload` is the value that the gate surfaced, `deadline_ms` is there when the gate set one, and `resume(data)` re-runs with the decision and resolves to the next outcome. Completion is `{ kind: 'done', output }`; real errors still throw. |
| `durable({ store, lease_ms?, on_flow_change? })` | `DurableRuns` | Keeps runs in a store across processes, one event at a time: `start(run_id, flow, input)`, `resume(run_id, flow, { [gate]: data })`, `get(run_id)`, `delete(run_id)`. `start` and `resume` resolve `{ kind: 'done', output }`, `{ kind: 'suspended', id, payload, deadline_at? }`, or `{ kind: 'busy' }` when another invocation holds the run, and both are safe to repeat. Each takes `run`'s options but `checkpoint_store` and `resume_data`, so `record_chunks: true` lets a drive stream. See [Durable Runs](./durable-runs.md). |
| `describe(step, options?)` | `string` | Static text-tree description of a step tree. No execution, no model calls. `describe.json(step)` returns the structured `FlowNode` tree instead, and `describe.diagram(step, options?)` draws it as an annotated tree (see below). |
| `ctx.call(step, input)` | `Promise<output>` | On `RunContext`, inside any step body, runs another Step with spans, abort, and error paths intact. The direct-style counterpart to composing. |

```ts
import { run, sequence, step } from 'fascicle';

const flow = sequence([step('inc', (n: number) => n + 1), step('double', (n) => n * 2)]);
await run(flow, 1); // 4
```

`describe.diagram` draws the same tree that `describe.json` returns, one row
per node, with each node's description in a column beside it. It never prints
an id that a counter generated, so the same flow always renders to the same
bytes, and a test can hold a hand-kept copy of the diagram to the code.
`options.width` wraps the descriptions and `options.prefix` starts every line,
so `{ prefix: ' * ' }` gives you a block that's ready to paste into a doc
comment. A named composite (`adversarial`, `consensus`, `ensemble_step`,
`gate`, `improve`, or a `compose` that you give `parts`) draws as one row over
the steps that it was built from, each under its role, and
`{ internals: true }`, or `--internals` on the bin, draws the scopes and loops
inside it instead. `describe.json` keeps the whole tree either way.

<!-- snippet: check -->
```ts
import { describe, sequence, step } from 'fascicle';

const flow = sequence(
  [
    step('draft', (topic: string) => `notes on ${topic}`, { description: 'write a first pass' }),
    step('polish', (text: string) => text.trim(), { description: 'tidy the draft' }),
  ],
  { name: 'writer', description: 'draft, then polish' },
);

describe.diagram(flow);
// writer     sequence: draft, then polish
// ├─ draft   write a first pass
// └─ polish  tidy the draft
```

The `fascicle-diagram` bin that ships with the package prints the same diagram
from a terminal. Point it at a module whose `flow` export is the Step, or a
function that builds the Step with no arguments, and pass `--width` and
`--prefix` the way you'd pass the options, as in
`pnpm exec fascicle-diagram src/diagram.ts --prefix ' * '`. It loads a
TypeScript module through the project's own `tsx`, and `--export <name>` reads
another export instead. `--outline` prints the plain `describe(step)` outline
in place of the diagram, with each node's kind, id, and config, for when you
need to see what the diagram leaves out. It takes `--prefix`, and it refuses
`--width`, `--replays`, and `--internals` as usage errors, since only the
diagram reads them. The outline shows generated ids, which depend on what the
process built first, so hold a header to the diagram rather than to the
outline. The exit code is 0 when it prints, 1 when the module won't load or
holds no Step, and 2 for a usage error.

`describe.replays(step)` reads the same tree for a different question, which
is what a resumed run would pay for twice. A run that resumes at a `suspend`
replays the flow from its input, so a step marked `side_effect` (every
`model_call` is) that can run before the gate runs again, unless a `checkpoint`
that holds the step and not the gate stored its result. It returns one
`ReplayHint`, `{ id, label, gates }`, for each such step, where `gates` lists
the gates it can run before. An empty array means a resume bills for nothing
twice, and a test can hold the flow to it. Inside a
`sequence`, a `chain`, a `fallback`, or one round of a `loop`, the children run
in order, while `parallel` members and a step's arms can start in either
order, and the arms of a `branch` never run against each other. It sees only what `describe.json`
shows, so a model call that a step's body makes without declaring it as an
`arm` stays out of sight, and the `step_replayed` event is still the record of
what actually ran twice. Pass `replays: true` to `describe.diagram`, or
`--replays` to the bin, and each of those steps ends its row with a mark like
`(replays before approve)`.

## Composition Primitives

Every composer takes `Step<i, o>` values and returns a `Step<i, o>`, so anything
that fits a step fits any composition of steps you build. Each one also takes an
optional `name`, which labels its span and its `describe` line, and an optional
`description`, which `describe.json` carries as `meta.description` and
`describe.diagram` prints beside the node.

### Lift and Sequence

| Primitive | Shape |
| --- | --- |
| `step(id?, fn, options?)` | lift a plain function into `Step<i, o>`; `id` is identity and must be a valid identifier, `options.name` is the free-prose display label, `options.arm` declares the steps that the body runs through `ctx.call` (one or a list), which `describe` shows as children and the step never runs itself, and `options.side_effect` marks a step that isn't free to run twice, so a resumed run that runs it again before its gate records a `step_replayed` event (every `model_call` is marked) |
| `sequence([a, b, c])` | run in order, threading the value; literal tuples are joint-checked at compile time (each child must accept its predecessor's output) |
| `pipe(inner, fn)` | post-process an inner step's output |
| `compose(inner, { name, description?, parts? })` | label a composite so it shows up by intent in trajectories; the label is display only and the id is `compose_<n>`. `parts` names, by role, the steps inside `inner` that `describe.diagram` draws in place of the composite's internals, and a part that isn't inside `inner` throws |

A straight pipe belongs in `sequence`, and you reach for `chain` when a step
needs fan-in, phases, or named per-joint types.

### Control Flow

| Primitive | Shape |
| --- | --- |
| `branch({ when, then, otherwise })` | route on `when(input)`; the output is either arm's, so its type is the union of the two, and `branch<i, o>` holds both arms to `o` |
| `map({ items, do, concurrency?, settle? })` | run `do` per item of `items(input)`, optional in-flight cap; with `settle: true` every item runs and each slot is a `Settled` entry, `{ ok: true, value }` or `{ ok: false, error }` |
| `parallel({ a, b })` | run a named map of steps concurrently; the step's input is the intersection of the members' inputs |
| `loop({ init, body, guard?, finish, max_rounds })` | bounded iteration with carry-state and an optional convergence guard (a `Step` or a bare `(state) => boolean` predicate); returns `finish(state, { converged, rounds })` |
| `retry(step, { max_attempts, when?, project?, ... })` | re-run on failure with exponential backoff; `when(err, attempt)` picks the retryable errors, `project` maps `{ value, attempts, errors }` |
| `fallback(primary, backup, { when?, handoff?, project? })` | run a backup if the primary throws; `when(err)` picks the errors that reach the backup, `handoff(input, err)` maps the backup's input, and `project` maps `{ value, source, primary_error }` |
| `timeout(step, ms)` | cancel an inner step after N ms (throws `timeout_error`) |

### Multi-Model

| Primitive | Shape |
| --- | --- |
| `adversarial({ build, critique, accept, max_rounds, project? })` | build, critique, repeat until accept or `max_rounds` |
| `ensemble({ members, score, select?, project? })` | run named members, pick the highest-scoring result (or the lowest under `select: 'min'`). A NaN score never wins, and a field whose every score is NaN throws |
| `ensemble_step({ members, score, rank_by, select?, project? })` | pick-best where the scorer is itself a `Step`; returns the winner plus its structured score. A NaN rank never wins, and a field whose every rank is NaN throws |
| `tournament({ members, compare, project? })` | single-elimination bracket |
| `consensus({ members, agree, max_rounds, project? })` | run all members each round, accept when the `agree` predicate holds |

None of them adds a step kind of its own. Each builds a `compose` step that carries the composite's name as its display name, so its `kind` reads `compose`, and `STEP_KINDS` lists only the kinds that core constructs. Each of these returns a result envelope (`{ candidate, converged, rounds }`, `{ winner, scores }`, ...). The optional `project` maps that envelope into the step's output at the source (`project: (r) => r.candidate`), so downstream steps see the value instead of the wrapper; omitted, the envelope itself is the output. `ensemble_step` is the primary pick-best; plain `ensemble` and `tournament` are covered in [advanced-composition.md](./advanced-composition.md), as are `improve` / `learn` and the raw state trio.

### Self-Improvement

| Primitive | Shape |
| --- | --- |
| `improve({ seed, propose, score, budget, project? })` | bounded online propose → score → accept/reject loop with plateau detection; `project` maps the result envelope (for example, `(r) => r.best.content`) |
| `learn({ flow, source, analyzer })` | offline reflection over recorded trajectories; returns the analyzer's proposals |

### Benchmarking

| Export | Purpose |
| --- | --- |
| `bench(flow, cases, judges, options?)` | run a flow once per fixture case, score every output with every judge, return a `BenchReport` |
| `judge_equals()` | score 1/0 against `meta.expected`; abstains when no expected value is present |
| `judge_llm({ model, rubric, scale? })` | prompt a model with a rubric and parse the numeric score from the reply; abstains when the reply doesn't parse |
| `judge_with(fn)` | wrap your own scoring function; bare numbers normalize to `{ score }` |
| `normalize_score(raw)` | coerce a raw judge return into a `Score`, or `undefined` for an abstain |
| `read_baseline(path)` / `write_baseline(path, report)` / `regression_compare(current, baseline, options?)` | persist a report as plain JSON, load one back, and diff a fresh report against it; `ok: false` flags a regression |

You can walk the full loop in
[regression-testing-model-behavior.md](./regression-testing-model-behavior.md).

### State and Durability

| Primitive | Shape |
| --- | --- |
| `chain<i>(input_name?)` → `.input` / `.step` / `.stage` / `.output` | named steps over a typed record; state the input type via `chain<i>()` or `chain('name').input<i>()` (unannotated chains default to `never` and fail at `run`): `.step(name, arm, select, options?)` dispatches a composed arm on the selected slice and records it as the binding's child, `.step(name, fn, { arm?, name?, description? })` is the body form (`arm` records a describe-only child, or several), `.stage(name, project?)` concludes a phase (with `project`, narrows the record), `.output(fn)` projects the result into a `Step`. Every binding name is a record key, so it follows the same identifier rule as a step id; `options.name` carries the free-prose label |
| `scope` / `stash` / `use` | named state at the string-key level; the advanced tier under `chain` (see [advanced-composition.md](./advanced-composition.md)) |
| `checkpoint(inner, { key, on_write_error?, on_read_error? })` | memoize an inner step by key in a `CheckpointStore`. A failed write records `write_error` and returns the inner result, and `on_write_error: 'fail'` throws the store's error instead, which you want when a `suspend` shows the result to an approver. A failed read records `read_error` and runs `inner` as a miss, and `on_read_error: 'fail'` throws the store's error instead, which a checkpoint whose result a `suspend` shows wants as well |
| `suspend({ id, on, resume_schema, combine, deadline_ms? })` | pause for external input, then resume later with `resume_data` (throws `suspended_error` to signal the pause; `run.until_suspended` surfaces it as a typed outcome instead). `deadline_ms` says how long the gate waits, and it rides out on the outcome so whoever drives the run can schedule the timer. `id` must be an identifier, since resume data is keyed by it, and a label goes in `name`. An id is used once per flow and reached once per run, or again on the same input, as a `retry` does |
| `gate(inner, { id, store?, format?, name? })` | run `inner`, checkpoint its result at `gate:<id>`, then suspend with it as the payload; a resume serves the stored result or fails with `gate_result_error`, and never runs `inner` again, so a gate needs a store (its own or the run's `checkpoint_store`) to resume. A restart with the same store replays from the checkpoint instead of re-running `inner`. `id` must be an identifier, as a `suspend` id must |

## The Engine

```ts
import { create_engine } from 'fascicle';

const engine = create_engine(config); // EngineConfig -> Engine
```

`create_engine(config)` returns an `Engine`. Only `config.providers` is required;
`custom_providers`, `pricing`, `redact_capture`, `default_retry`,
`default_effort`, `default_max_steps`, and `defaults` are optional.
`redact_capture` scrubs or drops each payload that `capture` records before the
trajectory writes it. See
[configuration.md](./configuration.md#the-config-shape).

| Method | Purpose |
| --- | --- |
| `engine.generate(opts)` | one model call across any configured provider; returns `GenerateResult` |
| `engine.register_price(provider, model_id, pricing)` | add or override a pricing row |
| `engine.resolve_price(provider, model_id)` | look up the effective pricing row, if any |
| `engine.list_prices()` | the effective `PricingTable` |
| `engine.with_providers(providers, custom_providers?)` | derive a new engine with added/overridden providers; this engine is untouched, the derived one disposes independently |
| `engine.dispose()` | terminal and idempotent; aborts in-flight `claude_cli` subprocesses |

`openai_compatible(config)` makes a `ProviderFactory` for a server that speaks
OpenAI's Chat Completions, to register under `custom_providers` by a name of its
own. `config` takes `name`, and optionally `base_url`, `structured_output`, and
`tool_call_repair_attempts`. See
[providers.md](./providers.md#openai-compatible-servers-the-compat-recipe).

### `generate` Options (Highlights)

`model` and `provider` are the only routing inputs, where `model` is an opaque id sent
verbatim, `provider` names the transport. `provider` resolves per call, then from
`defaults.provider`, then to the sole configured provider; an engine with several
providers and no default throws `provider_required_error` when a call names none.
Full shape in [configuration.md](./configuration.md#generate-options).

| Field | Meaning |
| --- | --- |
| `model`, `provider` | which model / which transport |
| `prompt` | `string \| Message[]`; a user content part can be text or an image as bytes, bare base64, a data URL, or an `http(s)` URL (see [Sending an Image](./providers.md#sending-an-image)) |
| `system` | system prompt |
| `schema` | any Standard Schema (zod, ArkType, Valibot, ...); structured output with repair passes, plus constrained decoding on a native provider whose model, schema, and request support it (see [providers](./providers.md#capability-matrix)) |
| `tools` | agentic tool surface (`Tool[]`); `define_tool` types a tool's input, a tool may set `ends_turn: true` to end the loop on a successful call, and a tool that changes nothing may set `read_only: true` to keep its calls out of `max_tool_calls_per_step` |
| `effort` | unset keeps the provider's default, `'none'` asks for thinking off, and `'low' \| 'medium' \| 'high' \| 'xhigh' \| 'max'` select a level, translated per provider |
| `abort`, `trajectory`, `on_chunk` | cancellation, observation, streaming |
| `retry` | per-call `RetryPolicy` |

### Typed Tools with `define_tool`

```ts
import { define_tool } from 'fascicle';
import { z } from 'zod';

const get_weather = define_tool({
  name: 'get_weather',
  description: 'Look up the current temperature in Celsius for a city.',
  input_schema: z.object({ city: z.string() }),
  execute: async ({ city }) => lookup_temperature(city), // city: string
});
```

`define_tool(spec)` takes the same fields as a `Tool` and reads the input's
type from `input_schema`, so `execute` and `needs_approval` get the validated
input under that type. It returns the spec as a plain `Tool`, which `tools`
takes with no cast. A `Tool` written by hand types its input as `unknown`,
since a `Tool` whose `execute` wants `{ city: string }` can't go into a list
whose tools take any input. The widening is safe because the engine validates
every call against `input_schema` first and hands `execute` the value that
passed, and a call that fails goes back to the model as a tool error.

A tool error is a `role: 'tool'` message whose `content` is `{"error": "…"}`
and whose `is_error` is `true`. It marks the four ways a call can fail under
`tool_error_policy: 'feed_back'`: the model named a tool that isn't in `tools`,
its input failed `input_schema`, its approval was denied, or `execute` threw.
A success carries no `is_error`. Only the two Anthropic wires carry the flag.
The native Anthropic transport sends it as the `tool_result`'s `is_error`, and
the `ai_sdk` transport sends an `error-text` output, which `@ai-sdk/anthropic`
turns into the same field. The OpenAI-compatible and Ollama formats have no
such field, and the Bedrock peer sends the text alone, even for Claude, so a
model on any of those reads the error from `content`.

An assistant message's parts (`AssistantContentPart`) are `text`, `tool_call`,
`reasoning`, and `opaque`. An `opaque` part is a block that only its provider
reads, such as an Anthropic server tool's call or result. It holds the block
under that provider's key in `provider_options` (`{ anthropic: { block } }`)
and goes back to the provider unchanged, while every other transport skips it.
A `switch` over the parts that's meant to be exhaustive needs an `opaque` case.

### Timing and Tokens per Second

Every step that the engine loop produces carries a `timing` block
(`StepTiming`). `started_at` and `duration_ms` bracket the successful
provider attempt alone, so failed attempts, retry backoff, and tool
execution never inflate the number, and a streamed turn adds
`first_chunk_ms` (time to first token). Every `ai_sdk` and native turn
streams, whether or not you pass `on_chunk` (a native one when its adapter
supports streaming), so those steps always have one. When someone asks you how many
tokens per second your agent does, `throughput()` is the answer. Hand it
a `GenerateResult`, a step array, or a single step:

```ts
import { throughput } from 'fascicle';

const rate = throughput(result);
// { tokens_per_second: 42.7, basis: 'decode', output_tokens: 512, measured_ms: 11987 }
```

`basis` names what the number means. A streamed turn measures `'decode'`
(output tokens over the window that excludes time to first chunk, the
benchmark-style rate), while a whole-body turn can only measure
`'blended'` (the whole round trip, network and prefill included), which
understates the model on a long prompt with a short answer. `ai_sdk` and
native turns stream, so they measure `'decode'`, while `claude_cli` stays
`'blended'`.

Ollama is the exception, because the daemon times its own decode. It
reports the nanoseconds it spent generating each step's output as
`eval_duration`, on either transport, and `throughput()` takes that as an
Ollama step's window, so the step measures `'decode'` whether it streamed
or not. That matters most for a turn that's only a tool call. Ollama sends
the call whole once it has generated it, so the first chunk arrives as the
turn ends, and a window that started there would cover only its last few
milliseconds.

A provider that sends a call whole without timing its own decode gets the
same care another way. When a step's first chunk belongs to a tool call
whose input came in one piece or none, the engine sets `whole_tool_call:
true` on its timing, and `throughput()` counts that step's whole round trip
as `'blended'`. That's the `openai` provider pointed at Ollama's `/v1`, or
any OpenAI-compatible server that sends a call's arguments in one piece.

You get `undefined` back when no step carries timing, which is the case
for test doubles and for external adapters other than `claude_cli`, or
when the measured window is zero.

`claude_cli` runs its own tool loop on the far side of a subprocess, so
the engine never sees its turns start and stop. What the CLI does report
is `duration_api_ms`, the time that the whole run spent in API requests.
The adapter splits that figure across the run's steps by output tokens
(the same split that it uses for cost), so `throughput()` gives a
`'blended'` rate for a `claude_cli` call too, and a local model and
Claude can be compared on the same terms.

Step timing leaves out tool execution on purpose, which also makes it
the wrong number for "how long did this call take?" The engine answers
that one separately. Every `GenerateResult` it returns carries a
call-level `timing` (`GenerateTiming`, holding `started_at` and
`duration_ms`) that brackets the whole `generate` call: every turn, the
tools that ran between them, and any retries that the engine absorbed.
The engine stamps it for every adapter, external ones included, so it's
the figure to archive as a phase's duration.

The same numbers reach observability consumers without touching the
result envelope: every turn's `response_received` trajectory event
carries flat numeric fields (`input_tokens`, `output_tokens`, the cache
and reasoning splits when reported, `started_at`, `duration_ms`, and
`first_chunk_ms` on every turn that streamed), so your own `TrajectoryLogger` or
the `fascicle/otel` bridge can aggregate latency and token throughput
directly, with no nested objects to parse. Absorbed retries surface the
same way: each failed-then-retried attempt records a `turn_retry` event
with the classified failure kind, HTTP status, and honored backoff
delay, and the closing `engine.generate` span carries `step_count` and
`tool_call_count` totals for the call. You can also have the bridge
record OTel metric instruments from the same stream; see
[configuration.md](./configuration.md#layer-1-the-fascicleotel-trajectory-bridge-transport-neutral).

### Rebuilding and Replaying a Captured Turn

```ts
import { captured_turns, replay_turn } from 'fascicle';

const turn = captured_turns(events).at(-1);      // the last turn a captured run sent
if (turn !== undefined) {
  const reply = await replay_turn(engine, turn, {
    edit: (t) => ({ ...t, messages: [...t.messages, nudge] }),
  });
}
```

A call that captured its turns (`capture: 'turns'` or `'wire'`) wrote each
turn's request as a delta, so `captured_turns(events)` folds them back into
the request that each turn sent. It returns a `CapturedTurn` for each one,
holding the `call_span_id`, the `step_index`, the call's `settings` (a
`CapturedSettings`) and `tools` (each a `CapturedTool`, `{ name,
description, input_schema }`), the whole `messages` array with its system
prompts, and the `response` that the provider returned when the trajectory
holds it. The events can come in any order. A turn whose request was
dropped, or that a redactor turned into something that isn't a request, is
left out until the call's next whole array, and a call whose first turn is
missing, as in a truncated log, is left out whole.

`replay_turn(engine, turn, options?)` sends one turn again through
`engine.generate`, as one turn that can't act: `max_steps: 1`, `cache:
'off'`, `capture: 'off'`, and `system: ''`, so the engine's own default
system prompt doesn't add a second one. Each tool is rebuilt with an
`execute` that throws, so a model that calls one comes back with the call
listed and unexecuted, under `finish_reason: 'max_steps'`. `edit` changes
the turn before it goes, and `provider` and `model` send it somewhere
else. A few things to know before you trust a replay:

- **Captured provider options go as they were.** A raw `cache_control`
  that the call set under `provider_options` still goes out, so use `edit`
  to drop it when the replay shouldn't cache.
- **Your engine's defaults fill what the turn left unset.** A captured turn
  carries only the settings that its call had, so a replaying engine with a
  default `temperature` sends it.
- **The schema stays behind.** The captured `settings.schema` isn't sent,
  so you get the raw reply, and a provider that constrains decoding to a
  schema doesn't get its response format back.
- **Tool schemas are JSON Schema draft 2020-12.** They're captured with
  `to_json_schema`'s defaults, where the AI SDK sends draft-07, so a replay
  on the `ai_sdk` transport can describe a tool a little differently.
- **A replay is inert only on the `ai_sdk` and native transports.** An
  external provider such as `claude_cli` runs its own loop and its own
  tools, so never replay a turn to one.

### `model_call`: The Bridge into a Flow

```ts
import { model_call } from 'fascicle';

const ask = model_call({ engine, model: 'claude-sonnet-5-5', system: 'Be terse.' });
```

`model_call(config)` returns a `Step`, the only sanctioned bridge between the
composition and engine layers. It threads `ctx.abort`, `ctx.trajectory`, and
streaming chunks. Like the envelope composites, the config takes an optional
`project` mapping the `GenerateResult` into the step's output at the source
(`project: (r) => ({ text: r.content, cost: r.cost })`); the projection runs
inside the step, so `describe` and the trajectory gain no wrapper node.
Omitted, the envelope is the output. The config also carries the caller-shaped
generation knobs (`temperature`, `max_tokens`, `top_p`, `turn_timeout_ms`,
`prepare_step`, `cache`, `capture`) alongside `model` / `provider` / `system` / `schema` /
`tools` / `effort` / `retry_policy` (which `generate` takes as `retry`); `abort`
and `trajectory` stay runner-owned and are
threaded automatically. An `on_chunk` in the config is an observer: it sees
every chunk of the call as it streams, which suits a live terminal renderer,
and it runs beside the `model_chunk` forwarding that `run.stream` sets up
rather than replacing it. Setting it makes the call stream even under a plain
`run`, without teeing every token into the trajectory. A config without an `id`
gets a generated one and makes an anonymous step, the way `step(fn)` does, so
`describe.diagram` labels it by its kind and `checkpoint` and `gate` refuse it.
Give the call an `id`, and a `description` if you want one in the diagram,
when it's a model boundary worth naming. Types: `ModelCallConfig`,
`ModelCallInput`.

### `model_step`: The Answer, Not the Envelope

```ts
import { model_step } from 'fascicle';

const ask = model_step({ engine, model: 'claude-sonnet-5-5', system: 'Be terse.' });
```

`model_step(config)` takes the same config as `model_call` (minus `project`)
and returns a `Step` whose output is the content alone, so a `string`, or the
schema-validated value when `config.schema` is set. Use it when the flow only
wants the answer, and use `model_call` when you need the `GenerateResult`
envelope (usage, cost, tool calls, finish reason), or its `project` option
for a slice of it. Implemented as `model_call` with `project` preset to
`(r) => r.content`, so the leaf is a single node in `describe` and the
trajectory. The config's `cache` (a `CacheSetting`, `'off' | '5m' | '1h'`)
passes through to the engine like every other knob, so a flow can set prompt
caching step by step, as in `model_step({ engine, tools, cache: '5m' })` for a
long tool loop on a provider where caching is opt-in. See
[providers.md](./providers.md#prompt-caching). Its `capture` (a `CaptureLevel`,
`'off' | 'turns' | 'wire'`) passes through the same way, so one step can record
what its turns sent and got back while the rest of the flow records nothing. See
[concepts.md](./concepts.md#what-gets-recorded).

### `define_agent`: Markdown-Driven Agents

```ts
import { define_agent } from 'fascicle/agents';

const reviewer = define_agent({ md_path, schema, engine, build_prompt });
```

`define_agent(config)` folds a markdown file (frontmatter `name` / `description`
/ `model` / `provider` / `effort` / `temperature` / `max_tokens` / `top_p`,
body as the prompt) and an output schema into a `Step<i, o>`. Every frontmatter
knob is also accepted on the config; code wins over frontmatter, frontmatter over
engine defaults. `provider_options` is a config-only option that goes to
`engine.generate` as the per-call layer, merged over `defaults.provider_options`;
a frontmatter line by that name is still ignored. `name` is the display label
and defaults to the frontmatter name; `config.id` is the step id, defaults to
that same label, and has to be a valid identifier, so an agent labelled in prose
needs one set explicitly. Types: `DefineAgentConfig`, `AgentBuiltPrompt`. See
[blueprint.md](./blueprint.md#prompts-markdown-not-string-literals).

## Providers

Eight transports behind one `generate`. Provider SDKs are optional peers, loaded
lazily on first use. Five providers need none on their native transport, and
four of them run on it by default. Full notes in [providers.md](./providers.md).

| Provider | Default transport |
| --- | --- |
| `anthropic`, `openrouter`, `ollama`, `lmstudio` | `native` |
| `openai` | `ai_sdk` |
| `google`, `bedrock` | `ai_sdk`, the only one |
| `claude_cli` | its own subprocess |

| Provider | Peer dep | Auth |
| --- | --- | --- |
| `anthropic` | none, or `ai` + `@ai-sdk/anthropic` with `transport: 'ai_sdk'` | API key |
| `openai` | `ai` + `@ai-sdk/openai`, or none with `transport: 'native'` | API key |
| `google` | `ai` + `@ai-sdk/google` | API key |
| `openrouter` | none, or `ai` + `@openrouter/ai-sdk-provider` with `transport: 'ai_sdk'` | API key |
| `bedrock` | `ai` + `@ai-sdk/amazon-bedrock` | `region` + AWS credentials |
| `ollama` | none, or `ai` + `ai-sdk-ollama` with `transport: 'ai_sdk'` | local `base_url` |
| `lmstudio` | none, or `ai` + `@ai-sdk/openai-compatible` with `transport: 'ai_sdk'` | local `base_url` |
| `claude_cli` | none (spawns `claude`) | OAuth session or API key |

As a helper, `forward_standard_env()` returns a minimal env (`PATH`, `HOME`, `SHELL`,
`USER`, `LOGNAME`, `LANG`, `TMPDIR`) for sandboxed `claude_cli` runs. See
[cli.md](./cli.md). `claude_cli_reported(result)` reads back what a
`claude_cli` call reported, its `session_id` and its durations, as a typed
`ClaudeCliProviderReported`, or `undefined` when the result came from another
provider (see [cli.md](./cli.md#multi-turn-is-via-session_id)).

## Adapters (`fascicle/adapters`)

Trajectory loggers and checkpoint stores, passed in per run. The
`TrajectoryLogger` and `CheckpointStore` contracts are exported from `fascicle`, so
roll your own to target any sink.

| Export | Kind | Notes |
| --- | --- | --- |
| `filesystem_logger(config)` | logger | synchronous JSONL; dev tools and short runs |
| `http_logger(config)` | logger | POST events to an endpoint (pairs with the viewer) |
| `noop_logger()` | logger | discard all events |
| `stderr_logger(options?)` | logger | JSONL to stderr; keeps stdout clean when your process is somebody's child |
| `tee_logger(...loggers)` | logger | fan one event stream out to several loggers |
| `filesystem_store(config)` | store | filesystem-backed `CheckpointStore` with every capability below, so it also backs `durable`, between the processes of one machine |
| `sqlite_store({ path, timeout_ms? })` | store | a `CheckpointStore` with every capability below in one SQLite file, on Node's built-in `node:sqlite`, so it backs `durable` between the processes of one machine with no dependency. `path` is the file, or `':memory:'`. The file opens in WAL mode, a write waits `timeout_ms` (5,000 by default) on another connection's lock, and `close()` closes it. `node:sqlite` loads when the store is built, not when the subpath is imported |
| `memory_store(options?)` | store | a `CheckpointStore` with every capability below, in memory, for a test or for runs that may end with the process. Values are cloned in and out, the way a store that serializes hands back a copy. `dump()` returns every value by scope path and key, `options.now` replaces the clock that claims expire against, and `options.content_versions` derives each version from the value's JSON |
| `object_store({ client, prefix? })` | store | a `CheckpointStore` with every capability below, kept as objects in a bucket behind an `ObjectClient` you write, so it backs `durable` across hosts; see [durable-runs.md](./durable-runs.md#the-store-a-run-lives-in) for a client over `@aws-sdk/client-s3` |
| `ObjectClient` | type | the four calls `object_store` needs of an S3-style service: `get(key)` resolving `{ body, etag }` or `undefined`, `put(key, body, condition?)` resolving false when its `{ if_none_match: '*' }` or `{ if_match }` condition failed, `delete(key)`, and `list(prefix, start_after?)` resolving a page of `keys` with a `next` while more follow |

No adapter logger throws into a flow. A logger that can't write an event
drops it and keeps going. `filesystem_logger` hands the error to its
`on_error` callback, or writes one line to stderr when it has none, and
`http_logger` hands a failed post to its own `on_error`, while
`stderr_logger` and `tee_logger` drop the failure without a word.
`http_logger` is best effort in one more way, since it posts in the
background, so a process that exits as soon as its run settles may drop
its last few events.

Types: `FilesystemLoggerConfig`, `HttpLoggerConfig`, `HttpLoggerFetch`,
`StderrLoggerOptions`, `FilesystemStoreConfig`, `FilesystemStore`,
`FilesystemScopedStore`, `SqliteStoreConfig`, `SqliteStore`,
`SqliteScopedStore`, `MemoryStoreOptions`, `MemoryStore`, `MemoryScopedStore`,
`ObjectStoreConfig`, `ObjectStore`, `ObjectScopedStore`, `ObjectPutCondition`.

### Which Store?

All four stores have every capability in the next table, so each one backs `checkpoint` and `durable`. What differs is how far the data reaches and what you install.

| Store | Survives the process | Reaches | Dependencies | Compare-and-set |
| --- | --- | --- | --- | --- |
| `memory_store` | no | the one process | none | yes, in memory |
| `filesystem_store` | yes | processes on one machine | none | yes |
| `sqlite_store` | yes | processes on one machine, through one file | none (Node's built-in `node:sqlite`) | yes, atomic in the database |
| `object_store` | yes | many machines, through one bucket | an `ObjectClient` that you write, such as one over `@aws-sdk/client-s3` | yes, through the bucket's conditional writes |

Pick `memory_store` for tests and for runs that may end with the process. Pick `sqlite_store` when one machine is enough and you want the simplest durable store. Pick `object_store` when a run must continue on a different host than the one that started it.

### Checkpoint Store Capabilities

`checkpoint` only needs `get`, `set`, and `delete`. The other five are optional,
and `durable` needs all of them. `checkpoint_store_conformance` from
`fascicle/testing` checks a store you wrote against every row here.

| Member | Contract |
| --- | --- |
| `get(key)` / `set(key, value)` / `delete(key)` | required; a stored `null` or `undefined`, or a value the store can't read back whole, reads as a miss |
| `scope(prefix)` | a store whose keys, claims, and nested scopes are apart from this one's; the same prefix always reaches the same data, and the scoped store adds `clear()` |
| `claim(key, owner, ttl_ms)` | resolves true when `owner` holds `key` afterwards (it was free, its claim expired or was released, or `owner` renewed it) and false while another owner holds it; claims never touch values |
| `release(key, owner)` | frees a claim that `owner` holds, and does nothing otherwise |
| `get_versioned(key)` | resolves `{ value, version }`, or `undefined` when nothing is stored at `key`; a stored `null`, or a value the store can't read back whole, reads as `{ value: undefined, version }`, so a writer can still replace it. The version is an opaque string that changes whenever the stored value does, and a store may derive it from the content |
| `set_if(key, value, expected)` | writes only while `key` is still at the version `expected`, or only while nothing is stored there when `expected` is `null`, and resolves whether it wrote. A conflict never throws. It's atomic against every write to the key, `set` and `delete` included, so exactly one of several racing writers wins; a `delete` or a `clear` makes the key absent again, and a version from one scope satisfies nothing in another |

### Reading a Trajectory Back

Exported from `fascicle` for anything consuming a recorded JSONL stream (the
viewer, `learn`, your own studio). The gate is permissive on purpose. Any
non-array object with a string `kind` is an event, so you don't drop a line a
newer producer emits. The guards are how you narrow one.

| Export | Kind | Notes |
| --- | --- | --- |
| `parse_trajectory_event(value)` | fn | `{ success: true, data }` or `{ success: false, error }`; `data` is the value itself, uncopied |
| `is_span_start_event(value)` | guard | `span_start` with a string `span_id` and `name` |
| `is_span_end_event(value)` | guard | `span_end` with a string `span_id`; a span that failed carries `error`, and a provider failure adds `error_status` / `error_attempts` / `error_cause_kind` / `error_retry_after_ms` when known |
| `is_emit_event(value)` | guard | a `ctx.emit` event; the payload is the caller's |
| `is_run_end_event(value)` | guard | the terminal `run_end` event, emitted once per run, where `status` is `'done' \| 'failed' \| 'aborted' \| 'suspended'`; failures carry `error` plus `error_name` / `error_kind` / `error_path` when known, and a provider failure adds `error_status` / `error_attempts` / `error_cause_kind` / `error_retry_after_ms` |
| `is_checkpoint_event(value)` | guard | a `checkpoint` store event, where `status` is `'hit' \| 'miss' \| 'read_error' \| 'write_error'`, with the step `id` and store `key`. A write that fails after a miss records `write_error`, and the step returns the inner result anyway |
| `is_step_replayed_event(value)` | guard | a step marked `side_effect` that ran again before its resumed run reached its gates, with the `step_id` and the `suspend_ids` still ahead |
| `is_map_item_failed_event(value)` | guard | an item of a `map` that settles threw, with the map's `step_id`, the item's `index`, the `error` message, and `error_kind` when the error had one |
| `is_custom_trajectory_event(value)` | guard | the fallback shape, meaning any string `kind`, well-known ones included |

## Testing Doubles (`fascicle/testing`)

The engine doubles that an app's tests need, so the real flow runs through the
real `run()` with zero network. The full guide is [testing.md](./testing.md);
the pattern is worked through in
[blueprint.md](./blueprint.md#testing-stub-the-engine-not-the-flow).

| Export | Kind | Notes |
| --- | --- | --- |
| `make_stub_engine(canned, options?)` | fn | routes canned responses by system-prompt prefix, validates canned content through the call's schema, and throws on an unmatched system; `content` may be a function `(opts, call_index) => value` |
| `make_script_engine(responses, options?)` | fn | a strict call-order queue whose entries are plain content values or `{ content?, tool_calls?, finish_reason?, usage?, throw? }`; exhaustion throws with the scripted vs received counts |
| `make_capture_engine(options?)` | fn | records every call's `GenerateOptions` into a live `calls` array, answers with a canned result |
| `make_loop_engine(turns, options?)` | fn | a real engine whose one provider, `'loop'`, plays `turns` under the engine's own tool loop, so tools run and approvals are asked for, and returns `{ engine, requests }`, where `requests` keeps every `TurnRequest` the model was sent. A turn is a final-answer string, an array of `LoopCall`s, or `{ text?, tool_calls?, content?, finish_reason?, usage?, throw? }`, and a call without an `id` gets `call_<turn>_<n>`. Exhaustion throws with the scripted turn count, and since it registers no pricing, a traced call records `pricing_missing`. See [testing.md](./testing.md#make_loop_engine) |
| `assert_prefix_stable(requests)` | fn | check that each turn of each call in `requests` (what `make_loop_engine` recorded) sends the turn before it again unchanged, the same system prompt, tools, and messages as JSON text, before anything new. Throws a plain `Error` that names the call, the step, and the first difference. A call starts wherever `step_index` doesn't increase, so a retried turn starts a new one, and a `parallel` flow takes one double per branch. See [testing.md](./testing.md#assert_prefix_stable) |
| `text_of(opts)` | fn | the user-visible prompt text of a captured `GenerateOptions`, whatever the prompt shape |
| `engine_from_generate(generate)` | fn | wrap a bare `generate` into a full `Engine`; the shell the three canned factories build on, for rolling your own double |
| `checkpoint_store_conformance(make_store, options?)` | fn | check a `CheckpointStore` you wrote against the contract, one fresh store per check, and resolve `{ passed, failed, skipped }`; see [testing.md](./testing.md#checkpoint_store_conformance) |

Types: `StubEngineOptions`, `StubResponse`, `StubContent`, `StubContentFn`,
`ScriptResponse`, `ScriptEngineOptions`, `CaptureEngine`,
`CaptureEngineOptions`, `LoopCall`, `LoopTurn`, `LoopEngineOptions`,
`LoopEngine`, `StoreConformanceOptions`, `StoreConformanceReport`,
`StoreConformanceFailure`.

## MCP Bridge (`fascicle/mcp`)

Connects flows to the Model Context Protocol both ways. Pure adapter glue over
the existing `Tool` and `run` contracts; `@modelcontextprotocol/sdk` is an
optional peer dependency, installed only when this subpath is used. See
[mcp.md](./mcp.md).

| Export | Kind | Notes |
| --- | --- | --- |
| `mcp_client(config, options?)` | fn | connect to an MCP server (stdio / HTTP / existing client) and resolve `{ tools, close, resources }`. The options gate tools behind approval (`needs_approval`), answer the server's sampling requests from an engine (`sampling`), put a prefix on each tool's name (`name_prefix`), and set how long a silent call may last (`silence_limit_ms`). See [Options](./mcp.md#options) |
| `serve_flow(config)` | fn | register a composed flow as an MCP tool on a caller-provided `McpServer`. See [Serving a Flow](./mcp.md#serving-a-flow) |
| `json_schema_to_standard(schema)` | fn | wraps a server's JSON Schema as the `ToolSchema` inbound tools carry; emits it back verbatim, save for the `additionalProperties: false` every tool schema is closed with |
| `mcp_error`, `mcp_auth_required_error`, `mcp_sdk_missing_error` | error | tool-level or capability failure / an HTTP server that answered 401 / missing optional peer. See [Errors](./mcp.md#errors) |

Types: `McpClientConfig`, which is one of `McpStdioConfig`,
`McpStreamableHttpConfig` (with `McpFetch` and `McpReconnectionOptions`), and
`McpExistingClientConfig`, plus `McpClientOptions`, `McpApprovalPolicy`,
`McpAdvertisedTool`, `McpSamplingConfig`, `McpSamplingRequest`,
`McpClientHandle`, `McpResources`, `McpResource`, `McpResourceTemplate`,
`McpResourceContent`, and `ServeFlowConfig`.

`serve_flow` over a stdio transport is a stateful session for MCP hosts. For a
single-shot child under a plain JSON-over-stdio parent, use `run_stdio` below.

A page that needs a browser (JavaScript, a login, a click) is a job for
Playwright's MCP server, which `mcp_client` attaches as tools. A page that
doesn't is one that `web_fetch` from [`fascicle/web`](#web-tools-fascicleweb)
reads without it.

## Stdio Agent Contract (`fascicle/stdio`)

Run a flow as a single-shot child process, with JSON on stdin, one JSON result on
stdout, trajectory on stderr, exit code as the verdict (0 = result on stdout is
authoritative, 1 = flow failure, 2 = contract violation). See
[embedding-under-a-harness.md](./embedding-under-a-harness.md).

| Export | Kind | Notes |
| --- | --- | --- |
| `run_stdio(flow, options?)` | fn | the whole child contract in one call, from your own entry point |
| `execute_stdio(flow, options, io)` | fn | the same contract over injected io; returns a `StdioOutcome` instead of exiting |
| `RunStdioOptions`, `StdioFailure`, `StdioOutcome`, `StdioIo` | type | options and the machine-readable failure envelope |

## Agent Client Protocol (`fascicle/acp`)

Serves a flow as an [ACP](https://agentclientprotocol.com) agent, the kind
that Zed and other editors run in their agent panel. Each prompt turn runs the
flow through `run.stream`, and its events stream back to the editor as session
updates. `@agentclientprotocol/sdk` is an optional peer that's loaded only when
an agent starts. See [acp.md](./acp.md).

| Export | Kind | Notes |
| --- | --- | --- |
| `serve_acp(config)` | fn | serve the flow over stdin and stdout until the client disconnects, then dispose the engine; sends `console.log` and its siblings to stderr, and SIGTERM or SIGINT aborts every run and exits |
| `acp_agent(config)` | fn | the same agent as the SDK's `AgentApp`, its handlers registered but not connected, for another transport or an in-process client. It serves one connection, so build one for each connection that you accept |
| `workspace_tools(session, options?)` | fn | the six tools of a coding session (`read_file`, `list_files`, `search`, `write_file`, `edit_file`, `run_command`) as plain `Tool` values; the file tools reach only paths whose real path lands under the session's roots, and the writes and `run_command` ask before they run as the session's mode says. `list_files` returns at most 1,000 paths a call. See [Coding Sessions](./acp-coding.md) |
| `filesystem_session_store(config)` | fn | an `AcpSessionStore` that keeps each session as one JSON file under `root_dir`, and each of its turns in a file beside it, readable by its owner alone, so a thread survives a restart of the agent. See [Keeping Sessions](./acp-sessions.md#keeping-sessions) |
| `checkpoint_session_store(store)` | fn | an `AcpSessionStore` over any `CheckpointStore`: a session under `acp/session/<id>`, each turn under `acp/session/<id>/turn/<n>`, and the index that `session/list` reads under `acp/sessions`, updated through `set_if` where the store has it, so two agent processes can share one store |
| `api_key_login(config)` | fn | a login that keeps one API key: `key()` reads `variable` from `env` and then `file`, `auth` is the `AcpAuth` for `serve_acp`, and `run(terminal)` reads a key without echoing it, writes `file` with mode 0600 in a 0700 directory, and resolves with an exit code. See [Logging In](./acp-sessions.md#logging-in) |
| `acp_send(ctx, update)` | fn | send one `SessionUpdate` from inside a step as it is, under the session's own id, through the turn's ordinary sending, so it stops on a cancel and a message chunk counts toward the reply. See [Relaying a Child Agent](./acp-relay.md) |
| `acp_stop(ctx, reason)` | fn | name the turn's stop reason from inside a step (`end_turn`, `max_tokens`, `max_turn_requests`, or `refusal`). Whichever the run recorded last, a named reason or a model call's finish, decides it, and a cancelled turn still answers `cancelled`. See [Naming the Stop Reason](./acp-relay.md#naming-the-stop-reason) |
| `to_session_updates(event, state)` | fn | map one run event to zero or more ACP `SessionUpdate`s, with no I/O; the default `to_updates`, which a custom one can wrap as long as it passes every event through, since each `span_start` advances the state's run count |
| `create_acp_mapper_state(options?)` | fn | fresh per-turn mapper state for the low-level API: `turn_id`, `stream`, `runs` (the count that keeps a model call's cards apart when it runs again), `tools` (each card's tool), and `session`, which gives the workspace tools' cards their titles, diffs, and command output |
| `acp_sdk_missing_error` | error | missing optional peer |

Types: `ServeAcpConfig`, `AcpSession`, `AcpTurn`, `AcpHistoryEntry`,
`AcpStreamRoute`, `AcpMapperState`, `AcpMapperOptions`, `AcpMode`, `AcpModel`,
`AcpEffort`, `WorkspaceToolsOptions`, `AcpSessionStore`, `AcpStoredSession`,
`AcpSessionSummary`, `AcpSessionUsage`, `AcpFullSessionStore`,
`FilesystemSessionStoreConfig`, `AcpAuth`, `ApiKeyLogin`, `ApiKeyLoginConfig`,
`LoginTerminal`.

`ServeAcpConfig` is what `serve_acp` and `acp_agent` take. Only `name` and `flow` are always required. [acp.md](./acp.md#every-serve_acp-option) has the defaults and the long form of each field.

| Field | What it does |
| --- | --- |
| `name`, `version` | what the agent calls itself to the editor |
| `flow` | the step each turn runs, or a function of the session that returns one (or a promise of one) |
| `to_input` | turns the turn into the flow's input; required unless the flow takes a string |
| `to_text` | the reply, when the flow streamed none |
| `stream` | where each model call's text goes |
| `modes`, `default_mode` | the modes a session offers and the one it starts in (see [Modes](./acp-coding.md#modes)) |
| `additional_directories` | `false` keeps each session to `cwd` |
| `workspace` | `false` for an agent that touches no files: no root is resolved, and every workspace tool refuses (since 0.19.4) |
| `models`, `default_model` | the editor's model picker; `models` may be a function of `{ id, cwd }` that the agent calls once as each session opens (see [Models](./acp-sessions.md#models)) |
| `efforts`, `default_effort` | the editor's effort picker, which the flow reads through `session.effort()` (see [Effort](./acp-sessions.md#effort)) |
| `mcp_servers` | `true` connects the MCP servers that the editor has configured |
| `context_window` | turns on the usage reports |
| `to_title` | replaces the rule that titles a session from its first prompt |
| `session_store` | keeps sessions past a restart (see below) |
| `auth` | offers the editor a login, and answers `auth_required` until `ready` says yes |
| `to_updates` | maps each run event to the updates that go to the editor |
| `engine` | anything with `dispose()`, disposed when the editor disconnects |
| `trajectory`, `abort` | where run events go, and a signal that aborts every active run |

A `session_store` is any object with `save`, `load`, and `list`. A store that also has `delete` adds `session/delete`, and one with `save_turn` and `load_turns` replays a loaded thread with its tool cards, which is what `AcpFullSessionStore` names. An `auth` is an `AcpAuth`: `name`, `ready`, `instructions`, and optionally `description`, `terminal_args`, and `logout`.

Beside its mode and its model, an `AcpSession` holds `effort()`, `request(method, params, signal)`, which sends one JSON-RPC request to the client, and `on_close(fn)`, which runs `fn` once when the session closes or fails to open.

`AcpMode` is one of three values:

| Mode | What it does |
| --- | --- |
| `manual` | asks before edits and commands; the default whenever an agent offers it |
| `accept_edits` | asks only before commands |
| `auto` | never asks |

`WorkspaceToolsOptions` holds `read_limit_lines`, `ignore`, `search_timeout_ms`, `command_timeout_ms`, `output_limit_bytes`, and `command_env`.

## Agent2Agent (`fascicle/a2a`)

Serves a flow as an [A2A](https://a2a-protocol.org) v1.0 agent over JSON-RPC,
the kind that other agents hand work to over HTTP, and calls remote A2A agents
from inside a flow. Every task is a `durable` run, so a task that waits for an
answer outlives the process. `@a2a-js/sdk` is an optional peer that's loaded
only when an agent is built or a remote one is called. See [a2a.md](./a2a.md).

| Export | Kind | Notes |
| --- | --- | --- |
| `serve_a2a(config)` | fn | serve the flow over `node:http` and resolve `{ url, resume, close }`. It binds `127.0.0.1` unless `host` says otherwise, and SIGTERM or SIGINT stops new connections, aborts every drive, disposes the engine, and exits with the signal's code |
| `a2a_agent(config)` | fn | the same agent with its handlers ready and nothing listening: `fetch` (the card at `/.well-known/agent-card.json` and JSON-RPC at `rpc_path`, as a web handler), `resume(task_id, resume_data, options?)` for an outside event, `request_handler` (the SDK's handler, for the REST or gRPC binding), `card`, and `close` |
| `a2a_step({ id, url, headers?, stream?, name?, description? })` | fn | a step from an `A2aRequest` (a string, or `{ text?, data?, context_id? }`) to an `A2aResult` (`task_id`, `context_id`, `text`, `data`, `artifacts`). It's marked `side_effect`, records the remote text as `model_chunk` events under `run.stream` or `record_chunks`, and turns a remote `INPUT_REQUIRED` into a local `suspend` at `<id>_<round>`, which needs a checkpoint store. See [Calling a Remote Agent](./a2a.md#calling-a-remote-agent) |
| `sqlite_task_store({ path, timeout_ms? })` | fn | the SDK's `TaskStore` on `node:sqlite`, scoped by tenant and caller as the SDK's own stores are, with `close()`. It can share a file with `sqlite_store`. See [Keeping Tasks Past a Restart](./a2a.md#keeping-tasks-past-a-restart) |
| `to_task_events(event, state)` | fn | map one run event to zero or more task events, with no I/O; the default `to_events`, which a custom one can wrap as long as it passes every event through, since a `step_replayed` mutes the step it names until that step's span ends |
| `end_task_events(state, parts?)` | fn | the events that close a drive's artifact: the text chunk that the mapper still holds, marked `lastChunk`, with `parts` behind it |
| `create_a2a_mapper_state(options)` | fn | fresh per-drive mapper state for the low-level API: `task_id`, `context_id`, `artifact_id`, and `stream` |
| `a2a_error` | error | a remote task that ended somewhere other than `COMPLETED`, with its `state`, `status_text`, and `task_id`, or a call the adapter can't carry out |
| `a2a_sdk_missing_error` | error | missing optional peer |

Types: `A2aAgentConfig`, `ServeA2aConfig`, `A2aAgent`, `A2aServer`,
`A2aResumeOptions`, `A2aCard`, `A2aSkill`, `A2aTurn`, `A2aFile`,
`A2aHistoryEntry`, `A2aUser`, `A2aStreamRoute`, `A2aMapperState`,
`A2aReplay`, `A2aMapperOptions`, `A2aStepConfig`, `A2aRequest`, `A2aResult`,
`A2aErrorDetail`, `SqliteTaskStoreConfig`. In `A2aAgentConfig`, `flow` and
`card` are required, and `to_input` is required unless the flow takes a
string. `runs` and `task_store` say where the runs and the task records live,
and both default to memory. `gates` says which gates the client answers and
which wait on something else, `to_resume` and `to_question` map a client's
answer in and a gate's question out, and `to_parts` and `to_failure` map the
output and an error. A failed task's status reads a fixed sentence unless
`to_failure` says otherwise, and `failure_message` is the one to pass when the
caller should get the error's own message. `cancel_poll_ms` is how often a
drive checks whether another process canceled its task (2,000 by default, and
0 turns the check off). `stream` and `to_events` control what a drive streams,
`history_limit` bounds `turn.history`, and `authenticate`, `rpc_path`,
`max_body_bytes`, and `max_drives` shape the HTTP side. `ServeA2aConfig` adds
`port`, `host`, and `engine`. Protocol shapes such as `Message`, `Part`, and
`Artifact` stay the SDK's own, so import those from `@a2a-js/sdk`.

## Web Tools (`fascicle/web`)

Hands an agent the web as two plain `Tool` values that run in your own
process, inside the engine's tool loop, so they work on every provider that
the loop drives, which is all of them but `claude_cli`. The subpath needs no
peer. See
[web.md](./web.md), which also covers what a page can talk a model into and
how to hold an agent to the hosts that you trust.

| Export | Kind | Notes |
| --- | --- | --- |
| `web_tools(options?)` | fn | returns `web_fetch`, and `web_search` too when `options.search` is set. `web_fetch` takes `{ url, offset? }` and returns the page as text under `URL:`, `Status:`, and `Title:` lines, at most 40,000 characters a call, with `offset` counting characters from 0 to read on. It fetches only `http:` and `https:` text, refuses loopback, private, and link-local addresses on the first request and on each of up to 5 redirects, reads 5 MB at most, and stops at 20 seconds. `web_search` takes `{ query, limit? }`, with `limit` defaulting to 8 and held to 20, and returns a numbered list of titles, URLs, and snippets. Both are `read_only` |
| `searxng_search(config)` | fn | a `WebSearch` over a SearXNG server that you run, with no key. The server needs `json` under `search.formats` in its `settings.yml`, and a 403 gets a message that says so |
| `brave_search(config)` | fn | a `WebSearch` over Brave's Search API, with the key passed as `api_key`. A bad key answers 422 with the code `SUBSCRIPTION_TOKEN_INVALID`, and the message says to check the key |

Types: `WebToolsOptions`, `WebSearch`, `WebSearchRequest`, `WebSearchContext`,
`WebSearchResult`, `SearxngSearchConfig`, `BraveSearchConfig`.
`WebToolsOptions` holds `search`, `allow_hosts`, `deny_hosts`, `allow_private`,
`fetch_limit_bytes`, `output_limit_chars`, `timeout_ms`, `max_redirects`,
`user_agent`, `to_text`, and `needs_approval`, which goes to `web_fetch` and
can be a function of the call's input, so that a known host passes and the
rest ask. A `WebSearch` is a function from a `WebSearchRequest` (`query` and a
`limit` from 1 to 20) and a `WebSearchContext` (`abort`) to a promise of
`WebSearchResult`s, each a `title`, a `url`, and a `snippet`, so an index of
your own fits behind `web_search` as well as a shipped adapter does.

## UI Message Streams (`fascicle/ui`)

Bridges a `run.stream(...)` handle onto the AI SDK UI message-stream protocol,
so a Fascicle flow can back a `useChat` endpoint rendered by AI Elements or
Streamdown. Imports `ai` statically (see the peer note at the top). A client
that disconnects ends the stream but not the run, so pass `run.stream` an
`abort` that fires with it, as
[Streaming the Outcome to a UI](./human-in-the-loop.md#streaming-the-outcome-to-a-ui)
shows.

| Export | Kind | Notes |
| --- | --- | --- |
| `to_ui_message_response(handle, options?)` | fn | turn a `run.stream(...)` handle into an SSE `Response` a `useChat` endpoint can return directly |
| `pipe_ui_message_stream_to_response(handle, res, options?)` | fn | the same stream piped to a Node `http.ServerResponse`, for `node:http` servers; resolves once the response has ended |
| `to_ui_message_chunks(event, state)` | fn | map one run event to zero or more `UIMessageChunk`s, advancing `state`; the low-level mapper both entry points share |
| `close_open_blocks(state)` | fn | the `*-end` chunks for every text/reasoning block still open; flushes a stream whose event iterable ends early |
| `create_ui_mapper_state()` | fn | fresh per-stream mapper state for the low-level API |

Types: `RunStreamLike` (the structural shape of a `run.stream(...)` handle, so
no core import is needed to satisfy it), `ToUiStreamOptions`, `UiMapperState`.

## OpenTelemetry Bridge (`fascicle/otel`)

| Export | Purpose |
| --- | --- |
| `create_otel_trajectory_logger(options?)` | a `TrajectoryLogger` that turns a run's spans into OpenTelemetry spans, and records metrics too when you ask for them |

Types: `OtelTrajectoryLoggerOptions`, `OtelMetricsOptions`. It needs the
`@opentelemetry/api` peer. See
[configuration.md](./configuration.md#opentelemetry) and
[grafana.md](./grafana.md).

## Observability Viewer (`fascicle/viewer`)

```ts
import { start_viewer } from 'fascicle/viewer';
```

| Export | Purpose |
| --- | --- |
| `start_viewer(options?)` | start the embedded viewer server; returns a `ViewerHandle` (`.close()`). `ingest: false` leaves `POST /api/ingest` unmounted (default: mounted). `follow_links: false` reads the trajectory only through a handle that was opened without following a link, where the default follows one (see [viewer.md](./viewer.md#security)) |
| `run_viewer_cli(argv)` | the `fascicle-viewer` bin entry point |
| `create_broadcaster(config)` | fan live trajectory events out to subscribers |
| `start_server(config)` | the bare HTTP server underneath `start_viewer` |
| `create_viewer_handler(config)` | the request handler underneath `start_server`, for a host to mount under `base_path` on a server of its own; returns `(req, res) => boolean`, false for a request it doesn't serve, and checks no `Host`. `follow_links: false` serves the trajectory as `start_viewer` does |
| `start_tail(config)` | follow a trajectory JSONL file as it grows; `follow_links: false` reads it only through a handle that was opened without following a link |

Types: `StartViewerOptions`, `ViewerHandle`, `Broadcaster`,
`BroadcasterConfig`, `BroadcastEvent`, `Subscriber`, `ServerConfig`,
`ViewerServer`, `ViewerHandlerConfig`, `ViewerHandler`, `Tail`, `TailConfig`. The `fascicle-viewer` bin ships with
the package and needs no peer. See [docs/viewer.md](./viewer.md).

## Errors

All are `Error` subclasses. Catch by class.

**Composition (core).** `aborted_error` (abort signal fired), `suspended_error`
(a `suspend` paused the run), `timeout_error` (a `timeout` elapsed),
`resume_validation_error` (bad `resume_data`), `describe_cycle_error` (a cycle in
`describe`), `bench_suspend_error` (a benched flow suspended; `bench` has no
resume path), `flow_changed_error` (a durable run's flow changed shape while
the run waited), `run_not_found_error` (a durable run was resumed before it
started). A resumed `gate` that can't serve the result it showed throws
`gate_result_error`, whose `reason` is `read_error`, `missing`, or `no_store`.
A flow that holds one suspend id in two places throws
`duplicate_suspend_id_error` with `reason: 'declared_twice'` before any step
runs, and its `paths` name each place. A run that reaches one `suspend` again
on another input throws it with `reason: 'reached_twice'`.

**Engine.** `provider_required_error` (several providers configured, none named
by the call or `defaults.provider`), `provider_not_configured_error`,
`model_required_error`,
`engine_config_error`, `engine_disposed_error`, `provider_auth_error`,
`provider_error`, `rate_limit_error`, `provider_capability_error`,
`schema_validation_error`, `incomplete_generation_error`, `tool_error`,
`tool_approval_denied_error`, `on_chunk_error`, `turn_timeout_error` (a turn
outran `turn_timeout_ms` before any chunk streamed), `claude_cli_error`.

**A2A.** `a2a_error` (a remote task ended failed, rejected, canceled, or
waiting for credentials, or a remote question reached a run with no checkpoint
store), `a2a_sdk_missing_error`.

A message that you can act on says what went wrong and ends with what to do,
and it names the option, the config key, or the command. So
`turn_timeout_error` names `turn_timeout_ms` to raise, an HTTP status that
`retry_on` leaves out names the kind to add, and a `provider_capability_error`
names the call option to drop. A `turn_timeout_error` or a native network
failure that `retry_on` leaves out is rethrown as it is, so it doesn't name
the kind (see [configuration.md](./configuration.md#retry-policy)).

The [troubleshooting guide](./troubleshooting.md) maps the common ones to causes
and fixes.

## Exported Types

For full field-level detail, read the source `.d.ts`. The public type exports:

**Composition.** `Step`, `AnyStep`, `StepMetadata`, `StepOptions`, `StepKind`,
`RunContext`, `RunOutcome`, `Chain`, `ChainOpen`, `ChainStepOptions`, `TrajectoryLogger`,
`TrajectoryEvent`, `CheckpointStore`, `ScopedCheckpointStore`, `Versioned`, `DescribeOptions`,
`DiagramOptions`, `ReplayHint`, `FlowNode`, `FlowValue`, `LoopConfig`, `LoopOutcome`, `LoopGuardResult`,
`LoopGuardPredicate`, plus the trajectory event shapes (`SpanStartEvent`,
`SpanEndEvent`, `EmitEvent`, `RunEndEvent`, `RunEndStatus`,
`CheckpointEvent`, `CheckpointStatus`, `StepReplayedEvent`, `MapItemFailedEvent`, `CustomTrajectoryEvent`,
`ParsedTrajectoryEvent`, `TrajectoryParseResult`).
The step-kind vocabulary also ships at runtime, where `STEP_KINDS` is the closed
list and `is_step_kind` its narrowing guard. Every config a composer
signature names is exported too: `SequenceOptions`, `ParallelOptions`,
`ComposeConfig`, `BranchConfig`, `MapConfig`, `MapSettleConfig`, `PipeOptions`, `RetryConfig`, `FallbackOptions`,
`TimeoutOptions`, `CheckpointConfig`, `SuspendConfig`, `ScopeOptions`,
`StashOptions`, `UseOptions`, `GateConfig`, alongside `RunOptions`,
the `project` envelopes and option shapes that `retry` and `fallback` take
(`RetryOutcome`, `RetryProjection`, `FallbackOutcome`, `FallbackProjection`),
`StreamingRunHandle`, `StepFn`, `CleanupFn`, the extractors `StepInput<s>` /
`StepOutput<s>`, and the schema vocabulary (`ToolSchema`, `AnySchema`,
`SchemaIssue`). A map that settles returns `Settled` entries, and a failed
entry carries a `SettledError`. At runtime `is_step` narrows a value to a
`Step`, and `error_path(err)` reads the `path` that a run attached to a thrown
error. `is_valid_step_id(id)` tests the identifier rule that every id is held
to, `suggest_step_id(raw)` gives the spelling that a failure message offers,
and `assert_valid_step_id(id, subject, remedy)` is the guard that the
factories call. `resolve_display_name(node, fallback)` gives the label that a
step, or a `describe.json` node, renders under, and `flow_schema` is the JSON
Schema for the YAML form of a flow (see [composition.md](./composition.md)).
`same_input_as(first)` returns the test that a `suspend` and a `gate`
hold a later input to. It passes when the input holds what `first` held when
the test was made: the same JSON with its keys sorted, with a `Map`, a `Set`,
and an `Error` read by what's in them. A part that doesn't show what it holds,
such as a `File` or a function, has to be the same value, and so does the whole
input when JSON can't hold `first`.
The durable driver adds `DurableConfig`, `DurableStore`, `DurableRuns`,
`DurableRunOptions`, `DurableOutcome`, and `DurableRunState`, and
`fascicle/adapters` names what `filesystem_store` returns as `FilesystemStore`
and `FilesystemScopedStore`, and what `object_store` returns as `ObjectStore`
and `ObjectScopedStore`. `sqlite_store` and `memory_store` follow the same
pattern, with `SqliteStore` and `MemoryStore`. `Versioned` is what a store's `get_versioned` reads,
a `value` beside the `version` it was read at.

**Composites.** Every deliberation composite carries a config and a result
envelope: `AdversarialConfig` / `AdversarialResult` plus
`AdversarialBuildInput` and `AdversarialCritiqueResult`, `ConsensusConfig` /
`ConsensusResult`, `EnsembleConfig` / `EnsembleResult`, `EnsembleStepConfig` /
`EnsembleStepResult`, and `TournamentConfig` / `TournamentResult` /
`BracketRecord`.

The self-improvement tier adds `ImproveConfig`, `ImproveResult`,
`ImproveBudget`, `ImproveRoundInput`, `Candidate`, `ScoredCandidate`,
`HistoryEntry`, `Lesson`, `LearnConfig`, `LearnResult`, `LearnInput`,
`Improvement`, and `TrajectorySource`.

The bench tier adds `BenchCase`, `BenchOptions`, `BenchReport`, `BenchSummary`,
`CaseResult`, `Judge`, `JudgeArgs`, `Score`, `JudgeLlmConfig`, `JudgeWithFn`,
`RegressionCompareOptions`, `RegressionReport`, `RegressionDelta`, and
`PerCaseDelta`.

**Engine.** `Engine`, `EngineConfig`, `EngineDefaults`, `GenerateOptions`,
`GenerateResult`, `Message`, `UserContentPart`, `AssistantContentPart`,
`ProviderOptions`, `StreamChunk`, `FinishReason`, `Tool`, `ToolExecContext`,
`ToolCallRecord`, `ToolApprovalHandler`, `ToolApprovalRequest`, `StepRecord`,
`StepTiming`, `GenerateTiming`, `Throughput`, `UsageTotals`,
`ClaudeCliProviderReported`, `CostBreakdown`, `Pricing`, `PricingTable`,
`EffortLevel`, `CacheSetting`, `CaptureLevel`, `TruncatedTurnPolicy`,
`CapturePayload`, `CapturedTurn`,
`CapturedSettings`, `CapturedTool`, `EffortTranslation`, `RawProviderUsage`,
`PrepareStepContext`, `PrepareStepResult`, `PrepareStepHook`, `RetryPolicy`,
`RetryFailureKind`, `ProviderConfigMap`, `ProviderInit`, `ResolvedModel`,
`AiSdkTelemetrySettings`, `ClaudeCliErrorReason`, `BedrockCredentialProvider`,
`BedrockCredentials`.

**Bridge.** `ModelCallConfig`, `ModelCallInput`. The viewer types live on the
`fascicle/viewer` subpath.

The provider-authoring types (`ProviderAdapter`, `ProviderFactory`,
`AiSdkProviderAdapter`, `NativeProviderAdapter`, `ExternalAgentAdapter`,
`ProviderCapability`, `ProviderTransport`, `TurnRequest`, `TurnResult`) and
the `default_normalize_usage` helper are covered in
[configuration.md](./configuration.md#custom-providers). `OpenAICompatibleConfig`
is what `openai_compatible` takes.
