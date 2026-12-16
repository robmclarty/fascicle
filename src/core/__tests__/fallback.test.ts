import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { suspended_error } from '../errors.js'
import { fallback } from '../fallback.js'
import { run } from '../runner.js'
import { step } from '../step.js'
import { suspend } from '../suspend.js'
import { recording_logger } from '../../../test/fixtures/trajectory.js'

describe('fallback', () => {
  it('runs backup with the same input when primary throws', async () => {
    let backup_input: number | undefined
    const primary = step('primary', (_: number) => {
      throw new Error('primary failed')
    })
    const backup = step('backup', (x: number) => {
      backup_input = x
      return `backup:${x}`
    })
  
    const flow = fallback(primary, backup)
    const result = await run(flow, 42, { install_signal_handlers: false })
  
    expect(result).toBe('backup:42')
    expect(backup_input).toBe(42)
  })

  it('runs backup with handoff(input, err) when handoff is set', async () => {
    let handoff_input: number | undefined
    let handoff_err: unknown
    let backup_input: number | undefined
    const primary = step('primary', (_: number) => {
      throw new Error('primary failed')
    })
    const backup = step('backup', (x: number) => {
      backup_input = x
      return `backup:${x}`
    })

    const flow = fallback(primary, backup, {
      handoff: (input, err) => {
        handoff_input = input
        handoff_err = err
        return input + 100
      },
    })
    const result = await run(flow, 42, { install_signal_handlers: false })

    expect(handoff_input).toBe(42)
    expect(handoff_err).toBeInstanceOf(Error)
    expect((handoff_err as Error).message).toBe('primary failed')
    expect(backup_input).toBe(142)
    expect(result).toBe('backup:142')
  })

  it('does not call handoff when primary succeeds', async () => {
    let handoff_called = false
    const primary = step('primary', (x: number) => `primary:${x}`)
    const backup = step('backup', (x: number) => `backup:${x}`)

    const flow = fallback(primary, backup, {
      handoff: (input) => {
        handoff_called = true
        return input
      },
    })
    const result = await run(flow, 1, { install_signal_handlers: false })

    expect(result).toBe('primary:1')
    expect(handoff_called).toBe(false)
  })

  it('does not call handoff on a control-flow signal', async () => {
    let handoff_called = false
    const primary = suspend({
      id: 'gate',
      on: async () => {},
      resume_schema: z.object({ ok: z.boolean() }),
      combine: (_: number, r) => (r.ok ? 1 : 0),
    })
    const backup = step('backup', (_: number) => -1)

    const flow = fallback(primary, backup, {
      handoff: (input) => {
        handoff_called = true
        return input
      },
    })

    await expect(run(flow, 0, { install_signal_handlers: false })).rejects.toBeInstanceOf(
      suspended_error,
    )
    expect(handoff_called).toBe(false)
  })

  it('returns primary result when primary succeeds', async () => {
    let backup_called = false
    const primary = step('primary', (x: number) => `primary:${x}`)
    const backup = step('backup', (x: number) => {
      backup_called = true
      return `backup:${x}`
    })
  
    const flow = fallback(primary, backup)
    const result = await run(flow, 1, { install_signal_handlers: false })
  
    expect(result).toBe('primary:1')
    expect(backup_called).toBe(false)
  })

  it('propagates backup error when both fail', async () => {
    const primary = step('primary', () => {
      throw new Error('primary failed')
    })
    const backup = step('backup', () => {
      throw new Error('backup failed')
    })

    const flow = fallback(primary, backup)
    await expect(run(flow, 0, { install_signal_handlers: false })).rejects.toThrow('backup failed')
  })

  it('attaches the primary error as the backup error cause when both fail', async () => {
    const primary_err = new Error('primary failed')
    const backup_err = new Error('backup failed')
    const primary = step('primary', () => {
      throw primary_err
    })
    const backup = step('backup', () => {
      throw backup_err
    })

    let caught: unknown
    try {
      await run(fallback(primary, backup), 0, { install_signal_handlers: false })
    } catch (err) {
      caught = err
    }

    expect(caught).toBe(backup_err)
    expect((caught as Error).cause).toBe(primary_err)
  })

  it('does not clobber a cause the backup error already carries', async () => {
    const own_cause = new Error('backup root cause')
    const backup_err = new Error('backup failed', { cause: own_cause })
    const primary = step('primary', () => {
      throw new Error('primary failed')
    })
    const backup = step('backup', () => {
      throw backup_err
    })

    let caught: unknown
    try {
      await run(fallback(primary, backup), 0, { install_signal_handlers: false })
    } catch (err) {
      caught = err
    }

    expect(caught).toBe(backup_err)
    expect((caught as Error).cause).toBe(own_cause)
  })

  it('rethrows a non-Error backup throw untouched when both fail', async () => {
    const backup_err = { code: 'EFAIL' }
    const primary = step('primary', () => {
      throw new Error('primary failed')
    })
    const backup = step('backup', () => {
      throw backup_err
    })

    let caught: unknown
    try {
      await run(fallback(primary, backup), 0, { install_signal_handlers: false })
    } catch (err) {
      caught = err
    }

    // Only Error instances can carry a cause; anything else escapes as-is.
    expect(caught).toBe(backup_err)
    expect('cause' in (caught as object)).toBe(false)
  })

  it('propagates a suspend from the backup without attaching a cause', async () => {
    const primary = step('primary', (_: number) => {
      throw new Error('primary failed')
    })
    const backup = suspend({
      id: 'backup_gate',
      on: async () => {},
      resume_schema: z.object({ ok: z.boolean() }),
      combine: (_: number, r) => (r.ok ? 1 : 0),
    })

    let caught: unknown
    try {
      await run(fallback(primary, backup), 0, { install_signal_handlers: false })
    } catch (err) {
      caught = err
    }

    // The suspend is a control-flow signal, not a failure: it must escape
    // exactly as thrown, without the both-fail cause attachment mutating it.
    expect(caught).toBeInstanceOf(suspended_error)
    expect('cause' in (caught as Error)).toBe(false)
  })

  it('wraps execution in a fallback span', async () => {
    const { logger, events } = recording_logger()
    const flow = fallback(step('p', (x: number) => x), step('b', (x: number) => x))
  
    await run(flow, 1, { trajectory: logger, install_signal_handlers: false })
  
    const start = events.find((e) => e.kind === 'span_start' && e['name'] === 'fallback')
    expect(start).toBeDefined()
  })

  it('records error on span_end when both children fail', async () => {
    const { logger, events } = recording_logger()
    const flow = fallback(
      step('p', () => {
        throw new Error('p')
      }),
      step('b', () => {
        throw new Error('boom')
      }),
    )
  
    await expect(
      run(flow, 0, { trajectory: logger, install_signal_handlers: false }),
    ).rejects.toThrow('boom')
  
    const fallback_end = events.find(
      (e) => e.kind === 'span_end' && typeof e['error'] === 'string' && e['error'] === 'boom',
    )
    expect(fallback_end).toBeDefined()
  })

  it('propagates a suspend from primary without running the backup', async () => {
    let backup_called = false
    const primary = suspend({
      id: 'gate',
      on: async () => {},
      resume_schema: z.object({ ok: z.boolean() }),
      combine: (_: number, r) => (r.ok ? 1 : 0),
    })
    const backup = step('backup', (_: number) => {
      backup_called = true
      return -1
    })

    let caught: unknown
    try {
      await run(fallback(primary, backup), 0, { install_signal_handlers: false })
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(suspended_error)
    expect((caught as suspended_error).suspend_id).toBe('gate')
    expect(backup_called).toBe(false)
  })

  it('resumes a suspended primary through fallback', async () => {
    const primary = suspend({
      id: 'gate',
      on: async () => {},
      resume_schema: z.object({ ok: z.boolean() }),
      combine: (_: number, r) => (r.ok ? 'approved' : 'denied'),
    })
    const backup = step('backup', (_: number) => 'backup')

    const result = await run(fallback(primary, backup), 0, {
      install_signal_handlers: false,
      resume_data: { gate: { ok: true } },
    })

    expect(result).toBe('approved')
  })
})

const always_true = (): boolean => true
const value_of = (o: { value: number }): number => o.value

describe('fallback when', () => {
  it('propagates a primary error when rejects without running the handoff or the backup', async () => {
    let backup_ran = false
    let handoff_ran = false
    const schema_failure = new Error('schema')
    const primary = step('primary', (_: number): string => {
      throw schema_failure
    })
    const backup = step('backup', (_: number) => {
      backup_ran = true
      return 'backup'
    })
    const flow = fallback(primary, backup, {
      when: (err) => (err as Error).message === 'provider',
      handoff: (input) => {
        handoff_ran = true
        return input
      },
    })

    const caught = await run(flow, 1, { install_signal_handlers: false }).catch((e: unknown) => e)
    expect(caught).toBe(schema_failure)
    expect(backup_ran).toBe(false)
    expect(handoff_ran).toBe(false)
  })

  it('runs the backup for a primary error when accepts', async () => {
    const primary = step('primary', (_: number): string => {
      throw new Error('provider')
    })
    const backup = step('backup', (x: number) => `backup:${x}`)
    const flow = fallback(primary, backup, {
      when: (err) => (err as Error).message === 'provider',
    })
    expect(await run(flow, 1, { install_signal_handlers: false })).toBe('backup:1')
  })

  it('never consults when for a control-flow signal', async () => {
    let when_calls = 0
    const primary = step('primary', (_: number): string => {
      throw new suspended_error('gate', {})
    })
    const flow = fallback(primary, step('backup', () => 'backup'), {
      when: () => {
        when_calls += 1
        return true
      },
    })
    await expect(run(flow, 1, { install_signal_handlers: false })).rejects.toBeInstanceOf(
      suspended_error,
    )
    expect(when_calls).toBe(0)
  })
})

describe('fallback project', () => {
  it('reports the primary as the source when it succeeds', async () => {
    const flow = fallback(
      step('primary', (x: number) => x * 2),
      step('backup', (x: number) => x * 3),
      { project: (outcome) => outcome },
    )
    expect(await run(flow, 5, { install_signal_handlers: false })).toEqual({
      value: 10,
      source: 'primary',
    })
  })

  it('reports the backup as the source with the error that sent the run there', async () => {
    const primary_failure = new Error('provider')
    const flow = fallback(
      step('primary', (_: number): number => {
        throw primary_failure
      }),
      step('backup', (x: number) => x * 3),
      {
        project: ({ value, source, primary_error }) =>
          source === 'backup' ? { degraded: value, primary_error } : { full: value },
      },
    )
    expect(await run(flow, 5, { install_signal_handlers: false })).toEqual({
      degraded: 15,
      primary_error: primary_failure,
    })
  })

  it('outputs the value itself when project is omitted', async () => {
    const flow = fallback(
      step('primary', (_: number): number => {
        throw new Error('provider')
      }),
      step('backup', (x: number) => x * 3),
    )
    expect(await run(flow, 5, { install_signal_handlers: false })).toBe(15)
  })

  it('does not run the backup when project throws over the primary value', async () => {
    let backup_ran = false
    const flow = fallback(
      step('primary', (x: number) => x),
      step('backup', (x: number) => {
        backup_ran = true
        return x
      }),
      {
        project: () => {
          throw new Error('bad projection')
        },
      },
    )
    await expect(run(flow, 5, { install_signal_handlers: false })).rejects.toThrow(
      'bad projection',
    )
    expect(backup_ran).toBe(false)
  })

  it('records when, handoff, project, and the name in the step metadata only when set', () => {
    const double = step('d', (n: number) => n * 2)
    const negate = (n: number): number => -n
    const full = fallback(double, double, {
      when: always_true,
      handoff: negate,
      project: value_of,
      name: 'guarded',
    }).config
    expect(full?.['when']).toBe(always_true)
    expect(full?.['handoff']).toBe(negate)
    expect(full?.['project']).toBe(value_of)
    expect(full?.['display_name']).toBe('guarded')
    expect(fallback(double, double).config).toBeUndefined()
  })
})

describe('fallback after caller cancellation', () => {
  it('propagates the caller reason when a native timer rejects with AbortError', async () => {
    const { setTimeout: sleep } = await import('node:timers/promises')
    const started = Promise.withResolvers<void>()
    const ctl = new AbortController()
    const reason = new Error('caller went away')
    const { logger, events } = recording_logger()
    const calls: string[] = []
    const flow = fallback(
      step('timer', (_: string, ctx) => {
        started.resolve()
        return sleep(5000, 'ok', { signal: ctx.abort })
      }),
      step('backup', () => String(calls.push('backup'))),
      { when: () => Boolean(calls.push('when')), handoff: () => String(calls.push('handoff')) },
    )
    const result = run(flow, 'in', { abort: ctl.signal, trajectory: logger })
    await started.promise
    ctl.abort(reason)
    await expect(result).rejects.toBe(reason)
    expect(calls).toEqual([])
    expect(events.at(-1)).toMatchObject({ kind: 'run_end', status: 'aborted' })
  })

  it.each(['when', 'handoff'])('stops if %s cancels', async (where) => {
    const ctl = new AbortController()
    const calls: string[] = []
    const flow = fallback(
      step('fail', (_: string): string => { throw new Error('failed') }),
      step('backup', () => String(calls.push('backup'))),
      {
        when: () => {
          if (where === 'when') ctl.abort()
          return true
        },
        handoff: (input) => {
          calls.push('handoff')
          ctl.abort()
          return input
        },
      },
    )
    const result = run(flow, 'in', { abort: ctl.signal })
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(calls).toEqual(where === 'when' ? [] : ['handoff'])
  })
})
