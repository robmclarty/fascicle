# trajectory-logger

One run, watched by two loggers at once. The packaged `filesystem_logger`
writes every event to a file as one JSON object per line, and a small
in-memory logger keeps the span names so the program can check them.

![Terminal output of the trajectory-logger example](./screenshot.png)

## What It Teaches

Use this when you want to write a logger of your own (a sink for your log
service, a counter, a recorder that a test reads back), or send one run's
events to more than one place. A `TrajectoryLogger` is a plain object with
three functions, `record`, `start_span`, and `end_span`, so the in-memory one
here is a few lines.

The run takes one `trajectory`, so the example joins the two loggers with a
small `tee` that forwards each call to both. That `tee` is a sketch to show
how little it takes. In your own code, use `tee_logger` from
`fascicle/adapters`, which also keeps one failing logger from stopping the
others and hands each logger back its own span ids.

Every step is a deterministic stub: no engine, no network, no model.

## What You Need

Nothing but pnpm and Node 24 or newer. The file goes in a temporary folder that
the example deletes when it's done.

## Flow

```text
sequence      each node opens a span that both loggers see
├─ double     multiply the input by two
└─ increment  add one to the doubled value
```

## How to Run

```bash
pnpm exec tsx examples/trajectory-logger/main.ts
```

## What You'll See

A JSON object with the result (5 doubled, plus one, is 11), the span names the
in-memory logger saw, and how many lines the file logger wrote. The names read
`sequence`, `step`, `step`, because a span is named for the kind of node that
opened it, and the step's own id travels with the span as `id`.

## Read Next

- [docs/concepts.md](../../docs/concepts.md#trajectories) explains what a trajectory records.
- [docs/api-reference.md](../../docs/api-reference.md#adapters-fascicleadapters) lists the packaged loggers, `tee_logger` among them.
- [Lesson 7, Watch It Run](../../docs/learn/07-watch-it-run.md#record-a-run) records a run to a file and opens it in the viewer.
