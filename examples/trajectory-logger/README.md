# trajectory-logger

**What it teaches:** how to send one run's events to two places at once, a file and an in-memory sink.

**Use this when** you want to write your own logger, or you want to keep a run's record so a test can check it.

![Terminal output of the trajectory-logger example](./screenshot.png)

Two loggers watch the same run. The packaged `filesystem_logger` writes one JSON object per line to a file. An in-memory `TrajectoryLogger` keeps the events, so the program can check them. To compose loggers, forward each call to both sinks. A `TrajectoryLogger` is a plain object, so this takes only a few lines.

Every step is a deterministic stub, so there is no engine, no network, and no model call.

## What You Need

Nothing.

## Flow

```text
sequence      each node opens a span that both loggers see
├─ double     multiply the input by two
└─ increment  add one to the doubled value
```

## Run

```bash
pnpm exec tsx examples/trajectory-logger/main.ts
```

## Read Next

- [Concepts](../../docs/concepts.md#trajectories): what a trajectory records.
- [Lesson 7: Watch It Run](../../docs/learn/07-watch-it-run.md).
