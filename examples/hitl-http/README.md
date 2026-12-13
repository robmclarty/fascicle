# hitl-http

**What it teaches:** how a paused flow waits for a person to decide over HTTP, so the server does not block a socket while the decision is made.

**Use this when** a web app needs approval from a person before a step runs, such as a publish gate or a review step.

![Terminal output of the hitl-http example](./screenshot.png)

A flow drafts something, then pauses at an approval gate with `suspend`. `run.until_suspended` reports the pause as a typed outcome. The server keeps the outcome's `resume` function under an id and returns a pending record, which is the payload a confirmation screen would show. A person (here, a scripted client) fetches that record, decides, and posts the decision back. The server calls `resume(decision)` and returns the final result.

The store is an in-memory `Map` for brevity, and a function cannot outlive the process that holds it. A deployment that must survive a restart keeps its runs with `durable` instead. [durable-runs](../durable-runs/) shows that version.

Every step is a deterministic stub, so there is no engine, no model call, and no network beyond localhost.

## What You Need

Nothing.

## Flow

```text
sequence    draft, then merge or discard once a human decides
├─ draft    stub PR body from the brief, run again on resume
└─ approve  suspend: wait for the decision that POST /resume/:id supplies
```

## Run

```bash
pnpm exec tsx examples/hitl-http/main.ts
```

## Read Next

- [Human-in-the-loop](../../docs/human-in-the-loop.md): pauses, approvals, and durable runs.
- [Lesson 15, Pause and Pick Up Later](../../docs/learn/15-pause-and-pick-up-later.md): a flow that pauses, resumes without paying twice, and outlives its process.
