import { setTimeout as wait } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { aborted_error } from '../errors.js'
import { parallel } from '../parallel.js'
import { retry } from '../retry.js'
import { run } from '../runner.js'
import { scope, stash, use } from '../scope.js'
import { step } from '../step.js'
import { timeout } from '../timeout.js'
import { remove_signal_listeners } from '../../../test/fixtures/signal_listeners.js'

describe('scope / stash / use', () => {
  afterEach(remove_signal_listeners)

  it('reads two stashed values via a terminal use', async () => {
    const flow = scope([
      stash('a', step('source_a', () => 1)),
      stash('b', step('source_b', () => 2)),
      use(['a', 'b'], (s) => (s.a as number) + (s.b as number)),
    ])
  
    const result = await run(flow, 'ignored', { install_signal_handlers: false })
    expect(result).toBe(3)
  })

  it('stash passes its source output through as its output', async () => {
    let seen_input: unknown = undefined
    const flow = scope([
      stash('a', step('source_a', () => 7)),
      step('after', (input: number) => {
        seen_input = input
        return input * 10
      }),
    ])
  
    const result = await run(flow, 'ignored', { install_signal_handlers: false })
    expect(seen_input).toBe(7)
    expect(result).toBe(70)
  })

  it('inner scope reads outer state; outer does not see inner state', async () => {
    const flow = scope([
      stash('outer_key', step('a', () => 'outer_value')),
      scope([
        stash('inner_key', step('b', () => 'inner_value')),
        use(['outer_key', 'inner_key'], (s) => ({
          outer: s.outer_key,
          inner: s.inner_key,
        })),
      ]),
      use(['outer_key', 'inner_key'], (s) => ({
        outer: s.outer_key,
        inner: s.inner_key,
      })),
    ])
  
    const result = await run(flow, 'ignored', { install_signal_handlers: false })
    expect(result).toEqual({ outer: 'outer_value', inner: undefined })
  })

  it('scope output equals the last child output', async () => {
    const flow = scope([
      stash('a', step('a', () => 1)),
      step('last', (_: number) => 'final' as const),
    ])
    const result = await run(flow, null, { install_signal_handlers: false })
    expect(result).toBe('final')
  })

  it('stash at top level throws the scope-marker error', async () => {
    const bare = stash('x', step('s', () => 1))
    await expect(run(bare, null, { install_signal_handlers: false })).rejects.toThrow(
      "stash('x') ran outside any scope(): wrap it and the steps that use() its key in scope([...])",
    )
  })

  it('use at top level throws the scope-marker error', async () => {
    const bare = use(['x', 'y'], () => 'ok')
    await expect(run(bare, null, { install_signal_handlers: false })).rejects.toThrow(
      "use(['x', 'y']) ran outside any scope(): wrap it and the stash() steps that set its keys in scope([...])",
    )
  })

  it('stash nested in a parallel outside any scope throws the same error', async () => {
    const flow = parallel({ a: stash('x', step('s', () => 1)) })
    await expect(run(flow, null, { install_signal_handlers: false })).rejects.toThrow(
      "stash('x') ran outside any scope()",
    )
  })

  it('inner scope stash does not overwrite outer state', async () => {
    const flow = scope([
      stash('key', step('outer_src', () => 'outer')),
      scope([
        stash('key', step('inner_src', () => 'inner')),
        use(['key'], (s) => s.key),
      ]),
      use(['key'], (s) => s.key),
    ])
    const result = await run(flow, null, { install_signal_handlers: false })
    expect(result).toBe('outer')
  })

  it('keeps the value of the attempt that counted when one that timed out ends late', async () => {
    const late = Promise.withResolvers<string>()
    const write = vi.fn((): string | Promise<string> => 'draft B').mockImplementationOnce(() => late.promise)
    const flow = scope([
      retry(timeout(stash('draft', step('write', write)), 20), { max_attempts: 2, backoff_ms: 1 }),
      step('review', async (draft: string) => {
        // The first attempt ignored its signal, and it ends during the review.
        late.resolve('draft A')
        await wait(5)
        return draft
      }),
      use(['draft'], (s, reviewed: string) => ({ reviewed, sent: s.draft })),
    ])

    expect(await run(flow, null, { install_signal_handlers: false })).toEqual({
      reviewed: 'draft B',
      sent: 'draft B',
    })
  })

  it('does not run the next child once the context is aborted', async () => {
    let second_ran = false
    const flow = scope([
      step('first', (x: number) => {
        process.emit('SIGINT')
        return x
      }),
      step('second', (_: number) => {
        second_ran = true
        return 'second'
      }),
    ])

    await expect(run(flow, 0)).rejects.toBeInstanceOf(aborted_error)
    expect(second_ran).toBe(false)
  })
})
