# SWE-bench Smoke Harness

This example runs a model against 5 real bug reports from SWE-bench Verified
and records the patch it writes for each. It exercises the sandbox and judge
seams, so that moving to the full 500-instance benchmark is a change in scale
and not a change in shape.

![Terminal output of the swebench example](./screenshot.png)

## What It Teaches

A benchmark run is a flow like any other: one step per case, a sandbox that
each case gets for itself, structured results, and a report that you can
compare run to run. Use this when you need to measure an agent against a fixed
set of problems, or when you want to see the blueprint's escape hatch (a flow
that is one named `step`) used on purpose.

## What It Does

1. Loads 5 vendored instances from `src/instances.ts` (real `instance_id`s
   pulled from the SWE-bench Verified set).
2. Per instance: builds a per-case `Sandbox`, hands the model a tool surface
   (`read_file`, `write_file`, `run_command`, `list_files`, `grep_files`),
   lets it iterate up to 30 steps, then captures `git diff` against the base
   commit.
3. Writes predictions to `predictions.jsonl` in the exact shape SWE-bench
   eval consumes.
4. Optionally shells out to `sb-cli` to score resolution rate.

## Layers

Module split per [docs/blueprint.md](../../docs/blueprint.md).

| Layer              | File                  | Role                                                    |
| ------------------ | --------------------- | ------------------------------------------------------- |
| Instance fixtures  | `src/instances.ts`    | 5 vendored cases; swap for HF loader at scale.          |
| Types              | `src/types.ts`        | Wire shapes (`SweBenchInstance`, `Prediction`, and so on). |
| Engine             | `src/engine.ts`       | The only `create_engine` site; provider + model defaults.|
| Sandbox seam       | `src/sandbox.ts`      | `Sandbox` interface + `local`/`docker`/`noop` impls.    |
| Tools              | `src/tools/`          | One file per tool, all closing over the sandbox; caps in `limits.ts`. |
| Prompt             | `src/prompts/solver.md` | The solver role as markdown, loaded by `prompts/load.ts`. |
| Message            | `src/messages.ts`     | `format_solve_message`: the per-case user message.      |
| Solve flow         | `src/flow.ts`         | The `Step<SweBenchInstance, Prediction>` itself.        |
| Judges + eval      | `src/judge.ts`        | Cheap in-bench judges + `sb-cli` shellout.              |
| Driver             | `src/main.ts`         | CLI entry. Writes predictions/report/trajectories.      |

`flow.ts` is one named `step` rather than a composition, which is the blueprint's
documented escape hatch: the tool surface closes over a per-case sandbox handle
that only exists at runtime, so the wiring cannot be expressed statically. The
step body stays wiring-only, with formatting, engine construction, and the tool
surface each in their own module.

Drawn with `describe.diagram`, the whole flow is that one step:

```text
solve_instance  sandbox the case, model edits it, capture the git diff
```

The tree stops at `solve_instance` because the body builds its sandbox, and the
tools around it, at runtime and then calls `engine.generate` directly, so no step
exists before the body runs for it to declare as an arm. The tree holds no `map`
over instances either: `main.ts` passes this step to `bench`, which runs it once
per case from outside the flow.

## Sandboxes

The harness ships three sandbox factories. Pick with `SWEBENCH_SANDBOX`:

- **`noop`** (default): creates an empty tmpdir as the workdir; tools return
  empty stubs. Lets you smoke-test the flow wiring without git or Docker. The
  model is still invoked under the default provider, so the smoke spends
  tokens. Resolution rate will be 0.
- **`local`**: shallow-clones the repo at `base_commit` into a tmpdir on the
  host and runs tools against host filesystem. Cheap to iterate on but no
  isolation; assumes the repo's runtime is already installed.
- **`docker`**: stub. Wire up `dockerode` (or `spawn('docker', ...)`) against
  the prebuilt `swebench/sweb.eval.x86_64.<instance_id>` images. This is the
  shape required for real eval; see TODO in `sandbox.ts`.

## Judges

Two layers, kept separate on purpose.

**In-bench (cheap, every run):**

- `patch_nonempty`: did the agent emit any diff at all?
- `patch_shape`: does the output look like a unified diff?

These tell you "the agent is producing output of the right shape." They do
**not** tell you the patch is correct. Use them as the inner-loop signal
during prompt/flow iteration.

**Out-of-band (expensive, decision point):**

- `evaluate_with_sb_cli` writes predictions and invokes `sb-cli submit
  swe-bench-verified <run_id>`. Parses the returned report and computes
  resolution rate. This is the number that compares against the public
  leaderboard.

Enable with `SWEBENCH_RUN_EVAL=1`. Requires `sb-cli` on PATH and a
configured account (`pip install sb-cli && sb-cli configure`).

## Providers

Pick one via `SWEBENCH_PROVIDER`:

- **`claude_cli`** (default): OAuth via the locally logged-in `claude`
  binary. No API key, billed against your Claude account. Each case spins
  up a fresh per-instance engine with `default_cwd` pointed at the sandbox
  workdir, so the CLI's built-in Read/Write/Edit/Bash tools operate inside
  the sandbox. The example's own Sandbox-bound tools are skipped, because
  `execute` closures can't cross the subprocess boundary anyway. Override
  the model with `SWEBENCH_MODEL=opus` (default `sonnet`, both names that
  only the CLI resolves) and the effort with `SWEBENCH_EFFORT=high`
  (default `medium`).
- **`anthropic`**: requires `ANTHROPIC_API_KEY`. One shared engine, and the
  flow adds the example's Sandbox-bound tools to every model call. The API
  needs a full model id and not a CLI alias, so the default is a concrete
  Sonnet id from `src/engine.ts`. Override it with `SWEBENCH_MODEL=<model id>`.

## What You Need

- For `claude_cli`: `claude` on PATH and authenticated (`claude auth login`).
- For `anthropic`: `ANTHROPIC_API_KEY` in your environment.
- For `SWEBENCH_SANDBOX=local`: `git` on PATH and network access for clone.
- For real eval: `sb-cli` installed and configured (or the local
  `swebench.harness.run_evaluation` Python harness with Docker).

## How to Run

```bash
# Default smoke: flow wiring only, no repo clones (still invokes the model).
pnpm --filter @repo/example-swebench swebench

# Real attempts against host filesystem (still no Docker).
SWEBENCH_SANDBOX=local pnpm --filter @repo/example-swebench swebench

# Target a single instance.
SWEBENCH_SANDBOX=local SWEBENCH_INSTANCE=astropy__astropy-12907 \
  pnpm --filter @repo/example-swebench swebench

# Swap to the API provider.
SWEBENCH_PROVIDER=anthropic SWEBENCH_SANDBOX=local \
  pnpm --filter @repo/example-swebench swebench

# Full smoke with sb-cli scoring.
SWEBENCH_SANDBOX=local SWEBENCH_RUN_EVAL=1 \
  pnpm --filter @repo/example-swebench swebench
```

## What You'll See

Each run writes to `examples/swebench/.runs/<run_id>/`:

```text
predictions.jsonl     # input to sb-cli / swebench eval harness
report.json           # the BenchReport with per-case scores and cost
trajectories/*.jsonl  # one filesystem_logger output per case
eval.json             # the sb-cli report (when SWEBENCH_RUN_EVAL=1)
```

## Scaling beyond Five Instances

Swap `SMOKE_INSTANCES` for a HuggingFace dataset loader:

```ts
import { load_dataset } from '@huggingface/hub'
const ds = await load_dataset('princeton-nlp/SWE-bench_Verified', { split: 'test' })
```

Bump `concurrency` in `main.ts` once the per-case sandbox cost (Docker pull
or git clone) is amortized. SWE-bench Verified leaderboard runs typically
use 4-8 concurrent workers; cranking higher tends to flake tests under
container memory pressure.

## What This Does Not Prove

- Resolution rate on 5 instances is noise. Don't compare numbers under
  ~50 cases.
- The `noop` and `local` sandboxes are not the SWE-bench-canonical sandbox;
  only Docker matches the public leaderboard exactly. Treat smoke results
  as "harness shape works," not "Fascicle scored X%."
- The cheap in-bench judges measure shape, not correctness. A patch can be
  100% shape-correct and 0% issue-resolving.

When you're ready to commit a baseline, run on the full Verified set with
the Docker sandbox, write the resulting `report.json` to
`bench/swebench/baseline.json`, and gate future runs against it via
`regression_compare`.

## Read Next

- [docs/regression-testing-model-behavior.md](../../docs/regression-testing-model-behavior.md) covers `regression_compare`, which gates future runs against a baseline, and [docs/api-reference.md](../../docs/api-reference.md) lists `bench`, which runs the cases.
- [docs/blueprint.md](../../docs/blueprint.md) explains the layer split above, including the escape hatch that `flow.ts` uses.
- [Lesson 14, Give the Model Hands](../../docs/learn/14-give-the-model-hands.md) teaches the tool surface that each case gets.
