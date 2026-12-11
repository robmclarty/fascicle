/**
 * models: the models a session can run on, offered to the client as a
 * config option in the `model` category, which Zed draws as its model
 * picker.
 *
 * ACP v1 has no model field of its own, so the config option is how the
 * protocol carries one. Each model's id is the agent's, and the flow builder
 * reads it from `session.model()`. A model call takes its model as it's
 * built, so the agent builds the session's flow again whenever the user
 * picks another model, and the pick holds from the next turn on. A model may
 * name its own context window, which the context ring is drawn against while
 * the session runs on it.
 *
 * The config's `models` is a list, which every session shares and which is
 * checked as the agent is built, or a function that returns one session's
 * list as the session opens. That list is the session's for its lifetime,
 * and it can only be checked then, so a list that can't be offered refuses
 * the session.
 */

import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import type { AcpModel, ServeAcpConfig } from './types.js'

/** The id of the config option that carries the model. */
export const MODEL_CONFIG_ID = 'model'

/** The models a session is offered and the one it starts on. */
export type ModelOffer = {
  readonly models: ReadonlyArray<AcpModel>
  readonly default_model: string
}

/**
 * The first id a list holds twice, or undefined when each id is listed
 * once. The models and the efforts are both checked with it.
 */
export function repeated_id(ids: ReadonlyArray<string>): string | undefined {
  return ids.find((id, index) => ids.indexOf(id) !== index)
}

/** The config fields the model offer is read from. */
type ModelsConfig = Pick<ServeAcpConfig<unknown, unknown>, 'models' | 'default_model'>

/**
 * The models every session of an agent shares, from the config's `models`
 * and `default_model`, or undefined for an agent that offers none and for
 * one whose `models` is a function, which `session_model_offer` reads as
 * each session opens. Throws an `Error` that names the problem for a
 * `models` that's empty or lists an id twice, a `default_model` it doesn't
 * list, a `default_model` without `models`, and a flow built once, which
 * can't change its model, so `acp_agent` fails as it's built. A function's
 * list isn't known yet, so only the flow is checked for it.
 */
export function model_offer(config: ModelsConfig & { readonly flow: unknown }): ModelOffer | undefined {
  const { models, default_model } = config
  if (models === undefined) {
    if (default_model === undefined) return undefined
    throw new Error('acp_agent: default_model is set without models; list the models a session can run on, or leave default_model out')
  }
  if (typeof config.flow !== 'function') {
    throw new Error(
      "acp_agent: models needs flow to be a function of the session, since a flow built once can't change its model; build the flow with session.model()",
    )
  }
  if (typeof models === 'function') return undefined
  const ids = models.map((model) => model.id)
  const [first] = ids
  if (first === undefined) throw new Error('acp_agent: models is empty; list at least one model, or leave models out')
  const repeated = repeated_id(ids)
  if (repeated !== undefined) {
    throw new Error(`acp_agent: models lists ${JSON.stringify(repeated)} twice; give each model its own id`)
  }
  const start = default_model ?? first
  if (!ids.includes(start)) {
    throw new Error(
      `acp_agent: default_model ${JSON.stringify(start)} isn't one of the models (${ids.join(', ')}); add it to models or leave default_model out`,
    )
  }
  return { models, default_model: start }
}

/**
 * The models one session is offered: `shared`, the agent's own offer, unless
 * the config's `models` is a function, which is called here, once, with the
 * session's id and cwd. A list from the function starts the session on
 * `default_model` when the list has it and on its first model otherwise,
 * since a list made per session can't be held to a default chosen as the
 * agent was built. Throws an `Error` that names the session and the problem
 * for a list that's empty or lists an id twice, and whatever the function
 * throws.
 */
export async function session_model_offer(
  config: ModelsConfig,
  shared: ModelOffer | undefined,
  seed: { readonly id: string; readonly cwd: string },
): Promise<ModelOffer | undefined> {
  if (typeof config.models !== 'function') return shared
  const models = await config.models(seed)
  const ids = models.map((model) => model.id)
  const [first] = ids
  if (first === undefined) {
    throw new Error(`models returned an empty list for session ${seed.id}; return at least one model, or throw to refuse the session`)
  }
  const repeated = repeated_id(ids)
  if (repeated !== undefined) {
    throw new Error(`models returned a list for session ${seed.id} that has ${JSON.stringify(repeated)} twice; give each model its own id`)
  }
  const { default_model } = config
  return { models, default_model: default_model !== undefined && ids.includes(default_model) ? default_model : first }
}

/**
 * Whether the offer has a model with the id `id`.
 */
export function offers_model(offer: ModelOffer, id: unknown): id is string {
  return offer.models.some((model) => model.id === id)
}

/**
 * The model a session starts on: the one it was stored with when its offer
 * still has it, and the offer's `default_model` otherwise, or undefined for
 * a session offered none.
 */
export function start_model(offer: ModelOffer | undefined, stored: string | undefined): string | undefined {
  if (offer === undefined) return undefined
  return offers_model(offer, stored) ? stored : offer.default_model
}

/**
 * The refusal for a model id the session isn't offered, naming the ones it is.
 */
export function unknown_model_message(id: unknown, offer: ModelOffer): string {
  return `unknown model ${JSON.stringify(id)}; choose one of ${offer.models.map((model) => model.id).join(', ')}`
}

/**
 * The session's model as a config option, a select over every model the
 * session is offered, or none for a session offered no models.
 */
export function model_options(offer: ModelOffer | undefined, model: string | undefined): SessionConfigOption[] {
  if (offer === undefined || model === undefined) return []
  return [
    {
      id: MODEL_CONFIG_ID,
      name: 'Model',
      description: 'The model that answers the next turn',
      category: 'model',
      type: 'select',
      currentValue: model,
      options: offer.models.map(({ id, name, description }) => ({
        value: id,
        name: name ?? id,
        ...(description === undefined ? {} : { description }),
      })),
    },
  ]
}

/**
 * The context window a session's context ring is drawn against: the
 * window its model names in `models`, the session's own list, and the
 * config's `context_window` otherwise.
 */
export function context_window_of(
  offered: { readonly models?: ReadonlyArray<AcpModel> | undefined; readonly context_window?: number | undefined },
  model: string | undefined,
): number | undefined {
  return offered.models?.find((entry) => entry.id === model)?.context_window ?? offered.context_window
}
