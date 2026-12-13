# suspend-resume

**What it teaches:** how a flow pauses to wait for a decision, and how the caller resumes it with that decision.

**Use this when** a person, or another system, must approve something before the flow can continue.

![Terminal output of the suspend-resume example](./screenshot.png)

`run.until_suspended` reports the pause as a typed outcome. Calling the outcome's `resume(data)` runs the flow again with the decision, and the flow continues into `combine`.

Every step is a deterministic stub, so there is no engine, no network, and no model call.

## What You Need

Nothing.

## Flow

The flow is a single `suspend` step, so this tree draws the program that drives it.

```text
run_suspend_resume      drive the approval gate from outside the flow
├─ run.until_suspended  first run; resolves to a suspended outcome
│  └─ approve           suspend: no decision yet, so call on() and pause
└─ outcome.resume       re-run from the same input with { approved: true }
   └─ approve           suspend: check the decision against resume_schema
      └─ combine        shipped:<brief> if approved, else rejected:<brief>
```

## Run

```bash
pnpm exec tsx examples/suspend-resume/main.ts
```

## Read Next

- [Human-in-the-loop](../../docs/human-in-the-loop.md): pauses that wait for people.
- [Concepts](../../docs/concepts.md#suspend-and-resume): how `suspend` and `resume` work.
- [Lesson 15, Pause and Pick Up Later](../../docs/learn/15-pause-and-pick-up-later.md): a flow that pauses, resumes without paying twice, and outlives its process.
