import { existsSync } from 'node:fs'
import { sqlite_store } from '#adapters'
import { gate } from '#composites'
import { durable, step } from '#core'

const [, , path, release] = process.argv
if (!path || !release) throw new Error('expected a database and a release file')
const store = sqlite_store({ path })
const flow = gate(step('draft', () => {
  process.send?.('ready')
  const limit = Date.now() + 15_000
  const cell = new Int32Array(new SharedArrayBuffer(4))
  while (!existsSync(release)) {
    if (Date.now() >= limit) throw new Error('parent never released the writer')
    Atomics.wait(cell, 0, 0, 10)
  }
  return 'A'
}), { id: 'approve' })
try {
  const result = await durable({ store, lease_ms: 100 }).start('job', flow, null)
  process.send?.(result.kind)
} finally {
  store.close()
}
