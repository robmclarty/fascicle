# Deliberation as a Composition Primitive

Multi-agent deliberation isn't a framework feature. It's composition, and you already have the pieces.

By "deliberation" we mean the patterns that run several attempts at the same task and adjudicate between them, whether that means keeping the best of N, running a bracket, looping until the attempts agree, or building and critiquing until a judge accepts. Other frameworks ship these as bespoke orchestrators with their own lifecycle, their own state, and their own way of being configured. Fascicle ships them as ordinary `Step<i, o>` values assembled from the [23 primitives](./composition.md). Nothing in `ensemble_step`, `ensemble`, `tournament`, `consensus`, or `adversarial` is beyond what you could have written yourself with `parallel`, `loop`, `scope`, and `compose`. (Which of them to reach for first is a separate question: [leaf-arm-spine.md](./leaf-arm-spine.md) names `ensemble_step`, `consensus`, and `adversarial` as the primary arms, and [advanced-composition.md](./advanced-composition.md) covers when plain `ensemble` and `tournament` earn their keep. This page is about how all of them decompose.)

That's the whole claim, and it has consequences. Read [concepts.md](./concepts.md) first if "everything is a `Step<i, o>`" isn't yet reflexive; the rest of this page assumes it.

## The Invariant, Restated for Deliberation

Every composer takes one or more `Step<i, o>` values and returns a single `Step`. A deliberation composite is a composer like any other. So:

- **It substitutes anywhere a plain step does.** `ensemble(...)` is a `Step`. You can wrap it in `retry`, drop it into a `sequence`, feed it to `map`, or hand it to `run`. Nothing about it being "multi-agent" changes its surface.
- **It carries no hidden state.** The state that a deliberation needs (the prior candidate, the critique notes, the round's results) is threaded explicitly through `scope` / `stash` / `use` inside the composite's own implementation, not parked in a closure or an instance field. Two unrelated runs of the same composite share nothing. (That raw state tier is internal plumbing here; in your own flows, `chain` is the typed front door over the same idea.)
- **It's introspectable.** A composite is a tree of plain objects. `describe(step)` walks it. Its trajectory shows the `parallel` fan-out and the `loop` rounds it is actually made of, because that is what it is actually made of.

Here's the substitutability point as code. An `ensemble_step` is a `Step`, so `retry` wraps it with no special casing. This is the primary pick-best arm: each member answers, a scoring step grades every answer, and the best grade wins.

<!-- snippet: check -->
```typescript
import { ensemble_step, retry, run, step } from 'fascicle';

// Two attempts at the same task. The scorer is itself a step, so in a real
// flow it could be a model judge with its own span; here it just measures length.
const guess = ensemble_step({
  members: {
    short: step('short', (n: number) => 'x'.repeat(n)),
    long: step('long', (n: number) => 'x'.repeat(n * 2)),
  },
  score: step('score', (text: string) => ({ length: text.length })),
  rank_by: (scored) => scored.length,
  project: (r) => r.winner,
});

// `guess` is a Step<number, string>, so `retry` treats it as the opaque step
// it is.
const robust = retry(guess, { max_attempts: 3 });

await run(robust, 4); // 'xxxxxxxx'
```

Look at the `project` line. Without it, `ensemble_step` returns a small result envelope that carries the winner, its structured score, and the score of every member. That envelope is the only difference between a deliberation composite and a plain step, and it changes nothing structural: the result is still a `Step`, so every composer still accepts it. When a flow wants the domain value instead of the wrapper, every deliberation composite takes a `project` option that unwraps the envelope at the source (`project: (r) => r.winner`), so the steps downstream see a plain string. The un-projected form is what we'll lean on below, because it makes the nesting visible.

Plain `ensemble` is the same idea with one change, which is that its scorer is a plain function (`score: (text) => text.length`) instead of a step. It returns `{ winner, scores }`, and it takes the same `project` option.

## The Shipped Composites

All of them live in [`src/composites/`](../src/composites/) and are re-exported from `fascicle`. They aren't in `core` because they're conveniences, not architectural primitives. Their source is meant to be read; it's the canonical record of how a deliberation pattern decomposes.

The four that follow split evenly, since two are a fan-out plus a reducer and two are a bounded loop. None of them is more than that, and none of them is closed to you. `ensemble_step`, the primary pick-best, is `ensemble`'s shape with one substitution. The scorer is itself a `Step` (a model judge with its own span) instead of a plain function, so everything said about `ensemble` below reads across to it.

### `ensemble`: Fan Out, Then Pick

`ensemble({ members, score, select? })` runs every member concurrently with the same input, scores each result, and returns the highest (or `select: 'min'`) scorer plus the full score map.

The assembly, in essence:

```typescript
// src/composites/ensemble.ts, distilled
compose(sequence([parallel(members), pick_winner]), { name });
```

`parallel(members)` is the fan-out, and it runs the named map of steps concurrently and returns their results keyed by name. `pick_winner` is a single `step` that scores each result and selects. `compose(..., { name })` labels the whole thing so it shows up by intent in a trajectory rather than as an anonymous `sequence`. Cancellation, concurrency, and abort propagation aren't re-implemented; they're inherited from `parallel`'s contract.

It returns `Step<i, EnsembleResult<o>>` where `EnsembleResult<o>` is `{ winner: o, scores: Record<string, number> }`.

### `tournament`: Fan Out Once, Then Reduce Pairwise

`tournament({ members, compare })` also fans out every member once, then runs a single-elimination bracket over the settled results. `compare(a, b)` is a function over two member *results* that returns `'a'` or `'b'`: the result that advances. An odd count yields a bye. It returns `{ winner, bracket }`, where `bracket` is the list of every match record.

```typescript
// src/composites/tournament.ts, distilled
compose(sequence([parallel(members), run_bracket]), { name });
```

Here is the detail worth internalizing. The bracket doesn't re-run members. The members produce their candidates once, concurrently, and the `compare` calls operate on those already-computed values. A tournament is a fan-out followed by a reduction over fixed data, not a sequence of fresh matches.

### `consensus`: Loop until the Attempts Agree

`consensus({ members, agree, max_rounds })` runs every member concurrently, checks whether `agree(results)` holds, and if not, re-runs all of them, up to `max_rounds`. It returns `{ result, converged }`. Non-convergence is reported as `converged: false`, not thrown.

This is the first one built on `loop` rather than `parallel` alone:

```typescript
// src/composites/consensus.ts, distilled
compose(loop({
  init: (input) => ({ input, results: {} }),
  body: /* scope: run parallel(members) on the carried input */,
  guard: /* step: { stop: agree(results), state } */,
  finish: (state, { converged }) => ({ result: state.results, converged }),
  max_rounds,
}), { name });
```

`finish` is where the result shape is decided, so `loop` returns exactly what it projects, and its second argument carries the iteration's outcome, which is how `converged` reaches the caller without a second envelope around it.

The `body` is itself a `scope([...])` block that stashes the round's state, extracts the original input, runs `parallel(members)`, and folds the results back into the carried state. The point of routing the input through `scope` / `stash` / `use` is that each round gets the same input, and the members stay unmodified user-supplied `Step` values. The loop owns the iteration; the members own nothing about it.

### `adversarial`: Build, Critique, Repeat

`adversarial({ build, critique, accept, max_rounds })` runs up to `max_rounds` rounds, and each one builds a candidate (handed the prior candidate and critique notes once they exist), critiques it, and checks `accept`. It returns `{ candidate, converged, rounds }`.

Its source file carries a note in the header that tells you to read it as documentation. It's the canonical example of a composite you could have built yourself, because nothing about it is privileged. The entire implementation is a `loop` whose `body` is the `build` step wrapped in `scope` (to thread the prior candidate forward) and whose `guard` runs the `critique` step and evaluates `accept`:

```typescript
// src/composites/adversarial.ts, distilled
compose(loop({
  init: (input) => ({ input }),
  body: /* scope: build a candidate from { input, prior?, critique? } */,
  guard: /* scope: critique the candidate, stop when accept(notes) */,
  finish: (state, { converged, rounds }) => ({ candidate: state.candidate, converged, rounds }),
  max_rounds,
}), { name });
```

`build` is a `Step<{ input, prior?, critique? }, candidate>`. `critique` is a `Step<candidate, { notes, ... }>`. Both are yours. The composite supplies only the plumbing that loops them and threads state between rounds, and that plumbing is the same `scope` / `stash` / `use` you'd reach for in your own code. If you wanted a fifth pattern, you'd write it the same way, and it would substitute in the same places.

For runnable versions against real models, see the recipes in [cookbook.md](./cookbook.md), which cover picking the best of N with a model judge, build-and-critique, consensus of N runs, tournament of candidates.

## Nesting Is Free

Because each composite returns a `Step`, a composite can be a member of another composite. No integration is needed. A tournament of ensembles is a tournament whose members happen to be ensembles, and whose result type is therefore the ensemble's result envelope:

<!-- snippet: check -->
```typescript
import { create_engine, ensemble, model_step, tournament } from 'fascicle';

// Any provider works here; an open model through OpenRouter keeps a
// four-leaf bracket cheap.
const engine = create_engine({
  providers: { openrouter: { api_key: process.env.OPENROUTER_API_KEY! } },
});

const draft = (id: string, system: string) =>
  model_step({ engine, id, model: 'meta-llama/llama-3.3-70b-instruct', system });

// An ensemble is a Step. Score its members, keep the winner.
const panel = (prefix: string) =>
  ensemble({
    members: {
      terse: draft(`${prefix}_terse`, 'Write a terse tagline.'),
      bold: draft(`${prefix}_bold`, 'Write a bold tagline.'),
    },
    score: (text: string) => text.length,
  });

// A tournament whose members are ensembles. The inner winner is the outer
// candidate; the outer `compare` reads the ensemble's result envelope. No
// special-casing makes the nesting work.
const bracket = tournament({
  members: { left: panel('left'), right: panel('right') },
  compare: (a, b) => (a.winner.length >= b.winner.length ? 'a' : 'b'),
});
```

`bracket` is a `Step<string, TournamentResult<EnsembleResult<string>>>`. The types stack mechanically because each composite is just a step that wraps its members' output in one more envelope. You can keep going: an ensemble of tournaments, a consensus over adversarial loops. The surface never widens, which is the same property [concepts.md](./concepts.md) claims for the primitives, now extended to deliberation. (In an app you'd usually flatten each layer with `project`. `panel` projecting `r.winner` gives the tournament plain strings to compare, but the un-projected stack is the honest picture of what nesting composes.)

## One Honest Limit: Cancellation Granularity

One open design question remains here, and overclaiming would undercut the rest.

`ensemble`, `ensemble_step`, `tournament`, and `consensus` inherit `parallel`'s abort semantics, so when the run's abort signal fires, every in-flight child is cancelled. That's the right default for "score all of them" and "run until they agree." It isn't obviously right for every deliberation. A pattern that only needs the first acceptable answer would want the opposite, which is to let the first resolver win and preemptively cancel its siblings. That's `race` semantics, and Fascicle doesn't ship it yet (see the roadmap's [open design questions](./roadmap.md), and the `race` entry in [`src/core/BACKLOG.md`](../src/core/BACKLOG.md)). The promotion bar is high on purpose, and a composer earns a place only when its pattern recurs across unrelated flows and is awkward to express today.

So the claim is bounded. Today's composites cancel all-or-nothing on abort, and the finer-grained "first wins, cancel the rest" control is a parked decision, not a shipped feature. That bound doesn't touch the thesis. Whatever cancellation granularity eventually lands will land as another composer built from the same primitives. It will return the same `Step<i, o>` and substitute in the same places. Deliberation was composition before that decision, and it will be composition after.

## Further Reading

- [concepts.md](./concepts.md) for step-as-value, run context, trajectories, and cancellation.
- [leaf-arm-spine.md](./leaf-arm-spine.md) for where each deliberation composite sits in a flow (they're arms).
- [advanced-composition.md](./advanced-composition.md) for when plain `ensemble` and `tournament` beat `ensemble_step`.
- [composition.md](./composition.md) for the full composition surface and every primitive's signature.
- [cookbook.md](./cookbook.md) for runnable deliberation recipes against real models.
- [api-reference.md](./api-reference.md) for the public surface at a glance.
- [regression-testing-model-behavior.md](./regression-testing-model-behavior.md) for the companion essay on scoring and regression-testing what these composites produce.
