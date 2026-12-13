# learn-reviewer

**What it teaches:** how to record an agent's runs to files, then analyze those files with `learn` to find ways to make the prompt shorter.

**Use this when** you want to see where an agent spends its tokens across several runs.

![Terminal output of the learn-reviewer example](./screenshot.png)

The example runs the [reviewer](../agents/reviewer/) agent on three hand-written diffs. `filesystem_logger` writes each run's trajectory to its own JSONL file. Then `learn` reads the folder of files. A pure TypeScript analyzer adds up the token usage from each `agent.call` event and proposes edits that tighten the prompt.

The engine is a stub that returns canned findings, so there is no key and no network. To run against a real provider, swap `make_stub_engine` for `create_engine({...})`. The agent definition is demo code in [`../agents/`](../agents/). Copy it next to this example when you port it into your own project.

## What You Need

Nothing. The engine is a stub.

## Flow

```text
reviewer  one model call per diff, each run to its own jsonl

learn                          compose: recorded runs only, off the request path
└─ scope                       stash the meta, analyze, then wrap the result
   ├─ stash                    hold the event count and run ids for the end
   │  └─ learn_compute_meta    read the three jsonl files, count events and runs
   ├─ learn_build_input        pair the events with describe(reviewer)
   ├─ reviewer_usage_analyzer  pure: sum agent.call usage, propose prompt edits
   └─ use                      wrap proposals with the event count and run ids
```

## Run

```bash
pnpm exec tsx examples/learn-reviewer/main.ts
```

## Read Next

- [Concepts](../../docs/concepts.md#trajectories): what a trajectory records.
- [Advanced composition](../../docs/advanced-composition.md): `learn` and `improve`.
