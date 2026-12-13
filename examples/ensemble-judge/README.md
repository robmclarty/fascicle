# ensemble-judge

Pick the best of three. Three stand-in judges score the same question at once,
`ensemble` picks the one with the highest confidence, and the result keeps
every judge's score beside the winner.

![Terminal output of the ensemble-judge example](./screenshot.png)

## What It Teaches

Use this when you ask several models (or one model several times) for the same
answer and want to keep the best one, with the losing scores still on hand to
show how close it was.

`ensemble` takes a record of members and a `score` function. Every member runs
on the same input in parallel, `score` turns each result into a number, and the
highest number wins. Here each judge returns a verdict with a confidence, and
the score is that confidence. The members' keys (`opus`, `sonnet`, `gemini`)
are the keys in `scores`.

![Three judges holding up scorecards](../../docs/images/examples/ensemble-judge.svg)

*Every member scores the same brief at once, the highest card wins, and `ensemble` keeps all the scores beside the winner.*

Every step is a deterministic stub: no engine layer, no network, no LLM calls.

## What You Need

Nothing but pnpm and Node 24 or newer. No key, no network, no model.

## Flow

```text
ensemble                       compose: highest confidence wins, all scores kept
└─ sequence
   ├─ parallel                 run every judge on the same question
   │  ├─ opus  judge_opus      stub verdict at confidence 0.92
   │  ├─ sonnet  judge_sonnet  stub verdict at confidence 0.81
   │  └─ gemini  judge_gemini  stub verdict at confidence 0.74
   └─ pick_winner              keep the highest score, and every score
```

## How to Run

```bash
pnpm exec tsx examples/ensemble-judge/main.ts
```

## What You'll See

A JSON result. The winner is the `opus` verdict at 0.92, and `scores` lists all
three judges.

## Read Next

- [docs/deliberation-as-composition.md](../../docs/deliberation-as-composition.md#ensemble-fan-out-then-pick)
  covers `ensemble`, and the sections after it cover `tournament`,
  `consensus`, and `adversarial`.
- [adversarial-build](../adversarial-build/) uses a panel like this one as the
  critic in a build-and-critique loop.
- [Lesson 12, From a Thought to a Flow](../../docs/learn/12-from-a-thought-to-a-flow.md#the-words-and-what-they-build)
  maps "pick the best of a few" and the other phrases you'd use for a flow
  onto the primitives that build them.
