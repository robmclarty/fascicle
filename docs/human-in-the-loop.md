# Human-in-the-Loop

Human-in-the-loop means that a person checks what your flow is about to do,
and says yes or no, before the flow goes on. Fascicle gives you two ways to put
a person in the loop, and they solve different problems. Which one you want
depends on whether you can afford to hold the process open while the person
decides.

- **Asynchronous approval (`suspend` / resume).** The flow pauses, unwinds, and
  hands control back to your program. A human decides minutes, hours, or days
  later, out of band (by email, in Slack, on a review page). Nothing holds a
  socket or a process open while you wait. The
  [asynchronous section](#asynchronous-suspend-and-resume) shows how.
- **Synchronous approval (`on_tool_approval`).** A tool call blocks inside a
  single run until a handler returns yes or no. It's the one you want when the
  decision is fast and in-band, like a confirm dialog on a request that's
  already in flight. The [synchronous section](#synchronous-tool-approval)
  shows how.

| You want | Use | Read |
| --- | --- | --- |
| A person to approve a draft minutes, hours, or days later | `suspend`, or the `gate` composite | [Asynchronous: Suspend and Resume](#asynchronous-suspend-and-resume) |
| That wait to survive a restart, or to resume on another machine | `durable`, with a store | [Durable Runs](./durable-runs.md) |
| A yes or no on a tool call before it runs, while the request is still open | `needs_approval` on the tool and `on_tool_approval` on `model_call` | [Synchronous: Tool Approval](#synchronous-tool-approval) |
| A resumed run's model output streamed to a chat UI | `fascicle/ui` | [Streaming the Outcome to a UI](#streaming-the-outcome-to-a-ui) |

## Asynchronous: Suspend and Resume

`suspend(...)` fires an `on(...)` side effect (notify a human), then pauses
the run. Drive the flow with `run.until_suspended`, which reports the pause
as a typed outcome instead of an exception. You get `{ kind: 'done', output }`
when the flow completes, or `{ kind: 'suspended', id, payload, resume }` when a
gate fires. `payload` is `{ input }`, where `input` is the value that reached
the suspend gate (the draft awaiting approval, say), so you can show the
approver what's being decided without working it out again. When the decision arrives, call
`resume(data)`. That re-runs the flow with the decision keyed under the gate's
id, the flow continues into `combine`, and the promise resolves to the next
outcome, so you drive several gates by resuming repeatedly. Real errors still
throw.

<!-- snippet: check -->
```ts
import { run, sequence, step, suspend } from 'fascicle';
import { z } from 'zod';

const flow = sequence([
  step('draft', ({ brief }: { brief: string }) => ({ brief, draft: `PR for ${brief}` })),
  suspend({
    id: 'approve',
    on: () => {
      // Notify a human out of band (Slack, email, a task queue). The run then
      // unwinds; nothing blocks while you wait for the decision.
    },
    resume_schema: z.object({ approved: z.boolean() }),
    combine: (drafted: { brief: string; draft: string }, resume) =>
      resume.approved ? `merged: ${drafted.draft}` : `discarded: ${drafted.draft}`,
  }),
]);

export async function drive(input: { brief: string }): Promise<string> {
  const outcome = await run.until_suspended(flow, input);
  if (outcome.kind === 'done') return outcome.output;
  // Persist `input` keyed by an id, return control to your server, and wait.
  // Later, when the human approves, resume with the decision:
  const resumed = await outcome.resume({ approved: true });
  if (resumed.kind !== 'done') throw new Error('a later gate suspended again');
  return resumed.output;
}
```

The underlying signal is still a thrown `suspended_error`, so if you'd rather
call plain `run(...)` you can catch it and re-run with
`{ resume_data: { [id]: data } }` yourself. `run.until_suspended` packages
exactly that dance for you.

Three things to know before you ship this:

- **Each id takes one decision per run.** Give every `suspend` and `gate` an
  id of its own, and let a run reach each one only once for each input. Resume
  data is keyed by id, so two places that shared an id would share one answer.
  The run enforces this with a `duplicate_suspend_id_error`, and its `reason`
  says which case you hit.
  - **One id in two places (`declared_twice`).** The run refuses the flow
    before any step runs. The message names each place and tells you to give
    each `suspend` and `gate` an id of its own. A `gate` counts through the
    `suspend` inside it.
  - **Two arms of a `branch`.** These count as two places, so they also fail
    with `declared_twice`. A resume replays the branch's condition, and it
    could hand one arm's approval to the other.
  - **The same gate on a new input (`reached_twice`).** A run that reaches one
    `suspend` again on a different input fails there, because the answer it
    holds was about the first input. Reaching it again on the same input is
    fine, which is what a `retry` does when it runs the step again. Inputs are
    compared by what they hold, so a copy counts as the same one. An object
    that doesn't show what it holds, such as a `File`, only matches itself.
  - **Inside a `map`.** A `suspend` or `gate` there fails at the second item
    with `reached_twice`. For one decision that covers every item, approve
    the batch at a gate before the `map`.
  - **Inside a `loop`.** A `suspend` or `gate` there fails in the second
    round with `reached_twice`. For one decision that covers every round,
    approve the loop's result at a gate after the `loop`.
- **Resume replays from the original input.** `resume(...)` re-executes every
  step before the suspend point. That's harmless for pure steps, but wrap any
  expensive or side-effecting prior step in `checkpoint(...)` against a
  `checkpoint_store` so it's memoized instead of repeated on resume.
- **Persist the run if it has to outlive the process.** The outcome's
  `resume` is a closure, so it can't survive a restart. An in-memory map is
  fine for a demo. If your deployment restarts, or resumes runs from events
  in short-lived invocations, keep your runs with
  [`durable`](./durable-runs.md), which persists the input and the resume data
  for you.

> **Paid steps replay on resume.** Resuming after a process restart replays
> every step before the gate that isn't checkpointed, and that includes paid
> model calls. The provider bills the replay like any other call. Wrap your paid
> leaves in `checkpoint(...)` with a `checkpoint_store` before any `suspend`
> gate, and a resume reads the memoized result instead of buying it again.
> When the gate shows that result to an approver, pass both
> `on_write_error: 'fail'` and `on_read_error: 'fail'` to the `checkpoint`. A
> failed write then fails the run before anyone is asked, and a failed read
> fails it rather than run the step again. By default each is only recorded,
> so the run would go on, and a resume would run the step again and carry on
> with a result that nobody approved.
>
> Every `model_call` counts as a side effect, and so does any step you mark with
> `{ side_effect: true }`. When a resumed run runs one of them again before it
> reaches the gate it was resumed at, the trajectory records a `step_replayed`
> event that names the step, and you'll see a replay that costs money there
> long before it's on the bill.
>
> You don't have to wait for a resume to find them, either.
> `describe.replays(flow)` reads the flow's shape and names every marked step
> that can run before a gate with no checkpoint to protect it, so a test that
> expects it to come back empty catches them before anything runs. It can't see
> a model call that a step's body makes without declaring it as an `arm`, which
> is one more reason to declare your arms.

![A train waiting at a red signal](./images/train-at-signal.svg)

*A resume replays the run from its original input, so checkpointed steps pass without paying, and unprotected model calls bill again.*

The packaged form of that rule is the `gate` composite. It wraps a step,
checkpoints that step's result, and then suspends, so you don't have to pair a
`checkpoint` and a `suspend` yourself.

> **A gate needs a store, or it can't be resumed.** A gate with no store still
> suspends, but when you resume it, the run fails with `gate_result_error` and
> `reason: 'no_store'`, because the gate has nowhere to read back the result
> that the approver saw. Give the gate its own `store`, or pass a
> `checkpoint_store` to the run.

![An approver signing the draft from a sealed envelope](./images/sealed-envelope-gate.svg)

*A gate seals its inner result in the store before it asks, so a resume opens the same result the approver saw, and with no store the resume fails with `no_store`.*

```ts
import { gate, step } from 'fascicle';
import { filesystem_store } from 'fascicle/adapters';

const draft_step = step('draft', ({ brief }: { brief: string }) => `PR for ${brief}`);

// A test can use memory_store() instead. A filesystem store keeps the result
// through a restart.
const store = filesystem_store({ root_dir: '.fascicle/checkpoints' });

const approved = gate(draft_step, { id: 'approve', store });
```

`gate` runs the inner step, checkpoints its result under `gate:<id>`, then
suspends with `{ input: result }` as the payload (`format` projects the
approver's view into `input`, and the store always holds the raw result). A
resume, or a fresh run after a restart with the same store, serves the inner
result from the checkpoint instead of re-running it, so you don't pay for the
model call twice, and approval passes the inner result through unchanged. A
store that fails the write fails the run before it suspends, since `gate` passes
`on_write_error: 'fail'` to its checkpoint.

A resumed gate never runs its inner step again. It serves the result that it
stored, which is the one the approver saw, or it fails the run with
`gate_result_error`, and the error's `reason` tells you why.

| `reason` | When it happens | What to do |
| --- | --- | --- |
| `unverified` | A durable run has no reference for this approval. | Reconcile prior effects and ask again under a fresh run id. |
| `read_error` | The store failed the read or the saved result changed. | Resume again once the store reads. The approval is still in the run's resume data, so the run finishes. |
| `missing` | The store no longer holds the result. | Delete the run and start it again. |
| `no_store` | The gate has no store, neither its own `store` nor the run's `checkpoint_store`. | Give the gate a store. |

A malformed answer to `suspend` raises `resume_validation_error` through
`fallback`, `retry` and a settling `map`. The durable driver keeps the
question and its original deadline open. Send a corrected answer. If you
want to accept more than one spelling of an answer, put that in the schema.
Handle a valid rejection in `combine`. A failure to read a gate's approved
result also passes through these composers.

If you hand a gate its approval through `resume_data` before it ever
suspended, it counts as resuming too. It fails with `missing`, or with
`no_store` when it has no store, since nobody has seen anything yet. When the
step is cheap and deterministic enough to run again on every resume, use a
plain `suspend` instead of a gate.

One run reaches a gate once per input. A gate's key is fixed, so in a `map` or
a `loop` it would serve one stored result to every item or round, when the
approver had seen only one of them. Instead it fails at the second item or round
with `duplicate_suspend_id_error` (`reason: 'reached_twice'`), before that
item runs the inner step, and a `retry` that runs the gate again on the same
input still passes. If you want one decision for all of them, approve a map's
batch at one gate before the `map`, or a loop's result at one gate after the
`loop`.

Reach for raw `checkpoint` plus `suspend` when the approval decision has to
shape the output (`combine`), and pass both `on_write_error: 'fail'` and
`on_read_error: 'fail'` to the checkpoint there. A hand-built pair can't tell a
first run from a resume, so it fails a first run's failed read as well, which
costs you a retry and never an approval of a result that nobody saw.

A complete server that runs this over HTTP (POST to start, GET the pending
approval, POST the decision to resume) is in
[`examples/hitl-http/main.ts`](../examples/hitl-http/main.ts). The minimal mechanical
version is [`examples/suspend-resume/main.ts`](../examples/suspend-resume/main.ts).

## Durable Runs

A person can take days to answer, and your process may not live that long.
When your run has to wait longer than your process lives, keep it with
`durable`. It saves the run's input, its resume data, and where it stopped,
all in a store that you choose, so a fresh process can resume the run when the
decision arrives. [Durable Runs](./durable-runs.md) shows how, helps you pick
the store (`object_store` is the one for a fleet of hosts), and covers how you
stream a durable run's model output.

## Streaming the Outcome to a UI

Once a run is resumed, stream its model output straight to a `useChat` endpoint
(rendered by AI Elements or Streamdown) with `fascicle/ui`. It maps the run's
event stream onto the AI SDK UI message-stream protocol and returns an SSE
`Response` you can hand back from a route handler.

This subpath speaks the AI SDK's UI protocol, so it imports `ai` directly and is
the one subpath that needs that optional peer even on `transport: 'native'`. Run
`pnpm add ai`, because without it your import fails at module resolution.

<!-- snippet: check -->
```ts
import { create_engine, model_step, run } from 'fascicle';
import { to_ui_message_response } from 'fascicle/ui';

const engine = create_engine({
  providers: { anthropic: { api_key: process.env.ANTHROPIC_API_KEY ?? '' } },
});
const chat = model_step({ engine, model: 'claude-sonnet-5-5' });

export function chat_handler(request: Request): Response {
  return to_ui_message_response(
    run.stream(chat, 'Summarize the approved change.', {
      abort: request.signal,
      install_signal_handlers: false,
    }),
  );
}
```

The stream doesn't stop the run on its own. When the user closes the tab, the
response goes away, but the run keeps calling the model (and you keep paying
for it) until its flow ends. A route handler's `request.signal` fires when the client
disconnects, so passing it as `abort` ends the run along with the request, and
the run's cleanup handlers still run on the way out.

For a `node:http` server that holds a `ServerResponse` rather than returning a
web `Response`, use `pipe_ui_message_stream_to_response(handle, res)` from the
same module, which resolves once the response has ended. A `ServerResponse`
carries no signal of its own, so abort a controller of your own when the
response closes:

<!-- snippet: check -->
```ts
import type { IncomingMessage, ServerResponse } from 'node:http';
import { create_engine, model_step, run } from 'fascicle';
import { pipe_ui_message_stream_to_response } from 'fascicle/ui';

const engine = create_engine({
  providers: { anthropic: { api_key: process.env.ANTHROPIC_API_KEY ?? '' } },
});
const chat = model_step({ engine, model: 'claude-sonnet-5-5' });

export async function chat_listener(_req: IncomingMessage, res: ServerResponse): Promise<void> {
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  await pipe_ui_message_stream_to_response(
    run.stream(chat, 'Summarize the approved change.', {
      abort: controller.signal,
      install_signal_handlers: false,
    }),
    res,
  );
}
```

The response closes after a normal finish too, and that's harmless, because an
abort that arrives once the run has ended does nothing.

## Synchronous: Tool Approval

When the decision is in-band and immediate, gate a tool instead of suspending.
Flag the tool with `needs_approval` and pass an `on_tool_approval` handler to
`model_call`. Under the default `tool_error_policy: 'feed_back'`, a denied call
goes back to the model as a `tool_approval_denied` tool error and the loop
carries on, and under `tool_error_policy: 'throw'` it throws
`tool_approval_denied_error` instead. A flagged tool with no handler to ask
always throws, so if you forget the handler, the call fails closed. See the tool
loop recipe in [docs/cookbook.md](./cookbook.md#tool-loops) for the full shape.
