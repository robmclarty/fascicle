# pr-improve

Give `pr-improve` the number of a GitHub pull request, and it reviews the diff, picks a few changes that are worth making, builds them on a new branch, and has a second reviewer check the build. If the build passes, it opens an improvement PR against the original PR's branch and links the two with a comment. It runs on your machine, from a checkout of the repo that the PR belongs to.

![Terminal output of the pr-improve example](./screenshot.png)

## What It Teaches

pr-improve is the reference app for the [blueprint](../../docs/blueprint.md), the layout that Fascicle recommends for a real agent. Its `flow.ts` holds only composition (`chain`, `branch`, `loop`, and model steps), and everything else lives in small modules next to it: markdown prompts, message builders, tools, and GitHub helpers. The same flow runs on three providers with no code change.

Use this when you want to see a complete app, not a single feature, and when you want something to copy. The app's [`rules/`](./rules/) directory holds the machine-checked version of the blueprint's rules, and you can copy it into your own project.

## What You Need

- `gh` (the GitHub CLI), signed in with `gh auth login`, and `git`.
- A key for one provider, or a Claude subscription:
  - `OPENROUTER_API_KEY` for the default provider, `openrouter`.
  - `ANTHROPIC_API_KEY` for `--provider anthropic`.
  - The `claude` command, signed in, for `--provider claude_cli`. This one needs no key.
- pnpm and Node 24 or newer.
- For the stub run below, nothing at all. It uses a canned model and a sample diff.

## How to Run

Try the stub first. It runs the whole pipeline against a fixture diff with a stub engine, so it needs no GitHub, no key, and no network:

```sh
pnpm --filter @repo/example-pr-improve improve:stub
```

Then run it on a real PR. Install the command once:

```sh
gh repo clone robmclarty/fascicle ~/src/fascicle
cd ~/src/fascicle && pnpm install
ln -s "$PWD/examples/pr-improve/bin/pr-improve" ~/.local/bin/pr-improve
```

Run it from inside any local checkout of a GitHub-hosted repo:

```sh
cd ~/projects/some-repo
pr-improve 1234                          # default provider: openrouter, needs OPENROUTER_API_KEY
pr-improve 1234 --provider anthropic     # needs ANTHROPIC_API_KEY
pr-improve 1234 --provider claude_cli    # your logged-in claude CLI, no key
```

If you run it against a repo where you don't want the worktree folder tracked, add `.fascicle/` to that repo's `.gitignore`.

## What You'll See

1. The pipeline pulls the PR with `gh`, sets up an isolated `git worktree` at `.fascicle/<run-id>/`, and runs the reviewer, the pragmatist, the builder, and the build-reviewer on the provider you picked.
2. A review comment with the reviewer's suggestions is posted on the PR.
3. If the build-reviewer's verdict is `pass`, a new improvement PR is opened against the original PR's head branch, and a follow-up comment links the two.
4. Otherwise (no pragmatic improvements, or the build didn't converge), only the review comment and a short follow-up that explains why are posted.

Each run writes its files under `.runs/<run-id>/`: `REVIEW_COMMENT.md`, `HANDOFF.md`, `PR_COMMENT.md`, `result.json`, and `trajectory.jsonl`. Open the trajectory in `fascicle-viewer` to see every step.

## Flow

![A repair garage with four stations](../../docs/images/examples/pr-improve.svg)

*The reviewer writes up faults, the pragmatist keeps at most three, and the builder works in its own worktree until the build reviewer passes it or the three rounds of the `build_review` loop run out.*

```text
chain
├─ suggestions                                        review the PR diff
│  └─ reviewer_call                                   up to 10 suggestions
├─ result                                             act on the suggestions
│  └─ has_suggestions                                 branch: any suggestions?
│     ├─ then  chain
│     │  ├─ spec                                      distill the suggestions
│     │  │  └─ pragmatist_call                        reject by default, max 3
│     │  ├─ result                                    act on the accepted set
│     │  │  └─ has_accepted_changes                   branch: anything accepted?
│     │  │     ├─ then  chain
│     │  │     │  ├─ final_state                      run the build-review loop
│     │  │     │  │  └─ build_review                  loop: until a pass, max 3
│     │  │     │  │     ├─ chain
│     │  │     │  │     │  ├─ handoff                 build the spec
│     │  │     │  │     │  │  └─ builder_call         edit files in the worktree
│     │  │     │  │     │  ├─ verdict                 review the build
│     │  │     │  │     │  │  └─ build_reviewer_call  pass or needs-changes
│     │  │     │  │     │  └─ output                  step
│     │  │     │  │     └─ guard  check_pass          stop once the build passes
│     │  │     │  └─ output                           step
│     │  │     └─ else  no_changes                    no changes proposed
│     │  └─ output                                    step
│     └─ else  no_changes                             no changes proposed
└─ output                                             step
```

The `output` rows close each chain: the innermost folds a round's verdict into
the loop state, the next reports whether the build converged, and the outer two
pass the result through.

## Provider Portability

Every stage routes through the Fascicle engine via `model_step`. The provider is OpenRouter on the native transport unless `--provider <name>` or the `FASCICLE_PROVIDER` env var picks another, and the flag wins over the env var. Three providers work:

| Provider | Key | How the builder edits files |
| --- | --- | --- |
| `openrouter` (default) | `OPENROUTER_API_KEY` | Explicit worktree-scoped tools (`read_file`, `write_file`, `edit_file`, `list_dir`, `run_shell`) that `make_builder_tools(worktree_root)` builds. It needs no AI SDK package. |
| `anthropic` | `ANTHROPIC_API_KEY` | The same explicit tools as `openrouter`. |
| `claude_cli` | none (your logged-in Claude) | The CLI's own Read, Write, and Edit tools, working in the worktree. |

`FASCICLE_PROVIDER` can't select `claude_cli`. Only the `--provider claude_cli` flag can, so an env var that your shell exports never moves every run onto the CLI.

Each role has a default model for each provider, kept in one table in [`src/engine.ts`](./src/engine.ts). The reviewer and the builder get a mid-size model, and the pragmatist and the build-reviewer get a larger one, since those two make the judgment calls. Override any of them with `FASCICLE_MODEL_REVIEWER`, `FASCICLE_MODEL_PRAGMATIST`, `FASCICLE_MODEL_BUILDER`, or `FASCICLE_MODEL_BUILD_REVIEWER`.

The test of the design is simple. The same PR run with `--provider claude_cli` and with `--provider anthropic` produces the same kind of result, with no changes to the code.

## Read Next

- [docs/architecture.md](./docs/architecture.md) explains why `flow.ts` is pure Fascicle composition, and the module split that keeps it that way.
- [docs/blueprint.md](../../docs/blueprint.md) is the general version of this architecture. This app's [`rules/`](./rules/) are its machine-checked copy.
- [Lesson 13, Grow into the Blueprint](../../docs/learn/13-grow-into-the-blueprint.md) walks the same layout on a small app, and [lesson 14, Give the Model Hands](../../docs/learn/14-give-the-model-hands.md) covers the builder's tools.
- [SPEC.md](./SPEC.md) is the original design document, kept as history, and its opening note lists where the code went another way. [CLOUD_SPEC.md](./CLOUD_SPEC.md) is a parked proposal for running the pipeline from a webhook. Neither one describes code that exists today beyond the local command.
