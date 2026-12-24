# Composition

The composition layer of `fascicle`. A thin set of primitives you own, for
composing agentic workflows out of plain values, with no framework, no classes,
and no ambient state.

## Public Surface

You import everything below from `fascicle`. The primitives live in
[`src/core/`](../src/core/) and the built-in composites in
[`src/composites/`](../src/composites/); the umbrella re-exports both.

| Export | Kind | Purpose |
| --- | --- | --- |
| `run(flow, input, options?)` | function | execute a flow to completion |
| `run.stream(flow, input, options?)` | function | execute a flow and observe events |
| `run.until_suspended(flow, input, options?)` | function | execute a flow; a `suspend` gate returns a typed `RunOutcome` with a `resume` closure |
| `durable({ store, lease_ms?, on_flow_change? })` | factory | keep runs in a store across processes and drive them one event at a time (`DurableConfig`, `DurableStore`, `DurableRuns`, `DurableRunOptions`, `DurableOutcome`, `DurableRunState`) |
| `describe(step, options?)` | function | render the composition as a text tree; `describe.json(step)` returns the structured `FlowNode` tree instead, and `describe.diagram(step, options?)` draws it as an annotated box-drawing tree |
| `flow_schema` | JSON value | JSON Schema for the YAML flow representation |
| `step` | factory | atomic or anonymous step |
| `sequence` | composer | chain steps, threading output into input |
| `parallel` | composer | run a named map of steps concurrently |
| `branch` | composer | run `then` or `otherwise` based on `when(input)` |
| `map` | composer | run a step per item with optional concurrency cap, failing on the first error or settling every outcome |
| `pipe` | composer | post-process a step's output with a plain function |
| `retry` | composer | re-run an inner step with exponential backoff |
| `fallback` | composer | run a backup step on primary failure |
| `timeout` | composer | cancel an inner step after a deadline |
| `loop` | composer | bounded iteration with carry-state and optional guard (`LoopConfig`, `LoopGuardResult`, `LoopOutcome`) |
| `compose` | composer | label a composite step for trajectory output (`ComposeConfig`) |
| `adversarial` | composer | build-and-critique loop |
| `ensemble` | composer | N-of-M pick best by score |
| `ensemble_step` | composer | pick best where the scorer is itself a `Step` |
| `tournament` | composer | single-elimination bracket |
| `consensus` | composer | multi-round concurrent agreement |
| `gate` | composer | checkpoint-then-suspend approval envelope; paid work survives the pause |
| `improve` | composer | bounded online propose → score → accept/reject loop |
| `learn` | function | offline reflection over recorded trajectories |
| `bench` / `normalize_score` | functions | run a flow over fixture cases, score every output with every judge, return a `BenchReport` |
| `judge_equals` / `judge_llm` / `judge_with` | factories | the stock judges for `bench` |
| `read_baseline` / `write_baseline` / `regression_compare` | functions | persist a report as JSON, load one back, diff a fresh report against it |
| `checkpoint` | composer | memoize an inner step by key |
| `suspend` | composer | pause awaiting external input, with an optional `deadline_ms` for whoever drives the run to time |
| `chain` | builder | named steps over a growing typed record (`Chain`, `ChainStepOptions`); the spine. Binding names are record keys, so they follow the same identifier rule as step ids, with the prose in `{ name }` |
| `scope` / `stash` / `use` | composers | named state across non-adjacent steps |
| `STEP_KINDS` / `is_step_kind` | value / guard | the closed list of step kinds and its narrowing guard (type: `StepKind`) |
| `parse_trajectory_event`, `is_span_start_event` / `is_span_end_event` / `is_emit_event` / `is_step_replayed_event` / `is_map_item_failed_event` / `is_custom_trajectory_event` | fn / guards | parse a recorded trajectory line, then narrow it by shape |
| `timeout_error` | error | thrown by `timeout` |
| `suspended_error` | error | thrown by `suspend` on first pass |
| `resume_validation_error` | error | thrown by `suspend` on invalid resume data |
| `aborted_error` | error | thrown on SIGINT/SIGTERM or user abort |
| `describe_cycle_error` | error | thrown when `describe` meets a cycle in the tree |
| `flow_changed_error` | error | thrown by `durable` when a run's flow changed shape while the run waited |
| `run_not_found_error` | error | thrown by `durable` when a run is resumed before it started |
| `gate_result_error` | error | thrown by a resumed `gate` that can't serve the result it stored, with a `reason` of `read_error`, `missing`, or `no_store` |
| `duplicate_suspend_id_error` | error | thrown before a run starts when its flow holds one `suspend` id in two places (`declared_twice`), or when the run reaches one `suspend` or `gate` again on another input (`reached_twice`) |
| `same_input_as` | function | the test that a `suspend` and a `gate` hold a later input to: the input holds what the first one held, and a part that doesn't show what it holds, such as a `File` or a function, is the same value |
| `resolve_display_name` | function | the label a step renders under, resolving `config.display_name`, then `meta.name`, then a caller fallback |
| `bench_suspend_error` | error | thrown when a benched flow suspends (`bench` has no resume path) |
| `RunContext` | type | per-run execution context |
| `RunOutcome` | type | the `done` / `suspended` result of `run.until_suspended` |
| `TrajectoryLogger` | type | structured-event observer |
| `TrajectoryEvent` | type | one structured event |
| `CheckpointStore` | type | persistent key-value store, with optional `scope`, `claim`, `release`, `get_versioned`, and `set_if` (a scoped store is a `ScopedCheckpointStore`, which adds `clear`, and a versioned read is a `Versioned`) |
| `Step<i, o>` | type | the step contract, so `id`, `kind`, and a `run(input, ctx)` function property, plus optional `config`, `children`, `anonymous`, and `meta`. `run` is a function property rather than a method, so strict mode checks `i` contravariantly and a step wired to an input it can't accept is a compile error |
| `AnyStep` | type | the erased supertype (`Step<never, unknown>`) held by `children` |
| `StepMetadata` | type | a step's `meta`: `name` (display label for spans and `describe`), `description`, `side_effect` (the step isn't free to run twice, so a replay of it is reported), and port labels |
| `StepOptions` | type | the third argument to `step`: `StepMetadata` plus `arm`, the steps the body runs through `ctx.call`, which `describe` shows as children |
| `is_valid_step_id` / `suggest_step_id` / `assert_valid_step_id` | functions | the identifier rule every id is held to, the spelling it suggests on failure, and the guard the factories call |
| `DescribeOptions` / `DiagramOptions` / `FlowNode` / `FlowValue` | types | the `describe` and `describe.diagram` options, and the structured tree `describe.json` returns |

The composites also export their config, result, and judge types (`Judge`,
`Score`, `BenchCase`, `EnsembleResult`, `AdversarialConfig`, ...); the full
enumeration is in [api-reference.md](./api-reference.md#exported-types).

## The Step-as-Value Thesis

Every composable unit you write is a `Step<i, o>`, a plain object that has an
`id`, a `kind`, and an async `run`. Every composer is a function that accepts one or
more `Step<i, o>` values and returns a single `Step<i, o>` value. No separate
`Workflow`, `Agent`, or `Graph` type exists, and nothing needs to be registered,
constructed, or initialized. Anywhere a step fits, any
composition of steps fits (including arbitrarily deep nestings) because
everything shares the same shape.

That one invariant buys you the rest:

- **Substitutability.** You can swap any step for any composition of steps
  that has the same I/O type. `retry(adversarial(ensemble(...)))` works
  because each composer treats its children as opaque `step` values.
- **Introspectability.** The full flow is a tree of plain objects that
  `describe(step)` can walk, and so can any code of yours that wants to
  render it.
- **No coupling.** Steps are values, not registered entities. Two
  unrelated flows share no state unless you inject it.

## The 23 Primitives

This is the one full list of primitives, the building blocks that you compose
steps with. Each entry gives the signature, then says what the primitive does.
The list is short enough that you can copy it into an LLM's system prompt, and
the model will write you flows from plain English descriptions:

- `step(id, fn)` / `step(id, fn, { name })` / `step(fn)` is the atomic unit. The id
  is identity and must be identifier-shaped, `meta.name` is the free-prose
  display label, and the anonymous form can't be checkpointed.
- `sequence([a, b, c])` runs its children in order, and threads each output into the next input. Literal
  tuples are joint-checked at compile time, so each child must accept its
  predecessor's output, and a mismatch errors on the offending element
  (an array built at runtime has to be a homogeneous `Step<t, t>[]`, and it
  gives you a `Step<t, t>`). A straight pipe belongs in `sequence`; reach
  for `chain` when a step needs fan-in, phases, or named per-joint types.
- `parallel({ a, b, c })` runs its children concurrently and returns `{ a, b, c }`.
- `branch({ when, then, otherwise })` routes on `when(input)`. The output
  type is the union of the two arms' outputs. If your
  linter runs `unicorn/no-thenable`, it flags the `then` key, because an
  object with a `then` method looks like a promise. You never await the
  config, so the warning is a false positive here. Turn the rule off for
  that line, or for your whole project the way Fascicle's own
  `.oxlintrc.json` does.
- `map({ items, do, concurrency?, settle? })` runs `do` per item, with an optional cap on how many run at once.
  The first item that throws fails the map. With `settle: true` every item
  runs instead, and each slot holds `{ ok: true, value }` or
  `{ ok: false, error }`, where `error` is the error reduced to plain data
  (see [the cookbook](./cookbook.md#keep-every-outcome-when-items-fail)).
- `pipe(inner, fn)` post-processes `inner`'s output. Strictly binary, so one
  Step, one plain mapping function. To chain Steps use `sequence([...])`;
  passing a Step as `fn` throws at construction.
- `retry(inner, { max_attempts, backoff_ms?, max_delay_ms?, jitter?, when?, on_error?, project? })`
  re-runs on failure with exponential backoff, jittered by up to one
  `backoff_ms` and clamped to `max_delay_ms` (default 30s). `jitter`
  defaults on. When only some errors deserve another attempt, pass
  `when(err, attempt)`, and an error that it rejects propagates at once,
  untouched, the same way a control-flow signal does. If you pass `project`,
  it receives `{ value, attempts, errors }`, so your output can record how
  many tries the value took. Without it you get the value itself.
- `fallback(primary, backup, { when?, handoff?, project? })` runs `backup`
  if `primary` throws. `handoff(input, err)` builds the backup's input, so
  the backup can be told why the primary failed; without it the backup gets
  the original input. Control-flow signals (suspend, abort) propagate
  without triggering the backup or the handoff, and so does any primary
  error that `when(err)` rejects. When the backup fails too, the backup's
  error is thrown with the primary's error attached as `cause`, so neither
  failure is lost. If you pass `project`, it receives
  `{ value, source, primary_error }`, where `source` is `'primary'` or
  `'backup'`, so you never have to let a backup's answer pass for the
  primary's. Without it you get the value itself.
- `timeout(inner, ms)` cancels `inner` after `ms`.
- `loop({ init, body, guard?, finish, max_rounds })` iterates a bounded
  number of times with carry-state, returning whatever `finish` projects. Non-convergence is
  data, not error, and `finish(state, { converged, rounds })` receives it, so a
  projection folds in as much or as little of the outcome as it needs
  (`finish: (s) => s` to carry the state straight out,
  `finish: (s, outcome) => ({ value: s, ...outcome })` for the whole thing).
- `compose(inner, { name, parts? })` labels a composite step so it shows up by
  intent in trajectories and `describe` output. The label is free prose and
  stays out of the id, which is `compose_<n>`. `parts` names the steps inside
  `inner` that `describe.diagram` draws in the composite's place.
- `adversarial({ build, critique, accept, max_rounds, project? })` proposes,
  critiques, and loops.
- `ensemble({ members, score, select?, project? })` picks the best of several.
- `ensemble_step({ members, score, rank_by, select?, project? })` picks the
  best where scoring is itself a `Step` (a model judge with its own span), and
  returns the winner plus its structured score.
- `tournament({ members, compare, project? })` runs a single-elimination bracket.
- `consensus({ members, agree, max_rounds, project? })` runs its members
  concurrently, round after round, until they agree.
  Each of these five returns a result envelope; the optional `project` maps
  it into the step's output at the source (`project: (r) => r.winner`), so
  no downstream unwrap step is needed.
- `checkpoint(inner, { key, on_write_error?, on_read_error? })` memoizes
  `inner` by key. Pass `on_write_error: 'fail'` and `on_read_error: 'fail'`
  when a `suspend` shows its result to an approver, so a failed write fails
  the run instead of being recorded, and a failed read fails it instead of
  running `inner` again.
- `suspend({ id, on, resume_schema, combine })` pauses for external input.
- `gate(inner, { id, store?, format?, name? })` persists paid work, then
  pauses for approval. A resume serves the stored result unchanged or fails
  with `gate_result_error`, and never runs `inner` again, so a gate needs a
  store (its own or the run's `checkpoint_store`) to resume.
- `scope([...])` / `stash(key, source)` / `use(keys, fn)` hold named state at
  the key-value level, and `chain` is the typed front door over the same idea.
- `chain<i>(input_name?)` with `.step(name, arm, select)` /
  `.step(name, fn, options?)` / `.stage(name, project?)` / `.output(fn)`
  runs named steps over a growing typed record. State the input type as
  `chain<i>()` or `chain('name').input<i>()` (unannotated chains default to
  `never` and fail at `run`). `.step` merges its output under `name`, and the
  arm form dispatches a composed `Step` on the selected slice of the record
  and records it as the binding's describe child in one statement. `.stage`
  concludes a phase (a grouping span in the trajectory; with `project`, it
  replaces the record so earlier bindings go out of scope), and `.output`
  projects the final result and returns an ordinary `Step`. A body that must
  wrap the call itself uses `ctx.call` and passes the same value as
  `options.arm` so `describe` still renders the subtree.
- `improve({ seed, propose, score, budget, project? })` runs a bounded online
  self-improvement loop of propose → score → accept/reject with plateau
  detection, and `project` maps the result envelope (for example,
  `(r) => r.best.content`).
- `learn({ flow, source, analyzer })` reflects offline over recorded
  trajectories, and returns the analyzer's proposals plus summary metadata.

One more export sits beside the list, although it isn't a primitive, because
it drives a run rather than composing steps:

- `durable({ store, lease_ms?, on_flow_change? })` keeps runs in a store and
  drives each one an event at a time, across restarts and hosts. It returns
  `start`, `resume`, `get`, and `delete`, and a lease keeps two events from
  driving one run at once. See [durable-runs.md](./durable-runs.md).

Not all 23 are peers. The primary vocabulary and the decision rules for
choosing at each layer live in [leaf-arm-spine.md](./leaf-arm-spine.md);
the advanced tier (`scope`/`stash`/`use`, plain `ensemble`, `tournament`,
`improve`/`learn`) is covered in
[advanced-composition.md](./advanced-composition.md), where each entry is
paired with the primary primitive that you should try first.

When you know what you want a flow to do and not which primitive does it,
start from this table:

| You want to | Reach for |
| --- | --- |
| run steps in order, each one feeding the next | `sequence` |
| read an earlier result by name, or combine two results | `chain` |
| run several steps at once on the same input | `parallel` |
| run one step over every item in an array | `map` |
| take one path or another, based on the input | `branch` |
| try again when a step fails, or fall back to another | `retry`, `fallback` |
| keep the best of several attempts, judged by a model | `ensemble_step` |
| draft, critique, and redraft until a critic accepts | `adversarial` |
| stop and wait for a person | `suspend`, or `gate` when the step before the pause cost money |
| keep a waiting run alive across restarts | `durable` |

![A track meet showing retry, timeout, and fallback](./images/retry-timeout-fallback.svg)

*`retry` rests longer after each miss, `timeout` only signals through `ctx.abort`, `fallback` hands the backup a note from `handoff(input, err)`, and the nesting order decides whether each attempt or the whole run gets the deadline.*

## Two Ways to Write a Flow

The primitives above are the declarative style, where the program is a visible
tree that you can describe before it runs, and where binding and stage names
become span labels. The direct style is its mirror, a plain `step` body that
uses ordinary `const` / `if` / `for`, and `ctx.call(step, input)` is the one
bridge for invoking another Step (spans, abort, and error paths stay intact). Choose
per flow. Use `chain` when you want the topology visible as data, and a plain body
when the control flow is genuinely dynamic. The two compose freely in both
directions, and the trajectory invariant is identical under each because it
is enforced below both, at the model boundary. The same agent is written
once in each style in
[examples/release-notes/main.ts](../examples/release-notes/main.ts) (chain) and
[examples/release-notes-direct/main.ts](../examples/release-notes-direct/main.ts)
(direct, with a conditional model boundary as the reason to be direct).

How these primitives layer into a whole app (model boundaries as leaves,
named arms composed around them, one `chain` spine) is the subject of
[leaf-arm-spine.md](./leaf-arm-spine.md), including the decision rules for
choosing between `sequence` and `chain` and between `model_step` and
`model_call`.

## The Helper Tier: Wrapping Primitives Is the Extension Model

`model_step(cfg)` is the shipped example. It's `model_call` projected to its
content (a `string`, or the schema-validated value when `cfg.schema` is
set), one preset `project` in [src/model_call.ts](../src/model_call.ts).
When a pattern in your own flows repeats, wrap it the same way, as a function from
config to `Step<i, o>`, composed from the primitives (a `pipe` over an
existing step is the usual shape), with no runner internals involved. The change-triage example's assessor stage
([examples/change-triage/src/stages/assessor.ts](../examples/change-triage/src/stages/assessor.ts))
is that pattern at app scale, and its flow
([examples/change-triage/src/flow.ts](../examples/change-triage/src/flow.ts))
carries a whole agent with `chain`, `model_step`, and `ctx.call` alone.

## Running a Flow

```typescript
import { run, sequence, step } from 'fascicle';

const flow = sequence([
  step('a', (n: number) => n + 1),
  step('b', (n: number) => n * 2),
]);

const result = await run(flow, 1);
// result === 4
```

Opt out of process-level signal handling when you're embedding into a host that
owns its own signal stack:

```typescript
await run(flow, 1, { install_signal_handlers: false });
```

You inject adapters per run:

```typescript
import { filesystem_logger, filesystem_store } from 'fascicle/adapters';

await run(flow, input, {
  trajectory: filesystem_logger({ output_path: '/tmp/run.jsonl' }),
  checkpoint_store: filesystem_store({ root_dir: '/tmp/checkpoints' }),
});
```

## Streaming

`run.stream(flow, input)` returns `{ events, result }`. Steps call
`ctx.emit(event)` to surface progress, and you iterate the event stream
and await the final result. The underlying graph is identical to
`run(flow, input)`, because streaming is purely observational.

## Checkpoint Key Namespacing

Your `checkpoint` keys share a single namespace across every flow that reuses
the same `checkpoint_store`. Two unrelated flows that both write
`{ key: 'build' }` will collide, and the second one reads the first's value.
That's on purpose, because keys are data and namespacing is your call, but
it means you should prefix keys with a flow name or a content hash:

```typescript
checkpoint(adversarial(...), { key: (i) => `build:${flow_name}:${i.spec_hash}` });
```

Use a content hash when what you want is "if the input is the same, reuse the
result." Use a scoped prefix when two flows share a store but should never
collide.

## Anonymous Steps Cannot Be Checkpointed

Anonymous steps (`step(fn)` with no id) throw at construction time when
wrapped by `checkpoint`:

```text
Error: checkpoint requires a named step, got anonymous — give the inner step an id with step('id', fn)
```

Give the inner step an id and it goes away.

## No Circular Compositions

Composers build trees, not graphs. A composer that references itself (or a
flow variable that appears inside its own definition) causes infinite
recursion when it runs. `describe` does catch the cycle and renders it as a
`<cycle>` node (only `{ strict: true }` throws `describe_cycle_error`), but
execution has no such guard, so keep compositions acyclic.

## YAML Representation

A YAML shape of the composition tree exists for documentation and for
LLM-writable specs. It's **not parsed at runtime**, and a loader stays out of
the surface until downstream demand appears. The shape is validated by a
JSON Schema, exported as `flow_schema`:

```typescript
import { flow_schema } from 'fascicle';
// validate a loaded YAML object against flow_schema using any
// draft-2020-12-aware validator (ajv, hyperjump, etc.)
```

Each composer has a key of its own, and every field that its config takes
has a key under it. A function is written as the name of a function
(`when: is_retryable`), a step as a node, and a schema by its name, as is a
`gate`'s `store`. `improve`'s `budget` is an object of its own, and
`learn`'s `source` is an object whose `kind` (`events`, `paths`, or `dir`)
says which of its three forms it takes. A `sequence`, a `parallel`, and a
`scope` are a list or a map of members, so their `name` and `description`
have no key to sit under, and a `compose_node` around one is how it gets a
name. A test pins every key against the composer's config, so a field that
a config gains fails the gate until the schema gains it too.

## Examples

Runnable references live at the repo root in [`examples/`](../examples/),
in two kinds. Single-file examples (each one
`pnpm exec tsx examples/<name>/main.ts` away) sit beside seven full example
apps in subdirectories. All of them import the published `fascicle` surface,
so everything there is copy-pasteable into an npm consumer. Highlights among
the single files:

- [`hello`](../examples/hello/main.ts), the smallest viable harness
- [`newsroom`](../examples/newsroom/main.ts), the vocabulary tour, every
  primary primitive once, each in its suggested role
- [`release-notes`](../examples/release-notes/main.ts) /
  [`release-notes-direct`](../examples/release-notes-direct/main.ts), the same
  agent in the chain and direct styles
- [`adversarial-build`](../examples/adversarial-build/main.ts), build-and-critique
  with an ensemble of judges
- [`ensemble-judge`](../examples/ensemble-judge/main.ts), N-of-M pick best
- [`improve`](../examples/improve/main.ts) / [`learn`](../examples/learn/main.ts):
  the self-improvement tier
- [`bench-reviewer`](../examples/bench-reviewer/main.ts), bench and regression
  over a `define_agent` reviewer
- [`streaming-chat`](../examples/streaming-chat/main.ts), observe emitted tokens
- [`checkpoint-resume`](../examples/checkpoint-resume/main.ts) /
  [`suspend-resume`](../examples/suspend-resume/main.ts), durability, pause,
  and resume
- [`hitl-http`](../examples/hitl-http/main.ts), suspend/confirm/resume over HTTP
- [`ollama-chat`](../examples/ollama-chat/main.ts), drive a local Ollama model
  through a composed sequence

The seven apps are separate workspace members consuming the published
package: [`pr-improve/`](../examples/pr-improve/) (the canonical
[blueprint](./blueprint.md) reference),
[`change-triage/`](../examples/change-triage/),
[`docs-concierge/`](../examples/docs-concierge/),
[`amplify/`](../examples/amplify/),
[`red-green-refactor/`](../examples/red-green-refactor/),
[`swebench/`](../examples/swebench/), and
[`mcp-server/`](../examples/mcp-server/). The full index, with what each
example shows, is [`examples/README.md`](../examples/README.md).

## Check Command

From the repo root:

```bash
pnpm check:all
```

This is the single source of truth. If it exits 0, your work is complete.
While you iterate, `pnpm check` runs the faster default set, which leaves out
the opt-in slots.

## Further Reading

- [concepts.md](./concepts.md) explains the mental model behind these primitives.
- [getting-started.md](./getting-started.md) shows you how to install Fascicle and run your first flow.
