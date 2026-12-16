/**
 * Runner.
 *
 * Dispatches a step to its kind-specific handler. `runner.ts` contains no
 * composer-specific logic beyond a Map lookup on `step.kind`; each composer
 * file registers its handler at module load via `register_traced_kind(...)`.
 *
 * `run(flow, input, options?)` constructs a fresh `RunContext` per top-level
 * call, installs process signal handlers (opt-out via options), forwards an
 * optional caller-supplied `AbortSignal` into the run, and guarantees cleanup
 * handlers execute in LIFO order on success, failure, or abort.
 *
 * A SIGINT or SIGTERM aborts only the runs that installed the handlers. A run
 * started with `install_signal_handlers: false` keeps going through a signal,
 * even while another run's handlers are installed, because opting out says
 * the host forwards cancellation itself, through `abort`.
 *
 * `run.stream(flow, input, options?)` is a secondary entry point returning
 * `{ events, result }`. Streaming is purely observational; the step graph is
 * identical to `run(...)`.
 */

import { randomUUID } from 'node:crypto'
import { create_cleanup_registry } from './cleanup.js'
import { describe } from './describe.js'
import { resolve_display_name } from './display_name.js'
import { aborted_error, duplicate_suspend_id_error, suspended_error } from './errors.js'
import { create_streaming_channel, STREAMING_HIGH_WATER_MARK } from './streaming.js'
import { check_suspend_ids, same_input_as } from './suspend_ids.js'
import { failure_meta } from '#policy'
import type {
  AnyStep,
  CheckpointStore,
  RunContext,
  Step,
  TrajectoryEvent,
  TrajectoryLogger,
} from './types.js'

type Dispatcher = (
  flow: AnyStep,
  input: unknown,
  ctx: RunContext,
) => Promise<unknown>

const dispatch = new Map<string, Dispatcher>()

// The gates each resumed run holds resume data for and hasn't reached yet, by
// run id. A step marked `side_effect` that starts while its run still has one
// is redoing work that an earlier attempt already did.
const unreached_gates = new Map<string, Set<string>>()

// The resume data each run has taken, by run id: for each suspend id, the
// test that a later reach's input has to pass, since the one datum answered
// the input it was taken for.
const taken_data = new Map<string, Map<string, (input: unknown) => boolean>>()

/**
 * Register the dispatch handler for a step kind.
 *
 * Composer files call this via `register_traced_kind` at module load, which is
 * how the runner stays free of composer-specific logic.
 */
function register_kind(kind: string, fn: Dispatcher): void {
  dispatch.set(kind, fn)
}

/**
 * Register the standard span-wrapping dispatch handler for a composer kind.
 *
 * Every composer wraps `flow.run` in a span identically; this centralizes that
 * boilerplate and threads span parentage: the span opens with the current
 * `ctx.parent_span_id` as its parent, and `flow.run` receives a child context
 * whose `parent_span_id` is this span. Children dispatched from within
 * (including concurrent ones under `parallel`/`map`, which spread the context)
 * therefore nest correctly instead of leaving `parent_span_id` unpopulated.
 */
export function register_traced_kind(kind: string): void {
  register_kind(kind, async (flow, input, ctx) => {
    const label = resolve_display_name(flow, kind)
    const span_meta: Record<string, unknown> = { id: flow.id }
    if (ctx.parent_span_id !== undefined) {
      span_meta['parent_span_id'] = ctx.parent_span_id
    }
    const span_id = ctx.trajectory.start_span(label, span_meta)
    if (flow.meta?.side_effect === true) record_replay(flow, ctx, span_id)
    const child_ctx: RunContext = { ...ctx, parent_span_id: span_id }
    try {
      // The dispatch table is the type-erasure boundary: `dispatch_step`
      // pairs each step with the input its parent produced for it, a pairing
      // `AnyStep` (input `never`) cannot carry, so the call re-asserts it.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const out = await flow.run(input as never, child_ctx)
      ctx.trajectory.end_span(span_id, { id: flow.id })
      return out
    } catch (err) {
      ctx.trajectory.end_span(span_id, { id: flow.id, ...error_meta(err) })
      throw err
    }
  })
}

/**
 * Record a `step_replayed` event for `flow`, a step marked `side_effect`, when
 * it starts before its run has reached every gate the run was resumed with.
 * The event names the gates still ahead, and it carries the step's own span.
 */
function record_replay(flow: AnyStep, ctx: RunContext, span_id: string): void {
  const unreached = unreached_gates.get(ctx.run_id)
  if (unreached === undefined) return
  ctx.trajectory.record({
    kind: 'step_replayed',
    step_id: flow.id,
    span_id,
    suspend_ids: [...unreached],
  })
}

/**
 * Note that a run has reached `suspend_ids`: a `suspend` consumed its resume
 * data, or a checkpoint hit stood in for the gates inside it. Once a run has
 * reached all of them, nothing it runs afterwards is a replay.
 */
export function mark_gates_reached(ctx: RunContext, suspend_ids: Iterable<string>): void {
  const unreached = unreached_gates.get(ctx.run_id)
  if (unreached === undefined) return
  for (const id of suspend_ids) unreached.delete(id)
  if (unreached.size === 0) unreached_gates.delete(ctx.run_id)
}

/**
 * Note that a `suspend` took its resume datum for `input`. The first take of
 * `suspend_id` in a run keeps a test of its input. A later take on the same
 * input passes, since a `retry` ran the step again, and one on another input
 * throws `duplicate_suspend_id_error` with `reason: 'reached_twice'`, since
 * the run's one datum for the id answered the first.
 */
export function note_datum_taken(ctx: RunContext, suspend_id: string, input: unknown): void {
  const taken = taken_data.get(ctx.run_id) ?? new Map<string, (input: unknown) => boolean>()
  taken_data.set(ctx.run_id, taken)
  const same = taken.get(suspend_id)
  if (same === undefined) {
    taken.set(suspend_id, same_input_as(input))
  } else if (!same(input)) {
    throw new duplicate_suspend_id_error(suspend_id, 'reached_twice')
  }
}

/**
 * Start tracking the gates a run was resumed with, the ones `resume_data`
 * holds a value for. A run started without any is never replaying.
 */
function track_resumed_gates(
  run_id: string,
  resume_data: Readonly<Record<string, unknown>> | undefined,
): void {
  const resumed = Object.entries(resume_data ?? {})
    .filter(([, value]) => value !== undefined)
    .map(([id]) => id)
  if (resumed.length > 0) unreached_gates.set(run_id, new Set(resumed))
}

/**
 * Project an escaping error onto trajectory meta fields.
 *
 * `error` is always present (the message); `error_name` and `error_kind`
 * surface the class name and the `kind` discriminant the typed error classes
 * carry, so a consumer can classify a failure without regex-matching the
 * message. `error_path` is the chain of step ids the error crossed below this
 * point, already accumulated on the error by `prepend_path` as it bubbled up.
 * `error_status`, `error_attempts`, `error_cause_kind`, and
 * `error_retry_after_ms` copy what a provider error carries (see
 * `failure_meta`).
 */
function error_meta(err: unknown): Record<string, unknown> {
  const meta: Record<string, unknown> = {
    error: err instanceof Error ? err.message : String(err),
  }
  if (err instanceof Error && err.name.length > 0) meta['error_name'] = err.name
  if (err !== null && typeof err === 'object') {
    const kind = Reflect.get(err, 'kind')
    if (typeof kind === 'string') meta['error_kind'] = kind
    const path = Reflect.get(err, 'path')
    if (Array.isArray(path)) {
      meta['error_path'] = path.filter((v): v is string => typeof v === 'string')
    }
  }
  return { ...meta, ...failure_meta(err) }
}

export type RunOptions = {
  // Default true. False keeps the run out of the set that a SIGINT or SIGTERM
  // aborts, and leaves the process's signal handling to the host.
  readonly install_signal_handlers?: boolean
  readonly trajectory?: TrajectoryLogger
  readonly checkpoint_store?: CheckpointStore
  readonly resume_data?: Readonly<Record<string, unknown>>
  // A caller-owned cancellation source (HTTP request, queue shutdown, MCP
  // request, AbortSignal.timeout). When it fires the run aborts with its
  // reason, composing with the internal controller and the process signal
  // handlers rather than replacing them.
  readonly abort?: AbortSignal
  /**
   * Record each model call's chunks as `model_chunk` events on the run's
   * trajectory, as `run.stream` does, without the stream. No channel or
   * buffer comes with it, so the chunks reach `trajectory` synchronously and
   * in order. `durable` passes it through; default: false.
   */
  readonly record_chunks?: boolean
}

export type StreamingRunHandle<o> = {
  readonly events: AsyncIterable<TrajectoryEvent>
  readonly result: Promise<o>
}

// Only the runs that installed the signal handlers, so a signal never aborts
// a run whose host opted out.
const signal_runs = new Set<AbortController>()
let signal_handler_installed = false
let sigint_handler: (() => void) | null = null
let sigterm_handler: (() => void) | null = null

/**
 * Build the handler for one process signal: it aborts every run that installed
 * the handlers with an `aborted_error` that names the signal.
 */
function abort_all_on(signal_name: string): () => void {
  return () => {
    for (const controller of signal_runs) {
      controller.abort(new aborted_error(`received ${signal_name}`, { reason: { signal: signal_name } }))
    }
  }
}

/**
 * Install process-wide SIGINT/SIGTERM handlers once.
 *
 * The handlers abort every run that installed them with an `aborted_error`
 * naming the signal, so a Ctrl-C tears down those flows through the normal
 * abort/cleanup path instead of killing the process mid-step.
 */
function ensure_signal_handlers(): void {
  if (signal_handler_installed) return
  signal_handler_installed = true
  sigint_handler = abort_all_on('SIGINT')
  sigterm_handler = abort_all_on('SIGTERM')
  process.on('SIGINT', sigint_handler)
  process.on('SIGTERM', sigterm_handler)
}

/**
 * Remove the process signal handlers once the last run that installed them
 * settles.
 *
 * Keeps a library embed from leaving stray `process.on` listeners behind
 * after all runs complete.
 */
function release_signal_handlers(): void {
  if (!signal_handler_installed) return
  if (signal_runs.size > 0) return
  signal_handler_installed = false
  if (sigint_handler) process.off('SIGINT', sigint_handler)
  if (sigterm_handler) process.off('SIGTERM', sigterm_handler)
  sigint_handler = null
  sigterm_handler = null
}

const noop_logger: TrajectoryLogger = {
  record: () => {},
  start_span: (name) => `${name}:${randomUUID().slice(0, 8)}`,
  end_span: () => {},
}

/**
 * Wrap a logger so every emitted event automatically carries `run_id` and a
 * `ts` (epoch milliseconds) stamped at emission.
 *
 * The viewer and other downstream consumers multiplex events across runs by
 * `run_id` and reconstruct real timing from `ts` instead of fabricating it at
 * ingest. Either field already present on an event or its meta is preserved;
 * we never overwrite a caller-supplied value.
 */
function decorate_logger(inner: TrajectoryLogger, run_id: string): TrajectoryLogger {
  const stamp_meta = (
    meta: Record<string, unknown> | undefined,
  ): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...meta }
    if (!('run_id' in out)) out['run_id'] = run_id
    if (!('ts' in out)) out['ts'] = Date.now()
    return out
  }
  return {
    record: (event) => {
      if ('run_id' in event && 'ts' in event) {
        inner.record(event)
        return
      }
      const extra: Record<string, unknown> = {}
      if (!('run_id' in event)) extra['run_id'] = run_id
      if (!('ts' in event)) extra['ts'] = Date.now()
      inner.record({ ...event, ...extra })
    },
    start_span: (name, meta) => inner.start_span(name, stamp_meta(meta)),
    end_span: (id, meta) => {
      inner.end_span(id, stamp_meta(meta))
    },
  }
}

/**
 * Route a step to its registered kind handler.
 *
 * This is the single entry point composers use to run children. On failure
 * the step's id is prepended to the error's `path`, so an error surfacing
 * from a deep tree carries the chain of step ids it crossed.
 */
export async function dispatch_step<i, o>(
  flow: Step<i, o>,
  input: i,
  ctx: RunContext,
): Promise<o> {
  throw_if_aborted(ctx)
  const handler = dispatch.get(flow.kind)
  if (!handler) {
    throw new Error(`unknown step kind: ${flow.kind} (step id: ${flow.id})`)
  }
  try {
    const result = await handler(flow, input, ctx)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return result as o
  } catch (err) {
    prepend_path(err, flow.id)
    throw err
  }
}

/**
 * Prepend a step id to the `path` array carried on an error object.
 *
 * Mutates the error in place so the path accumulates as the error bubbles up
 * through nested dispatches. Non-object errors are left untouched.
 */
function prepend_path(err: unknown, id: string): void {
  if (err === null || typeof err !== 'object') return
  const existing = Reflect.get(err, 'path')
  const next: string[] = Array.isArray(existing)
    ? [id, ...existing.filter((v): v is string => typeof v === 'string')]
    : [id]
  Reflect.set(err, 'path', next)
}

/**
 * Throw the abort reason if the context has been cancelled. Composers that
 * iterate over children (`sequence`, `scope`, `loop`) call this between steps
 * so a pending abort is honored before the next child starts, not only when a
 * downstream dispatch happens to observe it.
 */
export function throw_if_aborted(ctx: RunContext): void {
  if (!ctx.abort.aborted) return
  const reason = ctx.abort.reason
  throw reason instanceof Error ? reason : new aborted_error('aborted', { reason })
}

/**
 * Install a fan-out abort listener over a set of child controllers: when
 * `ctx.abort` fires, every controller currently in `controllers` is aborted
 * with the same reason. An already-aborted parent fires immediately instead
 * of registering a listener.
 *
 * Concurrent composers (`map`, `parallel`) use this to propagate a parent
 * abort into each in-flight child's composed signal. `controllers` is read by
 * reference, so a caller that appends to the array after installing (as
 * `map` does per newly started item) is still covered by later aborts.
 * Returns the listener so the caller can remove it once its children settle.
 */
export function install_abort_fan_out(
  ctx: RunContext,
  controllers: ReadonlyArray<AbortController>,
): () => void {
  const on_parent_abort = (): void => {
    for (const c of controllers) c.abort(ctx.abort.reason)
  }
  if (ctx.abort.aborted) {
    on_parent_abort()
  } else {
    ctx.abort.addEventListener('abort', on_parent_abort, { once: true })
  }
  return on_parent_abort
}

/**
 * Forward a caller-owned AbortSignal into the run's internal controller and
 * return an unlink function. The reason is preserved so the original
 * cancellation cause propagates out of `run`. The listener is `once` and the
 * returned unlink is called when the run settles, so a long-lived host (an MCP
 * server, an HTTP worker) firing many short runs against one external signal
 * does not accumulate listeners.
 */
function link_external_abort(
  controller: AbortController,
  external: AbortSignal | undefined,
): () => void {
  if (external === undefined) return () => {}
  if (external.aborted) {
    controller.abort(external.reason)
    return () => {}
  }
  const on_abort = (): void => {
    controller.abort(external.reason)
  }
  external.addEventListener('abort', on_abort, { once: true })
  return () => {
    external.removeEventListener('abort', on_abort)
  }
}

type StartResult<o> = {
  readonly events: AsyncIterable<TrajectoryEvent>
  readonly result: Promise<o>
}

/**
 * Construct a run context and execute a flow to settlement.
 *
 * Shared engine behind `run` and `run.stream`; `high_water_mark` selects the
 * mode (null means no streaming channel). `ctx.streaming` is on when a
 * channel is, and when `record_chunks` asks for chunks without one. Owns the
 * full run lifecycle:
 * abort wiring, logger decoration, cleanup registration, signal handlers,
 * the `flow_structure` event that opens an observed run, and the
 * settle-time teardown ordering (cleanup handlers first, then unlinking and
 * stream close).
 */
function start_run<i, o>(
  flow: Step<i, o>,
  input: i,
  options: RunOptions,
  high_water_mark: number | null,
): StartResult<o> {
  const install_signal_handlers = options.install_signal_handlers !== false
  const base_logger = options.trajectory ?? noop_logger
  const has_channel = high_water_mark !== null
  const streaming = has_channel || options.record_chunks === true

  const controller = new AbortController()
  const unlink_abort = link_external_abort(controller, options.abort)
  const run_id = randomUUID()

  let stream_events: AsyncIterable<TrajectoryEvent> = empty_async_iterable()
  let close_stream: (() => void) | null = null
  let inner: TrajectoryLogger = base_logger

  if (has_channel) {
    // Decorate must wrap the streaming channel, not the reverse: the channel
    // enqueues a copy of each event for `run.stream` consumers, so it has to
    // see the events after `decorate_logger` has stamped `ts` and `run_id`.
    const channel = create_streaming_channel(base_logger, high_water_mark)
    inner = channel.logger
    stream_events = channel.events
    close_stream = channel.close
  }

  const logger: TrajectoryLogger = decorate_logger(inner, run_id)

  // Structure is worth its one describe() walk only when something will see
  // it: a real logger, or a run.stream() consumer reading the channel.
  if (options.trajectory !== undefined || has_channel) {
    logger.record({ kind: 'flow_structure', structure: describe.json(flow) })
  }

  const cleanup = create_cleanup_registry(logger)

  const ctx: RunContext = {
    run_id,
    trajectory: logger,
    state: new Map(),
    abort: controller.signal,
    emit: (event) => {
      logger.record({ ...event, kind: 'emit' })
    },
    on_cleanup: (fn) => {
      cleanup.register(fn)
    },
    call<ci, co>(this: RunContext, s: Step<ci, co>, child_input: ci): Promise<co> {
      throw_if_aborted(this)
      return dispatch_step(s, child_input, this)
    },
    checkpoint_store: options.checkpoint_store,
    resume_data: options.resume_data,
    streaming,
  }

  track_resumed_gates(run_id, options.resume_data)
  if (install_signal_handlers) {
    signal_runs.add(controller)
    ensure_signal_handlers()
  }

  const result = (async (): Promise<o> => {
    let terminal: TrajectoryEvent = { kind: 'run_end', status: 'done' }
    try {
      // Honor an external signal that was already aborted at call time, so the
      // run rejects without dispatching even when the flow is a single leaf
      // step that never reaches a cooperative abort check.
      throw_if_aborted(ctx)
      // A flow that holds one suspend id in two places is refused before any
      // step runs, and the refusal ends the run as failed like any other.
      check_suspend_ids(flow)
      return await dispatch_step(flow, input, ctx)
    } catch (err) {
      let thrown: unknown = err
      if (controller.signal.aborted && !(err instanceof aborted_error)) {
        const reason = controller.signal.reason
        if (reason instanceof aborted_error) thrown = reason
      }
      // A caller may abort with a plain-Error cause, which surfaces verbatim
      // rather than as aborted_error; identity with the signal reason is what
      // marks that ending as a cancellation rather than a failure.
      const was_aborted =
        thrown instanceof aborted_error ||
        (controller.signal.aborted && thrown === controller.signal.reason)
      terminal = run_end_event(thrown, was_aborted)
      throw thrown
    } finally {
      try {
        await cleanup.run_all()
      } finally {
        // Recorded after cleanup so run_end is the true last event of the
        // run, and before the stream closes so `run.stream` consumers see it.
        logger.record(terminal)
        unreached_gates.delete(run_id)
        // Stryker disable next-line CallExpression: a run id is never used again, so a note left behind changes no later run, and dropping it only keeps the map from growing.
        taken_data.delete(run_id)
        unlink_abort()
        signal_runs.delete(controller)
        release_signal_handlers()
        if (close_stream) close_stream()
      }
    }
  })()

  return { events: stream_events, result }
}

/**
 * Build the terminal `run_end` event for a run that did not complete.
 *
 * Control-flow endings get their own statuses (`aborted`, `suspended`) so a
 * consumer never has to sniff error text to tell a cancellation or a pending
 * approval from a real failure; only `failed` carries the full error meta.
 */
function run_end_event(err: unknown, was_aborted: boolean): TrajectoryEvent {
  if (err instanceof suspended_error) {
    return { kind: 'run_end', status: 'suspended', suspend_id: err.suspend_id }
  }
  if (was_aborted) {
    return {
      kind: 'run_end',
      status: 'aborted',
      error: err instanceof Error ? err.message : String(err),
    }
  }
  return { kind: 'run_end', status: 'failed', ...error_meta(err) }
}

/**
 * Build an async iterable that is immediately done.
 *
 * Non-streaming runs hand this to callers so the `events` field always has
 * the same shape regardless of mode.
 */
function empty_async_iterable(): AsyncIterable<TrajectoryEvent> {
  return {
    [Symbol.asyncIterator]() {
      return {
        next: (): Promise<IteratorResult<TrajectoryEvent>> =>
          Promise.resolve({ value: undefined, done: true } as IteratorResult<TrajectoryEvent>),
      }
    },
  }
}

/**
 * Execute a flow and resolve with its final output.
 */
async function run_impl<i, o>(
  flow: Step<i, o>,
  input: i,
  options: RunOptions = {},
): Promise<o> {
  const { result } = start_run(flow, input, options, null)
  return result
}

/**
 * Execute a flow while exposing its trajectory events as an async iterable.
 */
function run_stream<i, o>(
  flow: Step<i, o>,
  input: i,
  options: RunOptions = {},
): StreamingRunHandle<o> {
  const { events, result } = start_run(flow, input, options, STREAMING_HIGH_WATER_MARK)
  return { events, result }
}

export type RunOutcome<o> =
  | { readonly kind: 'done'; readonly output: o }
  | {
      readonly kind: 'suspended'
      readonly id: string
      // Whatever the suspend gate raised (for the built-in `suspend` composer,
      // `{ input }`), so a driver loop can render what awaits approval without
      // re-running the flow. `unknown` because gates declare no payload type.
      readonly payload: unknown
      // How long the gate waits before its deadline passes, present when the
      // gate set one. The caller owns the timer and the clock it starts.
      readonly deadline_ms?: number
      readonly resume: (data: unknown) => Promise<RunOutcome<o>>
    }

/**
 * Execute a flow, reporting suspension as a typed outcome instead of a
 * thrown `suspended_error`.
 *
 * Resolves `{ kind: 'done', output }` on completion. When a `suspend` gate
 * fires, resolves `{ kind: 'suspended', id, payload, resume }` where `id` is
 * the gate's suspend id, `payload` is what the gate raised on its
 * `suspended_error` (plus `deadline_ms`, when the gate set one), and
 * `resume(data)` re-runs the flow from the original
 * input with `resume_data[id] = data` merged over the caller's options: the
 * same full re-run semantics as calling `run` again yourself, so pure
 * prefixes replay and `checkpoint`ed steps are served from the store. The
 * returned promise resolves to the next outcome, so a flow with several
 * gates is driven by awaiting `resume` repeatedly. Real errors still throw,
 * from the initial call and from `resume` alike.
 */
async function run_until_suspended<i, o>(
  flow: Step<i, o>,
  input: i,
  options: RunOptions = {},
): Promise<RunOutcome<o>> {
  try {
    return { kind: 'done', output: await run_impl(flow, input, options) }
  } catch (err) {
    if (!(err instanceof suspended_error)) throw err
    const id = err.suspend_id
    return {
      kind: 'suspended',
      id,
      payload: err.payload,
      ...(err.deadline_ms === undefined ? {} : { deadline_ms: err.deadline_ms }),
      resume: (data) =>
        run_until_suspended(flow, input, {
          ...options,
          resume_data: { ...options.resume_data, [id]: data },
        }),
    }
  }
}

/**
 * The public entry point for executing a flow.
 *
 * Callable as `run(flow, input, options?)` for a plain result,
 * `run.stream(flow, input, options?)` for `{ events, result }`, or
 * `run.until_suspended(flow, input, options?)` for a `RunOutcome` that
 * carries suspension as data. All share one implementation, so every entry
 * point runs the same graph identically.
 */
export const run: typeof run_impl & {
  stream: typeof run_stream
  until_suspended: typeof run_until_suspended
} = Object.assign(run_impl, {
  stream: run_stream,
  until_suspended: run_until_suspended,
})
