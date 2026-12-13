# Red-Green-Refactor Harness

This example turns Kent Beck's test-driven loop into a program. For each behavior on a list, it drives Claude Code through one **Red, Green, Refactor** cycle: write one failing test, make it pass, then tidy up. Code checks every step, so the model can't skip ahead or "fix" a failure by editing the test.

It runs only on the `claude_cli` provider, so it needs the `claude` command and a Claude subscription. If you have no subscription, the same ideas work on a local model in [ollama-chat](../ollama-chat/), and with an OpenRouter key in [tool-loop](../tool-loop/). The tests of this example's flow use a stub engine and need no subscription at all.

![The stub-engine test suite passing](./screenshot.png)

## What It Teaches

LLMs love to write 90 tests in one edit and then write an implementation that passes all of them, which produces a pile of weak tests. The fix is to force one test, then its implementation, then the next test, and to verify each step with a check that the model can't fake. This harness wires that up with three guards:

- **The oracle** is a real `vitest run` against the toy module. The exit code is the only signal that each phase trusts.
- **The backstop** snapshots the `*.test.ts` files before RED and freezes them during GREEN and REFACTOR. RED passes only if exactly one new `it(...)` was added, and GREEN and REFACTOR pass only if no test file changed.
- **The loop bound** is an `adversarial` loop with `max_rounds: 4` for GREEN, inside a 10 minute `timeout` around the whole cycle for each behavior.

![A traffic light for red, green, and refactor](../../docs/images/examples/red-green-refactor.svg)

*Each stage of the chain runs in order and must satisfy vitest, and the one test that red adds stays locked under glass through green and refactor.*

Use this when you want to see how a model's work can be fenced in by code: ports for the outside world, a flow that only composes, and tests that script the whole cycle with no subprocess.

## What You Need

- The `claude` command on your PATH, signed in (run `claude` and use `/login`, or run `claude setup-token`). The harness drives Claude Code as a subprocess through the `claude_cli` adapter.
- pnpm and Node 24 or newer.

## How to Run

From the repo root:

```bash
pnpm install                                        # picks up the example workspace package
pnpm --filter @repo/example-red-green-refactor rgr  # runs main.ts
```

To run just the toy's vitest by hand and see the oracle on its own:

```bash
pnpm --filter @repo/example-red-green-refactor test:toy
```

## What You'll See

The harness takes each behavior from `src/behaviors.ts` in turn and runs one cycle on it. Trajectory logs land in `examples/red-green-refactor/.trajectory/<behavior_id>.jsonl`, one file per behavior. The toy calculator in `toy/src/` grows one test and one implementation at a time. To see the same transitions without spending anything, run the example's own tests from the repo root with `pnpm exec vitest run examples/red-green-refactor/src --reporter=verbose`. They script a stub engine through RED, GREEN, and REFACTOR, and the screenshot above shows that run.

## Layout

Laid out per [docs/blueprint.md](../../docs/blueprint.md): one composition layer, one `create_engine` call site, markdown prompts, IO behind ports.

```text
examples/red-green-refactor/
├── package.json            workspace package; declares vitest + tsx
├── vitest.config.ts        runs the toy's tests only
├── rules/                  the blueprint's ast-grep rules (pnpm check:rules)
├── src/
│   ├── main.ts             the shell, iterates SEED_BEHAVIORS one at a time
│   ├── flow.ts             THE composition layer: the RGR cycle as one Step
│   ├── engine.ts           the only create_engine call site
│   ├── types.ts            Behavior, TestVerdict, Snapshot, FlowModels
│   ├── messages.ts         per-phase user messages (format_*)
│   ├── backstop.ts         pure structural assertions over snapshots
│   ├── behaviors.ts        the seed list of behaviors to drive
│   ├── prompts/
│   │   ├── coder.md        the coder role, as markdown with frontmatter
│   │   └── load.ts         frontmatter + body loader
│   ├── stages/
│   │   └── coder.ts        make_coder_step: the one model_step factory
│   ├── services/
│   │   ├── vitest.ts       spawns vitest, returns TestVerdict (TestOracle port)
│   │   └── snapshot.ts     reads the toy's test files (Snapshotter port)
│   └── __tests__/
│       └── flow.test.ts    the whole cycle, stub engine + scripted ports
└── toy/
    └── src/
        ├── calculator.ts          empty stub the agent fills in
        └── calculator.test.ts     placeholder sanity test
```

The oracle and the snapshotter reach `flow.ts` as ports on `FlowEnv` rather than being called directly, which is what lets `__tests__/flow.test.ts` script a phase sequence (RED fails, GREEN passes, REFACTOR edits a test) and assert the harness reacts correctly, without spawning a subprocess or running a test suite inside a test suite.

## Flow

Each behavior from `src/behaviors.ts` runs through this tree once:

```text
timeout                                 give up on the behavior after 10 minutes
└─ chain
   ├─ before_red                        snapshot the toy's test files
   ├─ stage  red
   │  ├─ red_ask                        ask for exactly one new failing test
   │  │  └─ coder_call                  the coder edits the toy, one-line reply
   │  ├─ red_verdict                    run the tests
   │  │  └─ run_tests                   vitest on the toy; exit code decides
   │  ├─ assert_red                     throw unless vitest failed
   │  ├─ after_red                      snapshot the test files again
   │  └─ one_test_added                 throw unless exactly one test was added
   ├─ stage  green
   │  ├─ green                          make the new test pass
   │  │  └─ adversarial                 compose: until green, at most 4 rounds
   │  │     └─ loop
   │  │        ├─ scope
   │  │        │  ├─ stash
   │  │        │  │  └─ snapshot        step
   │  │        │  ├─ to_build_input     step
   │  │        │  ├─ green_round        ask for a minimal fix, then run vitest
   │  │        │  │  ├─ coder_call      the coder edits the toy, one-line reply
   │  │        │  │  └─ run_tests       vitest on the toy; exit code decides
   │  │        │  └─ use
   │  │        └─ guard  scope
   │  │           ├─ stash
   │  │           │  └─ snapshot        step
   │  │           ├─ extract_candidate  step
   │  │           ├─ green_verdict      pass when vitest passed; tail as notes
   │  │           └─ use
   │  ├─ assert_green_converged         throw if GREEN ran out of rounds
   │  └─ green_tests_frozen             throw if a test file changed since RED
   └─ stage  refactor
      ├─ refactor_ask                   ask for an optional cleanup
      │  └─ coder_call                  the coder edits the toy, one-line reply
      ├─ refactor_verdict               run the tests
      │  └─ run_tests                   vitest on the toy; exit code decides
      ├─ assert_still_green             throw unless vitest still passes
      ├─ refactor_tests_frozen          throw if a test file changed since RED
      └─ output                         step
```

The rows under `adversarial` that show no description are the composite's own machinery. The first `scope` builds a candidate through `green_round`, and the `guard` scope critiques it through `green_verdict` and ends the loop once vitest passes.

## How the Flow Is Built

The cycle is a single `chain` whose stage barriers mark the three phases; the behavior and both snapshots thread through typed bindings, so each phase reads exactly what it names:

```ts
chain<Behavior, 'behavior'>('behavior')
  .step('before_red', () => env.snapshot())
  .stage('red')       // ask → run tests → assert red → exactly one new it(...)
  .stage('green')     // adversarial loop until vitest green; tests must be frozen
  .stage('refactor')  // optional cleanup; tests must still pass and remain frozen
  .output(() => undefined);
```

GREEN uses Fascicle's `adversarial` composer:

```ts
adversarial<Behavior, TestVerdict>({
  build: step('green_round', async (i, ctx) => {
    await ctx.call(ask, format_green_message(i.input, i.prior));  // sees prior verdict on retry
    return ctx.call(run_tests, undefined);
  }),
  critique: step('green_verdict', (v) => ({ verdict: v.passed ? 'pass' : 'fail', notes: v.tail })),
  accept:    (c) => c.verdict === 'pass',
  max_rounds: 4,
});
```

The whole cycle is wrapped in `timeout(cycle, 10 * 60 * 1000)` so a stuck behavior cannot burn the whole budget.

## Tuning the Loop

- **Behaviors.** Edit `src/behaviors.ts`. Each entry is one slice of intent, the prompt + backstop force the agent to add one test for it before any implementation appears.
- **GREEN budget.** `GREEN_MAX_ROUNDS` in `src/flow.ts`. Each round is one full prompt + vitest run; raise it for harder behaviors, lower it to fail faster on stuck ones.
- **Per-behavior timeout.** `PER_BEHAVIOR_TIMEOUT_MS` in `src/flow.ts`.
- **Backstop strictness.** `assert_one_test_added` and `assert_tests_unchanged` in `src/backstop.ts`. The current rule is "+1 net test definitions in RED; zero byte changes to test files in GREEN/REFACTOR." Loosen if your domain genuinely needs paired tests per slice.

## Final Gate

The harness's per-phase oracle is `vitest`. It is the inner-loop signal, not the project "done" signal. After a full run, run the project gate as the contract requires:

```bash
pnpm check:all
```

## Read Next

- [docs/advanced-composition.md](../../docs/advanced-composition.md) covers `adversarial`, the loop that GREEN uses.
- [docs/testing.md](../../docs/testing.md) explains the stub engine that the flow test relies on, and [lesson 10, Test without a Network](../../docs/learn/10-test-without-a-network.md) teaches it step by step.
- [docs/blueprint.md](../../docs/blueprint.md) describes the layout above.
