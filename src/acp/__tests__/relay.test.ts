import { describe, expect, it } from 'vitest'
import type { SessionUpdate } from '@agentclientprotocol/sdk'
import { run, step } from '#core'
import type { RunContext, TrajectoryEvent, TrajectoryLogger } from '#core'
import { acp_send, acp_stop, named_stop, sent_update } from '../relay.js'
import { stop_reason_of } from '../usage.js'

/** Run `body` as a step and return every `emit` event it recorded. */
async function emitted(body: (ctx: RunContext) => void): Promise<TrajectoryEvent[]> {
  const events: TrajectoryEvent[] = []
  const trajectory: TrajectoryLogger = {
    record: (event) => {
      events.push(event)
    },
    start_span: (name) => name,
    end_span: () => {},
  }
  await run(
    step('relay', (_: string, ctx) => {
      body(ctx)
      return ''
    }),
    'go',
    { trajectory, install_signal_handlers: false },
  )
  return events.filter((event) => event.kind === 'emit')
}

const chunk: SessionUpdate = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'from the child' } }

const card: SessionUpdate = { sessionUpdate: 'tool_call', toolCallId: 'child-1', title: 'Read a file', kind: 'read', status: 'pending' }

/** An `emit` event as `ctx.emit` records one. */
function emit(fields: Record<string, unknown>): TrajectoryEvent {
  return { kind: 'emit', ...fields }
}

describe('acp_send', () => {
  it('records one emit event marked as a send, carrying the update as it was given', async () => {
    const events = await emitted((ctx) => acp_send(ctx, chunk))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'emit', acp: 'send', update: chunk })
    expect(events[0]?.['update']).toBe(chunk)
  })

  it('records an event that reads back as the same update', async () => {
    const [event] = await emitted((ctx) => acp_send(ctx, card))
    expect(event === undefined ? undefined : sent_update(event)).toBe(card)
  })
})

describe('sent_update', () => {
  it('reads the update of an emit marked as a send', () => {
    expect(sent_update(emit({ acp: 'send', update: chunk }))).toBe(chunk)
    expect(sent_update(emit({ acp: 'send', update: card }))).toBe(card)
  })

  it('takes an update of a kind it does not know on its sessionUpdate alone', () => {
    const later = { sessionUpdate: 'something_newer', anything: 1 }
    expect(sent_update(emit({ acp: 'send', update: later }))).toBe(later)
  })

  it.each<[string, TrajectoryEvent]>([
    ['an event of another kind', { kind: 'custom', acp: 'send', update: chunk }],
    ['an emit with no mark', emit({ update: chunk })],
    ['an emit with another mark', emit({ acp: 'stop', update: chunk })],
    ['a send with no update', emit({ acp: 'send' })],
    ['a send whose update is not a record', emit({ acp: 'send', update: 'agent_message_chunk' })],
    ['a send whose update is a list', emit({ acp: 'send', update: [chunk] })],
    ['a send whose update is null', emit({ acp: 'send', update: null })],
    ['a send whose update has no sessionUpdate', emit({ acp: 'send', update: { content: { type: 'text', text: 'x' } } })],
    ['a send whose sessionUpdate is not a string', emit({ acp: 'send', update: { sessionUpdate: 7 } })],
  ])('maps %s to nothing', (_, event) => {
    expect(sent_update(event)).toBeUndefined()
  })

  it.each(['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk'])(
    'wants a content record with a string type, and a string text on a text one, on a %s',
    (kind) => {
      const read = (content: unknown): SessionUpdate | undefined => sent_update(emit({ acp: 'send', update: { sessionUpdate: kind, content } }))
      expect(read({ type: 'text', text: 'x' })).toStrictEqual({ sessionUpdate: kind, content: { type: 'text', text: 'x' } })
      expect(read({ type: 'later_kind' })).toStrictEqual({ sessionUpdate: kind, content: { type: 'later_kind' } })
      expect(sent_update(emit({ acp: 'send', update: { sessionUpdate: kind } }))).toBeUndefined()
      expect(read('text')).toBeUndefined()
      expect(read(null)).toBeUndefined()
      expect(read(['text'])).toBeUndefined()
      expect(read({ text: 'x' })).toBeUndefined()
      expect(read({ type: 7 })).toBeUndefined()
      expect(read({ type: 'text' })).toBeUndefined()
      expect(read({ type: 'text', text: 7 })).toBeUndefined()
    },
  )

  it('passes any other kind without a content record', () => {
    const plan = { sessionUpdate: 'plan', entries: [] }
    expect(sent_update(emit({ acp: 'send', update: plan }))).toBe(plan)
    expect(sent_update(emit({ acp: 'send', update: { sessionUpdate: 'tool_call_update', toolCallId: 'x', content: 'odd' } }))).toStrictEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'x',
      content: 'odd',
    })
  })
})

const REASONS = ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal'] as const

/** A `finish` chunk as a model call records one. */
function finish(finish_reason: string): TrajectoryEvent {
  return { kind: 'model_chunk', step_id: 'm', chunk: { kind: 'finish', finish_reason, usage: { input_tokens: 1, output_tokens: 1 } } }
}

describe('acp_stop', () => {
  it.each(REASONS)('records one emit event marked as a stop, naming %s, which reads back as it', async (reason) => {
    const events = await emitted((ctx) => acp_stop(ctx, reason))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'emit', acp: 'stop', reason })
    expect(events[0] === undefined ? undefined : named_stop(events[0])).toBe(reason)
  })
})

describe('named_stop', () => {
  it.each<[string, TrajectoryEvent]>([
    ['an event of another kind', { kind: 'custom', acp: 'stop', reason: 'max_tokens' }],
    ['an emit with no mark', emit({ reason: 'max_tokens' })],
    ['an emit with another mark', emit({ acp: 'send', reason: 'max_tokens' })],
    ['a stop with no reason', emit({ acp: 'stop' })],
    ['a stop that names cancelled', emit({ acp: 'stop', reason: 'cancelled' })],
    ['a stop that names a reason the protocol lacks', emit({ acp: 'stop', reason: 'tired' })],
    ['a stop whose reason is not a string', emit({ acp: 'stop', reason: ['max_tokens'] })],
  ])('reads %s as naming nothing', (_, event) => {
    expect(named_stop(event)).toBeUndefined()
  })
})

describe('stop_reason_of', () => {
  it.each(REASONS)('gives the turn the reason a flow named: %s', (reason) => {
    expect(stop_reason_of(emit({ acp: 'stop', reason }))).toBe(reason)
  })

  it.each<[string, string]>([
    ['stop', 'end_turn'],
    ['length', 'max_tokens'],
    ['max_steps', 'max_turn_requests'],
    ['content_filter', 'refusal'],
  ])("gives the turn the reason a model call's finish with %s earns: %s", (finish_reason, expected) => {
    expect(stop_reason_of(finish(finish_reason))).toBe(expected)
  })

  it('says nothing for an event that neither finishes a model call nor names a reason', () => {
    expect(stop_reason_of(emit({ acp: 'send', update: chunk }))).toBeUndefined()
    expect(stop_reason_of(emit({ acp: 'stop', reason: 'cancelled' }))).toBeUndefined()
    expect(stop_reason_of({ kind: 'model_chunk', step_id: 'm', chunk: { kind: 'text', text: 'x', step_index: 0 } })).toBeUndefined()
    expect(stop_reason_of({ kind: 'span_start', id: 'm' })).toBeUndefined()
  })
})
