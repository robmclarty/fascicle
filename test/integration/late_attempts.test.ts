import { setTimeout as wait } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { checkpoint, durable, gate, retry, run, sequence, step, suspend, timeout, type DurableStore } from 'fascicle'
import { memory_store } from 'fascicle/adapters'

const quiet = { install_signal_handlers: false }
const second_try = { max_attempts: 2, backoff_ms: 1 }
const send = step('send', (text: string) => `sent ${text}`)

it('sends the draft the approver saw when an attempt that timed out finishes late', async () => {
  const late = Promise.withResolvers<string>()
  const write = vi.fn((): string | Promise<string> => 'draft B').mockImplementationOnce(() => late.promise)
  const kept = checkpoint(step('write', write), { key: 'draft', on_write_error: 'fail', on_read_error: 'fail' })
  const flow = sequence([
    retry(timeout(kept, 20), second_try),
    suspend({ id: 'approve', on: () => {}, resume_schema: z.boolean(), combine: (draft: string) => draft }),
    send,
  ])
  const asked = await run.until_suspended(flow, null, { ...quiet, checkpoint_store: memory_store() })
  if (asked.kind !== 'suspended') throw new Error('expected a suspension')
  expect(asked.payload).toEqual({ input: 'draft B' })

  // The first attempt ignored its signal, and it ends while the approver reads.
  late.resolve('draft A')
  await wait(5)

  expect(await asked.resume(true)).toEqual({ kind: 'done', output: 'sent draft B' })
})

it('never pins the late result of an attempt that timed out as the one a durable gate showed', async () => {
  const late = Promise.withResolvers<string>()
  const draft = vi.fn((): string | Promise<string> => 'B').mockImplementationOnce(() => late.promise)
  const approved = gate(step('draft', draft), {
    id: 'approve',
    // The first attempt ends while the gate gets the second one's draft ready.
    format: async (text) => {
      late.resolve('A')
      await wait(10)
      return `summary of ${text}`
    },
  })
  const flow = sequence([retry(timeout(approved, 100), second_try), send])
  const runs = durable({ store: memory_store() })
  expect(await runs.start('job', flow, null, quiet)).toMatchObject({
    kind: 'suspended', payload: { input: 'summary of B' },
  })
  expect(await runs.resume('job', flow, { approve: true }, quiet)).toMatchObject({ kind: 'done', output: 'sent B' })
})

it('never pins the result of an attempt that timed out while the store was saving it', async () => {
  const saving = Promise.withResolvers<void>()
  const base = memory_store()
  let writes = 0
  // The first value takes the store longer than the attempt has.
  const store: DurableStore = {
    scope: (prefix) => {
      const scope = base.scope(prefix)
      return {
        ...scope,
        set_if: async (key, value, expected) => {
          if (key.startsWith('value:')) writes += 1
          if (writes === 1 && key.startsWith('value:')) await saving.promise
          return scope.set_if(key, value, expected)
        },
      }
    },
  }
  const draft = vi.fn(() => 'B').mockImplementationOnce(() => 'A')
  const approved = gate(step('draft', draft), {
    id: 'approve',
    format: async (text) => {
      saving.resolve()
      await wait(10)
      return `summary of ${text}`
    },
  })
  const flow = sequence([retry(timeout(approved, 100), second_try), send])
  const runs = durable({ store })
  expect(await runs.start('job', flow, null, quiet)).toMatchObject({
    kind: 'suspended', payload: { input: 'summary of B' },
  })
  expect(await runs.resume('job', flow, { approve: true }, quiet)).toMatchObject({ kind: 'done', output: 'sent B' })
})
