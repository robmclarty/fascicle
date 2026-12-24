/**
 * acp_agent: the ACP agent app that answers each prompt turn by running a
 * flow.
 *
 * It registers the protocol v1 handlers and holds the sessions, and connects
 * to anything the SDK can: `serve_acp`'s stdio streams, or an in-process
 * `client()` in a test. It doesn't own the process, so it leaves the console
 * and the engine alone; `serve_acp` handles both.
 *
 * Given a session store, it saves each session after every turn and every
 * mode, model, or effort switch, and answers `session/list`, `session/load`,
 * `session/resume`, and `session/delete` from it. A loaded session gets a
 * fresh flow from the config, and the history it carries is what its next
 * turn starts from.
 *
 * A session holds what the client gave it until the client closes it with
 * `session/close` or drops the connection: its MCP servers, for an agent
 * that connects to them, are closed then, and a closed session leaves
 * memory, though not the store. Whatever the flow builder registered with
 * `session.on_close` runs first, once the session's last turn has settled.
 *
 * A request that names a session the agent doesn't hold fails with -32002
 * and the id as `data.sessionId`, which is how the protocol has an agent
 * say that a session is gone, and what a host reads before it offers to
 * start the thread over. Given an `auth`, the agent offers a login and
 * refuses to start, load, or resume a session until the login is ready.
 */

import { randomUUID } from 'node:crypto'
import type {
  AgentApp,
  AgentContext,
  AuthMethod,
  ClientCapabilities,
  ListSessionsResponse,
  McpServer,
  SessionConfigOption,
  SessionInfo,
  SessionUpdate,
} from '@agentclientprotocol/sdk'
import { create_card_sync, message_of, session_approver, session_requester } from './approve.js'
import type { ClientRequester, PermissionAsker } from './approve.js'
import {
  EFFORT_CONFIG_ID,
  effort_offer,
  effort_options,
  offers_effort,
  start_effort,
  unknown_effort_message,
} from './efforts.js'
import type { EffortOffer } from './efforts.js'
import { connect_mcp_servers, gated_mcp_tools, MCP_CAPABILITIES, NO_MCP } from './mcp_servers.js'
import type { McpConnections, McpWarning } from './mcp_servers.js'
import {
  MODEL_CONFIG_ID,
  model_offer,
  model_options,
  offers_model,
  session_model_offer,
  start_model,
  unknown_model_message,
} from './models.js'
import type { ModelOffer } from './models.js'
import { config_options, MODE_CONFIG_ID, mode_offer, mode_state, session_modes, unknown_mode_message } from './modes.js'
import type { ModeOffer, SessionModes } from './modes.js'
import { cancel_turn, prompt_turn, session_window } from './prompt_turn.js'
import type { SessionRecord } from './prompt_turn.js'
import { load_acp_sdk } from './sdk_loader.js'
import { session_page } from './session_list.js'
import { require_absolute, resolve_roots } from './tools/containment.js'
import type {
  AcpAuth,
  AcpHistoryEntry,
  AcpMode,
  AcpSession,
  AcpSessionStore,
  AcpSessionSummary,
  AcpStoredSession,
  ServeAcpConfig,
} from './types.js'
import { create_session_usage, usage_update } from './usage.js'
import type { SessionUsage } from './usage.js'

type AcpSdk = Awaited<ReturnType<typeof load_acp_sdk>>

/**
 * A session as the agent holds it: what a turn needs, its mode, its model,
 * its effort, its MCP servers as the client sent them and as connected, the warnings
 * about them the client hasn't been shown, how many of its turns the store
 * keeps (null for a session whose turns aren't kept), the latest save,
 * which the next save waits on so two never write at once, the latest
 * change that builds the flow again, which the next one waits on, and the
 * prompts that haven't answered yet, each done once its turn is saved. A
 * deleted session saves nothing more.
 */
type AgentSession<i, o> = SessionRecord<i, o> & {
  readonly modes: SessionModes
  readonly model: { id: string | undefined }
  readonly effort: { id: string | undefined }
  mcp: McpConnections
  mcp_servers: ReadonlyArray<McpServer>
  /** Hands the session's flow builder another set of connections' tools. */
  readonly use_mcp: (connections: McpConnections) => void
  /** Puts the session, its tools included, in other directories beside its cwd. */
  readonly use_directories: (additional_directories: ReadonlyArray<string>, roots: ReadonlyArray<string>) => void
  readonly notices: McpWarning[]
  turns: number | null
  saving: Promise<void>
  changing: Promise<void>
  readonly prompts: Set<Promise<void>>
  deleted: boolean
  readonly closers: CloseHooks
  /** Set as the session starts to close, after which it sends the client no request. */
  readonly life: { closed: boolean }
}

/**
 * The functions a session's flow builder registered to run as it closes.
 */
type CloseHooks = {
  /** Registers `fn`, or runs it at once for a session that has closed. */
  readonly add: (fn: () => void | Promise<void>) => void
  /** Runs every function registered so far, each once, in order. */
  readonly run: () => Promise<void>
}

/**
 * What `acp_agent_with_drain` builds: the app, and a promise that settles
 * once the app's connection has closed and every session it held has
 * closed with it, close hooks included.
 */
type DrainingAgent = {
  readonly app: AgentApp
  readonly drained: Promise<void>
}

/**
 * What a session starts from: its workspace, the MCP servers the client
 * sent for it, and for a stored one, where it left off.
 */
type SessionStart = {
  readonly id: string
  readonly cwd: string
  readonly additional_directories: ReadonlyArray<string>
  readonly mcp_servers: ReadonlyArray<McpServer>
  readonly stored?: AcpStoredSession | undefined
}

/** What a load or a resume asks for, once its directories are checked. */
type ReopenRequest = {
  readonly sessionId: string
  readonly cwd: string
  readonly additional_directories: ReadonlyArray<string>
  readonly mcp_servers: ReadonlyArray<McpServer> | undefined
}

/** The id of the login every client is offered, which `authenticate` takes. */
const LOGIN_METHOD = 'login'

/** The id of the login a client runs in a terminal. */
const TERMINAL_LOGIN_METHOD = 'terminal-login'

const ONE_CONNECTION =
  'acp_agent: this app already serves a connection; build an app for each connection, as serve_acp does'

/**
 * Turn a failure inside a handler into a JSON-RPC error that carries its
 * message. The SDK reports a plain thrown `Error` as a bare "Internal error",
 * which tells the user in the client nothing about what went wrong.
 */
function internal_error(sdk: AcpSdk, err: unknown): Error {
  return sdk.RequestError.internalError(undefined, message_of(err))
}

/**
 * The error for a request that names a session the agent doesn't hold:
 * -32002 with the id as `data.sessionId`, as the protocol asks. It's built
 * here because the SDK's own helper for it is newer than the oldest SDK the
 * peer range takes.
 */
function unknown_session(sdk: AcpSdk, sessionId: string): Error {
  return new sdk.RequestError(-32002, 'Resource not found', { sessionId })
}

/**
 * The error that tells a client the user has to log in first, which it
 * answers by offering the agent's login methods.
 */
function login_required(sdk: AcpSdk, auth: AcpAuth): Error {
  return new sdk.RequestError(-32000, `Authentication required: ${auth.instructions}`)
}

/**
 * The error for a load or a resume that names a session with another cwd
 * than the one it started in, which the protocol has the client send.
 */
function other_cwd(sdk: AcpSdk, method: string, sessionId: string, started_in: string, cwd: string): Error {
  return sdk.RequestError.invalidParams(
    { sessionId, cwd },
    `session ${sessionId} started in ${started_in}; send that cwd with ${method}`,
  )
}

/**
 * The login methods an agent offers a client. Every client gets the one
 * the agent checks by itself, which is what the ACP registry looks for,
 * and a client that can run a terminal login also gets that one.
 */
function auth_methods(auth: AcpAuth | undefined, capabilities: ClientCapabilities): AuthMethod[] {
  if (auth === undefined) return []
  const shown = { name: auth.name, ...(auth.description === undefined ? {} : { description: auth.description }) }
  const agent_login: AuthMethod = { id: LOGIN_METHOD, ...shown }
  if (auth.terminal_args === undefined || capabilities.auth?.terminal !== true) return [agent_login]
  return [agent_login, { type: 'terminal', id: TERMINAL_LOGIN_METHOD, ...shown, args: [...auth.terminal_args] }]
}

/**
 * Hold a session's close hooks. `run` takes each function off the list
 * before it calls it, so none runs twice however often a close is asked
 * for, and one registered while the others run joins the end of the line.
 * A function that throws is reported on stderr, since a close has no
 * request left to fail, and the next one runs. Once `run` has finished, the
 * session is closed for good, so a function registered after that runs at
 * once instead of waiting on a close that already happened.
 */
function close_hooks(session_id: string): CloseHooks {
  const waiting: Array<() => void | Promise<void>> = []
  let closed = false
  const call = async (fn: () => void | Promise<void>): Promise<void> => {
    try {
      await fn()
    } catch (err: unknown) {
      process.stderr.write(
        `fascicle/acp: an on_close function of session ${session_id} failed: ${message_of(err)}; the session closed anyway\n`,
      )
    }
  }
  return {
    add: (fn) => {
      if (closed) void call(fn)
      else waiting.push(fn)
    },
    run: async () => {
      for (let fn = waiting.shift(); fn !== undefined; fn = waiting.shift()) await call(fn)
      closed = true
    },
  }
}

/**
 * The error that refuses a session whose connection closed before the
 * session had opened.
 */
function closed_while_opening(session_id: string): Error {
  // Stryker disable next-line StringLiteral: the refusal answers a request whose connection has closed, so no client is left to read its message.
  return new Error(`the connection closed while session ${session_id} was opening`)
}

/**
 * Whether two lists of MCP servers are the same list, entry for entry.
 */
function same_servers(a: ReadonlyArray<McpServer>, b: ReadonlyArray<McpServer>): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * A function that sends one update to the client for one session.
 */
function sender(sdk: AcpSdk, client: AgentContext, sessionId: string): (update: SessionUpdate) => Promise<void> {
  return (update) => client.notify(sdk.methods.client.session.update, { sessionId, update })
}

/**
 * A function that asks the client to approve one tool call. The SDK
 * withdraws the request with `$/cancel_request` once `cancel` fires, which
 * is the turn's abort, so a cancelled turn takes its prompt down with it.
 */
function permission_asker(sdk: AcpSdk, client: AgentContext): PermissionAsker {
  return (request, cancel) =>
    client.request(sdk.methods.client.session.requestPermission, request, { cancellationSignal: cancel })
}

/**
 * A function that sends the client any one request, by its method. The SDK
 * withdraws it with `$/cancel_request` once `cancel` fires.
 */
function client_requester(client: AgentContext): ClientRequester {
  return (method, params, cancel) => client.request(method, params, { cancellationSignal: cancel })
}

/**
 * The model a client asked for, or an invalid-params error naming the
 * models the agent offers.
 */
function requested_model(sdk: AcpSdk, offer: ModelOffer, id: unknown): string {
  if (offers_model(offer, id)) return id
  throw sdk.RequestError.invalidParams({ value: id }, unknown_model_message(id, offer))
}

/**
 * The effort a client asked for, or an invalid-params error naming the
 * efforts the agent offers.
 */
function requested_effort(sdk: AcpSdk, offer: EffortOffer, id: unknown): string {
  if (offers_effort(offer, id)) return id
  throw sdk.RequestError.invalidParams({ value: id }, unknown_effort_message(id, offer))
}

/**
 * The refusal for a config option id the session doesn't have, naming every
 * option it does have, in the order the session lists them.
 */
function unknown_option_message(id: string, options: ReadonlyArray<SessionConfigOption>): string {
  const ids = options.map((option) => option.id)
  const last = ids.pop()
  const known = ids.length === 0 ? `the only one is ${String(last)}` : `the options are ${ids.join(', ')} and ${String(last)}`
  return `unknown config option ${id}; ${known}`
}

/**
 * The mode a client asked for, or an invalid-params error naming the modes
 * the agent offers, for a mode it doesn't know and one it leaves out alike.
 * `field` is the param the id arrived in, for the error's data.
 */
function requested_mode(
  sdk: AcpSdk,
  offer: ModeOffer,
  modes: SessionModes,
  id: unknown,
  field: 'modeId' | 'value',
): AcpMode {
  if (modes.offers(id)) return id
  throw sdk.RequestError.invalidParams({ [field]: id }, unknown_mode_message(id, offer))
}

/**
 * Whether the agent takes additional directories past `cwd`. An agent whose
 * config sets `additional_directories: false` works in `cwd` alone, and one
 * that sets `workspace: false` works on no files at all.
 */
function takes_directories(config: {
  readonly additional_directories?: boolean | undefined
  readonly workspace?: boolean | undefined
}): boolean {
  return config.additional_directories !== false && config.workspace !== false
}

/**
 * The additional directories a client sent with a session request, or, from
 * an agent that takes none, an invalid-params error refusing them. Every
 * session request that carries `additionalDirectories` goes through this
 * check before its roots resolve, so each one refuses them the same way.
 * The protocol reads an empty list as none, so an empty list passes.
 */
function requested_directories(
  sdk: AcpSdk,
  config: { readonly additional_directories?: boolean | undefined; readonly workspace?: boolean | undefined },
  method: string,
  directories: ReadonlyArray<string> = [],
): ReadonlyArray<string> {
  if (takes_directories(config) || directories.length === 0) return directories
  const reason = config.workspace === false ? 'works on no files' : 'works in cwd alone'
  throw sdk.RequestError.invalidParams(
    { additionalDirectories: directories },
    `this agent ${reason} and takes no additional directories; send ${method} without additionalDirectories`,
  )
}

/**
 * The real paths a session's containment checks compare against: `cwd`,
 * then each additional directory. An agent that works on no files resolves
 * no root, so a cwd that exists only where the editor runs doesn't refuse
 * the session. Its cwd still has to be absolute, since a stdio MCP server
 * starts there.
 */
async function session_roots(
  config: { readonly workspace?: boolean | undefined },
  cwd: string,
  additional_directories: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> {
  if (config.workspace !== false) return resolve_roots([cwd, ...additional_directories])
  require_absolute(cwd)
  return []
}

/**
 * How many of a session's turns the store keeps as the session opens, or
 * null for a session whose turns aren't kept. Turns are kept from a
 * session's first one or not at all, so a session stored without them goes
 * on replaying its history's text.
 */
function turns_kept(store: AcpSessionStore | undefined, stored: AcpStoredSession | undefined): number | null {
  if (store?.save_turn === undefined || store.load_turns === undefined) return null
  return stored === undefined ? 0 : (stored.turns ?? null)
}

/**
 * A session's state as the store keeps it, copied, so a turn that runs while
 * the save is writing can't change what it writes. Its count of turns isn't
 * here, since the save adds it once it has written them.
 */
function stored_session<i, o>(record: AgentSession<i, o>): AcpStoredSession {
  return {
    id: record.session.id,
    cwd: record.session.cwd,
    additional_directories: [...record.session.additional_directories],
    mode: record.modes.current(),
    model: record.model.id,
    effort: record.effort.id,
    title: record.title,
    updated_at: new Date().toISOString(),
    history: structuredClone(record.history),
    usage: { ...record.usage },
  }
}

/**
 * Save a session after the save before it: first each turn the store hasn't
 * been handed, for a store that keeps turns, then the session, whose count
 * of turns then reaches them. A turn leaves `unsaved_turns` and joins the
 * count only once it's written, so a turn whose write failed goes with the
 * next save instead of leaving a hole in the thread. A session with no
 * history yet isn't saved, so a thread the user never wrote in doesn't fill
 * the list, and neither is a deleted one. A failed save is reported on
 * stderr rather than failing the turn the user already watched finish, and
 * it leaves the session as it was in the store.
 */
function save_session<i, o>(config: ServeAcpConfig<i, o>, record: AgentSession<i, o>): Promise<void> {
  const store = config.session_store
  if (store === undefined || record.deleted || record.history.length === 0) {
    record.unsaved_turns.length = 0
    return Promise.resolve()
  }
  const { save_turn } = store
  const snapshot = stored_session(record)
  const report = (err: unknown): void => {
    process.stderr.write(`fascicle/acp: couldn't save session ${snapshot.id}: ${message_of(err)}\n`)
  }
  if (record.turns === null || save_turn === undefined) {
    record.unsaved_turns.length = 0
    record.saving = record.saving.then(() => store.save(snapshot)).catch(report)
    return record.saving
  }
  // The history is copied now and names the turns that go with it, by the
  // number the last of them will have, so a turn that ends while this save
  // waits its place isn't written by it.
  const through = record.turns + record.unsaved_turns.length
  record.saving = record.saving
    .then(async () => {
      // The saves ahead of this one have written their turns by now, and
      // the count says how many of this one's turns they took with them.
      const first = record.turns ?? 0
      const unsaved = record.unsaved_turns.slice(0, through - first)
      await Promise.all(unsaved.map((updates, offset) => save_turn(snapshot.id, first + offset, updates)))
      record.unsaved_turns.splice(0, unsaved.length)
      record.turns = first + unsaved.length
      return store.save({ ...snapshot, turns: record.turns })
    })
    .catch(report)
  return record.saving
}

/**
 * A history entry as the update that shows it again in a loaded thread.
 */
function replayed(entry: AcpHistoryEntry): SessionUpdate {
  const content = { type: 'text' as const, text: entry.text }
  return entry.role === 'user'
    ? { sessionUpdate: 'user_message_chunk', content }
    : { sessionUpdate: 'agent_message_chunk', content }
}

/**
 * A stored session as `session/list` reports one.
 */
function session_info(summary: AcpSessionSummary): SessionInfo {
  return {
    sessionId: summary.id,
    cwd: summary.cwd,
    updatedAt: summary.updated_at,
    ...(summary.additional_directories.length > 0 ? { additionalDirectories: [...summary.additional_directories] } : {}),
    ...(summary.title !== null && summary.title !== '' ? { title: summary.title } : {}),
  }
}

/**
 * Build the ACP agent app that answers each prompt turn by running the
 * config's flow, with its handlers registered and not yet connected.
 *
 * An app serves one connection for its life, since its sessions and the
 * client's capabilities aren't scoped to a connection. A second `connect`
 * throws, and so, for a server that routes a second client to the same app
 * and runs `initialize` before any connect hook, does a second `initialize`,
 * before it can overwrite the first client's capabilities.
 */
export async function acp_agent<i, o>(config: ServeAcpConfig<i, o>): Promise<AgentApp> {
  const { app } = await acp_agent_with_drain(config)
  return app
}

/**
 * Build the app `acp_agent` returns, with a promise that settles once the
 * app's connection has closed and every session has closed after it: the
 * ones the connection held, any still closing from a `session/close`, and
 * any that were still opening. `serve_streams` waits on it before it
 * disposes the engine, so a close hook isn't cut off by the process
 * ending. It never settles for an app that was never connected.
 */
export async function acp_agent_with_drain<i, o>(config: ServeAcpConfig<i, o>): Promise<DrainingAgent> {
  // A bad config fails here, before the SDK loads, so the error names it.
  const offer = mode_offer(config)
  const shared_models = model_offer(config)
  const efforts = effort_offer(config)
  const sdk = await load_acp_sdk()
  const sessions = new Map<string, AgentSession<i, o>>()
  // The stored sessions being opened, so a second request for one waits
  // for the first instead of opening it again.
  const opening = new Map<string, Promise<AgentSession<i, o>>>()
  // The sessions being closed or deleted, so a request that opens one from
  // the store waits for that to finish. The session has left `sessions` by
  // then, and an open that didn't wait would build a second one beside it,
  // whose child the first one's close hooks could go on to stop, or bring
  // back one whose files a delete was about to remove.
  const closing = new Map<string, Promise<void>>()
  const in_flight_for = (sessionId: string): Promise<unknown> | undefined => opening.get(sessionId) ?? closing.get(sessionId)
  const store = config.session_store
  const identity = { name: config.name, version: config.version ?? '0.0.0' }
  let client_capabilities: ClientCapabilities = {}
  let connected = false
  let initialized = false
  // Set once the connection has closed, so a session still opening then
  // closes as soon as it has opened instead of outliving the connection.
  let disconnected = false
  // Every open and every close in flight, which is what the drain waits on.
  const settling = new Set<Promise<void>>()
  const tracked = <T>(work: Promise<T>): Promise<T> => {
    const done = work.then(
      () => {},
      () => {},
    )
    settling.add(done)
    void done.then(() => settling.delete(done))
    return work
  }
  const drained = Promise.withResolvers<void>()
  const { auth } = config
  const session_of = (sessionId: string): AgentSession<i, o> => {
    const record = sessions.get(sessionId)
    if (record !== undefined) return record
    throw unknown_session(sdk, sessionId)
  }
  // A session that can't run shouldn't look started or restored, so each
  // request that opens one asks the login first.
  const require_login = async (): Promise<void> => {
    if (auth === undefined) return
    const ready = await Promise.resolve()
      .then(() => auth.ready())
      .catch((err: unknown) => {
        throw internal_error(sdk, err)
      })
    if (!ready) throw login_required(sdk, auth)
  }
  const connect = (servers: ReadonlyArray<McpServer>, cwd: string): Promise<McpConnections> =>
    config.mcp_servers === true
      ? connect_mcp_servers(servers, cwd, identity).catch((err: unknown) => {
          throw internal_error(sdk, err)
        })
      : Promise.resolve(NO_MCP)
  // A notice is a live message that only a client that asked for notices
  // may be sent. The warnings already went to stderr for every other one.
  const send_notices = async (client: AgentContext, record: AgentSession<i, o>): Promise<void> => {
    const warnings = record.notices.splice(0)
    if (client_capabilities.session?.notices === undefined || client_capabilities.session.notices === null) return
    const send = sender(sdk, client, record.session.id)
    // A notice is fire-and-forget, so one that can't be sent is dropped
    // instead of failing the request it rode in on.
    await Promise.all(
      warnings.map(({ title, description }) =>
        send({ sessionUpdate: 'notice', severity: 'warning', title, description }).catch(() => {}),
      ),
    )
  }
  // The options after the mode, in the order every list reports them: the
  // model, then the effort. Each answer and the update a mode switch sends
  // both build their list from this, so a client sees one order.
  const options_after_mode = (
    models: ModelOffer | undefined,
    model: string | undefined,
    effort: string | undefined,
  ): SessionConfigOption[] => [
    ...model_options(models, model),
    ...effort_options(efforts, effort),
  ]
  // Every option a session has, the mode first, as each answer reports them.
  const options_of = (record: AgentSession<i, o>): SessionConfigOption[] => [
    ...config_options(offer, record.modes.current()),
    ...options_after_mode(record.models, record.model.id, record.effort.id),
  ]
  const build_flow = async (session: AcpSession) => (typeof config.flow === 'function' ? config.flow(session) : config.flow)
  const resolved_roots = (cwd: string, additional_directories: ReadonlyArray<string>): Promise<ReadonlyArray<string>> =>
    session_roots(config, cwd, additional_directories).catch((err: unknown) => {
      throw sdk.RequestError.invalidParams({ cwd, additionalDirectories: additional_directories }, message_of(err))
    })
  // The roots resolve once, here, so every containment check compares
  // against the same real paths until a load sends other directories, and so
  // do the session's models, when the config's `models` is a function. The
  // MCP servers connect before the flow is built, since the builder hands
  // their tools to the model, and close again when the builder throws.
  const open_session = (client: AgentContext, start: SessionStart): Promise<AgentSession<i, o>> =>
    tracked(open_untracked(client, start))
  const open_untracked = async (client: AgentContext, start: SessionStart): Promise<AgentSession<i, o>> => {
    const { id, cwd, additional_directories, stored } = start
    // The request waited on the login or the store before it got here, and
    // the drain doesn't wait on those, so an open that starts after the
    // connection closed is refused before it connects or builds anything.
    if (disconnected) throw internal_error(sdk, closed_while_opening(id))
    const workspace = { additional_directories, roots: await resolved_roots(cwd, additional_directories) }
    // The session's models are read before anything opens, so a list that
    // refuses the session leaves no MCP server connected.
    const models = await session_model_offer(config, shared_models, { id, cwd }).catch((err: unknown) => {
      throw internal_error(sdk, err)
    })
    const model = { id: start_model(models, stored?.model) }
    const effort = { id: start_effort(efforts, stored?.effort) }
    const modes = session_modes(offer, sender(sdk, client, id), stored?.mode, () =>
      options_after_mode(models, model.id, effort.id),
    )
    const cards = create_card_sync()
    const approver = session_approver({ modes, cards, ask: permission_asker(sdk, client) })
    const closers = close_hooks(id)
    // Stryker disable next-line ObjectLiteral: a missing `closed` reads as false until the close sets it, so an empty object behaves the same.
    const life = { closed: false }
    const in_flight: SessionRecord<i, o>['in_flight'] = { cancel: null }
    const mcp = await connect(start.mcp_servers, cwd)
    // The flow builder reads the tools off the session each time it runs, so
    // a session handed another list of servers builds its next flow on them.
    const tools = { gated: gated_mcp_tools(mcp.tools, () => session) }
    const session: AcpSession = {
      id,
      cwd,
      get additional_directories() {
        return workspace.additional_directories
      },
      get roots() {
        return workspace.roots
      },
      client_capabilities,
      mode: modes.current,
      model: () => model.id,
      effort: () => effort.id,
      get mcp_tools() {
        return tools.gated
      },
      approve: (request) => approver(session, request),
      on_close: closers.add,
      request: session_requester({
        session_id: id,
        cards,
        send: client_requester(client),
        turn_cancel: () => in_flight.cancel,
        closed: () => life.closed,
      }),
    }
    const usage: SessionUsage = stored === undefined ? create_session_usage() : { ...stored.usage }
    try {
      const record: AgentSession<i, o> = {
        session,
        flow: await build_flow(session),
        models,
        history: structuredClone([...(stored?.history ?? [])]),
        cards,
        usage,
        last_turn: null,
        in_flight,
        title: stored?.title ?? null,
        unsaved_turns: [],
        modes,
        model,
        effort,
        mcp,
        mcp_servers: start.mcp_servers,
        use_mcp: (connections) => {
          tools.gated = gated_mcp_tools(connections.tools, () => session)
        },
        use_directories: (directories, roots) => {
          workspace.additional_directories = directories
          workspace.roots = roots
        },
        notices: [...mcp.warnings],
        turns: turns_kept(store, stored),
        saving: Promise.resolve(),
        changing: Promise.resolve(),
        prompts: new Set(),
        deleted: false,
        closers,
        life,
      }
      // A connection that closed while the builder ran closed only the
      // sessions it held then, so this one is refused, and closes below.
      if (disconnected) throw closed_while_opening(id)
      sessions.set(id, record)
      return record
    } catch (err: unknown) {
      // Whatever the builder registered before it threw runs now, since the
      // session never joins the agent's sessions and nothing else closes it.
      life.closed = true
      await closers.run()
      await mcp.close()
      throw internal_error(sdk, err)
    }
  }
  // A change that builds a live session's flow again waits for the one before
  // it. A server can take its time to connect, and so can a builder, so of two
  // changes made at once the earlier could end last, and leave its flow in
  // place under the model or the servers of the later one.
  const in_turn = (record: AgentSession<i, o>, change: () => Promise<void>): Promise<void> => {
    const changed = record.changing.then(change)
    record.changing = changed.catch(() => {})
    return changed
  }
  // A live session handed another list of MCP servers connects to the new
  // list and builds its flow again, as a model switch does, so its next turn
  // has the new tools. The old connections close once the turn in flight has
  // settled, since its flow still calls them. A builder that throws leaves
  // the session on the servers it had.
  const switch_servers = async (record: AgentSession<i, o>, servers: ReadonlyArray<McpServer>): Promise<void> => {
    if (config.mcp_servers !== true || same_servers(record.mcp_servers, servers)) return
    const previous = record.mcp
    const next = await connect(servers, record.session.cwd)
    record.use_mcp(next)
    // A session that closed while the new servers connected, or while the
    // flow was built on them, has closed the servers it held then, so the new
    // ones close here instead of staying connected with no session to close
    // them.
    const still_open = (): void => {
      if (record.life.closed) throw new Error(`session ${record.session.id} closed while its MCP servers were being switched`)
    }
    try {
      still_open()
      record.flow = await build_flow(record.session)
      still_open()
    } catch (err: unknown) {
      record.use_mcp(previous)
      await next.close()
      throw internal_error(sdk, err)
    }
    record.mcp = next
    record.mcp_servers = servers
    record.notices.push(...next.warnings)
    void Promise.resolve(record.last_turn?.settled).then(() => previous.close())
  }
  // A live session handed other additional directories works in those from
  // here on, a tool call of the turn in flight included, so one the client
  // took away is out of reach at once. Its flow is built again, since the
  // builder can have named the directories to the model. A builder that
  // throws leaves the session in the ones it had.
  const switch_directories = async (record: AgentSession<i, o>, directories: ReadonlyArray<string>): Promise<void> => {
    const { cwd, additional_directories, roots } = record.session
    if (JSON.stringify(additional_directories) === JSON.stringify(directories)) return
    record.use_directories(directories, await resolved_roots(cwd, directories))
    try {
      record.flow = await build_flow(record.session)
    } catch (err: unknown) {
      record.use_directories(additional_directories, roots)
      throw internal_error(sdk, err)
    }
  }
  // A stored session is opened from the store with the cwd it started in,
  // which the client must send. The directories the request sends replace
  // the stored ones, and a request that sends none keeps them, unless the
  // agent takes no additional directories.
  const restore = async (
    client: AgentContext,
    method: 'session/load' | 'session/resume',
    request: ReopenRequest,
    session_store: AcpSessionStore,
  ): Promise<AgentSession<i, o>> => {
    const { sessionId, cwd } = request
    // The login is asked here, so that a load counts as opening from the
    // moment it arrives, and a close that comes behind it finds it.
    await require_login()
    const stored = await session_store.load(sessionId).catch((err: unknown) => {
      throw internal_error(sdk, err)
    })
    if (stored === undefined) throw unknown_session(sdk, sessionId)
    if (stored.cwd !== cwd) throw other_cwd(sdk, method, sessionId, stored.cwd, cwd)
    const kept = takes_directories(config) ? stored.additional_directories : []
    return open_session(client, {
      id: sessionId,
      cwd,
      additional_directories: request.additional_directories.length > 0 ? request.additional_directories : kept,
      mcp_servers: request.mcp_servers ?? [],
      stored,
    })
  }
  // A session this connection already holds is picked up as it is, on the
  // servers and in the directories the request sends, and a stored one is
  // opened from the store, once: a second request for it that arrives
  // meanwhile waits and picks up the session the first one opened.
  const reopen = async (
    client: AgentContext,
    method: 'session/load' | 'session/resume',
    params: {
      sessionId: string
      cwd: string
      additionalDirectories?: ReadonlyArray<string> | undefined
      mcpServers?: ReadonlyArray<McpServer> | undefined
    },
  ): Promise<AgentSession<i, o>> => {
    if (store === undefined) throw sdk.RequestError.methodNotFound(method)
    const { sessionId, cwd } = params
    const additional_directories = requested_directories(sdk, config, method, params.additionalDirectories)
    for (let pending = in_flight_for(sessionId); pending !== undefined; pending = in_flight_for(sessionId)) {
      await pending.catch(() => {})
    }
    const live = sessions.get(sessionId)
    if (live === undefined) {
      const request = { sessionId, cwd, additional_directories, mcp_servers: params.mcpServers }
      const opened = restore(client, method, request, store).finally(() => opening.delete(sessionId))
      opening.set(sessionId, opened)
      return opened
    }
    await require_login()
    // A close or a delete that came while the login was asked has been answered.
    if (live.life.closed) throw unknown_session(sdk, sessionId)
    if (live.session.cwd !== cwd) throw other_cwd(sdk, method, sessionId, live.session.cwd, cwd)
    const { mcpServers } = params
    if (mcpServers !== undefined) await in_turn(live, () => switch_servers(live, mcpServers))
    if (additional_directories.length > 0) await in_turn(live, () => switch_directories(live, additional_directories))
    return live
  }
  // A loaded thread is shown again from the turns the store kept, each as
  // the client saw it. A session whose turns weren't kept shows its
  // history's text, without its tool cards.
  const replay = async (client: AgentContext, record: AgentSession<i, o>): Promise<void> => {
    await record.saving
    const kept =
      record.turns !== null && record.turns > 0 && store?.load_turns !== undefined
        ? await store.load_turns(record.session.id, record.turns).catch((err: unknown) => {
            throw internal_error(sdk, err)
          })
        : undefined
    const send = sender(sdk, client, record.session.id)
    // A store that kept none of the turns it was handed still has the
    // history, so the thread shows its text instead of nothing.
    const turns = kept === undefined || kept.length === 0 ? record.history.map(replayed) : kept.flat()
    for (const update of turns) await send(update)
  }
  // A reopened thread shows its title and its usage again, which the client
  // can't keep for an agent that restarted, and the answer carries its mode
  // and its model. A host that keeps a running cost takes the usage sent
  // here as where the session stood, so its next turn isn't charged with
  // the whole total.
  const reopened = async (client: AgentContext, record: AgentSession<i, o>) => {
    await send_notices(client, record)
    const send = sender(sdk, client, record.session.id)
    if (record.title !== null && record.title !== '') await send({ sessionUpdate: 'session_info_update', title: record.title })
    const window = session_window(config, record)
    if (window !== undefined && (record.usage.context_tokens > 0 || record.usage.priced)) {
      await send(usage_update(record.usage, window))
    }
    return { modes: mode_state(offer, record.modes.current()), configOptions: options_of(record) }
  }
  // The flow is built again for the new model before the pick takes, so a
  // builder that throws leaves the session on the model it had. A turn in
  // flight keeps the flow it started with.
  const switch_model = async (record: AgentSession<i, o>, next: string): Promise<void> => {
    const previous = record.model.id
    record.model.id = next
    try {
      record.flow = await build_flow(record.session)
    } catch (err: unknown) {
      record.model.id = previous
      throw internal_error(sdk, err)
    }
  }
  // A pick can end after its session has closed, by which time the session
  // may be deleted, or open again from the store with newer turns. Saving it
  // then would bring back the one and write over the other, so only a
  // session that's still open keeps its pick.
  const save_pick = async (record: AgentSession<i, o>): Promise<void> => {
    if (!record.life.closed) await save_session(config, record)
  }
  // Closing cancels the session's turn as session/cancel does, and waits for
  // its run to settle before the close hooks run and the MCP servers close,
  // so no tool call is left talking to a server and no hook stops something
  // the turn still uses. It waits for the cancelled turn's save too, so a
  // load sent as soon as the close answers finds that turn in the store.
  // The session leaves memory, and the store keeps it.
  const shut_down = (record: AgentSession<i, o>): Promise<void> => {
    sessions.delete(record.session.id)
    record.life.closed = true
    cancel_turn(record)
    return tracked(
      (async () => {
        await record.last_turn?.settled
        await Promise.all(record.prompts)
        await record.saving
        await record.closers.run()
        await record.mcp.close()
      })(),
    )
  }
  // A load or a resume that arrives before the close has finished waits on
  // `closing`.
  const close_session = (record: AgentSession<i, o>): Promise<void> => {
    const { id } = record.session
    const closed = shut_down(record).finally(() => closing.delete(id))
    closing.set(id, closed)
    return closed
  }
  // Once the connection has closed, every session it holds closes, and the
  // drain settles when those closes, and any open or close that was already
  // under way, have finished. An open that finishes meanwhile closes its
  // own session, which is one more thing in flight, so the wait goes round
  // until nothing is.
  const drain = async (): Promise<void> => {
    disconnected = true
    for (const record of sessions.values()) void close_session(record)
    while (settling.size > 0) await Promise.all(settling)
    drained.resolve()
  }
  const app = sdk
    .agent()
    .onConnect((connection) => {
      if (connected) throw new Error(ONE_CONNECTION)
      connected = true
      // The SDK aborts every request in flight as the connection closes,
      // which ends each turn, and then every session closes, so a stdio MCP
      // server doesn't outlive the editor that sent it.
      void connection.closed.then(drain)
    })
    .onRequest('initialize', (ctx) => {
      if (initialized) throw sdk.RequestError.invalidRequest(undefined, ONE_CONNECTION)
      initialized = true
      client_capabilities = ctx.params.clientCapabilities ?? {}
      return {
        protocolVersion: sdk.PROTOCOL_VERSION,
        agentInfo: identity,
        // Embedded context lets a file the user @-mentions arrive with its
        // text, rather than as a bare URI the flow has no way to read. The
        // agent advertises additional directories, which let a client widen
        // the workspace past `cwd`, unless the config sets
        // `additional_directories: false` or `workspace: false`.
        agentCapabilities: {
          loadSession: store !== undefined,
          promptCapabilities: { embeddedContext: true },
          ...(config.mcp_servers === true ? { mcpCapabilities: MCP_CAPABILITIES } : {}),
          sessionCapabilities: {
            close: {},
            ...(takes_directories(config) ? { additionalDirectories: {} } : {}),
            ...(store === undefined ? {} : { list: {}, resume: {} }),
            ...(store?.delete === undefined ? {} : { delete: {} }),
          },
          ...(auth?.logout === undefined ? {} : { auth: { logout: {} } }),
        },
        // Without an `auth`, providers authenticate with what the launched
        // process can see, and the agent offers no method, since a client
        // can't act on a login the agent has no way to check.
        authMethods: auth_methods(auth, client_capabilities),
      }
    })
    .onRequest('authenticate', async (ctx) => {
      if (auth === undefined) return {}
      const { methodId } = ctx.params
      if (methodId !== LOGIN_METHOD) {
        throw sdk.RequestError.invalidParams({ methodId }, `unknown login method ${JSON.stringify(methodId)}; the method is ${LOGIN_METHOD}`)
      }
      await require_login()
      return {}
    })
    .onRequest('logout', async () => {
      if (auth?.logout === undefined) throw sdk.RequestError.methodNotFound('logout')
      await auth.logout().catch((err: unknown) => {
        throw internal_error(sdk, err)
      })
      return {}
    })
    .onRequest('session/new', async (ctx) => {
      await require_login()
      // `mcpServers` is ignored unless the config sets `mcp_servers`.
      const { cwd, mcpServers } = ctx.params
      const additional_directories = requested_directories(sdk, config, 'session/new', ctx.params.additionalDirectories)
      const record = await open_session(ctx.client, { id: randomUUID(), cwd, additional_directories, mcp_servers: mcpServers })
      return {
        sessionId: record.session.id,
        modes: mode_state(offer, record.modes.current()),
        configOptions: options_of(record),
      }
    })
    .onRequest('session/load', async (ctx) => {
      const record = await reopen(ctx.client, 'session/load', ctx.params)
      await replay(ctx.client, record)
      return reopened(ctx.client, record)
    })
    .onRequest('session/resume', async (ctx) => reopened(ctx.client, await reopen(ctx.client, 'session/resume', ctx.params)))
    .onRequest('session/list', async (ctx): Promise<ListSessionsResponse> => {
      if (store === undefined) throw sdk.RequestError.methodNotFound('session/list')
      const { cwd, cursor } = ctx.params
      const summaries = await store.list().catch((err: unknown) => {
        throw internal_error(sdk, err)
      })
      const page = session_page(summaries, cwd, cursor)
      if (page === undefined) {
        throw sdk.RequestError.invalidParams({ cursor }, "that cursor isn't one this agent gave out; send session/list without a cursor to start over")
      }
      return {
        sessions: page.sessions.map(session_info),
        ...(page.next_cursor === undefined ? {} : { nextCursor: page.next_cursor }),
      }
    })
    .onRequest('session/delete', async (ctx) => {
      if (store?.delete === undefined) throw sdk.RequestError.methodNotFound('session/delete')
      const { sessionId } = ctx.params
      // A session that is opening or closing isn't in `sessions`, and it would
      // be saved again after its files had gone: by the turn the close waits
      // for, or by whatever the client does with a session that has opened.
      for (let pending = in_flight_for(sessionId); pending !== undefined; pending = in_flight_for(sessionId)) {
        await pending.catch(() => {})
      }
      // A load that arrives from here on waits until the files have gone.
      const removed = Promise.withResolvers<void>()
      closing.set(sessionId, removed.promise)
      try {
        const live = sessions.get(sessionId)
        if (live !== undefined) {
          // A turn that ends while the session is being deleted would save it
          // back, so the session stops saving before it closes.
          live.deleted = true
          await shut_down(live)
          await live.saving
        }
        await store.delete(sessionId).catch((err: unknown) => {
          throw internal_error(sdk, err)
        })
      } finally {
        closing.delete(sessionId)
        removed.resolve()
      }
      return {}
    })
    .onRequest('session/close', async (ctx) => {
      const { sessionId } = ctx.params
      // A session that is still opening isn't in `sessions`. Answering that
      // there's no such session would leave it to open once its client had
      // let go of it, with MCP servers that nobody closes.
      for (let pending = in_flight_for(sessionId); pending !== undefined; pending = in_flight_for(sessionId)) {
        await pending.catch(() => {})
      }
      await close_session(session_of(sessionId))
      return {}
    })
    .onRequest('session/prompt', async (ctx) => {
      const { sessionId, prompt } = ctx.params
      const record = session_of(sessionId)
      // The prompt joins the session's prompts before anything is awaited,
      // so a close that arrives meanwhile waits for it.
      const saved = Promise.withResolvers<void>()
      record.prompts.add(saved.promise)
      try {
        // A warning about a server left out of a new session waits for the
        // first prompt, since the client didn't know the session's id while
        // the session was being made. The turn sends it, so that a cancel, or
        // a close about to stop the servers the flow would call, finds a turn
        // to cancel while it goes out.
        const warn = (): Promise<void> => send_notices(ctx.client, record)
        return await prompt_turn(config, record, prompt, ctx.signal, sender(sdk, ctx.client, sessionId), warn)
      } catch (err: unknown) {
        throw internal_error(sdk, err)
      } finally {
        await save_session(config, record)
        record.prompts.delete(saved.promise)
        saved.resolve()
      }
    })
    .onRequest('session/set_mode', async (ctx) => {
      const { sessionId, modeId } = ctx.params
      const record = session_of(sessionId)
      await record.modes.switch_to(requested_mode(sdk, offer, record.modes, modeId, 'modeId'))
      await save_pick(record)
      return {}
    })
    .onRequest('session/set_config_option', async (ctx) => {
      const { sessionId, configId, value } = ctx.params
      const record = session_of(sessionId)
      if (configId === MODE_CONFIG_ID) {
        await record.modes.switch_to(requested_mode(sdk, offer, record.modes, value, 'value'))
      } else if (configId === MODEL_CONFIG_ID && record.models !== undefined) {
        const model = requested_model(sdk, record.models, value)
        await in_turn(record, () => switch_model(record, model))
      } else if (configId === EFFORT_CONFIG_ID && efforts !== undefined) {
        // The flow reads the effort as each turn starts, so the pick is
        // kept and nothing is built again.
        record.effort.id = requested_effort(sdk, efforts, value)
      } else {
        throw sdk.RequestError.invalidParams({ configId }, unknown_option_message(configId, options_of(record)))
      }
      await save_pick(record)
      return { configOptions: options_of(record) }
    })
    .onNotification('session/cancel', (ctx) => {
      const record = sessions.get(ctx.params.sessionId)
      if (record !== undefined) cancel_turn(record)
    })
  return { app, drained: drained.promise }
}
