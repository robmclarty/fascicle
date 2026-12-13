# learn

**What it teaches:** offline self-improvement. `learn` reads a recorded run, analyzes it, and proposes changes, without running the flow again.

**Use this when** you already have run logs (trajectories) and want to learn from them off the request path.

![Terminal output of the learn example](./screenshot.png)

The example writes a tiny JSONL trajectory file (one JSON record per line) into a temp directory. Then it runs `learn` with a trivial analyzer. The analyzer counts events by kind and writes one proposed improvement per kind.

The analyzer is pure TypeScript, so there is no engine, no network, and no model call.

## What You Need

Nothing.

## Flow

This tree keeps one row per composite. `describe` prints the full tree, including the `stash` and `use` steps that this page leaves out.

```text
learn       compose: analyze the recorded trajectory offline
└─ scope    hold the run metadata, build the analyzer input, then tally
   └─ tally pure: count events by kind, one note per kind
```

The studied `greet` step is not in the tree, because `learn` never runs it. It only hands the step's `describe` text to the analyzer, along with the recorded events.

## Run

```bash
pnpm exec tsx examples/learn/main.ts
```

## Read Next

- [Advanced composition](../../docs/advanced-composition.md): `improve` and `learn`, the self-improvement pair.
- [Concepts](../../docs/concepts.md#trajectories): what a trajectory records.
