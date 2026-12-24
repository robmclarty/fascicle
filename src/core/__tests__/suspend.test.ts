import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { duplicate_suspend_id_error, resume_validation_error, suspended_error } from '../errors.js'
import { loop } from '../loop.js'
import { map } from '../map.js'
import { run } from '../runner.js'
import { step } from '../step.js'
import { suspend } from '../suspend.js'
import type { RunContext, TrajectoryEvent } from '../types.js'
import { recording_logger } from '../../../test/fixtures/trajectory.js'

const QUIET = { install_signal_handlers: false } as const
const APPROVED = { ...QUIET, resume_data: { approve: true } } as const
const REACHED_TWICE = { kind: 'duplicate_suspend_id_error', reason: 'reached_twice', suspend_id: 'approve', paths: [] }

// A suspend that hands back whatever it was given once it's approved.
function pass_through<v>(): ReturnType<typeof suspend<v, v, boolean>> {
  return suspend({ id: 'approve', on: () => {}, resume_schema: z.boolean(), combine: (input: v) => input })
}

// A step whose body reaches `gate` twice through ctx.call, once on each
// input, which the declared tree doesn't show.
function reach_twice(first: unknown, second: unknown) {
  const gate = pass_through<unknown>()
  return step('twice', async (_: null, ctx: RunContext) => {
    await ctx.call(gate, first)
    return ctx.call(gate, second)
  })
}

describe('suspend', () => {
  it('calls on(input, ctx) and throws suspended_error on first encounter', async () => {
    const on_spy = vi.fn(async () => {})
    const flow = suspend({
      id: 'approve',
      on: on_spy,
      resume_schema: z.object({ approved: z.boolean() }),
      combine: async (_: { brief: string }, resume, _ctx) =>
        resume.approved ? 'shipped' : 'rejected',
    })
  
    await expect(
      run(flow, { brief: 'hi' }, { install_signal_handlers: false }),
    ).rejects.toBeInstanceOf(suspended_error)
    expect(on_spy).toHaveBeenCalledTimes(1)
  })

  it('records suspended { suspend_id, step_id } on the wire before the span-end error', async () => {
    const flow = suspend({
      id: 'approve',
      on: async () => {},
      resume_schema: z.object({ approved: z.boolean() }),
      combine: (_: { brief: string }, resume) => (resume.approved ? 'shipped' : 'rejected'),
    })

    const { events, result } = run.stream(flow, { brief: 'hi' }, {
      install_signal_handlers: false,
    })
    await expect(result).rejects.toBeInstanceOf(suspended_error)

    const collected: TrajectoryEvent[] = []
    for await (const event of events) collected.push(event)

    const suspended_idx = collected.findIndex((e) => e.kind === 'suspended')
    const span_end_idx = collected.findIndex((e) => e.kind === 'span_end')
    expect(suspended_idx).toBeGreaterThanOrEqual(0)
    expect(span_end_idx).toBeGreaterThanOrEqual(0)
    expect(suspended_idx).toBeLessThan(span_end_idx)

    expect(collected[suspended_idx]).toMatchObject({
      kind: 'suspended',
      suspend_id: 'approve',
      step_id: 'approve',
    })
    // The event this must precede is genuinely the span-end carrying the error.
    expect(collected[span_end_idx]).toMatchObject({ error_kind: 'suspended_error' })
  })

  it('does not record a suspended event on a resume that completes', async () => {
    const flow = suspend({
      id: 'approve',
      on: async () => {},
      resume_schema: z.object({ approved: z.boolean() }),
      combine: (_: { brief: string }, resume) => (resume.approved ? 'shipped' : 'rejected'),
    })

    const { events, result } = run.stream(flow, { brief: 'hi' }, {
      install_signal_handlers: false,
      resume_data: { approve: { approved: true } },
    })
    await expect(result).resolves.toBe('shipped')

    const collected: TrajectoryEvent[] = []
    for await (const event of events) collected.push(event)
    expect(collected.some((e) => e.kind === 'suspended')).toBe(false)
  })

  it('calls combine with valid resume data and returns the result', async () => {
    const flow = suspend({
      id: 'approve',
      on: async () => {},
      resume_schema: z.object({ decision: z.enum(['yes', 'no']) }),
      combine: (_: { brief: string }, resume) => `decision: ${resume.decision}`,
    })
  
    const result = await run(flow, { brief: 'hi' }, {
      install_signal_handlers: false,
      resume_data: { approve: { decision: 'yes' } },
    })
    expect(result).toBe('decision: yes')
  })

  it('throws resume_validation_error with the vendor-neutral issue list on invalid resume', async () => {
    const schema = z.object({ n: z.number(), s: z.string() })
    const combine_spy = vi.fn(() => 'never')
    const flow = suspend({
      id: 'x',
      on: async () => {},
      resume_schema: schema,
      combine: combine_spy,
    })

    let caught: unknown = undefined
    try {
      await run(flow, 'input', {
        install_signal_handlers: false,
        resume_data: { x: { n: 'not-a-number', s: 42 } },
      })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(resume_validation_error)
    if (caught instanceof resume_validation_error) {
      expect(caught.issues.length).toBeGreaterThan(0)
      expect(caught.issues.some((issue) => issue.path?.[0] === 'n')).toBe(true)
      expect(caught.issues.some((issue) => issue.path?.[0] === 's')).toBe(true)
    }
    expect(combine_spy).not.toHaveBeenCalled()
  })

  it('allows re-run with valid data after invalid resume', async () => {
    const schema = z.object({ decision: z.string() })
    const flow = suspend({
      id: 'x',
      on: async () => {},
      resume_schema: schema,
      combine: (_: string, r) => `ok: ${r.decision}`,
    })
  
    await expect(
      run(flow, 'input', {
        install_signal_handlers: false,
        resume_data: { x: { decision: 42 } },
      }),
    ).rejects.toBeInstanceOf(resume_validation_error)
  
    const result = await run(flow, 'input', {
      install_signal_handlers: false,
      resume_data: { x: { decision: 'yes' } },
    })
    expect(result).toBe('ok: yes')
  })

  it('accepts a step returned from combine and dispatches it', async () => {
    const inner = step('after', (i: string) => `post:${i}`)
    const flow = suspend({
      id: 'go',
      on: async () => {},
      resume_schema: z.object({ ok: z.boolean() }),
      combine: (_input: string, _resume) => inner,
    })
  
    const result = await run(flow, 'hello', {
      install_signal_handlers: false,
      resume_data: { go: { ok: true } },
    })
    expect(result).toBe('post:hello')
  })
})

// A gate waiting on CI, with a deadline when one is given.
const ci_gate = (deadline_ms?: number) =>
  suspend({
    id: 'ci',
    ...(deadline_ms === undefined ? {} : { deadline_ms }),
    on: () => {},
    resume_schema: z.object({ green: z.boolean() }),
    combine: (_: string, resume) => (resume.green ? 'merge' : 'hold'),
  })

describe('suspend resume lookup', () => {
  it('suspends a gate named like an Object.prototype member when its data is absent', async () => {
    const flow = suspend({
      id: 'toString',
      on: () => {},
      resume_schema: z.object({ ok: z.boolean() }),
      combine: (_: string, resume) => resume.ok,
    })
    await expect(
      run(flow, 'in', { install_signal_handlers: false, resume_data: {} }),
    ).rejects.toBeInstanceOf(suspended_error)
    await expect(
      run(flow, 'in', { install_signal_handlers: false, resume_data: { toString: { ok: true } } }),
    ).resolves.toBe(true)
  })
})

describe('suspend deadlines', () => {

  it('raises its deadline on the suspended_error and the suspended event', async () => {
    const { logger, events } = recording_logger()
    const err: unknown = await run(ci_gate(5_000), 'pr', {
      install_signal_handlers: false,
      trajectory: logger,
    }).catch((caught: unknown) => caught)
    expect(err).toBeInstanceOf(suspended_error)
    expect((err as suspended_error).deadline_ms).toBe(5_000)
    expect(events.find((e) => e.kind === 'suspended')).toMatchObject({
      suspend_id: 'ci',
      deadline_ms: 5_000,
    })
  })

  it('leaves the deadline off the event when the gate sets none', async () => {
    const { logger, events } = recording_logger()
    const err: unknown = await run(ci_gate(), 'pr', {
      install_signal_handlers: false,
      trajectory: logger,
    }).catch((caught: unknown) => caught)
    expect((err as suspended_error).deadline_ms).toBeUndefined()
    const suspended = events.find((e) => e.kind === 'suspended') ?? {}
    expect('deadline_ms' in suspended).toBe(false)
  })

  it('shows its deadline in the step config only when it has one', () => {
    expect(ci_gate(5_000).config).toStrictEqual({ id: 'ci', deadline_ms: 5_000 })
    expect(ci_gate().config).toStrictEqual({ id: 'ci' })
  })

  it('names itself on a resume_validation_error', async () => {
    const err: unknown = await run(ci_gate(), 'pr', {
      install_signal_handlers: false,
      resume_data: { ci: { green: 'yes' } },
    }).catch((caught: unknown) => caught)
    expect(err).toBeInstanceOf(resume_validation_error)
    expect((err as resume_validation_error).suspend_id).toBe('ci')
    expect((err as resume_validation_error).message).toBe('resume data for ci failed validation')
  })
})

describe('suspend ids', () => {
  it.each([
    ['', '_'],
    ['approve draft', 'approve_draft'],
  ])('refuses the id %j when it is built, since resume data is keyed by it', (id, suggested) => {
    const build = () =>
      suspend({ id, on: () => {}, resume_schema: z.object({}), combine: (input: string) => input })
    expect(build).toThrow(TypeError)
    expect(build).toThrow(
      `suspend id ${JSON.stringify(id)} is not a valid identifier: ids are read back as property names, so use ${suggested} and put the label in name`,
    )
  })

  it('carries a prose label in name, where the id rule does not reach', () => {
    const labelled = suspend({
      id: 'approve_draft',
      name: 'approve draft',
      on: () => {},
      resume_schema: z.object({}),
      combine: (input: string) => input,
    })
    expect(labelled.config).toStrictEqual({ id: 'approve_draft', display_name: 'approve draft' })
  })
})

describe('a suspend that one run reaches again', () => {
  it('suspends in round one of a loop, and fails its resume at round two on another input', async () => {
    const flow = loop({
      init: (n: number) => n,
      body: suspend({ id: 'approve', on: () => {}, resume_schema: z.boolean(), combine: (n: number) => n + 1 }),
      finish: (n) => n,
      max_rounds: 3,
    })

    await expect(run(flow, 0, QUIET)).rejects.toBeInstanceOf(suspended_error)
    const err: unknown = await run(flow, 0, APPROVED).then(
      () => 'resolved',
      (e: unknown) => e,
    )
    expect(err).toMatchObject(REACHED_TWICE)
    expect(err).toBeInstanceOf(duplicate_suspend_id_error)
  })

  it('fails a map whose items each reach it at the second item on resume', async () => {
    const combined: number[] = []
    const flow = map({
      items: (list: number[]) => list,
      do: suspend({
        id: 'approve',
        on: () => {},
        resume_schema: z.boolean(),
        combine: (n: number) => {
          combined.push(n)
          return n
        },
      }),
    })

    await expect(run(flow, [1, 2], APPROVED)).rejects.toMatchObject(REACHED_TWICE)
    expect(combined).toEqual([1])
  })

  it('fails when a loop changes the input object in place between two reaches', async () => {
    const flow = loop({
      init: (n: number) => ({ n }),
      body: suspend({
        id: 'approve',
        on: () => {},
        resume_schema: z.boolean(),
        combine: (state: { n: number }) => {
          state.n += 1
          return state
        },
      }),
      finish: (state) => state.n,
      max_rounds: 3,
    })

    await expect(run(flow, 0, APPROVED)).rejects.toMatchObject(REACHED_TWICE)
  })

  const held = { n: 1n }

  it.each<[string, unknown, unknown]>([
    ['the same value', 1n, 1n],
    ['the same object, which holds a BigInt', held, held],
    ['an input that JSON drops', undefined, undefined],
    ['two objects with the same JSON, whatever the key order', { a: 1, b: null, c: [1, 2] }, { c: [1, 2], b: null, a: 1 }],
  ])('passes a second reach on %s', async (_, first, second) => {
    expect(await run(reach_twice(first, second), null, APPROVED)).toBe(second)
  })

  it.each<[string, unknown, unknown]>([
    ['another BigInt', 1n, 2n],
    ['another object that holds the same BigInt', { n: 1n }, { n: 1n }],
    ['other JSON', { a: 1 }, { a: 2 }],
    ['an array against an object with the same entries', [1, 2], { 0: 1, 1: 2 }],
  ])('fails a second reach on %s', async (_, first, second) => {
    await expect(run(reach_twice(first, second), null, APPROVED)).rejects.toMatchObject(REACHED_TWICE)
  })

  it('fails a map of files at the second one, though JSON writes both alike', async () => {
    const published: string[] = []
    const flow = map({
      items: (files: File[]) => files,
      do: suspend({
        id: 'approve',
        on: () => {},
        resume_schema: z.boolean(),
        combine: (file: File) => {
          published.push(file.name)
          return file.name
        },
      }),
    })
    const files = [new File(['a'], 'a.txt'), new File(['b'], 'b.txt')]

    await expect(run(flow, files, APPROVED)).rejects.toMatchObject(REACHED_TWICE)
    expect(published).toEqual(['a.txt'])
  })

  // An object that keeps what it holds where nobody can read it.
  class Sealed {
    readonly #content: string
    constructor(content: string) {
      this.#content = content
    }
    open(): string {
      return this.#content
    }
  }
  const file = new File(['a'], 'a.txt')
  const send = () => 'sent'

  it.each<[string, unknown, unknown]>([
    ['another file in the same place', { file, title: 'a' }, { file: new File(['b'], 'b.txt'), title: 'a' }],
    ['the same file in another place', { a: file, b: null }, { a: null, b: file }],
    ['another object that shows nothing', new Sealed('a'), new Sealed('b')],
    ['another map', new Map([['a', 1]]), new Map([['a', 2]])],
    ['another set', [new Set(['a'])], [new Set(['b'])]],
    ['another error', { error: new Error('a') }, { error: new Error('b') }],
    ['an error with another cause', new Error('a', { cause: 'x' }), new Error('a', { cause: 'y' })],
    ['an error whose message is no key of its own', new DOMException('a'), new DOMException('b')],
    ['another number that JSON writes as null', { n: Number.NaN }, { n: Number.POSITIVE_INFINITY }],
    ['another function', { send }, { send: () => 'sent' }],
    ['a set that turned empty', new Set(['a']), new Set()],
  ])('fails a second reach on %s', async (_, first, second) => {
    await expect(run(reach_twice(first, second), null, APPROVED)).rejects.toMatchObject(REACHED_TWICE)
  })

  it.each<[string, unknown, unknown]>([
    ['the same file and function in an object built anew', { file, send }, { send, file }],
    ['an equal map and set', [new Map([['a', { n: 1 }]]), new Set([1])], [new Map([['a', { n: 1 }]]), new Set([1])]],
    ['an equal error, made somewhere else', { error: new TypeError('a') }, { error: new TypeError('a') }],
    ['NaN again', [Number.NaN], [Number.NaN]],
    ['an object without a prototype', Object.create(null), {}],
  ])('passes a second reach on %s', async (_, first, second) => {
    expect(await run(reach_twice(first, second), null, APPROVED)).toBe(second)
  })

  it('fails when a map changes in place between two reaches', async () => {
    const seen = new Map([['a', 1]])
    const approve = pass_through<unknown>()
    const flow = step('twice', async (_: null, ctx: RunContext) => {
      await ctx.call(approve, seen)
      seen.set('b', 2)
      return ctx.call(approve, seen)
    })
    await expect(run(flow, null, APPROVED)).rejects.toMatchObject(REACHED_TWICE)
  })

  it('keeps the notes of two runs of one flow apart', async () => {
    const flow = pass_through<string>()

    const outputs = await Promise.all([run(flow, 'first', APPROVED), run(flow, 'second', APPROVED)])
    expect(outputs).toEqual(['first', 'second'])
    expect(await run(flow, 'third', APPROVED)).toBe('third')
  })
})
