import { expect, it } from 'vitest'
import { z } from 'zod'
import { checkpoint, durable, sequence, step, suspend } from 'fascicle'
import { memory_store } from 'fascicle/adapters'

type Event = 'start' | 'restart' | 'bad' | 'approve' | 'decline' | 'delete' | 'crash'
type Model = {
  state: 'absent' | 'failed' | 'suspended' | 'done'
  answer?: boolean
  drafts: number
}

function advance(model: Model, event: Event): Model {
  if (event === 'delete') return { state: 'absent', drafts: model.drafts }
  if (model.state === 'absent') {
    if (event === 'crash' || event === 'start') {
      return { state: event === 'crash' ? 'failed' : 'suspended', drafts: model.drafts + 1 }
    }
    return model
  }
  if (model.state === 'done' || event === 'restart') return model
  if (event === 'approve' || event === 'decline') {
    return { ...model, state: 'done', answer: event === 'approve' }
  }
  return { ...model, state: 'suspended' }
}

function events_for(seed: number): Event[] {
  const choices = ['start', 'restart', 'bad', 'approve', 'decline', 'delete', 'crash'] as const
  let n = seed
  return Array.from({ length: 60 }, () => {
    n = (Math.imul(n, 1664525) + 1013904223) >>> 0
    return choices[n % choices.length] ?? 'start'
  })
}

const daily = process.env['FASCICLE_MODEL_SEED']
const seeds = daily === undefined ? [1, 42, 703] : [Number(daily)]

it.each(seeds)('matches the run model after each operation, seed %i', async (seed) => {
  const store = memory_store({ content_versions: seed % 2 === 1 })
  let runs = durable({ store })
  let model: Model = { state: 'absent', drafts: 0 }
  let drafts = 0
  let crash = false
  const flow = sequence([
    checkpoint(step('draft', () => ++drafts), { key: 'draft' }),
    step('after_save', (n: number) => {
      if (crash) throw new Error('worker stopped')
      return n
    }),
    suspend({
      id: 'answer', on: () => {}, resume_schema: z.boolean(),
      combine: (n: number, ok) => ({ n, ok }),
    }),
  ])
  const prefix: Event[] = []
  for (const event of events_for(seed)) {
    prefix.push(event)
    const trace = JSON.stringify({ seed, prefix })
    crash = event === 'crash' && model.state === 'absent'
    const next = advance(model, event)
    if (event === 'restart') runs = durable({ store })
    else if (event === 'delete') await runs.delete('id')
    else if (event === 'start' || event === 'crash') {
      const started = runs.start('id', flow, null)
      if (crash) await expect(started, trace).rejects.toThrow('worker stopped')
      else await started
    } else {
      const answer = event === 'bad' ? 'bad' : event === 'approve'
      const resumed = runs.resume('id', flow, { answer })
      if (model.state === 'absent') await expect(resumed, trace).rejects.toMatchObject({ kind: 'run_not_found_error' })
      else if (event === 'bad' && model.state !== 'done') {
        await expect(resumed, trace).rejects.toMatchObject({ kind: 'resume_validation_error' })
      } else await resumed
    }
    model = next
    const actual = await runs.get('id')
    expect(actual?.kind ?? 'absent', trace).toBe(model.state)
    expect(drafts, trace).toBe(model.drafts)
    if (actual?.kind === 'done') expect(actual.output, trace).toEqual({ n: model.drafts, ok: model.answer })
  }
})
