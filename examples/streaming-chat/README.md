# streaming-chat

A step that sends out pieces of its answer while it runs, and a caller that
reads them as they arrive. `run.stream(flow, input)` gives you
`{ events, result }`, where `events` is the run's event stream and `result` is
the same value a plain `run(...)` would return.

![Terminal output of the streaming-chat example](./screenshot.png)

## What It Teaches

Use this when you want to show progress before a run is done (a chat window
that fills in as the model writes, a terminal that prints each step, a log).
A step calls `ctx.emit({ text })` for each piece, and every emit reaches the
caller as an event with `kind: 'emit'` and the fields you passed. Streaming
only watches the run. The flow is the same one `run` would execute, so you
can switch between the two without touching it.

The one step here is a stub that emits three pieces. With a model step, the
model's own chunks come through the same stream as `model_chunk` events.

## What You Need

Nothing but pnpm and Node 24 or newer. No key, no network, no model.

## Flow

The flow itself is the one `chat` step, so this sketch draws the run around it.

```text
run.stream  start the flow on 'hello' and return { events, result }
├─ chat     emit three pieces, then return them joined
├─ events   each emit reaches the caller while chat is still running
└─ result   'hello ... done', the same value plain run would return
```

## How to Run

```bash
pnpm exec tsx examples/streaming-chat/main.ts
```

## What You'll See

A JSON object that holds the three pieces the caller read from the stream
(`"hello"`, `" ..."`, `" done"`) and the final result, `"hello ... done"`.

## Read Next

- [docs/cookbook.md](../../docs/cookbook.md#streaming-tokens-to-a-consumer) streams a model's tokens to a consumer.
- [docs/api-reference.md](../../docs/api-reference.md#running-a-flow) lists `run.stream` beside `run`.
- [Lesson 7, Watch It Run](../../docs/learn/07-watch-it-run.md#another-way-to-watch) watches a run from inside your own program.
