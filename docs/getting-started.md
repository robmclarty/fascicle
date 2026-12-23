# Getting Started

A 10-minute tour. You install Fascicle, build your first flow, run it, and then point it at a model. By the end you'll know the handful of pieces that every Fascicle program is made of, and where to read next when you need more.

If you'd rather go one idea at a time, with your coding agent alongside, [the course in docs/learn](./learn/README.md) starts from a single step and builds up to tools that you'll use every day.

## Install

From npm:

```bash
pnpm add fascicle
```

That one package is all you need to build and run a flow. Calling a model can need more, depending on which provider you pick and how you reach it. Fascicle doesn't make you install every provider's library up front. You install the extra package only for the provider that you use, and several providers (a local Ollama model among them) need no extra package at all. Where a flow checks the shape of its data, it accepts any [Standard Schema](https://standardschema.dev) library (zod, ArkType, Valibot, and others), so you bring the one you already use.

If you're here to work on Fascicle itself rather than build on it, [CONTRIBUTING.md](../CONTRIBUTING.md) covers cloning the repo and running its checks.

## Your First Flow

A flow is the program that you hand to Fascicle to run. It's a value, the same as a number or an object, so you build it, pass it around, and run it whenever you like. You build the smallest piece with `step(...)`, and you put pieces together with functions like `sequence` and `parallel`.

```ts
import { run, sequence, step } from 'fascicle';

const increment = step('increment', (n: number) => n + 1);
const double    = step('double',    (n: number) => n * 2);

const flow = sequence([increment, double]);

const result = await run(flow, 1);
console.log(result); // 4
```

That's all of it. Every piece that you can compose is a `Step<i, o>`. The `i` is what the step takes in, and the `o` is what it gives back, so `increment` above is a `Step<number, number>`: it takes a number and gives back a number. Every function that combines steps (`sequence` is one) also gives back a `Step<i, o>`, which means that a combination of steps is itself a step. You can nest them as deep as you like.

### Run It

Save that snippet as `index.ts` in a fresh directory of your own. Fascicle is ESM-only and needs Node >= 24, so your `package.json` needs `"type": "module"`:

```json
{
  "name": "my-flow",
  "type": "module",
  "private": true
}
```

Then install Fascicle and run the file:

```bash
pnpm add fascicle
node index.ts
```

It prints `4`. Node 24 runs a TypeScript file as it is, so you don't need a build step or any other tool.

The examples in this repo run with [`tsx`](https://tsx.is) instead. You'll want it once your flow grows into several files that import each other with a `.js` ending, because plain `node` won't find the `.ts` file behind that name. Add it to your project first:

```bash
pnpm add -D tsx
pnpm exec tsx index.ts
```

If pnpm says that it ignored a build script for `esbuild`, you can leave it. `tsx` works without it.

## Five Primitives to Start With

A primitive is one of the building blocks that Fascicle gives you for putting steps together. Fascicle has more than twenty of them, but you can build most flows with these five:

| Primitive    | What it does                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------- |
| `step`       | Turns a plain function into a `Step<i, o>`.                                                       |
| `sequence`   | Runs steps one after another, and hands each one's output to the next as its input.               |
| `parallel`   | Runs several steps at the same time on the same input, and collects their outputs into an object. |
| `chain`      | Runs named steps that each add a field to a growing record, so a later step can read any earlier result by name. |
| `model_step` | Calls a model and gives back its answer, as a step (see [Calling a Model](#calling-a-model)).     |

Reach for `sequence` when each step only needs the one before it. Reach for `chain` when a step needs a result from further back, or the results of two steps together.

When those five aren't enough, the full list of primitives lives in [composition.md](./composition.md#the-23-primitives), with a signature and a note on each. They aren't all equals. [leaf-arm-spine.md](./leaf-arm-spine.md) tells you which one to reach for at each layer of a flow, and [advanced-composition.md](./advanced-composition.md) covers the ones to try last, each next to the primitive that you should try first. For something runnable, [`examples/newsroom/main.ts`](../examples/newsroom/main.ts) uses each of the main primitives once.

## Running

You have three ways to run a flow, and they differ in what you get back:

- `run(flow, input, options?)` runs your flow and gives you its output.
- `run.stream(flow, input, options?)` gives you `{ events, result }`, so you can watch the run as it happens and still get the output at the end.
- `run.until_suspended(flow, input, options?)` runs a flow that can pause to wait for someone (a `suspend` step). When the flow pauses, you get back `{ kind: 'suspended', id, resume }` instead of an error, and you call `resume` with the answer to carry on.

```ts
import { run } from 'fascicle';

// one-shot
const out = await run(flow, input);

// streaming
const handle = run.stream(flow, input);
for await (const event of handle.events) {
  if (event.kind === 'emit') console.log(event);
}
const final = await handle.result;
```

## Adapters

An adapter is the piece that connects a run to the outside world, such as a file or a database. You pass adapters in your run options, and a run takes two kinds. A `trajectory` logger records what happened during the run, and a `checkpoint_store` saves the results that `checkpoint` and `suspend` need to keep.

```ts
import { filesystem_logger, filesystem_store } from 'fascicle/adapters';

await run(flow, input, {
  trajectory: filesystem_logger({ output_path: '.trajectory.jsonl' }),
  checkpoint_store: filesystem_store({ root_dir: '.checkpoints' }),
});
```

`fascicle/adapters` ships four stores. Which one you want depends on how long the saved results have to last, and on how many machines need to read them:

| Store | Where it keeps results | Use it for |
| --- | --- | --- |
| `memory_store()` | In memory, until the process ends | Tests, and servers whose runs can end when the server does |
| `filesystem_store({ root_dir })` | Files in a directory | Several processes on one machine |
| `sqlite_store({ path })` | One SQLite file, through Node's built-in `node:sqlite` | Several processes on one machine, when you'd rather keep one file |
| `object_store({ client, prefix? })` | A bucket, such as S3, through a client that you pass in | Runs that several machines pick up and carry on |

An adapter is a plain object that conforms to `TrajectoryLogger` or `CheckpointStore`, both of which `fascicle` exports, so you can write your own once you outgrow these. The bundled `filesystem_logger` writes each event to disk before it moves on, which is fine for dev tools and short runs. A long-running server wants a custom logger that buffers its events and writes them later. (The runner keeps track of which step each event belongs to, so the record stays correct even when steps run side by side under `parallel` or `map`.) See [concepts.md](./concepts.md#adapter-limits) for both limits.

## Calling a Model

Fascicle's engine is the part that talks to model providers. You create one with `create_engine`, and `model_step` turns a call through it into a step that you can put in a flow.

The quickest model to try needs no account, no API key, and nothing beyond `fascicle` itself. It's a local model that runs on your own machine through [Ollama](https://ollama.com). Install Ollama, pull a small model with `ollama pull llama3.2:3b`, and run this:

```ts
import { create_engine, model_step, run } from 'fascicle';

const engine = create_engine({
  providers: { ollama: { base_url: 'http://localhost:11434' } },
});

const summarize = model_step({ engine, model: 'llama3.2:3b', system: 'Be terse.' });

const result = await run(summarize, 'Summarise Rust ownership in one sentence.');
console.log(result);

await engine.dispose();
```

The engine talks to Ollama directly over HTTP, which is why you don't install anything else. With one provider configured, every call goes to it, so the step doesn't have to name it.

A hosted provider works the same way once you have a key. The `anthropic` provider needs only an `ANTHROPIC_API_KEY`, and no extra package:

```ts
const engine = create_engine({
  providers: { anthropic: { api_key: process.env.ANTHROPIC_API_KEY ?? '' } },
});

const summarize = model_step({ engine, model: 'claude-sonnet-5-5', system: 'Be terse.' });
```

Both run on their native transport, which is the default for them. Set `transport: 'ai_sdk'` and the provider runs on Vercel's AI SDK instead, which is when you install the extra packages for it (`pnpm add ai @ai-sdk/anthropic` for Anthropic). `openai`, `google`, and `bedrock` run on the AI SDK by default. [providers.md](./providers.md) lists which providers need which packages.

`model_step` gives you the answer itself, which is a `string`, or the checked value when you pass a `schema`. It also passes the run's cancellation signal, its trajectory logger, and any streamed text through to the call for you. Sometimes you want what surrounds the answer too, such as the usage (how many tokens the call read and wrote, where a token is the small piece of text, often part of a word, that a model reads and bills by), the cost, the tool calls, and why the model stopped. `model_call` takes the same config and gives you that whole `GenerateResult`. Notice there's no wrapper around `summarize` above, because a single model call is already a step, and it runs as it is.

A model id goes to the provider exactly as you write it, so use the real id that the provider publishes (`claude-sonnet-5-5`, `gpt-4o`, an Ollama tag like `llama3.2:3b`). Short family names like `'sonnet'` work only on the `claude_cli` provider, because the Claude Code CLI resolves them itself. See [providers.md](./providers.md).

## Try It without a Key

You don't need a provider account or a local model to explore. [examples/hello/main.ts](../examples/hello/main.ts), [examples/suspend-resume/main.ts](../examples/suspend-resume/main.ts), and [examples/viewer-demo/main.ts](../examples/viewer-demo/main.ts) use no engine at all. [examples/newsroom/main.ts](../examples/newsroom/main.ts) runs all the main primitives against the stub engine from `fascicle/testing`, which answers with canned responses and never touches the network. From a clone of this repo:

```bash
pnpm install
pnpm exec tsx examples/newsroom/main.ts
```

The [examples index](../examples/README.md) tells you which examples are keyless and which ones need a provider.

## Where to Go Next

- [docs/learn/](./learn/README.md) is a step-by-step course that takes this page further, one lesson at a time.
- [docs/concepts.md](./concepts.md) explains the ideas underneath: steps as values, trajectories, and cancellation.
- [docs/composition.md](./composition.md) lists every primitive with its signature.
- [docs/leaf-arm-spine.md](./leaf-arm-spine.md) shows the three-layer shape of a flow, and which primitive belongs at each layer.
- [docs/cookbook.md](./cookbook.md) has worked patterns for retries, fan-out, judges, and human approval.
- [docs/configuration.md](./configuration.md) covers engine config, defaults, and provider setup.
- [docs/providers.md](./providers.md) has notes on each provider.
- [docs/cli.md](./cli.md) covers the `claude_cli` provider, which drives the Claude Code CLI as a subprocess.
- [docs/web.md](./web.md) covers the two tools that let an agent search the web and read a page.
- [docs/human-in-the-loop.md](./human-in-the-loop.md) shows how a flow stops to ask a person, and [docs/durable-runs.md](./durable-runs.md) shows how a run waits in a store for the answer, even across a restart.
- [docs/protocols.md](./protocols.md) helps you choose between ACP (an agent in your editor), MCP (tools from another program), and A2A (agents that hand each other work).
- [docs/acp.md](./acp.md) shows how to run your flow as the AI assistant inside an editor such as Zed.
- [docs/mcp.md](./mcp.md) shows how to use another program's tools from a flow, and how to offer a flow as a tool.
- [docs/a2a.md](./a2a.md) shows how to serve a flow to other agents, and how to call theirs.
- [docs/blueprint.md](./blueprint.md) is the standard architecture for a real Fascicle app.
- [docs/writing-a-harness.md](./writing-a-harness.md) shows how to build a runner around Fascicle.
- [docs/embedding-under-a-harness.md](./embedding-under-a-harness.md) shows how to run a Fascicle agent as another program's child process.
- [docs/what-a-harness-does.md](./what-a-harness-does.md) explains what the program around a model does, from the request on the wire up.
- [docs/troubleshooting.md](./troubleshooting.md) helps when the first run fails.
- [examples/](../examples/) has runnable reference flows.
