/**
 * The amplify flow, built for drawing.
 *
 *   pnpm diagram                   print the flow as a box-drawing tree
 *   pnpm diagram --prefix ' * '    the same tree, ready to paste into a header
 *
 * `fascicle-diagram src/diagram.ts` loads this module and calls `flow()`.
 * Drawing a flow never runs it, so the engine and the two ports below are
 * never asked anything, and each of them throws if something does. That is
 * what lets the diagram print with no `claude` CLI, no sign-in, and no disk.
 *
 * The engine is a hand-rolled stub typed from `Engine`, not `make_stub_engine`
 * from `fascicle/testing`, because this app's rules keep value imports from
 * `fascicle` to the engine, the flow, the shell, and the stages. The settings
 * match the shell's defaults, with web research on so that the diagram shows
 * the fallback to offline research.
 */

import type { Engine } from 'fascicle'

import { DEFAULT_MODELS } from './engine.js'
import { build_flow, type FlowEnv } from './flow.js'

/**
 * Build the error that a stub throws when the flow it drew is actually run.
 */
function not_for_running(what: string): Error {
  return new Error(
    `${what} was called on the drawing stub in src/diagram.ts: run amplify with \`pnpm amplify\` instead`,
  )
}

const DRAWING_ENGINE: Engine = {
  generate: () => Promise.reject(not_for_running('engine.generate')),
  register_price: () => {
    throw not_for_running('engine.register_price')
  },
  resolve_price: () => undefined,
  list_prices: () => ({}),
  with_providers: () => DRAWING_ENGINE,
  dispose: () => Promise.resolve(),
}

const DRAWING_ENV: FlowEnv = {
  candidates_per_round: 3,
  research: 'web',
  budget: { max_rounds: 5, max_wallclock_ms: 30 * 60_000, patience: 2 },
  workspace: {
    read_parent: () => Promise.reject(not_for_running('workspace.read_parent')),
    commit_parent: () => Promise.reject(not_for_running('workspace.commit_parent')),
    cache_research: () => Promise.reject(not_for_running('workspace.cache_research')),
  },
  score: () => Promise.reject(not_for_running('score')),
}

/**
 * Build the amplify flow on the drawing stubs, for `fascicle-diagram` to draw.
 */
export function flow() {
  return build_flow(DRAWING_ENGINE, DEFAULT_MODELS, DRAWING_ENV)
}
