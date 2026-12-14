# The Agent Blueprint

A standard architecture for the apps you build on Fascicle. [writing-a-harness.md](./writing-a-harness.md) covers the mechanics of wrapping a flow in a runnable program; this doc covers the *shape* of the codebase around it, meaning where your composition lives, where your prompts live, and how to slice the modules so your agent stays legible and easy to change.

I distilled the blueprint from the reference apps in [`examples/`](../examples/) and from several production apps that were built on the published package. Every rule here earned its place, either because the pattern showed up in the codebases that stayed easy to work on, or because its absence hurt in the ones that didn't.

## Why Shape Matters

Fascicle's power is that steps are plain values, so anything that has the same `Step<i, o>` type swaps for anything else, including whole compositions. That plug-and-play property is only worth something if your app has a place where the blocks are *visible*. When `model_call`, `sequence`, and `branch` are sprinkled through business logic, the topology of the agent exists only in the reader's head, and swapping a block means archaeology. When they're gathered into one composition layer, the topology is the file, and swapping a block is editing one line of it.

So the whole blueprint reduces to one rule and a set of module shapes that support it.

## The One Rule

> **Give the agent exactly one composition layer.** One file you open to see the entire topology, written in Fascicle vocabulary only: `chain`, `step`, `model_step`, `sequence`, `parallel`, `branch`, `loop`. Everything that isn't shape (string formatting, IO, state transitions) lives in sibling modules and is plugged in as plain functions.

Call it `flow.ts`. A reader should be able to say "first the reviewer runs, then if there are suggestions the pragmatist runs, then a build-review loop bounded at three rounds" by reading top to bottom, without opening any other file. The canonical worked example is [`examples/pr-improve/src/flow.ts`](../examples/pr-improve/src/flow.ts) and its design rationale in [`examples/pr-improve/docs/architecture.md`](../examples/pr-improve/docs/architecture.md).

## Pick the Right Tier First

Not every app should be a full composition. Fascicle has three useful adoption tiers; pick the smallest one that keeps your topology legible, and pick it *per subsystem*, not per project (a deterministic CLI can be tier 1 while its eval harness is tier 3).

| Tier | Fascicle owns | You write | Reach for it when |
| --- | --- | --- | --- |
| **1. Engine only** | provider portability, schema enforcement, retries, cost | a plain async pipeline; model calls are leaf functions behind a small port | the pipeline is deterministic code and the model is a subroutine |
| **2. Orchestrated loop** | the control-flow skeleton, one `loop` / `sequence` at the top | phase modules the steps delegate to | an iterative build / check / critique loop that wants trajectory, resume, abort, and cost caps |
| **3. Composition-first** | the whole topology | leaf functions only | a multi-stage model pipeline with branches, fan-out, or convergence, where stages should be swappable |

**Tier 1** looks like a port, a single app-owned function type that the rest of the codebase depends on, with Fascicle behind it.

```ts
export type CompleteRequest<T> = {
  label: string;
  system?: string;
  prompt: string;
  schema: z.ZodType<T>;
};
export type Complete = <T>(req: CompleteRequest<T>) => Promise<T>;

export const fascicle_complete = (engine: Engine): Complete =>
  async <T>(req: CompleteRequest<T>): Promise<T> => {
    const call = model_step<T>({ engine, id: req.label, schema: req.schema,
      ...(req.system ? { system: req.system } : {}) });
    return run(call, req.prompt);
  };
```

Business logic takes `Complete` as a dependency and leaves Fascicle alone. You keep provider swap as a one-env-var change, structured output, retry, and cost accounting, without adopting the composition algebra. This tier is underrated: if your flow is a straight line of two calls, a port plus ordinary code reads better than `sequence([step, pipe(model_call, extract)])`.

**Tier 2** puts Fascicle's `loop` at the top and nothing else:

```ts
const flow = loop<RunInput, LoopState, LoopState>({
  name: 'volley',
  init: (input) => input.resume_from ?? initial_state(),
  body: sequence([build, check, critique, record]),
  guard: step('gate', (s: LoopState) => gate(config, s)),
  finish: (s) => s,
  max_rounds: config.max_iterations,
});
```

Each of `build`, `check`, `critique`, `record` is a thin `step` that delegates to a phase module (`run_builder(deps, state, ctx)`); the loop's carry-state is one immutable record, spread-updated per step. Resume falls out of `init` for free. The guard is a pure, separately testable function.

**Tier 3** is the full pattern this doc describes. The rest of the blueprint assumes it; at lower tiers, drop the files you don't need.

**Tier 3 doesn't imply the full layout.** Composition-first is about where the topology lives, not how many files surround it. A single-role agent can be composition-first in one file: prompt as an inline string, schema beside it, the whole flow one `chain` ([`examples/release-notes/main.ts`](../examples/release-notes/main.ts) is exactly this, about a hundred lines). The layered layout below earns its keep when roles multiply, when prompts deserve their own review surface, or when a second developer needs to change one boundary without reading the rest. Grow into it; don't start from it.

Two signals you've over-composed:

- A "flow" that's a single `step` wrapping an imperative function, and that exists only to produce a named span. That's composition theater; a plain function with a `compose` label, or nothing, is honest.
- A linear two-node chain dressed in `sequence` / `pipe` / `branch` where a short-circuit forces you to thread a `{ result } | { next_input }` union or a mutable closure through the graph. Collapse it to one step. One consumer shipped both dialects side by side and the collapsed version won on every axis.

Two signals you've under-composed. An `if`/`for` inside a step body that another pipeline might want to compose around (lift it to `branch` / `loop` and get spans, retry composability, and describability for free), and a hand-rolled fan-out with `Promise.all` that wants `map`'s concurrency cap.

The decision that leads up to this table, meaning how to write the input and output contract before you pick a tier and when plain code beats every tier, is in [when-fascicle-earns-its-place.md](./when-fascicle-earns-its-place.md).

## The Standard Layout

```text
src/
  main.ts            the shell: input in, run() call, artifacts out, exit codes
  flow.ts            THE composition layer
  engine.ts          the only create_engine call site
  types.ts           zod schemas = the contracts between stages
  state.ts           scope keys and readers (only for raw scope/stash/use; chain needs none)
  messages.ts        format_* user-message builders, pure string assembly
  render.ts          render_* builders for output artifacts
  prompts/           *.md system prompts, one file per role
  stages/            make_*_step factories, one file per model role
  tools/             make_* Tool factories, limits.ts, index.ts
  services/          plain IO modules (git, db, http) that steps wrap
```

![A cutaway house with one room per module](./images/fuse-box-house.svg)

*The standard layout as a house: power enters at one fuse box where `create_engine` is called, and `flow.ts` is the window that shows the whole topology.*

Each module has one reason to exist and a strict import contract:

| Module | Owns | Must not contain |
| --- | --- | --- |
| `flow.ts` | topology, in Fascicle vocabulary | string building, IO, business logic, `as` casts |
| `engine.ts` | env to `create_engine`, provider selection | anything about the flow |
| `stages/` | one `model_step` factory per role, prompt loading | message formatting, result extraction |
| `prompts/` | static role instruction as markdown | code, dynamic content |
| `messages.ts` | user-message assembly from typed inputs | Fascicle imports |
| `types.ts` | zod schemas plus inferred types | logic |
| `state.ts` | stash key constants, typed readers (raw scope/stash/use only) | anything except keys and readers |
| `tools/` | `Tool` factories, shared safety, limits | prompt text, flow knowledge |
| `render.ts` | output artifacts (markdown, JSON reports) | model calls |
| `services/` | side-effecting domain IO | Fascicle imports |
| `main.ts` | argv/HTTP in, `run(...)`, adapters, disposal | composition |

The names matter less than the contracts. What kills legibility isn't calling the file `pipeline.ts` instead of `flow.ts`; it's a `format_reviewer_message` that's implemented inline in the flow, or a `model_call` that's hidden in a service.

## `flow.ts`

The shape to aim for inside this file is the three-layer one:
model boundaries as leaves, named arms composed around them, one `chain`
spine. [leaf-arm-spine.md](./leaf-arm-spine.md) is the decision guide for
that layering; [examples/newsroom/main.ts](../examples/newsroom/main.ts) is its
worked example.

Rules, in order of importance:

1. **Only Fascicle vocabulary and plugged-in names.** Every import is a stage factory, a `format_*` / `render_*` / `read_*` function, or a type. If you find yourself writing a template literal or an `await fetch` here, it belongs in a sibling.
2. **Export one builder**, `build_flow(engine, models, env): Step<In, Out>`. The engine and model choices arrive as arguments so the flow keeps its hands off `process.env` and tests can hand it a stub engine.
3. **Put the topology diagram in the file header, and let the flow draw it.** An ASCII tree that mirrors the code below it is the cheapest architecture doc you'll ever write, as long as it stays true. `describe.diagram` draws that tree from the flow itself, so the notes on each row belong in the code, as a `description` on the step or composer that they describe, and a test holds the header to the output. Adding a step without updating the header then fails the gate, where a hand-drawn diagram would have waited for a reviewer to notice.

   Build the flow for drawing in one small module, wired to stubs so that drawing it needs no credentials:

   ```ts
   // src/diagram.ts
   import { make_stub_engine } from 'fascicle/testing';
   import { build_flow } from './flow.js';
   import { STUB_ENV, STUB_MODELS } from './stubs.js';

   export const flow = () => build_flow(make_stub_engine([]), STUB_MODELS, STUB_ENV);
   ```

   The header test holds the header to that module's output, and `read_header_diagram` is yours to write, since only your app knows where its header starts and stops.

   ```ts
   it('the header diagram in flow.ts matches the flow', () => {
     expect(read_header_diagram('src/flow.ts')).toBe(describe.diagram(flow(), { prefix: ' * ' }));
   });
   ```

   The same module is what the `fascicle-diagram` command reads, and that command ships with the package. Add `"diagram": "fascicle-diagram src/diagram.ts"` to your scripts, and `pnpm diagram` prints what the code builds today whenever someone wants to look. `pnpm diagram --prefix ' * '` prints it ready to paste over a header that has gone stale.
4. **Recurring stage idiom**, where a stage is one `chain` binding and readers learn to see it as one unit.

   ```ts
   .step('suggestions', (s, ctx) =>
     ctx.call(reviewer, format_reviewer_message(s.pr)))
   ```

   Format from named bindings, call the model step, bind the typed payload. Nothing else. (Under raw `scope`/`stash`/`use` the same idiom is a three-step sequence: `use` to format, the model step, `stash` the result; `chain` collapses it.)

5. **Annotate the outer type of every named subflow** (`Step<In, Out>`). Heterogeneous `sequence` chains do not always infer end to end; explicit annotations catch mismatches at the boundary where they are introduced. If you are tempted to write `sequence([...]) as Step<In, Out>`, a step in the chain has the wrong type; fix that instead.
6. **The direct style, used honestly.** Occasionally wiring is data-dependent: a `map`'s inner step needs a value that only exists at runtime (a sandbox handle, a per-file root), or the control flow is genuinely dynamic. Then a named `step` body builds the sub-composition and invokes it with `ctx.call(inner, input)`, which keeps spans, abort, and error paths intact (never `inner.run(input, ctx)` directly, which bypasses the dispatcher and loses the span). When the arm that the body calls already exists before the body runs, declare it with `step(name, fn, { arm })`, the same describe-only arm that a chain binding takes, and `describe`, the diagram, and the trajectory's flow structure show the model boundary behind the body. An arm that the body builds at runtime can't be declared, and that's the remaining cost of the style. So give the step a name, keep the body small, and leave a comment saying why it could not be expressed statically. Unexplained buried control flow is the anti-pattern; the documented direct-style step is a first-class citizen.

## `engine.ts`

- **`create_engine` appears in exactly one file.** Everything else takes a ready-made `Engine`. This is the seam that makes provider swap a flag or an env change with no code, and tests trivial.
- Provider comes from a `--provider` flag first, then one env var (`FASCICLE_PROVIDER` or your own name) validated through a zod enum that names only the API providers, then an API-provider default. `claude_cli` is reachable only through the flag, so a shell that exports the env var can't move every run onto the CLI without a flag that says so. Models are threaded as data (a `FlowModels` record of role to model id), not read from env at call sites.
- **One source of truth for model defaults.** This bug keeps recurring. Defaults defined in `engine.ts`, redefined in `main.ts`, and env overrides that are parsed but never reach the flow. Define the role-to-model table once, resolve env overrides once, and pass the resolved record down.
- Dispose in `finally`, always: `try { await run(flow, input, opts) } finally { await engine.dispose() }`.

```ts
export const ProviderSchema = z.enum(['anthropic', 'openrouter', 'claude_cli']);
export type Provider = z.infer<typeof ProviderSchema>;
const EnvProviderSchema = z.enum(['anthropic', 'openrouter']);

// main.ts parses `--provider` through ProviderSchema and passes it in as `flag`.
export function resolve_provider(env: NodeJS.ProcessEnv, flag?: Provider): Provider {
  if (flag !== undefined) return flag;
  const from_env = env['FASCICLE_PROVIDER'];
  if (from_env === undefined || from_env === '') return 'openrouter';
  return EnvProviderSchema.parse(from_env);
}

export function create_app_engine(cfg: AppEngineConfig): Engine {
  if (cfg.provider === 'claude_cli') {
    return create_engine({ providers: { claude_cli: { auth_mode: 'oauth' } } });
  }
  if (cfg.provider === 'openrouter') {
    return create_engine({ providers: { openrouter: { api_key: cfg.api_key, transport: 'native' } } });
  }
  return create_engine({ providers: { anthropic: { api_key: cfg.api_key } } });
}
```

## `prompts/`: Markdown, Not String Literals

System prompts are contract artifacts, not incidental strings. Keep them as markdown files, one per role, with frontmatter:

```markdown
---
name: reviewer
description: Reviews a PR diff and emits structured suggestions
model: claude-sonnet-5-5
---

You are a senior code reviewer. Review the diff for clarity, correctness,
and complexity. Do not propose stylistic preferences or speculative refactors.
Cap your output at 10 suggestions.
```

Why files instead of `const REVIEWER_SYSTEM = \`...\``:

- A prompt diff in review is a prompt diff, not a code diff with noise. Changing a prompt *is* changing the agent's spec; it deserves the same review weight, and a `.md` diff renders cleanly.
- Non-engineers (and future you) can read and edit the role definition without parsing template-literal escapes.
- The frontmatter gives each role a home for per-role model and sampling defaults, next to the words they modify.

Two loading mechanisms, by weight:

**Simple agents: `define_agent`.** When an agent is a prompt plus an output schema, Fascicle already does the whole job. The markdown body becomes the prompt (with `{{key}}` substitution against string fields of the input), or the system prompt when you supply `build_prompt`. Thread the role's model and repair budget as config; frontmatter `model` / `temperature` are the role defaults when the app threads nothing:

```ts
import { define_agent } from 'fascicle/agents';

const reviewer = define_agent({
  md_path: new URL('../prompts/reviewer.md', import.meta.url),
  schema: reviewer_output_schema,
  engine,
  model: models.reviewer,
  schema_repair_attempts: 2,
  build_prompt: (input: ReviewerInput) => format_reviewer_message(input),
});
```

**Stage factories: load the body as `system`.** When the role needs options that `define_agent` does not expose (`tools`, `provider_options`, `max_steps`), keep the stage factory and load the markdown at factory time. A minimal loader is about a dozen lines (split on the closing `---`, parse `key: value` pairs); write it once in `prompts/load.ts`. Return `model_step` so the stage's output is the validated payload itself; drop to `model_call` only when the caller needs the `GenerateResult` envelope (usage, cost, tool calls, finish reason).

```ts
export function make_reviewer_step(
  engine: Engine,
  model: string,
): Step<string, ReviewerOutput> {
  const prompt = load_prompt(new URL('../prompts/reviewer.md', import.meta.url));
  return model_step({
    engine,
    model,
    system: prompt.body,
    schema: reviewer_output_schema,
    schema_repair_attempts: 2,
    id: 'reviewer_call',
  });
}
```

Model precedence is the same in both mechanisms: an explicitly threaded model (the factory argument here, `config.model` in `define_agent`) wins over frontmatter `model`, which stays the role default when the app threads nothing; the engine default is the last resort. Anything else re-creates the parsed-but-never-applied env override from anti-pattern 4.

Rules that keep this honest:

- **Static instruction in markdown; dynamic assembly in code.** The `.md` file holds the role, constraints, and output-format contract. Everything computed per call (the diff, prior feedback, iteration numbers) is assembled by a `format_*` function in `messages.ts` and sent as the user message. Do not interpolate runtime data into the system prompt.
- **Resolve paths with `new URL('...', import.meta.url)`**, never by walking parent directories. It works identically from `src/` under tsx and from `dist/` after build, provided your build copies `prompts/` alongside the output (add it to the package `files` list).
- **Give the first line of each prompt a stable role id** (`myapp/reviewer` or the frontmatter `name`). Stub engines route canned responses on it (see Testing), and trajectory readers orient by it.

## `stages/`: One Factory per Model Role

A stage file is exactly two things: the prompt wiring and a factory.

```ts
export function make_builder_step(
  engine: Engine,
  model: string,
  worktree_root: string,
  provider: Provider,
): Step<string, Handoff> { ... }
```

The returned type, `Step<string, Handoff>`, is the integration contract, and it is the whole point of the layer. (Return `Step<string, GenerateResult<Handoff>>` from `model_call` instead when the flow needs usage, cost, or tool calls.) Behind that signature you can swap, without touching `flow.ts` or any other stage:

- a one-shot `model_step({ schema })` for a tool loop with `tools: make_builder_tools(root)` and `max_steps`
- provider dispatch: under `claude_cli` pass no tools and set `provider_options.claude_cli.allowed_tools` (the CLI brings its own); under API providers pass explicit worktree-scoped `Tool`s
- a different model, a retry wrapper, a `fallback` to a second provider
- the mechanism itself: `model_step` for `define_agent`, or the reverse

No formatting, no extraction, no flow knowledge. If a stage file imports `messages.ts`, the layering has broken.

## `types.ts`: Schemas Are the Contracts

- **One zod schema per model boundary**, with `export type X = z.infer<typeof x_schema>` beside it. Pass the schema to `model_step({ schema })` and let the engine validate and repair; downstream code receives the validated value fully typed (or reads `r.content` when a `model_call` envelope is in play) and never parses model output itself.
- **Discriminated unions for verdicts and results** (`z.discriminatedUnion('kind', [...])` for model output, hand-written unions for app results that never cross a model boundary). Degraded outcomes are data (`{ kind: 'did_not_converge' }`), not exceptions; the shell maps them to messages and exit codes.
- **Keep prompt and schema from drifting apart.** The failure mode that turns up everywhere: output rules stated in the system prompt, restated in `.describe()` on schema fields, restated again in an auditor prompt, and now three copies to keep in sync. Pick one home per rule. Field-level constraints (length caps, enums, "empty when approved") belong in `.describe()` on the schema, which travels with the JSON schema the model sees. The prompt states the role and the one-line output contract ("respond with only the JSON object") and does not enumerate fields.
- Zod is for the boundaries that the model or the outside world crosses: model output, tool inputs, env/config, stdin. Internal row and record types do not need runtime validation.

## `state.ts`: Quarantine the Casts (Raw Scope State Only)

`chain` threads a typed record and needs none of this file: binding names and view types are inferred, so most apps should not have a `state.ts` at all. It exists for flows that use raw `scope` / `stash` / `use` directly, for the state shapes that `chain` does not express (writes from deep inside a subtree, state shared across sibling compositions).

Raw scope state is keyed by string and holds `unknown`; something has to cast. Concentrate all of it here:

```ts
export const K = { PR: 'pr', SUGGESTIONS: 'suggestions', SPEC: 'spec' } as const;

export function read_pr(state: { [k: string]: unknown }): PRContext {
  return state[K.PR] as PRContext;
}
```

The `read_*` helpers are the only place `as` appears on scope state. `flow.ts` writes `use([K.PR, K.SPEC], (s) => format_builder_message(read_pr(s), read_spec(s)))` and stays clean. Nothing enforces that `stash(K.PR, ...)` stored what `read_pr` claims, so keep keys and readers adjacent in this one file where a mismatch is visible in one screenful.

Match your reader's parameter type to how the state arrives, which differs by call site:

- **`use([...], fn)`** hands `fn` a plain object projection of just the requested keys, so readers take `{ [k: string]: unknown }` and index it. Keys that are absent from state project as `undefined`, so a reader for an optional value should return `T | undefined` rather than assert.
- **`ctx.state` inside a `step` body** is the live `ReadonlyMap<string, unknown>`, so a reader for that call site takes `ReadonlyMap<string, unknown>` and uses `.get(key)`. Prefer `use` where you can: the projection is what makes the flow's data dependencies visible in `flow.ts` instead of buried in a step body.

## `tools/`: Capability Factories

- One file per tool, exporting `make_<name>(root: string): Tool` (or a context object) so every tool closes over its confinement root instead of trusting the model's paths.
- Declare a zod `input_schema` and **build the tool with `define_tool`**: `define_tool({ name: 'read_file', input_schema: read_file_input, execute: async (input) => ... })`. It reads the input's type from the schema, and the engine validates every call against that schema before `execute` runs (a call that fails goes back to the model as a tool error), so `execute` gets a typed value and never parses its own input. What comes back is a plain `Tool`, so the factory's return type and the aggregator's array take it without a cast. It's also the one value import from `fascicle` that a tool file needs, and Rule 3 below lets it through.
- Centralize limits (`MAX_FILE_BYTES`, timeouts, output caps) in `limits.ts` and interpolate them into tool descriptions, so the prompt text cannot drift from the enforcement.
- Shared safety in one place: a `resolve_within(root, path)` confinement check that every path-taking tool calls, symlink refusal, argv-array-only shell with an allowlist.
- **Error doctrine.** Mistakes that the model can correct (a failed edit match, a nonzero exit, a blocked URL) are *returned* as results for the model to read, pairing with `tool_error_policy: 'feed_back'`. Tools `throw` only on harness faults (containment violation, cap breach). Tools that must terminate a loop deterministically use `ends_turn: true`.
- An aggregator, `make_builder_tools(root): ReadonlyArray<Tool>`, is what stages import, and role-scoped surfaces (builder gets write tools, reviewer read-only) live here, not in the flow.

## `main.ts`: The Shell

- Parses input, resolves config, builds the engine, calls `run(flow, input, options)` once, and turns the result into artifacts, side effects, and an exit code. All external side effects (posting comments, pushing branches) happen *after* `run` returns, keyed off the typed result, so the flow stays replayable.
- Suspend-bearing apps drive the run with `run.until_suspended` and persist what they need to resume after a restart (the original input, the suspend id). The `resume` closure on the outcome lives in memory and cannot outlive the process, so a run that has to wait across restarts starts its flow through `durable` with a store, which keeps that state for you (see [durable-runs.md](./durable-runs.md)).
- Adapters are injected here and only here, as `trajectory: filesystem_logger(...)` and `checkpoint_store: filesystem_store(...)`. Steps don't construct their own logging.
- Pass `install_signal_handlers: false` everywhere except the one top-level run that should own Ctrl-C.
- Map Fascicle's typed errors to exit codes in one small module, discriminating on error kind, and default the unknown case explicitly.

## Testing: Stub the Engine, Not the Flow

The `Engine` type is a small interface, and `fascicle/testing` ships the doubles that an app needs, so a test runs the *real* flow through the *real* `run()` with zero network and no mocking framework:

```ts
import { make_stub_engine, make_capture_engine } from 'fascicle/testing';

const engine = make_stub_engine([
  { prefix: 'myapp/reviewer', content: { findings: [], summary: 'clean' } },
  { prefix: 'myapp/planner', content: { steps: ['ship it'] } },
]);

const { engine: capture, calls } = make_capture_engine();
// ...run a stage against `capture`, then assert on calls[0].tools, .system, ...
```

`make_stub_engine(canned, options?)` answers each call with the first entry whose `prefix` the system prompt starts with (an empty-string prefix matches everything, the single-role case) and throws on an unmatched system; `options` sets the reported usage numbers and model id. `make_capture_engine(options?)` records every call's `GenerateOptions` into the live `calls` array and answers with a canned result. Responses that must vary per call are covered too: a canned `content` may be a function of the call and its per-route index, and `make_script_engine(responses)` plays a strict call-order queue (tool calls, finish reasons, and thrown errors included). `engine_from_generate` wraps a bare `generate` into a full `Engine` when you do need to hand-roll one. Three more helpers cover the harder cases. `make_loop_engine` plays a script under the engine's own tool loop, so your tools really run and every request the model was sent is kept. `assert_prefix_stable` checks that those requests only ever append, so a provider's prompt cache can hold. `checkpoint_store_conformance` proves a store you wrote keeps the `CheckpointStore` contract. The full guide is [testing.md](./testing.md).

Three details that make this pattern pay:

1. **Route canned responses by the prompt's stable first line** (or the `model_call` id). No mocking framework, and the routing key is the same one humans use to orient in trajectories.
2. **Validate canned content through your own schema** (`make_stub_engine` runs every canned response through the call's schema). Fixtures then cannot drift from the contracts; a schema change breaks the test that ships stale data.
3. Because stages keep the `Step<In, Out>` contract from `model_step` (the `GenerateResult` envelope appears only where `model_call` is deliberate), integration tests of `flow.ts` cover the topology (branching, looping, convergence) end to end, while stage internals (provider dispatch, tool surfaces) get their own focused tests with a capture engine.

Gate live tests on key presence (`describe.skipIf(!process.env.ANTHROPIC_API_KEY)`) and keep them few: one smoke per provider path.

## Naming Conventions

Match Fascicle's own surface: `snake_case` for values and functions, `PascalCase` for types only. The uniform seam matters; half camelCase apps end up writing translation shims at every Fascicle boundary.

| Prefix / shape | Meaning |
| --- | --- |
| `make_<x>` | factory returning a leaf value: a `model_step`, a `Tool`, a stub engine |
| `build_<x>` | factory returning a composition: `build_flow`, `build_review_loop` |
| `format_<x>` | pure user-message builder in `messages.ts` |
| `render_<x>` | pure output-artifact builder in `render.ts` |
| `read_<x>` | scope-state reader in `state.ts` |
| `<x>_schema` | zod schema; inferred type `X` beside it |
| `K` | the stash-key const object |
| step ids | `snake_case` verbs (`extract_suggestions`), or `<flow>_<leaf>` in larger apps. An id is identity and has to be a valid identifier, so a reader-facing label goes in `meta.name` beside it |

## Anti-Patterns

Each of these was observed in the wild; the fix is in parentheses.

1. **Fascicle calls scattered through business logic.** The topology becomes unreadable and unswappable (gather into one composition layer, or drop to tier 1 and hide Fascicle behind a port).
2. **Control flow smuggled through step bodies.** An undocumented `if` / `for` / try-fallback inside an anonymous `step`, whose children are invoked by a bare `.run()`, is invisible to trajectories and to `describe`. The test: would another pipeline want to compose around this decision? If yes, lift it to `branch` / `loop` / `fallback`. If the control flow is genuinely dynamic, the direct style is legitimate: a named step body with `ctx.call` keeps the trajectory honest (see flow.ts rule 6); what stays an anti-pattern is doing it namelessly, bypassing `ctx.call`, or leaving no comment on why it could not be static.
3. **Composition theater.** Single-step "flows" whose only contribution is a span name, or combinator chains around a linear two-call sequence that force unions and mutable closures through the data channel (collapse to a step, or to plain code behind a port).
4. **Two sources of truth for model defaults**, and env overrides that are parsed but never reach the flow (one role-to-model table, resolved once, passed as data).
5. **Output rules stated in three places**: system prompt, `.describe()`, auditor prompt (one home per rule; schema for field constraints, prompt for the role).
6. **Mutable closures smuggled through the graph** (`let stopped = false` captured by three steps). Loop carry-state and accretion result types (`ViewsResult = ClusterResult & {...}`) express the same thing inside the type system.
7. **Stringly-typed cross-module contracts**: matching on `err.message === 'Retries exhausted'`, duck-typing a provider-reported blob (typed error kinds and typed accessors; if Fascicle does not export the shape you need, request the export rather than mirroring internals that will drift).
8. **Capability built ahead of adoption**: exported atoms, adapters, and retry policies that no production path calls. Dead abstraction reads as load-bearing and taxes every refactor (build the layer when the second caller arrives).
9. **Anonymous steps in checkpointed or observed flows.** `checkpoint` rejects them at construction, and unnamed spans make trajectories unreadable (name every step you might resume or watch).
10. **Version-coupled workarounds without an exit condition.** When you must work around a substrate bug, write the workaround where it lives, cite the version, and state what change lets you delete it.
11. **Envelope leakage.** An arm that returns `{ winner, scores }` or another result envelope, so every downstream caller unwraps it again (move the unwrap into the composite with `project`).
12. **Ambient state where bindings would do.** Reaching for `scope`/`stash`/`use` string keys for shapes that `chain` bindings already express (use `chain`; the raw trio is the advanced tier, see [advanced-composition.md](./advanced-composition.md)).

## Enforce It with Rules

Conventions decay, and machine-checked conventions don't. The codebases that stayed clean all enforce the blueprint with [ast-grep](https://ast-grep.github.io/) rules in CI. Working, tested copies of the three rules below live in [`examples/pr-improve/rules/`](../examples/pr-improve/rules/), wired through [`examples/pr-improve/sgconfig.yml`](../examples/pr-improve/sgconfig.yml) and runnable with `pnpm --filter ./examples/pr-improve check:rules`. Copy that directory into your own app as a starting point.

Rule 1 is [`create-engine-only-in-engine.yml`](../examples/pr-improve/rules/create-engine-only-in-engine.yml), the one-engine-factory seam.

```yaml
id: create-engine-only-in-engine
message: "create_engine may be called in exactly one file: src/engine.ts."
severity: error
language: typescript
files:
  - src/**/*.ts
ignores:
  - src/**/__tests__/**
  - src/engine.ts
rule:
  pattern: create_engine($$$)
```

Rule 2 is [`flow-no-imperative-loops.yml`](../examples/pr-improve/rules/flow-no-imperative-loops.yml). Iteration in the composition layer goes through `loop()`/`map()`.

```yaml
id: flow-no-imperative-loops
message: "The composition layer expresses iteration with loop()/map(), not for/while/do."
severity: error
language: typescript
files:
  - src/flow.ts
rule:
  any:
    - kind: for_statement
    - kind: for_in_statement
    - kind: while_statement
    - kind: do_statement
```

Rule 3 is [`fascicle-value-imports-confined.yml`](../examples/pr-improve/rules/fascicle-value-imports-confined.yml). Value imports from `fascicle` are allowed only in `engine.ts` (`create_engine`), `flow.ts` (composition), `main.ts` (`run`), and `stages/**` (`model_step` / `model_call`); everywhere else, `import type` stays free. The brace/default/namespace patterns match value imports without matching `import type { ... }`, so business logic files that need only Fascicle types are untouched. A tool factory's one value import is `define_tool`, which hands back the spec it's given with a wider type and composes nothing, so the `not` clause lets `import { define_tool } from 'fascicle'` through when it's an import statement of its own, with the types in a separate `import type`; an import that names anything else beside it is still caught. If your app uses subpath imports (`fascicle/adapters`, `fascicle/mcp`), widen the `$PATH` regex to `^fascicle(/|$)` and add `main.ts` / `tools/**` to the ignore list as appropriate.

```yaml
id: fascicle-value-imports-confined
severity: error
language: typescript
files:
  - src/**/*.ts
ignores:
  - src/**/__tests__/**
  - src/engine.ts
  - src/flow.ts
  - src/main.ts
  - src/stages/**/*.ts
rule:
  all:
    - any:
        - pattern: import { $$$ } from '$PATH'
        - pattern: import { $$$ } from "$PATH"
        - pattern: import $NAME from '$PATH'
        - pattern: import $NAME from "$PATH"
        - pattern: import * as $NAME from '$PATH'
        - pattern: import * as $NAME from "$PATH"
    - not:
        any:
          - pattern: import { define_tool } from 'fascicle'
          - pattern: import { define_tool } from "fascicle"
constraints:
  PATH:
    regex: '^fascicle(/|$)'
```

Add a rule per boundary you care about; each is a few lines and turns an architecture review comment into a build failure.

## Checklist

Before calling an agent app done:

- [ ] One composition layer exists and contains only Fascicle vocabulary; the header diagram matches the code.
- [ ] `create_engine` appears in exactly one file, the provider comes from `--provider`, then one env var whose enum names only API providers, then an API-provider default, `claude_cli` runs only behind the flag, and disposal is in `finally`.
- [ ] Every model boundary has a zod schema in `types.ts`; stages return `Step<In, Out>` from `model_step` (or the `GenerateResult` envelope from `model_call` where the flow needs usage or tool calls).
- [ ] System prompts are markdown files with frontmatter; dynamic content is assembled in `messages.ts`.
- [ ] Named state goes through `chain`; any raw scope-state casts live only in `state.ts` readers.
- [ ] Tools are built with `define_tool` and parse no input of their own, share one confinement helper, and centralize limits.
- [ ] The flow runs end to end against a stub engine that validates fixtures through the real schemas.
- [ ] Adapters are injected only at `run(...)`; side effects happen after `run` returns.
- [ ] The boundaries are enforced by lint rules, not memory.

## Further Reading

- [writing-a-harness.md](./writing-a-harness.md) for the runnable-program mechanics around the flow
- [composition.md](./composition.md) for the full primitive surface
- [cookbook.md](./cookbook.md) for worked composition patterns
- [`examples/pr-improve/`](../examples/pr-improve/) for the canonical tier-3 reference, and [`examples/pr-improve/docs/architecture.md`](../examples/pr-improve/docs/architecture.md) for its rationale
- [`examples/change-triage/`](../examples/change-triage/) for the deterministic + model hybrid (detectors, a score floor, a privacy screen), and [`examples/docs-concierge/`](../examples/docs-concierge/) for model-proposes-code-decides gating with a `define_agent` stage; both are translations of production consumers into blueprint form
