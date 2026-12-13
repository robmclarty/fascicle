# bench-reviewer

The [reviewer](../agents/reviewer/) agent scored against three fixed cases, and
the scores checked against a saved baseline. `bench` runs the agent on each
case and has two judges score what it returns. `regression_compare` then holds
the report up to the baseline and fails the run when anything got worse.

![Terminal output of the bench-reviewer example](./screenshot.png)

## What It Teaches

Use this when you change a prompt or a model and need to know whether the agent
got worse before anyone else finds out.

The cases live in `bench/reviewer/cases.json` at the repo root, so the example
holds only the wiring. Each case is a diff with the severity and category of
the finding that a good review should raise. One of them is a SQL injection,
one is a function with no test, and one is a harmless rename that should raise
nothing. The two judges are plain functions:

- `flagged_correctly` scores 1 when some finding has the expected category. It
  abstains on a case that doesn't name one, which is the rename.
- `severity_match` scores 1 when the worst finding has the expected severity,
  or when the case expects none and the review raised none.

The baseline at `bench/reviewer/baseline.json` is checked in. A plain run
compares against it, and it exits with status 1 when a judge's mean score or
the pass rate drops, or when the cost rises more than 10%.

The engine is a stub written in `main.ts`. It picks a canned review by looking
for each case's diff in the prompt, so there is no network and no key. To score
a real model, swap `make_stub_engine()` for `create_engine({...})`.

## What You Need

Nothing but pnpm and Node 24 or newer. No key, no network, no model.

## Flow

`bench` is a function rather than a step, and the flow it runs is the single
`reviewer` step, so this tree draws the program around it.

```text
run_bench_reviewer       score the reviewer on bench/reviewer/cases.json
├─ bench                 run all three cases at once, then judge each output
│  ├─ reviewer           the model call, which the stub answers by case
│  ├─ flagged_correctly  pure: 1 if a finding has the expected category
│  └─ severity_match     pure: 1 if the worst severity is the expected one
├─ write_baseline        with WRITE_BASELINE=1, save the report and stop
└─ regression_compare    otherwise diff against baseline.json, exit 1 if worse
```

## How to Run

```bash
pnpm exec tsx examples/bench-reviewer/main.ts
```

To record a new baseline, which overwrites the checked-in one:

```bash
WRITE_BASELINE=1 pnpm exec tsx examples/bench-reviewer/main.ts
```

## What You'll See

The report's summary: the flow name, three cases, a pass rate of 1.000 (every
case ran without throwing), a mean score of 1 from each judge, a cost of zero,
and `no regressions vs baseline.` When a run regresses, it lists each metric
that got worse and exits with status 1.

## Read Next

- [docs/regression-testing-model-behavior.md](../../docs/regression-testing-model-behavior.md)
  covers `bench`, the judges, and what `regression_compare` counts as worse.
- [docs/testing.md](../../docs/testing.md) covers the stub engines that let a
  test like this run without a network.
- [Lesson 10, Test without a Network](../../docs/learn/10-test-without-a-network.md)
  teaches stubbing the engine instead of the flow.
