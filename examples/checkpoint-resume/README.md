# checkpoint-resume

**What it teaches:** how to save the result of an expensive step, so that a later run skips the work and reuses the saved result.

**Use this when** a step costs money or time (a model call, a large build), and reruns should not pay for it again.

![Terminal output of the checkpoint-resume example](./screenshot.png)

The first run misses the cache, runs the inner step, and saves the result to a filesystem store. The second run hits the cache, skips the inner step, and returns the saved value. A shared counter proves that the skip happened.

The example writes to a fresh temp directory, so it is hermetic and can run again and again without stale state. Every step is a deterministic stub, so there is no engine, no network, and no model call.

## What You Need

Nothing.

## Flow

```text
checkpoint          memoize the build, keyed on expensive_build:<hash>
└─ expensive_build  build the index; the second run hits the cache and skips it
```

## Run

```bash
pnpm exec tsx examples/checkpoint-resume/main.ts
```

## Read Next

- [Concepts](../../docs/concepts.md#checkpointing): how checkpoints and their keys work.
- [Lesson 15, Pause and Pick Up Later](../../docs/learn/15-pause-and-pick-up-later.md): a flow that pauses, resumes without paying twice, and outlives its process.
