/**
 * scope / stash / use: named state.
 *
 * `scope([...children])` introduces a scope-local `Map<string, unknown>` and
 * runs its children in order, chaining outputs like `sequence`. `stash(key,
 * source)` runs `source`, writes its output to the scope's state at `key`,
 * and passes the value through. `use(keys, fn)` reads the named values from
 * state and runs `fn` with the projection. Inner scopes inherit outer state;
 * writes only affect the inner map.
 *
 * Using `stash` or `use` outside a `scope` is a runtime error with a clear
 * message.
 */

import { description_meta } from './display_name.js'
import { dispatch_step, register_traced_kind, throw_if_aborted } from './runner.js'
import type { AnyStep, RunContext, Step } from './types.js'

type LastOutput<children> = children extends readonly [...unknown[], Step<never, infer o>]
  ? o
  : children extends readonly [Step<never, infer o>]
    ? o
    : unknown

const scope_states = new WeakSet<ReadonlyMap<string, unknown>>()

/**
 * Check whether a state map was created by `scope`.
 *
 * The root `RunContext.state` map is not registered in `scope_states`, which
 * is how `stash`/`use` detect they are running outside any scope.
 */
function is_scope_state(state: ReadonlyMap<string, unknown>): boolean {
  return scope_states.has(state)
}

let scope_counter = 0
let stash_counter = 0
let use_counter = 0

/**
 * Generate a unique step id of the form `scope_<n>`.
 */
function next_scope_id(): string {
  scope_counter += 1
  return `scope_${scope_counter}`
}

/**
 * Generate a unique step id of the form `stash_<n>`.
 */
function next_stash_id(): string {
  stash_counter += 1
  return `stash_${stash_counter}`
}

/**
 * Generate a unique step id of the form `use_<n>`.
 */
function next_use_id(): string {
  use_counter += 1
  return `use_${use_counter}`
}

export type ScopeOptions = {
  readonly name?: string
  readonly description?: string
}

export type StashOptions = {
  readonly name?: string
  readonly description?: string
}

export type UseOptions = {
  readonly name?: string
  readonly description?: string
}

/**
 * Build a step that runs children in sequence under a fresh state map.
 *
 * The local map is seeded from the parent state (inner scopes read outer
 * values) and registered so `stash`/`use` inside recognize it; writes stay
 * local to this scope. Outputs chain like `sequence`.
 */
export function scope<const children extends readonly AnyStep[]>(
  children: children,
  options?: ScopeOptions,
): Step<unknown, LastOutput<children>> {
  const id = next_scope_id()
  const children_ref = children

  const run_fn = async (input: unknown, ctx: RunContext): Promise<unknown> => {
    const local = new Map<string, unknown>(ctx.state)
    scope_states.add(local)
    const scope_ctx: RunContext = { ...ctx, state: local }
  
    let acc: unknown = input
    for (const child of children_ref) {
      throw_if_aborted(scope_ctx)
      // The children list erases step types; the chaining contract pairs each
      // child with its predecessor's output, so the dispatch re-asserts it.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      acc = await dispatch_step(child, acc as never, scope_ctx)
    }
    return acc
  }

  const config_meta: Record<string, unknown> | undefined =
    options?.name === undefined ? undefined : { display_name: options.name }

  const built = {
    id,
    kind: 'scope',
    children,
    ...(config_meta ? { config: config_meta } : {}),
    ...description_meta(options?.description),
    run: run_fn,
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return built as Step<unknown, LastOutput<children>>
}

/**
 * Build a step that stores its source's output in scope state at `key`.
 *
 * Passes the value through unchanged so it composes mid-chain. Throws when
 * run outside a `scope`.
 */
export function stash<i, v>(
  key: string,
  source: Step<i, v>,
  options?: StashOptions,
): Step<i, v> {
  const id = next_stash_id()

  const run_fn = async (input: i, ctx: RunContext): Promise<v> => {
    if (!is_scope_state(ctx.state)) {
      throw new Error(
        `stash('${key}') ran outside any scope(): wrap it and the steps that use() its key in scope([...])`,
      )
    }
    const value = await dispatch_step(source, input, ctx)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const state = ctx.state as Map<string, unknown>
    // An attempt that timed out can end after a `retry` has stashed its own
    // value, and a cancelled run reads its state no more.
    if (!ctx.abort.aborted) state.set(key, value)
    return value
  }

  const config_meta: Record<string, unknown> = { key }
  if (options?.name !== undefined) config_meta['display_name'] = options.name

  return {
    id,
    kind: 'stash',
    children: [source],
    config: config_meta,
    ...description_meta(options?.description),
    run: run_fn,
  }
}

/**
 * Build a step that projects named scope values into a function call.
 *
 * Reads `keys` from scope state (missing keys project as `undefined`) and
 * invokes `fn(projection, input, ctx)`. Throws when run outside a `scope`.
 */
export function use<const keys extends readonly string[], i, o>(
  keys: keys,
  fn: (
    state: { [k in keys[number]]: unknown },
    input: i,
    ctx: RunContext,
  ) => Promise<o> | o,
  options?: UseOptions,
): Step<i, o> {
  const id = next_use_id()

  const run_fn = async (input: i, ctx: RunContext): Promise<o> => {
    if (!is_scope_state(ctx.state)) {
      const listed = keys.map((k) => `'${k}'`).join(', ')
      throw new Error(
        `use([${listed}]) ran outside any scope(): wrap it and the stash() steps that set its keys in scope([...])`,
      )
    }
    const projection: Record<string, unknown> = {}
    for (const k of keys) {
      projection[k] = ctx.state.get(k)
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return fn(projection as { [k in keys[number]]: unknown }, input, ctx)
  }

  const config_meta: Record<string, unknown> = { keys: [...keys] }
  if (options?.name !== undefined) config_meta['display_name'] = options.name

  return {
    id,
    kind: 'use',
    config: config_meta,
    ...description_meta(options?.description),
    run: run_fn,
  }
}

register_traced_kind('scope')

register_traced_kind('stash')

register_traced_kind('use')
