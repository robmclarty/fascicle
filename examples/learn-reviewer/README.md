# learn-reviewer

An agent's runs recorded to files, then read back with `learn` to see what
the agent spent. The [reviewer](../agents/reviewer/) agent reviews three small
diffs, each run writes its own trajectory, and an analyzer adds up the tokens
across all three.

![Terminal output of the learn-reviewer example](./screenshot.png)

## What It Teaches

Recording and analysis are two separate jobs. While the agent runs,
`filesystem_logger` writes each run's trajectory to its own JSONL file in a
temp directory. Afterward, `learn` reads every `.jsonl` file in that directory
and hands the events to `reviewer_usage_analyzer`, a pure TypeScript step. It
sums the token usage from each `agent.call` event per agent and proposes one
prompt edit for each agent, with the call count and the average tokens in and
out as its rationale.

Use this when you want to know what an agent costs across many runs instead of
one, and you want that analysis to happen on recorded files rather than inside
the agent while it works.

The engine is `make_stub_engine` from `fascicle/testing`. It answers every
call with the same canned review and reports 250 tokens in and 90 out, so the
numbers are fixed and no key is needed. To run against a real provider, swap
`make_stub_engine` for `create_engine({...})`. The agent definition is demo
code in [`../agents/`](../agents/), so copy it next to this example when you
port it into your own project.

## What You Need

Nothing but pnpm and Node 24 or newer. The engine is a stub, so there is no
key, no network, and no model.

## Flow

```text
reviewer  one model call per diff, each run to its own JSONL file

learn                          compose: recorded runs only, off the request path
└─ scope                       set the run metadata aside while the analyzer works
   ├─ stash                    hold the event count and run ids for the end
   │  └─ learn_compute_meta    read the three JSONL files, count events and runs
   ├─ learn_build_input        pair the events with describe(reviewer)
   ├─ reviewer_usage_analyzer  pure: sum agent.call usage, propose prompt edits
   └─ use                      attach the event count and run ids to the result
```

## How to Run

```bash
pnpm exec tsx examples/learn-reviewer/main.ts
```

## What You'll See

The analysis read 15 events from three runs (their ids are fresh UUIDs, so
they change every time). The reviewer made 3 calls for 750 tokens in and 270
out, and the one proposal is a `prompt` edit for `reviewer` that suggests
tightening its system prompt and measuring again.

## Read Next

- [learn](../learn/) is the same composer with the smallest possible analyzer.
- [docs/advanced-composition.md](../../docs/advanced-composition.md#improve-and-learn-the-self-improvement-pair)
  covers `learn` and `improve`.
- [docs/concepts.md](../../docs/concepts.md#trajectories) explains what a
  trajectory records.
- [Lesson 7, Watch It Run](../../docs/learn/07-watch-it-run.md) records a
  trajectory with `filesystem_logger` and reads it back.
