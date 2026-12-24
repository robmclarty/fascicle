# Relaying a Child Agent over ACP

A relay is an ACP agent that hands its work to another ACP agent and passes the results back to the editor. You'd build one when the agent you want already exists, and you want to stand between it and the editor, to watch what it does or to keep some of what it sends to itself. This page assumes you've read [Serving a Flow over ACP](./acp.md).

![A switchboard operator relaying a child agent](./images/switchboard-relay.svg)

*A relay passes most of its child's calls through to the editor, keeps the few the editor would take for its own, and pulls every plug when the session closes.*

A flow can hand each turn to another ACP agent that it runs as a child process, and pass on to the editor what the child does. Fascicle doesn't start the child or speak ACP to it, and it doesn't decide which of the child's updates the editor sees, because those are the relay's own. What it gives the flow is the four things that a step can't do by itself. It can send an update as it is, ask the client, name the turn's stop reason (see [Naming the Stop Reason](#naming-the-stop-reason)), and stop the child when the session closes.

## Sending an Update as It Is

`acp_send(ctx, update)` sends one `SessionUpdate` to the client from inside a step, exactly as the flow gives it, except that the agent puts the session's own id on it in place of the child's. It goes through the turn's ordinary sending, in order with any model call's chunks. So it stops when the turn is cancelled, a message chunk counts toward the reply and the history, and a store that keeps turns keeps it. A custom `to_updates` that falls back to `to_session_updates` sends it too.

A payload that isn't an update is dropped. So is a message or thought chunk with no `content` record, since a relay passes on its child's JSON as it came, and the turn can't record a chunk that it can't read. An update can be lost the way a model's chunk can, when the client reads slower than the run produces and more than 10,000 events wait, and the agent says so on stderr.

## Asking the Client

`session.request(method, params, signal)` sends one JSON-RPC request to the client and resolves with its result. That's how a relay passes on its child's `session/request_permission`, `fs/read_text_file`, or `terminal/create`. Any method goes, since Fascicle keeps no list of them, and `params.sessionId` is replaced with the session's own id. A client's error rejects with the SDK's `RequestError`, its code and data intact, so the relay can hand its child the same error back. Pass the step's `ctx.abort` as `signal`. When it fires, the request is withdrawn with `$/cancel_request`, and it rejects with the abort's reason at once, without waiting for the client to answer.

A request keeps its place among the turn's updates. While the session's turn is in flight, it first waits until the client has been sent every update the turn had produced, so a request made straight after an `acp_send` arrives after that update, and a permission prompt can't land ahead of the card it asks about. A turn that's cancelled ends that wait, and the request rejects without being sent. Between turns it goes out at once, and once the session has closed it rejects, naming the session. `session.approve` is still the way to ask before a tool call of the flow's own.

## Naming the Stop Reason

A flow that hands its turn to something other than a model call, such as a child agent, knows why the turn ended better than the agent can tell. `acp_stop(ctx, reason)` names the turn's stop reason from inside a step, and the reason is one of `end_turn`, `max_tokens`, `max_turn_requests`, and `refusal`.

A named reason takes its place among the model calls' finishes, and whichever one the run recorded last decides the turn's. So a model call that finishes after the flow named a reason overrides it, and a flow names its reason last. A schema call that throws `incomplete_generation_error` after either one still decides the turn, as it does after a model call's finish. A turn the client cancelled still answers `cancelled`, which a flow can't name, since only the client cancels a turn. A named `refusal` keeps the turn out of the history and leaves no transcript, as a filtered reply does. A flow that names nothing ends its turn as the table in [How a Turn Ends](./acp.md#how-a-turn-ends) says.

## Stopping the Child with the Session

`session.on_close(fn)` registers a function that runs once when the session closes: on `session/close`, on `session/delete`, and when the connection closes. It runs after the session's last turn has settled and before the session's MCP servers close. The functions run in the order they were registered, and one that throws is reported on stderr and stops neither the next one nor the close. They also run when the flow builder throws, before the session is refused, so a builder that started a child and then failed doesn't leave it running. A function registered after its session closed runs at once.

`serve_acp` waits for the sessions to close before it disposes the engine, on a closed stdin and on SIGTERM or SIGINT alike. It waits 5 seconds at most, and says so on stderr when it stops waiting. A process killed outright runs nothing, so start the child in a way that ends it along with its parent.

The flow builder runs again whenever the user picks another model, and whenever a reopened session is handed other MCP servers or other additional directories. So a builder that starts something for its session mustn't start it twice. Keep it in a `Map` by `session.id`, outside the builder, and register its stop once, as it starts.

## A Relay, Whole

This relay forwards its child's updates, passes the child's requests on to the client, names the stop reason the child reported, and stops the child when the session closes. `start_child` stands in for the code that spawns the child and speaks ACP to it, which is the relay's to write:

<!-- snippet: check -->
```ts
import type { SessionUpdate, StopReason } from '@agentclientprotocol/sdk'
import { step } from 'fascicle'
import { acp_send, acp_stop, serve_acp } from 'fascicle/acp'
import type { AcpMode, AcpSession, AcpTurn } from 'fascicle/acp'

type ChildEvent =
  | { readonly kind: 'update'; readonly update: SessionUpdate }
  | { readonly kind: 'notification'; readonly method: string }
  | {
      readonly kind: 'request'
      readonly method: string
      readonly params: Record<string, unknown>
      readonly answer: (result: unknown) => void
      readonly fail: (error: unknown) => void
    }
  | { readonly kind: 'stop'; readonly reason: StopReason }

type Child = {
  readonly set_mode: (mode: AcpMode) => Promise<void>
  readonly prompt: (text: string, signal: AbortSignal) => AsyncIterable<ChildEvent>
  readonly stop: () => Promise<void>
}

declare function start_child(cwd: string): Promise<Child>

// The editor reads these as the relay's own, so the child's stay with the child.
const OWN_UPDATES = new Set(['config_option_update', 'usage_update'])

const children = new Map<string, Promise<Child>>()

function child_of(session: AcpSession): Promise<Child> {
  const running = children.get(session.id)
  if (running !== undefined) return running
  const started = start_child(session.cwd).then(async (child) => {
    await child.set_mode(session.mode())
    return child
  })
  children.set(session.id, started)
  session.on_close(async () => {
    children.delete(session.id)
    await (await started).stop()
  })
  return started
}

await serve_acp({
  name: 'relay',
  flow: (session) => {
    const child = child_of(session)
    return step('relay', async (turn: AcpTurn, ctx) => {
      for await (const event of (await child).prompt(turn.text, ctx.abort)) {
        // A notification, such as the child's login status, is dropped without a log.
        if (event.kind === 'update' && !OWN_UPDATES.has(event.update.sessionUpdate)) acp_send(ctx, event.update)
        if (event.kind === 'request') await session.request(event.method, event.params, ctx.abort).then(event.answer, event.fail)
        if (event.kind === 'stop' && event.reason !== 'cancelled') acp_stop(ctx, event.reason)
      }
      return ''
    })
  },
  to_input: (turn) => turn,
})
```

The child's text reaches the editor through `acp_send`, so it counts as the turn's reply, and the empty string the step returns is never sent. A cancelled turn aborts `ctx.abort`, which ends the child's prompt and any request in flight, and the turn answers `cancelled` whatever the child reports.

## What a Relay Keeps to Itself

A relay passes on most of what its child sends, but not all of it:

- It doesn't forward the child's `config_option_update` or `usage_update`. The editor reads both as the relay's own, so the child's pickers would replace the relay's in the toolbar, and the child's context ring would replace the relay's.
- It sets the child's mode before the first prompt. A child agent can start a new session in a mode of its own, one that never asks before a command, so the relay hands it the session's mode from `session.mode()` rather than waiting for the user to pick one.
- It drops the child's login-status notifications without logging them. A child can send one that carries the account's plan and its email address, and neither belongs in a trajectory or on stderr.
