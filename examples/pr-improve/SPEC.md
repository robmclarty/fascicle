# Spec: Automated PR Improvement Pipeline

> **Historical.** This is the original design document for pr-improve, kept as a record of how the example was planned. Phases A, B, and C (both PRs) shipped. Phase D, the cloud trigger, was never built, and [CLOUD_SPEC.md](./CLOUD_SPEC.md) holds a narrower proposal for it that is parked. The rest of this document is the plan as it was written, so where it and the code disagree, the code is right. These are the differences that matter most:
>
> - The default provider is `openrouter` on the native transport, not `anthropic`. `--provider` picks `anthropic` or `claude_cli`, and `FASCICLE_PROVIDER` can't select `claude_cli`.
> - The engine passes model ids through verbatim, so each provider has its own default id for each role, in `src/engine.ts`. Only `claude_cli` understands the bare `sonnet` and `opus` names.
> - Each stage is a `model_step`, and `flow.ts` is a `chain` with two `branch` gates and a bounded `loop` for build and review. It uses neither `scope`/`stash`/`use` nor `adversarial`.
> - The app has no `--push` or `--dry-run` flag. A run against a real PR always posts its review, and a `--fixture` run against a saved diff posts nothing (with `--stub` it needs no model either).
> - Run files land in `.runs/<run-id>/`, not `.fascicle-pr-bot/`, and the worktree sits at `.fascicle/<run-id>/`.
> - No `Dockerfile`, `infra/`, `worker.ts`, or `webhook_lambda.ts` exists. Prompts load through the app's own `prompts/load.ts`, not `define_agent`, and `src/` also holds `messages.ts`, `render.ts`, `state.ts`, and `github/spawn.ts`, which the module tree below doesn't show.
> - Some files that the reuse list names have moved or changed since. The `claude_cli` adversarial example now lives at `examples/adversarial-claude-cli/main.ts`, and `examples/red-green-refactor/src/flow.ts` no longer uses `scope`/`stash`/`use`.
> - The decisions list near the end records what was still open before the build started.

## Context

When someone opens a pull request (PR), an opt-in trigger should kick off an automated agent pipeline that:

1. Reviews the PR's diff and surfaces suggested changes.
2. Distills those suggestions into a *pragmatic* subset (ruthlessly biased toward fewer changes) and emits a concrete spec.
3. Builds those changes in a new branch, with a handoff file describing what it did.
4. Reviews the build against the spec, looping back to the builder with feedback until the review verdict is `pass`.
5. Pushes the branch, opens an *improvement PR* targeting the original PR's head branch, and comments on the original with a 2-sentence summary linking to it.

**Why build it.** Fascicle's composition primitives and multi-provider engine are enough to build a complete agent loop, and a PR improver is a good test of that claim. It gives a team a recurring source of small, taste-aligned suggestions on their own PRs, and it shows what a real app on Fascicle looks like end to end.

**Proof point: provider portability.** Fascicle's reason to exist is that the same composition runs against any provider (Anthropic, OpenRouter, Google, Ollama). This app is a forcing function for that claim. Every stage uses the API engine (no `claude_cli` subprocess, no OAuth), the model is configured per role, and the provider is selected by env. **Acceptance criterion: changing `FASCICLE_PROVIDER=anthropic` to `FASCICLE_PROVIDER=openrouter` runs the entire pipeline end-to-end with no code changes.**

**Aesthetic anchor.** "The overall goal of all software is to manage complexity." The pragmatist stage embodies this: it picks the smallest set of changes that move quality forward and rejects everything else. The architecture of the pipeline itself follows the same rule: one Node process, one library, no microservice fan-out unless something forces it.

---

## High-level architecture

```text
GitHub PR opened
   │
   │  (label: fascicle-improve)
   ▼
GitHub webhook ──► API GW + tiny Lambda ──► SQS ──► ECS Fargate task (fascicle worker, Node, TS)
                                          │
                                          ├─ workspace: git worktree of PR head
                                          │
                                          ├─ stage 1  Reviewer        (model: sonnet)
                                          ├─ stage 2  Pragmatist      (model: opus)
                                          ├─ stage 3  Builder         (model: sonnet + file-editing tool loop)
                                          │   ↑ feedback loop ↓
                                          ├─ stage 4  Build-Reviewer  (model: opus)

                                          │
                                          ├─ git push + gh pr create
                                          └─ gh pr comment on original (link + 2-sentence summary)
```

All four stages go through the Fascicle engine via `model_call`. The provider is a single config knob.

One process, four agents, in-memory state passing between the stages. Trajectory written to disk for replay and observability via the Fascicle viewer.

---

## The 4-stage pipeline

### Stage 1: Reviewer

**Input:** PR metadata + unified diff (from `gh pr diff <number> --patch`) + repo context (CLAUDE.md, AGENTS.md if present).

**Agent:** Schema-driven reviewer (mirrors `examples/reviewer/main.ts` pattern). Outputs structured suggestions:

```ts
type Suggestion = {
  id: string;                  // stable hash of file+line+gist
  file: string;
  line_range: [number, number];
  category: 'bug' | 'clarity' | 'naming' | 'duplication' | 'safety' | 'perf';
  severity: 'low' | 'medium' | 'high';
  one_liner: string;           // <=120 chars
  rationale: string;           // why this matters
  proposed_change: string;     // brief sketch, not full code
}
```

**Prompt anchor:** "Review for clarity, correctness, and complexity. Do *not* propose stylistic preferences or speculative refactors."

**Output:** `Suggestion[]`, capped at 10. Passed to the next stage as `suggestions`.

### Stage 2: Pragmatist

**Input:** `Suggestion[]` + the original diff.

**Model:** `opus`. This stage is the load-bearing judgment call of the whole pipeline. Deciding what *not* to do is harder than producing suggestions, and it's worth the extra cost.

**Behavior:** Filters and distills to a small set of changes, emitting `IMPROVEMENT_SPEC.md`.

**Prompt anchor (load-bearing):**
> Default verdict on every suggestion is REJECT. Only ACCEPT when the change clearly reduces complexity, fixes a real bug, or removes hazard. Style, naming, or "could be cleaner" are not enough on their own. Cap accepted changes at **N=3**. Fewer is better. If nothing meets the bar, output an empty spec and the pipeline halts cleanly.

**Output:** `IMPROVEMENT_SPEC.md`, in the shape below.

```markdown
# Improvement Spec for PR #{number}
## Accepted changes (N)
- [id] one-liner, file:lines, why this change is worth the complexity it adds
## Rejected (with brief reason)
- [id] reason
## Constraints
- Do not modify files outside the accepted change list.
- Do not add new dependencies.
- Preserve existing tests; add tests only if the change is risky without one.
```

Passed on as `improvement_spec`. If accepted list is empty → exit cleanly with a single line comment on the original PR ("Reviewed, no pragmatic improvements proposed.") and stop.

### Stage 3: Builder

**Input:** `improvement_spec`, the worktree path, the original PR diff for context.

**Model:** `sonnet` via the Fascicle engine (API). No `claude_cli` subprocess, because that path needs OAuth/interactive login and doesn't fit a Fargate container. The portability proof requires every stage go through the engine.

**Mechanism:** A model call equipped with a small, locked-down toolset scoped to the worktree. The engine runs the tool loop inside that one call.

```ts
const builder_tools = [
  list_dir(worktree),
  read_file(worktree),
  write_file(worktree),       // overwrite full file contents
  edit_file(worktree),        // string-replace within a file
  run_shell(worktree, {       // for: pnpm install, pnpm build, tests
    allow: ['pnpm', 'git status', 'git diff', 'git add', 'git commit'],
  }),
  finish({ schema: HandoffSchema }),  // terminal tool the agent calls when done (dropped in the build, see PR B)
];
```

All file paths are joined against the worktree root and rejected if they escape it. Shell commands are an allowlist, not a free shell. Pattern mirrors `examples/tool-loop/main.ts` and `examples/adversarial-build/main.ts`.

**Output:** Commits in the worktree on a new branch `fascicle/improve-{original-pr-number}`. The agent's terminal `finish` tool produces `HANDOFF.md` content (files touched, one line per change, deviations from spec and why) that the harness writes to disk.

Passed on as `build_result`.

### Stage 4: Build-Reviewer (with feedback loop)

**Input:** `improvement_spec`, `HANDOFF.md`, diff of build vs. PR head.

**Model:** `opus`. Pass/fail judgment against the spec is the gate that protects the original PR author from low-quality automated noise; worth the better model.

**Agent:** Reviewer with binary verdict.

```ts
type BuildVerdict =
  | { kind: 'pass'; summary: string; rationale: string }
  | { kind: 'needs-changes'; feedback: string };
```

**Loop primitive:** Fascicle's `adversarial` (or a hand-rolled `loop` with bounded iterations). Max **3** build↔review rounds. On `needs-changes`, write `FEEDBACK.md` in the worktree and re-invoke the builder. After 3 rounds with no pass, abort the run (no push, no comment), and the failure surfaces in CloudWatch.

**Why not a multi-phase build runner here.** A planner that splits a build into phases and evaluates each one suits a greenfield project. This pipeline is single-phase and short-horizon, and its spec already exists when the build starts. Revisit if the typical build grows past a couple of files.

---

## Trigger & runtime host

Two modes, same `flow.ts`, two engine paths. **Demo mode ships first. Cloud mode is worth building only if the demo proves useful.** Build in that order.

### Demo mode: local CLI via `claude_cli` (Phase B)

Multi-provider portability is the point of building on Fascicle. The cheapest way to validate the pipeline is to run it locally against a real PR using the `claude_cli` provider, with no API key, no infra, and no CI. If this works end-to-end the cloud path is a one-line engine swap, not a leap.

The command runs from any local git repo with a GitHub remote:

```sh
cd ~/projects/some-repo                  # has .git pointing at github
pr-improve 10234                          # fetch PR #10234, run pipeline, preview
pr-improve 10234 --push                   # also push branch + open improvement PR + comment
```

Manual invocation IS the opt-in. No PR label, no webhook, no GitHub Action.

Internals:

- Engine: `create_engine({ providers: { claude_cli: { auth_mode: 'oauth' } } })`. The engine forwards model ids verbatim, so each provider gets an id it understands (`sonnet` and `opus` are names the CLI resolves). It uses the developer's logged-in Claude subscription, so no `ANTHROPIC_API_KEY` is needed.
- Builder under `claude_cli`: the CLI's built-in Read/Write/Edit tools handle file edits inside the worktree's `cwd`. The builder factory still returns a `Step<string, Handoff>`, and the tool surface differs per provider (see `examples/tool-loop/main.ts`). The contract stays the same, so Phase C swaps the inside without touching `flow.ts`.
- GitHub + git I/O, all via `gh` and `git` CLIs, picking up the cwd's repo + the developer's `gh auth login`:
  - `gh pr view <n> --json …` and `gh pr diff <n>` to pull the PR's metadata and diff
  - `git worktree add .fascicle/<run-id> <pr-head-branch>` to isolate the work
  - `gh pr checkout <n>` (or fetch + checkout) inside the worktree to bring the head branch local
  - claude_cli edits files in the worktree's cwd
  - `git push -u origin fascicle/improve-<n>` to publish the new branch
  - `gh pr create --base <pr-head> --head fascicle/improve-<n>` to open the improvement PR
  - `gh pr comment <n> --body-file PR_COMMENT.md` to comment on the original
- `--push` defaults OFF. Devs preview `IMPROVEMENT_SPEC.md` / `HANDOFF.md` / the proposed comment, then re-run with `--push` once satisfied.

### Distribution for the demo

The demo-grade install for v0 is to clone the repo and link the bin:

```sh
gh repo clone robmclarty/fascicle ~/src/fascicle
cd ~/src/fascicle && pnpm install
ln -s ~/src/fascicle/examples/pr-improve/bin/pr-improve ~/.local/bin/pr-improve
```

`gh repo clone` uses the developer's existing `gh auth login`, so it needs no PAT, no `.npmrc`, and no extra credentials. The `bin/pr-improve` script is a thin wrapper that runs `tsx src/main.ts`, so nothing has to be built first.

If the demo proves useful, the natural next step is a `tsdown` bundle attached to a tagged GitHub Release, installed via `gh release download`. That's a follow-up and outside the demo scope, since "clone + symlink" is enough to demo on a developer's own machine.

### Production mode (Phase D): **AWS Fargate task, kicked off by SQS**

Suits any team that already manages infrastructure as code. Three Terraform-managed pieces:

1. **API Gateway → tiny webhook Lambda** (~2s, validates GitHub HMAC, enqueues to SQS). Lambda is the right shape here, since the work is short and synchronous and it scales for free.
2. **SQS queue** with FIFO + `MessageGroupId = repo+pr_number` for the per-PR concurrency invariant.
3. **ECS Fargate task** running the Fascicle worker. Triggered by EventBridge Pipes (SQS → ECS RunTask), one task per message. No time limit. Container scales out horizontally as queue depth grows; scales to zero when idle (no minimum task count).

Container is a single Node image (Dockerfile in `examples/pr-improve/`) with `gh` CLI + `git` baked in. The image has no `claude` CLI, because every model call goes through the Fascicle engine via API. One owner can hold the Terraform module and another the Dockerfile and the worker code, or a single team can hold both.

**Why this fits the timing math.** Pipeline p99 is ~18–25 min and Lambda's 15-min cap kills the tail. Fargate has no such cap, so pathological runs complete instead of silently dying mid-build.

### Alternative: **trigger.dev**

- Removes the timeout problem and gives a richer run dashboard out of the box.
- Cost: onboarding a new platform for one app. Worth it when a *portfolio* of agent workloads needs a home; not worth it for this one.
- A reasonable revisit point is the day a second triggerable agent app shows up.

### Not recommended

- **Plain Lambda**: 15-min hard limit cuts the p90+ tail of the build↔review loop. The tail is also the most valuable runs (harder PRs → bigger wins).
- **Step Functions + Lambda fan-out**: works, but state-threading between separately invoked Lambdas adds plumbing the rest of the spec stays clear of. Not worth the complexity over one Fargate task.
- **n8n as the executor**: fine as a webhook router if it's already in the path, and the wrong fit for the agent work itself.

---

## Opt-in mechanism

- **Phase B (local CLI demo)**: invocation IS the opt-in. The dev runs `pr-improve <n>` against the PR they want improved. No label, no central config.
- **Phase D (cloud webhook)**: PR label `fascicle-improve`. The label exists only because webhooks need a filter, and `pull_request.labeled` is the trigger event. The local CLI keeps working alongside it for one-off / debug runs.

Comment-command (`/fascicle improve`) and repo-level config (`.fascicle/pr-improve.yaml`) are alternatives if the label proves too coarse for the cloud trigger, and both can wait until that need shows up.

---

## Module breakdown

New package: `examples/pr-improve/` (or `apps/pr-improve/` if it should be published separately later; starting as an example keeps the bar low).

```text
examples/pr-improve/
├── package.json
├── README.md
├── Dockerfile                            # node + gh CLI + git; entrypoint = src/worker.ts
├── infra/                                # Terraform module
│   ├── main.tf                            # API GW + webhook lambda + SQS + ECS task def + IAM
│   └── variables.tf
└── src/
    ├── main.ts                            # CLI entry: takes PR ref, runs flow (testable locally)
    ├── worker.ts                          # Fargate entrypoint: poll SQS msg → run flow
    ├── webhook_lambda.ts                  # tiny Lambda: validate HMAC, enqueue SQS msg
    ├── flow.ts                            # the fascicle composition (scope + 4 stages)
    ├── stages/
    │   ├── reviewer.ts                    # stage 1
    │   ├── pragmatist.ts                  # stage 2
    │   ├── builder.ts                     # stage 3 (model call + worktree-scoped tools)
    │   └── build_reviewer.ts              # stage 4 + feedback loop
    ├── prompts/                            # one markdown system prompt per role
    │   ├── load.ts                         # frontmatter + body loader
    │   ├── reviewer.md
    │   ├── pragmatist.md
    │   ├── builder.md
    │   └── build_reviewer.md
    ├── tools/                              # builder's toolset, all worktree-scoped
    │   ├── list_dir.ts
    │   ├── read_file.ts
    │   ├── write_file.ts
    │   ├── edit_file.ts
    │   └── run_shell.ts                    # allowlist-based, no free shell
    ├── engine.ts                           # provider selection by env (anthropic | openrouter | ...)
    ├── observability.ts                    # stdout_logger adapter (TrajectoryLogger → stdout JSON)
    ├── github/
    │   ├── pr.ts                          # gh CLI wrappers (view/diff/create/comment)
    │   └── workspace.ts                   # clone + worktree + branch helpers
    └── types.ts                           # Suggestion, BuildVerdict, RunContext shapes
```

Single tsconfig, single package boundary, no monorepo gymnastics.

**Subprocess calls (`gh`, `git`)** must use the safe spawn helper pattern in this repo (no shell-string concatenation). Mirror how `src/engine/providers/claude_cli/spawn.ts` invokes the CLI: argv array, no `shell: true`, env passed explicitly. (The file is a reference for spawn hygiene only, and the app doesn't depend on the `claude_cli` provider for this.)

### Reuse: read these before writing anything new

- `examples/red-green-refactor/src/flow.ts`: canonical multi-stage `scope` + `stash` + `use` flow. **Mirror this structure.**
- `examples/reviewer/main.ts`: schema-driven reviewer with stub engine for tests.
- `examples/adversarial-build/main.ts`: API-backed adversarial build↔critique loop. **This is the structural template for stages 3–4** (NOT `adversarial_claude_cli.ts`, which this design avoids on purpose).
- `examples/tool-loop/main.ts`: tool-equipped agent pattern. The builder is a model call with file-editing tools.
- `src/agents/define_agent.ts`: markdown-defined agent factory; stage prompts live as markdown files loaded through this, so a prompt can change without a redeploy.
- `src/engine/index.ts`: `create_engine` factory; multi-provider config is a single object.
- `src/adapters/filesystem_logger.ts`: write trajectory to `.fascicle-pr-bot/<run-id>/trajectory.jsonl` for viewer replay (uploaded to S3 on container exit).

For subprocess calls (`gh`, `git`) the worker still follows the safe-spawn pattern shown in `src/engine/providers/claude_cli/spawn.ts` (argv array, no `shell: true`, env passed explicitly). That file is a *reference for spawn hygiene*, and the worker doesn't depend on the provider it implements.

### What this design does *not* build

- A generic webhook framework. The webhook Lambda is ~30 lines (HMAC verify + SQS `SendMessage`).
- A GitHub octokit wrapper. The `gh` CLI covers everything the app needs (PR view, diff, create, comment, push) via a single thin module. One auth path: `GH_TOKEN` env (sourced from Secrets Manager in prod).
- An orchestrator. SQS message group per PR enforces concurrency; ECS RunTask handles per-message lifecycle.
- Any out-of-band notification surface (Slack, email). The PR comment is the only output.

---

## Iteration limits, failure modes, observability

| Stage | Failure mode | Behavior |
|---|---|---|
| 1 Reviewer | model error / empty output | Abort run; the trajectory captures the error and the container exits non-zero, so ECS marks the task failed |
| 2 Pragmatist | empty accept list | Halt cleanly; comment on original: "Reviewed, no pragmatic improvements proposed." |
| 3 Builder | builder agent returns malformed handoff / fails to commit | Retry once; on second fail, abort run |
| 4 Reviewer | needs-changes loop exceeds 3 rounds | Abort without pushing or commenting |
| any | network / GH API failure | Exponential retry (3x, jittered); then abort |
| any | exception | Trajectory captures it; container exits non-zero so ECS marks the task failed |

Failures are visible in CloudWatch (ECS task logs) and in the per-run trajectory file (uploaded to S3 on container exit). SQS dead-letter queue catches messages whose tasks failed repeatedly. No out-of-band alert channel exists, so a failed run shows up in CloudWatch and the DLQ.

### CloudWatch via Fascicle events (no new IAM)

Fascicle's `tee_logger` (from `fascicle/adapters`) fans one stream of trajectory events out to multiple sinks, and the worker composes two of them:

```ts
trajectory: tee_logger(
  filesystem_logger({ output_path: `.trajectory/${run_id}.jsonl` }),
  stdout_logger(),  // writes one JSON line per event to stdout
)
```

A tiny `stdout_logger` adapter (~20 lines, lives in `examples/pr-improve/src/observability.ts`) implements the `TrajectoryLogger` contract by `JSON.stringify`-ing each `record` / `start_span` / `end_span` call and writing to `process.stdout`. Fargate's default `awslogs` driver ships stdout straight to CloudWatch, which means **zero new IAM, zero new API calls, and no `PutLogEvents` plumbing**. CloudWatch Logs Insights queries the stream as structured JSON because each line is already JSON:

```text
fields @timestamp, run_id, span_name, kind, error
| filter kind = "error"
| sort @timestamp desc
```

Same events end up in `.trajectory.jsonl` (for fascicle-viewer replay locally and S3 upload on container exit) and CloudWatch (for live tailing and ad-hoc queries). One source of truth, two destinations.

**Concurrency:** Per-PR singleton via SQS FIFO `MessageGroupId = repo+pr_number`. A second webhook for the same PR queues behind the in-flight run rather than racing it. Use `MessageDeduplicationId` to drop duplicate label events within the 5-minute window.

**Cost guardrail:** Hard cap on total tokens per run (for example, $1 USD via the engine's cost tracking). Abort if exceeded.

---

## Decisions to confirm before building

These are the points where the spec picked a default to stay concrete. Each one is worth confirming before building:

1. **Demo-first build order**: Phase B is a local CLI via `claude_cli`, run by hand as `pr-improve <n>`, with no label, no webhook, and no CI. Phase C swaps the builder to an explicit API toolset (still local). Phase D adds the AWS Fargate trigger. Cloud infrastructure waits until Phase B has shown the whole pipeline working end-to-end on a real PR.
2. **Opt-in mechanism**: Phase B = manual CLI invocation (`pr-improve <n>`) is the opt-in. Phase D = PR label `fascicle-improve` for the cloud trigger. The label only exists because webhooks need a filter; the local CLI does not.
3. **Pragmatist cap N=3 accepted changes** (smaller is more aligned with the "fewer changes" anchor).
4. **Build↔review loop max 3 rounds** before abort.
5. **Models:** Reviewer=sonnet, Pragmatist=**opus**, Builder=sonnet (API + tools), Build-Reviewer=**opus**. All four through the Fascicle engine via `model_call`. Three providers supported via the same flow: `anthropic`, `openrouter`, `claude_cli`. Local mode uses `claude_cli` (no API key); cloud mode uses `anthropic` or `openrouter` (one env-var swap). That's the portability proof point.
6. **Single-repo scope first** (the Fascicle repo). Multi-repo opens auth/permission scope work; defer.
7. **Pure Fascicle for stages 3–4** (no ridgeline). Revisit if builds grow multi-phase.

If any of these is wrong, find out before writing code, because each one shifts the module layout.

---

## Build sequence (phases)

The build runs in phases, and each one can be demoed on its own:

### Phase A: Local end-to-end on stub data ✓

1. Scaffold `examples/pr-improve/` with `main.ts`, `flow.ts`, `types.ts`.
2. Implement stages 1–4 against a fixture diff (a recent PR, saved as a `.patch` file). Use a stub engine for fast iteration.
3. Run with `pnpm exec tsx examples/pr-improve/src/main.ts --fixture <path>`. Verify trajectory in viewer.

### Phase B: Local CLI demo via `claude_cli` (the demo path) ✓

Goal: get the whole pipeline working end-to-end on a real PR, locally, before spending anything on the cloud. This deliverable shows whether Phase C and Phase D are worth building. It runs by hand only, with no label, no webhook, and no CI.

1. Extend `engine.ts` with a `claude_cli` provider branch (auth_mode `oauth`, no API key). Model defaults are the `sonnet` / `opus` families, resolved against the chosen provider.
2. Add CLI flags to `main.ts`: `--pr <number>` (mutually exclusive with `--fixture`), `--provider <name>` (overrides `FASCICLE_PROVIDER` env). The `--push` flag from the original spec was dropped: real-PR runs always post the review and (on success) open the improvement PR + linking comment. Preview-only behavior is available via `--fixture` for local iteration.
3. Add `src/github/pr.ts` (gh CLI wrappers for view, diff, create, comment, and push) and `src/github/workspace.ts` (`git worktree add` + `gh pr checkout` helpers). Use the safe-spawn pattern from `src/engine/providers/claude_cli/spawn.ts` as a hygiene reference.
4. Add `bin/pr-improve`, a thin shell wrapper around `tsx src/main.ts` so the user can `ln -s` it into `~/.local/bin/`. No build step.
5. Verify the builder works under `claude_cli`. The engine uses the CLI's built-in file tools instead of the explicit toolset. The builder factory's signature stays the same; `flow.ts` does not change.
6. Demo: from inside a checkout of the Fascicle repo (or any GitHub project), run `pr-improve <n>` against a real open PR → review comment lands → improvement PR (if pragmatist accepts) appears on GitHub with a linking comment on the original.

#### Robustness fixes shipped after first end-to-end run

The first real-PR run aborted at the reviewer stage, and it exposed failures that never showed up against the stub engine. The fixes landed in `fix/schema-fence-tolerance`:

- **Multi-candidate JSON extraction.** Sonnet wraps schema-driven output in markdown fences with surrounding prose. `parse_with_schema` now tries the trimmed text, then every fenced block, then the outermost `{...}` slice, then the outermost `[...]` slice, and picks the first that both parses and validates.
- **Configurable claude_cli repair count.** The adapter previously hardcoded one repair; chained parse-then-zod failures exhausted the budget. The loop now honors `opts.schema_repair_attempts`. All four flow stages set it to 2.
- **Reviewer prompt hardening.** An explicit "JSON only, no fences, no prose" directive was added to the reviewer prompt. (Superseded: the field-level constraints this originally restated in prose now live in `.describe()` on the schema in `types.ts`, which travels to the model as part of the JSON schema, and the prompt states only the role and the output contract.)
- **Unconditional worktree cleanup.** `run_pr_mode` wraps the post-`setup_worktree` body in `try/finally`. Worktree leaks (and the `.fascicle/` clutter they cause) no longer require manual `git worktree remove --force`. `.fascicle/` is also now in `.gitignore` so any stray dir from a SIGKILL doesn't pollute git status.

### Phase C: API engine + explicit-tools builder

This phase starts once Phase B has shown that the pipeline is worth keeping. This is the work that makes the cloud deployment safe. Split into two PRs so the safety surface lands and reviews on its own before being wired into the flow.

#### PR A: worktree-scoped tools and safety harness (no behavior change)

Pure additive. Adds tool modules + a path-safety helper + per-tool unit tests. Nothing in `flow.ts` or `make_builder_step` changes; nobody calls these tools yet. Goal: review the safety surface in isolation.

Tool surfaces (snake_case names, schema-validated input):

```ts
make_list_dir(root)  : Tool<{ path: string },
                            { entries: Entry[]; truncated: boolean }>
make_read_file(root) : Tool<{ path: string },
                            { content: string; bytes: number; lines: number }>
make_write_file(root): Tool<{ path: string; content: string },
                            { bytes_written: number }>
make_edit_file(root) : Tool<{ path: string; find: string; replace: string;
                              replace_all?: boolean },
                            { replacements: number }>
make_run_shell(root) : Tool<{ argv: string[] },
                            { stdout: string; stderr: string; code: number;
                              truncated: boolean }>
```

Hard limits (constants in `tools/limits.ts`):

| Limit | Value | Applies to |
|---|---|---|
| `MAX_FILE_BYTES` | 256 KB | read, write, edit (input + post-edit content) |
| `MAX_LIST_ENTRIES` | 1000 | list_dir (truncates with `truncated: true`) |
| `MAX_SHELL_OUT_BYTES` | 64 KB / stream | run_shell stdout/stderr (truncates with marker) |
| `SHELL_TIMEOUT_MS` | 60 s | run_shell hard timeout via AbortController |

Path safety (`tools/path_safety.ts`):

- `resolve_within(root, user_path)`: rejects empty input, runs `path.resolve(root, user_path)` (collapses `..`), asserts the result is `root` or starts with `root + path.sep`. Catches `../../etc/passwd` and absolute-path inputs both.
- Every leaf operation `lstat`s the target and rejects symlinks. Worktrees from `git worktree add` do not normally contain symlinks; rejecting them removes a TOCTOU class of attack.
- `read_file` additionally rejects binary content (NUL-byte detection); utf8 only.
- `edit_file` requires exactly one occurrence of `find` (forces unique surrounding context, mirrors Claude Code's `Edit` semantics). Force multi-replace via `replace_all: true`.

Shell allowlist (`tools/run_shell.ts`):

```ts
const ALLOWLIST = new Map<string, ReadonlyArray<string> | 'any'>([
  ['pnpm', 'any'],
  ['git',  ['status', 'diff', 'add', 'commit']],
])
```

`argv: string[]` is the only input shape (never a free-form `command: string`). `shell: false` always. The `pnpm` entry is intentionally permissive in v0 to match the original spec; tightening (for example, allow only `pnpm test`, `pnpm check`, `pnpm exec tsc`) is a follow-up if the model ever misuses it.

Errors are thrown (idiomatic for `Tool.execute`); the engine's tool loop with `tool_error_policy: 'feed_back'` (the default) sends the message back to the model. No success/failure envelope.

Module layout:

```text
examples/pr-improve/src/tools/
├── path_safety.ts        resolve_within + symlink leaf check
├── limits.ts             MAX_FILE_BYTES, MAX_LIST_ENTRIES, ...
├── list_dir.ts
├── read_file.ts
├── write_file.ts
├── edit_file.ts
├── run_shell.ts
├── index.ts              make_builder_tools(root): Tool[]
└── __tests__/
    ├── path_safety.test.ts
    ├── list_dir.test.ts
    ├── read_file.test.ts
    ├── write_file.test.ts
    ├── edit_file.test.ts
    └── run_shell.test.ts
```

Tests use `mkdtemp` for an isolated worktree root with cleanup in `afterEach`. Each tool test covers happy path + every rejection class (path traversal, symlink, oversized, missing/wrong-kind, shell allowlist, edit ambiguity).

#### PR B: builder dispatch by provider ✓

`make_builder_step` takes `worktree_root` and `provider` as explicit params (the engine doesn't expose its provider proactively, only post-call via `GenerateResult.model_resolved`). When `provider === 'claude_cli'` it returns the schema-only path that lets the CLI use its built-in Read/Write/Edit. Otherwise it returns a `model_call` configured with `tools: make_builder_tools(worktree_root)`. The Step type is unchanged; `flow.ts` ripples in one place (`build_flow` now takes a `FlowEnv = { worktree_root, provider }` third arg).

**Deviation from the original spec: no `finish` terminal tool.** The original spec mentioned a `finish({ schema: HandoffSchema })` tool the model would call to end the loop. The build uses `model_call({ schema: HandoffSchema, tools: [...]} )` instead, and the engine validates the final assistant message, which is the same contract as Phase B's. This (a) keeps the `Step<string, GenerateResult<Handoff>>` signature stable across providers, (b) reduces the tool surface the model has to reason about, and (c) leans on the multi-candidate JSON extractor that already protects every other schema-driven stage.

Verification: `pr-improve <n> --provider anthropic` produces the same end-to-end result as `--provider claude_cli`. That's the portability proof. Requires `ANTHROPIC_API_KEY` set; only the full pipeline run validates the equivalence (unit tests in PR A cover the tools but not the cross-provider behavioral match).

### Phase D: Cloud trigger via Fargate (not built)

This phase starts only after Phase C proves the API path matches the local demo on real PRs.

1. Write `Dockerfile` (Node + `gh` CLI + `git`) and `src/worker.ts` (poll-one-message-and-run shape). Bundle the CLI via `tsdown` + attach to GitHub Releases for distribution.
2. Write the Terraform module: API Gateway + webhook Lambda + SQS FIFO + ECS task definition + IAM + Secrets Manager (`GH_TOKEN`, `ANTHROPIC_API_KEY`). Add CloudWatch log group + DLQ.
3. Configure GitHub webhook to fire on `pull_request.labeled` (filter: `fascicle-improve`) and POST to API Gateway. The label is the opt-in for the cloud trigger; manual `pr-improve <n>` invocation still works for one-off / debug runs.
4. Add concurrency invariant via SQS `MessageGroupId` and the cost guardrail in `worker.ts`.
5. Roll out as opt-in for one repo (the Fascicle repo). Tag a PR. Verify the loop end-to-end (improvement PR opens, comment lands on original).

---

## Verification

- **Phase A:** `pnpm exec tsx examples/pr-improve/src/main.ts --fixture fixtures/pr-1234.patch` produces an `IMPROVEMENT_SPEC.md` and an `HANDOFF.md` in a temp worktree, and a trajectory file viewable via `pnpm dlx fascicle-viewer .trajectory.jsonl`.
- **Phase B:** Running against a real open PR with `--dry-run` produces a local branch with commits and a printed preview of the comment that *would* land on the original PR. Nothing is pushed.
- **Phase D:** Adding the `fascicle-improve` label to a PR causes a new improvement PR to appear within ~5 min, and a comment with a 2-sentence summary + link lands on the original PR.
- **Provider portability check (the proof):** the same fixture from Phase A run with `FASCICLE_PROVIDER=openrouter FASCICLE_MODEL_REVIEWER=anthropic/claude-sonnet-4.6 …` (or equivalent OpenRouter aliases) produces an end-to-end run with no code changes. Ship the spec only after this passes.
- **Pipeline-level checks:** `pnpm check:all` is green. New stage prompts have schema tests under `__tests__/` mirroring `examples/reviewer/main.ts`'s test pattern.
- **Negative tests:** A PR with nothing worth changing produces an empty pragmatist spec and a single "no improvements proposed" comment on the original PR; no improvement PR is opened.
- **Builder safety tests:** unit tests for the worktree-scoped tools show that path traversal attempts (`../../etc/passwd`) are rejected, the shell allowlist refuses unauthorized commands, and oversized writes are rejected.
