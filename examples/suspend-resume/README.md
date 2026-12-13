# suspend-resume

A flow that stops at an approval gate and waits for a decision from outside.
`run.until_suspended` reports the pause as an outcome you can act on, and
calling that outcome's `resume(data)` hands the decision back and finishes the
run.

![Terminal output of the suspend-resume example](./screenshot.png)

## What It Teaches

Use this when something outside the flow (a person, a review tool, another
service) has to say yes before the flow can go on. The flow is one `suspend`
gate with the id `approve`. The first time the run reaches it, the gate has no
decision, so it calls `on()` (where a real flow would notify someone) and the
run comes back as `{ kind: 'suspended', id, resume }`. Calling
`resume({ approved: true })` runs the flow again from the same input, with the
decision filed under `approve`. This time the gate checks the decision against
`resume_schema` and hands it to `combine`, which returns `shipped:<brief>` or
`rejected:<brief>`.

The `resume` closure lives in the process that paused the run, so it's gone
once that process exits. When the answer may come after a restart, or on
another machine, keep the run in a store with `durable`, as in
[durable-runs](../durable-runs/).

Every step is a deterministic stub: no engine, no network, no model.

## What You Need

Nothing but pnpm and Node 24 or newer.

## Flow

The flow is a single `suspend` gate, so this tree draws the program that
drives it.

```text
run_suspend_resume      drive the approval gate from outside the flow
├─ run.until_suspended  the first run, which comes back suspended
│  └─ approve           suspend: no decision yet, so call on() and pause
└─ outcome.resume       run again from the same input with { approved: true }
   └─ approve           suspend: check the decision, then combine it with the brief
```

## How to Run

```bash
pnpm exec tsx examples/suspend-resume/main.ts
```

## What You'll See

`{ "suspended": true, "resumed": "shipped:beta feature" }`, which says that the
first run paused at the gate and the resumed run shipped the brief.

## Read Next

- [docs/human-in-the-loop.md](../../docs/human-in-the-loop.md#asynchronous-suspend-and-resume) covers gates that wait for people, and how to stream the pause to a UI.
- [durable-runs](../durable-runs/) keeps a paused run in a store, so it outlives the process.
- [Lesson 15, Pause and Pick Up Later](../../docs/learn/15-pause-and-pick-up-later.md) teaches `suspend`, then `durable`, step by step.
