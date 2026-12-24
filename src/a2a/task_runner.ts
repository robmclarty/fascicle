/**
 * Drives the durable run behind each A2A task.
 *
 * A task is a durable run, and the task id is the run id. A message with no
 * task starts a run, a message for a task that waits at a client gate
 * resumes it with the client's answer, and an outside event resumes it
 * through `resume`. Every drive records model chunks, maps the run's events
 * onto the task's event bus, and can be aborted by a cancel. Where the drive
 * comes to rest decides the task's state (see task_status.ts).
 *
 * The SDK's request handler owns the bus and writes each event to the task
 * store as the request reads it. A drive that the SDK didn't start (an
 * outside event) writes its events through the SDK's `ResultManager`
 * instead, and publishes them on a bus of its own as well, for a client
 * that subscribes while it runs.
 *
 * One drive at a time holds a task in this process. The handle it holds is
 * what a cancel aborts, what `close` waits for, and what makes a second
 * message find the task working. A drive lets go only once its resting
 * status has reached the task store, so a `GetTask` that lands in between
 * reads the record as the drive left it and not as its run alone suggests.
 *
 * A cancel can land in a process that doesn't hold the drive. That process
 * can only mark the record `CANCELED`, so every drive reads its own task's
 * record on an interval and aborts itself once the record says so.
 *
 * A failed task tells its caller only what `to_failure` makes of the error.
 * The error itself goes to the config's `trajectory` as an
 * `a2a_task_failed` event, or to stderr when the config has none, so the
 * people who run the agent can always read why a task failed.
 */

import { randomUUID } from 'node:crypto'
import type { Message, Part, Task, TaskStatus } from '@a2a-js/sdk'
import type {
  AgentExecutionEvent,
  AgentExecutor,
  ExecutionEventBusManager,
  RequestContext,
  ServerCallContext,
  TaskStore,
} from '@a2a-js/sdk/server'
import { aborted_error, resume_validation_error } from '#core'
import type { DurableOutcome, DurableRunOptions, DurableRuns, TrajectoryEvent, TrajectoryLogger } from '#core'
import { a2a_error } from './errors.js'
import { data_of, files_of, text_of } from './parts.js'
import type { A2aServerSdk } from './sdk_loader.js'
import type { TaskRecords } from './task_records.js'
import { is_terminal, status_event, status_for, status_of } from './task_status.js'
import type { Rest, StatusHooks, TaskIds } from './task_status.js'
import { create_a2a_mapper_state, end_task_events, has_streamed, to_task_events } from './to_task_events.js'
import type { A2aAgentConfig, A2aHistoryEntry, A2aResumeOptions, A2aTurn, A2aUser } from './types.js'

/**
 * One task's hold on this process: the drive that has it, the message that's
 * about to start one, or the cancel that's being written.
 */
export type Hold = {
  readonly abort: AbortController
  /** Set by a cancel, so the drive ends the task `CANCELED` however it settles. */
  canceled: boolean
  /**
   * Set by the drive as it ends the task `CANCELED`. It stays unset when the
   * cancel came once the flow was over, too late to stop anything.
   */
  stopped: boolean
  /** Set once a drive has taken the hold a message was admitted with. */
  taken: boolean
  /**
   * The gate that an admitted message was checked against, and the only one
   * it answers. The run can move on to another before the drive starts, one
   * that isn't the client's to answer.
   */
  gate: string | undefined
  readonly settled: Promise<void>
  readonly release: () => void
}

export type Holds = Map<string, Hold>

/**
 * The room each request for a new task has reserved, by the request's
 * context. A reservation counts against `max_drives` from the moment the
 * request is let in, and the drive gives it back as it takes its hold, so a
 * burst of requests can't all find room before any of them has a hold.
 */
export type Slots = WeakMap<ServerCallContext, () => void>

/**
 * The ids of the tasks that a request's message refers to, by the request's
 * context. The SDK isn't shown them (see admission.ts).
 */
export type References = WeakMap<ServerCallContext, string[]>

export type TaskRunnerConfig<i, o> = {
  readonly sdk: A2aServerSdk
  readonly config: A2aAgentConfig<i, o>
  readonly runs: DurableRuns
  readonly records: TaskRecords
  readonly holds: Holds
  readonly slots: Slots
  readonly references: References
  readonly hooks: StatusHooks
  readonly to_parts: (output: unknown) => ReadonlyArray<Part>
  readonly buses: ExecutionEventBusManager
}

export type TaskRunner = {
  readonly executor: AgentExecutor
  readonly resume: (
    task_id: string,
    resume_data: Readonly<Record<string, unknown>>,
    options?: A2aResumeOptions,
  ) => Promise<void>
  /** Aborts every drive and waits for each one to settle. */
  readonly close: () => Promise<void>
}

type Publish = (event: AgentExecutionEvent) => void

type Begin<o> = (options: DurableRunOptions) => Promise<DurableOutcome<o>>

const DEFAULT_HISTORY_LIMIT = 20
const MAX_HISTORY_LIMIT = 100

// How long a drive waits for its resting status to reach the task store
// before it lets go of the task anyway.
const SAVE_WAIT_MS = 2_000

// How often a drive reads its task's record for a cancel from elsewhere.
const DEFAULT_CANCEL_POLL_MS = 2_000

/**
 * Take a hold on `task_id` for a drive, for a message on its way to one, or
 * for a cancel.
 */
export function take_hold(holds: Holds, task_id: string): Hold {
  const { promise, resolve } = Promise.withResolvers<void>()
  const hold: Hold = {
    abort: new AbortController(),
    canceled: false,
    stopped: false,
    taken: false,
    gate: undefined,
    settled: promise,
    release: () => {
      if (holds.get(task_id) === hold) holds.delete(task_id)
      resolve()
    },
  }
  holds.set(task_id, hold)
  return hold
}

/**
 * Stop a drive because its agent has closed.
 */
function stop_for_close(hold: Hold): void {
  hold.abort.abort(new aborted_error('the agent closed while the task was running'))
}

/**
 * A logger that hands every event of a drive to `on_event`, spans included,
 * and passes each call on to the config's own logger when it has one.
 */
function drive_logger(on_event: (event: TrajectoryEvent) => void, sink: TrajectoryLogger | undefined): TrajectoryLogger {
  return {
    record: (event) => {
      sink?.record(event)
      on_event(event)
    },
    start_span: (name, meta) => {
      const span_id = sink?.start_span(name, meta) ?? `${name}:${randomUUID().slice(0, 8)}`
      on_event({ kind: 'span_start', span_id, name, ...meta })
      return span_id
    },
    end_span: (span_id, meta) => {
      sink?.end_span(span_id, meta)
      on_event({ kind: 'span_end', span_id, ...meta })
    },
  }
}

/**
 * Where a drive that threw left its task. A gate that refused an answer
 * still waits for one. A shutdown can leave the run for another agent.
 * An explicit cancel takes precedence once the drive settles.
 */
function after_error(err: unknown, hold: Hold, can_resume: boolean): Rest {
  if (err instanceof resume_validation_error && err.suspend_id !== undefined) {
    return { kind: 'refused', gate: err.suspend_id, issues: err.issues }
  }
  if (can_resume && hold.abort.signal.aborted && err instanceof aborted_error) return { kind: 'interrupted' }
  return { kind: 'failed', error: err }
}

/**
 * The trajectory event for a drive that failed: the task it belongs to, and
 * the error's message, name, and stack, none of which the caller is sent.
 */
function failure_event(ids: TaskIds, err: unknown): TrajectoryEvent {
  const known = err instanceof Error
  return {
    kind: 'a2a_task_failed',
    task_id: ids.task_id,
    context_id: ids.context_id,
    error: known ? err.message : String(err),
    ...(known ? { error_name: err.name } : {}),
    ...(known && err.stack !== undefined ? { error_stack: err.stack } : {}),
  }
}

/**
 * The caller behind a request, as a flow sees them.
 */
function user_of(context: ServerCallContext): A2aUser {
  return { name: context.user?.userName ?? '', authenticated: context.user?.isAuthenticated ?? false }
}

/**
 * The two sides of one earlier task: what the user opened it with, and the
 * text it ended with (its artifacts' text, or else its status message).
 */
function exchange_of(sdk: A2aServerSdk, task: Task): A2aHistoryEntry[] {
  const opened = task.history.find((message) => message.role === sdk.wire.Role.ROLE_USER)
  const reply =
    task.artifacts.map((artifact) => text_of(artifact.parts)).filter((text) => text !== '').join('\n') ||
    text_of(task.status?.message?.parts ?? [], '\n')
  const entries: A2aHistoryEntry[] = []
  if (opened !== undefined) entries.push({ task_id: task.id, role: 'user', text: text_of(opened.parts, '\n') })
  if (reply !== '') entries.push({ task_id: task.id, role: 'agent', text: reply })
  return entries
}

/**
 * Build the runner that drives tasks for one agent.
 */
export function task_runner<i, o>(deps: TaskRunnerConfig<i, o>): TaskRunner {
  const { sdk, config, runs, records, holds, slots, references, hooks, buses } = deps
  const state = sdk.wire.TaskState
  const store: TaskStore = records.store
  const cancel_poll_ms = config.cancel_poll_ms ?? DEFAULT_CANCEL_POLL_MS
  // Another agent needs both stores to pick up an interrupted task.
  const can_resume = config.runs !== undefined && config.task_store !== undefined
  const on_abort = can_resume ? 'preserve' : 'fail'

  let shutting_down = false

  // An event that comes too late has to fail, so that whoever sent it can
  // deliver it again to the agent that takes over.
  const refuse_when_closed = (task_id: string): void => {
    if (!shutting_down) return
    throw new a2a_error(
      `the agent has closed, so it can't resume task ${task_id}: hand the event to an agent that's open over the same stores`,
      { task_id },
    )
  }

  // Tell the server side why a drive failed, whatever the caller is told.
  // A shutdown with no way to resume needs only one line on stderr.
  const report_failure = (ids: TaskIds, err: unknown, hold: Hold): void => {
    const event = failure_event(ids, err)
    if (config.trajectory !== undefined) {
      config.trajectory.record(event)
      return
    }
    const by_close = shutting_down && hold.abort.signal.aborted
    const detail = !by_close && typeof event['error_stack'] === 'string' ? event['error_stack'] : String(event['error'])
    process.stderr.write(`a2a_agent: task ${ids.task_id} failed: ${detail}\n`)
  }

  // Read the task's record every `cancel_poll_ms` while a drive runs, and
  // abort the drive once the record is CANCELED, which only a cancel that
  // another process took can have made it. Returns what stops the reads.
  const watch_for_cancel = (ids: TaskIds, hold: Hold, context: ServerCallContext): (() => void) => {
    if (!(cancel_poll_ms > 0)) return () => {}
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const check = async (): Promise<void> => {
      // A store that can't be read now is read again at the next tick, and
      // the drive is no worse off than it is with the check turned off.
      const task = await store.load(ids.task_id, context).catch(() => undefined)
      if (stopped) return
      if (task?.status?.state === state.TASK_STATE_CANCELED) {
        hold.canceled = true
        hold.abort.abort(new aborted_error('the task was canceled in another process'))
        return
      }
      wait()
    }
    const wait = (): void => {
      timer = setTimeout(() => {
        void check()
      }, cancel_poll_ms)
      timer.unref()
    }
    wait()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }

  // The earlier exchanges of a context, oldest first, from the most recent
  // tasks the caller has in it.
  const history_of = async (ids: TaskIds, context: ServerCallContext): Promise<A2aHistoryEntry[]> => {
    const limit = Math.min(MAX_HISTORY_LIMIT, Math.max(0, Math.trunc(config.history_limit ?? DEFAULT_HISTORY_LIMIT)))
    if (limit === 0) return []
    const listed = await store.list(
      {
        tenant: context.tenant ?? '',
        contextId: ids.context_id,
        status: state.TASK_STATE_UNSPECIFIED,
        // One more than the limit, since the turn's own task may be among them.
        pageSize: Math.min(MAX_HISTORY_LIMIT, limit + 1),
        pageToken: '',
        statusTimestampAfter: undefined,
        includeArtifacts: true,
      },
      context,
    )
    const earlier = listed.tasks.filter((task) => task.id !== ids.task_id).slice(0, limit)
    return earlier.toReversed().flatMap((task) => exchange_of(sdk, task))
  }

  const turn_of = async (ids: TaskIds, message: Message, context: ServerCallContext): Promise<A2aTurn> => ({
    task_id: ids.task_id,
    context_id: ids.context_id,
    text: text_of(message.parts, '\n'),
    data: data_of(message.parts),
    files: files_of(message.parts),
    message,
    history: await history_of(ids, context),
    user: user_of(context),
  })

  const input_of = (turn: A2aTurn): i => {
    if (config.to_input !== undefined) return config.to_input(turn)
    // A2aAgentConfig allows a missing `to_input` only when the flow takes a string.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return turn.text as i
  }

  const answer_of = (turn: A2aTurn, gate: string): unknown => {
    if (config.to_resume !== undefined) return config.to_resume(turn, gate)
    return turn.data.length > 0 ? turn.data[0] : turn.text
  }

  // Run one drive and publish what it comes to. Resolves the status the
  // drive rested on, or `undefined` when another process holds the run.
  const drive = async (
    ids: TaskIds,
    hold: Hold,
    context: ServerCallContext,
    publish: Publish,
    begin: Begin<o>,
  ): Promise<TaskStatus | undefined> => {
    const mapper = create_a2a_mapper_state({ ...ids, stream: config.stream })
    const to_events = config.to_events ?? to_task_events
    const logger = drive_logger((event) => {
      for (const mapped of to_events(event, mapper)) publish(mapped)
    }, config.trajectory)
    let rest: Rest | undefined
    const unwatch = watch_for_cancel(ids, hold, context)
    try {
      const outcome = await begin({
        record_chunks: true,
        trajectory: logger,
        abort: hold.abort.signal,
        on_abort,
        install_signal_handlers: false,
      })
      if (outcome.kind !== 'busy') rest = outcome
    } catch (err) {
      rest = after_error(err, hold, can_resume)
    } finally {
      unwatch()
    }
    if (hold.canceled) {
      hold.stopped = true
      rest = { kind: 'canceled' }
    }
    if (rest?.kind === 'failed') report_failure(ids, rest.error, hold)
    // Text that streamed is the output already, unless the output is more
    // than text, in which case its parts close the artifact.
    const parts = rest?.kind === 'done' && !(has_streamed(mapper) && typeof rest.output === 'string') ? deps.to_parts(rest.output) : []
    for (const closing of end_task_events(mapper, parts)) publish(closing)
    const status = rest === undefined ? undefined : status_for(sdk.wire, hooks, ids, rest)
    if (status === undefined) return undefined
    const saved = records.saved(ids.task_id, status, SAVE_WAIT_MS)
    publish(status_event(ids, status))
    await saved
    return status
  }

  // Let go of a task whose drive has rested. A task that ended elsewhere
  // while this process drove it (a cancel on another host) still has a run,
  // which the load deletes.
  const finish = async (ids: TaskIds, context: ServerCallContext, hold: Hold): Promise<void> => {
    try {
      await store.load(ids.task_id, context)
    } finally {
      hold.release()
    }
  }

  const execute = async (request: RequestContext, bus: Parameters<AgentExecutor['execute']>[1]): Promise<void> => {
    const ids: TaskIds = { task_id: request.taskId, context_id: request.contextId }
    const hold = holds.get(ids.task_id) ?? take_hold(holds, ids.task_id)
    hold.taken = true
    // The hold counts from here on, so the room the request reserved is free.
    slots.get(request.context)?.()
    // A message that was let in before `close` can get here after it. Its
    // drive ends before the first step, as one that `close` found would.
    if (shutting_down) stop_for_close(hold)
    const publish: Publish = (event) => {
      bus.publish(event)
    }
    // The message as it was sent, for the turn and for the task's history,
    // where the SDK has just put a later message without its references.
    const message: Message = { ...request.userMessage, referenceTaskIds: references.get(request.context) ?? [] }
    const opening: Task = {
      id: ids.task_id,
      contextId: ids.context_id,
      status: status_of(state.TASK_STATE_SUBMITTED),
      artifacts: [],
      metadata: undefined,
      ...request.task,
      history: [...(request.task?.history.slice(0, -1) ?? []), message],
    }
    try {
      publish({ kind: 'task', data: opening })
      publish(status_event(ids, status_of(state.TASK_STATE_WORKING)))
      await drive(ids, hold, request.context, publish, async (options) => {
        const turn = await turn_of(ids, message, request.context)
        if (request.task === undefined) return runs.start(ids.task_id, config.flow, input_of(turn), options)
        // `durable` drops the answer when the run has passed that gate.
        const data = hold.gate === undefined ? {} : { [hold.gate]: answer_of(turn, hold.gate) }
        return runs.resume(ids.task_id, config.flow, data, options)
      })
    } finally {
      await finish(ids, request.context, hold)
    }
  }

  const cancel = async (task_id: string, bus: Parameters<AgentExecutor['cancelTask']>[1]): Promise<void> => {
    const hold = holds.get(task_id)
    if (hold !== undefined) {
      hold.canceled = true
      hold.abort.abort(new aborted_error('the task was canceled'))
      await hold.settled
      const sighting = records.seen.get(task_id)
      if (sighting === undefined) return
      // The store hasn't been told yet that the task ended. When the cancel
      // stopped the drive, that word was lost or is late, and it's written
      // below, whatever state the run was left in. Any other drive was done
      // with the flow by then, and the load brings the record up to date with
      // where it went. A task that finished keeps its result, and one that
      // waits at a gate is still to be canceled.
      if (!hold.stopped) {
        const task = await store.load(task_id, sighting.context)
        if (task === undefined || is_terminal(sdk.wire, task)) return
      }
      await cancel(task_id, bus)
      return
    }
    // No drive holds the task, so it waits at a gate, and the cancel is this
    // one event. It's written here as well as published, since the bus of a
    // drive that has just come to rest can be closed by now. The cancel holds
    // the task meanwhile, so no answer and no outside event drives it on.
    const sighting = records.seen.get(task_id)
    const ids: TaskIds = { task_id, context_id: sighting?.context_id ?? '' }
    const status = status_for(sdk.wire, hooks, ids, { kind: 'canceled' })
    if (status === undefined) return
    const event = status_event(ids, status)
    if (sighting !== undefined) {
      const { release } = take_hold(holds, task_id)
      await new sdk.server.ResultManager(store, sighting.context).processEvent(event).finally(release)
    }
    bus.publish(event)
    if (sighting !== undefined) buses.cleanupByTaskId(task_id, sighting.context)
  }

  // Wait until no drive holds the task, then load it, and repeat when a
  // drive took it during the load.
  const load_free = async (task_id: string, context: ServerCallContext): Promise<Task | undefined> => {
    for (;;) {
      const held = holds.get(task_id)
      if (held !== undefined) {
        await held.settled
        continue
      }
      const task = await store.load(task_id, context)
      if (!holds.has(task_id)) return task
    }
  }

  const resume: TaskRunner['resume'] = async (task_id, resume_data, options = {}) => {
    refuse_when_closed(task_id)
    const user = options.user
    const context =
      user === undefined
        ? (records.seen.get(task_id)?.context ?? new sdk.server.ServerCallContext())
        : new sdk.server.ServerCallContext({ user: { isAuthenticated: user.authenticated, userName: user.name } })
    const task = await load_free(task_id, context)
    refuse_when_closed(task_id)
    if (task === undefined) {
      throw new a2a_error(
        `no task ${task_id} to resume: check the id, and pass \`user\` when the task belongs to an authenticated caller`,
        { task_id },
      )
    }
    if (is_terminal(sdk.wire, task)) return
    const ids: TaskIds = { task_id, context_id: task.contextId }
    // Of two events that load the task at once, the first to get here drives
    // it, and the other waits for that drive. A second hold would take the
    // place of the first, and no cancel and no close would find the drive.
    if (holds.has(task_id)) return resume(task_id, resume_data, options)
    const hold = take_hold(holds, task_id)
    hold.taken = true
    // The drive gets a bus even when no client holds one open. A client can
    // then subscribe to the task while it runs, and a cancel reaches the
    // drive: for a task with no bus the SDK writes CANCELED by itself and
    // never asks the executor, so the flow would run on.
    const bus = buses.createOrGetByTaskId(task_id, context)
    const writer = new sdk.server.ResultManager(store, context)
    let writes: Promise<void> = Promise.resolve()
    const publish: Publish = (event) => {
      writes = writes.then(() => writer.processEvent(event))
      // A write can fail while the flow still runs, long before `writes` is
      // awaited below, and Node ends the process on a rejection that nobody
      // has taken. The await still hands the error to whoever called this.
      void writes.catch(() => {})
      bus.publish(event)
    }
    let status: TaskStatus | undefined
    try {
      publish(status_event(ids, status_of(state.TASK_STATE_WORKING)))
      status = await drive(ids, hold, context, publish, (run_options) =>
        runs.resume(task_id, config.flow, resume_data, run_options),
      )
      await writes
    } finally {
      // A bus stays open only for a task that waits on its client. A drive
      // that failed closes it too, or a client that watches would wait on.
      if (status?.state !== state.TASK_STATE_INPUT_REQUIRED) {
        bus.finished()
        buses.cleanupByTaskId(task_id, context)
      }
      await finish(ids, context, hold)
    }
  }

  const close = async (): Promise<void> => {
    shutting_down = true
    const open = [...holds.values()]
    for (const hold of open) stop_for_close(hold)
    await Promise.all(open.map((hold) => hold.settled))
  }

  return { executor: { execute, cancelTask: cancel }, resume, close }
}
