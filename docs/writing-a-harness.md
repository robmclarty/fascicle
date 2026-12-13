# Writing a Harness

The word harness has a broad sense and a narrow one. In the field's broad sense, a harness is everything around a model that isn't the model: the code that builds each request, runs the tool loop, spends the context window, and guards the tools, which [What a Harness Does](./what-a-harness-does.md) walks through. Fascicle is a library for writing that code, and its engine runs the innermost part of it, the tool loop, for you. This guide is about the outermost part, the program you write to own the process and everything that reaches it from outside, and it uses the word in that narrow sense.

In that sense, a **harness** is the runnable program you write to wrap Fascicle for one specific use case. Fascicle itself is a library, and not an app, not a framework, not a CLI. Your harness is where you decide:

- what the flow looks like
- how input gets in (CLI args, HTTP, queue, IDE extension, cron)
- where output goes (stdout, file, database, another service)
- which adapters observe and persist the run
- how failures are handled at the program boundary

Every file in [`examples/`](../examples/) is a small harness, and this guide pulls them apart to show you what goes where.

## Anatomy

A harness is three things:

1. **A flow**, which is a `Step<i, o>` built from primitives (`step`, `sequence`, `parallel`, `chain`, …).
2. **A run**, which is one call to `run(flow, input, options)` or `run.stream(...)`.
3. **A surrounding program**, such as CLI parsing, an HTTP handler, or whatever it is that delivers your input and disposes of your output.

```ts
import { run, sequence, step } from 'fascicle';

// 1. Flow
const flow = sequence([
  step('parse',   (raw: string) => raw.trim().split(/\s+/)),
  step('reverse', (words: string[]) => [...words].reverse()),
  step('emit',    (words: string[]) => words.join(' ')),
]);

// 2. Run (3. inside a tiny CLI)
if (import.meta.url === `file://${process.argv[1] ?? ''}`) {
  const input = process.argv.slice(2).join(' ');
  run(flow, input)
    .then((out) => { console.log(out); })
    .catch((err: unknown) => { console.error(err); process.exit(1); });
}
```

Save that as `hello.ts`, run with `pnpm exec tsx hello.ts hello world from agent kit`, and you have a harness. Everything else this guide covers is additive.

## Add a Model Step

When you want your flow to talk to an LLM, use `model_step`, the default model boundary. It returns the answer itself, so your flow keeps the `step, model_step, step` cadence with no extraction step.

```ts
import { create_engine, model_step, sequence, run, step } from 'fascicle';

// A local Ollama model on the zero-peer native transport; swap the provider
// entry (and the model id) to target a hosted provider instead.
const engine = create_engine({
  providers: {
    ollama: { base_url: 'http://localhost:11434', transport: 'native' },
  },
});

const flow = sequence([
  step('brief', (topic: string) => `Write a 2-sentence brief on: ${topic}`),
  model_step({
    engine,
    model: 'llama3.2:3b',
    system: 'Return plain prose. No preamble, no lists.',
  }),
]);

try {
  const output = await run(flow, 'Rust ownership');
  console.log(output);
} finally {
  await engine.dispose();
}
```

Key rules:

- Construct the engine **once** per process, or once per request in a server harness, and dispose of it when you're done.
- `model_step` returns the content alone, so a `string`, or the schema-validated value when `schema` is set. When your harness needs what surrounds the answer (`usage`, `cost`, `tool_calls`, `finish_reason`), swap in `model_call`, the envelope variant that takes the same config, and read the `GenerateResult<T>` downstream. Underneath, `model_call` is the single sanctioned bridge between the composition and engine layers.
- You inject the engine into the step at construction time, and the step itself stays a plain `Step`.

## Wire in Adapters

Two seams on `RunOptions` let you observe and persist without touching your flow code:

```ts
import { filesystem_logger, filesystem_store } from 'fascicle/adapters';

await run(flow, input, {
  trajectory: filesystem_logger({ output_path: '.trajectory.jsonl' }),
  checkpoint_store: filesystem_store({ root_dir: '.checkpoints' }),
  install_signal_handlers: true, // default; set false when embedding under another runtime
});
```

Both adapter slots accept anything that conforms to `TrajectoryLogger` or `CheckpointStore`, both of which `fascicle` exports. Roll your own to push events to Honeycomb, DynamoDB, a tmpfs, or whatever fits your deployment. The bundled `filesystem_logger` writes synchronously, which is fine for dev tools and short runs, so read [concepts.md](./concepts.md#adapter-limits) before you use it in a long-running server. (Span parentage is threaded by the runner, so span trees stay correct under concurrency.)

## Stream to a Consumer

When your harness is behind an HTTP endpoint or a TUI, use `run.stream` and forward events incrementally:

```ts
import type { StreamChunk } from 'fascicle';

const handle = run.stream(flow, input);

const pump = (async () => {
  for await (const event of handle.events) {
    if (event.kind !== 'model_chunk') continue;
    const chunk = event['chunk'] as StreamChunk;
    if (chunk.kind === 'text') process.stdout.write(chunk.text);
  }
})();

const final = await handle.result;
await pump;
```

`run.stream` is observational, and the underlying step graph is identical to `run(...)`. Turning streaming on flips `ctx.streaming` inside the run so `model_call` starts recording each provider chunk on `ctx.trajectory` as a `model_chunk` event that carries the engine's `StreamChunk`.

## Pause and Resume

For human-in-the-loop flows, use `suspend` and drive the run with `run.until_suspended`, which surfaces the pause as a typed outcome instead of a thrown error:

```ts
import { run, suspend } from 'fascicle';
import { z } from 'zod';

const flow = suspend({
  id: 'approve',
  on: ({ brief }) => notify_slack(`Approve? ${brief}`),
  resume_schema: z.object({ approved: z.boolean() }),
  combine: (input: { brief: string }, resume) =>
    resume.approved ? `ship:${input.brief}` : `hold:${input.brief}`,
});

const outcome = await run.until_suspended(flow, { brief: 'beta feature' }, { checkpoint_store: store });
if (outcome.kind === 'suspended') {
  // Harness returns control to its surrounding program until input arrives,
  // then resumes with the operator's decision:
  const resumed = await outcome.resume({ approved: true });
  // resumed.kind === 'done', resumed.output === 'ship:beta feature'
}
```

The resume closure lives in memory, so it disappears when the process exits. If your harness has to survive a restart (or wait days for a person to answer), don't hold the closure. Start the run through `durable` and give it a store (a folder on disk, a database, or an object bucket). `durable` saves the input and the answer for you, so any process that can reach the store can pick the run back up. [durable-runs.md](./durable-runs.md) shows how, and [examples/hitl-http/main.ts](../examples/hitl-http/main.ts) is the full HTTP version.

## Cancellation and Cleanup

A harness that runs indefinitely, like a server or a long CLI, has to handle cancellation cleanly. Fascicle installs SIGINT/SIGTERM handlers by default and aborts every run that installed them through `ctx.abort`. Your steps cooperate by:

- Checking `ctx.abort.aborted` at loop boundaries.
- Passing `ctx.abort` to `fetch`, `child_process`, or any other abortable API.
- Registering teardown with `ctx.on_cleanup(() => ...)`. Cleanup runs in LIFO order on success, failure, and abort.

For embedded runtimes (tests, Lambda, worker threads), pass `install_signal_handlers: false` so Fascicle doesn't fight the host process for the signal. A signal then leaves that run alone, so forward cancellation through `abort`.

## Error Handling

Every failure inside a run bubbles out of `run(...)` as a normal promise rejection. These are the typed errors that your harness might want to special-case:

- `aborted_error` means the run was cancelled (SIGINT, timeout, parent abort).
- `timeout_error` means a `timeout(...)` step tripped.
- `suspended_error` means a `suspend(...)` step paused the flow under plain `run(...)`, so drive suspend-bearing flows with `run.until_suspended` if you want a typed outcome instead.
- `resume_validation_error` means `resume_data` didn't match the suspend's `resume_schema`.
- `provider_error`, `rate_limit_error`, `tool_error`, `schema_validation_error`, `incomplete_generation_error`, and `engine_config_error` come from the engine layer.

The error carries a `.path` array with the step ids that led to the failure, so putting it on stdout or in a log line is usually enough.

## Where to Put the Harness

In this repo, reference harnesses live at the root under [`examples/`](../examples/). Your own harness lives in your own project, because Fascicle is a library and not an app scaffold. Import from `fascicle` (the published package name, which the root `examples/` use too; inside the library, cross-module imports use the internal `#<module>` aliases) and write the harness wherever your program belongs. For the standard shape of the app *around* the harness (one composition layer, module contracts, markdown prompts), follow [blueprint.md](./blueprint.md).

The canonical starting point is [`examples/hello/main.ts`](../examples/hello/main.ts), and the full vocabulary at app scale is [`examples/newsroom/main.ts`](../examples/newsroom/main.ts), with [leaf-arm-spine.md](./leaf-arm-spine.md) as the guide to its shape. Run the starter:

```bash
pnpm exec tsx examples/hello/main.ts
pnpm exec tsx examples/hello/main.ts "your custom input here"
```

> **Layout note.** This repo is a single installable package (`fascicle`). All source lives under `src/` as deep modules (`core`, `engine`, `composites`, `agents`, `adapters`, `mcp`, `acp`, `a2a`, `stdio`, `ui`, `otel`, `policy`, `process`, `schema`, `testing`, `viewer`, `web`), each with a barrel `index.ts` that you reach only through its `#<module>` import alias (`otel` has none, because no sibling module imports it). The aliases enforce architectural boundaries (for example, core can't import from adapters, engine can't reach into providers). The umbrella surface at the `src/` root is what bundles to npm, and that published surface is the only public face.

## Checklist

Before you call a harness done:

- [ ] Your type check, your linter, and your tests all exit 0.
- [ ] The flow has a clear `Step<i, o>` type at its outermost layer.
- [ ] The flow runs end to end against a stub engine from `fascicle/testing` (`make_stub_engine`), so tests need no network.
- [ ] Every long-running step respects `ctx.abort`.
- [ ] Every resource that the harness opens is released through `ctx.on_cleanup` or a `finally`.
- [ ] `engine.dispose()` runs on both success and failure paths.
- [ ] Secrets come from env or a secret manager, never from source.
- [ ] The harness exits with a non-zero code on failure so CI/queues can retry.
- [ ] If your harness might be spawned by another program, speak the child contract with `run_stdio` (see [embedding-under-a-harness.md](./embedding-under-a-harness.md)).
- [ ] If people will talk to it in their editor, serve it as an ACP agent with `serve_acp`, as [acp.md](./acp.md) describes.
- [ ] If you want other agents to hand your flow work over the network, serve it as an A2A agent with `serve_a2a`, as [a2a.md](./a2a.md) describes.
