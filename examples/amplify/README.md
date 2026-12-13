# amplify: a Self-Improvement Loop on Fascicle

Amplify takes one starter file and makes it better, round after round, with a score that you define. Each round it asks a model for several rewrites, tests every rewrite, keeps the best one only if it beats the current file, and stops when it runs out of rounds, time, or progress.

Amplify runs only on the `claude_cli` provider, which means it needs the `claude` command and a Claude subscription. If you have no subscription, start with [ollama-chat](../ollama-chat/), which runs on a local Ollama model, or [tool-loop](../tool-loop/), which needs an OpenRouter key.

![fascicle-diagram output for the amplify flow](./screenshot.png)

To see the flow without the `claude` command, run `pnpm diagram` from this folder, or `pnpm --filter @repo/example-amplify diagram` from the repo root. It prints the tree above, drawn from what the code builds today. The command reads `src/diagram.ts`, which builds the flow on stubs that are never called, so it needs no sign-in and makes no model calls.

## What It Teaches

Amplify shows how to build a loop that can't fool itself. The one idea to take away is the `Metric` protocol. You supply "what better means" as two small pieces: a regression gate (a shell command whose exit code must be 0) and a `score` function (a function that returns a number). The loop never looks inside either one, so speed, code size, or output match all work the same way.

Use this when you want a model to improve something that a program can measure, and you want a guarantee that it never breaks the tests along the way. For the full design reasoning (the research, the prior art, the failure modes that it avoids, and the sources), read [`research/`](./research/README.md).

## What You Need

- The `claude` command on your PATH, signed in with `claude auth login`. This signs in with your Claude account, and no API key is needed.
- pnpm and Node 24 or newer.
- A few minutes of wall-clock time. A default run has up to 5 rounds with 3 candidates each and stops at 30 minutes, so it makes many model calls.

## How It Works

![A bake-off timed with a stopwatch](../../docs/images/examples/amplify.svg)

*Each round, every candidate passes a cheap syntax check and the locked gate before the metric times it, and only a strictly better score replaces the current file.*

```text
chain
├─ baseline                            step
├─ research                            step
│  └─ fallback
│     ├─ sequence
│     │  ├─ research_prompt            step
│     │  └─ pipe
│     │     └─ research_web            step
│     └─ sequence
│        ├─ research_prompt            step
│        └─ pipe
│           └─ research_offline        step
├─ seeded                              step
├─ rounds                              step
│  └─ amplify_rounds                   loop
│     ├─ chain
│     │  ├─ round                      step
│     │  ├─ inputs                     step
│     │  ├─ specs                      step
│     │  │  └─ propose                 map
│     │  │     └─ propose_one          step
│     │  ├─ candidates                 step
│     │  │  └─ score                   map
│     │  │     └─ score_candidate      step
│     │  ├─ outcome                    step
│     │  ├─ settled                    step
│     │  │  └─ round_accepted          branch
│     │  │     ├─ then  commit_winner  step
│     │  │     └─ else  keep_parent    step
│     │  └─ output                     step
│     └─ guard  check_budget           step
└─ output                              step
```

Each row carries the name that `flow.ts` gives its step. The `research` stage falls back from `research_web` to `research_offline` when the web call fails, `propose_one` asks the proposer for one complete rewrite, and `score_candidate` runs the syntax check (`tsc --noEmit`), then the gate, then `metric.score`. The loop's guard, `check_budget`, stops the rounds after `patience` idle rounds or a spent budget.

The top-level `chain` opens on the `brief` binding, which holds the task, the target, and the metric. Each `output` row is where a chain closes: the inner one hands the settled round state back to the loop, and the outer one summarizes the run and names the rule that stopped it.

The harness leans on six Fascicle primitives:

- `chain` is the spine. It holds named, typed bindings for the brief, baseline, research, and seeded round state
- `loop` is the round loop. The stop rule is its `guard`, and progress is carried as immutable state rather than mutable closure variables
- `map` is the per-round fan-out. Proposals run concurrently, and scoring runs one at a time because each candidate is swapped into the metric's mutable path while it is evaluated
- `branch` is the accept or reject decision, which puts it in the trajectory
- `fallback` makes the research stage degrade from web search to offline as an edge in the topology, not a `try` inside a step
- `model_step` calls the `claude_cli` provider with `model: 'opus'` at `effort: 'xhigh'`. That `opus` is the CLI's own alias, and the CLI decides which Claude model it names. API providers need a concrete model id instead

The starter target is a log aggregator that is slow on purpose (`target/src/log_aggregator.ts`) with several plausible improvement axes: pre-compile the regex, single-pass, streaming, drop substring allocations.

## Layout

```text
examples/amplify/
├── package.json
├── vitest.config.ts                   harness self-tests
├── research/                          design rationale (read this for "why")
├── rules/                             the blueprint's ast-grep rules (pnpm check:rules)
├── src/
│   ├── main.ts                        the shell: argv, engine, adapters, exit
│   ├── flow.ts                        THE composition layer: chain + loop + map + branch
│   ├── diagram.ts                     the flow on stubs, for fascicle-diagram (pnpm diagram)
│   ├── engine.ts                      the only create_engine call site
│   ├── round.ts                       pure round arithmetic (seed, decide, summarize)
│   ├── budget.ts                      iters / wall-clock / patience rules (pure)
│   ├── lessons.ts                     bounded ring buffer of failure summaries (pure)
│   ├── messages.ts                    format_* user-message builders
│   ├── types.ts                       Metric, Brief, Candidate, Score, RoundState
│   ├── prompts/
│   │   ├── proposer.md                the proposer role, as markdown
│   │   ├── researcher.md              the researcher role, as markdown
│   │   └── load.ts                    frontmatter + body loader
│   ├── stages/
│   │   ├── proposer.ts                model_call → Proposal (zod-validated)
│   │   └── researcher.ts              web and offline researcher factories
│   ├── services/
│   │   ├── workspace.ts               archive + swap-in/restore (Workspace port)
│   │   ├── evaluate.ts                cascade: syntax → gate → measure (CandidateScorer port)
│   │   └── metric.ts                  builtin/custom Metric loader
│   └── __tests__/                     budget, lessons, and the whole flow on a stub engine
├── metrics/
│   ├── speed.ts                       tests pass + median wall-clock (default)
│   ├── golden.ts                      tests pass + per-char match vs golden
│   └── quality.ts                     tests pass + LOC + branch-count
├── target/
│   ├── src/log_aggregator.ts          starter, slow on purpose
│   ├── tests/log_aggregator.test.ts   locked regression suite (the gate)
│   ├── fixtures/gen.ts                deterministic ~5MB fixture generator
│   ├── bench.ts                       wall-clock harness (median over N runs)
│   └── vitest.config.ts
└── .runs/                             per-run trajectories + candidate archive (gitignored)
```

## How to Run

From the repo root:

```bash
pnpm install
pnpm --filter @repo/example-amplify gen-fixture   # writes target/fixtures/sample.log (about 5 MB)
pnpm --filter @repo/example-amplify amplify
```

The defaults are the `speed` metric, 5 rounds, 3 candidates a round, a 30 minute wall-clock cap, patience of max(2, ceil(rounds / 3)) rounds without progress, and `effort: 'xhigh'`.

### Tuning

Add flags after the script name:

```bash
pnpm --filter @repo/example-amplify amplify --metric quality            # switch builtin metric
pnpm --filter @repo/example-amplify amplify --rounds 10 --candidates 5  # bigger search
pnpm --filter @repo/example-amplify amplify --budget-min 60             # 1 hour wall-clock cap
pnpm --filter @repo/example-amplify amplify --metric ./my-metric.ts     # custom metric (any path)
pnpm --filter @repo/example-amplify amplify --effort max                # none, low, medium, high, xhigh, or max
pnpm --filter @repo/example-amplify amplify --task "Refactor for clarity, keep behavior identical"
```

Two environment variables also apply. `AMPLIFY_EFFORT` sets the effort when no flag does, and `AMPLIFY_RESEARCH=offline` skips the web search and uses the model's own knowledge.

### Custom Metrics

A metric is a single-file `.ts` exporting `make_metric(target_dir: string): Metric`. Every metric declares a regression gate (a shell command) and a `score` function (a thunk returning a number). See `metrics/speed.ts` for the canonical example.

```ts
// my-metric.ts
import type { Metric } from '@repo/example-amplify/src/types.js';

export function make_metric(target_dir: string): Metric {
  return {
    name: 'my_metric',
    direction: 'maximize',
    mutable_path: `${target_dir}/src/log_aggregator.ts`,
    gate: {
      command: ['pnpm', 'exec', 'vitest', 'run', '--config', 'vitest.config.ts'],
      cwd: target_dir,
      expected_exit: 0,
    },
    score: async (impl_path) => {
      // any number you can compute; throwing returns +/- Infinity per direction
      return /* ... */;
    },
  };
}
```

The harness never inspects the score's meaning. As long as the gate keeps your locked tests passing, the loop will optimize the score in the direction you asked for.

## What You'll See

The terminal prints a header and the run's directory, then stays quiet until the summary at the end. Each run gets its own directory under `.runs/<timestamp>/`:

```text
.runs/20260426-220500/
├── trajectory.jsonl            one event per step (baseline, candidate, round, done)
├── research.md                 cached research summary
└── round-N/
    ├── r1c0.ts                 archived candidate content (full file contents)
    ├── r1c1.ts
    └── ...
```

Replay = read the JSONL. The candidate archive lets you diff any winner against the baseline, and lets you re-run the bench against any historical candidate via `IMPL_PATH`.

## Why This Design

The design came from three lines of research: simplicity, academic literature, and open-source production patterns. They agreed with each other. Here is what the design adopted and what it left out on purpose:

| Adopted | Source |
|---|---|
| Deterministic gate as primary fitness; LLM judge only as tiebreak | AlphaEvolve, FunSearch, OpenEvolve |
| Population + Best-of-N per round, not greedy regenerate | AlphaEvolve, FunSearch |
| Complete-file candidates, because models emit broken diffs often enough that parsing them costs more than it saves | Aider architect/editor, and [`research/03-design.md`](./research/03-design.md) D10 |
| Cascade evaluation: cheap → mid → expensive | OpenEvolve, Inspect AI, Stryker mutation states |
| Lessons buffer (capped, summarized) | Reflexion, Voyager |
| Triple-OR stop: max iterations, wall-clock, plateau | OpenEvolve docs, Anthropic harnesses post |

| Rejected | Why |
|---|---|
| LLM-as-primary-judge | Reward-hacks. Gate kills hacks at the source. |
| MAP-Elites islands, full ToT search | Overkill for a few-hundred-LOC demo. |
| STOP-style scaffold-of-scaffold | Saturates fast; meta-framing is interesting, engine is not. |
| Self-mutating prompts | Fixed prompts have plenty of headroom; meta moves are a v2 concern. |

For citations, the longer version, and the failure-mode-by-failure-mode catalog, read [`research/`](./research/README.md).

## Final Gate

```bash
pnpm check:all
```

is the only signal that counts for "done" at the repo level (per `AGENTS.md`).

## Read Next

- [docs/composition.md](../../docs/composition.md) covers `loop`, `map`, `branch`, and `fallback`, the primitives that this example is built from.
- [Lesson 3, Fan Out, Choose, Repeat](../../docs/learn/03-fan-out-choose-repeat.md) teaches the same three moves on a small scale.
- [docs/blueprint.md](../../docs/blueprint.md) explains the layout that `src/` follows.
