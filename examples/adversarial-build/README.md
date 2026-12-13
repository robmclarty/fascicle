# adversarial-build

The build-and-critique loop, with stubs on both sides. A build step makes a
candidate, a panel of three judges scores it, and the loop goes around again
until the panel passes it or three rounds run out.

![Terminal output of the adversarial-build example](./screenshot.png)

## What It Teaches

Use this when a model's output has to pass a check before you take it, and you
want to settle the shape of the loop with stubs before any model is wired in.
[adversarial-claude-cli](../adversarial-claude-cli/) is the same loop with a
real model on each side.

`adversarial` takes a `build` step, a `critique` step, an `accept` test, and a
round limit. Here the critique is an `ensemble` of three judges (a group that
scores the same candidate side by side), and the verdict that counts is the
one from the most confident judge. The ensemble's `project` option hands
`adversarial` that one verdict, and `accept` passes the candidate when it says
`pass`.

All three judges pass, so the loop stops after one round. Change `judge_opus`
to `'fail'` and every round fails, because the most confident judge always has
the last word, and after three rounds the result says `converged: false`.
Change `judge_haiku` instead and nothing changes, since the least confident
judge never wins.

![A boxing match between build and critique](../../docs/images/examples/adversarial-build.svg)

*`adversarial` runs build and critique round after round until accept sees a pass, and if round III ends without one, it reports `converged: false`.*

Every step is a deterministic stub: no engine layer, no network, no LLM calls.

## What You Need

Nothing but pnpm and Node 24 or newer. No key, no network, no model.

## Flow

```text
adversarial            compose: rebuild until the judges pass, at most 3 rounds
└─ loop                one round per pass: build, then critique
   ├─ scope            the round's body
   │  └─ build         stub: wrap the brief as a candidate
   └─ guard  scope     critique the candidate and decide whether to stop
      └─ ensemble      compose: the most confident judge wins
         ├─ judge_opus    stub: pass at confidence 0.9
         ├─ judge_sonnet  stub: pass at confidence 0.8
         └─ judge_haiku   stub: pass at confidence 0.6
```

`describe` prints more than this tree does. It also shows the `stash` and
`use` steps that carry state from round to round, and the `parallel` and
`pick_winner` steps inside `ensemble`.

## How to Run

```bash
pnpm exec tsx examples/adversarial-build/main.ts
```

## What You'll See

A JSON result with the candidate, `converged: true`, and `rounds: 1`.

## Read Next

- [docs/deliberation-as-composition.md](../../docs/deliberation-as-composition.md#adversarial-build-critique-repeat)
  covers `adversarial`, and an earlier section of it covers
  [`ensemble`](../../docs/deliberation-as-composition.md#ensemble-fan-out-then-pick).
- [ensemble-judge](../ensemble-judge/) is the panel of judges on its own.
- [Lesson 11, Build a Real Tool](../../docs/learn/11-build-a-real-tool.md#another-way-to-write-it)
  writes the draft-and-check loop by hand, then shows `adversarial` doing the
  same job.
