# bench-reviewer

**What it teaches:** how to score an agent against a fixed set of cases, and how to catch a regression against a saved baseline.

**Use this when** you change a prompt or a model, and you need to know whether the agent got worse.

![Terminal output of the bench-reviewer example](./screenshot.png)

The `bench` primitive runs the markdown-defined [reviewer](../agents/reviewer/) agent on each case. The cases live in `bench/reviewer/cases.json` at the repo root, so this file stays focused on the wiring. Two judges score each case. One checks that at least one finding has the expected category. The other checks that the worst finding has the expected severity.

The engine is a stub that returns canned findings keyed by case id, so there is no network and no key. To run against a real provider, swap `make_stub_engine` for `create_engine({...})`.

## What You Need

Nothing. The engine is a stub.

## Flow

`bench` is a function rather than a step, and the flow it runs is the single `reviewer` step, so this tree draws the program around it.

```text
run_bench_reviewer       score the reviewer on bench/reviewer/cases.json
├─ bench                 run all three cases at once, then judge each output
│  ├─ reviewer           the model call; the stub picks a canned reply by case
│  ├─ flagged_correctly  pure: 1 if a finding has the expected category
│  └─ severity_match     pure: 1 if the worst severity is the expected one
├─ write_baseline        with WRITE_BASELINE=1, save the report and stop
└─ regression_compare    otherwise diff against baseline.json, exit 1 if worse
```

## Run

```bash
WRITE_BASELINE=1 pnpm exec tsx examples/bench-reviewer/main.ts
pnpm exec tsx examples/bench-reviewer/main.ts
```

The first command records a baseline. Later runs compare against `bench/reviewer/baseline.json` and exit with status 1 on a regression.

## Read Next

- [Testing](../../docs/testing.md): how Fascicle tests its own flows.
- [Lesson 10: Test without a Network](../../docs/learn/10-test-without-a-network.md).
