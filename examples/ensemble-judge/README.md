# ensemble-judge

**What it teaches:** the "pick the best of N" pattern. Several judges score the same input, and the one with the highest confidence wins.

**Use this when** you want a second opinion from several judges, or you want to choose the best of several answers.

![Terminal output of the ensemble-judge example](./screenshot.png)

Three stand-in judges score a shared input, and the winner is the one with the highest confidence. The `ensemble` composite keeps every judge's score, not only the winner's.

![Three judges holding up scorecards](../../docs/images/examples/ensemble-judge.svg)

*Every member scores the same brief at once, the highest card wins, and `ensemble` keeps all the scores beside the winner.*

## What You Need

Nothing. Every step is a deterministic stub, so there is no engine, no network, and no model call.

## Flow

```text
ensemble                       compose: highest confidence wins; all scores kept
└─ sequence
   ├─ parallel
   │  ├─ opus  judge_opus      stub verdict at confidence 0.92
   │  ├─ sonnet  judge_sonnet  stub verdict at confidence 0.81
   │  └─ gemini  judge_gemini  stub verdict at confidence 0.74
   └─ pick_winner              step
```

## Run

```bash
pnpm exec tsx examples/ensemble-judge/main.ts
```

## Read Next

- [Deliberation as composition](../../docs/deliberation-as-composition.md): ensembles, judges, and tournaments.
- [Lesson 3: Fan Out, Choose, Repeat](../../docs/learn/03-fan-out-choose-repeat.md).
