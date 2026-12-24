import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  checkpoint, durable, fallback, gate, map, parallel, retry, sequence, step, suspend,
  type DurableStore,
} from 'fascicle'
import {
  filesystem_store, memory_store, object_store, sqlite_store,
  type ObjectClient,
} from 'fascicle/adapters'
import { memory_client } from '../fixtures/memory_object_client.js'

const quiet = { install_signal_handlers: false }

it.each(['memory', 'content', 'filesystem', 'sqlite', 'object'])(
  'a stalled draft cannot replace the one shown by the new %s driver', async (kind) => {
    const dir = mkdtempSync(join(tmpdir(), 'fascicle-takeover-'))
    const db = sqlite_store({ path: join(dir, 'runs.db') })
    const stores: Record<string, DurableStore> = {
      memory: memory_store(),
      content: memory_store({ content_versions: true }),
      filesystem: filesystem_store({ root_dir: dir }),
      sqlite: db,
      object: object_store({ client: memory_client() }),
    }
    const store = stores[kind]
    if (store === undefined) throw new Error(kind)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<string>()
    const draft = vi.fn(() => Promise.resolve('B')).mockImplementationOnce(() => {
      started.resolve()
      return release.promise
    })
    const flow = gate(step('draft', draft), { id: 'approve' })
    try {
      const first = durable({ store }).start('job', flow, null, quiet)
      await started.promise
      const scope = store.scope('job')
      const record = await scope.get('record') as { writer: string }
      // End the lease before the next renewal without racing a timer.
      await scope.release('lease', record.writer)
      await expect(durable({ store }).start('job', flow, null, quiet)).resolves.toMatchObject({
        kind: 'suspended', payload: { input: 'B' },
      })
      release.resolve('A')
      expect(await first).toMatchObject({ kind: 'busy' })
      expect(await durable({ store }).get('job')).toMatchObject({ payload: { input: 'B' } })
      expect(await durable({ store }).resume('job', flow, { approve: true }, quiet)).toMatchObject({
        kind: 'done', output: 'B',
      })
      expect(draft).toHaveBeenCalledTimes(2)
    } finally {
      release.resolve('A')
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

it('keeps a run whose lease renews on its timer while the drive saves', async () => {
  const client = memory_client()
  const renewing = Promise.withResolvers<void>()
  let reads = 0
  const slow: ObjectClient = {
    ...client,
    // Each read of the lease answers later than the one before it, with what
    // it saw, so two renewals at once would both read the same claim.
    get: async (key) => {
      const found = await client.get(key)
      if (!key.endsWith('/c/lease')) return found
      reads += 1
      if (reads === 2) renewing.resolve()
      if (reads > 1) await wait(reads * 10)
      return found
    },
  }
  const runs = durable({ store: object_store({ client: slow }), lease_ms: 300 })
  // The step ends as the timer's renewal reads the lease, so the save that
  // follows wants to renew it in the same moment.
  const flow = step('work', async () => {
    await renewing.promise
    return 'finished'
  })
  const done = { kind: 'done', run_id: 'job', output: 'finished' }
  expect(await runs.start('job', flow, null, quiet)).toEqual(done)
  expect(await runs.get('job')).toEqual(done)
})

it('keeps the raw approval through another gate when the local cache changes', async () => {
  const store = memory_store()
  const local = memory_store()
  const flow = sequence([
    gate(step('draft', () => 'original'), { id: 'a', store: local, format: () => 'preview' }),
    gate(step('edit', (s: string) => s + '!'), { id: 'b' }),
  ])
  const runs = durable({ store })
  expect(await runs.start('r', flow, null)).toMatchObject({ payload: { input: 'preview' } })
  await local.set('gate:a', 'replacement')
  expect(await runs.resume('r', flow, { a: true })).toMatchObject({ payload: { input: 'original!' } })
  await local.delete('gate:a')
  expect(await runs.resume('r', flow, { b: true })).toMatchObject({ output: 'original!' })
})

it.each(['missing', 'changed', 'legacy'])('refuses a %s approval instead of buying another draft', async (kind) => {
  const store = memory_store()
  const draft = vi.fn(() => 'draft')
  const flow = gate(step('draft', draft), { id: 'a' })
  const runs = durable({ store })
  await runs.start('r', flow, null)
  const scope = store.scope('r')
  const record = await scope.get('record') as { saved: { approvals: { '1:a': { key: string } } } }
  const key = record.saved.approvals['1:a'].key
  if (kind === 'legacy') await scope.set('record', { ...record, format: 2 })
  else if (kind === 'missing') await scope.delete(key)
  else await scope.set(key, '"changed"')
  await expect(runs.resume('r', flow, { a: true })).rejects.toMatchObject({
    kind: 'gate_result_error', reason: kind === 'legacy' ? 'unverified' : 'read_error',
  })
  expect(draft).toHaveBeenCalledTimes(1)
})

it('commits both parallel checkpoints and restores them through a fresh driver', async () => {
  const store = memory_store()
  const work = vi.fn((s: string) => s)
  const flow = sequence([
    parallel({
      a: checkpoint(step('one', work), { key: 'a' }),
      b: checkpoint(step('two', work), { key: 'b' }),
    }),
    suspend({ id: 'go', on: () => {}, resume_schema: z.boolean(), combine: (v: unknown) => v }),
  ])
  await durable({ store }).start('job', flow, 'draft')
  expect(await durable({ store }).resume('job', flow, { go: true })).toMatchObject({
    output: { a: 'draft', b: 'draft' },
  })
  expect(work).toHaveBeenCalledTimes(2)
})

it('a rejected answer passes through fallback, retry and a settling map', async () => {
  const store = memory_store()
  const notify = vi.fn()
  const backup = vi.fn(() => 'backup')
  const on_error = vi.fn()
  const ask = suspend({
    id: 'approve', deadline_ms: 3000, on: notify, resume_schema: z.boolean(),
    combine: (draft: string, ok) => ok ? draft : 'declined',
  })
  const flow = map({
    items: (s: string) => [s], settle: true,
    do: retry(fallback(ask, step('backup', backup)), { max_attempts: 2, on_error }),
  })
  const runs = durable({ store })
  const before = await runs.start('r', flow, 'draft')
  await expect(runs.resume('r', flow, { approve: 'false' })).rejects.toMatchObject({
    kind: 'resume_validation_error', suspend_id: 'approve',
  })
  expect(await runs.get('r')).toEqual(before)
  expect(notify).toHaveBeenCalledTimes(1)
  expect(backup).not.toHaveBeenCalled()
  expect(on_error).not.toHaveBeenCalled()
  expect(await durable({ store }).resume('r', flow, { approve: false })).toMatchObject({
    kind: 'done', output: [{ ok: true, value: 'declined' }],
  })
})

it('a SQLite worker that stalls past its lease loses to a second process', async () => {
  const { fork } = await import('node:child_process')
  const { writeFileSync } = await import('node:fs')
  const { once } = await import('node:events')
  const { fileURLToPath } = await import('node:url')
  const dir = mkdtempSync(join(tmpdir(), 'fascicle-sqlite-'))
  const path = join(dir, 'runs.db')
  const release = join(dir, 'release')
  const store = sqlite_store({ path })
  const process_file = new URL('../fixtures/durable_writer.mjs', import.meta.url)
  const resolver = fileURLToPath(new URL('../support/register-ts-resolver.mjs', import.meta.url))
  const child = fork(process_file, [path, release], { execArgv: ['--import', resolver] })
  const exit = once(child, 'exit')
  try {
    expect(await Promise.race([once(child, 'message'), exit])).toEqual(['ready', undefined])
    const flow = gate(step('draft', () => 'B'), { id: 'approve' })
    const runs = durable({ store })
    await expect.poll(() => runs.start('job', flow, null), { timeout: 5000 }).toMatchObject({
      kind: 'suspended', payload: { input: 'B' },
    })
    const message = once(child, 'message')
    writeFileSync(release, '')
    expect(await Promise.race([message, exit])).toEqual(['busy', undefined])
    expect(await exit).toEqual([0, null])
    expect(await runs.resume('job', flow, { approve: true })).toMatchObject({ output: 'B' })
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exit
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000)

it('a changed revision prevents a stale checkpoint even before a plain suspend', async () => {
  let now = 0
  const store = memory_store({ now: () => now })
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<string>()
  const work = vi.fn(() => Promise.resolve('B')).mockImplementationOnce(() => {
    started.resolve()
    return release.promise
  })
  const flow = sequence([
    checkpoint(step('draft', work), { key: 'draft' }),
    suspend({ id: 'approve', on: () => {}, resume_schema: z.boolean(), combine: (s: string) => s }),
  ])
  const runs = durable({ store })
  const first = runs.start('job', flow, null)
  await started.promise
  now = 61_000
  expect(await runs.start('job', flow, null)).toMatchObject({ payload: { input: 'B' } })
  release.resolve('A')
  expect(await first).toMatchObject({ kind: 'busy' })
  expect(await runs.resume('job', flow, { approve: true })).toMatchObject({ output: 'B' })
  expect(work).toHaveBeenCalledTimes(2)
})

it('a rejected answer takes precedence over a sibling suspension', async () => {
  const ask = (id: string) => suspend({
    id, on: () => {}, resume_schema: z.boolean(), combine: (input: string) => input,
  })
  const flow = parallel({ a: ask('a'), b: ask('b') })
  const runs = durable({ store: memory_store() })
  const before = await runs.start('r', flow, 'draft')
  await expect(runs.resume('r', flow, { a: 'bad', b: true })).rejects.toMatchObject({
    kind: 'resume_validation_error', suspend_id: 'a',
  })
  expect(await runs.get('r')).toEqual(before)
  expect(await runs.resume('r', flow, { a: true })).toMatchObject({ kind: 'done' })
})

it.each(['value', 'record'])('deletion fences a late %s write from a reused id', async (phase) => {
  let now = 0
  const store = memory_store({ now: () => now, content_versions: true })
  const root = store.scope('job')
  const paused = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const stalled: DurableStore = {
    scope: () => ({
      ...root,
      set_if: async (key, value, version) => {
        if (phase === 'value' ? key.startsWith('value:') : key === 'record' && version !== null) {
          paused.resolve()
          await release.promise
        }
        return root.set_if(key, value, version)
      },
    }),
  }
  const flow = gate(step('draft', (s: string) => s), { id: 'approve' })
  const first = durable({ store: stalled }).start('job', flow, 'old')
  await paused.promise
  now = 61_000
  const runs = durable({ store })
  expect(await runs.delete('job')).toBe(true)
  expect(await runs.start('job', flow, 'new')).toMatchObject({ payload: { input: 'new' } })
  const before = await root.get_versioned('record')
  release.resolve()
  expect(await first).toMatchObject({ kind: 'busy' })
  expect(await root.get_versioned('record')).toEqual(before)
  expect(await runs.resume('job', flow, { approve: true })).toMatchObject({ output: 'new' })
})

it('migrates a plain suspension with its original checkpoint from format 2', async () => {
  const store = memory_store()
  const work = vi.fn(() => 'draft')
  const flow = sequence([
    checkpoint(step('draft', work), { key: 'copy' }),
    suspend({ id: 'read', on: () => {}, resume_schema: z.boolean(), combine: (s: string) => s }),
  ])
  const root = store.scope('job')
  await durable({ store }).start('job', flow, null)
  const record = await root.get('record') as { nonce: string }
  await root.scope('flow').set('copy', 'draft')
  await root.set('record', { ...record, format: 2, saved: undefined })
  expect(await durable({ store }).resume('job', flow, { read: true })).toMatchObject({ output: 'draft' })
  expect(work).toHaveBeenCalledTimes(1)
  expect(await root.get('record')).toMatchObject({ format: 3, nonce: record.nonce })
})
