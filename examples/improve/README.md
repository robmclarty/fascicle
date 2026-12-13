# improve

A loop that tries to beat its own best answer one round at a time, and knows
when to give up. The problem is a toy on purpose: it walks one integer toward
7, so the stopping rule is the only thing left to look at.

![Terminal output of the improve example](./screenshot.png)

## What It Teaches

`improve` is a hill climb. `seed` gives it a starting candidate and a score,
then every round `propose` offers a new candidate built from the best one so
far, and `score` grades it. A candidate replaces the best one only when it
scores higher. The run stops when `patience` rounds in a row bring no
improvement (a plateau), or when it reaches `max_rounds`, whichever comes
first.

Here the seed is `0`, `propose` returns the best value plus one, and `score`
is `-(value - 7)^2`, which is zero at the target and negative everywhere else.
The budget is `{ max_rounds: 12, patience: 2 }`.

Use this when quality is a number that you're trying to push up, such as a
test pass rate or an eval score, and you want the loop to stop by itself once
it stops getting better. When "good enough" is a critic's yes or no instead of
a number, `adversarial` is the simpler loop.

Every step is pure TypeScript: no engine layer, no network, no LLM calls.

## What You Need

Nothing but pnpm and Node 24 or newer. No key, no network, no model.

## Flow

`describe` prints a deeper tree than this, with the `stash` and `use` steps
that carry the state from round to round and the `ensemble_step` plumbing
inside each round. This one keeps the parts you'd recognize from the code.

```text
improve              compose: stop on 2 flat rounds, or after 12
└─ scope             hold the best candidate for the whole run
   ├─ seed           start at 0, which scores -49
   ├─ loop           one round per pass, 12 at most
   │  ├─ scope       one round: snapshot the state, propose, score, keep the better
   │  │  └─ improve_round  compose: propose a value, then score it
   │  └─ improve_guard     stop once 2 rounds in a row brought no progress
   └─ improve_stop   record why it stopped and return the result
```

## How to Run

```bash
pnpm exec tsx examples/improve/main.ts
```

## What You'll See

Why it stopped, how many rounds it used, the best value, and every round's
candidate. A `+` marks a round whose candidate became the new best. Rounds 1
to 7 climb from 1 to 7. Round 8 proposes 8, which scores worse, so the best
stays at 7 and round 9 proposes 8 again. That's two flat rounds, so the run
stops by `plateau` after 9 rounds with the best at `value=7 score=0`.

## Read Next

- [docs/advanced-composition.md](../../docs/advanced-composition.md#improve-and-learn-the-self-improvement-pair)
  covers `improve` and its offline partner `learn`, and when to reach for
  each.
- [learn](../learn/) is the offline half, which reads recorded runs instead of
  running new rounds.
- [adversarial-build](../adversarial-build/) is the build and critique loop to
  try first when a critic decides what's good enough.
