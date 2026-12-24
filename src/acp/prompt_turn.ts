/**
 * One ACP prompt turn: run the session's flow through `run.stream` and send
 * what it produces to the client as session updates.
 *
 * The turn holds three rules the protocol leaves to the agent. A cancel
 * (`session/cancel`, the request's own `$/cancel_request`, a disconnect, or
 * the config's `abort`) stops the sending at once, then waits for the run to
 * settle and answers `cancelled`, even when the flow ignored the abort and
 * finished. A turn that sent no message text sends `to_text(output)` as its
 * reply. And the history records what the client was actually sent, a
 * cancelled turn included, so it matches the thread the user sees.
 *
 * A turn that the history keeps also leaves its transcript, the prompt and
 * every update the client was sent, for the agent to hand its session
 * store, which is what a loaded thread is shown again from.
 */

import type { ContentBlock, PromptResponse, SessionUpdate, StopReason } from '@agentclientprotocol/sdk'
import { aborted_error, run } from '#core'
import type { Step, TrajectoryEvent } from '#core'
import type { FinishReason } from '#engine'
import { is_record } from '#schema'
import type { CardSync } from './approve.js'
import { context_window_of } from './models.js'
import type { ModelOffer } from './models.js'
import { create_acp_mapper_state, to_session_updates } from './to_session_updates.js'
import { create_transcript } from './transcript.js'
import { reset_previews } from './tools/previews.js'
import { note_usage, stop_reason_for, stop_reason_of, usage_update } from './usage.js'
import type { SessionUsage } from './usage.js'
import type { AcpHistoryEntry, AcpSession, AcpTurn, ServeAcpConfig } from './types.js'

/**
 * A session's latest turn, finished or not. Cancelling a finished turn does
 * nothing and waiting on it returns at once, so the record never needs
 * clearing.
 */
type TurnHandle = {
  readonly cancel: AbortController
  readonly settled: Promise<void>
}

/**
 * A session between turns: its flow, the models it was offered as it
 * opened, its history, its latest turn, the sync
 * that lets its approvals wait for the client to catch up, what it has spent,
 * its title, which stays null until its first turn names it, and the
 * transcripts of the turns the agent hasn't handed its store yet.
 */
export type SessionRecord<i, o> = {
  readonly session: AcpSession
  /** Built again when the user picks another model, so a turn reads it as it starts. */
  flow: Step<i, o>
  readonly models: ModelOffer | undefined
  readonly history: AcpHistoryEntry[]
  readonly cards: CardSync
  readonly usage: SessionUsage
  last_turn: TurnHandle | null
  /**
   * The cancel of the turn in flight, set as a turn starts its run and
   * cleared once the run has settled, so it's null between turns. A request
   * a flow sends the client waits its place only while this is set.
   */
  readonly in_flight: { cancel: AbortSignal | null }
  title: string | null
  readonly unsaved_turns: SessionUpdate[][]
}

export type SendUpdate = (update: SessionUpdate) => Promise<void>

type Reply = { sent: boolean; text: string; card_since_text: boolean }

type Settled<o> = { readonly ok: true; readonly output: o } | { readonly ok: false; readonly error: unknown }

/**
 * Join a prompt's blocks into the text a flow reads. Text blocks join as the
 * client split them, and a resource link or an embedded resource reads as
 * its URI where it sat. Each embedded resource's text follows the prompt in
 * a `<context>` block naming that URI, the form Claude Agent uses, so a file
 * the user @-mentioned reaches the model without splitting the sentence that
 * mentions it. Image and audio blocks stay in `turn.prompt` only, since the
 * agent advertises neither.
 */
function turn_text(prompt: ReadonlyArray<ContentBlock>): string {
  const inline: string[] = []
  const context: string[] = []
  for (const block of prompt) {
    if (block.type === 'text') inline.push(block.text)
    else if (block.type === 'resource_link') inline.push(block.uri)
    else if (block.type === 'resource') {
      inline.push(block.resource.uri)
      if ('text' in block.resource) {
        context.push(`<context ref="${block.resource.uri}">\n${block.resource.text}\n</context>`)
      }
    }
  }
  return [inline.join(''), ...context].join('\n\n')
}

/**
 * The flow's input for a turn: the config's `to_input`, or the turn's text,
 * which `ServeAcpConfig` allows only when the flow takes a string.
 */
function turn_input<i, o>(config: ServeAcpConfig<i, o>, turn: AcpTurn): i {
  if (config.to_input !== undefined) return config.to_input(turn)
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return turn.text as i
}

/** The most characters a default title keeps. */
const TITLE_LIMIT = 60

/**
 * The default `to_title`: the first line of the turn's text with its
 * whitespace collapsed, cut to `TITLE_LIMIT` characters.
 */
function default_title(turn: AcpTurn): string {
  const line = turn.text.split('\n').find((text) => text.trim() !== '') ?? ''
  const words = line.trim().replaceAll(/\s+/g, ' ')
  return words.length <= TITLE_LIMIT ? words : `${words.slice(0, TITLE_LIMIT - 1).trimEnd()}…`
}

/**
 * Name the session from its first turn, and tell the client, which shows it
 * on the thread. A session already named keeps its title, and an empty one
 * leaves the thread untitled.
 */
async function name_session<i, o>(
  config: ServeAcpConfig<i, o>,
  record: SessionRecord<i, o>,
  turn: AcpTurn,
  send: SendUpdate,
): Promise<void> {
  if (record.title !== null) return
  record.title = (config.to_title ?? default_title)(turn)
  if (record.title !== '') await send({ sessionUpdate: 'session_info_update', title: record.title })
}

/**
 * The default `to_text`: a string as-is, anything else as JSON, and nothing
 * at all for a flow that returns nothing.
 */
function default_to_text(output: unknown): string {
  return typeof output === 'string' ? output : (JSON.stringify(output) ?? '')
}

/**
 * Wrap a turn's final text as the message update that carries it.
 */
function agent_message(text: string): SessionUpdate {
  return { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
}

/**
 * Count a message update the client was sent toward the turn's reply. Only
 * text joins the reply's text, but any message counts as a reply, so a flow
 * that sent an image doesn't get a `to_text` message after it. A tool card
 * that opened after some reply text splits the reply in two on the client,
 * so the recorded text starts the next run on a blank line instead of
 * running the two together.
 */
function note_reply(reply: Reply, update: SessionUpdate): void {
  if (update.sessionUpdate === 'tool_call' && reply.text !== '') reply.card_since_text = true
  if (update.sessionUpdate !== 'agent_message_chunk') return
  reply.sent = true
  if (update.content.type !== 'text' || update.content.text === '') return
  reply.text += reply.card_since_text ? `\n\n${update.content.text}` : update.content.text
  reply.card_since_text = false
}

/**
 * Append a turn to the session's history: the user's text, then the reply
 * text the client was sent, when there was any. A cancelled turn marks
 * whichever of the two came last.
 */
function record_exchange(history: AcpHistoryEntry[], user_text: string, reply_text: string, cancelled: boolean): void {
  const stop = cancelled ? { cancelled: true as const } : {}
  if (reply_text === '') history.push({ role: 'user', text: user_text, ...stop })
  else history.push({ role: 'user', text: user_text }, { role: 'agent', text: reply_text, ...stop })
}

/**
 * Settle a run's result into a value, so a run that fails while the turn is
 * still sending never surfaces as an unhandled rejection.
 */
function settle<o>(result: Promise<o>): Promise<Settled<o>> {
  return result.then(
    (output): Settled<o> => ({ ok: true, output }),
    (error: unknown): Settled<o> => ({ ok: false, error }),
  )
}

/**
 * Say on stderr that the run outran the client and dropped events, since the
 * reply the client shows is missing text from that point on.
 */
function warn_dropped(event: TrajectoryEvent): void {
  process.stderr.write(
    `fascicle/acp: the client read updates slower than the run produced them, so ${String(event['count'])} run events were dropped and the reply is missing text from that point; send the prompt again for the whole reply\n`,
  )
}

/**
 * Send `updates` in order until the turn is cancelled, and say whether all
 * of them went out.
 */
async function send_all(updates: ReadonlyArray<SessionUpdate>, cancelled: AbortSignal, send: SendUpdate): Promise<boolean> {
  for (const update of updates) {
    if (cancelled.aborted) return false
    await send(update)
  }
  return true
}

/**
 * The context window a session's context ring is drawn against now: the
 * window its model names in the session's own list, and the config's
 * `context_window` otherwise.
 */
export function session_window<i, o>(config: ServeAcpConfig<i, o>, record: SessionRecord<i, o>): number | undefined {
  return context_window_of({ models: record.models?.models, context_window: config.context_window }, record.session.model())
}

/**
 * Fold a run event into the session's usage, and return the `usage_update`
 * that a change sends, when the config names the context window.
 */
function usage_updates<i, o>(config: ServeAcpConfig<i, o>, record: SessionRecord<i, o>, event: TrajectoryEvent): SessionUpdate[] {
  const changed = note_usage(record.usage, event)
  const window = session_window(config, record)
  return changed && window !== undefined ? [usage_update(record.usage, window)] : []
}

/**
 * Send each run event's updates in order, and tell the session's card sync
 * once all of an event's updates have gone out. Each event also folds into
 * the session's usage, and a change goes out as a `usage_update` when the
 * config names the context window. Once the turn is cancelled nothing more
 * is sent, and leaving the loop closes the run's event stream. Resolves with
 * the stop reason the run's events give the turn: the last one a model
 * call's finish earned or the flow named, whichever was recorded later.
 */
async function forward<i, o>(
  events: AsyncIterable<TrajectoryEvent>,
  config: ServeAcpConfig<i, o>,
  record: SessionRecord<i, o>,
  cancelled: AbortSignal,
  send: SendUpdate,
): Promise<StopReason | undefined> {
  const state = create_acp_mapper_state({ stream: config.stream, session: record.session })
  const to_updates = config.to_updates ?? to_session_updates
  let stop: StopReason | undefined
  for await (const event of events) {
    if (event.kind === 'events_dropped') warn_dropped(event)
    stop = stop_reason_of(event) ?? stop
    const updates = to_updates(event, state)
    if (!(await send_all(updates, cancelled, send))) return stop
    record.cards.sent(event, updates)
    if (!(await send_all(usage_updates(config, record, event), cancelled, send))) return stop
  }
  return stop
}

/**
 * The finish reason of a model call that threw because it ended before its
 * schema validated, or undefined for any other failure. The engine throws
 * `incomplete_generation_error` for that, known here by its `kind`, since
 * the turn answers with a stop reason where the client can say what
 * happened in its own words.
 */
function incomplete_finish(error: unknown): FinishReason | undefined {
  if (!is_record(error) || error['kind'] !== 'incomplete_generation_error') return undefined
  const finish = error['finish_reason']
  return finish === 'length' || finish === 'max_steps' || finish === 'content_filter' ? finish : undefined
}

/**
 * End a turn whose run has settled and wasn't cancelled. A run that
 * finished sends `to_text(output)` as the reply when the turn sent none. A
 * run that threw because a schema call ended early resolves with the stop
 * reason that call's finish earns, which decides the turn's since nothing
 * was recorded after it, and any other failure is thrown on.
 */
async function end_run<i, o>(
  config: ServeAcpConfig<i, o>,
  result: Settled<o>,
  reply: Reply,
  send: SendUpdate,
): Promise<StopReason | undefined> {
  if (result.ok) {
    const final_text = (config.to_text ?? default_to_text)(result.output)
    if (!reply.sent && final_text !== '') await send(agent_message(final_text))
    return undefined
  }
  const finish = incomplete_finish(result.error)
  if (finish === undefined) throw result.error
  return stop_reason_for(finish)
}

/**
 * Run the flow for one turn, forward its updates, and record the exchange.
 * The run has always settled by the time this returns or throws, so a turn
 * never leaves a run behind. A turn that ends in a refusal stays out of the
 * history and leaves no transcript, since the protocol has the client leave
 * it out of the next prompt too, whether a provider's filter ended it or
 * the flow named the refusal. A flow that throws because a schema call ran
 * out of tokens or steps, or was filtered, ends the turn with that stop
 * reason instead of failing the request. A turn that was cancelled answers
 * `cancelled` whatever else it was given.
 */
async function run_turn<i, o>(
  config: ServeAcpConfig<i, o>,
  record: SessionRecord<i, o>,
  prompt: ReadonlyArray<ContentBlock>,
  cancelled: AbortSignal,
  send: SendUpdate,
): Promise<PromptResponse> {
  const turn: AcpTurn = {
    session_id: record.session.id,
    cwd: record.session.cwd,
    text: turn_text(prompt),
    prompt,
    history: [...record.history],
  }
  const reply: Reply = { sent: false, text: '', card_since_text: false }
  const transcript = create_transcript(prompt)
  const send_update: SendUpdate = async (update) => {
    await send(update)
    note_reply(reply, update)
    transcript.note(update)
  }
  const stop = new AbortController()
  // A turn cancelled before its consumer caught up leaves previews nobody
  // took, and raw ids repeat from turn to turn.
  reset_previews(record.session)
  const handle = run.stream(record.flow, turn_input(config, turn), {
    abort: AbortSignal.any([cancelled, stop.signal]),
    install_signal_handlers: false,
    // Every event the run queues for the consumer passes through here first,
    // which is how an approval knows what the client hasn't been sent yet.
    trajectory: record.cards.start(config.trajectory),
  })
  const outcome = settle(handle.result)
  let stop_given: StopReason | undefined
  try {
    // The run starts first, so a client slow to take the title holds up only
    // the updates queued behind it.
    await name_session(config, record, turn, send_update)
    stop_given = await forward(handle.events, config, record, cancelled, send_update)
    const result = await outcome
    if (!cancelled.aborted) stop_given = (await end_run(config, result, reply, send_update)) ?? stop_given
  } catch (err: unknown) {
    stop.abort(new aborted_error('the prompt turn failed before its run finished'))
    await outcome
    if (!cancelled.aborted) throw err
  }
  const stop_reason = cancelled.aborted ? 'cancelled' : (stop_given ?? 'end_turn')
  if (stop_reason !== 'refusal') {
    record_exchange(record.history, turn.text, reply.text, cancelled.aborted)
    record.unsaved_turns.push(transcript.updates())
  }
  return { stopReason: stop_reason }
}

/**
 * Run one prompt turn and answer with its stop reason. A new prompt cancels
 * the session's turn in flight and waits for it to settle first, so it sees
 * that turn in its history and never runs beside it. `send_first` sends what
 * goes ahead of the turn, once the turn can be cancelled.
 */
export async function prompt_turn<i, o>(
  config: ServeAcpConfig<i, o>,
  record: SessionRecord<i, o>,
  prompt: ReadonlyArray<ContentBlock>,
  request_signal: AbortSignal,
  send: SendUpdate,
  send_first: () => Promise<void> = async () => {},
): Promise<PromptResponse> {
  const previous = record.last_turn
  const cancel = new AbortController()
  const { promise: settled, resolve: settle_turn } = Promise.withResolvers<void>()
  record.last_turn = { cancel, settled }
  try {
    // The turn is on the record by now, so a cancel, a close, or another
    // prompt that arrives while this goes out ends it before its flow starts.
    await send_first()
    if (previous !== null) {
      previous.cancel.abort(new aborted_error('a new prompt replaced the turn'))
      await previous.settled
    }
    const signals = [cancel.signal, request_signal, ...(config.abort === undefined ? [] : [config.abort])]
    const cancelled = AbortSignal.any(signals)
    record.in_flight.cancel = cancelled
    return await run_turn(config, record, prompt, cancelled, send)
  } finally {
    record.in_flight.cancel = null
    settle_turn()
  }
}

/**
 * Cancel the session's latest turn on the client's `session/cancel`.
 */
export function cancel_turn<i, o>(record: SessionRecord<i, o>): void {
  record.last_turn?.cancel.abort(new aborted_error('the ACP client cancelled the turn'))
}
