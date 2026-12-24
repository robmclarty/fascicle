# Serving a Flow over ACP

ACP lets an editor run your program as its AI assistant, the way it runs Claude Code. You write a flow, hand it to `serve_acp`, and point the editor at your file. The user types into the editor's agent panel, and your flow answers there, one turn for each message.

[Embedding under a harness](./embedding-under-a-harness.md) covers a flow another program runs once and reads one result from. This guide covers a flow a person talks to. The [Agent Client Protocol](https://agentclientprotocol.com) (ACP) is how Zed, and a growing set of editors and orchestrators, run an agent beside Claude Code, Codex, and Gemini CLI. `serve_acp` from `fascicle/acp` makes your flow one of those agents. The editor launches your process and opens a session, each prompt the user sends becomes a turn that runs the flow, and the answer streams back into the editor's agent panel as it arrives.

It's the other side of `serve_flow`. `serve_flow` (from `fascicle/mcp`) turns a flow into a tool that another agent calls, while `serve_acp` makes the flow the agent itself, with its own sessions and its own thread in the editor. [Protocols](./protocols.md) lays ACP, MCP, and A2A side by side.

This page covers what every ACP agent needs. Three more pages cover what some agents add:

| You want to | Read |
| --- | --- |
| get an agent into an editor, and learn what every agent needs | this page |
| offer a model or effort picker, show the context ring, keep threads between restarts, or offer a login | [ACP Sessions](./acp-sessions.md) |
| let the agent read and edit files, run commands, ask before it acts, and use the editor's MCP servers | [Coding Sessions over ACP](./acp-coding.md) |
| hand each turn to another ACP agent and pass on what it does | [Relaying a Child Agent over ACP](./acp-relay.md) |

## Install

`fascicle/acp` needs the ACP SDK, which is an optional peer, and the SDK needs zod:

```bash
pnpm add @agentclientprotocol/sdk zod
```

Without them, `serve_acp` rejects with an `acp_sdk_missing_error` that names the install. Any 1.x release of the SDK from 1.8.0 works, and so does any 2.x.

## Quickstart

> **Start here.** Three options get a real agent running. `name` is what the editor calls your agent, `flow` is the step that each prompt runs, and `engine` is the engine your flow calls models through, which the agent closes when the editor disconnects. Add `session_store` next, so a thread survives a restart of the agent, and then `models`, so the user can pick a model in the editor. [ACP Sessions](./acp-sessions.md) covers both.

Your entry point stays yours. You call `serve_acp` from your own file, and the editor runs that file:

<!-- snippet: check -->
```ts
import { step } from 'fascicle'
import { serve_acp } from 'fascicle/acp'

await serve_acp({
  name: 'echo',
  flow: step('echo', (text: string) => `you said: ${text}`),
})
```

Each prompt runs the flow once through `run.stream`, and as the run records its events, they become the session updates the editor shows while it works. A session update is one small message from the agent to the editor, such as a piece of reply text, a thought, or a tool call, and the editor draws each as it arrives. The process serves until the editor closes stdin. Then it aborts any turn that's still running and disposes the engine you gave it. A SIGTERM or SIGINT does the same and then exits, so a host that ends the agent with a signal doesn't leave a run going after the editor has closed.

## What a Turn Carries

A flow that wants the whole turn sets `to_input: (turn) => turn` and receives an `AcpTurn`:

| Field | What it holds |
| --- | --- |
| `session_id` | the session the turn belongs to |
| `cwd` | the working directory the editor sent when it opened the session |
| `text` | the prompt as one string. A resource link or an attached file reads as its URI where it sat, and each attached file's text follows the prompt in a `<context ref="…">` block |
| `prompt` | the raw ACP content blocks, for a flow that wants more than text |
| `history` | the earlier turns, oldest first, as `{ role, text }` with a role of `'user'` or `'agent'`, and `cancelled: true` on the last entry of a turn that was cancelled |

The agent tells the editor it accepts embedded context, so a file the user @-mentions in Zed arrives with its text, rather than as a bare URI the flow has no way to read.

`history` is a copy, so a flow can't change the session's own, and it holds what the user actually saw. Reply text on either side of a tool call is recorded as two paragraphs with a blank line between them, because the client shows it as two messages and a flow that reads the history shouldn't see the sentences run together. A cancelled turn still records the prompt, along with any reply text that had already streamed before the stop, so the next turn's "as I said above" points at something. Its last entry carries `cancelled: true`, which a flow should pass on to its model. A model that reads a stopped request with nothing to mark it takes the request as still waiting, and carries it out at the next prompt. A turn that ends in a refusal is the one exception, and it stays out of the history (see [How a Turn Ends](#how-a-turn-ends)). Without a `session_store`, sessions live in the process's memory and end when it does. A request that names a session the agent doesn't hold, whether it never existed or the editor closed it, fails with the error code -32002 ("resource not found", see [Error Codes](#error-codes)) and the id as `data.sessionId`, which is how the protocol has an agent say that a session is gone. Either way, a session stays in memory until the editor closes it with `session/close` or disconnects, so an agent that runs for a long time beside an editor that never closes its sessions holds the history of every one that it has opened.

## Stdout Belongs to the Protocol

ACP runs as newline-delimited JSON-RPC over stdin and stdout. JSON-RPC is a plain way to send a request and get a reply as JSON, and "newline-delimited" means each message sits on one line. So stdout carries the protocol and nothing else. A single stray line from a flow or a dependency corrupts the stream.

`serve_acp` sends `console.log`, `console.info`, `console.debug`, `console.dir`, and `console.dirxml` to stderr for the life of the process, which covers the usual offender. `acp_agent` leaves the console alone, because it doesn't own the process. Neither one can catch a write that goes straight to `process.stdout`.

Key rules:

- Trajectory loggers write to stderr or a file (`stderr_logger` or `filesystem_logger` from `fascicle/adapters`), never to stdout.
- If a dependency writes to stdout directly, that's a bug in this context. Wrap it or silence it.
- When something does leak, Zed's `dev: open acp logs` command shows the traffic, and the line that isn't JSON-RPC is the leak.

## Where Credentials Come From

ACP v1 gives the editor no way to hand an agent its model credentials. The agent is a process the editor launches, and it authenticates with whatever that process can already see. So by default `serve_acp` advertises no ACP auth methods, and a flow works with however you've already authenticated:

- API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`) go in the `env` of the editor's agent server entry. That's more reliable than counting on a shell export to reach a process the editor started.
- Bedrock wants `use_credential_chain: true` in its provider config, which picks up `aws sso login`, named profiles, and `~/.aws/credentials` (through the `@aws-sdk/credential-providers` peer). Without it, the Bedrock provider reads only `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, so an SSO login alone isn't enough.
- Ollama needs nothing at all.

A Claude subscription login isn't on the list. Anthropic doesn't allow third-party products to offer claude.ai login, so that path stays with Claude Code itself, which Zed already runs as an ACP agent of its own.

An agent can also offer the editor a login, so a user who starts without a key gets a prompt to log in rather than a process that seems to have died. [Logging In](./acp-sessions.md#logging-in) shows how.

## Routing a Model Call's Text

By default, every model call's text streams into the reply as it arrives. That's right for a flow with one model call, and wrong for two common shapes:

- A model call with a `schema` streams raw JSON tokens. And since text did stream, the flow's real answer from `to_text` is never sent.
- A flow with several model calls (a draft and a revision, or a critic and a fix) streams every draft into the reply, one after another.

`stream` routes each call's text by its `step_id`. It returns `'message'` to send the text to the reply, `'thought'` to send it to the thought block that Zed shows collapsed above the reply, or `'none'` to drop it. A model's reasoning always goes to the thought block.

<!-- snippet: check -->
```ts
import { create_engine, model_step, sequence } from 'fascicle'
import { serve_acp } from 'fascicle/acp'

const engine = create_engine({
  providers: { openrouter: { api_key: process.env['OPENROUTER_API_KEY'] ?? '', transport: 'native' } },
  defaults: { model: 'anthropic/claude-sonnet-5.5' },
})

const draft = model_step({ engine, id: 'draft', system: 'Draft an answer to the question.' })
const revise = model_step({ engine, id: 'revise', system: 'Tighten this draft into a final answer.' })

await serve_acp({
  name: 'draft-and-revise',
  flow: sequence([draft, revise]),
  stream: (step_id) => (step_id === 'draft' ? 'thought' : 'message'),
  engine,
})
```

The draft stays visible but folded away, and only the revision reads as the reply. When a turn ends without sending any message text at all, because every call went to `'thought'` or `'none'` or the flow made no model call, the adapter sends `to_text(output)` as the reply before the turn ends. It counts the updates it actually sends, so the rule holds under a custom `to_updates` too.

## Structured Output and `to_text`

A `define_agent` step calls the engine without streaming, so none of its text reaches the reply while it runs, and the reply is `to_text(output)`. By default `to_text` sends a string as it is and anything else as JSON, which leaves a structured output in the user's thread as a JSON blob. Give it a `to_text` that renders the output as something a person reads:

<!-- snippet: check -->
```ts
import { z } from 'zod'
import { create_engine } from 'fascicle'
import { serve_acp } from 'fascicle/acp'
import { define_agent } from 'fascicle/agents'

const engine = create_engine({
  providers: { openrouter: { api_key: process.env['OPENROUTER_API_KEY'] ?? '', transport: 'native' } },
  defaults: { model: 'anthropic/claude-sonnet-5.5' },
})

const reviewer = define_agent({
  md_path: new URL('./prompts/reviewer.md', import.meta.url),
  schema: z.object({ findings: z.array(z.string()), summary: z.string() }),
  engine,
  build_prompt: (text: string) => text,
})

await serve_acp({
  name: 'reviewer',
  flow: reviewer,
  to_text: (review) => [review.summary, ...review.findings.map((finding) => `- ${finding}`)].join('\n'),
  engine,
})
```

With `build_prompt`, the markdown body becomes the system prompt and the turn's text becomes the user message, which is the shape a chat turn wants.

## How a Turn Ends

A turn answers with a stop reason, and the editor reads it to say why the agent stopped. A cancelled turn answers `cancelled`. Any other turn takes its reason from the last model call that finished in it, since that's the call whose reply the user reads:

| The model call finished with | The turn answers | What it means |
| --- | --- | --- |
| `max_steps` | `max_turn_requests` | the call ran out of tool turns before it was done |
| `length` | `max_tokens` | the reply hit `max_tokens` partway through |
| `content_filter` | `refusal` | the provider's filter stopped the reply |
| anything else, or no model call at all | `end_turn` | the turn finished |

So a coding agent that reaches `max_steps` says so, rather than reading as a turn that finished its work. A flow whose last model call finishes cleanly ends its turn with `end_turn`, even when an earlier call in the same turn ran out of steps. A refusal leaves the turn out of the history, because the protocol has the editor leave the prompt out of the next one too, and the two would disagree otherwise.

A model call with a `schema` throws `incomplete_generation_error` when it ends before its output validates. When its `finish_reason` is one of the three in the table, the turn answers with that row's stop reason instead of failing, so the editor can say what happened in its own words. Any other error from the flow fails the prompt, as it always has.

The call's own finish decides, not each model turn's. With `truncated_turn_policy: 'continue'`, a model turn that's cut off at its output limit with a step to spare doesn't end the call, so it doesn't end the prompt turn either, and only one on the last step answers `max_tokens`.

A flow that hands its turn to something other than a model call, such as a child agent, can name the stop reason itself with `acp_stop` (see [Naming the Stop Reason](./acp-relay.md#naming-the-stop-reason)).

## Error Codes

ACP runs on JSON-RPC, so when the agent refuses a request, the editor gets a numbered error. These are the codes that `serve_acp` sends, and what each one means:

| Code | Name | When the agent sends it |
| --- | --- | --- |
| -32000 | Authentication required | a `session/new`, `session/load`, or `session/resume` arrived before `auth.ready()` said yes. The editor answers by offering the login (see [Logging In](./acp-sessions.md#logging-in)) |
| -32002 | Resource not found | a request named a session that the agent doesn't hold, in memory or in its store. The id comes back as `data.sessionId`, and a host reads the error as a session that's gone |
| -32602 | Invalid params | a request named a mode, a model, or an effort that the agent doesn't offer, a load or a resume sent another `cwd`, a `session/list` cursor was one the agent never gave out, or a client sent additional directories that the agent refuses. The message says what the agent does take |
| -32601 | Method not found | `session/list`, `session/load`, or `session/resume` arrived with no `session_store`, `session/delete` arrived with a store that can't delete, or `logout` arrived with an `auth` that has no `logout` |
| -32600 | Invalid request | a second `initialize` reached an app that already serves a connection |
| -32603 | Internal error | anything else failed inside a handler. The error carries that failure's message, rather than the SDK's bare "Internal error" |

## Running It in Zed

[`examples/acp-agent/`](../examples/acp-agent/) is the reference agent. It's keyless by default, so you can check the wiring between Zed and your agent before you spend a token, and `--model` switches it to a real engine. Its mode, model, and effort pickers report back in each reply, which checks all three without a key. Its README has the `agent_servers` entry for Zed's `settings.json`, and the steps that check each part of the wiring.

[`examples/acp-coder/`](../examples/acp-coder/) is the coding agent from [Coding Sessions over ACP](./acp-coding.md). Its README has the entry with `PATH` set, and an eight-step test that covers the cards, the prompts, the modes, a cancel, and a model from another vendor.

### What's Missing in Zed

A turn works as this page describes. What Zed draws around a thread needs config:

- the context ring and the cost need `context_window`, or a window on each model
- the model picker needs `models`
- the effort picker needs `efforts`, and a Zed build that shows a `thought_level` option
- the MCP servers you've configured in Zed reach the flow only with `mcp_servers`
- a thread survives a restart, and can be deleted from the history, only with a `session_store`
- a thread that starts without its key offers a login only with `auth`

## Checklist

Everything in the [writing-a-harness checklist](./writing-a-harness.md#checklist) still applies. On top of it:

- [ ] Nothing writes to stdout, and the trajectory logger (if any) writes to stderr or a file.
- [ ] Every key that a provider needs is in the `env` of the editor's agent server entry.
- [ ] A flow with more than one model call routes its intermediate calls away from the reply with `stream`.
- [ ] A flow whose output isn't a string has a `to_text`.
- [ ] The engine (if any) is passed to `serve_acp`, so it's disposed when the editor disconnects.
- [ ] A coding agent builds its flow per session, with `workspace_tools(session)` and `on_tool_approval: session.approve`.
- [ ] Commands run with a `command_env` that leaves out the provider keys, and the agent server's `env` sets a `PATH` that finds your tools.
- [ ] Auto runs only in a container or a throwaway worktree, and an agent that runs anywhere else leaves it out with `modes`.
- [ ] `context_window` matches the model the engine runs, or each model in `models` names its own, so the context ring reads true.
- [ ] A flow builder that offers `models` builds its model call with `session.model()`.
- [ ] A flow that offers `efforts` reads `session.effort()` as each turn starts, not once as it's built.
- [ ] A builder that starts a child keeps it in a `Map` by `session.id`, stops it in `session.on_close`, and forwards none of its `config_option_update` or `usage_update`.
- [ ] An agent with `mcp_servers` puts `session.mcp_tools` in its model call's tools.
- [ ] An agent people come back to has a `session_store`, in a directory outside the workspace.
- [ ] An agent that offers a login builds its engine inside the flow builder, builds another when the login's key changes, and runs its terminal login before it serves.

## Every `serve_acp` Option

| Option | Default | What it does |
| --- | --- | --- |
| `name` | required | the name the agent reports to the editor |
| `version` | `'0.0.0'` | the version the agent reports beside `name` |
| `flow` | required | the step each turn runs, or a function that builds one per session, which may return a promise. The function is called once for each new session with an `AcpSession`, which holds the session's `id`, its `cwd` and additional directories, the capabilities the client announced, its mode, its model, its effort, the tools of its MCP servers, and the `approve` that asks the user, so a flow whose tools close over the session can be built for it (see [Coding Sessions over ACP](./acp-coding.md)). It also holds `request` and `on_close`, for a flow that relays another agent (see [Relaying a Child Agent over ACP](./acp-relay.md)) |
| `modes` | all three | the modes that a session offers (see [Modes](./acp-coding.md#modes)). The client's picker lists them in the order Manual, Accept edits, Auto, whatever order you give them in, and a mode listed twice counts once. An agent that runs on the host, outside a container or a throwaway worktree, leaves out `'auto'` |
| `default_mode` | the first mode that the agent offers, which is `'manual'` whenever Manual is on offer | the mode each session starts in until the client picks another. It has to be one of `modes`. An empty `modes`, an entry that isn't a mode, or a `default_mode` that `modes` leaves out rejects the config before the SDK loads, so `serve_acp` fails at launch with an error that names the problem |
| `additional_directories` | `true` | whether a client may widen a session's workspace past `cwd`. An agent that works in `cwd` alone sets it to `false`. It then stops advertising the capability, and it refuses a `session/new` that sends additional directories anyway, so every session it starts has `cwd` as its one root (see [What the File Tools Can Reach](./acp-coding.md#what-the-file-tools-can-reach)) |
| `models` | none | the models that the editor's model picker offers, or a function that returns a list for each session as it opens (see [Models](./acp-sessions.md#models)) |
| `default_model` | the first model | the model each session starts on |
| `efforts` | none | the efforts that the editor's effort picker offers (see [Effort](./acp-sessions.md#effort)) |
| `default_effort` | the first effort | the effort each session starts on |
| `mcp_servers` | `false` | connects to the MCP servers that the editor sends with each session, and hands their tools to the flow (see [MCP Servers](./acp-coding.md#mcp-servers)) |
| `workspace` | `true` | whether the agent works on files in the editor's workspace. An agent that touches no files sets it to `false`. Then `session/new` resolves no root, so an absolute `cwd` that exists only on the editor's machine is taken as given, which is what an agent run on another host over SSH needs. The session's `roots` is empty, and every workspace tool refuses every call, `run_command` included (see [What the File Tools Can Reach](./acp-coding.md#what-the-file-tools-can-reach)) |
| `to_input` | `turn.text` | maps the turn to the flow's input, so you need it only when the flow takes something other than a string (see [What a Turn Carries](#what-a-turn-carries)) |
| `to_text` | a string as it is, anything else as JSON | the turn's reply when the flow streamed none (see [Structured Output and `to_text`](#structured-output-and-to_text)) |
| `stream` | every call's text goes to the reply | says where each model call's text goes (see [Routing a Model Call's Text](#routing-a-model-calls-text)) |
| `to_title` | the first line of the first turn, cut to 60 characters | names a session from its first turn (see [Titles](./acp-sessions.md#titles)) |
| `context_window` | none, so no context ring | the model's context window in tokens, which the editor draws its context ring against (see [Usage](./acp-sessions.md#usage)) |
| `session_store` | none, so sessions end with the process | keeps sessions between runs of the agent, so the editor can list them, open one again, and delete one (see [Keeping Sessions](./acp-sessions.md#keeping-sessions)) |
| `auth` | none | offers the editor a login, and holds a session back until the login is ready (see [Logging In](./acp-sessions.md#logging-in)) |
| `to_updates` | `to_session_updates` | maps each run event to the updates that go to the editor. Wrap the exported `to_session_updates` and add to what it returns when you want an `emit` of your own in the thread, or a tool card with its own icon |
| `engine` | none | anything that has a `dispose(): Promise<void>`, disposed once the editor disconnects |
| `trajectory` | none | receives every run's events, and it must never write to stdout |
| `abort` | none | an `AbortSignal` that aborts every active run when it fires |

## `acp_agent`

`acp_agent` takes the same config and returns a promise that resolves to the SDK's agent app. Its handlers are registered but it isn't connected yet, so you can connect it to a transport of your own, or to an in-process client in a test. `serve_acp` is `acp_agent` plus the process: stdin, stdout, the console, and the signals.

An app serves one connection for its life, because it keeps one set of sessions and one client's capabilities. It refuses a second connection on either path that one could take. A second `connect` throws, and a second `initialize` gets an error back before it can replace the first client's capabilities, which is how a second client reaches an app that a server shares among its clients, such as the SDK's `AcpServer`, since that server runs `initialize` before any connect hook. Build an app for each connection that you accept, as `serve_acp` does for its one connection over stdio.
