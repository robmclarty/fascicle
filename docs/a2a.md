# Serving a Flow over A2A

`serve_flow` lets an MCP client call a flow as a tool, and [`serve_acp`](./acp.md) makes a flow the agent in an editor. This guide covers the third shape, which is a flow as a network agent that other agents hand work to, whatever framework they're built on. [Agent2Agent](https://a2a-protocol.org) (A2A) is the protocol for that. An agent publishes a card that says what it does, a client sends it a message, and the work that follows is a task with a lifecycle of its own. `serve_a2a` from `fascicle/a2a` serves your flow as an A2A v1.0 agent over HTTP, and `a2a_step` calls a remote agent from inside a flow. [Protocols](./protocols.md) lays A2A beside ACP and MCP.

A2A's task lifecycle is why this is more than a wrapper. A task can stop and wait for the client's answer, and a Fascicle flow already stops at a `suspend` gate and waits for its resume data. [`durable`](./durable-runs.md) already keeps a suspended run in a store across processes. So every A2A task here is a durable run, and a task that waits for an answer can outlive the process that opened it.

`fascicle/a2a` needs the A2A SDK, which is an optional peer:

```bash
pnpm add @a2a-js/sdk
```

Without it, `serve_a2a` and `a2a_step` reject with an `a2a_sdk_missing_error` that names the install. Any 1.x release of the SDK from 1.3.0 works (the peer range is `^1.3.0`). The stores run on `node:sqlite`, which is built into Node, so they need nothing more.

## A2A in One Breath

Four words carry most of the protocol.

- **Agent card.** A small JSON file that an agent serves at a known address. It names the agent, says what it can do, and says where to send messages. A client reads the card first, the way you read a menu before you order.
- **Message.** One turn of talk between the client and the agent. It holds parts: text, data, or a file.
- **Task.** The unit of work that a first message opens. A task has an id and a state, and it can run for a long time, so the client can come back and ask how it's going.
- **Task state.** Where the task is right now. The ones you'll meet are `WORKING` (the agent is busy), `INPUT_REQUIRED` (the agent has asked a question and is waiting for the client's answer), `COMPLETED`, `FAILED`, and `CANCELED`. The last three are final.

A client keeps a conversation together with a `contextId`, which several tasks can share. It checks on a task with `GetTask`, and it watches one live with `SubscribeToTask`. Both appear below, each where it matters.

## `serve_a2a`

Your entry point stays yours. You call `serve_a2a` from your own file:

<!-- snippet: check -->
```ts
import { step } from 'fascicle'
import { serve_a2a } from 'fascicle/a2a'

const server = await serve_a2a({
  flow: step('echo', (text: string) => `you said: ${text}`),
  card: {
    name: 'echo',
    description: 'Says back what it was sent.',
    url: 'http://127.0.0.1:41241/',
    skills: [{ id: 'echo', name: 'Echo', description: 'Repeats a message.' }],
  },
  port: 41241,
})
console.log(`listening at ${server.url}`)
```

The server answers two things. A `GET` of `/.well-known/agent-card.json` returns the card, which is how a client discovers the agent, and a `POST` to `/` takes JSON-RPC, which is the one A2A binding this module serves. `card.url` is the address that clients reach the agent at. You state it because a server behind a proxy can't work it out for itself.

The server binds to `127.0.0.1` unless `host` says otherwise, so reaching the network is a decision that someone makes. It serves until you call `close`, and a SIGTERM or SIGINT does the same and then exits with the signal's code. Closing stops new connections, aborts each drive that's running, and disposes the `engine` you gave it. A task that you keep in [both stores](#keeping-tasks-past-a-restart) can outlive the drive.

The flow takes the message's text, since `to_input` defaults to `turn.text`. A flow that takes anything else needs a `to_input`, and the turn it's handed has more to offer:

| Field | What it holds |
| --- | --- |
| `text` | the message's text parts, joined |
| `data` | its data parts, in order |
| `files` | its file parts as sent, with bytes as base64 and a URL as a URL (the agent fetches nothing) |
| `message` | the raw A2A message (the agent loads none of the tasks that its `referenceTaskIds` name) |
| `history` | earlier exchanges in the same context, oldest first |
| `user` | the caller, as `authenticate` named them |
| `task_id`, `context_id` | the task this message belongs to, and its conversation |

## A Task Is a Durable Run

The task id is the run id. The agent drives its runs through the `runs` you hand it, or through `durable` over `memory_store` when you hand it none, so a task that survives a restart is a choice of store and not a second code path.

![A dry cleaner holding a task on its claim ticket](./images/dry-cleaning-ticket.svg)

*A task is a durable run: the client holds the task id, the run store holds the work, and with both stores on disk the shop can close overnight and lose nothing.*

| What arrives | What the agent does |
| --- | --- |
| A message with no task id | Starts a task and a run, with `to_input(turn)` as the run's input |
| A message for a task that waits on its client | Resumes the run at its gate with `to_resume(turn, gate)` |
| A message for a task that's working, or that waits on something else | Refuses it with `UnsupportedOperationError`, before the message is recorded |
| A message that already answered an earlier gate, with the same `messageId` | Refuses it with `UnsupportedOperationError`, so a message that's delivered twice answers one gate and not the next |
| A message for a task that has ended | The SDK refuses it with `UnsupportedOperationError` |

Where the run comes to rest decides the task's state:

| The run | The task |
| --- | --- |
| finishes | `COMPLETED`, with the output as its last artifact |
| stops at a gate that the client answers | `INPUT_REQUIRED`, with the gate's question as the status message |
| stops at a gate that something else answers | `WORKING`, with a status message that names the gate |
| refuses the client's answer | `INPUT_REQUIRED` again, with the schema's issues as the status message |
| stops because the agent closed and you supplied both stores | `WORKING` until another agent resumes it |
| throws | `FAILED`, with a line that says the task failed |
| is canceled | `CANCELED` |

`FAILED` is final in A2A, while `durable` drives a failed run again at the next event, and the A2A side wins. Once a task is `COMPLETED`, `FAILED`, or `CANCELED`, the agent deletes its run, because the task record keeps the result and nothing will drive the run again. The run store only ever holds live tasks.

A failed task's status says `The agent could not finish the task.` and nothing about why. The status goes to whoever sent the message, and an error's message can hold a connection string or a path that shouldn't leave the server. The error stays on your side. Each failed drive hands your `trajectory` an `a2a_task_failed` event with the `task_id`, the `error`, and the `error_name` and `error_stack` when the error has them, and an agent with no `trajectory` writes the same to stderr.

`to_failure` decides what the caller reads instead. `failure_message` is the one that sends the error's own message, for an agent whose callers are trusted with it:

```ts
import { failure_message } from 'fascicle/a2a'

to_failure: failure_message
```

## Gates: Client or External

A flow that asks a question does it with `suspend`, as it does anywhere else. The task stops at `INPUT_REQUIRED`, and the client's next message for that task is the answer:

<!-- snippet: check -->
```ts
import { z } from 'zod'
import { checkpoint, sequence, step, suspend } from 'fascicle'
import { serve_a2a } from 'fascicle/a2a'

const flow = sequence([
  checkpoint(step('draft', (version: string) => `Notes for ${version}.`), { key: 'draft' }),
  suspend({
    id: 'approve',
    on: () => {},
    resume_schema: z.object({ approved: z.boolean() }),
    combine: (notes: string, answer) => (answer.approved ? notes : `withheld: ${notes}`),
  }),
  step('publish', (notes: string) => `Published. ${notes}`),
])

await serve_a2a({
  flow,
  card: {
    name: 'release-notes',
    description: 'Drafts release notes and publishes them once they are approved.',
    url: 'http://127.0.0.1:41241/',
    skills: [{ id: 'notes', name: 'Release notes', description: 'Notes for the version you name.' }],
  },
  port: 41241,
})
```

The answer is the message's first data part, or its text when it has none, so a client that sends `{ "approved": true }` as data passes this gate's schema. `to_resume(turn, gate)` maps the message yourself, for a client that only sends text.

What the client is asked comes from `to_question(gate, payload)`. By default it's a line of text that names the gate (`Waiting for input at "approve".`), followed by the gate's payload as a data part, so the client can see what the run is asking about. Be aware of what that sends. The built-in `suspend` raises its whole input as its payload, which in the flow above is the draft, and in another flow could be state you meant to keep inside. Write a `to_question` when the default says too much:

```ts
to_question: (gate) => `Publish these notes? Answer { "approved": true } or { "approved": false } at ${gate}.`
```

The status message's metadata names the gate, as `metadata.fascicle.gate`, and carries a gate's `deadline_at` beside it when the gate set a `deadline_ms`. The timer stays with you, as it does for `durable`.

Not every gate is the client's to answer. A run can wait for a CI result, a timer, or a person who answers in some other interface, and `gates` says which gates those are:

```ts
gates: (gate) => (gate === 'ci' ? 'external' : 'client')
```

A task at an external gate rests `WORKING`, and a message for it is refused. The event it waits for resumes the run through `resume`, which both `a2a_agent` and the value that `serve_a2a` resolves carry:

```ts
await server.resume(task_id, { ci: { green: true } })
```

`resume` drives the run the way a message does and writes what follows to the task store, so the next `GetTask` reports it. The client's stream ended when the task came to rest at the gate, so a client that wants to watch the drive calls `SubscribeToTask` while `resume` is running, and it reads the drive from there to the end. A `CancelTask` that arrives in that time aborts the drive, as it does for any task that's running. When the task store fails a write during the drive, `resume` rejects with the store's error once the drive is over, and the next `GetTask` brings the record up to date with the run. An agent with an `authenticate` hook keeps each caller's tasks apart, so after a restart `resume` needs to be told whose task it is, with `{ user }` as its third argument.

A process that only holds the store (a webhook worker, say) can call `runs.resume` directly instead. The next `GetTask` picks up the change, and so does a `ListTasks` whose page holds the task.

A `ListTasks` that filters by state is answered from the states that are stored, so the agent first brings the stored tasks up to date. Only a task stored as submitted, working, or waiting for input can have moved, and the agent reads the run of each of those in the caller's scope, up to 100 in each of the three states, most recently changed first. A task whose run finished in another process is then on the `COMPLETED` page and off the `WORKING` one. The cap bounds what one request costs. A caller with more than 100 tasks open in one state can miss an older one on a filtered page until a later request, or a `GetTask`, reads it.

## Streaming

A client that calls `SendStreamingMessage` reads the task as server-sent events. Every drive records model chunks (see [Streaming a Durable Run](./durable-runs.md#streaming-a-durable-run)), and the agent turns each `model_call`'s text into artifact updates as the model writes it.

- **Text** goes into an artifact in chunks, with `append` on every chunk after the first and `lastChunk` on the last. Each drive streams into an artifact of its own, so the work that leads up to a question stays apart from the final answer.
- **`stream(step_id)`** routes each model call's text to `'artifact'` or `'none'`. A call with a `schema` streams raw JSON, and a flow with several calls would stream every draft, so route those away by their `step_id`.
- **Reasoning and tool calls** map to nothing, because A2A has no thought channel and no tool card. `to_events` is the escape hatch: it's handed every run event, and it can wrap `to_task_events` and add to what that returns.
- **The output.** When a drive finishes without streaming any text, the output becomes its artifact, a string as a text part and anything else as a data part. When text did stream and the output isn't a string, the output's data part closes the same artifact, so an agent client gets the structured result as well as the prose. `to_parts` replaces the mapping.
- **Replays stay quiet.** A resumed drive runs the flow again from its input, and a `model_call` before the gate that no `checkpoint` holds would stream the same text twice. The agent drops the chunks of every step that's replaying. A step speaks again once the drive is past the gate that was answered, which is how the text an `a2a_step` receives after a remote question still streams.

A quiet replay still bills. `a2a_agent` writes a warning to stderr when the flow has such a step, and wrapping the step in a `checkpoint` is the fix, as it is for any flow that suspends (see [Durable Runs](./durable-runs.md)).

A stream ends when the task does, and also when the task stops to ask a question, in which case the client's answer opens a new one. A task that comes to rest `WORKING` at an external gate ends its stream too, and the client polls `GetTask` or calls `SubscribeToTask`. A client that disconnects stops the stream it was reading and nothing else, since A2A keeps a dropped connection apart from a cancel.

A blocking `SendMessage` gets the same events, folded into the task that it returns, and `returnImmediately: true` returns the task at once.

## Cancel

`CancelTask` aborts a task that's running in this process. The agent waits for the flow to settle (even when the flow ignores the abort), ends the task `CANCELED`, and deletes the run. A task that waits at a gate is canceled where it stands. A cancel that comes once the flow has finished changes nothing, so the task keeps its result and the caller hears that it can't be canceled.

After a restart, or when another process is driving the task, the task record still goes `CANCELED` at once and the run is deleted as soon as nothing holds it. The process that holds the drive finds out by reading. Every drive reads its task's record every `cancel_poll_ms` (2,000 by default), and aborts itself once the record says `CANCELED`, so a drive in another process stops within that interval and its result is dropped. Each read is one `load` on the task store. An agent that is the only one over its stores can set `cancel_poll_ms: 0` to turn the reads off, and a drive that another process cancels then runs on to its next resting place.

## Keeping Tasks Past a Restart

Two stores sit under an agent. The runs go in a `DurableStore`, and the task records, which are what `GetTask` and `ListTasks` answer from, go in the SDK's `TaskStore`. Both default to memory. `sqlite_store` from `fascicle/adapters` and `sqlite_task_store` from `fascicle/a2a` keep them on disk, and they can share one file:

<!-- snippet: check -->
```ts
import { durable, step } from 'fascicle'
import { serve_a2a, sqlite_task_store } from 'fascicle/a2a'
import { sqlite_store } from 'fascicle/adapters'

const path = './agent.db'

const server = await serve_a2a({
  flow: step('echo', (text: string) => `you said: ${text}`),
  card: { name: 'echo', description: 'Says back what it was sent.', url: 'http://127.0.0.1:41241/', skills: [] },
  port: 41241,
  runs: durable({ store: sqlite_store({ path }) }),
  task_store: sqlite_task_store({ path }),
})
console.log(`listening at ${server.url}`)
```

`sqlite_task_store` takes a `path` (a file, or `':memory:'`) and an optional `timeout_ms`, which is how long a write waits for another connection's lock before it gives up. It defaults to 5000 milliseconds, and a busy file that several agents share may want more.

Keep both or neither. A durable run store beside a task store in memory answers `TaskNotFoundError` after a restart, for runs that still exist.

Suppose you shut down the server while it's publishing a draft that someone just approved. If you supplied both `runs` and `task_store`, a task that the shutdown interrupts stays `WORKING`. Keep its id. Once the new server has opened the same stores, call `await server.resume(task_id, {})` on it. The empty object means you have no new answers. The run already has the approval, along with any work that a `checkpoint` saved. A step that was halfway through can run again, so give a service that publishes the draft a key it can use to recognize a second request.

The new server waits for you to call `resume`. A client that sends another message to a `WORKING` task still gets `UnsupportedOperationError`. If the task belongs to a caller that you authenticated, pass `{ user }` as the third argument to `resume`. A task that was waiting at a gate when the server closed still waits for its answer. A task that the client canceled stays `CANCELED`.

The two stores can't share a transaction, so the runs are the source of truth. Whenever the agent loads a task that hasn't ended, it reads the task's run and brings the record up to date. That keeps `GetTask` honest when something else drove the run, and it repairs a record that a crash left behind between the two writes.

`filesystem_store` and `object_store` hold the runs as well, and so does any store that passes `checkpoint_store_conformance`. The SDK ships task stores of its own for Postgres, MySQL, and SQLite, and a `TaskStore` is three functions if you want to write one.

Several agents can serve from one pair of stores. A task belongs to whichever process is driving it, and the others report it `WORKING` and refuse its messages until it rests. A client that's subscribed in one process doesn't see events from a drive in another, since that would take a broker between them.

## Context History

A2A groups tasks into a conversation by `contextId`. `turn.history` holds the earlier exchanges in the turn's context, oldest first: what the user opened each earlier task with, and the text it ended with. It reads the 20 most recent tasks unless `history_limit` says otherwise. Within one task, the rounds are gates and not history.

## Callers and Limits

An ACP agent runs on stdio for one user at a time. An A2A agent faces the network, and every message it takes runs paid model calls, so its defaults are cautious.

`authenticate(request)` returns the caller, or `null`, which answers 401:

```ts
authenticate: (request) => {
  const token = request.headers.get('authorization')
  return token === `Bearer ${process.env['AGENT_TOKEN']}` ? { name: 'ci', authenticated: true } : null
}
```

The caller's name scopes their task records, so one caller can't read, list, or cancel another's tasks, and it reaches the flow as `turn.user`. The card advertises `security_schemes` and `security_requirements` as you give them, and Fascicle checks nothing that the hook doesn't. With no hook, every caller is anonymous and they all share one set of tasks. Keep such an agent on localhost, or behind something that authenticates. The card itself is always public, since reading it is how a client finds out what to send.

Don't serve [`workspace_tools`](./acp-coding.md), or any tool that touches the machine, without an `authenticate` hook. Anyone who can reach the port can otherwise run the tool.

| Limit | Default | What happens past it |
| --- | --- | --- |
| `max_body_bytes` | 1,048,576 | 413 |
| `max_drives` | 8 | a message that would start a task answers 429 with `retry-after` |
| `host` | `127.0.0.1` | nothing off the machine can connect |

An answer to a waiting task isn't held to `max_drives`, since refusing it would strand a task that's already been paid for.

The JSON-RPC path takes only a body that says it's `application/json`. A web page can post to localhost without the browser asking first, but it can't post a body with that content type, so a page you happen to visit can't start tasks on an agent that's listening on your machine.

A page can also point a domain of its own at your machine, and the browser then lets it post whatever it likes. So while `serve_a2a` listens on a loopback address, it takes a message only when the request's `Host` names a loopback address too, or the host of the card's `url`, and it answers 403 to any other. A proxy on the same machine has to pass one of those on. When nginx's `proxy_pass` names an `upstream` block it sends the block's name, so add `proxy_set_header Host localhost;` there. A container that calls the agent as `host.docker.internal` needs that name in the card's `url`. `a2a_agent` leaves the `Host` to the server you run it under.

## Without the Server

`serve_a2a` is process glue around `a2a_agent`, which builds the same agent with its handlers ready and nothing listening:

<!-- snippet: check -->
```ts
import { step } from 'fascicle'
import { a2a_agent } from 'fascicle/a2a'

const agent = await a2a_agent({
  flow: step('echo', (text: string) => `you said: ${text}`),
  card: { name: 'echo', description: 'Says back what it was sent.', url: 'https://agents.example.com/echo/', skills: [] },
  rpc_path: '/echo/',
})

const response = await agent.fetch(new Request('https://agents.example.com/.well-known/agent-card.json'))
console.log(response.status)
```

`agent.fetch` is a web handler from a `Request` to a `Response`, so the agent runs under whatever framework you already have, and `rpc_path` moves JSON-RPC off the root. `agent.request_handler` is the SDK's own handler, for mounting the REST or gRPC binding with the SDK's helpers.

`agent.close` aborts every drive and waits for each to settle. It leaves the stores to you, since you opened them. If you left either store to the agent, a task that the shutdown interrupts ends `FAILED`. If you supplied both, [another agent can pick it up](#keeping-tasks-past-a-restart). A closed agent answers 503 to every HTTP request, and its `resume` throws `a2a_error`. A webhook that arrives during a shutdown can answer with an error then, so that its event is delivered again to the next agent.

## Calling a Remote Agent

`a2a_step` is a step that sends its input to a remote agent as one message and resolves what the task produced:

<!-- snippet: check -->
```ts
import { run, sequence, step } from 'fascicle'
import { a2a_step } from 'fascicle/a2a'
import type { A2aResult } from 'fascicle/a2a'

const flow = sequence([
  a2a_step({ id: 'notes', url: 'http://127.0.0.1:41241' }),
  step('report', (result: A2aResult) => result.text),
])

console.log(await run(flow, 'v1.2'))
```

The step reads the agent's card from `/.well-known/agent-card.json` under `url`, once for each step value. A string input is the message's text. An object's `text` and `data` become a text part and a data part, and its `context_id` continues a conversation with the agent. The result holds the task's artifacts, with their data parts as `data` and their text as `text`. The chunks of one artifact join as they arrived, and a blank line sits between one artifact and the next. A Fascicle agent's task holds an artifact for each drive, so when a model streamed before a question and another step answered after it, `text` holds both. Route the earlier call to `'none'` with `stream` on the agent when only the answer should come back.

- **Streaming.** The step reads the reply as a stream when the card says the agent can stream. Under `run.stream` or `record_chunks`, each chunk of the remote agent's text becomes a `model_chunk` event under the step's id, so everything that already shows a model call's text (`fascicle/ui`, an ACP thread, an A2A artifact) shows the remote agent's text too. Each change of the task's state becomes an `emit` event that carries `a2a_status` (the `task_id`, the `state`, and the status `text`), and the task a round opens is named once in an `emit` event that carries `a2a_task` (the `task_id` and the `context_id`).
- **Choosing for yourself.** `stream: true` reads the reply as a stream and `stream: false` sends a blocking request, whatever the card says. Leave it out to follow the card.
- **Without streaming**, the step sends a blocking `SendMessage`. Either way, while the task is still working it polls `GetTask`, on a backoff that starts at half a second and stops growing at five. A poll that fails is made again, since the agent may be restarting, and the eighth failure in a row ends the step with its error.
- **Failures.** A task that ends `FAILED`, `REJECTED`, or `CANCELED`, or that wants credentials partway through, throws `a2a_error`, which carries the state and the status text.
- **Abort** stops the stream and asks the remote agent to cancel the task before the step throws.
- **Headers.** `headers` go with every request to the origin of `url`, the card's included. A function runs before each request, for a token that refreshes. The agent's card chooses where messages are sent, so a card that names another origin gets its requests without your headers, and your token stays with the host that you named. A redirect to another origin is followed without them too, and `http` and `https` on one host are two origins, so give the step the `url` that the agent answers at.

A remote question becomes a local `suspend`. When the remote task stops at `INPUT_REQUIRED`, the step suspends its own run at a gate named `<step id>_<round>` (`notes_1` above), with the remote question as the gate's payload. Resuming that gate sends the answer to the same remote task as its next message, a string as text and anything else as data.

That's what lets agents chain. A Fascicle agent that calls another and gets a question surfaces it as its own `INPUT_REQUIRED`, all the way up to whoever runs the outermost flow, and the answer travels back down the same way. The remote agent's text streams into the outer task's artifact as it would for a model call. When a later step's output is what the client should read instead, route the `a2a_step` to `'none'` with `stream`.

It needs a checkpoint store, because the step keeps each round's result in a `checkpoint` so that a replay doesn't send the message again. `durable` gives every drive one, and so does an `a2a_agent`. Under a plain `run` with no `checkpoint_store`, a remote question throws an `a2a_error` that says so.

The reply to an answer can get lost after the remote agent has taken the answer. So before the step sends one, it reads the task with `GetTask`. Once the task has moved on, the answer isn't sent again, and the step goes on from wherever the task stands now, which may be its next question. While the task still asks the same question, the answer goes out again under the same id, and a Fascicle agent takes it only once. The step finds its answer in the task's history. An agent built on another library may leave your messages out of it. If its task is already at the next question, the answer is sent again and can count for that one. The message that opens a task has no task to look it up in, so a reply that's lost there can leave a second task behind.

The checkpoint's key is the step id, the round, and a digest of what the round sends. A second call that sends the same thing under the same store gets the first call's reply back and never reaches the agent. `durable` keeps a store for each run, so there it takes one run that calls the step twice with the same input. A `checkpoint_store` that you pass to `run` is shared by every run you pass it to, so give each run a store of its own when the agent should be asked again.

## What's Left Out

- **Push notifications.** They'd have the server call URLs that clients hand it, which brings server-side request forgery and stored credentials with it.
- **The REST and gRPC bindings.** `request_handler` lets you mount either with the SDK's own helpers.
- **Signed cards, the extended card, and multi-tenancy.**
- **A2A v0.3.** A request that doesn't say `A2A-Version: 1.0` is refused with `VersionNotSupportedError`.
- **A remote agent as a model call's tool.** A tool can't suspend, so a remote question would come back as a tool result.
- **Deadline timers and retention sweeps**, which stay with you, as they do for `durable`. Task records are kept until you delete them.
- **Fetching a file part's URL.** The part reaches the flow in `turn.files`, as sent.

## A Worked Example

[`examples/a2a-agent/`](../examples/a2a-agent/) runs both halves in one file with no key. It serves a release-notes flow over one SQLite file, calls it from a second flow through `a2a_step`, restarts the server while both sides wait on the agent's question, and then answers.
