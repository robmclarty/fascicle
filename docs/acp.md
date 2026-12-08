# Serving a Flow over ACP

[Embedding under a harness](./embedding-under-a-harness.md) covers a flow another program runs once and reads one result from. This guide covers a flow a person talks to. The [Agent Client Protocol](https://agentclientprotocol.com) (ACP) is how Zed, and a growing set of editors and orchestrators, run an agent beside Claude Code, Codex, and Gemini CLI. `serve_acp` from `fascicle/acp` makes your flow one of those agents. The editor launches your process and opens a session, each prompt the user sends becomes a turn that runs the flow, and the answer streams back into the editor's agent panel as it arrives.

It's the other side of `serve_flow`. `serve_flow` (from `fascicle/mcp`) turns a flow into a tool that another agent calls, while `serve_acp` makes the flow the agent itself, with its own sessions and its own thread in the editor.

`fascicle/acp` needs the ACP SDK, which is an optional peer, and the SDK needs zod:

```bash
pnpm add @agentclientprotocol/sdk zod
```

Without them, `serve_acp` rejects with an `acp_sdk_missing_error` that names the install. Any 1.x release of the SDK from 1.8.0 works, and so does any 2.x.

## `serve_acp`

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

Each prompt runs the flow once through `run.stream`, and as the run records its events, they become the session updates the editor shows while it works. The process serves until the editor closes stdin. Then it aborts any turn that's still running and disposes the engine you gave it. A SIGTERM or SIGINT does the same and then exits, so a host that ends the agent with a signal doesn't leave a run going after the editor has closed.

Options:

- `name` (required) is the name the agent reports to the editor, and `version` sits beside it (default `'0.0.0'`).
- `flow` (required) is the step each turn runs, or a function that builds one per session, which may return a promise. The function is called once for each new session with an `AcpSession`, which holds the session's `id`, its `cwd` and additional directories, the capabilities the client announced, its mode, its model, the tools of its MCP servers, and the `approve` that asks the user, so a flow whose tools close over the session can be built for it (see [Coding Sessions](#coding-sessions)).
- `modes` lists the modes that a session offers (default: all three, see [Modes](#modes)). The client's picker lists them in the order Manual, Accept edits, Auto, whatever order you give them in, and a mode listed twice counts once. An agent that runs on the host, outside a container or a throwaway worktree, leaves out `'auto'`.
- `default_mode` is the mode each session starts in until the client picks another. It has to be one of `modes`, and it defaults to the first mode that the agent offers, which is `'manual'` whenever Manual is on offer. An empty `modes`, an entry that isn't a mode, or a `default_mode` that `modes` leaves out rejects the config before the SDK loads, so `serve_acp` fails at launch with an error that names the problem.
- `additional_directories` says whether a client may widen a session's workspace past `cwd` (default `true`). An agent that works in `cwd` alone sets it to `false`. It then stops advertising the capability, and it refuses a `session/new` that sends additional directories anyway, so every session it starts has `cwd` as its one root (see [What the File Tools Can Reach](#what-the-file-tools-can-reach)).
- `models` lists the models that the editor's model picker offers, and `default_model` names the one each session starts on (see [Models](#models)).
- `mcp_servers` connects to the MCP servers that the editor sends with each session, and hands their tools to the flow (see [MCP Servers](#mcp-servers)).
- `workspace` says whether the agent works on files in the editor's workspace (default `true`). An agent that touches no files sets it to `false`. Then `session/new` resolves no root, so an absolute `cwd` that exists only on the editor's machine is taken as given, which is what an agent run on another host over SSH needs. The session's `roots` is empty, and every workspace tool refuses every call, `run_command` included (see [What the File Tools Can Reach](#what-the-file-tools-can-reach)).
- `to_input` maps the turn to the flow's input. It defaults to `turn.text`, so you need it only when the flow takes something other than a string.
- `to_text` is the turn's reply when the flow streamed none (see [Structured Output and `to_text`](#structured-output-and-to_text)).
- `stream` says where each model call's text goes (see [Routing a Model Call's Text](#routing-a-model-calls-text)).
- `to_title` names a session from its first turn (see [Titles](#titles)).
- `context_window` is the model's context window in tokens, which the editor draws its context ring against (see [Usage](#usage)).
- `session_store` keeps sessions between runs of the agent, so the editor can list them, open one again, and delete one (see [Keeping Sessions](#keeping-sessions)).
- `auth` offers the editor a login, and holds a session back until the login is ready (see [Logging In](#logging-in)).
- `to_updates` maps each run event to the updates that go to the editor, in place of the exported `to_session_updates`. Wrap that function and add to what it returns when you want an `emit` of your own in the thread, or a tool card with its own icon.
- `engine` (anything that has a `dispose(): Promise<void>`) is disposed once the editor disconnects.
- `trajectory` receives every run's events, and it must never write to stdout.
- `abort` (an `AbortSignal`) aborts every active run when it fires.

`acp_agent` takes the same config and returns a promise that resolves to the SDK's agent app. Its handlers are registered but it isn't connected yet, so you can connect it to a transport of your own, or to an in-process client in a test. `serve_acp` is `acp_agent` plus the process: stdin, stdout, the console, and the signals.

An app serves one connection for its life, because it keeps one set of sessions and one client's capabilities. It refuses a second connection on either path that one could take. A second `connect` throws, and a second `initialize` gets an error back before it can replace the first client's capabilities, which is how a second client reaches an app that a server shares among its clients, such as the SDK's `AcpServer`, since that server runs `initialize` before any connect hook. Build an app for each connection that you accept, as `serve_acp` does for its one connection over stdio.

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

`history` is a copy, so a flow can't change the session's own, and it holds what the user actually saw. Reply text on either side of a tool call is recorded as two paragraphs with a blank line between them, because the client shows it as two messages and a flow that reads the history shouldn't see the sentences run together. A cancelled turn still records the prompt, along with any reply text that had already streamed before the stop, so the next turn's "as I said above" points at something. Its last entry carries `cancelled: true`, which a flow should pass on to its model. A model that reads a stopped request with nothing to mark it takes the request as still waiting, and carries it out at the next prompt. A turn that ends in a refusal is the one exception, and it stays out of the history (see [How a Turn Ends](#how-a-turn-ends)). Without a `session_store`, sessions live in the process's memory and end when it does. A request that names a session the agent doesn't hold, whether it never existed or the editor closed it, fails with -32002 and the id as `data.sessionId`, which is how the protocol has an agent say that a session is gone. Either way, a session stays in memory until the editor closes it with `session/close` or disconnects, so an agent that runs for a long time beside an editor that never closes its sessions holds the history of every one that it has opened.

## Stdout Belongs to the Protocol

ACP runs as newline-delimited JSON-RPC over stdin and stdout, which means stdout carries the protocol and nothing else. A single stray line from a flow or a dependency corrupts the stream.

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

### Logging In

An agent that fails at launch for want of a key looks, from the editor, like a process that died. An `auth` in the config turns that into a login the editor can offer. With it, the agent lists a login method in `initialize`, and it answers `session/new`, `session/load`, and `session/resume` with `auth_required` (-32000) until `auth.ready()` says yes, which is the error an editor answers by showing the login. `api_key_login` builds the `auth` for the usual case, one API key:

<!-- snippet: check -->
```ts
import { homedir } from 'node:os'
import { join } from 'node:path'
import { create_engine, model_step } from 'fascicle'
import type { Engine } from 'fascicle'
import { api_key_login, serve_acp } from 'fascicle/acp'

const login = api_key_login({
  name: 'OpenRouter API key',
  variable: 'OPENROUTER_API_KEY',
  file: join(homedir(), '.config', 'my-agent', 'credentials.json'),
  env: process.env,
})
if (process.argv.includes('--login')) process.exit(await login.run({ input: process.stdin, output: process.stderr }))

let engine: Engine | undefined
const engine_now = (): Engine =>
  (engine ??= create_engine({
    providers: { openrouter: { api_key: login.key() ?? '', transport: 'native' } },
    defaults: { model: 'anthropic/claude-sonnet-5.5' },
  }))

await serve_acp({
  name: 'chat',
  flow: () => model_step({ engine: engine_now() }),
  auth: login.auth,
  engine: { dispose: async () => engine?.dispose() },
})
```

`login.key()` reads the variable first, so a key in the agent server's `env` keeps working, and then the file. The engine is built inside the flow builder, which runs only once the login is ready, so the key is there by the time anything needs it.

ACP has two kinds of login, and the agent offers both where it can:

- Every editor is offered the `login` method, which the agent checks by itself. `authenticate` answers once `ready()` says yes, and fails with `auth.instructions` until then, so the user reads what to do (set the variable, or run the login). The ACP registry lists only agents that offer a method like this one.
- An editor that says it can run a terminal login (`auth.terminal` in its capabilities, which Zed sets) is also offered `terminal-login`, when the `auth` has `terminal_args`. The editor runs the agent's own command with those arguments in a terminal, and an exit of 0 means the user is logged in. `api_key_login` sets them to `--login`, and `login.run` is what that argument runs: it asks for the key without echoing it, writes the file, and returns the exit code.

The file holds the key in plain text, as `~/.aws/credentials` does. `run` makes its directory for its owner alone (mode 0700) and writes the file readable by its owner alone (mode 0600), and the key never reaches a log, stdout, or the protocol. `auth.logout` deletes the file, and an `auth` that has a `logout` tells the editor that it can log out. `api_key_login` takes its environment as `env` and reads no `process.env` of its own, like the rest of Fascicle.

An `auth` of your own is any object with a `name`, a `ready` function, and `instructions`. Without one, nothing changes: the agent offers no method and never answers -32000, which matters because some clients end an agent that asks for a login it has no method for.

Not every host shows a login where you'd expect one. kandev offers it only for a new session that fails, and a load or a resume that fails the same way leaves its task waiting with no prompt. So under kandev, keep the key in the profile's `env`.

## MCP Servers

Zed sends the MCP servers you've configured with every new session. An agent that sets `mcp_servers: true` connects to each one as the session opens and hands their tools to the flow builder as `session.mcp_tools`, so the flow puts them beside its own:

<!-- snippet: check -->
```ts
import { create_engine, model_step } from 'fascicle'
import { serve_acp, workspace_tools } from 'fascicle/acp'

const engine = create_engine({
  providers: { openrouter: { api_key: process.env['OPENROUTER_API_KEY'] ?? '', transport: 'native' } },
  defaults: { model: 'anthropic/claude-sonnet-5.5' },
})

await serve_acp({
  name: 'coder',
  mcp_servers: true,
  flow: (session) =>
    model_step({
      engine,
      id: 'coder',
      tools: [...workspace_tools(session), ...session.mcp_tools],
      max_steps: 100,
      on_tool_approval: session.approve,
    }),
  engine,
})
```

The agent connects through `mcp_client` from `fascicle/mcp`, so it needs the `@modelcontextprotocol/sdk` peer. It tells the editor that it speaks stdio and HTTP. A stdio server starts in the session's `cwd` with the variables that its entry in Zed sets, on top of the MCP SDK's own short list (`HOME`, `PATH`, and a few more), so it doesn't inherit the provider keys. Each tool is named `mcp__<server>__<tool>`, the form Claude Code uses, so tools from two servers don't collide and none of them takes a workspace tool's name. The server's name is cut down to letters, digits, `_`, and `-` on the way. A provider takes a tool name of 64 characters at most, and the engine refuses two tools under one name, so a name that runs longer, or one that another tool already took, is cut and ends in a short hash. The tool still calls its server under the name the server gave it.

A server that fails to connect, or that uses a transport the agent doesn't speak (SSE), is left out with a warning on stderr rather than failing the session, so one broken entry in Zed's settings can't stop every thread. A server that answers 401 is left out the same way, and its warning says that the entry sends no token the server accepts, so you know to fix its headers. An editor that shows notices, as Zed does, also gets the warning as a `notice`, at the thread's first prompt for a new session and before the answer for one that's loaded or resumed. A server's `env` and `headers` values are credentials, so the warning names the server and its error with those values cut out of the error text, and the agent never writes a server's entry to the store. A value of eight characters or more is cut wherever it appears. A value of three to seven characters, such as `true` or `8080`, is cut only where it stands whole, so it doesn't take pieces out of every word and number in the message. A value of one or two characters, such as `1`, isn't cut at all, since cutting it would take the `1` out of `exit 1` and the last octet out of `127.0.0.1`. A secret under three characters is therefore not cut, and an error that quotes it shows it. The one failure that does stop a session is a missing `@modelcontextprotocol/sdk`, which fails `session/new` with the install line.

An MCP tool can do anything its server can, so each call asks first whenever the session's mode asks before a command, which is in Manual and in Accept edits but not in Auto. The prompt offers **Always allow mcp__github__create_issue this session**, which covers that one tool from then on. The prompt knows the session's MCP calls the way it knows its workspace calls, by the input each tool marks, so a tool of the flow's own that copies an MCP tool's name gets the plain prompt.

The servers stay connected as long as the session does. The agent closes them when the editor closes the session with `session/close`, which also cancels a turn that's running, and it closes every session's servers when the editor disconnects. A stored session opened again with `session/load` or `session/resume` connects to the servers that the request sends. A session that's still open keeps the ones it has when the request sends the same list, or none. When it sends a different list, the agent connects to the new servers and builds the session's flow again, as it does for a model switch, so the next turn has the new tools. The old servers close once the turn that's running has finished with them. A host can hand a waiting session new servers this way.

Without `mcp_servers`, the agent ignores the list, and a flow that needs an MCP server's tools can connect to it itself with `mcp_client`.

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

## Models

ACP has no model field of its own, so the agent offers the model as a config option in the `model` category, which Zed draws as a model picker beside the mode picker. `models` lists what the picker offers, in order, and `default_model` names the model each session starts on (default: the first). A model's `id` is yours to give a meaning to, and it can carry a `name` for the picker, a `description`, and a `context_window` of its own (see [Usage](#usage)). The flow builder reads the session's model from `session.model()`:

<!-- snippet: check -->
```ts
import { create_engine, model_step } from 'fascicle'
import { serve_acp } from 'fascicle/acp'

const engine = create_engine({
  providers: { openrouter: { api_key: process.env['OPENROUTER_API_KEY'] ?? '', transport: 'native' } },
})

const MODELS = [
  { id: 'anthropic/claude-sonnet-5.5', name: 'Claude Sonnet 5.5' },
  { id: 'openai/gpt-5.5', name: 'GPT-5.5' },
] as const

await serve_acp({
  name: 'picker',
  models: MODELS,
  flow: (session) => model_step({ engine, id: 'reply', model: session.model() ?? MODELS[0].id }),
  engine,
})
```

A model call takes its model as it's built, so the agent builds the session's flow again whenever the user picks another model, and the pick holds from the next turn on. A turn that's running keeps the flow it started with. When the builder throws for the new model, the session stays on the model it had, and the editor gets the error. So `models` needs `flow` to be a function of the session, and a config that pairs it with a flow built once fails at launch. State that a flow keeps across turns belongs outside the flow, since a pick builds a new one.

`session.model()` is undefined only for an agent that offers no models, which is why the snippet falls back to the first. A stored session keeps its model and starts on it again when it's loaded, unless the agent has stopped offering it, and then it starts on `default_model`. In Zed, `default_config_options` is keyed by the option's id, so `"default_config_options": { "model": "openai/gpt-5.5" }` on the agent server entry starts each thread on another model, as it does for the mode (see [Modes](#modes)).

## Usage

Zed draws a ring under the thread that shows how full the context is, with the session's cost beside it, from the `usage_update` that the agent sends. The ring needs the size of the model's context window, which the engine doesn't know, so you give it as `context_window`:

<!-- snippet: check -->
```ts
import { create_engine, model_step } from 'fascicle'
import { serve_acp } from 'fascicle/acp'

const engine = create_engine({
  providers: { anthropic: { api_key: process.env['ANTHROPIC_API_KEY'] ?? '' } },
  defaults: { model: 'claude-sonnet-5-5' },
})

await serve_acp({
  name: 'chat',
  flow: model_step({ engine }),
  context_window: 200_000,
  engine,
})
```

With it, the agent sends an update after each model turn. The context in use is that turn's input and output tokens, cache reads and writes included, since the next turn sends all of it again. The cost is the sum of every turn that the engine priced, in US dollars, and it appears once the first priced turn does. A model with no pricing (a local one, say) shows the ring without a cost. Without `context_window`, the agent sends no `usage_update` at all, because the update can't leave the window out. A model in `models` that names its own `context_window` takes the config's place while a session runs on it, so the ring stays true across a switch. A flow with several model calls reports whichever call ran last, so a small reviewer call after the main one shows its own context, not the main call's.

## Titles

A thread in Zed takes the title that the agent sends in a `session_info_update`. The agent sends one at the start of a session's first turn, made from the first line of its text with the whitespace collapsed and cut to 60 characters. `to_title` replaces that rule. It gets the first turn and returns the title, and an empty string leaves the thread untitled:

<!-- snippet: check -->
```ts
import type { AcpTurn } from 'fascicle/acp'

export const to_title = (turn: AcpTurn): string => turn.text.split('\n')[0]?.replace(/^(please|can you)\s+/i, '') ?? ''
```

A session keeps its first title, so later turns send none.

## Keeping Sessions

By default, a session lives in the agent's memory and ends with its process, so a thread in Zed can't be opened again once the agent restarts. A `session_store` keeps sessions between runs. `filesystem_session_store` writes one JSON file for each session under a directory you choose:

<!-- snippet: check -->
```ts
import { homedir } from 'node:os'
import { join } from 'node:path'
import { step } from 'fascicle'
import { filesystem_session_store, serve_acp } from 'fascicle/acp'

await serve_acp({
  name: 'echo',
  flow: step('echo', (text: string) => `you said: ${text}`),
  session_store: filesystem_session_store({ root_dir: join(homedir(), '.echo-agent', 'sessions') }),
})
```

With a store, the agent saves a session after each turn and after each mode or model switch, once the session has a turn in it. It also tells the editor that it can list, load, resume, and delete sessions:

- `session/list` lists the stored sessions, newest first, with their titles, and only those in one `cwd` when the editor asks for that. It answers 50 at a time, with a cursor for the next page, and it refuses a cursor that it never gave out.
- `session/load` opens a stored session and shows its thread again. The agent replays each turn as the editor saw it, then sends the title and the usage, and the session's next turn starts from its history as if the agent had never stopped.
- `session/resume` opens a stored session without showing the thread again, for an editor or a host that keeps its own copy. It still sends the title and the usage, and a host that keeps a running cost takes that usage as where the session stood.
- `session/delete` closes the session if it's open, then removes everything that's stored for it. It succeeds for a session the store doesn't hold, as the protocol asks.

A load or a resume must send the `cwd` that the session started in. The additional directories it sends replace the stored ones, and a request that sends none keeps them.

A load or a resume of a session that the store doesn't hold fails with -32002 and the id as `data.sessionId`. A host such as kandev reads that code as a session that's gone, and offers to start the thread over, where any other error would leave its task stuck.

A stored session holds plain data: its workspace, its mode, its model, its title, its usage, its history, how many turns are kept, and when it last changed. The flow is built again from your config when a session opens, so a change to the flow takes effect in old sessions too. The editor has to send the `cwd` that the session started in, and the agent refuses a load or a resume that sends another one. A stored mode that the agent no longer offers falls back to the default mode.

Each turn is also kept as the editor saw it, in a file of its own: the prompt, then every update the turn sent, with the reply's text joined into a few messages instead of one for each token. That's what a load replays, so a thread comes back with its tool cards, an edit's diff, and a command's output where they were. A turn that was refused is kept nowhere, and a cancelled one is kept as far as it got. A session that was saved before turns were kept, or by a store that keeps none, replays its history as plain messages. Keeping a turn apart from the session means a long thread costs one small write for each turn, where rewriting the whole thread would cost more every time.

`checkpoint_session_store` keeps sessions in any `CheckpointStore` instead, so an app that already has one for its durable runs, or a store of its own that passes the conformance suite, needs no second place to keep things:

<!-- snippet: check -->
```ts
import { homedir } from 'node:os'
import { join } from 'node:path'
import { step } from 'fascicle'
import { checkpoint_session_store, serve_acp } from 'fascicle/acp'
import { filesystem_store } from 'fascicle/adapters'

await serve_acp({
  name: 'echo',
  flow: step('echo', (text: string) => `you said: ${text}`),
  session_store: checkpoint_session_store(filesystem_store({ root_dir: join(homedir(), '.echo-agent', 'store') })),
})
```

It writes a session under `acp/session/<id>`, each turn under `acp/session/<id>/turn/<n>`, and an index under `acp/sessions`, which is what `session/list` reads, since a checkpoint store can't list its keys. On a store that has `set_if`, an index update goes through only while the index is still as it was read, so two agent processes that share a store never drop each other's sessions. A store without it is safe for one agent process at a time, which makes its own index updates one after another, so two of its sessions that save together both stay listed. Who can read the stored conversations is up to the store underneath, and `filesystem_store` doesn't narrow its files' permissions the way `filesystem_session_store` does.

A save that fails is written to stderr, and the turn still ends, since the user has already watched it finish. A turn whose write failed goes to the store again with the next save, so the thread a later load shows has no hole in it. A store of your own needs only `save`, `load`, and `list` (the `AcpSessionStore` type). Give it `delete` and the agent answers `session/delete`, and give it `save_turn` and `load_turns` and a loaded thread keeps its tool cards. Closing a session with `session/close` takes it out of the agent's memory and leaves it in the store, where `session/load` finds it again. The close answers once the turn it cancelled has been saved, so a load sent straight after it shows that turn. A session id comes from the editor, so `filesystem_session_store` reads an id that could name another path as a session it doesn't hold. A stored session holds the whole conversation, file contents and command output included, so the directory the store makes and every file it writes are readable by their owner alone. It never holds the MCP servers that the editor sent, whose `env` and `headers` are credentials.

## Coding Sessions

A flow that only answers needs nothing beyond the sections above. A coding agent has to read the user's repository, change it, and run its tests, and it can't count on the editor for any of that. ACP lets a client offer its own file system and terminal, but Claude Agent stopped using them in v0.18.0, the ACP v2 draft drops them, and the hosts that run agents beyond Zed don't offer them. So the agent owns its tools. `workspace_tools(session)` gives a flow six of them, which work on the files on disk in the session's workspace, and the editor does the two things that only it can do. It shows the work, and it asks the user before anything changes.

<!-- snippet: check -->
```ts
import { create_engine, model_step } from 'fascicle'
import { serve_acp, workspace_tools } from 'fascicle/acp'

const engine = create_engine({
  providers: { openrouter: { api_key: process.env['OPENROUTER_API_KEY'] ?? '', transport: 'native' } },
  defaults: { model: 'anthropic/claude-sonnet-5.5' },
})

await serve_acp({
  name: 'coder',
  flow: (session) =>
    model_step({
      engine,
      id: 'coder',
      system: 'You are a coding agent. Read the code before you change it, and run the tests after.',
      tools: workspace_tools(session),
      max_steps: 100,
      on_tool_approval: session.approve,
    }),
  engine,
})
```

The flow is a function of the session, because the tools and `session.approve` belong to it. `session.approve` goes in as the model call's `on_tool_approval`, and it's what asks in the editor before an edit or a command runs. [`examples/acp-coder/`](../examples/acp-coder/) is this agent with a system prompt worth starting from, and its README has a test that walks through every part of this section in Zed.

### The Workspace Tools

| Tool | Input | What it does |
| --- | --- | --- |
| `read_file` | `path`, `offset?`, `limit?` | returns the file with numbered lines, at most `read_limit_lines` of them, and says how to read the rest. A line past 2000 characters is cut with a marker, and a binary file is refused |
| `list_files` | `pattern?`, `path?` | lists the files under a directory that match a glob, in sorted order, and stops at 1,000 with a note that gives the total |
| `search` | `pattern`, `path?`, `glob?` | searches file contents with a JavaScript regular expression and returns up to 100 matches as `path:line: text`, skipping binary files |
| `write_file` | `path`, `content` | creates or overwrites a file, along with any directories missing on the way to it |
| `edit_file` | `path`, `old_text`, `new_text`, `replace_all?` | replaces an exact match, and fails when `old_text` isn't there, or when it matches more than once without `replace_all` |
| `run_command` | `command`, `timeout_ms?` | runs the command with `/bin/sh -c` in `cwd` and returns what it printed and its exit code (see [Commands](#commands)) |

They're plain `Tool` values, so a flow can filter them, set its own beside them, or wrap them. A wrapper takes the place of the tool that it wraps, since a call that holds two tools under one name throws `engine_config_error`. A read-only critic, say, takes `read_file`, `list_files`, and `search`, and leaves the writes and the shell alone.

Within a session, `workspace_tools` reserves its six names. A tool of the flow's own under one of those names throws `engine_config_error` when it sits in one call with the workspace tool, so it can stand only in a call that leaves the workspace tool out. The permission prompt knows the session's own calls by more than their name, because each workspace tool marks the input that it's asked about, and only a marked call gets a diff, **Allow all edits this session**, or an "always" for its command. A tool of the flow's own under one of those names gets the plain prompt, and no grant ever covers it. The tools in `session.mcp_tools` can't take one of those names, since each one's starts with `mcp__`. A card opens with nothing but the name that the model called, though, so in a session that has built the workspace tools, a tool of your own under one of those names is drawn the way the workspace tool is. Give your own tools names of their own. A wrapper that keeps a workspace tool's `needs_approval` keeps its prompt, and one that replaces it gets the plain prompt.

`workspace_tools` takes its options as a second argument:

- `read_limit_lines` is the most lines one `read_file` call returns (default 2000).
- `ignore` names the files and directories that `list_files` and `search` skip wherever they turn up in a path (default `['.git', 'node_modules']`). Neither tool reads `.gitignore`, so a `dist/` or a `coverage/` folder is fair game unless `ignore` names it.
- `search_timeout_ms` is how long one search may run before it's stopped (default 30 seconds). Raise it for a repository that's too large to search in that time.
- `command_timeout_ms` is how long a command may run before it's killed, unless the call sets its own `timeout_ms` (default two minutes).
- `output_limit_bytes` is the most output one command returns before it's cut, with a note that says so (default 32,000 bytes).
- `command_env` replaces the environment that commands run with (see [Commands](#commands)).

A search runs in a worker thread, inside the budget that `search_timeout_ms` sets. JavaScript's regular expressions backtrack, so a pattern such as `(a+)+$` can run for minutes against one long line, and the worker is what lets a cancel or the budget stop it mid-match. The model gets back a tool error that tells it to simplify the pattern or narrow the search.

A write or an edit reads the whole file it changes, so the change can be shown as a diff, and it refuses a file over 1,000,000 bytes before it opens it. A diff carries the file's whole text twice, once as it was and once as it will be, and the card's closing update carries it again, so the refusal tells the model to change a file that size with `run_command` instead.

### What the File Tools Can Reach

A path can be absolute or relative to `cwd`. The file tools accept it only when its real path, with every symlink resolved, lands under `cwd` or under one of the additional directories that the client sent with `session/new`. The agent advertises `sessionCapabilities.additionalDirectories`, which is how a client widens the workspace beyond `cwd`, unless the config sets `additional_directories: false`, for an agent that works in `cwd` alone. The roots themselves are resolved the same way, once, when the session starts, so a project that sits behind a symlink still works (on macOS, everything under `/tmp` and `/var` does). A path that doesn't exist yet, such as the file a `write_file` is about to create, is checked through the nearest directory on its way that does exist, so a new file under a symlink that points out of the workspace is refused as well. A refusal is an ordinary tool error that names the allowed roots, and the model reads it and tries a path that fits.

A workspace with several folders meets an agent that sets `additional_directories: false` the same way in every client. ACP lets a client send `additionalDirectories` only when the agent advertises the capability, so a client that follows the protocol opens the session on `cwd` alone, and one that sends them anyway has its `session/new` refused. Zed, as its source reads at commit `e39fb7c2e0` (main on 2026-10-19), opens the session on the workspace's first folder, and after that the file tools refuse a path into any of the others, naming `cwd` as the only root.

An agent that sets `workspace: false` has no roots at all, because it never looks for the editor's folder on its own machine. It still wants an absolute `cwd`, and it refuses additional directories the way `additional_directories: false` does. A flow that hands its model the workspace tools anyway gets nothing from them. Every call to a file tool or to `run_command` fails with an error telling the model that this agent works on no files, so it answers without them instead of trying one path after another. A command can't run in that `cwd` either, since nothing checked it, and on this host it may name no directory or the wrong one. A stdio MCP server still starts in `cwd`, so an agent on another host that also sets `mcp_servers: true` can connect only to the servers that speak HTTP.

Inside the workspace, the writes stay out of two places. `write_file` and `edit_file` refuse any path that passes through a file or a directory named `.git` or `node_modules` anywhere under a root, so a nested repository's `.git` counts, and so does a worktree's, which is a file that points git at its real directory. Git runs what its directory holds (a hook, or the program that `core.fsmonitor` names), and a package manager runs what `node_modules` holds (everything in `.bin`). A change in either never shows in `git diff`, so an edit there would be code that runs on your next command without your ever seeing it. The check reads the path as the model wrote it and as its symlinks resolve, which means a symlink into `.git` is refused, and so is a `.git` that's a symlink itself. Names compare the way a case-insensitive file system and Windows compare them, so `.GIT` and `.git.` count as `.git`. No mode lifts the refusal. The model gets an error that names the directory and tells it to use `run_command`, which asks first in Manual and in Accept edits.

Containment binds the file tools only. A command runs through `/bin/sh`, and a shell reaches anything you can, your SSH keys and every other repository included. That's why Manual asks before every command. [SECURITY.md](../SECURITY.md#workspace-tools-fascicleacp) says what each tool can touch.

### Modes

Each session runs in one of three modes, which set how often the agent asks before it acts. Reads and searches never ask.

| Mode | Asks before an edit | Asks before a command |
| --- | --- | --- |
| Manual (`manual`), the default | yes | yes |
| Accept edits (`accept_edits`) | no | yes |
| Auto (`auto`) | no | no |

The user picks one in Zed's mode picker and can switch at any point, mid-turn included, since each tool reads the mode when it's called. `default_mode` in the config sets the mode that a session starts in, and in Zed, `"default_config_options": { "mode": "accept_edits" }` on the agent server entry picks another one for that editor, keyed by the option's id. Zed doesn't read its older `default_mode` setting for an agent whose session carries config options, as this one's does, and it writes `default_config_options` itself when the user picks a mode. ACP reports a mode two ways, as the session's `modes` and as a config option in the `mode` category. A client reads one or the other, so the agent keeps the two in step and tells the client both ways whenever either one changes.

Accept edits writes without asking, and an edit to a file that git ignores never shows in `git diff`. A `.env` that a script loads with `--env-file`, an `.envrc`, or a generated config can change under you and leave nothing for a review to catch. The file tools stay out of `.git` and `node_modules` (see [What the File Tools Can Reach](#what-the-file-tools-can-reach)), but every other ignored file is theirs to write, so Manual is the mode for a checkout whose ignored files matter.

Auto runs commands with nobody watching, so it belongs in a container or a throwaway worktree. Don't point it at a checkout you'd mind losing, or run it anywhere a command could read credentials you'd mind it sending somewhere.

An agent that runs on the host leaves Auto out with `modes: ['manual', 'accept_edits']`, and every client then gets the same thing from it. The session reports Manual and Accept edits alone, both as its `modes` and as the `mode` option's values, so a picker lists those two. `session/set_mode` and `session/set_config_option` refuse Auto as they refuse a mode they don't know, with invalid params (-32602) whose message lists the modes on offer, and the session keeps the mode it was in. So no client can switch the session into Auto, mid-turn included, and every command asks through its own gate, with its "always" for the command line. A client's stored default can still name the mode that the agent leaves out, as `"default_config_options": { "mode": "auto" }` left over on a Zed entry does. A client that sends it gets that same refusal, and the session stays in the agent's default. Zed, as its source reads at commit `e39fb7c2e0` (main on 2026-10-19), never sends it. It skips a stored value that the session's `mode` option doesn't list, with a warning in its log, so the session starts in the agent's default.

### Permission Requests

When the mode says to ask, `session.approve` sends `session/request_permission` with the call's card, so the prompt sits on the card that the user is already looking at. The request names a kind only for a workspace tool. Zed applies a request's fields to the card that it already drew, so a card that a flow's own `to_updates` opened as `execute` keeps its terminal look while the call waits for an answer. For an edit, the agent works out the change on disk first and the prompt shows that diff, so the user approves the change itself rather than a summary of it. When the change can't be worked out, as for a file over that size limit or a path into `.git`, the prompt shows why in place of the diff, and that's the error the call fails with if it's allowed. A prompt offers these options:

- **Allow** runs this one call.
- **Allow all edits this session**, offered for an edit when the agent offers Accept edits, switches the session to that mode, the way Claude Agent's does. The agent tells the client, so Zed's mode picker follows. An agent whose `modes` leave out Accept edits offers an edit only **Allow** and **Reject**.
- **Always allow `pnpm test` this session**, offered for a command, covers that exact command line, and only the whitespace at its ends is ignored. A later `pnpm test` runs without asking, but `pnpm test --watch=false` asks again, since one flag can change what a command does: `find . -name '*.ts'` lists files, and `find . -delete` removes them. The whitespace inside a command counts too, because `rm "a  b"` and `rm "a b"` name different files.
- **Reject** refuses the call.

A command that holds shell control syntax (`;`, `&`, `|`, `>`, `<`, a backtick, `$(`, or a newline) is never offered "always", and no grant ever covers it, since anything can follow a `;` or a `|`. So `pnpm test && curl … | sh` asks every time, whatever the user has allowed before. A grant lives in the agent's memory and ends with the session.

The check never fails open. A rejection, a prompt the client cancels, an answer the prompt never offered, and a request that fails for any reason all deny the call. The tool doesn't run, and the model is told that the call was refused, so it can say so or try another way. Cancelling the turn while a prompt is open withdraws the prompt.

### Commands

`run_command` hands its string to `/bin/sh -c` in `cwd`, as the leader of a process group of its own. A cancelled turn, a timeout, and the shell's own exit each kill that whole group, so a test runner's workers and a server started with `&` die along with it. A command that moves work into a group of its own, as a daemon does, takes that work out of reach, the way it would from Ctrl-C in a terminal. `run_command` is POSIX-only for now. On Windows it refuses with a message that says so, and the file tools still work.

`/bin/sh -c` reads no shell profile, so a `node` or a `pnpm` that nvm, fnm, volta, or asdf puts on your terminal's path can still come back as `command not found`. That's why [acp-coder's Zed snippet](../examples/acp-coder/README.md#run-in-zed) sets `PATH` in the agent server's `env`. Put the directories that hold your tools at the front of it.

A command inherits the agent's environment by default, provider keys included, so any command the model runs can read the key that the model itself runs on. `command_env` replaces that environment whole, with nothing merged in, so it needs the `PATH` the commands use as well. acp-coder builds its `command_env` from `process.env` minus the keys its providers read.

When the editor ends the agent, `serve_acp` aborts every run before it exits, so the commands die first, whether the editor closes stdin or sends SIGTERM or SIGINT. SIGKILL is the one case that leaves commands running. No process can catch it, so the agent never gets the chance to kill their groups.

### How Calls Look in Zed

Each workspace tool's card looks the way Claude Agent's do, with a kind that picks its icon and a title that reads like the call, its paths relative to `cwd`:

| Tool | Kind | Title | The card also shows |
| --- | --- | --- | --- |
| `read_file` | `read` | `Read src/a.ts (1 - 40)` | a location at the first line it read, and the numbered lines in a code block |
| `list_files` | `search` | `Find` with the directory and the glob | the listing in a code block |
| `search` | `search` | the grep command line that does the same search, such as `grep --include="*.ts" "todo" src` | the matching lines in a code block |
| `write_file` | `edit` | `Write src/a.ts` | the diff, with no old text for a new file |
| `edit_file` | `edit` | `Edit src/a.ts` | the diff, and a location at the first line it changed |
| `run_command` | `execute` | the command line | what it printed and how it ended |

Only a session that has built the workspace tools draws these cards. In a session that never called `workspace_tools`, a tool under one of these names gets the plain card, with its name as its title. A tool from anywhere else gets the plain card too, and that includes the `web_fetch` and `web_search` that [`fascicle/web`](./web.md) builds.

A write's or an edit's diff is worked out before the call runs, so the card keeps it in every mode, not only when a prompt asks. A command's output goes to a terminal on the card when the client advertises Zed's terminal extension (`_meta.terminal_output`), and into the card as a `console` code block otherwise. A read, a listing, or a search shows the text that the model read in a code block with no info string, so the `*`, `#`, or backtick in a matching line shows as it is rather than rendering as markdown. Each card keeps that text in `rawOutput` too, which is what hosts other than Zed read, and a failed call shows its error instead.

Location lines count from 1, as Claude Agent's do. Zed reads them as counting from 0, so following the agent lands one line below the line it read or edited, exactly as it does with Claude Agent. Matching Claude Agent means a user who switches between the two lands on the same line, and a fix on Zed's side fixes both at once.

Zed's Review Changes panel stays empty, because Zed fills it only from writes that go through the client's `fs/write_text_file`, and these tools write to disk themselves. A file with unsaved changes in Zed conflicts once the agent writes it. Claude Agent has both gaps too.

Each card's id carries the turn, the model call's `step_id`, and how many times that step has started in the turn. So a model call under `loop` or `retry` opens fresh cards on every run, even on Ollama, which numbers its tool calls from zero on every call. Only calls that run at the same time can still cross. Two Ollama model calls under `parallel`, or one model call run twice at once under `map`, can hand a card the other call's diff or output. A coding agent whose model calls run one after another never meets either case.

## Running It in Zed

[`examples/acp-agent/`](../examples/acp-agent/) is the reference agent. It's keyless by default, so you can check the wiring between Zed and your agent before you spend a token, and `--model` switches it to a real engine. Its README has the `agent_servers` entry for Zed's `settings.json`, and the steps that check each part of the wiring.

[`examples/acp-coder/`](../examples/acp-coder/) is the coding agent from [Coding Sessions](#coding-sessions). Its README has the entry with `PATH` set, and an eight-step test that covers the cards, the prompts, the modes, a cancel, and a model from another vendor.

### What's Missing in Zed

A turn works as this page describes. What Zed draws around a thread needs config:

- the context ring and the cost need `context_window`, or a window on each model
- the model picker needs `models`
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
- [ ] An agent with `mcp_servers` puts `session.mcp_tools` in its model call's tools.
- [ ] An agent people come back to has a `session_store`, in a directory outside the workspace.
- [ ] An agent that offers a login builds its engine inside the flow builder, and runs its terminal login before it serves.
