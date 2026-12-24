import { createHash, randomUUID } from 'node:crypto'
import { is_record } from '#schema'
import type { CheckpointStore, ScopedCheckpointStore } from './types.js'
import { aborted_error, gate_result_error } from './errors.js'

type Reference = { readonly key: string; readonly digest: string }
type Index = Readonly<Record<string, Reference | null>>
export type SavedValues = {
  readonly values: Index
  readonly approvals: Index
  readonly legacy: boolean
  readonly cleared: readonly string[]
}

type Storage = Required<Pick<CheckpointStore, 'get' | 'set_if' | 'scope'>>

/** Older runs can still read their flow scope until a key is replaced or cleared. */
export function empty_values(legacy: boolean): SavedValues {
  return { values: {}, approvals: {}, legacy, cleared: [] }
}

/** Check each reference before a drive can use a stored key. */
function valid_index(value: unknown, prefix: string): value is Index {
  return is_record(value) && Object.values(value).every((ref) =>
    ref === null || (is_record(ref) && typeof ref['key'] === 'string' &&
      ref['key'].startsWith(prefix) && typeof ref['digest'] === 'string'))
}

/** A run can only reference immutable values under its own nonce. */
export function valid_values(value: unknown, nonce: string): value is SavedValues {
  const prefix = `value:${nonce}:`
  return is_record(value) && typeof value['legacy'] === 'boolean' &&
    Array.isArray(value['cleared']) && value['cleared'].every((key) => typeof key === 'string') &&
    valid_index(value['values'], prefix) && valid_index(value['approvals'], prefix)
}

/** Hash the exact JSON bytes the store holds, even on a store that reorders object keys. */
function digest(json: string): string {
  return createHash('sha256').update(json).digest('hex')
}

/** Only the record write makes this immutable value visible to another drive. */
async function write_value(store: Storage, nonce: string, value: unknown): Promise<Reference> {
  const json = JSON.stringify(value)
  if (json === undefined) throw new TypeError('durable: save a JSON value at the checkpoint')
  const key = `value:${nonce}:${randomUUID()}`
  if (!(await store.set_if(key, json, null))) throw new Error(`durable: value already exists at ${key}`)
  return { key, digest: digest(json) }
}

/** A missing or damaged value must never stand in for an approval. */
async function read_value(store: Storage, ref: Reference): Promise<unknown> {
  const json = await store.get(ref.key)
  if (typeof json !== 'string' || digest(json) !== ref.digest) {
    throw new Error(`durable: restore the missing or changed checkpoint ${ref.key}`)
  }
  return JSON.parse(json) as unknown
}

/** Lengths keep a scope prefix distinct from a key or a sibling with the same start. */
function segment(key: string): string {
  return `${key.length}:${key}`
}

type Change = (saved: SavedValues) => SavedValues

/**
 * A logical scope addresses its own keys and can forget an entire subtree.
 *
 * `latest` holds the last call to `set` on each key. A value is written before
 * the record names it, and an attempt that timed out can leave such a write
 * behind it. So a key goes to the call made last, and never back to the one
 * whose write took longest.
 */
function logical_scope(
  path: string,
  old: ScopedCheckpointStore,
  current: () => SavedValues,
  change: (edit: Change) => Promise<void>,
  store: Storage,
  nonce: string,
  latest: Map<string, symbol>,
): ScopedCheckpointStore {
  const address = (key: string): string => `${path}k${segment(key)}`
  return {
    get: async (key) => {
      const saved = current()
      const ref = saved.values[address(key)]
      if (ref) return read_value(store, ref)
      if (ref === null || !saved.legacy || saved.cleared.some((p) => path.startsWith(p))) return null
      return old.get(key)
    },
    set: async (key, value) => {
      const call = Symbol(key)
      latest.set(address(key), call)
      const ref = await write_value(store, nonce, value)
      if (latest.get(address(key)) !== call) return
      await change((s) => ({ ...s, values: { ...s.values, [address(key)]: ref } }))
    },
    delete: (key) => {
      latest.delete(address(key))
      return change((s) => ({ ...s, values: { ...s.values, [address(key)]: null } }))
    },
    clear: () => {
      for (const k of latest.keys()) if (k.startsWith(path)) latest.delete(k)
      return change((s) => ({
        ...s,
        cleared: [...s.cleared.filter((p) => !p.startsWith(path)), path],
        values: Object.fromEntries(Object.entries(s.values).filter(([k]) => !k.startsWith(path))),
      }))
    },
    scope: (key) => logical_scope(`${path}s${segment(key)}`, old.scope(key), current, change, store, nonce, latest),
  }
}

/** Serialize the publication of parallel checkpoints and pin the result a gate shows. */
export function durable_values(
  store: Storage,
  nonce: string,
  run_id: string,
  initial: SavedValues,
  publish: (saved: SavedValues) => Promise<void>,
) {
  let saved = initial
  let queue = Promise.resolve()
  let closed = false
  const pending = new Map<string, Reference>()
  const change = (edit: Change): Promise<void> => {
    if (closed) return Promise.reject(new aborted_error('durable: drive ended'))
    const write = queue.then(async () => {
      const next = edit(saved)
      await publish(next)
      saved = next
    })
    queue = write.catch(() => {})
    return write
  }
  const checkpoints: CheckpointStore = {
    ...logical_scope('', store.scope('flow'), () => saved, change, store, nonce, new Map()),
    approval: {
      remember: async (id, value) => {
        const cached = saved.values[`k${segment(`gate:${id}`)}`]
        const ref = cached && digest(JSON.stringify(value)) === cached.digest
          ? cached
          : await write_value(store, nonce, value)
        pending.set(id, ref)
      },
      read: async (id) => {
        const ref = saved.approvals[segment(id)]
        if (!ref) throw new gate_result_error(id, 'unverified', run_id)
        return read_value(store, ref)
      },
    },
  }
  return {
    checkpoints,
    finish: async (gate?: string): Promise<SavedValues> => {
      closed = true
      await queue
      if (gate === undefined) return saved
      const ref = pending.get(gate)
      return ref === undefined ? saved : {
        ...saved,
        approvals: { ...saved.approvals, [segment(gate)]: ref },
      }
    },
  }
}
