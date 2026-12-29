# Fascicle

![Mushrooms growing from a shared mycelium network](./mycelium.svg)

*Every part you compose is a `Step<i, o>`, and the threads that join them are compositions.*

Fascicle is a TypeScript library for building AI agents out of three kinds of parts: calls to a language model, calls to tools, and plain functions that you write. Each part is a `Step<i, o>`, which is a value that takes an input of type `i` and gives back an output of type `o`. You wire steps together with 23 small building blocks (`sequence`, `parallel`, `chain`, `branch`, `retry`, `loop`, `ensemble_step`, `checkpoint`, and the rest), and then you run the result.

Every model call goes through one function, `generate`, and it talks to eight providers: Anthropic, OpenAI, Google, OpenRouter, AWS Bedrock, Ollama, LM Studio, and `claude_cli`, which drives the Claude Code CLI as a child process. Moving a call to another provider means changing its `provider` and `model`, not rewriting the flow.

A flow is an ordinary value. You can keep it in a variable, pass it to a function, run it in a test against a fake model, and print its shape, because nothing about it lives inside a framework. Fascicle doesn't run your code inside a lifecycle of its own, it keeps no global state for a step to reach into, and it asks for no decorators. The parts that touch the outside world (a log of what happened, or a store for saved progress) are handed to each run when you start it.

## Install

```bash
pnpm add fascicle
```

Fascicle needs Node 24 or later, and it's ESM-only, which means you load it with `import` and not `require`. `ai`, `zod`, and every provider SDK are optional peers. Your package manager won't install them for you, and Fascicle loads only the ones that you use. With `fascicle` alone you can build and run a flow on a native transport, which is the default for `anthropic`, `openrouter`, `ollama`, and `lmstudio`, or on `claude_cli`, with no AI SDK package and no schema library installed at all. A schema can come from any library that follows [Standard Schema](https://standardschema.dev) (zod, ArkType, Valibot, or whichever one you already use). [docs/providers.md](./docs/providers.md) has the details.

No API key on hand? Several of the examples run with no key at all. [examples/hello/main.ts](./examples/hello/main.ts), [examples/suspend-resume/main.ts](./examples/suspend-resume/main.ts), and [examples/viewer-demo/main.ts](./examples/viewer-demo/main.ts) use no engine, and [examples/newsroom/main.ts](./examples/newsroom/main.ts) runs the whole vocabulary against the stub engine that ships in `fascicle/testing`.

## A 60-second tour

A step is a named function, and `sequence` runs steps one after another, passing each one's output to the next:

<!-- snippet: check -->
```typescript
import { run, sequence, step } from 'fascicle';

const flow = sequence([
  step('add', (n: number) => n + 1),
  step('double', (n: number) => n * 2),
]);

console.log(await run(flow, 1)); // 4
```

Save it as `flow.ts`, check that your `package.json` says `"type": "module"`, and run it:

```bash
node flow.ts
```

It prints `4`. Node 24 runs a TypeScript file as it is, so you don't need a build step or any other tool.

A model call is a step too. `create_engine` sets up the providers once, and `model_step` turns one call into a step that you can drop into the sequence:

<!-- snippet: check -->
```typescript
import { create_engine, model_step, run, sequence, step } from 'fascicle';

const engine = create_engine({
  providers: {
    anthropic: { api_key: process.env.ANTHROPIC_API_KEY! },
  },
});

const flow = sequence([
  step('brief', (topic: string) => `Write a 2-sentence brief on: ${topic}`),
  model_step({ engine, model: 'claude-sonnet-5-5', system: 'No preamble.' }),
]);

try {
  console.log(await run(flow, 'Rust ownership'));
} finally {
  await engine.dispose();
}
```

The `anthropic` provider sends plain HTTP requests straight to Anthropic's Messages API by default, so you have nothing to install beyond `fascicle`. Set `transport: 'ai_sdk'` and the engine goes through Vercel's AI SDK instead, which needs `pnpm add ai @ai-sdk/anthropic`.

`model_step` hands the next step the model's answer, which is a `string`, or the checked value when you set a `schema`. Use it when the answer is all you want, and your flow keeps reading as step, step, model step, step. Use `model_call` when you also want to know what the call cost. It takes the same config and returns the whole `GenerateResult`, which holds the token counts, the cost, the tool calls, and the reason that the model stopped, and its optional `project` picks out the part you need. Both of them pass along the run's cancel signal (`ctx.abort`), its event log (`ctx.trajectory`), and the text that streams in as the model writes it.

![A stagecoach on a straight road, above a rider who wanders](./docs/images/coachman.svg)

*One plan, run two ways. When your code holds the reins the model works inside each step and the route is the same on every run, because determinism is the default and the model is the exception.*

## What's in the box

**Composition primitives.** Every composer takes `Step<i, o>` and returns `Step<i, o>`. So anything that fits a step also fits any composition of steps. The everyday surface is small, and most flows are built from these nine alone:

| Primitive | Shape |
| --- | --- |
| `step` | lift a plain function into `Step<i, o>` |
| `sequence` | run A then B then C, threading the value |
| `parallel` | run a named map of steps concurrently |
| `branch` | route on a predicate of the input |
| `map` | run a step per array element, optional concurrency cap |
| `pipe` | post-process an inner step's output with a plain function |
| `retry` | re-run on failure with exponential backoff |
| `model_step` | the model's answer as a step (`model_call` projected to its content) |
| `chain` | named steps over a typed record: `.step` binds, `.stage` concludes a phase, `.output` projects |

The remaining primitives are specialized composers with the same contract, so they drop into any flow when the task calls for them: control flow (`loop`, `fallback`, `timeout`, `compose`), multi-model orchestration (`adversarial`, `ensemble_step`, `consensus`), and durability (`checkpoint`, `suspend`, `gate`). Behind those sits an advanced tier, which holds the pick-best variants `ensemble` and `tournament`, the raw named-state primitives `scope`, `stash`, and `use` that `chain` is built on, and the self-improvement pair `improve` and `learn`. [docs/advanced-composition.md](./docs/advanced-composition.md) covers them, and it pairs each one with the everyday primitive to try first. One-liners for all of them live in [docs/composition.md](./docs/composition.md), full shapes in [docs/api-reference.md](./docs/api-reference.md), and [docs/leaf-arm-spine.md](./docs/leaf-arm-spine.md) is the decision guide for which layer each belongs to.

Beside them sit `run`, `run.stream`, and `describe`, which runs a flow, streams its events, and prints its shape. Inside a step's body, `ctx.call(step, input)` runs another step and keeps its spans, its cancel signal, and its errors intact. It's the direct way to do what a composer does, for control flow that's too dynamic to declare up front.

**AI engine.** `create_engine(config)` returns one `generate` function that works across eight providers. A call names two things. `model` is the provider's own id for the model, which the engine sends exactly as you wrote it (`claude-opus-5-5`, `gpt-4o`, `anthropic/claude-sonnet-5.5`), and `provider` names the service that carries the call (`anthropic`, `bedrock`, `openrouter`, `claude_cli`, and so on). To move a call to another service, change `provider`. Reasoning effort (`'none'` through `'max'`) is translated per provider. Cost estimation uses a pricing table with per-engine overrides.

The engine doesn't depend on any one vendor's SDK. Each provider plugs in through an adapter, and an adapter is one of three kinds. Which kind you get decides what you install and who runs the tool loop:

| Kind | What it does | Pick it when |
| --- | --- | --- |
| `ai_sdk` | goes through Vercel's AI SDK, so it needs `ai` plus the provider's own SDK package, and it's the default for `openai`, `google`, and `bedrock` | you already use the AI SDK, or you want `google` or `bedrock`, which run only this way |
| `native` | sends plain HTTP with no AI SDK in the path and nothing to install, for `anthropic` (the Messages API), `openai`, `openrouter`, and `lmstudio` (one shared Chat Completions core), and `ollama` (its own `/api/chat`), and it's the default for all of them but `openai` | you want the fewest packages, or you're running a local model |
| `claude_cli` | runs the Claude Code CLI as a child process and hands it the whole call | you want to use the Claude subscription that Claude Code is logged in to, or Claude Code's own tools |

The first two kinds share the engine's tool loop, its retries, and its schema repair, and the third leaves all of that to Claude Code. Every kind returns the same result shape, with usage, cost, and trajectory events. `custom_providers` registers an adapter of your own, of any kind, without a change to Fascicle, and `openai_compatible` makes one for any server that speaks OpenAI's Chat Completions, such as vLLM or a gateway. [docs/providers.md](./docs/providers.md) has the details for each provider.

**Adapters injected per run.** Trajectory loggers and checkpoint stores ship under the `fascicle/adapters` subpath:

```typescript
import { filesystem_logger, filesystem_store } from 'fascicle/adapters';

await run(flow, input, {
  trajectory: filesystem_logger({ output_path: '.trajectory.jsonl' }),
  checkpoint_store: filesystem_store({ root_dir: '.checkpoints' }),
});
```

`filesystem_logger` writes synchronously, so each event blocks the event loop for a moment. That's fine for dev tools and short runs, and [docs/concepts.md](./docs/concepts.md#adapter-limits) says what to weigh before you put it in a long-running server. The runner tracks which span each event belongs to, so the tree of spans stays correct when `parallel` or `map` runs steps at the same time. The `TrajectoryLogger` and `CheckpointStore` contracts (exported from `fascicle`) are tiny, so you can write your own to push events to Honeycomb, S3, or wherever you like.

`run.stream(flow, input)` returns `{ events, result }`, so you can watch a run as it goes. `run.until_suspended(flow, input)` runs a flow that waits on a person. When it reaches a `suspend` gate, it hands you a typed outcome with a `resume` function instead of throwing.

**Durable runs.** A durable run is one that Fascicle keeps in a store, so it can stop at a gate, wait for hours or days, and carry on in a fresh process when the answer arrives. That's what you want when the answer comes from a webhook, a person, or a timer, and the process that started the run is long gone by then. `durable({ store })` gives you `start` and `resume`, and either one tells you whether the run is `done`, `suspended` at a gate, or `busy` in another process:

<!-- snippet: check -->
```typescript
import { durable, sequence, step, suspend } from 'fascicle';
import { sqlite_store } from 'fascicle/adapters';
import { z } from 'zod';

const publish = sequence([
  step('draft', (topic: string) => `A post about ${topic}`),
  suspend({
    id: 'approve',
    on: (draft: string) => console.log(`Waiting for approval: ${draft}`),
    resume_schema: z.object({ ok: z.boolean() }),
    combine: (draft: string, decision) => (decision.ok ? `Published: ${draft}` : 'Dropped'),
  }),
]);

const runs = durable({ store: sqlite_store({ path: 'runs.db' }) });

// The run stops at the gate, and its state goes into runs.db.
await runs.start('post-42', publish, 'durable runs');

// Later, maybe in another process, the answer arrives and the run finishes.
const outcome = await runs.resume('post-42', publish, { approve: { ok: true } });
console.log(outcome.kind); // 'done'
```

A lease lets a worker take over when the first one stalls. The run records which checkpoint values it kept, so a worker that wakes up late can't replace the draft someone approved. What happens if the worker posted a comment and died before it could save the receipt? The next one might post it again. The [durable example](./examples/durable-runs/main.ts) shows how to give the service the same operation key on both attempts.

| What the run keeps | What happens on replay |
| --- | --- |
| Run record | A conditional write only replaces the version the worker read. |
| Checkpoint | A hit saves the work. A crash before the save can repeat it. |
| Approval | A durable `gate` serves the exact result it showed or fails. With `suspend` you reproduce the input. |
| Event | The first accepted answer wins. A duplicate can drive a failed run again. |
| External effect | Plan for at-least-once execution. Ask the receiving service to recognize the operation key. |

Read the [upgrade instructions](./docs/durable-runs.md#upgrading-the-run-store) before you deploy a new driver over existing runs.

Four stores in `fascicle/adapters` can hold a durable run, and which one you want depends on where your events land:

| Store | Holds runs | Use it for |
| --- | --- | --- |
| `memory_store` | for as long as the process lives | tests, and a server whose runs may end when it does |
| `filesystem_store` | in a directory, between the processes of one machine | one machine, with a plain directory you can read |
| `sqlite_store` | in one SQLite file, between the processes of one machine | one machine, on Node's built-in `node:sqlite` |
| `object_store` | in a bucket, through a small client that you write over your S3 SDK | a fleet, where any instance may get the next event |

[docs/durable-runs.md](./docs/durable-runs.md) covers the driver, the stores, and what to do when the flow changes while a run waits.

**Stub engines for tests.** The `fascicle/testing` subpath ships fake engines that stand in for a real model. `make_stub_engine` picks a canned response by the first line of the system prompt and checks it against the call's own schema, and `make_capture_engine` records every request so that a test can assert on it. Your tests run the real flow through the real `run()`, with no network and no mocking framework:

```typescript
import { make_stub_engine } from 'fascicle/testing';

const engine = make_stub_engine([
  { prefix: 'myapp/reviewer', content: { findings: [], summary: 'clean' } },
]);
```

**Markdown-defined agents.** When an agent is just a prompt plus an output schema, `define_agent` (the `fascicle/agents` subpath) folds a markdown file (frontmatter `name` / `model` / `temperature`, with the body as the prompt) and a zod schema into a `Step<i, o>`:

<!-- snippet: check -->
```typescript
import { z } from 'zod';
import { create_engine } from 'fascicle';
import { define_agent } from 'fascicle/agents';

const engine = create_engine({ providers: { claude_cli: { auth_mode: 'oauth' } } });

const reviewer = define_agent({
  md_path: new URL('./prompts/reviewer.md', import.meta.url),
  schema: z.object({ findings: z.array(z.string()), summary: z.string() }),
  engine,
});
```

This is the shape that the [blueprint](./docs/blueprint.md) recommends for a simple agent with one prompt. The reference agents built on it (reviewer, documenter, and researcher) live in [examples/agents/](./examples/agents/).

**MCP bridge.** The `fascicle/mcp` subpath connects flows to the Model Context Protocol both ways. `mcp_client` turns the tools of an MCP server into plain `Tool[]` that a model call can use, and `serve_flow` offers a flow as an MCP tool to hosts like Claude Desktop or Cursor. The client can put a server's tools behind your approval, sign in to a server that wants a token, read and watch the resources that a server publishes, and answer a server's sampling requests from your engine. It's a thin layer over the `Tool` and `run` contracts that you already have, and `@modelcontextprotocol/sdk` is an optional peer that you install only when you use it.

<!-- snippet: check -->
```typescript
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { step } from 'fascicle';
import { mcp_client, serve_flow } from 'fascicle/mcp';

// Consume an external MCP server's tools inside a flow.
const remote = await mcp_client({ transport: 'stdio', command: 'my-mcp-server' });
console.log(remote.tools.map((t) => t.name));
await remote.close();

// Expose a composed flow as an MCP tool on your own server.
const server = new McpServer({ name: 'my-app', version: '1.0.0' });
serve_flow({
  server,
  flow: step('greet', (input: { name: string }) => `Hello, ${input.name}!`),
  name: 'greet',
  description: 'Greet a person by name.',
  input_schema: z.object({ name: z.string() }),
});
```

**Editor agents over ACP.** The `fascicle/acp` subpath serves a flow as an [Agent Client Protocol](https://agentclientprotocol.com) agent, so you can talk to it in Zed's agent panel beside Claude Code, Codex, and Gemini CLI. Each prompt the user sends runs the flow, and the answer streams back into the thread as the model writes it. `@agentclientprotocol/sdk` is an optional peer, just as the MCP SDK is, and [docs/acp.md](./docs/acp.md) covers the rest.

<!-- snippet: check -->
```typescript
import { create_engine, model_step } from 'fascicle';
import { serve_acp } from 'fascicle/acp';

const engine = create_engine({
  providers: { openrouter: { api_key: process.env['OPENROUTER_API_KEY'] ?? '', transport: 'native' } },
});

await serve_acp({
  name: 'my-agent',
  flow: model_step({ engine, model: 'anthropic/claude-sonnet-5.5', system: 'Answer briefly.' }),
  engine,
});
```

**Network agents over A2A.** The `fascicle/a2a` subpath serves a flow as an [Agent2Agent](https://a2a-protocol.org) agent over HTTP, so agents that were built on other frameworks can hand it work, and `a2a_step` calls a remote agent from inside a flow. Every A2A task is a durable run, so a task that stops to ask its client a question waits in a store and outlives the process. `@a2a-js/sdk` is an optional peer, and [docs/a2a.md](./docs/a2a.md) covers the rest.

<!-- snippet: check -->
```typescript
import { create_engine, model_step } from 'fascicle';
import { serve_a2a } from 'fascicle/a2a';

const engine = create_engine({
  providers: { openrouter: { api_key: process.env['OPENROUTER_API_KEY'] ?? '', transport: 'native' } },
});

await serve_a2a({
  flow: model_step({ engine, model: 'anthropic/claude-sonnet-5.5', system: 'Answer briefly.' }),
  card: {
    name: 'my-agent',
    description: 'Answers questions, briefly.',
    url: 'http://127.0.0.1:41241/',
    skills: [{ id: 'answer', name: 'Answer', description: 'Answers a question in a sentence or two.' }],
  },
  port: 41241,
  engine,
});
```

**Reading the web.** The `fascicle/web` subpath hands an agent two tools. `web_fetch` takes a URL and returns the page as text, and it refuses the places a URL that a model chose shouldn't reach, which are `localhost`, the private ranges, and the cloud metadata address. `web_search` is there once you pass a search backend, either a SearXNG server that you run with no key, Brave's hosted index with one, or a function of your own. Both run in your process, inside the engine's tool loop, so they work on every provider that the loop drives (all of them but `claude_cli`), and the subpath adds no dependency. A page is text that somebody else wrote, and [docs/web.md](./docs/web.md) covers what that means for an agent that also holds private data.

<!-- snippet: check -->
```typescript
import { create_engine, model_step, run } from 'fascicle';
import { searxng_search, web_tools } from 'fascicle/web';

const engine = create_engine({
  providers: { openrouter: { api_key: process.env['OPENROUTER_API_KEY'] ?? '', transport: 'native' } },
});

const research = model_step({
  engine,
  model: 'anthropic/claude-sonnet-5.5',
  system: 'Answer from the web, and cite the URL of every page you lean on.',
  tools: web_tools({ search: searxng_search({ base_url: 'http://localhost:8888' }) }),
  max_steps: 12,
});

console.log(await run(research, 'What changed in the latest Node release?'));
```

## Subpaths and commands

The package is one install, and it's split into entry points so that you load only what you use. Each subpath below is something you `import`, and each command is a bin that ships with the package:

| Import or command | What it gives you |
| --- | --- |
| `fascicle` | steps, the 23 composers, `run`, `durable`, `create_engine`, `model_step`, and `model_call` |
| `fascicle/adapters` | trajectory loggers (file, HTTP, stderr) and the stores that hold checkpoints and durable runs |
| `fascicle/agents` | `define_agent`, which turns a markdown prompt and a schema into a step |
| `fascicle/testing` | fake engines for tests, and a check that a store you wrote keeps the store contract |
| `fascicle/mcp` | `mcp_client` to use an MCP server's tools, and `serve_flow` to offer a flow as an MCP tool |
| `fascicle/acp` | `serve_acp` to run a flow as an agent in an editor like Zed, plus `workspace_tools` for a coding agent |
| `fascicle/a2a` | `serve_a2a` to offer a flow to other agents over HTTP, and `a2a_step` to call one |
| `fascicle/web` | `web_fetch` and `web_search` tools, with SearXNG and Brave search backends |
| `fascicle/stdio` | `run_stdio`, which runs a flow as a child process that reads JSON on stdin and writes JSON on stdout |
| `fascicle/ui` | converters that stream a run to a chat UI built on the AI SDK's `useChat` |
| `fascicle/otel` | a trajectory logger that turns a run's events into OpenTelemetry spans |
| `fascicle/viewer` | `start_viewer`, the live run viewer as a function you call from your own code |
| `fascicle-viewer` | opens a browser view of a trajectory file, live while the run writes it |
| `fascicle-diagram` | prints a diagram of the flow that a module builds, for a code comment or a terminal |

[docs/protocols.md](./docs/protocols.md) lays MCP, ACP, and A2A side by side, if you're not sure which of those three you need.

## Provider matrix

| Provider     | Peer dep                      | Auth                |
| ------------ | ----------------------------- | ------------------- |
| `anthropic`  | none, or `ai` + `@ai-sdk/anthropic` with `transport: 'ai_sdk'` | API key |
| `openai`     | `ai` + `@ai-sdk/openai`, or none with `transport: 'native'` | API key |
| `google`     | `ai` + `@ai-sdk/google`       | API key             |
| `openrouter` | none, or `ai` + `@openrouter/ai-sdk-provider` with `transport: 'ai_sdk'` | API key |
| `bedrock`    | `ai` + `@ai-sdk/amazon-bedrock` | `region` + AWS credentials |
| `ollama`     | none, or `ai` + `ai-sdk-ollama` with `transport: 'ai_sdk'` | local `base_url` |
| `lmstudio`   | none, or `ai` + `@ai-sdk/openai-compatible` with `transport: 'ai_sdk'` | local `base_url` |
| `claude_cli` | none (spawns `claude`)        | OAuth or API key    |

Full details: [docs/providers.md](./docs/providers.md). The `claude_cli` adapter has its own guide: [docs/cli.md](./docs/cli.md).

## Live dev viewer

On a Mac you can also open the file in a [native viewer](./docs/viewer.md#native-mac-app) that you build from this checkout. Run `pnpm viewer:native .trajectory.jsonl` to see how long each step took and which steps ran at the same time.

![The fascicle-viewer run canvas](./screenshot.png)

The `fascicle-viewer` command ships inside the `fascicle` package, so you don't install anything separate. Point it at a trajectory file, and it opens a page in your browser that lays out the run's spans, retries, errors, and emitted events from left to right as the run goes:

```bash
# installed locally:
pnpm exec fascicle-viewer .trajectory.jsonl
# or one-off via the umbrella package:
pnpm dlx --package=fascicle fascicle-viewer .trajectory.jsonl
```

Or embed it programmatically:

<!-- snippet: check -->
```typescript
import { start_viewer } from 'fascicle/viewer';

const handle = await start_viewer({ port: 4242 });
// later
await handle.close();
```

For zero-latency streaming from inside a long-running flow, pair it with `http_logger` from `fascicle/adapters`. See [docs/viewer.md](./docs/viewer.md) for the full transport story.

## Building an app on Fascicle

**[docs/blueprint.md](./docs/blueprint.md) is the recommended architecture for apps built on Fascicle.** It's distilled from the reference apps and from apps that run in production. It calls for one composition layer (`flow.ts`) that holds the whole topology, `create_engine` confined to one file, prompts as markdown with frontmatter, zod schemas as the stage contracts, stub-engine testing, and [ast-grep rules](./examples/pr-improve/rules/) that turn each boundary into a build failure. If you're a coding agent scaffolding a new Fascicle app, follow the blueprint and its checklist.

**Coding agents get a primer of their own.** The package ships `dist/AGENTS.md`, written for an agent whose training data holds little or nothing about Fascicle: the vocabulary, the rules that bite, each with the error message it produces, and the checks to run before calling a flow done. Point your agent at `node_modules/fascicle/dist/AGENTS.md`, or import it into a `CLAUDE.md` with `@node_modules/fascicle/dist/AGENTS.md`.

The canonical worked example is [examples/pr-improve/](./examples/pr-improve/), with its design rationale in [examples/pr-improve/docs/architecture.md](./examples/pr-improve/docs/architecture.md).

## Where to go next

- [docs/blueprint.md](./docs/blueprint.md) is **the agent blueprint**, the standard architecture for an app (start here when you're building one)
- [docs/when-fascicle-earns-its-place.md](./docs/when-fascicle-earns-its-place.md) is the honest test for when Fascicle earns its place and when plain code is the smaller answer
- [docs/getting-started.md](./docs/getting-started.md) walks you through installing Fascicle and running your first flow
- [docs/learn/](./docs/learn/README.md) is a course in sixteen short lessons that starts from a single step and ends with runs that wait for your yes and survive a restart, with notes written for your coding agent as well
- [docs/what-a-harness-does.md](./docs/what-a-harness-does.md) explains what the program around a model does, from the request on the wire to the tool loop, the prompt cache, and the guards on its tools
- [docs/concepts.md](./docs/concepts.md) explains the ideas underneath, which are steps as values, trajectories, and cancellation
- [docs/composition.md](./docs/composition.md) covers the whole composition surface, with the 23 primitives, `run` and `run.stream`, and checkpointing
- [docs/leaf-arm-spine.md](./docs/leaf-arm-spine.md) describes the three layers of a Fascicle flow and how to choose the right primitive at each one
- [docs/advanced-composition.md](./docs/advanced-composition.md) covers the primitives to reach for last (`scope`, `stash`, `use`, `ensemble`, `tournament`, `improve`, and `learn`) and when they earn their keep
- [docs/api-reference.md](./docs/api-reference.md) lists the public surface at a glance
- [docs/configuration.md](./docs/configuration.md) covers the engine's config, its defaults, pricing, and retries
- [docs/providers.md](./docs/providers.md) has the notes for each provider's adapter
- [docs/cli.md](./docs/cli.md) covers `claude_cli`, the adapter that runs the Claude Code CLI as a child process
- [docs/cookbook.md](./docs/cookbook.md) has recipes for retries, fan-out, judges, human approval, and tool loops
- [docs/deliberation-as-composition.md](./docs/deliberation-as-composition.md) shows how ensembles, tournaments, consensus, and adversarial loops break down into the primitives
- [docs/testing.md](./docs/testing.md) covers testing a flow with the stub, script, capture, and loop engines
- [docs/regression-testing-model-behavior.md](./docs/regression-testing-model-behavior.md) covers catching a change in how a model behaves, with judges that are themselves tested and a score baseline that you commit
- [docs/human-in-the-loop.md](./docs/human-in-the-loop.md) covers pausing a run for a person's approval over HTTP, and streaming a run to a `useChat` UI through `fascicle/ui`
- [docs/durable-runs.md](./docs/durable-runs.md) covers keeping a run in a store, so it can wait at a gate for hours and carry on in a fresh process, and which store to pick for one machine or a fleet
- [docs/writing-a-harness.md](./docs/writing-a-harness.md) covers building a runner around Fascicle
- [docs/embedding-under-a-harness.md](./docs/embedding-under-a-harness.md) covers running a Fascicle agent as somebody else's child process
- [docs/protocols.md](./docs/protocols.md) lays ACP, MCP, and A2A side by side, and says which one to use
- [docs/acp.md](./docs/acp.md) covers serving a flow as an agent that you talk to in Zed's agent panel, over the Agent Client Protocol
- [docs/acp-sessions.md](./docs/acp-sessions.md) covers what an ACP session can add: model and effort pickers, the context ring, titles, threads kept between restarts, and a login
- [docs/acp-coding.md](./docs/acp-coding.md) covers a coding agent over ACP: the workspace tools, modes, permission prompts, commands, and the editor's MCP servers
- [docs/acp-relay.md](./docs/acp-relay.md) covers an ACP agent that hands each turn to a child agent and passes on what it does
- [docs/mcp.md](./docs/mcp.md) covers both MCP bridges, with approval for a server's tools, auth, resources, and sampling
- [docs/a2a.md](./docs/a2a.md) covers serving a flow as a network agent that other agents hand work to, over Agent2Agent, and calling one from a flow
- [docs/web.md](./docs/web.md) covers the two tools that let an agent search the web and read a page, and how to keep one that holds private data from leaking it
- [docs/troubleshooting.md](./docs/troubleshooting.md) explains the errors you're likely to hit on a first run, and what they mean
- [docs/comparison.md](./docs/comparison.md) compares Fascicle with LangChain, Mastra, and others
- [docs/adoption-decision.md](./docs/adoption-decision.md) weighs whether to adopt Fascicle: the honest case, the risks, and when to reach for something else
- [docs/roadmap.md](./docs/roadmap.md) says what has shipped, what's being considered, and what Fascicle won't do on purpose
- [examples/](./examples/) holds runnable reference flows, and [examples/newsroom/main.ts](./examples/newsroom/main.ts) is the place to start, since it tours the whole vocabulary
- [docs/viewer.md](./docs/viewer.md) covers the viewer in detail, and the ways a run's events can reach it
- [docs/grafana.md](./docs/grafana.md) covers sending a run's traces and metrics to a Grafana dashboard over OpenTelemetry

## Contributing

Fascicle is early, and it isn't accepting outside pull requests yet. Bug reports and feature ideas are welcome as GitHub Issues. [CONTRIBUTING.md](./CONTRIBUTING.md) says why, and it covers setting up a clone of the repo.

## Development

This repo is a **single package**. The code is split into modules under `src/` (`core`, `engine`, `composites`, `agents`, `adapters`, `mcp`, `acp`, `a2a`, `stdio`, `ui`, `otel`, `policy`, `process`, `schema`, `testing`, `viewer`, `web`), and another module reaches one only through its barrel, the `index.ts` that is its public face, by way of the `#<module>` import alias. The umbrella surface at the `src/` root is what publishes to npm as `fascicle`. The ast-grep rules in `rules/` and a map of which directory may import which in `fallow.toml` enforce the boundaries between them (for example, `core` can't import `adapters`, `engine` imports only types from `core`, and nothing reads `process.env` outside the audited exceptions). The 7 apps under `examples/*/` are separate workspace members that consume the library via `fascicle: workspace:*`.

```bash
pnpm install
pnpm check        # every default slot: types, lint, structural rules, dead code, tests, docs, prose, spelling, and more
pnpm check:all    # adds Stryker mutation testing, the packaging gate, the walk through the course, and Playwright e2e (final gate)
```

`pnpm check:all` is the single source of truth for "is this done?", and `pnpm check` is the faster loop you run while you work. It runs every default slot, which is every check except the opt-in ones that `check:all` adds and the dependency audit that only `pnpm check:security` runs. Each check writes its output to `.check/`, one JSON file apiece. [AGENTS.md](./AGENTS.md) has the full contract and names every slot, and [CLAUDE.md](./CLAUDE.md) has the notes for Claude Code.

## License

[Apache 2.0](./LICENSE)
