import { setTimeout as wait } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { checkpoint } from '../checkpoint.js'
import { durable, type DurableStore } from '../durable.js'
import { durable_values, empty_values, valid_values } from '../durable_values.js'
import { retry } from '../retry.js'
import { sequence } from '../sequence.js'
import { step } from '../step.js'
import { suspend } from '../suspend.js'
import { timeout } from '../timeout.js'
import type { ScopedCheckpointStore } from '../types.js'
import { memory_store } from '../../../test/fixtures/memory_store.js'

it('keeps deleted and cleared legacy keys hidden across drives', async () => {
  const root = memory_store().scope('job')
  const old = root.scope('flow')
  await old.set('old', 'original')
  await old.scope('a').set('nested', 'original')
  const start = (saved = empty_values(true)) =>
    durable_values(root, 'nonce', 'job', saved, async () => {})
  const drive = start()
  const store = drive.checkpoints
  expect(await store.get('old')).toBe('original')
  await store.delete('old')
  await store.scope?.('a').set('new', 1)
  await store.scope?.('ab').set('new', 2)
  await store.scope?.('a').clear()
  const saved = await drive.finish()
  expect(valid_values(saved, 'other')).toBe(false)
  const resumed = start(saved).checkpoints
  expect(await resumed.get('old')).toBeNull()
  expect(await resumed.scope?.('a').get('nested')).toBeNull()
  expect(await resumed.scope?.('a').get('new')).toBeNull()
  expect(await resumed.scope?.('ab').get('new')).toBe(2)
  await expect(store.delete('old')).rejects.toMatchObject({ kind: 'aborted_error' })
})

it('refuses a failed creation and a value without a JSON representation', async () => {
  const store = { ...memory_store().scope('job'), set_if: async () => false }
  const drive = durable_values(store, 'nonce', 'job', empty_values(false), async () => {})
  await expect(drive.checkpoints.set('key', 'value')).rejects.toThrow('already exists')
  await expect(drive.checkpoints.set('key', undefined)).rejects.toThrow('JSON')
  expect(await drive.finish()).toEqual(empty_values(false))
})

// A store whose first saved value takes until `finish` is called to land.
function slow_first_value() {
  const root = memory_store()
  const slow = Promise.withResolvers<void>()
  let waiting = false
  const store: DurableStore = {
    scope: (prefix) => {
      const scope = root.scope(prefix)
      return {
        ...scope,
        set_if: async (key, value, expected) => {
          if (!waiting && key.startsWith('value:')) {
            waiting = true
            await slow.promise
          }
          return scope.set_if(key, value, expected)
        },
      }
    },
  }
  return { store, finish: () => slow.resolve() }
}

it.each([
  ['a later save', async (scope: ScopedCheckpointStore) => scope.set('draft', 'B'), 'B'],
  ['a delete', async (scope: ScopedCheckpointStore) => scope.delete('draft'), null],
  ['a clear', async (scope: ScopedCheckpointStore) => scope.clear(), null],
] as const)('never lets a slow save come back over %s', async (_, then, kept) => {
  const { store, finish } = slow_first_value()
  const drive = durable_values(store.scope('job'), 'nonce', 'job', empty_values(false), async () => {})
  const scope = drive.checkpoints.scope?.('drafts')
  if (scope === undefined) throw new Error('expected a scope')
  const slow = scope.set('draft', 'A')
  await then(scope)
  finish()
  await slow
  expect(await scope.get('draft')).toBe(kept)
})

it('sends the approved draft when an attempt timed out as its own was being saved', async () => {
  const { store, finish } = slow_first_value()
  const write = vi.fn(() => 'B').mockImplementationOnce(() => 'A')
  const flow = sequence([
    retry(timeout(checkpoint(step('write', write), { key: 'draft' }), 100), { max_attempts: 2, backoff_ms: 1 }),
    step('get_ready', async (draft: string) => {
      finish()
      await wait(10)
      return draft
    }),
    suspend({ id: 'approve', on: () => {}, resume_schema: z.boolean(), combine: (draft: string) => `sent ${draft}` }),
  ])
  const runs = durable({ store })
  const quiet = { install_signal_handlers: false }
  expect(await runs.start('job', flow, null, quiet)).toMatchObject({ kind: 'suspended', payload: { input: 'B' } })
  expect(await runs.resume('job', flow, { approve: true }, quiet)).toMatchObject({ kind: 'done', output: 'sent B' })
})
