# checkpoint-resume

An expensive step wrapped in `checkpoint`, run twice over one
`filesystem_store`. The first run misses, does the work, and saves the result
under a key. The second run finds the key, skips the step, and returns the
saved result. A counter in the step shows that it ran once.

![Terminal output of the checkpoint-resume example](./screenshot.png)

## What It Teaches

Use this when a step costs money or time (a model call, a large build), and a
rerun with the same input shouldn't pay for it again.

The key comes from the input. Here it's `expensive_build:` followed by the
spec's hash, so the same spec always finds the same saved result, and a new
hash runs the step again. The store comes from the run's options
(`checkpoint_store`), not from the flow, which is what lets a test hand the
same flow a `memory_store` while production hands it a store on disk. Every
flow that shares a store shares its keys too, so a key should say whose result
it is.

The example writes to a fresh temporary directory and deletes it afterward,
so every run starts empty and ends the same way.

Every step is a deterministic stub: no engine layer, no network, no LLM calls.

## What You Need

Nothing but pnpm and Node 24 or newer. No key, no network, no model.

## Flow

```text
checkpoint          keep the build under expensive_build:<hash>
└─ expensive_build  build the index, which the second run skips
```

## How to Run

```bash
pnpm exec tsx examples/checkpoint-resume/main.ts
```

## What You'll See

A JSON result. Both runs return `index:abc123`, and `call_count` is 1, because
the second run took the saved result and never called the step.

## Read Next

- [docs/concepts.md](../../docs/concepts.md#checkpointing) covers checkpoint
  keys, the four stores, and what happens when a store fails.
- [durable-runs](../durable-runs/) puts a checkpoint in front of a gate, so
  the event that answers the gate doesn't pay for the draft a second time.
- [Lesson 15, Pause and Pick Up Later](../../docs/learn/15-pause-and-pick-up-later.md#keep-the-draft-in-a-store)
  keeps a draft in a store so that resuming a flow doesn't pay for it twice.
