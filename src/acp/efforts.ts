/**
 * efforts: how hard a session's model is asked to think, offered to the
 * client as a config option in the `thought_level` category, which a client
 * draws as a picker of its own beside the model's.
 *
 * Each effort's id is the agent's, and the flow decides what it means, such
 * as a model call's `effort`. One list serves every model the agent offers.
 * The flow reads the session's effort from `session.effort()` as each turn
 * starts, so a pick holds from the next turn on and the flow isn't built
 * again for it.
 */

import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import { repeated_id } from './models.js'
import type { AcpEffort } from './types.js'

/** The id of the config option that carries the effort. */
export const EFFORT_CONFIG_ID = 'effort'

/** The efforts an agent offers and the one each of its sessions starts on. */
export type EffortOffer = {
  readonly efforts: ReadonlyArray<AcpEffort>
  readonly default_effort: string
}

/**
 * The efforts an agent offers, from the config's `efforts` and
 * `default_effort`, or undefined for an agent that offers none. Throws an
 * `Error` that names the problem for an `efforts` that's empty or lists an
 * id twice, a `default_effort` it doesn't list, a `default_effort` without
 * `efforts`, and a flow built once, which has no session to read the effort
 * from, so `acp_agent` fails as it's built.
 */
export function effort_offer(config: {
  readonly efforts?: ReadonlyArray<AcpEffort> | undefined
  readonly default_effort?: string | undefined
  readonly flow: unknown
}): EffortOffer | undefined {
  const { efforts, default_effort } = config
  if (efforts === undefined) {
    if (default_effort === undefined) return undefined
    throw new Error('acp_agent: default_effort is set without efforts; list the efforts a session can run at, or leave default_effort out')
  }
  if (typeof config.flow !== 'function') {
    throw new Error(
      "acp_agent: efforts needs flow to be a function of the session, since a flow built once can't read the effort; build the flow from the session and read session.effort() as each turn starts",
    )
  }
  const ids = efforts.map((effort) => effort.id)
  const [first] = ids
  if (first === undefined) throw new Error('acp_agent: efforts is empty; list at least one effort, or leave efforts out')
  const repeated = repeated_id(ids)
  if (repeated !== undefined) {
    throw new Error(`acp_agent: efforts lists ${JSON.stringify(repeated)} twice; give each effort its own id`)
  }
  const start = default_effort ?? first
  if (!ids.includes(start)) {
    throw new Error(
      `acp_agent: default_effort ${JSON.stringify(start)} isn't one of the efforts (${ids.join(', ')}); add it to efforts or leave default_effort out`,
    )
  }
  return { efforts, default_effort: start }
}

/**
 * Whether the agent offers an effort with the id `id`.
 */
export function offers_effort(offer: EffortOffer, id: unknown): id is string {
  return offer.efforts.some((effort) => effort.id === id)
}

/**
 * The effort a session starts on: the one it was stored with when the agent
 * still offers it, and the offer's `default_effort` otherwise, or undefined
 * for an agent that offers none.
 */
export function start_effort(offer: EffortOffer | undefined, stored: string | undefined): string | undefined {
  if (offer === undefined) return undefined
  return offers_effort(offer, stored) ? stored : offer.default_effort
}

/**
 * The refusal for an effort id the agent doesn't offer, naming the ones it does.
 */
export function unknown_effort_message(id: unknown, offer: EffortOffer): string {
  return `unknown effort ${JSON.stringify(id)}; choose one of ${offer.efforts.map((effort) => effort.id).join(', ')}`
}

/**
 * The session's effort as a config option, a select over every effort the
 * agent offers, or none for an agent that offers no efforts.
 */
export function effort_options(offer: EffortOffer | undefined, effort: string | undefined): SessionConfigOption[] {
  if (offer === undefined || effort === undefined) return []
  return [
    {
      id: EFFORT_CONFIG_ID,
      name: 'Effort',
      description: 'How hard the model thinks on the next turn',
      category: 'thought_level',
      type: 'select',
      currentValue: effort,
      options: offer.efforts.map(({ id, name }) => ({ value: id, name: name ?? id })),
    },
  ]
}
