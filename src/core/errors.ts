/**
 * Typed errors for the composition layer.
 *
 * This is the only source file in the core layer that uses the `class`
 * keyword. `Error` is a built-in and `instanceof` branching is how composers
 * like `retry` and `fallback` distinguish failure modes.
 *
 * Every class declares an optional `path`: the chain of step ids the error
 * crossed while bubbling through dispatch. The runner attaches it via
 * Reflect.set (`prepend_path` in runner.ts), so the `declare` modifier types
 * what arrives without emitting a field; construction never sets it.
 */

import type { SchemaIssue } from '#schema'

export class timeout_error extends Error {
  readonly kind = 'timeout_error' as const;
  declare readonly path?: ReadonlyArray<string>;
  readonly timeout_ms: number;
  constructor(message: string, timeout_ms: number) {
    super(message)
    this.name = 'timeout_error'
    this.timeout_ms = timeout_ms
  }
}

export class suspended_error extends Error {
  readonly kind = 'suspended_error' as const;
  declare readonly path?: ReadonlyArray<string>;
  readonly suspend_id: string;
  readonly payload: unknown;
  // How long the gate waits for its resume before its deadline passes, when it
  // set one. A driver that outlives the process schedules the timer from it.
  readonly deadline_ms: number | undefined;
  constructor(suspend_id: string, payload: unknown, message?: string, deadline_ms?: number) {
    super(message ?? `suspended at ${suspend_id}`)
    this.name = 'suspended_error'
    this.suspend_id = suspend_id
    this.payload = payload
    this.deadline_ms = deadline_ms
  }
}

export class resume_validation_error extends Error {
  readonly kind = 'resume_validation_error' as const;
  declare readonly path?: ReadonlyArray<string>;
  readonly issues: ReadonlyArray<SchemaIssue>;
  // The gate whose resume data failed, so a driver can reject that one event
  // and leave the run waiting at the gate.
  readonly suspend_id: string | undefined;
  constructor(message: string, issues: ReadonlyArray<SchemaIssue>, suspend_id?: string) {
    super(message)
    this.name = 'resume_validation_error'
    this.issues = issues
    this.suspend_id = suspend_id
  }
}

export class flow_changed_error extends Error {
  readonly kind = 'flow_changed_error' as const;
  declare readonly path?: ReadonlyArray<string>;
  readonly run_id: string;
  // Fingerprints of the flow's shape: the one the run started with, and the
  // one it was just asked to continue on.
  readonly started_on: string;
  readonly continued_on: string;
  constructor(run_id: string, started_on: string, continued_on: string) {
    super(
      `durable run ${run_id} started on a flow of another shape (${started_on}, now ${continued_on}): finish it on the flow it started with, delete it, or drive it with on_flow_change: 'replay'`,
    )
    this.name = 'flow_changed_error'
    this.run_id = run_id
    this.started_on = started_on
    this.continued_on = continued_on
  }
}

/**
 * What a `gate_result_error` says for `reason`: which gate resumed, why the
 * result it showed can't be served, and what to do about it.
 */
function gate_result_message(
  suspend_id: string,
  reason: gate_result_error['reason'],
  cause: unknown,
): string {
  if (reason === 'read_error') {
    const detail = cause instanceof Error ? cause.message : String(cause)
    return `gate ${suspend_id} resumed, and its store failed to read the result that it showed (${detail}): resume the run again once the store reads, since the approval is still in its resume data`
  }
  if (reason === 'unverified') {
    return `durable run ${String(cause)} has no verified result for gate ${suspend_id}: reconcile previous effects and request fresh approval under a new run id`
  }
  if (reason === 'missing') {
    return `gate ${suspend_id} resumed, and its store no longer holds the result that it showed: delete the run and start it again`
  }
  return `gate ${suspend_id} resumed with no store to serve the result that it showed: give the gate a store or the run a checkpoint_store, or use a plain suspend when the step is cheap and deterministic`
}

export class gate_result_error extends Error {
  readonly kind = 'gate_result_error' as const;
  declare readonly path?: ReadonlyArray<string>;
  readonly suspend_id: string;
  // An old run can also lack proof of which result the approver saw.
  readonly reason: 'read_error' | 'missing' | 'no_store' | 'unverified';
  constructor(suspend_id: string, reason: gate_result_error['reason'], cause?: unknown) {
    super(gate_result_message(suspend_id, reason, cause), cause === undefined ? undefined : { cause })
    this.name = 'gate_result_error'
    this.suspend_id = suspend_id
    this.reason = reason
  }
}

type DuplicateSuspendIdDetail = {
  // Each place's path of step ids from the root, for `declared_twice`.
  readonly paths?: ReadonlyArray<ReadonlyArray<string>>
  // How the message names each place, when a path alone doesn't tell two
  // places apart. Each path's ids, joined, by default.
  readonly labels?: ReadonlyArray<string>
  // Whether two of the places sit in different arms of one `branch`.
  readonly at_branch?: boolean
}

/**
 * What a `duplicate_suspend_id_error` says: where the id sits more than
 * once, or that a run reached it again on another input, and what to do
 * about it.
 */
function duplicate_suspend_id_message(
  suspend_id: string,
  reason: duplicate_suspend_id_error['reason'],
  paths: ReadonlyArray<ReadonlyArray<string>>,
  detail: DuplicateSuspendIdDetail,
): string {
  if (reason === 'reached_twice') {
    return `suspend ${suspend_id} was reached again in this run with another input, and its resume data answered the first one: a suspend takes one decision per run, so approve a map's batch at a gate before the map, or a loop's result at a gate after it`
  }
  const places = detail.labels ?? paths.map((path) => path.join(' > '))
  const arms =
    detail.at_branch === true
      ? "; only one arm of a branch runs, but a resume replays its condition, so each arm's gate needs an id of its own"
      : ''
  return `suspend id ${JSON.stringify(suspend_id)} is used in ${places.length} places (${places.join(', ')}): resume data is keyed by id, so give each suspend and gate an id of its own${arms}`
}

export class duplicate_suspend_id_error extends Error {
  readonly kind = 'duplicate_suspend_id_error' as const;
  declare readonly path?: ReadonlyArray<string>;
  readonly suspend_id: string;
  // `declared_twice`: the flow holds the id in two or more places, refused
  // before the run starts. `reached_twice`: the run reached the id again on
  // another input, and its one datum answered the first.
  readonly reason: 'declared_twice' | 'reached_twice';
  // For `declared_twice`, each place's path of step ids from the root, and
  // empty for `reached_twice`.
  readonly paths: ReadonlyArray<ReadonlyArray<string>>;
  constructor(
    suspend_id: string,
    reason: duplicate_suspend_id_error['reason'],
    detail: DuplicateSuspendIdDetail = {},
  ) {
    const paths = detail.paths ?? []
    super(duplicate_suspend_id_message(suspend_id, reason, paths, detail))
    this.name = 'duplicate_suspend_id_error'
    this.suspend_id = suspend_id
    this.reason = reason
    this.paths = paths
  }
}

export class run_not_found_error extends Error {
  readonly kind = 'run_not_found_error' as const;
  declare readonly path?: ReadonlyArray<string>;
  readonly run_id: string;
  constructor(run_id: string) {
    super(`no durable run ${run_id}: start it before resuming it`)
    this.name = 'run_not_found_error'
    this.run_id = run_id
  }
}

export class describe_cycle_error extends Error {
  readonly kind = 'describe_cycle_error' as const;
  declare readonly path?: ReadonlyArray<string>;
  readonly step_id: string;
  constructor(step_id: string, message?: string) {
    super(message ?? `describe: cycle detected at step id: ${step_id}`)
    this.name = 'describe_cycle_error'
    this.step_id = step_id
  }
}

export class aborted_error extends Error {
  readonly kind = 'aborted_error' as const;
  declare readonly path?: ReadonlyArray<string>;
  readonly reason?: unknown;
  // An engine tool-loop position, meaningful only when the abort interrupted a
  // model turn. Core-origin aborts (signals, caller AbortSignals) leave it
  // undefined rather than fabricating index 0.
  readonly step_index?: number;
  readonly tool_call_in_flight?: { id: string; name: string };
  constructor(
    message = 'aborted',
    metadata: {
      reason?: unknown
      step_index?: number
      tool_call_in_flight?: { id: string; name: string }
    } = {},
  ) {
    super(message)
    this.name = 'aborted_error'
    if (metadata.reason !== undefined) this.reason = metadata.reason
    if (metadata.step_index !== undefined) this.step_index = metadata.step_index
    if (metadata.tool_call_in_flight !== undefined) {
      this.tool_call_in_flight = metadata.tool_call_in_flight
    }
  }
}

/**
 * Whether a drive stopped on an abort. A step can throw the signal's
 * reason directly. A Node timer throws an `AbortError` that keeps that
 * reason as its cause, so an abort from another timer stays a failure.
 */
export function is_abort(err: unknown, signal: AbortSignal): boolean {
  if (err instanceof aborted_error) return true
  if (!signal.aborted) return false
  return err === signal.reason || (err instanceof Error && err.name === 'AbortError' && err.cause === signal.reason)
}

/**
 * A composer must let the driver handle a pause, cancellation, refused
 * answer or unreadable approval. A backup could otherwise finish a run
 * that still needs the caller's attention.
 *
 * Kept internal to core: not re-exported by index.ts, so it does not
 * widen the public surface.
 */
export function is_control_flow_error(
  err: unknown,
): err is suspended_error | aborted_error | resume_validation_error | gate_result_error {
  return err instanceof suspended_error || err instanceof aborted_error ||
    err instanceof resume_validation_error || err instanceof gate_result_error
}

/**
 * Read the step-id path off any error that crossed the runner's dispatch.
 *
 * The runner attaches `path` to whatever escapes a step, including
 * user-thrown errors the declared class fields cannot type, so a catch block
 * needs a narrowing read rather than a cast. Returns the ids only when the
 * property is present and well-formed (an all-string array); anything else,
 * including non-object inputs, is `undefined`.
 */
export function error_path(err: unknown): ReadonlyArray<string> | undefined {
  if (err === null || typeof err !== 'object') return undefined
  const path: unknown = Reflect.get(err, 'path')
  if (!Array.isArray(path)) return undefined
  const entries: ReadonlyArray<unknown> = path
  const ids = entries.filter((v): v is string => typeof v === 'string')
  return ids.length === entries.length ? ids : undefined
}
