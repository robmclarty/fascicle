/**
 * The scrubber's timeline: the run's event log read as a spine of time.
 *
 * Replay is a pure fold, not a second engine. The canvas at any instant is
 * `reduce(structure, events[0..t])`, so the scrubber never needs its own state
 * machine: it needs a coordinate. This module is that coordinate. It reads the
 * frame log once into the run's time domain (first event to last), the elapsed
 * offset of every event, and the moments a span closed on an error, and it maps
 * a scrub position back to the event index whose prefix the fold should
 * recompute. `session_at` is the recompute, spelled with the same `apply_frame`
 * the live tail uses so a scrubbed frame and a streamed frame fold identically.
 *
 * The time coordinate is the fold's own clock, not a wall clock: the elapsed
 * offset stored for event `i` is `last_ts - t0` after folding through `i`, which
 * is exactly what `t_plus_ms` reports for that prefix. The app_timeline suite
 * pins the two equal at every index, so the playhead the header reads and the
 * spine the eye reads can never disagree. Nothing here touches a clock or the
 * DOM, which keeps the whole module a pure fold the node suite covers.
 *
 * The log is the newest run's alone. A readable `flow_structure` reseeds the
 * fold, which drops every run before it, so the log starts over at that frame
 * too, in the history load and on the live tail alike. A log
 * that kept the older runs would start its clock at the first run, so its
 * spine, its failure marks, and every scrub index would describe events the
 * canvas no longer folds, while the header counts from the newest run's T+0.
 *
 * A degenerate domain (one event, or a run whose events all share a ts) has no
 * time to spread across, so positions fall back to the event index instead of
 * dividing by a zero span. The wire reading stays permissive for the reason the
 * fold does: an event without a usable ts leaves the clock where it was.
 */

import { EMPTY_SESSION, apply_frame, type Session } from './scene.js'
import { first_matching } from './search.js'
import type { ViewerFrame } from '../sse.js'

/**
 * The run laid out as a spine of time. `times` is the fold's elapsed clock at
 * every event index; `span_ms` is its last value, the whole run's duration;
 * `failures` are the spine fractions of each error close, the marks the spine
 * always draws. `count` is the number of folded events, which is also the live
 * edge (the newest event's index is `count - 1`).
 */
export type Timeline = {
  readonly count: number
  readonly span_ms: number
  readonly times: ReadonlyArray<number>
  /** The running maximum when a producer's clock ever went backwards. */
  readonly search_times?: ReadonlyArray<number>
  readonly failures: ReadonlyArray<number>
}

/**
 * The newest run as the app follows it: the session the fold has reached and
 * the frames of that run, from its own `flow_structure` on, which are the
 * frames the scrubber replays.
 */
export type RunLog = {
  readonly session: Session
  readonly frames: ReadonlyArray<ViewerFrame>
  /** Add a frame and report whether it started another run. */
  readonly append: (frame: ViewerFrame) => boolean
  readonly at: (index: number) => Session
  readonly turn_frames: (index: number) => ReadonlyArray<ViewerFrame>
}

type Snapshot = { readonly index: number; readonly session: Session }

const BEFORE_RUN: Snapshot = { index: -1, session: EMPTY_SESSION }
const MAX_SNAPSHOTS = 64

/**
 * Keep a few of the sessions we already folded while loading or watching a run.
 *
 * A session holds a map of every span so far. Keeping one per frame can use
 * more memory than the file itself by a wide margin. Whenever we fill the
 * table we keep every other entry and double the distance between entries.
 * A seek picks up at the last entry it can use. Playing forward can also
 * pick up at the previous frame, even after a seek between two entries.
 */
export function create_run_log(): RunLog {
  let session = EMPTY_SESSION
  const frames: ViewerFrame[] = []
  let snapshots: Snapshot[] = []
  let stride = 1
  let last = BEFORE_RUN
  const positions: number[] = []
  const turns: ViewerFrame[] = []
  let visible: ViewerFrame[] = []

  const append = (frame: ViewerFrame): boolean => {
    const next = apply_frame(session, frame)
    const started = next.structure !== session.structure
    if (started) {
      frames.length = 0
      turns.length = 0
      positions.length = 0
      snapshots = []
      stride = 1
      last = BEFORE_RUN
      visible = []
    }
    session = next
    const index = frames.length
    frames.push(frame)
    if (frame.kind === 'request_sent' || frame.kind === 'response_received') {
      positions.push(index)
      turns.push(frame)
    }
    if (index % stride === 0) {
      if (snapshots.length === MAX_SNAPSHOTS) {
        snapshots = snapshots.filter((_, slot) => slot % 2 === 0)
        stride *= 2
      }
      snapshots.push({ index, session })
    }
    return started
  }

  const at = (index: number): Session => {
    if (index >= frames.length - 1) return session
    const saved = snapshots[Math.floor(index / stride)] ?? BEFORE_RUN
    const from = last.index > saved.index && last.index <= index ? last : saved
    last = { index, session: session_at(frames, index, from) }
    return last.session
  }

  // Most events change neither the inspector nor the set of turns it can see.
  const turn_frames = (index: number): ReadonlyArray<ViewerFrame> => {
    const count = first_matching(positions, (position) => position > index)
    if (visible.length !== count) visible = turns.slice(0, count)
    return visible
  }

  return {
    get session() { return session },
    get frames() { return frames },
    append,
    at,
    turn_frames,
  }
}

/**
 * Scan the frame log into the timeline. One pass tracks the fold's clock (first
 * usable ts to newest usable ts) and records the elapsed offset after each
 * event, so `times[i]` matches `t_plus_ms(session_at(frames, i))` exactly. An
 * error close records its own offset as a failure, turned into a spine fraction
 * once the span is known.
 */
export function build_timeline(frames: ReadonlyArray<ViewerFrame>): Timeline {
  let t0: number | null = null
  let last: number | null = null
  const times: number[] = []
  let search_times: number[] | undefined
  const failure_times: number[] = []
  for (const frame of frames) {
    const ts = read_ts(frame)
    if (ts !== null) {
      t0 ??= ts
      last = ts
    }
    const elapsed = t0 === null || last === null ? 0 : Math.max(0, last - t0)
    // Preserve the first crossing of a target even with an out-of-order ts.
    if (elapsed < (times.at(-1) ?? 0)) search_times ??= times.slice()
    search_times?.push(Math.max(elapsed, search_times.at(-1) ?? 0))
    times.push(elapsed)
    if (frame['kind'] === 'span_end' && frame['error'] !== undefined) {
      failure_times.push(elapsed)
    }
  }
  const span_ms = times.at(-1) ?? 0
  return {
    count: times.length,
    span_ms,
    times,
    ...(search_times === undefined ? {} : { search_times }),
    failures: failure_times.map((elapsed) => spine_fraction(elapsed, span_ms)),
  }
}

/**
 * The spine fraction of one event index: its elapsed offset over the run's
 * span. A run with no time to spread (a single event, or every event on the
 * same ts) has no fraction to compute, so the position falls back to the index
 * itself so the playhead still walks the events end to end.
 */
export function fraction_at(timeline: Timeline, index: number): number {
  const { times, span_ms, count } = timeline
  if (count === 0) return 0
  const i = clamp(index, 0, count - 1)
  if (span_ms > 0) return clamp((times[i] ?? 0) / span_ms, 0, 1)
  return count > 1 ? i / (count - 1) : 0
}

/**
 * The event index a spine fraction lands on: the event nearest that moment in
 * run time, so a drag or click settles on the closest real event rather than
 * an interpolated instant the fold has no state for. On a degenerate domain the
 * fraction maps straight onto the event index.
 */
export function index_at_fraction(timeline: Timeline, fraction: number): number {
  const { times, span_ms, count } = timeline
  if (count === 0) return 0
  const target = clamp(fraction, 0, 1)
  if (span_ms <= 0) return Math.round(target * (count - 1))
  const ms = target * span_ms
  const after = first_matching(timeline.search_times ?? times, (time) => time >= ms)
  if (after === 0) return 0
  const before = after - 1
  return ms - (times[before] ?? 0) <= (times[after] ?? 0) - ms ? before : after
}

/**
 * The spine's event density, bucketed for the shading band that shows map
 * activity at scale: every event lands in the bin its spine fraction falls
 * in, and the counts normalize to the busiest bin so the band always peaks at
 * full strength.
 * Positions read through `fraction_at`, so the shading, the playhead, and the
 * failure marks share one coordinate, degenerate domains included: a zero-span
 * run spreads by event index exactly as the playhead walks it. An empty log
 * keeps its bins at zero rather than normalizing an empty peak.
 */
export function density_bins(timeline: Timeline, bins: number): ReadonlyArray<number> {
  const counts: number[] = Array.from({ length: bins }, () => 0)
  if (timeline.count === 0) return counts
  for (let i = 0; i < timeline.count; i += 1) {
    const bin = Math.min(bins - 1, Math.floor(fraction_at(timeline, i) * bins))
    counts[bin] = (counts[bin] ?? 0) + 1
  }
  const peak = Math.max(...counts)
  return counts.map((count) => count / peak)
}

/**
 * The next beat: the first moment boundary strictly past this index.
 *
 * A moment is a set of events sharing one timestamp, and its boundary is its
 * last event, which is where play mode's clock lands too (`position_at`
 * returns the last event at or behind the elapsed offset). Walking the run by
 * hand therefore lands on exactly the positions a performance passes through,
 * so a hand-walked canvas and a performed one are the same picture stopped at
 * the same place. A playhead on the final boundary has nowhere forward and
 * stays. A degenerate run with no span is one long moment, which would make a
 * single press jump to the end, so it falls back to stepping one event, the
 * same fallback the fraction coordinate makes.
 */
export function next_beat(timeline: Timeline, index: number): number {
  const { times, count, span_ms } = timeline
  if (count === 0) return 0
  if (span_ms <= 0) return step_event(index, 1, count)
  const i = clamp(index, 0, count - 1)
  for (let j = i + 1; j < count; j += 1) {
    if (j === count - 1 || (times[j + 1] ?? 0) > (times[j] ?? 0)) return j
  }
  return i
}

/** Step one event along the log (the arrow keys), clamped to the run's ends. */
export function step_event(index: number, direction: number, count: number): number {
  return clamp(index + Math.sign(direction), 0, Math.max(0, count - 1))
}

/**
 * Step one second of run time (the modified arrow keys): the first event a full
 * second past the current one in the chosen direction, or the run's end when no
 * event reaches that far. Landing on the first event past the second, rather
 * than the nearest, guarantees the playhead always clears the boundary instead
 * of stalling inside a dense burst.
 */
export function step_second(timeline: Timeline, index: number, direction: number): number {
  const { times, count } = timeline
  if (count === 0) return 0
  const i = clamp(index, 0, count - 1)
  const here = times[i] ?? 0
  if (direction > 0) {
    const target = here + 1000
    for (let j = i + 1; j < count; j += 1) if ((times[j] ?? 0) >= target) return j
    return count - 1
  }
  const target = here - 1000
  for (let j = i - 1; j >= 0; j -= 1) if ((times[j] ?? 0) <= target) return j
  return 0
}

/**
 * The scrub move a keydown selects: the arrows step one event, held with
 * Shift they step one second, Home rewinds to T+0, and End returns to the live
 * edge (`'live'`). A run with no events, or any other key, is `'ignore'` so the
 * caller leaves the page's own key handling alone. The mapping lives here, with
 * the stepping math it dispatches to, so the entry file stays a thin wire that
 * only forwards the result to state.
 */
export function scrub_key(
  timeline: Timeline,
  index: number,
  key: string,
  shift: boolean,
): number | 'live' | 'ignore' {
  if (timeline.count === 0) return 'ignore'
  switch (key) {
    case 'ArrowRight':
      return shift ? step_second(timeline, index, 1) : step_event(index, 1, timeline.count)
    case 'ArrowLeft':
      return shift ? step_second(timeline, index, -1) : step_event(index, -1, timeline.count)
    case 'Home':
      return 0
    case 'End':
      return 'live'
    default:
      return 'ignore'
  }
}

/**
 * Fold through the event at `index`, starting with the session in `from`.
 * Leave it out to replay from the first event. Both paths use the same
 * `apply_frame` that the live tail calls as each event arrives.
 */
export function session_at(
  frames: ReadonlyArray<ViewerFrame>,
  index: number,
  from = BEFORE_RUN,
): Session {
  let session = from.session
  const upto = clamp(index + 1, 0, frames.length)
  for (let i = from.index + 1; i < upto; i += 1) session = apply_frame(session, frames[i])
  return session
}

/** An elapsed offset as a spine fraction, zero when the run has no span yet. */
function spine_fraction(elapsed: number, span_ms: number): number {
  return span_ms > 0 ? clamp(elapsed / span_ms, 0, 1) : 0
}

/** Read a finite `ts` off a wire frame, null when absent or unusable. */
function read_ts(frame: ViewerFrame): number | null {
  const ts = frame['ts']
  return typeof ts === 'number' && Number.isFinite(ts) ? ts : null
}

/** Hold a value inside an inclusive range. */
function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value))
}
