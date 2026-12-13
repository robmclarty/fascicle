# streaming-chat

**What it teaches:** how to watch a flow's output as it runs, using `run.stream()`.

**Use this when** you want to show progress while a flow is still running, such as in a log, a terminal, or a UI.

![Terminal output of the streaming-chat example](./screenshot.png)

A step sends small pieces of output with `ctx.emit`. The caller reads those pieces from the event stream while the flow runs. When the run ends, the final result is the same value that a plain `run(...)` call would return.

## What You Need

Nothing. Every step is a deterministic stub, so there is no engine, no network, and no model call.

## Flow

```text
run.stream  start the flow on 'hello' and return a handle
├─ chat     stub step: emit three chunks, return them joined
├─ events   each emit reaches the caller while chat runs
└─ result   'hello ... done', what plain run would return
```

The flow itself is the one `chat` step, so this sketch draws the run around it.

## Run

```bash
pnpm exec tsx examples/streaming-chat/main.ts
```

## Read Next

- [API reference](../../docs/api-reference.md): `run.stream` and the event types.
- [Lesson 7: Watch It Run](../../docs/learn/07-watch-it-run.md).
