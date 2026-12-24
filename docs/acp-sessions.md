# ACP Sessions: Models, Effort, and Keeping Threads

[Serving a Flow over ACP](./acp.md) gets an agent running in an editor. This page covers what a session can offer once the agent runs. A session is one conversation thread in the editor, and it lasts from the moment the user opens the thread until the editor closes it. Each feature below is an option on `serve_acp`, and each one stays off until you set it.

| You want | Set | Read |
| --- | --- | --- |
| a model picker in the editor | `models` and `default_model` | [Models](#models) |
| an effort picker, for how hard the model thinks | `efforts` and `default_effort` | [Effort](#effort) |
| the ring that shows how full the context is, with the cost beside it | `context_window` | [Usage](#usage) |
| thread titles of your own | `to_title` | [Titles](#titles) |
| threads that survive a restart, and can be listed and deleted | `session_store` | [Keeping Sessions](#keeping-sessions) |
| a login for a user who starts without a key | `auth`, usually from `api_key_login` | [Logging In](#logging-in) |

## Models

ACP has no model field of its own, so the agent offers the model as a config option in the `model` category (a category is a label that tells the editor what kind of picker to draw), which Zed draws as a model picker beside the mode picker. `models` lists what the picker offers, in order, and `default_model` names the model each session starts on (default: the first). A model's `id` is yours to give a meaning to, and it can carry a `name` for the picker, a `description`, and a `context_window` of its own (see [Usage](#usage)). The flow builder reads the session's model from `session.model()`:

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

A model call takes its model as it's built, so the agent builds the session's flow again whenever the user picks another model, and the pick holds from the next turn on. A turn that's running keeps the flow it started with. When the builder throws for the new model, the session stays on the model it had, and the editor gets the error. A session that closes before the new flow is built stays on that model too. So `models` needs `flow` to be a function of the session, and a config that pairs it with a flow built once fails at launch. State that a flow keeps across turns belongs outside the flow, since a pick builds a new one.

`session.model()` is undefined only for an agent that offers no models, which is why the snippet falls back to the first. A stored session keeps its model and starts on it again when it's loaded, unless the agent has stopped offering it, and then it starts on `default_model`. In Zed, `default_config_options` is keyed by the option's id, so `"default_config_options": { "model": "openai/gpt-5.5" }` on the agent server entry starts each thread on another model, as it does for the mode (see [Modes](./acp-coding.md#modes)).

### A Model List for Each Session

A list that's fixed as the agent starts can't follow a gateway whose models change, and it can't give each workspace a list of its own. So `models` can also be a function of `{ id, cwd }`. The agent calls it once as each session opens, and the list it returns is that session's for as long as the session lives:

<!-- snippet: check -->
```ts
import { create_engine, model_step } from 'fascicle'
import { serve_acp } from 'fascicle/acp'
import type { AcpModel } from 'fascicle/acp'

const engine = create_engine({
  providers: { openrouter: { api_key: process.env['OPENROUTER_API_KEY'] ?? '', transport: 'native' } },
})

const FALLBACK = 'anthropic/claude-sonnet-5.5'

declare function list_gateway_models(): Promise<ReadonlyArray<AcpModel>>

await serve_acp({
  name: 'gateway',
  models: async () => {
    try {
      return await list_gateway_models()
    } catch {
      return [{ id: FALLBACK }]
    }
  },
  flow: (session) => model_step({ engine, id: 'reply', model: session.model() ?? FALLBACK }),
  engine,
})
```

The agent calls it on `session/new`, and on a `session/load` or a `session/resume` that opens the session from the store. A load or a resume of a session the connection already holds doesn't call it again. It runs before the session's MCP servers connect, so a list that refuses the session leaves nothing open.

`default_model` can't be checked against a list that doesn't exist yet, so a session whose list leaves it out starts on the list's first model. An empty list, or one that repeats an id, refuses the session with an error that names the problem, and a function that throws refuses it with its own message. An agent that would rather start than refuse catches the failure, as the snippet does, and returns a list it can stand behind. The context ring reads its window from the session's own list (see [Usage](#usage)).

## Effort

An agent can also offer an effort picker, which says how hard the model should think. `efforts` lists what the picker offers, in order, and `default_effort` names the effort each session starts on (default: the first). The agent reports it as a config option with the id `effort` in the `thought_level` category (the label that tells the editor to draw a "how hard to think" picker), after the mode and the model in every list of options, which is the order a client draws them in. An effort's `id` is yours to give a meaning to, as a model's is, and it can carry a `name` for the picker. The flow reads the session's effort from `session.effort()`:

<!-- snippet: check -->
```ts
import { create_engine, model_step, step } from 'fascicle'
import type { EffortLevel } from 'fascicle'
import { serve_acp } from 'fascicle/acp'

const engine = create_engine({
  providers: { openrouter: { api_key: process.env['OPENROUTER_API_KEY'] ?? '', transport: 'native' } },
  defaults: { model: 'anthropic/claude-sonnet-5.5' },
})

const EFFORTS: ReadonlyArray<{ readonly id: EffortLevel; readonly name: string }> = [
  { id: 'low', name: 'Quick' },
  { id: 'medium', name: 'Balanced' },
  { id: 'high', name: 'Thorough' },
]

await serve_acp({
  name: 'thinker',
  efforts: EFFORTS,
  default_effort: 'medium',
  flow: (session) =>
    step('answer', (text: string, ctx) => {
      const effort = EFFORTS.find(({ id }) => id === session.effort())?.id ?? 'medium'
      return ctx.call(model_step({ engine, id: 'reply', effort }), text)
    }),
  engine,
})
```

A new effort doesn't build the flow again, the way a new model does. `session.effort()` is read when it's called, as `session.mode()` is, so the pick holds from the next turn on for a flow that reads it as each turn starts. That's why the snippet builds its model call inside the step rather than once in the builder, since a model call takes its effort as it's built. It's also why `efforts` needs `flow` to be a function of the session. A config that pairs it with a flow built once fails at launch, with a message that says to read `session.effort()`. `efforts` doesn't need `models`, and one list of efforts serves every model.

An empty `efforts`, an id listed twice, a `default_effort` that `efforts` leaves out, and a `default_effort` without `efforts` each fail at launch with an error that names the problem. A `session/set_config_option` that names an effort the agent doesn't offer gets invalid params (-32602), and its message lists the efforts the agent does offer. A stored session keeps its effort and starts on it again when it's loaded. One stored before the agent offered efforts, or one whose effort the agent has stopped offering, starts on `default_effort`. In Zed, `"default_config_options": { "effort": "high" }` on the agent server entry starts each thread at another effort, though Zed draws the picker only in a build that shows a `thought_level` option.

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

With a store, the agent saves a session after each turn and after each mode, model, or effort switch, once the session has a turn in it. It also tells the editor that it can list, load, resume, and delete sessions:

- `session/list` lists the stored sessions, newest first, with their titles, and only those in one `cwd` when the editor asks for that. It answers 50 at a time, with a cursor for the next page, and it refuses a cursor that it never gave out.
- `session/load` opens a stored session and shows its thread again. The agent replays each turn as the editor saw it, then sends the title and the usage, and the session's next turn starts from its history as if the agent had never stopped.
- `session/resume` opens a stored session without showing the thread again, for an editor or a host that keeps its own copy. It still sends the title and the usage, and a host that keeps a running cost takes that usage as where the session stood.
- `session/delete` closes the session if it's open, then removes everything that's stored for it. It succeeds for a session the store doesn't hold, as the protocol asks.

A load or a resume must send the `cwd` that the session started in. The additional directories it sends replace the stored ones, and a request that sends none keeps them. A session that's still open follows the same rule: its tools work in the new directories at once, and its flow is built again.

A load or a resume of a session that the store doesn't hold fails with the error code -32002 ("resource not found") and the id as `data.sessionId`, a field that carries the missing session's id. A host such as kandev reads that code as a session that's gone, and offers to start the thread over, where any other error would leave its task stuck.

A stored session holds plain data: its workspace, its mode, its model, its effort, its title, its usage, its history, how many turns are kept, and when it last changed. The flow is built again from your config when a session opens, so a change to the flow takes effect in old sessions too. The editor has to send the `cwd` that the session started in, and the agent refuses a load or a resume that sends another one. A stored mode that the agent no longer offers falls back to the default mode.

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

## Logging In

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

// One engine for each key, since a user can log in again with another one.
const engines = new Map<string, Engine>()
const engine_now = (): Engine => {
  const key = login.key() ?? ''
  const engine =
    engines.get(key) ??
    create_engine({
      providers: { openrouter: { api_key: key, transport: 'native' } },
      defaults: { model: 'anthropic/claude-sonnet-5.5' },
    })
  engines.set(key, engine)
  return engine
}

await serve_acp({
  name: 'chat',
  flow: () => model_step({ engine: engine_now() }),
  auth: login.auth,
  engine: {
    dispose: async () => {
      await Promise.all(Array.from(engines.values(), (engine) => engine.dispose()))
    },
  },
})
```

`login.key()` reads the variable first, so a key in the agent server's `env` keeps working, and then the file. The engine is built inside the flow builder, which runs only once the login is ready, so the key is there by the time anything needs it. The key can also change while the agent runs, when a user logs out, or runs the login again, and enters another one. An engine keeps the key that it was built with, so this agent builds one for each key, and the next thread that opens runs on the new one.

ACP has two kinds of login, and the agent offers both where it can:

- Every editor is offered the `login` method, which the agent checks by itself. `authenticate` answers once `ready()` says yes, and fails with `auth.instructions` until then, so the user reads what to do (set the variable, or run the login). The ACP registry lists only agents that offer a method like this one.
- An editor that says it can run a terminal login (`auth.terminal` in its capabilities, which Zed sets) is also offered `terminal-login`, when the `auth` has `terminal_args`. The editor runs the agent's own command with those arguments in a terminal, and an exit of 0 means the user is logged in. `api_key_login` sets them to `--login`, and `login.run` is what that argument runs: it asks for the key without echoing it, writes the file, and returns the exit code.

The file holds the key in plain text, as `~/.aws/credentials` does. `run` makes its directory for its owner alone (mode 0700) and writes the file readable by its owner alone (mode 0600), and the key never reaches a log, stdout, or the protocol. `auth.logout` deletes the file, and an `auth` that has a `logout` tells the editor that it can log out. `api_key_login` takes its environment as `env` and reads no `process.env` of its own, like the rest of Fascicle.

An `auth` of your own is any object with a `name`, a `ready` function, and `instructions`. Without one, nothing changes: the agent offers no method and never answers -32000, which matters because some clients end an agent that asks for a login it has no method for.

Not every host shows a login where you'd expect one. kandev offers it only for a new session that fails, and a load or a resume that fails the same way leaves its task waiting with no prompt. So under kandev, keep the key in the profile's `env`.
