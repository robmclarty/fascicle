# adversarial-build

**What it teaches:** the build-and-critique loop. A candidate is built, a panel of judges scores it, and the loop repeats until the panel passes it or the round limit runs out.

**Use this when** you want to see the loop pattern in action before you wire in real models.

![Terminal output of the adversarial-build example](./screenshot.png)

Here the judges form an ensemble (a group of judges that run side by side), and the most confident verdict wins. Every step is a deterministic stub, so the example runs with no engine, no network, and no model call.

![A boxing match between build and critique](../../docs/images/examples/adversarial-build.svg)

*`adversarial` runs build and critique round after round until accept sees a pass, and if round III ends without one, it reports `converged: false`.*

## What You Need

Nothing.

## Flow

This tree keeps one row per composite. `describe` prints the full tree, including the `scope`, `stash`, and `use` steps that hold state between rounds, and this page leaves those out.

```text
adversarial  compose: rebuild until the judges pass, at most 3 rounds
└─ loop       one round per pass: build the candidate, then guard it
   ├─ scope   the build round: a stub that wraps the brief as a candidate
   └─ guard   scope: the judges score the candidate
      └─ ensemble  compose: the most confident judge wins
         ├─ judge_opus    stub: pass at confidence 0.9
         ├─ judge_sonnet  stub: pass at confidence 0.8
         └─ judge_haiku   stub: pass at confidence 0.6
```

## Run

```bash
pnpm exec tsx examples/adversarial-build/main.ts
```

## Read Next

- [Deliberation as composition](../../docs/deliberation-as-composition.md): loops, judges, and ensembles.
- [Lesson 9: Many Ways to Think](../../docs/learn/09-many-ways-to-think.md).
