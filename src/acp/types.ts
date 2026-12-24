/**
 * The types fascicle/acp speaks at its public surface. Protocol shapes stay
 * the SDK's own, imported as types where they're used, so naming them costs
 * a consumer without the optional peer nothing at runtime.
 */

import type { ClientCapabilities, ContentBlock, SessionUpdate } from '@agentclientprotocol/sdk'
import type { Step, TrajectoryEvent, TrajectoryLogger } from '#core'
import type { Tool, ToolApprovalHandler } from '#engine'

/**
 * Where a model call's streamed text goes: the reply, the collapsed thought
 * block, or nowhere. A call with a `schema` streams raw JSON, and a flow with
 * several calls streams every draft, so a flow routes those away from the
 * reply by the call's `step_id`.
 */
export type AcpStreamRoute = 'message' | 'thought' | 'none'

export type AcpMapperOptions = {
  /** Prefixes every `toolCallId` so ids stay unique across turns; default: a random UUID. */
  readonly turn_id?: string | undefined
  /** Where each model call's text goes, by its `step_id`; default: `'message'` for every call. */
  readonly stream?: ((step_id: string) => AcpStreamRoute) | undefined
  /**
   * The session the turn runs in. With it, a workspace tool's card shows the
   * call the way Claude Agent shows its own (a kind, a title, locations, a
   * diff, a command's output); without it, every tool gets the plain card.
   */
  readonly session?: AcpSession | undefined
}

/**
 * What `to_session_updates` needs to know about the turn it maps, made once
 * per turn by `create_acp_mapper_state`.
 */
export type AcpMapperState = {
  readonly turn_id: string
  readonly stream: (step_id: string) => AcpStreamRoute
  /**
   * How many times each step has started in the turn, by its `step_id`.
   * `to_session_updates` counts every `span_start`, because a model call
   * under `loop` or `retry` runs again with the same `step_id`.
   */
  readonly runs: Map<string, number>
  readonly session: AcpSession | undefined
  /**
   * The tool behind each card the turn opened, by the card's id, since a
   * call's later chunks carry only its id.
   */
  readonly tools: Map<string, string>
}

/**
 * One exchange in a session's history: the user's text, or the reply the
 * client was actually sent, so the history matches the thread the user sees.
 */
export type AcpHistoryEntry = {
  readonly role: 'user' | 'agent'
  readonly text: string
  /**
   * Set on the last entry of a turn that was cancelled, which is where it
   * stopped: the reply sent so far, or the user's text when none went out.
   * Without it a model reads a stopped request as one still waiting for an
   * answer, and picks it up again at the next prompt.
   */
  readonly cancelled?: true | undefined
}

/** What a session has spent, as a store keeps it. */
export type AcpSessionUsage = {
  /** The last model turn's input and output tokens, which the next turn sends again. */
  readonly context_tokens: number
  /** Every priced model turn's cost, in US dollars. */
  readonly cost_usd: number
  /** Whether any model turn was priced. */
  readonly priced: boolean
}

/**
 * A session as a store keeps it between processes: plain data, with no flow
 * and no turn in flight, which the agent rebuilds and drops.
 */
export type AcpStoredSession = {
  readonly id: string
  readonly cwd: string
  readonly additional_directories: ReadonlyArray<string>
  readonly mode: AcpMode
  /** The model the session last ran on, kept only by an agent that offers models. */
  readonly model?: string | undefined
  /** The effort the session last ran at, kept only by an agent that offers efforts. */
  readonly effort?: string | undefined
  /** Null until the session's first turn names it, and empty for a session left untitled. */
  readonly title: string | null
  /** When the session last changed, in ISO 8601. */
  readonly updated_at: string
  readonly history: ReadonlyArray<AcpHistoryEntry>
  readonly usage: AcpSessionUsage
  /**
   * How many of the session's turns the store keeps as the client saw them,
   * which `session/load` replays. Left out by a store that keeps none, and a
   * load of that session replays the history's text instead.
   */
  readonly turns?: number | undefined
}

/** What `session/list` reports of a stored session, without its history. */
export type AcpSessionSummary = Pick<AcpStoredSession, 'id' | 'cwd' | 'additional_directories' | 'title' | 'updated_at'>

/**
 * Where an agent keeps its sessions between processes.
 * `filesystem_session_store` keeps one JSON file for each, and
 * `checkpoint_session_store` keeps them in any `CheckpointStore`. A store of
 * your own needs only `save`, `load`, and `list`. Each of the other three
 * adds one thing: `delete` lets a client delete a thread, and `save_turn`
 * with `load_turns` lets a loaded thread come back with its tool cards.
 */
export type AcpSessionStore = {
  /** Keeps the session, in place of any earlier copy with its id. */
  readonly save: (session: AcpStoredSession) => Promise<void>
  /** The session with this id, or undefined when the store holds none. */
  readonly load: (id: string) => Promise<AcpStoredSession | undefined>
  /** Every session the store holds, in any order. */
  readonly list: () => Promise<ReadonlyArray<AcpSessionSummary>>
  /**
   * Removes the session and every turn kept for it, and resolves for an id
   * the store doesn't hold. With it, the agent answers `session/delete`.
   */
  readonly delete?: ((id: string) => Promise<void>) | undefined
  /**
   * Keeps turn `index` of a session as the client saw it: the prompt, then
   * every update the turn sent. The agent calls it before the `save` that
   * counts the turn, so a turn the count doesn't reach was never finished.
   */
  readonly save_turn?: ((id: string, index: number, updates: ReadonlyArray<SessionUpdate>) => Promise<void>) | undefined
  /** The first `count` turns kept for a session, oldest first, each as `save_turn` was given it. */
  readonly load_turns?: ((id: string, count: number) => Promise<ReadonlyArray<ReadonlyArray<SessionUpdate>>>) | undefined
}

/**
 * A session store with every optional part, which is what
 * `filesystem_session_store` and `checkpoint_session_store` build: one that
 * can delete a session and keeps each turn as the client saw it.
 */
export type AcpFullSessionStore = { readonly [key in keyof AcpSessionStore]-?: NonNullable<AcpSessionStore[key]> }

/**
 * Everything a flow sees of one prompt turn. `text` joins the prompt's text
 * blocks, writes a resource link or an embedded resource as its URI, and
 * appends each embedded resource's text after the prompt; `prompt` keeps the
 * raw ACP blocks for a flow that wants more.
 */
export type AcpTurn = {
  readonly session_id: string
  /** The working directory the client sent with `session/new`. */
  readonly cwd: string
  readonly text: string
  readonly prompt: ReadonlyArray<ContentBlock>
  /** Earlier turns, oldest first; a copy, so a flow can't change the session's own. */
  readonly history: ReadonlyArray<AcpHistoryEntry>
}

/**
 * When a coding session asks the client before a workspace tool acts:
 * `manual` before every edit and every command, `accept_edits` only before a
 * command, and `auto` never. Reads and searches never ask.
 */
export type AcpMode = 'manual' | 'accept_edits' | 'auto'

/**
 * A model a session can run on, as the client's model picker lists it. The
 * id is the agent's own, so the flow builder reads it from `session.model()`
 * and decides what it means, such as a model id on one provider.
 */
export type AcpModel = {
  readonly id: string
  /** What the picker shows; default: the id. */
  readonly name?: string | undefined
  readonly description?: string | undefined
  /**
   * The model's context window in tokens, in place of the config's
   * `context_window` while a session runs on this model.
   */
  readonly context_window?: number | undefined
}

/**
 * How hard a session's model is asked to think, as the client's effort
 * picker lists it. The id is the agent's own, so the flow reads it from
 * `session.effort()` and decides what it means, such as a model call's
 * `effort`.
 */
export type AcpEffort = {
  readonly id: string
  /** What the picker shows; default: the id. */
  readonly name?: string | undefined
}

/**
 * How a user logs in to an agent from the client. With it, the agent offers
 * a login method in `initialize`, and refuses to start, load, or resume a
 * session with `auth_required` until `ready` says yes, which is the error a
 * client answers by offering the login.
 */
export type AcpAuth = {
  /** What the client shows for the login. */
  readonly name: string
  readonly description?: string | undefined
  /** Whether the agent can start a session now, asked as each session starts. */
  readonly ready: () => boolean | Promise<boolean>
  /** What the user has to do when `ready` says no, which is the message of every refusal. */
  readonly instructions: string
  /**
   * The arguments that run the agent's own command as a login in a terminal,
   * offered only to a client that says it can run one.
   */
  readonly terminal_args?: ReadonlyArray<string> | undefined
  /** Forgets a stored login. With it, the agent offers `logout`. */
  readonly logout?: (() => Promise<void>) | undefined
}

/**
 * A session as its flow builder sees it, made once per `session/new`.
 */
export type AcpSession = {
  readonly id: string
  /** The working directory the client sent with `session/new`, which relative paths start from. */
  readonly cwd: string
  /**
   * More workspace roots the client sent with `session/new`, beside `cwd`. A
   * load or a resume of the session that sends others replaces them, and the
   * flow builder runs again.
   */
  readonly additional_directories: ReadonlyArray<string>
  /**
   * `cwd`, then each additional directory, as real paths with symlinks
   * resolved once, when the client sends them. The workspace tools check
   * paths against these; anything shown to the client stays in the terms it
   * sent.
   */
  readonly roots: ReadonlyArray<string>
  /** What the client said it supports in `initialize`. */
  readonly client_capabilities: ClientCapabilities
  /**
   * The session's mode now. The client can switch it at any point, mid-turn
   * included, so a tool reads it at each call rather than once.
   */
  readonly mode: () => AcpMode
  /**
   * The id of the model the session runs on, one of the models it was
   * offered, or undefined for an agent that offers none. The user can pick another
   * between turns, and the flow builder runs again when they do, so a flow
   * reads it as it's built.
   */
  readonly model: () => string | undefined
  /**
   * The id of the effort the session runs at now, one of the config's
   * `efforts`, or undefined for an agent that offers none. The user can pick
   * another between turns and the flow isn't built again when they do, so a
   * flow reads it as each turn starts.
   */
  readonly effort: () => string | undefined
  /**
   * The tools of the MCP servers the client sent for the session, for an
   * agent whose config sets `mcp_servers`, and none otherwise. Each one's
   * name is `mcp__<server>__<tool>`, and each asks before it runs whenever
   * the session's mode asks before a command.
   */
  readonly mcp_tools: ReadonlyArray<Tool>
  /**
   * Asks the client before a tool call runs, through
   * `session/request_permission`, for a model call's `on_tool_approval`.
   * Anything short of an allow denies the call, a request that fails
   * included.
   */
  readonly approve: ToolApprovalHandler
  /**
   * Sends one JSON-RPC request to the client and resolves with its result,
   * for a flow that relays what something else asks the client, such as a
   * child agent's `session/request_permission` or `fs/read_text_file`. Any
   * method goes, and `params.sessionId` is replaced with this session's
   * id. A client's error rejects with the SDK's `RequestError`, code and
   * data intact. The request is withdrawn when `signal` fires, and rejects
   * with the signal's reason at once, so pass the step's `ctx.abort`.
   *
   * While the session's turn is in flight the request first waits until
   * the client has been sent every update the turn had produced, so it
   * arrives after the text or the card that came before it. A turn that is
   * cancelled ends that wait, and the request rejects without being sent.
   * Between turns it goes out at once, and once the session has closed it
   * rejects, naming the session.
   */
  readonly request: (method: string, params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>
  /**
   * Registers a function to run once when the session closes: on
   * `session/close`, on `session/delete`, and when the connection closes,
   * after the session's last turn has settled and before its MCP servers
   * close. The functions run in the order registered, and one that throws
   * is reported on stderr and stops nothing. They also run when the flow
   * builder throws, so a builder that started something and then failed
   * doesn't leave it running, and one registered after the session closed
   * runs at once. The builder runs again on a model switch, so register a
   * given stop once.
   */
  readonly on_close: (fn: () => void | Promise<void>) => void
}

/**
 * How `workspace_tools` reads the workspace and runs its commands.
 */
export type WorkspaceToolsOptions = {
  /** The most lines one `read_file` call returns; default: 2000. */
  readonly read_limit_lines?: number | undefined
  /** Names `list_files` and `search` skip wherever they appear in a path; default: `['.git', 'node_modules']`. */
  readonly ignore?: ReadonlyArray<string> | undefined
  /**
   * How long one `search` may run, its worker's start included, before it's
   * stopped; default: 30_000. The budget is what turns a pattern stuck
   * backtracking into an error the model can act on, and a large repository
   * may need longer to read.
   */
  readonly search_timeout_ms?: number | undefined
  /**
   * How long one `run_command` call may run before its process group is
   * killed, unless the call sets its own `timeout_ms`; default: 120_000.
   */
  readonly command_timeout_ms?: number | undefined
  /** The most output one `run_command` call returns, in bytes, before it's cut; default: 32_000. */
  readonly output_limit_bytes?: number | undefined
  /**
   * The whole environment `run_command` runs commands with, in place of the
   * agent's own, which they inherit by default, provider keys included.
   * Nothing is merged in, so give it the `PATH` the commands need.
   */
  readonly command_env?: Readonly<Record<string, string>> | undefined
}

type ServeAcpCommon<i, o> = {
  /**
   * The flow each prompt turn runs, or a function that builds one per
   * session, for a flow whose tools or approval handler close over it. The
   * function may return a promise, for a builder that has to wait on
   * something first.
   */
  readonly flow: Step<i, o> | ((session: AcpSession) => Step<i, o> | Promise<Step<i, o>>)
  /** Reported to the client as `agentInfo.name`. */
  readonly name: string
  /** Reported to the client as `agentInfo.version`; default: `'0.0.0'`. */
  readonly version?: string | undefined
  /**
   * The modes a session offers, which the client's mode picker lists in the
   * order Manual, Accept edits, Auto, whatever order they're given in; default:
   * all three. An agent that runs on the host, outside a container or a
   * throwaway worktree, leaves out `'auto'`.
   */
  readonly modes?: ReadonlyArray<AcpMode> | undefined
  /**
   * The mode each session starts in until the client picks another, one of
   * `modes`; default: the first mode the agent offers, which is `'manual'`
   * whenever it offers Manual.
   */
  readonly default_mode?: AcpMode | undefined
  /**
   * Whether a client may widen a session's workspace past `cwd`, which the
   * agent advertises as `sessionCapabilities.additionalDirectories`; default:
   * `true`. An agent that works in `cwd` alone sets `false`, and a
   * `session/new` that sends additional directories anyway is refused.
   */
  readonly additional_directories?: boolean | undefined
  /**
   * The models a session can run on, which the client lists in its model
   * picker in this order. A session starts on `default_model`, and the flow
   * builder runs again whenever the user picks another, so `flow` has to be
   * a function of the session. Left out, the client shows no picker and the
   * flow runs on whatever model it was built with.
   *
   * A function gives each session a list of its own, for an agent that asks
   * somewhere for its models. It's called once as the session opens, on
   * `session/new` and on a load or a resume that opens the session from the
   * store, before the session's MCP servers connect, and the list holds for
   * the session's lifetime. A list that's empty or repeats an id refuses the
   * session, and so does a function that throws, with its message, so one
   * that would rather start than refuse catches its own failure and returns
   * a list it can stand behind.
   */
  readonly models?:
    | ReadonlyArray<AcpModel>
    | ((seed: { readonly id: string; readonly cwd: string }) => ReadonlyArray<AcpModel> | Promise<ReadonlyArray<AcpModel>>)
    | undefined
  /**
   * The id of the model each session starts on, one of `models`; default:
   * the first. A session whose list came from a function and lacks it
   * starts on that list's first model.
   */
  readonly default_model?: string | undefined
  /**
   * The efforts a session can run at, which the client lists in an effort
   * picker in this order, after the mode and the model. One list serves
   * every model. The flow reads the pick from `session.effort()` as each
   * turn starts, so `flow` has to be a function of the session, and it
   * isn't built again when the user picks another. Left out, the client
   * shows no picker.
   */
  readonly efforts?: ReadonlyArray<AcpEffort> | undefined
  /** The id of the effort each session starts on, one of `efforts`; default: the first. */
  readonly default_effort?: string | undefined
  /**
   * Whether the agent connects to the MCP servers the client sends with each
   * session and hands their tools to the flow builder as `session.mcp_tools`
   * (default: `false`, which ignores them). It needs the
   * `@modelcontextprotocol/sdk` peer.
   */
  readonly mcp_servers?: boolean | undefined
  /**
   * Whether the agent works on files in the client's workspace (default:
   * `true`). An agent that touches no files sets `false`: `session/new` then
   * resolves no root, so an absolute `cwd` that exists only on the editor's
   * machine, as when the agent runs on another host over SSH, is taken as
   * given. `session.roots` is empty, and each of the `workspace_tools`,
   * `run_command` included, refuses every call. The agent stops advertising
   * additional directories and refuses a session request that sends them.
   * A stdio MCP server still starts in `cwd`, so with `mcp_servers: true`
   * the editor's servers have to be ones that speak HTTP.
   */
  readonly workspace?: boolean | undefined
  /**
   * The turn's reply when the flow streamed no message text; default: a
   * string as-is, anything else as JSON.
   */
  readonly to_text?: ((output: o) => string) | undefined
  /**
   * The session's title, made from its first turn, which a client shows on
   * the thread; default: the first line of the turn's text, cut to 60
   * characters. An empty string leaves the thread untitled.
   */
  readonly to_title?: ((turn: AcpTurn) => string) | undefined
  /**
   * The model's context window in tokens, which a client draws its context
   * ring against. With it, the agent sends a `usage_update` after each model
   * turn, carrying the session's cost once a turn has been priced; without
   * it, the agent sends none, since the update can't leave the window out.
   * A model that names its own window takes its place while a session runs
   * on it.
   */
  readonly context_window?: number | undefined
  /**
   * Where sessions are kept between processes. With one, the agent saves a
   * session after each turn and each mode switch, and a client can list its
   * threads (`session/list`), load one back with its messages
   * (`session/load`), or pick one up without them (`session/resume`).
   * Without one, sessions live in memory and end with the process. A store
   * with `delete` adds `session/delete`, and one that keeps turns replays a
   * loaded thread as the client saw it, tool cards included.
   */
  readonly session_store?: AcpSessionStore | undefined
  /**
   * How a user logs in from the client. Without it the agent offers no login
   * and never answers `auth_required`, so the provider's key has to be in
   * the environment the client launches the agent with.
   */
  readonly auth?: AcpAuth | undefined
  /** Where each model call's text goes, by its `step_id`; default: `'message'`. */
  readonly stream?: ((step_id: string) => AcpStreamRoute) | undefined
  /** Maps each run event to the updates sent to the client; default: `to_session_updates`. */
  readonly to_updates?: ((event: TrajectoryEvent, state: AcpMapperState) => SessionUpdate[]) | undefined
  /** Disposed by `serve_acp` once the client disconnects; `acp_agent` leaves it alone. */
  readonly engine?: { readonly dispose: () => Promise<void> } | undefined
  /** Receives every run's events. Stdout carries the protocol, so it must never write there. */
  readonly trajectory?: TrajectoryLogger | undefined
  /** Aborts every active run when it fires. */
  readonly abort?: AbortSignal | undefined
}

/**
 * What `acp_agent` and `serve_acp` take. `to_input` maps a turn to the flow's
 * input and defaults to `turn.text`, so it's required unless the flow takes a
 * string.
 */
export type ServeAcpConfig<i, o> = ServeAcpCommon<i, o> &
  ([string] extends [i]
    ? { readonly to_input?: ((turn: AcpTurn) => i) | undefined }
    : { readonly to_input: (turn: AcpTurn) => i })
