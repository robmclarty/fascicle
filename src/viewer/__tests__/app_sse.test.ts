import { describe, expect, it } from 'vitest'
import {
  connect_events,
  parse_frame,
  type EventSourceLike,
  type SseStatus,
  type ViewerFrame,
} from '../app/sse.js'

/**
 * The SSE client is browser glue, but none of its decisions are: the frame
 * decoder and the status transitions are plain functions over strings and
 * callbacks. `connect_events` takes its `EventSource` as an argument for
 * exactly this reason, so the whole module runs here with no DOM.
 *
 * Equivalent-mutant ledger:
 *   - `catch { return null }` -> `catch {}` around `JSON.parse`: an empty
 *     catch leaves `parsed` as `undefined`, which the very next line rejects
 *     with the same `null`. The two paths differ only in how far they walk.
 *   - `typeof value !== 'object'` -> `false` in `is_frame`: every JSON.parse
 *     result that slips past it (numbers, strings, booleans) boxes on the
 *     `.kind` property read and yields `undefined`, which the kind check
 *     rejects the same way; the clause exists for type narrowing.
 */

type FakeSource = EventSourceLike & {
  readonly fire: (type: string, data?: string) => void
  readonly closed: () => boolean
}

/** A stand-in `EventSource` whose listeners the test fires by hand. */
function make_source(): FakeSource {
  const listeners = new Map<string, Array<(event: { data: string }) => void>>()
  let closed = false
  return {
    CLOSED: 2,
    get readyState() { return closed ? 2 : 0 },
    addEventListener: (type, listener) => {
      const bucket = listeners.get(type) ?? []
      bucket.push(listener)
      listeners.set(type, bucket)
    },
    close: () => {
      closed = true
    },
    fire: (type, data = '') => {
      for (const listener of listeners.get(type) ?? []) listener({ data })
    },
    closed: () => closed,
  }
}

type Harness = {
  readonly source: FakeSource
  readonly frames: ViewerFrame[]
  readonly statuses: SseStatus[]
  readonly urls: string[]
  readonly resets: number[]
  readonly connection: ReturnType<typeof connect_events>
}

/** Wires `connect_events` to a fake source and records everything it reports. */
function connect(url = '/api/events'): Harness {
  const source = make_source()
  const frames: ViewerFrame[] = []
  const statuses: SseStatus[] = []
  const urls: string[] = []
  const resets: number[] = []
  const connection = connect_events({
    url,
    open: (opened) => {
      urls.push(opened)
      return source
    },
    on_frame: (frame) => frames.push(frame),
    on_status: (status) => statuses.push(status),
    on_reset: () => { resets.push(1) },
  })
  return { source, frames, statuses, urls, connection, resets }
}

describe('parse_frame', () => {
  it('hands the whole parsed event through, verbatim', () => {
    expect(
      parse_frame('{"kind":"span_start","run_id":"42b20e54","span_id":"step:1","ts":7}'),
    ).toEqual({
      kind: 'span_start',
      run_id: '42b20e54',
      span_id: 'step:1',
      ts: 7,
    })
  })

  it('keeps a field of the wrong type for the fold to judge', () => {
    expect(parse_frame('{"kind":"emit"}')).toEqual({ kind: 'emit' })
    expect(parse_frame('{"kind":"emit","run_id":7}')).toEqual({ kind: 'emit', run_id: 7 })
  })

  it('accepts a kind this build has never heard of', () => {
    expect(parse_frame('{"kind":"quantum_entanglement"}')).toEqual({
      kind: 'quantum_entanglement',
    })
  })

  it('rejects anything that is not an object with a string kind', () => {
    expect(parse_frame('not json')).toBeNull()
    expect(parse_frame('null')).toBeNull()
    expect(parse_frame('[]')).toBeNull()
    expect(parse_frame('42')).toBeNull()
    expect(parse_frame('"kind"')).toBeNull()
    expect(parse_frame('{}')).toBeNull()
    expect(parse_frame('{"kind":9}')).toBeNull()
  })
})

describe('connect_events', () => {
  it('opens the url it was given and reports connecting first', () => {
    const h = connect('/api/events')
    expect(h.urls).toEqual(['/api/events'])
    expect(h.statuses).toEqual(['connecting'])
  })

  it('goes live on open and offline on error', () => {
    const h = connect()
    h.source.fire('open')
    expect(h.statuses).toEqual(['connecting', 'live'])
    h.source.fire('error')
    expect(h.statuses).toEqual(['connecting', 'live', 'offline'])
    expect(h.resets).toEqual([])
  })

  it('closes a stream whose cursor expired before requesting a new history', () => {
    const h = connect()
    h.source.fire('reset', '{}')
    expect(h.source.closed()).toBe(true)
    expect(h.resets).toEqual([1])
    expect(h.frames).toEqual([])
  })

  it('asks for another connection if the browser stops retrying', () => {
    const h = connect()
    h.source.close()
    h.source.fire('error')
    expect(h.resets).toEqual([1])
    expect(h.statuses.at(-1)).toBe('offline')
  })

  it('goes offline on the server close frame', () => {
    const h = connect()
    h.source.fire('open')
    h.source.fire('close', '{}')
    expect(h.statuses).toEqual(['connecting', 'live', 'offline'])
  })

  it('forwards trajectory frames in order', () => {
    const h = connect()
    h.source.fire('trajectory', '{"kind":"flow_structure","structure":{"kind":"step","id":"a"}}')
    h.source.fire('trajectory', '{"kind":"span_start","run_id":"42b20e54"}')
    expect(h.frames).toEqual([
      { kind: 'flow_structure', structure: { kind: 'step', id: 'a' } },
      { kind: 'span_start', run_id: '42b20e54' },
    ])
  })

  it('drops an undecodable frame instead of forwarding it', () => {
    const h = connect()
    h.source.fire('trajectory', 'half a line')
    h.source.fire('trajectory', '{"kind":"emit"}')
    expect(h.frames).toEqual([{ kind: 'emit' }])
  })

  it('ignores events on channels it did not subscribe to', () => {
    const h = connect()
    h.source.fire('message', '{"kind":"emit"}')
    expect(h.frames).toEqual([])
  })

  it('closes the underlying source', () => {
    const h = connect()
    expect(h.source.closed()).toBe(false)
    h.connection.close()
    expect(h.source.closed()).toBe(true)
  })
})
