# durable-runs

A flow that waits on outside events, driven one event at a time the way a
webhook handler or a queue worker would drive it. `durable` saves the run in a
store between events, so no process has to stay up while the run waits.

![Terminal output of the durable-runs example](./screenshot.png)

## What It Teaches

A run can pause for an hour, or for a week, and pick up where it left off. Use this when your flow has to wait on something you don't control (a CI result, a human approval, a timer) and you don't want a process sitting idle until it arrives.

Each event builds its own driver and its own copy of the flow over one
`filesystem_store`, which is what a fresh process would do:

1. A pull request opens and starts the run. It fetches the diff, drafts a
   review inside a checkpoint, and stops at the CI gate with an hour's
   deadline.
2. The CI webhook resumes the run. While that drive is still posting the
   review, the deadline timer fires, finds the run held, and reports `busy`.
   Only one decision ever reaches the gate.
3. A redelivered webhook finds the run done and changes nothing.

The draft ran once across all three events, because its checkpoint served
every later drive. The diff fetch ran again on the webhook's drive, and the
trajectory reports it as a `step_replayed` event. That event is the cue to
wrap the fetch in a checkpoint too. `describe.replays` names the same step from
the flow's shape before anything runs, and `test/examples.test.ts` checks that
the two agree.

Every step is a deterministic stub: no engine layer, no network, no LLM calls.

## Which Store to Use

This example uses `filesystem_store` because it needs nothing to set up. `durable` needs a store with compare-and-set, which means a write that succeeds only if nobody else changed the value since you read it. That is what lets two drivers race for the same run and have exactly one win. `filesystem_store` can do this only between processes on one machine, and only on a local disk. For anything beyond that, pick a different store:

| Where your drivers run | Store |
| --- | --- |
| Tests | `memory_store` |
| One machine, several processes | `filesystem_store` (as here) or `sqlite_store` |
| Several machines | `object_store` over a bucket, as in [object-store](../object-store/), or a store of your own |

[docs/durable-runs.md](../../docs/durable-runs.md#the-store-a-run-lives-in) covers the stores, the compare-and-set rule, and how to write your own.

## What You Need

Nothing but pnpm and Node 24 or newer. No key, no network, no model.

## Flow

```text
review         sequence: review a pull request once CI reports
├─ gather      fetch the diff, a paid call this example leaves unprotected
├─ checkpoint  keep the draft, so no later event pays for it
│  └─ draft    draft the review, the expensive part
├─ ci          suspend: wait for CI, an hour at most
└─ post        post the result on the pull request
```

## How to Run

```bash
pnpm exec tsx examples/durable-runs/main.ts
```

## What You'll See

The output in the screenshot above: the run waits at the CI gate, the webhook finishes it, the deadline timer finds it busy, and the draft ran once.

## Read Next

- [docs/durable-runs.md](../../docs/durable-runs.md) is the full guide to `durable`, its drivers, and its stores.
- [docs/human-in-the-loop.md](../../docs/human-in-the-loop.md) covers the `suspend` gate that this flow waits at.
- [object-store](../object-store/) runs the same kind of flow over a bucket.
- [Lesson 15, Pause and Pick Up Later](../../docs/learn/15-pause-and-pick-up-later.md) teaches the same idea step by step.
