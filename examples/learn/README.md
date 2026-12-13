# learn

Self-improvement after the fact. `learn` reads the trajectory of runs that
already happened, hands it to an analyzer, and returns what the analyzer
proposes, without running the flow again.

![Terminal output of the learn example](./screenshot.png)

## What It Teaches

A trajectory is the JSONL record that a run leaves behind, one event per line.
`learn({ flow, source, analyzer })` reads those events from `source` (a list
of events, a list of files, or a directory), pairs them with `describe(flow)`,
and passes both to `analyzer`, which is an ordinary step. What it proposes is
up to the analyzer. Alongside the proposals, `learn` reports how many events
it read and which run ids they came from.

This example writes a tiny trajectory into a temp directory, with five events
from two runs of a `greet` step, then runs `learn` over that file. The
analyzer, `tally`, counts the events by kind and writes one note for each
kind. It's the smallest analyzer that shows the wiring. A real one might look
for slow steps, retries, or token spend, as [learn-reviewer](../learn-reviewer/)
does.

Use this when you already record trajectories and want to study them off the
request path, so that whatever the analysis costs never lands on a user's
request.

The analyzer is pure TypeScript: no engine layer, no network, no LLM calls.

## What You Need

Nothing but pnpm and Node 24 or newer. No key, no network, no model.

## Flow

```text
learn                    compose: study the recorded runs, never rerun the flow
└─ scope                 set the run metadata aside while the analyzer works
   ├─ stash              hold the event count and run ids for the end
   │  └─ learn_compute_meta  read the JSONL file, count events and run ids
   ├─ learn_build_input  pair the events with describe(greet)
   ├─ tally              pure: count events by kind, one note per kind
   └─ use                attach the event count and run ids to the notes
```

The `greet` step isn't in the tree, because `learn` never runs it. Only its
`describe` text reaches the analyzer.

## How to Run

```bash
pnpm exec tsx examples/learn/main.ts
```

## What You'll See

The number of events considered (5), the two run ids (`run-a` and `run-b`),
and three proposals, one each for `span_start`, `span_end`, and `emit`, with
how many of each it saw.

## Read Next

- [docs/advanced-composition.md](../../docs/advanced-composition.md#improve-and-learn-the-self-improvement-pair)
  covers `learn` and its online partner `improve`.
- [docs/concepts.md](../../docs/concepts.md#trajectories) explains what a
  trajectory records.
- [Lesson 7, Watch It Run](../../docs/learn/07-watch-it-run.md) records a
  trajectory and reads it back.
- [learn-reviewer](../learn-reviewer/) runs `learn` over a real agent's runs.
