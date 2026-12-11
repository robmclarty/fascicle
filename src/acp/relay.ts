/**
 * relay: what a flow calls to speak to the client in the protocol's own
 * terms, for a turn that hands its work to something else, such as a child
 * agent, and passes on what comes back.
 *
 * Each helper records an `emit` event through the step's `ctx`, marked with
 * an `acp` field, and the turn reads the mark back as its events go by. The
 * writers and the readers of the mark sit in this one file, so the two ends
 * can't drift apart. An `emit` payload is whatever its caller passed, and a
 * relay passes on JSON as it came, so a reader takes only a payload shaped
 * the way the turn goes on to read it and maps anything else to nothing.
 */

import type { SessionUpdate, StopReason } from '@agentclientprotocol/sdk'
import type { RunContext, TrajectoryEvent } from '#core'
import { is_record } from '#schema'

/** The field that marks an `emit` event as one of this file's. */
const MARK = 'acp'

/**
 * The updates that carry a content block, which the turn reads to count the
 * reply and to keep the transcript.
 */
const CHUNKS: ReadonlySet<string> = new Set(['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk'])

/**
 * A stop reason a flow can name for its turn. `cancelled` isn't one, since
 * only the client cancels a turn.
 */
export type NamedStopReason = Exclude<StopReason, 'cancelled'>

/** Every stop reason a flow can name, for reading one back off an event. */
const NAMED: ReadonlyArray<NamedStopReason> = ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal']

/**
 * Send one session update to the client as it is, from inside a step. The
 * agent adds the session's own id, so an update relayed from a child goes
 * out under the session the editor knows.
 *
 * The update goes through the turn's ordinary sending, in order with the
 * model's own chunks. It stops when the turn is cancelled, a message chunk
 * counts toward the turn's reply and its history, and a store that keeps
 * turns keeps it. A client that reads slower than the run produces can lose
 * it as it can lose a model's chunk.
 */
export function acp_send(ctx: RunContext, update: SessionUpdate): void {
  ctx.emit({ [MARK]: 'send', update })
}

/**
 * Whether `value` is an update the turn can send and then read back: a
 * record with a string `sessionUpdate`, and on a message or thought chunk a
 * `content` record with a string `type`, whose `text` is a string when the
 * type is `text`. The turn adds a text chunk's text to the reply and to the
 * transcript, so a chunk without one would be written into both as the word
 * `undefined`. Every other kind is the client's to check.
 */
function is_sendable(value: unknown): value is SessionUpdate {
  if (!is_record(value)) return false
  const kind = value['sessionUpdate']
  if (typeof kind !== 'string') return false
  if (!CHUNKS.has(kind)) return true
  const content = value['content']
  if (!is_record(content) || typeof content['type'] !== 'string') return false
  return content['type'] !== 'text' || typeof content['text'] === 'string'
}

/**
 * The update an `acp_send` recorded, or undefined for any other event and
 * for a payload the turn couldn't read back.
 */
export function sent_update(event: TrajectoryEvent): SessionUpdate | undefined {
  if (event.kind !== 'emit' || event[MARK] !== 'send') return undefined
  const update = event['update']
  return is_sendable(update) ? update : undefined
}

/**
 * Name the stop reason the turn answers with, from inside a step, for a
 * flow that knows why its turn ended better than the agent can tell, such
 * as a relay whose child agent reported one.
 *
 * The reason takes its place among the model calls' own: whichever was
 * recorded last decides the turn's, so a model call that finishes after
 * this one overrides it, and a relay names its reason last. A turn the
 * client cancelled still answers `cancelled`. A named `refusal` keeps the
 * turn out of the history, as a filtered reply does.
 */
export function acp_stop(ctx: RunContext, reason: NamedStopReason): void {
  ctx.emit({ [MARK]: 'stop', reason })
}

/**
 * The stop reason an `acp_stop` recorded, or undefined for any other event
 * and for a reason a flow can't name.
 */
export function named_stop(event: TrajectoryEvent): NamedStopReason | undefined {
  if (event.kind !== 'emit' || event[MARK] !== 'stop') return undefined
  return NAMED.find((reason) => reason === event['reason'])
}
