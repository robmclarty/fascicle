import { expect, it } from 'vitest'
import { durable_values, empty_values, valid_values } from '../durable_values.js'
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
