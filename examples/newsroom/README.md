# newsroom

The vocabulary tour. A brief goes in, a signed-off article comes out, and
every primary primitive appears once, in its suggested role, visible in one
builder. This is a tour rather than a template: a real app needs the subset
its problem calls for ([docs/blueprint.md](../../docs/blueprint.md),
anti-pattern 8).

![Terminal output of the newsroom example](./screenshot.png)

## What It Teaches

Use this when you've read about the primitives one at a time and want to see them working together, or when you're looking for the right tool for a job (retrying, falling back, taking a vote, pausing for a person) and want to see it in context.

The example has three layers, and [docs/leaf-arm-spine.md](../../docs/leaf-arm-spine.md) explains the idea behind them. The leaves are the model boundaries, which are `model_step` calls plus one `model_call` where the shell wants the usage numbers. The arms are named pieces built from primitives, such as research that hardens itself against a failing page, a draft that is chosen from several, and a fact-check that needs agreement. The spine is a `chain` that runs the arms in order with `ctx.call`, and it lists each one as `arm` metadata so that `describe.diagram` can draw the whole tree.

![A newsroom floor with its desks](../../docs/images/examples/newsroom.svg)

*Leaves are the lit lamps, arms are the desks, and one `chain` runs overhead to carry the record from desk to desk.*

## What You Need

Nothing but pnpm and Node 24 or newer. The example runs without a key against a stub engine that routes each call by the start of its system prompt.

## How to Run

```bash
pnpm exec tsx examples/newsroom/main.ts
```

## What You'll See

The described flow tree, then the run itself. It suspends at the editor gate, and `main` resumes it with a canned approval, so you also see the signed-off article with its cost line (the screenshot above).

The tree below keeps one row per composite. The real `describe` output is longer, because it also shows the plumbing inside `adversarial`, `ensemble_step`, and `consensus` (`scope`, `stash`, `use`, and the snapshot steps that feed them). Run the example to see all of it.

```text
chain
├─ inputs                      parallel: gather the corpus and the style guide at once
│  ├─ corpus  branch           is the brief an update?
│  │  ├─ then  prior_corpus    reuse the prior coverage, no fetching
│  │  └─ else  sequence        research, then widen the corpus
│  │     ├─ research           map: each url, two in flight; cached, timed out, retried, with an archive fallback
│  │     └─ widen              loop: add sources, max 3 rounds
│  └─ style  style_guide       the house style guide
├─ stage  gathered
│  ├─ outline                  a model picks the angle and the sections
│  ├─ article                  adversarial: draft, critique, until ship, max 3 rounds
│  │  ├─ build                 sequence: ensemble_step keeps the best-judged of a formal and a breezy draft
│  │  └─ critique              a model says ship or revise
│  ├─ verified                 consensus: three fact-checkers must agree, max 2 rounds
│  └─ headline                 a model_call that returns usage for the cost line
└─ stage  editorial
   ├─ signed                   suspend: wait for the editor to sign off
   └─ output                   render the article with its cost line
```

The `gathered` stage narrows the record to the brief, corpus, and style, and
the chain's `output` step renders the article markdown with its cost line.

Some vocabulary is deliberately absent from the builder. `chain` supersedes
the low-level state primitives `scope`, `stash`, and `use`, so they appear in
the full tree only as plumbing inside `adversarial`, `ensemble_step`, and
`consensus`. `tournament` and plain `ensemble` are pick-best variants (see
[ensemble-judge](../ensemble-judge/)). The self-improvement pair `improve` and
`learn` is also left out (see [improve](../improve/) and [learn](../learn/),
where `learn` runs over recorded trajectories, never in the request path).

## Read Next

- [docs/leaf-arm-spine.md](../../docs/leaf-arm-spine.md) explains the three layers.
- [docs/composition.md](../../docs/composition.md) and [docs/advanced-composition.md](../../docs/advanced-composition.md) cover each primitive that appears above.
- [Lesson 4, The Spine](../../docs/learn/04-the-spine.md) teaches `chain` step by step.
