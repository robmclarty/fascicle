/**
 * approve: ask the client before a workspace tool edits a file or runs a
 * command, through `session/request_permission`.
 *
 * The request shows the card the client already draws for the call, and
 * for an edit, the change worked out on disk first, so the user approves
 * the diff itself. That change stays with the call once it's allowed, and
 * the tool makes that change or none, whatever happened to the file since.
 *
 * The request offers Allow, Reject, and an "always" that lives in
 * memory for the session. For an edit, "always" switches the session to
 * Accept edits, as Claude Agent's does, and tells the client both ways so
 * its mode picker follows. An edit is offered one only when the agent
 * offers Accept edits, since that's the mode it switches to. For a
 * command, it covers that exact command line and nothing else, since one
 * flag can turn a listing into a delete (`find . -name '*.ts'` and
 * `find . -delete`). A command with shell control syntax is never covered
 * and never offered one, since anything can follow a `;` or a `|`.
 *
 * Only the session's own workspace tools get the diff and the "always",
 * known by the input their `needs_approval` marked rather than by name. The
 * tools of the MCP servers the client sent ask as a command does, and their
 * "always" covers that one tool for the session, for as long as the server
 * behind it is the one the user was asked about. A tool of a flow's own
 * that shares a name with either gets the plain request, and no grant
 * covers it.
 *
 * A permission check that fails open isn't a check, so anything short of
 * an allow denies the call: a rejection, a `cancelled` outcome, an option
 * the request never offered, and a request that fails for any reason.
 *
 * The engine asks with its raw call id, which can repeat inside a turn,
 * and the turn's consumer can still be sending earlier updates when it
 * asks. So the request waits until the consumer has sent everything the
 * run had recorded by then, the card's opening included, and points at the
 * latest card the client was sent for that raw id. The consumer never
 * waits on an approval, so the wait can't deadlock, and the turn's abort
 * ends it.
 *
 * A request a flow sends the client itself, with `session.request`, takes
 * its place among the turn's updates the same way, and is raced against
 * its signal the same way, so it is built here too.
 */

import { randomUUID } from 'node:crypto'
import type {
  PermissionOption,
  RequestPermissionOutcome,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionUpdate,
  ToolCallUpdate,
} from '@agentclientprotocol/sdk'
import type { TrajectoryEvent, TrajectoryLogger } from '#core'
import type { ToolApprovalRequest } from '#engine'
import { as_record } from '#schema'
import { asks_before } from './modes.js'
import type { SessionModes } from './modes.js'
import { is_mcp_call, mcp_entry } from './mcp_servers.js'
import { input_fields, opening_fields } from './presentation.js'
import { edit_file_change } from './tools/edit_file.js'
import { keep_approved, write_file_change } from './tools/write_file.js'
import type { ShownChange } from './tools/write_file.js'
import type { AcpSession } from './types.js'
import { is_workspace_call } from './workspace_tools.js'

/**
 * What a session's turn tells its approvals: how far the turn's consumer
 * has got, and which card each raw call id opened last.
 *
 * How far is a place in the run rather than a number of events sent.
 * `run.stream` drops its oldest events once a run is thousands ahead of its
 * consumer, as one that records an event for each file of a large repository
 * can be before the client has read a single one. What was dropped is never
 * sent, so an approval that waited for as many events as the run recorded
 * would wait until the turn is cancelled.
 */
export type CardSync = {
  /**
   * Start a turn, forgetting the last one. Returns the logger the turn's
   * run records through, which notes the place of every event `run.stream`
   * queues and passes each one on to `inner`.
   */
  readonly start: (inner: TrajectoryLogger | undefined) => TrajectoryLogger
  /** Note that the consumer has sent every update one event maps to. */
  readonly sent: (event: TrajectoryEvent, updates: ReadonlyArray<SessionUpdate>) => void
  /**
   * Settle once the consumer has got past every event the run had recorded by
   * now, having sent each one that `run.stream` kept for it.
   */
  readonly caught_up: () => Promise<void>
  /** The id of the latest card the client was sent for a raw call id. */
  readonly card_for: (raw_id: string) => string | undefined
}

/** How far one turn's run and its consumer have got, as places in the run counting from 1. */
type TurnProgress = {
  /** The place of the latest event the run recorded. */
  recorded: number
  /** The place of the latest event the consumer sent. */
  sent: number
  /** Settles at the consumer's next event, then gives way to a fresh one. */
  moved: PromiseWithResolvers<void>
  readonly cards: Map<string, string>
  /**
   * The place of each event that hasn't been sent, by the event itself, which
   * is the object the consumer is handed. Nothing here keeps a dropped one.
   */
  readonly events: WeakMap<TrajectoryEvent, number>
  /**
   * The place of each span's start and end that hasn't been sent. The stream
   * makes those events itself, so they're known by their kind and span id.
   */
  readonly spans: Map<string, number>
}

/**
 * Asks the client to approve one tool call, and withdraws the request
 * when `cancel` fires.
 */
export type PermissionAsker = (
  request: RequestPermissionRequest,
  cancel: AbortSignal,
) => Promise<RequestPermissionResponse>

/** What a session's approvals need beside the session itself. */
export type ApproverDeps = {
  readonly modes: SessionModes
  readonly cards: CardSync
  readonly ask: PermissionAsker
}

/** Answers the engine's approval requests for the calls in one session. */
export type SessionApprover = (session: AcpSession, request: ToolApprovalRequest) => Promise<boolean>

/** What an "always" for one call covers, under the name the request offers it by. */
type Grant = { readonly key: string; readonly name: string }

/**
 * How a call that asks is shown and what may cover it: for a write or an
 * edit, how to work out its change without making it, which also makes it
 * an edit that Accept edits covers, and for a command or an MCP call, what
 * a grant for the session covers. A workspace tool's gate goes by name, but
 * only a call the session's own workspace tool marked ever reaches one.
 */
type Gate = {
  readonly change?: (session: AcpSession, input: unknown) => Promise<ShownChange>
  readonly grant?: (request: ToolApprovalRequest, session: AcpSession) => Grant | undefined
}

const GATES: ReadonlyMap<string, Gate> = new Map<string, Gate>([
  ['write_file', { change: write_file_change }],
  ['edit_file', { change: edit_file_change }],
  [
    'run_command',
    {
      grant: (request) => {
        const line = command_key(request.input)
        return line === undefined ? undefined : { key: `command ${line}`, name: `Always allow \`${line}\` this session` }
      },
    },
  ],
])

/**
 * The gate every MCP tool's call goes through: it asks as a command does, and
 * the grant covers the tool on the server it has now. The server's entry is
 * in the key, so the same name on another server asks again, while the tools
 * of a server that stayed as it was keep their grants.
 */
const MCP_GATE: Gate = {
  grant: (request, session) => ({
    key: `tool ${request.tool_name}\0${mcp_entry(session, request.input)}`,
    name: `Always allow ${request.tool_name} this session`,
  }),
}

/**
 * The gate a call goes through: its workspace tool's, the MCP tools' for a
 * call one of the session's MCP tools marked, and none for any other call.
 */
function gate_for(session: AcpSession, request: ToolApprovalRequest): Gate | undefined {
  if (is_workspace_call(session, request.input)) return GATES.get(request.tool_name)
  return is_mcp_call(session, request.input) ? MCP_GATE : undefined
}

/**
 * Shell syntax that runs, chains, or redirects something past the
 * command's own program: `;`, `&`, `|`, `>`, `<`, a backtick, `$(`, and a
 * newline.
 */
const CONTROL_SYNTAX = /[;&|<>`\n]|\$\(/

/** The "always" an approval offers, and what choosing it grants. */
type Always = {
  readonly name: string
  readonly grant: () => Promise<void>
}

const ALLOW_ONCE: PermissionOption = { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }
const REJECT_ONCE: PermissionOption = { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }

/**
 * A fresh count for a turn that has recorded and sent nothing yet.
 */
function fresh_progress(): TurnProgress {
  return {
    recorded: 0,
    sent: 0,
    moved: Promise.withResolvers(),
    cards: new Map(),
    events: new WeakMap(),
    spans: new Map(),
  }
}

/**
 * `inner`, or nothing, with the place of each event it queues noted in
 * `turn`. Without an inner logger, a span gets an id of its own, as the
 * runner's default logger gives one. A logger can give two spans one id, so
 * a place that's still waiting to be sent is never written over.
 */
function noting_logger(inner: TrajectoryLogger | undefined, turn: TurnProgress): TrajectoryLogger {
  const note_span = (key: string): void => {
    turn.recorded += 1
    if (!turn.spans.has(key)) turn.spans.set(key, turn.recorded)
  }
  return {
    record: (event) => {
      inner?.record(event)
      turn.recorded += 1
      turn.events.set(event, turn.recorded)
    },
    start_span: (name, meta) => {
      const id = inner?.start_span(name, meta) ?? `${name}:${randomUUID()}`
      note_span(`span_start ${id}`)
      return id
    },
    end_span: (id, meta) => {
      inner?.end_span(id, meta)
      note_span(`span_end ${id}`)
    },
  }
}

/**
 * The place an event was recorded at, struck off the turn's notes, or 0 for
 * an event the run didn't record, such as the stream's own `events_dropped`.
 */
function take_place(turn: TurnProgress, event: TrajectoryEvent): number {
  const span = `${event.kind} ${String(event.span_id)}`
  const place = turn.events.get(event) ?? turn.spans.get(span) ?? 0
  turn.spans.delete(span)
  return place
}

/**
 * The raw id of the call a `tool_call_start` chunk opens, or `undefined`
 * for any other event.
 */
function started_call(event: TrajectoryEvent): string | undefined {
  if (event.kind !== 'model_chunk') return undefined
  const chunk = as_record(event['chunk'])
  // Stryker disable next-line ConditionalExpression: a non-string id would land under a key no string lookup finds, so the check only narrows the type.
  return chunk?.['kind'] === 'tool_call_start' && typeof chunk['id'] === 'string' ? chunk['id'] : undefined
}

/**
 * Whether an update opens a card.
 */
function opens_card(update: SessionUpdate): update is Extract<SessionUpdate, { sessionUpdate: 'tool_call' }> {
  return update.sessionUpdate === 'tool_call'
}

/**
 * Create the sync between a session's turns and its approvals. Turns in a
 * session never overlap, so one sync serves them all, a turn at a time.
 */
export function create_card_sync(): CardSync {
  let turn = fresh_progress()
  return {
    start: (inner) => {
      turn = fresh_progress()
      return noting_logger(inner, turn)
    },
    sent: (event, updates) => {
      const raw_id = started_call(event)
      const card = updates.find(opens_card)
      // Stryker disable next-line ConditionalExpression: a card noted under no raw id sits where no lookup asks, so the check only narrows the type.
      if (raw_id !== undefined && card !== undefined) turn.cards.set(raw_id, card.toolCallId)
      // One event further, or as far as this one stood when the stream has
      // dropped the ones before it.
      turn.sent = Math.max(turn.sent + 1, take_place(turn, event))
      turn.moved.resolve()
      turn.moved = Promise.withResolvers()
    },
    caught_up: async () => {
      const waiting = turn
      const target = waiting.recorded
      while (waiting.sent < target) await waiting.moved.promise
    },
    card_for: (raw_id) => turn.cards.get(raw_id),
  }
}

/**
 * What an "always" grant for a command covers: the command line itself,
 * with the whitespace at its ends trimmed and everything between compared
 * exactly, because `rm "a  b"` and `rm "a b"` name different files. A
 * command with shell control syntax has none, so no grant ever covers it,
 * and neither does one that isn't a string or is only whitespace.
 */
export function command_key(input: unknown): string | undefined {
  const command = as_record(input)?.['command']
  if (typeof command !== 'string' || CONTROL_SYNTAX.test(command)) return undefined
  const key = command.trim()
  return key === '' ? undefined : key
}

/**
 * The message a failure carries, whatever was thrown.
 */
export function message_of(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Start `work` and settle with it, or reject with the abort's reason as
 * soon as `abort` fires, so a turn's cancel never waits on the client. A
 * turn already cancelled starts nothing, so no request goes out for it.
 */
async function unless_aborted<T>(abort: AbortSignal, work: () => Promise<T>): Promise<T> {
  abort.throwIfAborted()
  const { promise: aborted, reject } = Promise.withResolvers<never>()
  const on_abort = (): void => {
    reject(abort.reason)
  }
  abort.addEventListener('abort', on_abort)
  try {
    return await Promise.race([work(), aborted])
  } finally {
    // The turn's signal outlives every approval it asks for.
    abort.removeEventListener('abort', on_abort)
  }
}

/**
 * What a change adds to the request's card: its diff, and for an edit,
 * the line its first match starts on. A change that can't be worked out
 * shows why instead, which is what the call will fail with if it's
 * allowed, so the user isn't asked to approve a change they can't see.
 */
async function change_fields(change: Promise<ShownChange>): Promise<Partial<ToolCallUpdate>> {
  try {
    const { path, old_text, new_text, line } = await change
    return {
      content: [{ type: 'diff', path, oldText: old_text, newText: new_text }],
      ...(line === undefined ? {} : { locations: [{ path, line }] }),
    }
  } catch (err: unknown) {
    return { content: [{ type: 'content', content: { type: 'text', text: message_of(err) } }] }
  }
}

/**
 * The card a request shows: the one the client already draws for the call
 * under `card`, as its tool's presentation describes it, with the change
 * for a write or an edit.
 *
 * A tool with no presenter names no kind. The client applies a request's
 * fields to the card it already drew, so a kind sent here would replace the
 * one the card's own opening gave it, and an absent kind leaves it as it was.
 */
async function permission_card(
  session: AcpSession,
  request: ToolApprovalRequest,
  card: string,
  change: Promise<ShownChange> | undefined,
): Promise<ToolCallUpdate> {
  const { tool_name: name, input } = request
  const { kind } = opening_fields(session, name, card)
  const fields: ToolCallUpdate = {
    toolCallId: card,
    title: name,
    ...(kind === undefined ? {} : { kind }),
    rawInput: input,
    ...input_fields(session, name, input),
  }
  if (change === undefined) return fields
  return { ...fields, ...(await change_fields(change)) }
}

/**
 * Whether the user's answer allows the call, granting the "always" first
 * when that's what they chose. Only an option the request offered counts.
 */
async function allowed(outcome: RequestPermissionOutcome, always: Always | undefined): Promise<boolean> {
  if (outcome.outcome !== 'selected') return false
  if (outcome.optionId === ALLOW_ONCE.optionId) return true
  if (outcome.optionId !== 'allow_always' || always === undefined) return false
  await always.grant()
  return true
}

/**
 * Say on stderr that a permission request failed, since the call was
 * refused without the user ever seeing it.
 */
function warn_failed(tool_name: string, err: unknown): void {
  process.stderr.write(
    `fascicle/acp: asking the client to approve ${tool_name} failed (${message_of(err)}), so the call was refused; check that the client answers session/request_permission\n`,
  )
}

/**
 * The "always" a call is offered: Accept edits for an edit, when the agent
 * offers that mode, and the grant its gate makes for a command line or an
 * MCP tool. Any other call gets none. Choosing Accept edits leaves a session
 * that has moved past Manual since the call asked where it is.
 */
function always_for(
  gate: Gate | undefined,
  grant: Grant | undefined,
  modes: SessionModes,
  granted: Set<string>,
): Always | undefined {
  if (gate?.change !== undefined) {
    if (!modes.offers('accept_edits')) return undefined
    return {
      name: 'Allow all edits this session',
      grant: async () => {
        if (asks_before(modes.current(), 'edit')) await modes.switch_to('accept_edits')
      },
    }
  }
  if (grant === undefined) return undefined
  return {
    name: grant.name,
    grant: async () => {
      granted.add(grant.key)
    },
  }
}

/**
 * The options a request offers. Allow is always among them, since some
 * hosts answer every request on their own by choosing `allow_once`.
 */
function options_for(always: Always | undefined): PermissionOption[] {
  if (always === undefined) return [ALLOW_ONCE, REJECT_ONCE]
  return [ALLOW_ONCE, { optionId: 'allow_always', name: always.name, kind: 'allow_always' }, REJECT_ONCE]
}

/**
 * Create the approvals for one session's calls, holding its commands'
 * "always" grants for the life of the session.
 */
export function session_approver({ modes, cards, ask }: ApproverDeps): SessionApprover {
  const granted = new Set<string>()
  return async (session, request) => {
    const gate = gate_for(session, request)
    const grant = gate?.grant?.(request, session)
    // Stryker disable next-line ConditionalExpression: only grants' keys are ever granted, so has() answers false without one either way; the check narrows the type.
    if (grant !== undefined && granted.has(grant.key)) return true
    const always = always_for(gate, grant, modes, granted)
    const options = options_for(always)
    try {
      await unless_aborted(request.abort, cards.caught_up)
      const card = cards.card_for(request.tool_call_id) ?? randomUUID()
      const change = gate?.change?.(session, request.input)
      const toolCall = await permission_card(session, request, card, change)
      const answer = await unless_aborted(request.abort, () =>
        ask({ sessionId: session.id, toolCall, options }, request.abort),
      )
      const allows = await allowed(answer.outcome, always)
      if (allows && change !== undefined) keep_approved(request.input, change)
      return allows
    } catch (err: unknown) {
      if (!request.abort.aborted) warn_failed(request.tool_name, err)
      return false
    }
  }
}

/** Sends one request to the client, withdrawing it once `cancel` fires. */
export type ClientRequester = (method: string, params: Record<string, unknown>, cancel: AbortSignal) => Promise<unknown>

/** What a session's requests to the client are built from. */
export type RequesterDeps = {
  readonly session_id: string
  readonly cards: CardSync
  readonly send: ClientRequester
  /** The cancel of the session's turn in flight, or null between turns. */
  readonly turn_cancel: () => AbortSignal | null
  /** Whether the session has closed. */
  readonly closed: () => boolean
}

/**
 * Create a session's `request`: one request from a flow to the client,
 * under the session's own id, whatever id the params came with.
 *
 * While a turn is in flight the request waits its place, until the client
 * has been sent everything the run had recorded. A cancelled turn stops
 * sending and so never catches up, which is why that wait ends on the
 * turn's own cancel as well as on the flow's signal, and why nothing waits
 * between turns, where a turn that was cancelled would hold a request for
 * good. The request itself ends only on the signal the flow gave. It
 * rejects with that signal's reason as soon as it fires, since a client
 * that never answers a withdrawn request would otherwise hold the turn,
 * and the session's close behind it.
 */
export function session_requester(deps: RequesterDeps): AcpSession['request'] {
  const { session_id, cards, send } = deps
  return async (method, params, signal) => {
    if (deps.closed()) {
      throw new Error(`session ${session_id} has closed, so ${method} was not sent to the client; send a request while the session is open`)
    }
    const turn_cancel = deps.turn_cancel()
    if (turn_cancel !== null) await unless_aborted(AbortSignal.any([signal, turn_cancel]), cards.caught_up)
    return unless_aborted(signal, () => send(method, { ...params, sessionId: session_id }, signal))
  }
}
