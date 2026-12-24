import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { InMemoryTaskStore } from '@a2a-js/sdk/server'
import type { TaskStore } from '@a2a-js/sdk/server'
import { memory_store, sqlite_store } from '#adapters'
import { durable, sequence, step } from '#core'
import type { DurableRuns, TrajectoryEvent, TrajectoryLogger } from '#core'
import { a2a_agent } from '../a2a_agent.js'
import { data_part, text_part } from '../parts.js'
import { load_a2a_server } from '../sdk_loader.js'
import { sqlite_task_store } from '../sqlite_task_store.js'
import { failure_message, gate_of } from '../task_status.js'
import { to_task_events } from '../to_task_events.js'
import type { A2aAgent, A2aTurn } from '../types.js'
import { approval, CARD, gated_flow, latched, say, speaker } from './support/flows.js'
import {
  artifact_texts,
  call,
  frames_of,
  get_task,
  parts_text,
  send,
  state_of,
  status_text,
  stream,
  task_in,
  parts_in,
  rpc_request,
  user_message,
} from './support/rpc.js'

type Json = Record<string, unknown>

const agents: A2aAgent[] = []
const dirs: string[] = []
const closers: Array<() => void> = []

afterEach(async () => {
  // Keep reports from agents with private stores off the test run's stderr.
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  await Promise.all(agents.splice(0).map((agent) => agent.close()))
  vi.restoreAllMocks()
})

afterAll(() => {
  for (const close of closers) close()
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

// What the agents under test wrote to stderr, which stays off the test run's own.
function stderr_lines(): string[] {
  const written: string[] = []
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    written.push(String(chunk))
    return true
  })
  return written
}

// A trajectory that keeps what it's handed.
function sink(): { readonly events: TrajectoryEvent[]; readonly trajectory: TrajectoryLogger } {
  const events: TrajectoryEvent[] = []
  return {
    events,
    trajectory: { record: (event) => events.push(event), start_span: (name) => `${name}:span`, end_span: () => {} },
  }
}

// Build an agent that the suite closes once the test is over.
async function agent_for(config: Parameters<typeof a2a_agent<string, unknown>>[0]): Promise<A2aAgent> {
  const agent = await a2a_agent(config)
  agents.push(agent)
  return agent
}

function fresh_runs(): DurableRuns {
  return durable({ store: memory_store() })
}

// A task store that keeps each save of a task that `is_slow` picks waiting until the test says go.
function slow_store(is_slow: (task: Parameters<InMemoryTaskStore['save']>[0]) => boolean) {
  const task_store = new InMemoryTaskStore()
  const save = task_store.save.bind(task_store)
  const reached = Promise.withResolvers<void>()
  const go = Promise.withResolvers<void>()
  vi.spyOn(task_store, 'save').mockImplementation(async (task, context) => {
    if (is_slow(task)) {
      reached.resolve()
      await go.promise
    }
    await save(task, context)
  })
  return {
    task_store,
    reached: reached.promise,
    go: () => {
      go.resolve()
    },
  }
}

const id_of = (task: Json): string => task['id'] as string
const history_of = (task: Json): Json[] => (task['history'] ?? []) as Json[]
const artifacts_of = (task: Json): Json[] => (task['artifacts'] ?? []) as Json[]
const status_message = (task: Json): Json => (task['status'] as Json)['message'] as Json

describe('a2a_agent: a task that runs to the end', () => {
  it('completes a blocking SendMessage with the output as its artifact, and deletes the run', async () => {
    const runs = fresh_runs()
    const agent = await agent_for({ flow: step('echo', (text: string) => `echo: ${text}`), card: CARD, runs })

    const task = await send(agent, 'hello')

    expect(state_of(task)).toBe('TASK_STATE_COMPLETED')
    expect(artifact_texts(task)).toEqual(['echo: hello'])
    expect(history_of(task).map((message) => message['role'])).toEqual(['ROLE_USER'])
    expect(parts_text(history_of(task)[0]?.['parts'])).toBe('hello')
    expect(await runs.get(id_of(task))).toBeUndefined()
    expect(state_of(await get_task(agent, id_of(task)))).toBe('TASK_STATE_COMPLETED')
  })

  it('sends a structured output as a data part, and nothing for a flow that returns nothing', async () => {
    const structured = await agent_for({ flow: step('score', () => ({ score: 3 })), card: CARD })
    const task = await send(structured, 'rate this')
    expect(artifacts_of(task)).toHaveLength(1)
    expect(parts_in(artifacts_of(task)[0])[0]).toMatchObject({ data: { score: 3 } })

    const silent = await agent_for({ flow: step('silent', () => undefined), card: CARD })
    const quiet = await send(silent, 'anything')
    expect(state_of(quiet)).toBe('TASK_STATE_COMPLETED')
    expect(artifacts_of(quiet)).toEqual([])
  })

  it('maps the turn to the flow input with to_input, and the output to parts with to_parts', async () => {
    const turns: A2aTurn[] = []
    const agent = await a2a_agent({
      flow: step('count', (input: { words: number }) => input.words * 2),
      card: CARD,
      to_input: (turn) => {
        turns.push(turn)
        return { words: turn.text.split(' ').length }
      },
      to_parts: (doubled) => [text_part(`doubled to ${doubled}`)],
    })
    agents.push(agent)

    const task = await send(agent, 'one two three', { data: { extra: true } })

    expect(artifact_texts(task)).toEqual(['doubled to 6'])
    expect(turns[0]).toMatchObject({
      task_id: id_of(task),
      context_id: task['contextId'],
      text: 'one two three',
      data: [{ extra: true }],
      files: [],
      history: [],
      user: { name: '', authenticated: false },
    })
    expect(turns[0]?.message.parts).toHaveLength(2)
  })

  it('hands file parts to the flow as sent, bytes as base64 and a url as a url', async () => {
    const seen: A2aTurn[] = []
    const agent = await a2a_agent({
      flow: step('files', (n: number) => n),
      card: CARD,
      to_input: (turn) => {
        seen.push(turn)
        return turn.files.length
      },
    })
    agents.push(agent)
    const message = {
      ...user_message('see attached'),
      parts: [
        { text: 'see attached' },
        { raw: Buffer.from('bytes').toString('base64'), filename: 'a.bin', mediaType: 'application/octet-stream' },
        { url: 'https://example.test/b.pdf', filename: 'b.pdf', mediaType: 'application/pdf' },
      ],
    }
    await call(agent, 'SendMessage', { message })
    expect(seen[0]?.files).toEqual([
      { filename: 'a.bin', media_type: 'application/octet-stream', base64: Buffer.from('bytes').toString('base64') },
      { filename: 'b.pdf', media_type: 'application/pdf', url: 'https://example.test/b.pdf' },
    ])
  })

  it('returns at once with returnImmediately, and finishes the task behind the answer', async () => {
    const { flow, latch } = latched()
    const agent = await agent_for({ flow, card: CARD })

    const { result } = await call(agent, 'SendMessage', {
      message: user_message('go'),
      configuration: { returnImmediately: true },
    })
    const task = task_in({ result, error: undefined })
    expect(['TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING']).toContain(state_of(task))

    await latch.started
    latch.open('finished')
    await vi.waitFor(async () => {
      expect(state_of(await get_task(agent, id_of(task)))).toBe('TASK_STATE_COMPLETED')
    })
    expect(artifact_texts(await get_task(agent, id_of(task)))).toEqual(['go: finished'])
  })
})

describe('a2a_agent: a task that fails', () => {
  it('ends FAILED without the error message, which goes to stderr, and deletes the run', async () => {
    const written = stderr_lines()
    const runs = fresh_runs()
    const flow = step('boom', (): string => {
      throw new Error('postgres://admin:hunter2@db.internal refused the connection')
    })
    const agent = await agent_for({ flow, card: CARD, runs, task_store: new InMemoryTaskStore() })

    const task = await send(agent, 'go')

    expect(state_of(task)).toBe('TASK_STATE_FAILED')
    expect(status_text(task)).toBe('The agent could not finish the task.')
    expect(JSON.stringify(task)).not.toContain('hunter2')
    expect(JSON.stringify(await get_task(agent, id_of(task)))).not.toContain('hunter2')
    expect(await runs.get(id_of(task))).toBeUndefined()
    expect(written).toHaveLength(1)
    expect(written[0]).toMatch(
      new RegExp(
        `^a2a_agent: task ${id_of(task)} failed: Error: postgres://admin:hunter2@db\\.internal refused the connection\\n    at [^]*\\n$`,
      ),
    )
  })

  it('hands the error to the trajectory instead of stderr when the agent has one', async () => {
    const written = stderr_lines()
    const { events, trajectory } = sink()
    const flow = step('boom', (): string => {
      throw new TypeError('the database is on fire')
    })
    const agent = await agent_for({ flow, card: CARD, trajectory })

    const task = await send(agent, 'go')

    expect(status_text(task)).toBe('The agent could not finish the task.')
    const failures = events.filter((event) => event.kind === 'a2a_task_failed')
    expect(failures).toEqual([
      {
        kind: 'a2a_task_failed',
        task_id: id_of(task),
        context_id: task['contextId'],
        error: 'the database is on fire',
        error_name: 'TypeError',
        error_stack: expect.stringMatching(/^TypeError: the database is on fire\n {4}at /),
      },
    ])
    expect(written).toEqual([])
  })

  it('reports a thrown value that is no Error as text, with no name or stack', async () => {
    const written = stderr_lines()
    const { events, trajectory } = sink()
    const thrower = step('boom', (): string => {
      // oxlint-disable-next-line typescript/only-throw-error -- the case under test
      throw 'a bare string'
    })
    const told = await send(await agent_for({ flow: thrower, card: CARD, trajectory }), 'go')
    expect(events.filter((event) => event.kind === 'a2a_task_failed')).toEqual([
      { kind: 'a2a_task_failed', task_id: id_of(told), context_id: told['contextId'], error: 'a bare string' },
    ])

    const logged = await send(await agent_for({ flow: thrower, card: CARD }), 'go')
    expect(written).toEqual([`a2a_agent: task ${id_of(logged)} failed: a bare string\n`])
  })

  it('reports nothing for a task that completes, waits at a gate, or is canceled', async () => {
    const written = stderr_lines()
    const { events, trajectory } = sink()
    await send(await agent_for({ flow: step('echo', (text: string) => text), card: CARD, trajectory }), 'go')
    await send(await agent_for({ flow: gated_flow(), card: CARD }), 'go')

    const { flow, latch } = latched()
    const agent = await agent_for({ flow, card: CARD })
    const started = await call(agent, 'SendMessage', { message: user_message('go'), configuration: { returnImmediately: true } })
    await latch.started
    const canceled = await call(agent, 'CancelTask', { id: id_of(task_in(started)) })
    expect(state_of(canceled.result as Json)).toBe('TASK_STATE_CANCELED')

    expect(events.filter((event) => event.kind === 'a2a_task_failed')).toEqual([])
    expect(written).toEqual([])
  })

  it('sends the error message to the caller with failure_message', async () => {
    const { trajectory } = sink()
    const flow = step('boom', (): string => {
      throw new Error('the database is on fire')
    })
    const agent = await agent_for({ flow, card: CARD, to_failure: failure_message, trajectory })

    expect(status_text(await send(agent, 'go'))).toBe('the database is on fire')
  })

  it('lets to_failure replace a message that should not leave the server', async () => {
    stderr_lines()
    const seen: unknown[] = []
    const flow = step('boom', (): string => {
      throw new Error('postgres://admin:hunter2@db.internal refused the connection')
    })
    const agent = await agent_for({
      flow,
      card: CARD,
      to_failure: (err) => {
        seen.push(err)
        return 'The agent could not finish the task.'
      },
    })

    const task = await send(agent, 'go')

    expect(status_text(task)).toBe('The agent could not finish the task.')
    expect(JSON.stringify(task)).not.toContain('hunter2')
    expect(seen[0]).toBeInstanceOf(Error)
  })

  it('fails the task when to_input throws, before any run starts', async () => {
    const runs = fresh_runs()
    const { events, trajectory } = sink()
    const agent = await a2a_agent({
      flow: step('never', (n: number) => n),
      card: CARD,
      runs,
      trajectory,
      to_failure: failure_message,
      to_input: () => {
        throw new Error('the message has no number in it')
      },
    })
    agents.push(agent)
    const task = await send(agent, 'go')
    expect(state_of(task)).toBe('TASK_STATE_FAILED')
    expect(status_text(task)).toBe('the message has no number in it')
    expect(events.filter((event) => event.kind === 'a2a_task_failed')).toMatchObject([
      { task_id: id_of(task), error: 'the message has no number in it' },
    ])
  })
})

describe('a2a_agent: streaming', () => {
  it('answers SendStreamingMessage with the task, WORKING, each chunk, and COMPLETED, in order', async () => {
    const agent = await agent_for({ flow: speaker('write', ['Release ', 'notes ', 'done.']), card: CARD })

    const frames = await stream(agent, 'SendStreamingMessage', { message: user_message('v1.2') })

    expect(frames.map((frame) => Object.keys(frame)[0])).toEqual([
      'task',
      'statusUpdate',
      'artifactUpdate',
      'artifactUpdate',
      'artifactUpdate',
      'statusUpdate',
    ])
    expect(state_of(frames[0]?.['task'] as Json)).toBe('TASK_STATE_SUBMITTED')
    expect(state_of(frames[1]?.['statusUpdate'] as Json)).toBe('TASK_STATE_WORKING')
    const chunks = frames.slice(2, 5).map((frame) => frame['artifactUpdate'] as Json)
    expect(chunks.map((chunk) => parts_text((chunk['artifact'] as Json)['parts']))).toEqual([
      'Release ',
      'notes ',
      'done.',
    ])
    expect(chunks.map((chunk) => chunk['append'] ?? false)).toEqual([false, true, true])
    expect(chunks.map((chunk) => chunk['lastChunk'] ?? false)).toEqual([false, false, true])
    expect(new Set(chunks.map((chunk) => (chunk['artifact'] as Json)['artifactId'])).size).toBe(1)
    expect(state_of(frames[5]?.['statusUpdate'] as Json)).toBe('TASK_STATE_COMPLETED')
  })

  it('folds the same chunks into the task a blocking SendMessage returns, without repeating the output', async () => {
    const agent = await agent_for({ flow: speaker('write', ['Release ', 'notes.']), card: CARD })
    const task = await send(agent, 'v1.2')
    expect(artifact_texts(task)).toEqual(['Release notes.'])
  })

  it('puts a structured output behind the streamed text, in the same artifact', async () => {
    const flow = sequence([speaker('write', ['prose ', 'here']), step('rate', (prose: string) => ({ words: prose.split(' ').length }))])
    const agent = await agent_for({ flow, card: CARD })

    const frames = await stream(agent, 'SendStreamingMessage', { message: user_message('go') })
    const updates = frames.flatMap((frame) => (frame['artifactUpdate'] === undefined ? [] : [frame['artifactUpdate'] as Json]))

    expect(updates).toHaveLength(2)
    expect(parts_in(updates[1]?.['artifact'])).toMatchObject([{ text: 'here' }, { data: { words: 2 } }])
    expect(updates[1]).toMatchObject({ append: true, lastChunk: true })
  })

  it('routes a call to none with stream, so only the calls beside it reach the artifact', async () => {
    const flow = sequence([speaker('plan', ['{"steps":[]}']), speaker('write', ['the prose'])])
    const agent = await agent_for({ flow, card: CARD, stream: (id) => (id === 'plan' ? 'none' : 'artifact') })
    const task = await send(agent, 'go')
    expect(artifact_texts(task)).toEqual(['the prose'])
  })

  it('maps every run event through to_events, which can add to what the default returns', async () => {
    const kinds: string[] = []
    const agent = await agent_for({
      flow: speaker('write', ['text']),
      card: CARD,
      to_events: (event, state) => {
        kinds.push(event.kind)
        return to_task_events(event, state)
      },
    })
    const task = await send(agent, 'go')
    expect(artifact_texts(task)).toEqual(['text'])
    expect(kinds).toEqual(expect.arrayContaining(['span_start', 'model_chunk', 'span_end', 'run_end']))
  })

  it('hands every drive event to the config trajectory logger as well', async () => {
    const events: TrajectoryEvent[] = []
    const spans: string[] = []
    const agent = await agent_for({
      flow: speaker('write', ['text']),
      card: CARD,
      trajectory: {
        record: (event) => events.push(event),
        start_span: (name) => {
          spans.push(`start:${name}`)
          return `mine:${name}`
        },
        end_span: (span_id) => {
          spans.push(`end:${span_id}`)
        },
      },
    })
    await send(agent, 'go')
    expect(events.map((event) => event.kind)).toEqual(expect.arrayContaining(['flow_structure', 'model_chunk', 'run_end']))
    expect(spans).toEqual(['start:step', 'end:mine:step'])
  })
})

describe('a2a_agent: a client gate', () => {
  it('stops INPUT_REQUIRED with the question, then completes on the answer', async () => {
    const runs = fresh_runs()
    const drafts = { n: 0 }
    const agent = await agent_for({ flow: gated_flow(drafts), card: CARD, runs })

    const waiting = await send(agent, 'v1.2')

    expect(state_of(waiting)).toBe('TASK_STATE_INPUT_REQUIRED')
    const question = status_message(waiting)
    expect(question['role']).toBe('ROLE_AGENT')
    expect(question['parts']).toMatchObject([
      { text: 'Waiting for input at "approve".' },
      { data: { input: 'notes on v1.2' } },
    ])
    expect(question['metadata']).toEqual({ fascicle: { gate: 'approve' } })
    expect(await runs.get(id_of(waiting))).toMatchObject({ kind: 'suspended', id: 'approve' })

    const done = await send(agent, '', { task_id: id_of(waiting), data: { approved: true } })

    expect(state_of(done)).toBe('TASK_STATE_COMPLETED')
    expect(artifact_texts(done)).toEqual(['published: notes on v1.2 [approved]'])
    expect(history_of(done).map((message) => message['role'])).toEqual(['ROLE_USER', 'ROLE_AGENT', 'ROLE_USER'])
    expect(await runs.get(id_of(waiting))).toBeUndefined()
    expect(drafts.n).toBe(2)
  })

  it('carries the gate deadline in the status message metadata', async () => {
    const agent = await agent_for({ flow: approval('approve', 60_000), card: CARD })
    const before = Date.now()
    const waiting = await send(agent, 'draft')
    const gate = (status_message(waiting)['metadata'] as Json)['fascicle'] as Json
    expect(gate['gate']).toBe('approve')
    expect(gate['deadline_at']).toBeGreaterThanOrEqual(before + 60_000)
    expect(gate['deadline_at']).toBeLessThanOrEqual(Date.now() + 60_000)
  })

  it('asks what to_question says, as text or as parts', async () => {
    const as_text = await agent_for({
      flow: gated_flow(),
      card: CARD,
      to_question: (gate, payload) => `Approve ${JSON.stringify((payload as { input: string }).input)} at ${gate}?`,
    })
    expect(status_message(await send(as_text, 'v1'))['parts']).toMatchObject([{ text: 'Approve "notes on v1" at approve?' }])

    const as_parts = await agent_for({
      flow: gated_flow(),
      card: CARD,
      to_question: () => [text_part('Yes or no?'), data_part({ choices: ['yes', 'no'] })],
    })
    expect(status_message(await send(as_parts, 'v1'))['parts']).toMatchObject([
      { text: 'Yes or no?' },
      { data: { choices: ['yes', 'no'] } },
    ])
  })

  it('takes the text as the answer when the message has no data, and to_resume when given', async () => {
    const answers: unknown[] = []
    const flow = approval()
    const by_text = await agent_for({ flow, card: CARD })
    const refused = await send(by_text, 'yes', { task_id: id_of(await send(by_text, 'draft')) })
    expect(state_of(refused)).toBe('TASK_STATE_INPUT_REQUIRED')

    const mapped = await agent_for({
      flow,
      card: CARD,
      to_resume: (turn, gate) => {
        answers.push([turn.text, gate])
        return { approved: turn.text === 'yes' }
      },
    })
    const done = await send(mapped, 'yes', { task_id: id_of(await send(mapped, 'draft')) })
    expect(state_of(done)).toBe('TASK_STATE_COMPLETED')
    expect(artifact_texts(done)).toEqual(['draft [approved]'])
    expect(answers).toEqual([['yes', 'approve']])
  })

  it('leaves the task waiting, with the issues, when the gate refuses the answer', async () => {
    const runs = fresh_runs()
    const agent = await agent_for({ flow: gated_flow(), card: CARD, runs })
    const waiting = await send(agent, 'v1.2')

    const refused = await send(agent, '', { task_id: id_of(waiting), data: { approved: 'maybe' } })

    expect(state_of(refused)).toBe('TASK_STATE_INPUT_REQUIRED')
    expect(status_text(refused)).toMatch(/^The answer to "approve" was refused: approved: /)
    expect(status_message(refused)['metadata']).toEqual({ fascicle: { gate: 'approve' } })
    expect(await runs.get(id_of(waiting))).toMatchObject({ kind: 'suspended', id: 'approve' })

    const done = await send(agent, '', { task_id: id_of(waiting), data: { approved: false } })
    expect(state_of(done)).toBe('TASK_STATE_COMPLETED')
    expect(artifact_texts(done)).toEqual(['published: notes on v1.2 [refused]'])
  })

  it('streams each drive into an artifact of its own, and stays quiet about a step that replays', async () => {
    const flow = sequence([speaker('draft', ['the ', 'draft']), approval(), speaker('publish', ['published'])])
    const agent = await agent_for({ flow, card: CARD })

    const first = await stream(agent, 'SendStreamingMessage', { message: user_message('v1') })
    const task_id = id_of(first[0]?.['task'] as Json)
    expect(state_of(first.at(-1)?.['statusUpdate'] as Json)).toBe('TASK_STATE_INPUT_REQUIRED')

    const second = await stream(agent, 'SendStreamingMessage', {
      message: user_message('', { task_id, data: { approved: true } }),
    })
    const texts = second.flatMap((frame) => {
      const update = frame['artifactUpdate'] as Json | undefined
      return update === undefined ? [] : [parts_text((update['artifact'] as Json)['parts'])]
    })
    expect(texts).toEqual(['published'])

    const task = await get_task(agent, task_id)
    expect(artifact_texts(task)).toEqual(['the draft', 'published'])
    expect(new Set(artifacts_of(task).map((artifact) => artifact['artifactId'])).size).toBe(2)
  })

  it('warns on stderr about the steps a gate makes run again, and says nothing when no step does', async () => {
    const written: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      written.push(String(chunk))
      return true
    })
    await agent_for({ flow: sequence([speaker('draft', ['x']), approval()]), card: CARD })
    expect(written).toEqual([
      'a2a_agent: release-notes runs these steps again on every answer to a gate, so wrap each in checkpoint(): draft (before approve)\n',
    ])
    await agent_for({ flow: gated_flow(), card: CARD })
    expect(written).toHaveLength(1)
  })
})

describe('a2a_agent: an external gate', () => {
  const external = { gates: (gate: string) => (gate === 'approve' ? 'external' : 'client') } as const

  it('rests WORKING with a note that names the gate, and refuses a message for it', async () => {
    const agent = await agent_for({ flow: gated_flow(), card: CARD, ...external })

    const task = await send(agent, 'v1.2')

    expect(state_of(task)).toBe('TASK_STATE_WORKING')
    expect(status_text(task)).toBe('Waiting on "approve", which this agent\'s clients don\'t answer.')
    expect(status_message(task)['metadata']).toEqual({ fascicle: { gate: 'approve' } })

    const { error } = await call(agent, 'SendMessage', {
      message: user_message('', { task_id: id_of(task), data: { approved: true } }),
    })
    expect(error).toMatchObject({
      code: -32004,
      message: `Task ${id_of(task)} can't take a message: it waits on "approve", which this agent's clients don't answer`,
    })
    expect(history_of(await get_task(agent, id_of(task)))).toHaveLength(history_of(task).length)
  })

  it('completes the task in the store when an outside event resumes it', async () => {
    const runs = fresh_runs()
    const agent = await agent_for({ flow: gated_flow(), card: CARD, runs, ...external })
    const task = await send(agent, 'v1.2')

    await agent.resume(id_of(task), { approve: { approved: true } })

    const done = await get_task(agent, id_of(task))
    expect(state_of(done)).toBe('TASK_STATE_COMPLETED')
    expect(artifact_texts(done)).toEqual(['published: notes on v1.2 [approved]'])
    expect(await runs.get(id_of(task))).toBeUndefined()
  })

  it('reports a run that runs.resume drove directly, at the next GetTask', async () => {
    const runs = fresh_runs()
    const flow = gated_flow()
    const agent = await agent_for({ flow, card: CARD, runs, ...external })
    const task = await send(agent, 'v1.2')

    const outcome = await runs.resume(id_of(task), flow, { approve: { approved: true } }, { install_signal_handlers: false })
    expect(outcome.kind).toBe('done')

    const done = await get_task(agent, id_of(task))
    expect(state_of(done)).toBe('TASK_STATE_COMPLETED')
    expect(artifact_texts(done)).toEqual(['published: notes on v1.2 [approved]'])
    expect(await runs.get(id_of(task))).toBeUndefined()
    expect(artifacts_of(await get_task(agent, id_of(task)))).toHaveLength(1)
  })

  it('moves a task from an external gate to a client gate when the run reaches one', async () => {
    const flow = sequence([approval('ci'), approval('approve')])
    const agent = await agent_for({ flow, card: CARD, gates: (gate) => (gate === 'ci' ? 'external' : 'client') })
    const task = await send(agent, 'build')
    expect(state_of(task)).toBe('TASK_STATE_WORKING')

    await agent.resume(id_of(task), { ci: { approved: true } })

    const asking = await get_task(agent, id_of(task))
    expect(state_of(asking)).toBe('TASK_STATE_INPUT_REQUIRED')
    expect(status_message(asking)['metadata']).toEqual({ fascicle: { gate: 'approve' } })
    const done = await send(agent, '', { task_id: id_of(task), data: { approved: true } })
    expect(artifact_texts(done)).toEqual(['build [approved] [approved]'])
  })

  it('aborts the drive an outside event started when the task is canceled, and deletes the run', async () => {
    const runs = fresh_runs()
    const { flow: work, latch } = latched()
    const agent = await agent_for({ flow: sequence([approval('ci'), work]), card: CARD, runs, gates: () => 'external' })
    const task = await send(agent, 'build')
    expect(state_of(task)).toBe('TASK_STATE_WORKING')

    const resumed = agent.resume(id_of(task), { ci: { approved: true } })
    await latch.started
    const { result } = await call(agent, 'CancelTask', { id: id_of(task) })

    expect(state_of(result as Json)).toBe('TASK_STATE_CANCELED')
    expect(latch.aborted()).toMatchObject({ kind: 'aborted_error', message: 'the task was canceled' })
    await resumed
    expect(state_of(await get_task(agent, id_of(task)))).toBe('TASK_STATE_CANCELED')
    expect(await runs.get(id_of(task))).toBeUndefined()
  })

  it('shows the drive an outside event started to a client that subscribes while it runs', async () => {
    const begun = Promise.withResolvers<void>()
    const go = Promise.withResolvers<void>()
    const tail = step('tail', async (_: string, ctx) => {
      begun.resolve()
      await go.promise
      say(ctx, 'tail', 'one ')
      say(ctx, 'tail', 'two')
      return 'one two'
    })
    const agent = await agent_for({ flow: sequence([approval('ci'), tail]), card: CARD, gates: () => 'external' })
    const task = await send(agent, 'build')

    const resumed = agent.resume(id_of(task), { ci: { approved: true } })
    await begun.promise
    const subscribed = await agent.fetch(rpc_request('SubscribeToTask', { id: id_of(task) }))
    go.resolve()
    const frames = await frames_of(subscribed)
    await resumed

    expect(frames.map((frame) => Object.keys(frame)[0])).toEqual(['task', 'artifactUpdate', 'artifactUpdate', 'statusUpdate'])
    expect(frames.slice(1, 3).map((frame) => parts_text(parts_in((frame['artifactUpdate'] as Json)['artifact'])))).toEqual([
      'one ',
      'two',
    ])
    expect(state_of(frames[3]?.['statusUpdate'] as Json)).toBe('TASK_STATE_COMPLETED')
    // The bus goes with the drive, so a later subscriber is told the task is over.
    const late = await call(agent, 'SubscribeToTask', { id: id_of(task) })
    expect(late.error).toMatchObject({ code: -32004 })
  })

  it('ends a subscriber\'s stream when the resumed drive rests at another external gate, and closes the bus', async () => {
    const { flow: work, latch } = latched()
    const flow = sequence([approval('ci'), work, approval('qa')])
    const agent = await agent_for({ flow, card: CARD, gates: () => 'external' })
    const task = await send(agent, 'build')

    const resumed = agent.resume(id_of(task), { ci: { approved: true } })
    await latch.started
    const subscribed = await agent.fetch(rpc_request('SubscribeToTask', { id: id_of(task) }))
    latch.open()
    const frames = await frames_of(subscribed)
    await resumed

    expect(frames.map((frame) => Object.keys(frame)[0])).toEqual(['task', 'statusUpdate'])
    expect(state_of(frames[1]?.['statusUpdate'] as Json)).toBe('TASK_STATE_WORKING')
    // No drive, no bus: a subscriber now gets where the task stands and no more.
    const after = await stream(agent, 'SubscribeToTask', { id: id_of(task) })
    expect(after.map((frame) => Object.keys(frame)[0])).toEqual(['task'])
    expect(status_message(after[0]?.['task'] as Json)['metadata']).toEqual({ fascicle: { gate: 'qa' } })
  })

  it('lists a run that runs.resume drove directly as it stands, without a GetTask first', async () => {
    const runs = fresh_runs()
    const flow = gated_flow()
    const agent = await agent_for({ flow, card: CARD, runs, ...external })
    const task = await send(agent, 'v1.2')
    await runs.resume(id_of(task), flow, { approve: { approved: true } }, { install_signal_handlers: false })

    const { result } = await call(agent, 'ListTasks', { includeArtifacts: true })

    const listed = (result?.['tasks'] ?? []) as Json[]
    expect(listed.map((found) => [found['id'], state_of(found)])).toEqual([[id_of(task), 'TASK_STATE_COMPLETED']])
    expect(artifact_texts(listed[0] as Json)).toEqual(['published: notes on v1.2 [approved]'])
  })

  it('does nothing when asked to resume a task that has ended, and throws for one it cannot find', async () => {
    const agent = await agent_for({ flow: step('echo', (text: string) => text), card: CARD })
    const task = await send(agent, 'hi')
    await expect(agent.resume(id_of(task), { anything: 1 })).resolves.toBeUndefined()
    await expect(agent.resume('no-such-task', {})).rejects.toMatchObject({
      kind: 'a2a_error',
      task_id: 'no-such-task',
      message:
        'no task no-such-task to resume: check the id, and pass `user` when the task belongs to an authenticated caller',
    })
  })
})

describe('a2a_agent: an outside event that comes twice at once', () => {
  // A webhook delivered twice, for a task that waits on CI, once its drive is at work.
  async function delivered_twice() {
    const { flow: work, latch } = latched()
    const agent = await agent_for({
      flow: sequence([approval('ci'), work]),
      card: CARD,
      runs: fresh_runs(),
      task_store: new InMemoryTaskStore(),
      gates: () => 'external',
      cancel_poll_ms: 0,
    })
    const task_id = id_of(await send(agent, 'build'))
    const event = { ci: { approved: true } }
    const both = Promise.allSettled([agent.resume(task_id, event), agent.resume(task_id, event)])
    await latch.started
    await new Promise((resolve) => setTimeout(resolve, 20))
    return { agent, task_id, latch, both }
  }

  it('starts one drive, which a cancel stops', async () => {
    const { agent, task_id, latch, both } = await delivered_twice()
    const { result } = await call(agent, 'CancelTask', { id: task_id })
    expect(state_of(result as Json)).toBe('TASK_STATE_CANCELED')
    expect(latch.aborted()).toMatchObject({ message: 'the task was canceled' })
    await both
  })

  it('starts one drive, which a close stops and waits for', async () => {
    const { agent, latch, both } = await delivered_twice()
    await agent.close()
    expect(latch.aborted()).toMatchObject({ message: 'the agent closed while the task was running' })
    latch.open()
    await both
  })
})

describe('a2a_agent: a message the task cannot take', () => {
  it('refuses a message for a working task, and leaves its history as it was', async () => {
    const { flow, latch } = latched()
    const agent = await agent_for({ flow, card: CARD })
    const started = await call(agent, 'SendMessage', {
      message: user_message('go'),
      configuration: { returnImmediately: true },
    })
    const task_id = id_of(task_in(started))
    await latch.started
    const before = history_of(await get_task(agent, task_id))

    const { status, error } = await call(agent, 'SendMessage', { message: user_message('hurry up', { task_id }) })

    expect(status).toBe(200)
    expect(error).toMatchObject({
      code: -32004,
      message: `Task ${task_id} can't take a message: it's working, so wait until it asks for input`,
    })
    expect(history_of(await get_task(agent, task_id))).toEqual(before)

    const streamed = await agent.fetch(
      new Request('http://agent.test/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          method: 'SendStreamingMessage',
          params: { message: user_message('hurry up', { task_id }) },
        }),
      }),
    )
    expect(streamed.headers.get('content-type')).toBe('application/json')
    expect(await streamed.json()).toMatchObject({ id: 7, error: { code: -32004 } })

    latch.open()
    await vi.waitFor(async () => {
      expect(state_of(await get_task(agent, task_id))).toBe('TASK_STATE_COMPLETED')
    })
  })

  it('lets the second of two answers to one gate find the task working', async () => {
    const flow = sequence([approval(), latched('publish').flow])
    const agent = await agent_for({ flow, card: CARD })
    const waiting = await send(agent, 'draft')
    const answer = { task_id: id_of(waiting), data: { approved: true } }

    const first = call(agent, 'SendMessage', {
      message: user_message('', answer),
      configuration: { returnImmediately: true },
    })
    const second = call(agent, 'SendMessage', { message: user_message('', answer) })
    const results = await Promise.all([first, second])

    expect(results.filter((result) => result.error !== undefined)).toHaveLength(1)
    expect(results.find((result) => result.error !== undefined)?.error).toMatchObject({ code: -32004 })
  })

  it('gives an answer to the gate it was let in for, and to no other', async () => {
    const store = memory_store()
    const runs = durable({ store })
    const tasks = new InMemoryTaskStore()
    const let_in = Promise.withResolvers<void>()
    const go = Promise.withResolvers<void>()
    let slow = false
    // The second host is slow to record a message that it has just let in.
    const slow_tasks: TaskStore = {
      load: (task_id, context) => tasks.load(task_id, context),
      list: (params, context) => tasks.list(params, context),
      save: async (task, context) => {
        if (slow) {
          slow = false
          let_in.resolve()
          await go.promise
        }
        await tasks.save(task, context)
      },
    }
    const flow = sequence([approval('draft'), approval('manager')])
    const base = { flow, card: CARD, gates: (gate: string): 'client' | 'external' => (gate === 'manager' ? 'external' : 'client') }
    const first = await agent_for({ ...base, runs, task_store: tasks })
    const second = await agent_for({ ...base, runs: durable({ store }), task_store: slow_tasks })
    const task_id = id_of(await send(first, 'v1.2'))
    const answer = { task_id, data: { approved: true } }

    // One client answers "draft" on both hosts, as a retry through a load balancer would.
    slow = true
    const late = call(second, 'SendMessage', { message: user_message('yes', answer) })
    await let_in.promise
    await send(first, 'yes', answer)
    expect(await runs.get(task_id)).toMatchObject({ kind: 'suspended', id: 'manager' })
    go.resolve()
    await late

    expect(await runs.get(task_id)).toMatchObject({ kind: 'suspended', id: 'manager', payload: { input: 'v1.2 [approved]' } })
    expect(state_of(await get_task(first, task_id))).toBe('TASK_STATE_WORKING')
  })

  it('refuses a message for a terminal task in the SDK\'s own words', async () => {
    const agent = await agent_for({ flow: step('echo', (text: string) => text), card: CARD })
    const task = await send(agent, 'hi')
    const { error } = await call(agent, 'SendMessage', { message: user_message('again', { task_id: id_of(task) }) })
    expect(error).toMatchObject({ code: -32004 })
    expect(String(error?.['message'])).toContain('terminal state')
  })

  it('answers TaskNotFound for a message that names a task nobody has', async () => {
    const agent = await agent_for({ flow: step('echo', (text: string) => text), card: CARD })
    const { error } = await call(agent, 'SendMessage', { message: user_message('hi', { task_id: 'no-such-task' }) })
    expect(error).toMatchObject({ code: -32001 })
  })

  it('gives the hold back when the SDK refuses an admitted message, so the next answer is taken', async () => {
    const agent = await agent_for({ flow: gated_flow(), card: CARD })
    const waiting = await send(agent, 'v1')
    const task_id = id_of(waiting)

    const mismatched = await call(agent, 'SendMessage', {
      message: user_message('', { task_id, context_id: 'another-context', data: { approved: true } }),
    })
    expect(mismatched.error).toMatchObject({ code: -32602 })

    const done = await send(agent, '', { task_id, data: { approved: true } })
    expect(state_of(done)).toBe('TASK_STATE_COMPLETED')
  })
})

describe('a2a_agent: a message that comes twice', () => {
  it('answers one gate and not the next', async () => {
    const runs = fresh_runs()
    const agent = await agent_for({ flow: sequence([approval('draft'), approval('delete_old')]), card: CARD, runs })
    const task_id = id_of(await send(agent, 'v1.2'))
    const message = user_message('yes', { task_id, data: { approved: true } })
    await call(agent, 'SendMessage', { message })
    expect(await runs.get(task_id)).toMatchObject({ kind: 'suspended', id: 'delete_old' })

    const { error } = await call(agent, 'SendMessage', { message })

    expect(error).toMatchObject({
      code: -32004,
      message: `Task ${task_id} can't take a message: it already took this one, as the answer to "draft"`,
    })
    expect(await runs.get(task_id)).toMatchObject({ kind: 'suspended', id: 'delete_old' })
  })

  it('is taken when the agent that recorded it died before the run had it', async () => {
    const runs = fresh_runs()
    const base = { flow: gated_flow(), card: CARD, task_store: new InMemoryTaskStore() }
    // Its drive never begins, and it's never closed, like a process that was killed.
    const dying = await a2a_agent({ ...base, runs: { ...runs, resume: () => new Promise(() => {}) }, cancel_poll_ms: 0 })
    const task_id = id_of(await send(dying, 'v1.2'))
    const message = user_message('yes', { task_id, data: { approved: true } })
    await call(dying, 'SendMessage', { message, configuration: { returnImmediately: true } })
    await vi.waitFor(async () => {
      expect(state_of(await get_task(dying, task_id))).toBe('TASK_STATE_WORKING')
    })

    const next = await agent_for({ ...base, runs })
    const done = task_in(await call(next, 'SendMessage', { message }))

    expect(state_of(done)).toBe('TASK_STATE_COMPLETED')
    expect(artifact_texts(done)).toEqual(['published: notes on v1.2 [approved]'])
  })
})

describe('a2a_agent: cancel', () => {
  it('aborts a running task, which ends CANCELED once the flow has seen the abort, and deletes the run', async () => {
    const runs = fresh_runs()
    const { flow, latch } = latched()
    const agent = await agent_for({ flow, card: CARD, runs, task_store: new InMemoryTaskStore() })
    const started = await call(agent, 'SendMessage', {
      message: user_message('go'),
      configuration: { returnImmediately: true },
    })
    const task_id = id_of(task_in(started))
    await latch.started

    const { result } = await call(agent, 'CancelTask', { id: task_id })

    expect(state_of(result as Json)).toBe('TASK_STATE_CANCELED')
    expect(status_text(result as Json)).toBe('The task was canceled.')
    expect(latch.aborted()).toMatchObject({ kind: 'aborted_error', message: 'the task was canceled' })
    await vi.waitFor(async () => {
      expect(await runs.get(task_id)).toBeUndefined()
    })
    expect(state_of(await get_task(agent, task_id))).toBe('TASK_STATE_CANCELED')
  })

  it('cancels a task whose flow ignores the abort, once the flow has settled', async () => {
    const release = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const flow = step('stubborn', async (text: string) => {
      started.resolve()
      await release.promise
      return `finished anyway: ${text}`
    })
    const agent = await agent_for({ flow, card: CARD })
    const first = await call(agent, 'SendMessage', {
      message: user_message('go'),
      configuration: { returnImmediately: true },
    })
    const task_id = id_of(task_in(first))
    await started.promise

    const canceling = call(agent, 'CancelTask', { id: task_id })
    let settled = false
    void canceling.then(() => {
      settled = true
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(settled).toBe(false)
    release.resolve()

    expect(state_of((await canceling).result as Json)).toBe('TASK_STATE_CANCELED')
    expect(artifact_texts(await get_task(agent, task_id))).toEqual([])
  })

  it('cancels a task that waits at a client gate, and deletes the run', async () => {
    const runs = fresh_runs()
    const agent = await agent_for({ flow: gated_flow(), card: CARD, runs })
    const waiting = await send(agent, 'v1')

    const { result } = await call(agent, 'CancelTask', { id: id_of(waiting) })

    expect(state_of(result as Json)).toBe('TASK_STATE_CANCELED')
    expect((result as Json)['contextId']).toBe(waiting['contextId'])
    expect(await runs.get(id_of(waiting))).toBeUndefined()
    const { error } = await call(agent, 'SendMessage', {
      message: user_message('', { task_id: id_of(waiting), data: { approved: true } }),
    })
    expect(error).toMatchObject({ code: -32004 })
  })

  it.each(['client', 'external'] as const)('cancels a task that is just coming to rest at a gate, one for the %s side', async (side) => {
    // The disk is slow to take the status that names the gate.
    const { task_store, reached, go } = slow_store((task) => gate_of(task) !== undefined)
    const runs = fresh_runs()
    const agent = await agent_for({ flow: gated_flow(), card: CARD, runs, task_store, gates: () => side })
    const opening = { message: user_message('v1.2'), configuration: { returnImmediately: true } }
    const task_id = id_of(task_in(await call(agent, 'SendMessage', opening)))
    await reached
    const canceled = call(agent, 'CancelTask', { id: task_id })
    // By the end of this wait the cancel has found the drive, which is done with the flow.
    await new Promise((resolve) => setTimeout(resolve, 20))
    go()

    const answer = await Promise.race([canceled, new Promise<undefined>((resolve) => setTimeout(resolve, 1_000, undefined))])
    expect(answer?.result).toMatchObject({ id: task_id, status: { state: 'TASK_STATE_CANCELED' } })
    expect(state_of(await get_task(agent, task_id))).toBe('TASK_STATE_CANCELED')
    expect(await runs.get(task_id)).toBeUndefined()
  })

  it('takes no answer while it writes the cancel of a task that waits at a gate', async () => {
    const { task_store, reached, go } = slow_store((task) => task.status?.message !== undefined && gate_of(task) === undefined)
    const published: string[] = []
    const publish = step('publish', (notes: string) => {
      published.push(notes)
      return notes
    })
    const agent = await agent_for({ flow: sequence([approval(), publish]), card: CARD, task_store, cancel_poll_ms: 0 })
    const task_id = id_of(await send(agent, 'v1.2'))
    const canceled = call(agent, 'CancelTask', { id: task_id })
    await reached
    const answered = call(agent, 'SendMessage', { message: user_message('yes', { task_id, data: { approved: true } }) })
    // A drive that the answer started would have published by the end of this wait.
    await new Promise((resolve) => setTimeout(resolve, 20))
    go()

    expect((await canceled).result).toMatchObject({ status: { state: 'TASK_STATE_CANCELED' } })
    expect((await answered).error).toMatchObject({ message: expect.stringContaining("can't take a message") })
    expect(published).toEqual([])
  })

  it('lets a task that finished keep its result when the write of it failed', async () => {
    // The SDK reports the failed write on the console.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const task_store = new InMemoryTaskStore()
    const saves = vi.spyOn(task_store, 'save')
    const publish = step('publish', (notes: string) => {
      saves.mockRejectedValueOnce(new Error('database is locked'))
      return `published: ${notes}`
    })
    const agent = await agent_for({ flow: sequence([approval(), publish]), card: CARD, task_store })
    const task_id = id_of(await send(agent, 'v1.2'))
    const answer = { message: user_message('yes', { task_id, data: { approved: true } }) }
    expect((await call(agent, 'SendMessage', answer)).error).toBeDefined()

    // The answer looks lost, so whoever gave it cancels, while the drive still waits for its last write.
    const { error } = await call(agent, 'CancelTask', { id: task_id })

    expect(error).toMatchObject({ code: -32002 })
    const task = await get_task(agent, task_id)
    expect(state_of(task)).toBe('TASK_STATE_COMPLETED')
    expect(artifact_texts(task)).toEqual(['published: v1.2 [approved]'])
  })

  // A drive waits two seconds for its last write, and then lets go of the task.
  const until_let_go = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 2_200))

  it('lets a task that finished keep its result while a slow store still writes it', async () => {
    const { task_store, reached, go } = slow_store((task) => task.artifacts.length > 0)
    const agent = await agent_for({ flow: step('publish', (notes: string) => `published: ${notes}`), card: CARD, task_store })
    const opening = { message: user_message('v1.2'), configuration: { returnImmediately: true } }
    const task_id = id_of(task_in(await call(agent, 'SendMessage', opening)))
    await reached
    const canceled = call(agent, 'CancelTask', { id: task_id })
    await until_let_go()
    go()

    expect((await canceled).error).toMatchObject({ code: -32002 })
    const task = await get_task(agent, task_id)
    expect(state_of(task)).toBe('TASK_STATE_COMPLETED')
    expect(artifact_texts(task)).toEqual(['published: v1.2'])
  })

  it('cancels a task whose work it stopped while a slow store still writes its text', async () => {
    const { task_store, reached, go } = slow_store((task) => task.artifacts.length > 0)
    const { flow, latch } = latched()
    // This agent keeps its runs to itself, so one that was stopped is stored as failed.
    const agent = await agent_for({ flow: sequence([speaker('draft', ['notes ', 'on it']), flow]), card: CARD, task_store })
    const opening = { message: user_message('v1.2'), configuration: { returnImmediately: true } }
    const task_id = id_of(task_in(await call(agent, 'SendMessage', opening)))
    await Promise.all([latch.started, reached])
    const canceled = call(agent, 'CancelTask', { id: task_id })
    await until_let_go()
    go()

    expect((await canceled).result).toMatchObject({ status: { state: 'TASK_STATE_CANCELED' } })
    expect(state_of(await get_task(agent, task_id))).toBe('TASK_STATE_CANCELED')
  })

  it('cancels after a restart through the SDK\'s own path, and still deletes the run', async () => {
    const store = memory_store()
    const task_store = new InMemoryTaskStore()
    const first = await agent_for({ flow: gated_flow(), card: CARD, runs: durable({ store }), task_store })
    const waiting = await send(first, 'v1')
    await first.close()

    const runs = durable({ store })
    const second = await agent_for({ flow: gated_flow(), card: CARD, runs, task_store })
    expect(await runs.get(id_of(waiting))).toMatchObject({ kind: 'suspended' })

    const { result } = await call(second, 'CancelTask', { id: id_of(waiting) })

    expect(state_of(result as Json)).toBe('TASK_STATE_CANCELED')
    expect(await runs.get(id_of(waiting))).toBeUndefined()
    expect(store.dump()).toEqual({})
  })
})

describe('a2a_agent: a message that refers to other tasks', () => {
  it('loads none of them, however many it names', async () => {
    const task_store = new InMemoryTaskStore()
    const agent = await agent_for({ flow: step('echo', (text: string) => text), card: CARD, task_store })
    const earlier = id_of(await send(agent, 'hello'))
    const loads = vi.spyOn(task_store, 'load')

    const referenceTaskIds = Array.from({ length: 5_000 }, () => earlier)
    const { result } = await call(agent, 'SendMessage', { message: { ...user_message('again'), referenceTaskIds } })

    expect(result).toBeDefined()
    expect(loads.mock.calls.filter(([task_id]) => task_id === earlier).length).toBe(0)
  })

  it('hands the flow their ids as sent, and keeps them in the history', async () => {
    const turns: A2aTurn[] = []
    const agent = await agent_for({
      flow: gated_flow(),
      card: CARD,
      to_input: (turn) => {
        turns.push(turn)
        return turn.text
      },
      to_resume: (turn) => {
        turns.push(turn)
        return turn.data[0]
      },
    })
    const opening: Json = { ...user_message('v1.2'), referenceTaskIds: ['task-a'] }
    const task_id = id_of(task_in(await call(agent, 'SendMessage', { message: opening })))
    const answer: Json = { ...user_message('yes', { task_id, data: { approved: true } }), referenceTaskIds: ['task-b', 'task-c'] }
    const done = task_in(await call(agent, 'SendMessage', { message: answer }))

    expect(state_of(done)).toBe('TASK_STATE_COMPLETED')
    expect(turns.map((turn) => turn.message.referenceTaskIds)).toEqual([['task-a'], ['task-b', 'task-c']])
    expect(history_of(done).flatMap((held) => held['referenceTaskIds'] ?? [])).toEqual(['task-a', 'task-b', 'task-c'])
    expect(history_of(done).map((held) => held['messageId'])).toEqual([opening['messageId'], expect.any(String), answer['messageId']])
  })

  it('keeps the ids of one message out of the next one that comes with the same context', async () => {
    const turns: A2aTurn[] = []
    const agent = await agent_for({
      flow: step('echo', (text: string) => text),
      card: CARD,
      to_input: (turn) => {
        turns.push(turn)
        return turn.text
      },
    })
    const { server, wire } = await load_a2a_server()
    const context = new server.ServerCallContext()
    const tell = (message: Json) => agent.request_handler.sendMessage(wire.SendMessageRequest.fromJSON({ message }), context)
    await tell({ ...user_message('v1.2'), referenceTaskIds: ['task-a'] })
    await tell(user_message('v1.3'))

    expect(turns.map((turn) => turn.message.referenceTaskIds)).toEqual([['task-a'], []])
  })
})

describe('a2a_agent: stores that outlive the agent', () => {
  function shared_file(): string {
    const dir = mkdtempSync(join(tmpdir(), 'fascicle-a2a-agent-'))
    dirs.push(dir)
    return join(dir, 'agent.db')
  }

  it('takes the answer in a new agent over the same file, and finishes the run', async () => {
    const path = shared_file()
    const before_runs = sqlite_store({ path })
    const before_tasks = sqlite_task_store({ path })
    const first = await agent_for({
      flow: gated_flow(),
      card: CARD,
      runs: durable({ store: before_runs }),
      task_store: before_tasks,
    })
    const waiting = await send(first, 'v1.2')
    expect(state_of(waiting)).toBe('TASK_STATE_INPUT_REQUIRED')
    await first.close()
    before_runs.close()
    before_tasks.close()

    const after_runs = sqlite_store({ path })
    const after_tasks = sqlite_task_store({ path })
    closers.push(after_runs.close, after_tasks.close)
    const runs = durable({ store: after_runs })
    const second = await agent_for({ flow: gated_flow(), card: CARD, runs, task_store: after_tasks })

    expect(state_of(await get_task(second, id_of(waiting)))).toBe('TASK_STATE_INPUT_REQUIRED')
    const done = await send(second, '', { task_id: id_of(waiting), data: { approved: true } })

    expect(state_of(done)).toBe('TASK_STATE_COMPLETED')
    expect(artifact_texts(done)).toEqual(['published: notes on v1.2 [approved]'])
    expect(await runs.get(id_of(waiting))).toBeUndefined()
  })

  it('reports WORKING from a second agent over one store while the first drives', async () => {
    const store = memory_store()
    const task_store = new InMemoryTaskStore()
    const { flow, latch } = latched()
    const first = await agent_for({ flow, card: CARD, runs: durable({ store }), task_store })
    const second = await agent_for({ flow, card: CARD, runs: durable({ store }), task_store })
    const started = await call(first, 'SendMessage', {
      message: user_message('go'),
      configuration: { returnImmediately: true },
    })
    const task_id = id_of(task_in(started))
    await latch.started

    expect(state_of(await get_task(second, task_id))).toBe('TASK_STATE_WORKING')
    const { error } = await call(second, 'SendMessage', { message: user_message('me too', { task_id }) })
    expect(error).toMatchObject({
      code: -32004,
      message: `Task ${task_id} can't take a message: it's working, so wait until it asks for input`,
    })

    latch.open('by the first')
    await vi.waitFor(async () => {
      expect(state_of(await get_task(second, task_id))).toBe('TASK_STATE_COMPLETED')
    })
    expect(artifact_texts(await get_task(second, task_id))).toEqual(['go: by the first'])
  })

  it('aborts its drive once another agent over the same stores has canceled the task', async () => {
    const written = stderr_lines()
    const store = memory_store()
    const task_store = new InMemoryTaskStore()
    const { flow, latch } = latched()
    const runs = durable({ store })
    const driver = await agent_for({ flow, card: CARD, runs, task_store, cancel_poll_ms: 10 })
    const other = await agent_for({ flow, card: CARD, runs: durable({ store }), task_store, cancel_poll_ms: 10 })
    const started = await call(driver, 'SendMessage', {
      message: user_message('go'),
      configuration: { returnImmediately: true },
    })
    const task_id = id_of(task_in(started))
    await latch.started
    // Several reads of a task nobody canceled leave the drive running.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(latch.aborted()).toBeUndefined()

    const canceled = await call(other, 'CancelTask', { id: task_id })
    expect(state_of(canceled.result as Json)).toBe('TASK_STATE_CANCELED')

    // The latch is never opened: only the abort ends the drive.
    await vi.waitFor(() => {
      expect(latch.aborted()).toMatchObject({
        kind: 'aborted_error',
        message: 'the task was canceled in another process',
      })
    })
    await vi.waitFor(async () => {
      expect(await runs.get(task_id)).toBeUndefined()
    })
    expect(store.dump()).toEqual({})
    const task = await get_task(driver, task_id)
    expect(state_of(task)).toBe('TASK_STATE_CANCELED')
    expect(artifact_texts(task)).toEqual([])
    // An abort the cancel caused is no failure to report.
    expect(written).toEqual([])
  })

  it('sees a cancel from another agent on a drive that resume started', async () => {
    const store = memory_store()
    const task_store = new InMemoryTaskStore()
    const { flow: work, latch } = latched()
    const flow = sequence([approval('ci'), work])
    const gates = (): 'external' => 'external'
    const runs = durable({ store })
    const driver = await agent_for({ flow, card: CARD, runs, task_store, gates, cancel_poll_ms: 10 })
    const other = await agent_for({ flow, card: CARD, runs: durable({ store }), task_store, gates, cancel_poll_ms: 10 })
    const waiting = await send(driver, 'build')
    const task_id = id_of(waiting)

    const resumed = driver.resume(task_id, { ci: { approved: true } })
    await latch.started
    await call(other, 'CancelTask', { id: task_id })
    await resumed

    expect(latch.aborted()).toMatchObject({ message: 'the task was canceled in another process' })
    expect(state_of(await get_task(driver, task_id))).toBe('TASK_STATE_CANCELED')
    expect(await runs.get(task_id)).toBeUndefined()
  })

  it('stops reading the record once its drive has rested', async () => {
    const task_store = new InMemoryTaskStore()
    const agent = await agent_for({ flow: gated_flow(), card: CARD, task_store, cancel_poll_ms: 5 })
    await send(agent, 'v1')
    const loads = vi.spyOn(task_store, 'load')
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(loads).not.toHaveBeenCalled()
  })

  it('runs on with the check turned off: the result is dropped, and the run is deleted', async () => {
    const store = memory_store()
    const task_store = new InMemoryTaskStore()
    const { flow, latch } = latched()
    const runs = durable({ store })
    const driver = await agent_for({ flow, card: CARD, runs, task_store, cancel_poll_ms: 0 })
    const other = await agent_for({ flow, card: CARD, runs: durable({ store }), task_store })
    const started = await call(driver, 'SendMessage', {
      message: user_message('go'),
      configuration: { returnImmediately: true },
    })
    const task_id = id_of(task_in(started))
    await latch.started

    const canceled = await call(other, 'CancelTask', { id: task_id })
    expect(state_of(canceled.result as Json)).toBe('TASK_STATE_CANCELED')
    // The other agent can't stop a drive it doesn't hold, or delete its run.
    expect(latch.aborted()).toBeUndefined()
    expect(await runs.get(task_id)).toMatchObject({ kind: 'running' })

    latch.open('too late')
    await vi.waitFor(
      async () => {
        expect(await runs.get(task_id)).toBeUndefined()
      },
      { timeout: 5_000 },
    )
    const task = await get_task(driver, task_id)
    expect(state_of(task)).toBe('TASK_STATE_CANCELED')
    expect(artifact_texts(task)).toEqual([])
  }, 10_000)

  it('repairs a task record that fell behind its run: failed, waiting, and working again', async () => {
    const store = memory_store()
    const task_store = new InMemoryTaskStore()
    const flow = sequence([approval('ci'), approval('approve')])
    const runs = durable({ store })
    const agent = await agent_for({
      flow,
      card: CARD,
      runs,
      task_store,
      gates: (gate) => (gate === 'ci' ? 'external' : 'client'),
      to_failure: (err) => `failed: ${(err as Error).message}`,
    })
    const quiet = { install_signal_handlers: false } as const

    const asked = await send(agent, 'build')
    await runs.resume(id_of(asked), flow, { ci: { approved: true } }, quiet)
    const asking = await get_task(agent, id_of(asked))
    expect(state_of(asking)).toBe('TASK_STATE_INPUT_REQUIRED')
    expect(history_of(asking).at(-1)).toMatchObject({ role: 'ROLE_AGENT' })
    expect(history_of(await get_task(agent, id_of(asked)))).toHaveLength(history_of(asking).length)

    // A drive elsewhere took the client's answer: the record reads working.
    const record = (await store.scope(id_of(asked)).get('record')) as Json
    await store.scope(id_of(asked)).set('record', { ...record, status: 'running' })
    const working = await get_task(agent, id_of(asked))
    expect(state_of(working)).toBe('TASK_STATE_WORKING')
    expect((working['status'] as Json)['message']).toBeUndefined()

    await store.scope(id_of(asked)).set('record', { ...record, status: 'failed', error: 'the drive blew up' })
    const failed = await get_task(agent, id_of(asked))
    expect(state_of(failed)).toBe('TASK_STATE_FAILED')
    expect(status_text(failed)).toBe('failed: the drive blew up')
    expect(await runs.get(id_of(asked))).toBeUndefined()
  })
})

describe('a2a_agent: a task store that fails while an outside event drives the task', () => {
  it('fails the resume and nothing else, and ends the stream of a client that watches', async () => {
    const unhandled: unknown[] = []
    const note = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', note)
    onTestFinished(() => {
      process.off('unhandledRejection', note)
    })
    const task_store = new InMemoryTaskStore()
    const save = task_store.save.bind(task_store)
    let locked = false
    vi.spyOn(task_store, 'save').mockImplementation(async (task, context) => {
      if (locked) throw new Error('database is locked')
      await save(task, context)
    })
    const { flow: work, latch } = latched()
    const flow = sequence([approval('ci'), work, approval('qa')])
    const agent = await agent_for({ flow, card: CARD, task_store, gates: () => 'external' })
    const task_id = id_of(await send(agent, 'build'))

    locked = true
    const resumed = agent.resume(task_id, { ci: { approved: true } }).catch((err: unknown) => err)
    await latch.started
    // The first write has failed by the end of this wait, and the flow is still at work.
    await new Promise((resolve) => setTimeout(resolve, 20))
    const watching = frames_of(await agent.fetch(rpc_request('SubscribeToTask', { id: task_id })))
    locked = false
    latch.open()

    expect(await resumed).toMatchObject({ message: 'database is locked' })
    // Node ends the process on one of these, and every other task with it.
    expect(unhandled).toEqual([])
    const watched = await Promise.race([watching, new Promise((resolve) => setTimeout(resolve, 500, 'still waiting'))])
    expect(watched).not.toBe('still waiting')
    // The run got where it was going, so the next read shows it there.
    expect(status_message(await get_task(agent, task_id))['metadata']).toEqual({ fascicle: { gate: 'qa' } })
  })
})

describe('a2a_agent: context history', () => {
  it('gives a second task in a context the first task\'s exchange, oldest first', async () => {
    const turns: A2aTurn[] = []
    const agent = await a2a_agent({
      flow: step('echo', (text: string) => `echo: ${text}`),
      card: CARD,
      to_input: (turn) => {
        turns.push(turn)
        return turn.text
      },
    })
    agents.push(agent)

    const first = await send(agent, 'one')
    const context_id = first['contextId'] as string
    await new Promise((resolve) => setTimeout(resolve, 5))
    const second = await send(agent, 'two', { context_id })
    await new Promise((resolve) => setTimeout(resolve, 5))
    await send(agent, 'three', { context_id })
    await send(agent, 'elsewhere')

    expect(turns[0]?.history).toEqual([])
    expect(turns[1]?.history).toEqual([
      { task_id: id_of(first), role: 'user', text: 'one' },
      { task_id: id_of(first), role: 'agent', text: 'echo: one' },
    ])
    expect(turns[2]?.history).toEqual([
      { task_id: id_of(first), role: 'user', text: 'one' },
      { task_id: id_of(first), role: 'agent', text: 'echo: one' },
      { task_id: id_of(second), role: 'user', text: 'two' },
      { task_id: id_of(second), role: 'agent', text: 'echo: two' },
    ])
    expect(turns[3]?.history).toEqual([])
  })

  it('reads only the most recent history_limit tasks, and none at zero', async () => {
    const histories: number[] = []
    const build = (history_limit: number) =>
      a2a_agent({
        flow: step('echo', (text: string) => text),
        card: CARD,
        history_limit,
        to_input: (turn) => {
          histories.push(turn.history.length)
          return turn.text
        },
      })
    const limited = await build(1)
    agents.push(limited)
    const first = await send(limited, 'one')
    const context_id = first['contextId'] as string
    await new Promise((resolve) => setTimeout(resolve, 5))
    await send(limited, 'two', { context_id })
    await new Promise((resolve) => setTimeout(resolve, 5))
    await send(limited, 'three', { context_id })
    expect(histories).toEqual([0, 2, 2])

    histories.length = 0
    const none = await build(0)
    agents.push(none)
    const opened = await send(none, 'one')
    await send(none, 'two', { context_id: opened['contextId'] as string })
    expect(histories).toEqual([0, 0])
  })

  it('reads the status message as a task\'s reply when it has no artifact text', async () => {
    const turns: A2aTurn[] = []
    const agent = await a2a_agent({
      flow: approval(),
      card: CARD,
      to_input: (turn) => {
        turns.push(turn)
        return turn.text
      },
    })
    agents.push(agent)
    const waiting = await send(agent, 'draft')
    await send(agent, 'another', { context_id: waiting['contextId'] as string })
    expect(turns[1]?.history).toEqual([
      { task_id: id_of(waiting), role: 'user', text: 'draft' },
      { task_id: id_of(waiting), role: 'agent', text: 'Waiting for input at "approve".' },
    ])
  })
})

describe('a2a_agent: close', () => {
  it('keeps an answer a drive took up before shutdown and finishes with it on the next agent', async () => {
    const { flow: work, latch } = latched()
    const { events, trajectory } = sink()
    const runs = fresh_runs()
    const config = {
      flow: sequence([approval('ci'), work]),
      card: CARD,
      runs,
      task_store: new InMemoryTaskStore(),
      trajectory,
    }
    const first = await agent_for(config)
    const task_id = id_of(await send(first, 'build'))
    const resumed = first.resume(task_id, { ci: { approved: true } })
    await latch.started
    await first.close()
    await resumed

    expect(events.filter((event) => event.kind === 'a2a_task_failed')).toEqual([])
    const second = await agent_for(config)
    expect(state_of(await get_task(second, task_id))).toBe('TASK_STATE_WORKING')
    latch.open('published')
    await second.resume(task_id, {})
    const done = await get_task(second, task_id)
    expect(state_of(done)).toBe('TASK_STATE_COMPLETED')
    expect(artifact_texts(done)).toEqual(['build [approved]: published'])
    expect(await runs.get(task_id)).toBeUndefined()
  })

  it.each(['neither', 'runs', 'task_store'])('fails interrupted tasks and answers 503 when given %s', async (provided) => {
    const written = stderr_lines()
    const { flow, latch } = latched()
    const runs = provided === 'runs' ? fresh_runs() : undefined
    const task_store = provided === 'task_store' ? new InMemoryTaskStore() : undefined
    const agent = await a2a_agent({ flow, card: CARD, runs, task_store })
    const started = await call(agent, 'SendMessage', {
      message: user_message('go'),
      configuration: { returnImmediately: true },
    })
    const task_id = id_of(task_in(started))
    await latch.started

    await agent.close()

    expect(written).toHaveLength(1)
    expect(written[0]).toBe(`a2a_agent: task ${task_id} failed: the agent closed while the task was running\n`)
    expect(await runs?.get(task_id)).toBeUndefined()
    if (task_store !== undefined) {
      const next = await agent_for({ flow, card: CARD, task_store })
      expect(state_of(await get_task(next, task_id))).toBe('TASK_STATE_FAILED')
    }

    expect(latch.aborted()).toMatchObject({
      kind: 'aborted_error',
      message: 'the agent closed while the task was running',
    })
    const response = await agent.fetch(new Request('http://agent.test/.well-known/agent-card.json'))
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ message: 'the agent has closed' })
    expect(task_id).toEqual(expect.any(String))
  })

  it('starts nothing for a request that was still being let in when it closed', async () => {
    let ran = 0
    const checking = Promise.withResolvers<void>()
    const checked = Promise.withResolvers<void>()
    const flow = step('work', (text: string) => {
      ran += 1
      return text
    })
    const authenticate = async () => {
      checking.resolve()
      await checked.promise
      return { name: 'ada', authenticated: true }
    }
    const agent = await agent_for({ flow, card: CARD, authenticate })
    const response = agent.fetch(rpc_request('SendMessage', { message: user_message('go') }))
    await checking.promise
    await agent.close()
    checked.resolve()

    expect((await response).status).toBe(503)
    expect(ran).toBe(0)
  })

  it('leaves an answer that it let in as it closed to the next agent', async () => {
    const task_store = new InMemoryTaskStore()
    const published: string[] = []
    const publish = step('publish', (notes: string) => {
      published.push(notes)
      return notes
    })
    const config = { flow: sequence([approval(), publish]), card: CARD, runs: fresh_runs(), task_store }
    const first = await agent_for(config)
    const task_id = id_of(await send(first, 'v1.2'))
    const load = task_store.load.bind(task_store)
    const asked = Promise.withResolvers<void>()
    const go = Promise.withResolvers<void>()
    vi.spyOn(task_store, 'load').mockImplementationOnce(async (id, context) => {
      asked.resolve()
      await go.promise
      return load(id, context)
    })
    const answered = call(first, 'SendMessage', { message: user_message('yes', { task_id, data: { approved: true } }) })
    await asked.promise
    await first.close()
    go.resolve()

    expect(state_of(task_in(await answered))).toBe('TASK_STATE_WORKING')
    expect(published).toEqual([])
    const second = await agent_for(config)
    await second.resume(task_id, {})
    expect(state_of(await get_task(second, task_id))).toBe('TASK_STATE_COMPLETED')
    expect(published).toEqual(['v1.2 [approved]'])
  })

  it('refuses an outside event once it has closed, and one that waited for its turn until then', async () => {
    const { flow: work, latch } = latched()
    const flow = sequence([approval('ci'), work, approval('qa')])
    const task_store = new InMemoryTaskStore()
    const agent = await agent_for({ flow, card: CARD, runs: fresh_runs(), task_store, gates: () => 'external' })
    const task_id = id_of(await send(agent, 'build'))
    const driving = agent.resume(task_id, { ci: { approved: true } })
    await latch.started
    const waiting = agent.resume(task_id, { qa: { approved: true } }).catch((err: unknown) => err)
    await agent.close()
    latch.open()
    await driving

    const refused = { kind: 'a2a_error', task_id, message: expect.stringContaining('the agent has closed') }
    expect(await waiting).toMatchObject(refused)
    await expect(agent.resume(task_id, { qa: { approved: true } })).rejects.toMatchObject(refused)
  })

  it('streams text only when the drive asked for chunks, which every drive does', async () => {
    const streaming: boolean[] = []
    const flow = step('probe', (text: string, ctx) => {
      streaming.push(ctx.streaming)
      say(ctx, 'probe', text)
      return text
    })
    const agent = await agent_for({ flow, card: CARD })
    await send(agent, 'hi')
    expect(streaming).toEqual([true])
  })
})
