/**
 * Shared type surface for the composition layer.
 *
 * These types are the public value contract between composers, the runner,
 * and adapter packages (observability, stores,
 * engine). Adapter packages import types from here; nothing in
 * this file imports from any adapter.
 *
 * Type aliases and interfaces use PascalCase, per the naming convention.
 * Value-level identifiers (field names, function parameter names) remain
 * snake_case; those are the value contract, not the type contract.
 */

export type TrajectoryEvent = {
  readonly kind: string
  readonly span_id?: string | undefined
  // Epoch milliseconds, stamped at emission by the runner's logger wrapper.
  // Optional in the type so external loggers and literal constructors stay
  // valid; guaranteed in practice for events flowing through `run`.
  readonly ts?: number | undefined
  readonly [key: string]: unknown
}

export type TrajectoryLogger = {
  readonly record: (event: TrajectoryEvent) => void
  readonly start_span: (name: string, meta?: Record<string, unknown>) => string
  readonly end_span: (id: string, meta?: Record<string, unknown>) => void
}

/**
 * Where checkpointed results, and a durable run's own records, are kept.
 *
 * `get`, `set`, and `delete` are the whole contract `checkpoint` needs. A
 * stored `null` or `undefined` reads as a miss, and so should a value the
 * store can't read back whole.
 *
 * The rest are optional capabilities, and `durable` needs all five. `scope`
 * hands out a store whose keys, claims, and nested scopes are disjoint from
 * this one's, and the same prefix always reaches the same data. `claim` takes
 * `key` for `owner` until `ttl_ms` passes and resolves true when the caller
 * owns it afterwards: the key was free, its last claim expired or was
 * released, or `owner` already held it (a renewal, which restarts the clock).
 * It resolves false while another owner holds the key. `release` frees a
 * claim `owner` holds and does nothing otherwise. Claims live apart from
 * values, so a claim never changes what `get` returns and `set` or `delete`
 * never touch a claim.
 *
 * `get_versioned` and `set_if` are the store's compare-and-set. A version is
 * opaque, and a store may derive it from the content, as an S3 ETag is, so
 * writing the same bytes twice can leave it where it was. `set_if` is atomic
 * against every write to the key, `set` and `delete` included. Of several
 * writers that race on one version exactly one wins, and of several that race
 * to create an absent key exactly one creates it. `delete`, and a scope's
 * `clear`, make a key absent, so a create lands on it again. A version read
 * in one scope never satisfies a condition in another.
 * `checkpoint_store_conformance` in `fascicle/testing` checks a store against
 * all of this.
 */
export type CheckpointStore = {
  /** A durable driver pins a gate's raw result when it commits the suspension. */
  readonly approval?: {
    readonly remember: (id: string, value: unknown) => Promise<void>
    readonly read: (id: string) => Promise<unknown>
  }
  readonly get: (key: string) => Promise<unknown>
  readonly set: (key: string, value: unknown) => Promise<void>
  readonly delete: (key: string) => Promise<void>
  readonly scope?: (prefix: string) => ScopedCheckpointStore
  readonly claim?: (key: string, owner: string, ttl_ms: number) => Promise<boolean>
  readonly release?: (key: string, owner: string) => Promise<void>
  /**
   * The value at `key` and the version it was read at, or `undefined` when
   * nothing is stored there. A stored `null`, or a value that can't be read
   * back whole, reads as `{ value: undefined, version }`, so a writer can still
   * replace it on that version.
   */
  readonly get_versioned?: (key: string) => Promise<Versioned | undefined>
  /**
   * Write `value` only while the key is still at `expected`, or only while
   * nothing is stored there when `expected` is `null`. Resolves true when it
   * wrote and false on a conflict. A conflict never throws, and a failure to
   * reach the store does.
   */
  readonly set_if?: (key: string, value: unknown, expected: string | null) => Promise<boolean>
}

/**
 * A stored value and the version it was read at. The version changes
 * whenever the stored value changes, and `set_if` takes it back as the
 * condition on a write.
 */
export type Versioned = {
  readonly value: unknown
  readonly version: string
}

/**
 * A store reached through `scope(prefix)`. It can scope again, and `clear`
 * deletes every value, claim, and nested scope under its prefix while leaving
 * its parent and its siblings alone. A cleared scope stays usable.
 */
export type ScopedCheckpointStore = Omit<CheckpointStore, 'scope'> & {
  readonly scope: (prefix: string) => ScopedCheckpointStore
  readonly clear: () => Promise<void>
}

export type CleanupFn = () => Promise<void> | void

export type RunContext = {
  readonly run_id: string
  readonly trajectory: TrajectoryLogger
  readonly state: ReadonlyMap<string, unknown>
  readonly parent_span_id?: string | undefined
  readonly abort: AbortSignal
  readonly emit: (event: Record<string, unknown>) => void
  readonly on_cleanup: (fn: CleanupFn) => void
  // Invoke another Step from inside a step body with spans, error paths, and
  // abort checks intact. Declared with a `this` parameter so the method
  // resolves against whichever derived context it is invoked on (contexts are
  // spread-copied per span level), and so a destructured bare `call` is a
  // compile error instead of a silently detached dispatch.
  readonly call: <ci, co>(this: RunContext, s: Step<ci, co>, input: ci) => Promise<co>
  readonly checkpoint_store?: CheckpointStore | undefined
  readonly resume_data?: Readonly<Record<string, unknown>> | undefined
  readonly streaming: boolean
}

export type StepFn<i, o> = (input: i, ctx: RunContext) => Promise<o> | o

/**
 * Descriptive metadata for a step. `name` is the display channel: it labels
 * trajectory spans and `describe` output, and changing it is always safe
 * because nothing keys off it. The step's `id` stays the identity channel.
 *
 * `side_effect` marks a step that isn't free to run twice, because it bills
 * you (every `model_call` sets it) or it changes something outside the run.
 * When a resumed run runs a marked step before reaching the gate it was
 * resumed at, the runner records a `step_replayed` event, so the cost of
 * replaying shows up in the trajectory.
 */
export type StepMetadata = {
  readonly name?: string
  readonly description?: string
  readonly side_effect?: boolean
  readonly port_labels?: Readonly<{
    readonly in?: string
    readonly out?: string
  }>
}

/**
 * The trailing argument of `step(id, fn, options)`: the step's metadata, plus
 * the arms its body invokes through `ctx.call`. An arm is recorded as a child
 * for `describe` and the trajectory's flow structure, and is never dispatched
 * by the step itself, so declaring one changes what the tree shows and
 * nothing about what runs.
 */
export type StepOptions = StepMetadata & {
  readonly arm?: AnyStep | ReadonlyArray<AnyStep>
}

export type Step<i, o> = {
  readonly id: string
  readonly kind: string
  // Declared as a function property, not a method: strictFunctionTypes checks
  // properties contravariantly in `i`, so a step wired to an input its `run`
  // cannot accept is a compile error rather than leaning on method bivariance.
  readonly run: StepFn<i, o>
  readonly config?: Readonly<Record<string, unknown>>
  readonly children?: ReadonlyArray<AnyStep>
  readonly anonymous?: boolean
  readonly meta?: StepMetadata
}

/**
 * A serializable config value in a `FlowNode`: functions reduce to
 * `{ kind: '<fn>', name? }`, zod schemas to `{ kind: '<schema>' }`, and Step
 * references to `{ kind, id }`.
 */
export type FlowValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<FlowValue>
  | Readonly<{ [key: string]: FlowValue }>
  | { readonly kind: '<fn>'; readonly name?: string }
  | { readonly kind: '<schema>' }
  | { readonly kind: string; readonly id: string }

/**
 * The serializable form of a Step tree that `describe.json` returns and the
 * trajectory's `flow_structure` event carries. `anonymous` is present, and
 * true, only on a step whose id was generated rather than chosen.
 */
export type FlowNode = {
  readonly kind: string
  readonly id: string
  readonly config?: Readonly<{ [key: string]: FlowValue }>
  readonly children?: ReadonlyArray<FlowNode>
  readonly meta?: StepMetadata
  readonly anonymous?: boolean
}

/**
 * The supertype of every Step: `never` input (contravariant, so any concrete
 * input type is admitted) and `unknown` output (covariant). Use this for
 * heterogeneous step collections and type-erased plumbing; `AnyStep` cannot
 * be run directly, which is the point: pairing an erased step with an input
 * it accepts is the runner's job, not the type system's.
 */
export type AnyStep = Step<never, unknown>

/**
 * Extract a Step's input type. The fallback is `never`, not `unknown`, so a
 * non-step can never satisfy an input-position check by accident; sequence's
 * joint checking depends on that. This is the canonical extractor the
 * composers' internal type machinery builds on.
 */
export type StepInput<s> = s extends Step<infer i, unknown> ? i : never

/**
 * Extract a Step's output type. Falls back to `unknown` so type-erased
 * plumbing over `AnyStep` degrades to the safe top type instead of lying.
 */
export type StepOutput<s> = s extends Step<never, infer o> ? o : unknown
