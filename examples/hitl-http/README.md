# hitl-http

A flow that drafts a pull request body and then waits for a person to approve
it, over HTTP. The server starts the run, hands back an id, and lets go of the
request, so no socket stays open while the person decides.

![Terminal output of the hitl-http example](./screenshot.png)

## What It Teaches

`suspend` stops a flow at a gate, and `run.until_suspended` reports that stop
as a value instead of waiting on it. The outcome is either `done` with the
output, or `suspended` with a `resume` function. The server keeps that
function in a map under a fresh id and answers `202` with a pending record,
which is what a confirmation screen would show. Later, a decision arrives on
its own request, the server calls `resume(decision)`, and the flow finishes.

Use this when a web app needs a person to sign off before a step runs, such as
a publish button or a merge, and the decision might take longer than you'd
want to hold a request open.

The server has three routes, and a scripted client drives all three in order:

| Route | What it does |
| --- | --- |
| `POST /run` | Starts the flow with `{ brief }` and answers `202` with `{ status, id, brief }`. |
| `GET /pending/:id` | Returns the pending record, the part a person would read before deciding. |
| `POST /resume/:id` | Takes `{ approved }`, resumes the run, and answers with the result. |

`resume` runs the flow again from the top with the decision as resume data,
so `draft` runs twice. A stub costs nothing, but a model call there would be
paid for twice. The map is also only as durable as the process that holds it,
since a function can't be written to disk. A deployment that has to survive a
restart, or that drafts with a model, keeps its runs with `durable` and puts
the draft in a `checkpoint`, as [durable-runs](../durable-runs/) does.

Every step is a deterministic stub: no engine layer, no network beyond
localhost, no LLM calls.

## What You Need

Nothing but pnpm and Node 24 or newer. The server listens on a free port on
`127.0.0.1` and shuts down when the client is done.

## Flow

```text
sequence    draft a PR body, then merge or discard it once a person decides
├─ draft    stub a PR body from the brief, run again on resume
└─ approve  suspend: wait for the decision that POST /resume/:id brings
```

## How to Run

```bash
pnpm exec tsx examples/hitl-http/main.ts
```

## What You'll See

A small JSON report. `pending_status` is `202`, the answer to `POST /run`
while the run waits at the gate, and `resumed_result` is the merged PR body
that came back after the client approved it.

## Read Next

- [docs/human-in-the-loop.md](../../docs/human-in-the-loop.md#asynchronous-suspend-and-resume)
  covers `suspend`, `run.until_suspended`, and resuming a run.
- [durable-runs](../durable-runs/) keeps the same kind of run in a store, so
  it outlives the process.
- [Lesson 15, Pause and Pick Up Later](../../docs/learn/15-pause-and-pick-up-later.md)
  builds a flow that pauses, resumes without paying twice, and outlives its
  process.
