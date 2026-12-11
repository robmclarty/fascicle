/**
 * acp-agent: a Fascicle flow as an Agent Client Protocol agent for Zed.
 *
 * Keyless by default: a plain step echoes each prompt with its turn number
 * and the model and effort picked in Zed, which is enough to check the wiring
 * between Zed and the agent, its three pickers included, with no API key at
 * all. Pass --model to answer with a model instead, on OpenRouter unless
 * --provider names another (engines.ts lists them, along with the key that
 * each one reads). The effort picker then sets the model call's effort.
 *
 * Stdout carries the protocol, so nothing here writes to it. Zed launches
 * this file itself, and README.md has the settings entry that tells it how.
 *
 * Run directly (it waits for an ACP client on stdin until stdin closes):
 *   pnpm exec tsx examples/acp-agent/main.ts
 *   pnpm exec tsx examples/acp-agent/main.ts --model anthropic/claude-sonnet-5.5
 */

import { model_step, sequence, step } from 'fascicle'
import type { EffortLevel, Engine, Message, Step } from 'fascicle'
import { serve_acp } from 'fascicle/acp'
import type { AcpModel, AcpSession, AcpTurn, ServeAcpConfig } from 'fascicle/acp'
import { engine_for, flag } from './engines.js'

const NAME = 'fascicle-example'

/** The efforts Zed's effort picker lists, each one a model call's `effort`. */
const EFFORTS: ReadonlyArray<{ readonly id: EffortLevel }> = [{ id: 'low' }, { id: 'medium' }, { id: 'high' }]

const DEFAULT_EFFORT: EffortLevel = 'medium'

/** The effort level the picked effort names, or the default when none is picked. */
function effort_level(picked: string | undefined): EffortLevel {
  return EFFORTS.find(({ id }) => id === picked)?.id ?? DEFAULT_EFFORT
}

/** Two names for the keyless model picker, which the echo reports back and nothing else reads. */
const STAND_INS: ReadonlyArray<AcpModel> = [
  { id: 'swift', name: 'Swift (stand-in)' },
  { id: 'steady', name: 'Steady (stand-in)' },
]

/**
 * The keyless flow for one session. The model picked in Zed rebuilds it, and
 * the effort is read as each turn starts, so both show in the next reply.
 */
function echo(session: AcpSession): Step<AcpTurn, string> {
  return step('echo', (turn: AcpTurn): string => {
    // Counts the user's earlier turns rather than halving the history, since a
    // cancelled turn can record the user's text with no reply after it.
    const number = turn.history.filter((entry) => entry.role === 'user').length + 1
    return `turn ${number} (${session.model() ?? 'no model'}, ${session.effort() ?? 'no effort'}): you said "${turn.text}"`
  })
}

/** The agent with no engine: it needs no key and makes no network call. */
export const keyless_agent: ServeAcpConfig<AcpTurn, string> = {
  name: NAME,
  models: STAND_INS,
  efforts: EFFORTS,
  default_effort: DEFAULT_EFFORT,
  flow: echo,
  to_input: (turn) => turn,
}

/** What the model reads after the last text of a turn the user stopped. */
const STOPPED = '[The user stopped this turn here. Leave what it asked for unless they ask again.]'

/**
 * Earlier turns and the new prompt, as the conversation that a model reads.
 * A turn the user stopped says so where it stopped, or the model reads its
 * request as still waiting and carries it out at the next prompt.
 */
export function to_messages(turn: AcpTurn): Message[] {
  const earlier = turn.history.map((entry): Message => {
    const content = entry.cancelled === true ? `${entry.text}\n\n${STOPPED}` : entry.text
    return entry.role === 'user' ? { role: 'user', content } : { role: 'assistant', content }
  })
  return [...earlier, { role: 'user', content: turn.text }]
}

/**
 * The agent that answers with `model` on `engine`, at the effort picked in
 * Zed. It hands `serve_acp` its engine, so the engine is disposed once Zed
 * disconnects.
 */
export function model_agent(engine: Engine, model: string): ServeAcpConfig<AcpTurn, string> {
  return {
    name: NAME,
    models: [{ id: model }],
    efforts: EFFORTS,
    default_effort: DEFAULT_EFFORT,
    // The effort can change between turns without the flow being built again,
    // so the step builds its model call as each turn starts rather than once.
    flow: (session) =>
      sequence([
        step('history', to_messages),
        step('answer', (messages: Message[], ctx) => {
          const effort = effort_level(session.effort())
          return ctx.call(model_step({ id: 'model', engine, model, effort, system: 'Answer briefly.' }), messages)
        }),
      ]),
    to_input: (turn) => turn,
    engine,
  }
}

/** The agent the command line asks for: keyless unless it names a model. */
function chosen_agent(): ServeAcpConfig<AcpTurn, string> {
  const model = flag('--model')
  const provider = flag('--provider')
  if (model !== undefined) return model_agent(engine_for(provider ?? 'openrouter'), model)
  if (provider !== undefined) {
    throw new Error(`--provider ${provider} needs --model too: pass the id of the model to send each prompt to`)
  }
  return keyless_agent
}

if (import.meta.url === `file://${process.argv[1] ?? ''}`) {
  await serve_acp(chosen_agent())
}
