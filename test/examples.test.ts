import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { client, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { describe, expect, it, vi } from 'vitest'
import { describe as describe_flow, step } from 'fascicle'
import { acp_agent, api_key_login } from 'fascicle/acp'
import type { AcpTurn } from 'fascicle/acp'
import { make_loop_engine } from 'fascicle/testing'
import { build_notes_flow, run_a2a_agent } from '../examples/a2a-agent/main.js'
import { keyless_agent, model_agent, to_messages } from '../examples/acp-agent/main.js'
import { coder_agent, command_env, flags, parse_context_window, parse_effort } from '../examples/acp-coder/main.js'
import { run_adversarial_build } from '../examples/adversarial-build/main.js'
import { run_bench_reviewer } from '../examples/bench-reviewer/main.js'
import { run_checkpoint_resume } from '../examples/checkpoint-resume/main.js'
import { run_documenter } from '../examples/documenter/main.js'
import { build_review, recover_post, run_durable_runs } from '../examples/durable-runs/main.js'
import { run_ensemble_judge } from '../examples/ensemble-judge/main.js'
import { run_hello } from '../examples/hello/main.js'
import { run_hitl_http } from '../examples/hitl-http/main.js'
import { run_improve } from '../examples/improve/main.js'
import { run_learn } from '../examples/learn/main.js'
import { run_learn_reviewer } from '../examples/learn-reviewer/main.js'
import { run_newsroom } from '../examples/newsroom/main.js'
import { run_object_store } from '../examples/object-store/main.js'
import { run_release_notes } from '../examples/release-notes/main.js'
import { run_release_notes_direct } from '../examples/release-notes-direct/main.js'
import { run_researcher } from '../examples/researcher/main.js'
import { run_reviewer } from '../examples/reviewer/main.js'
import { run_stdio_agent } from '../examples/stdio-agent/main.js'
import { run_streaming_chat } from '../examples/streaming-chat/main.js'
import { run_suspend_resume } from '../examples/suspend-resume/main.js'
import { run_trajectory_logger } from '../examples/trajectory-logger/main.js'
import { connect_client, open_session, read_turn } from '../src/acp/test/connect_client.js'

describe('examples smoke', () => {
  it('hello reverses the input words and preserves the input string', async () => {
    const { input, output } = await run_hello('the quick brown fox')
    expect(input).toBe('the quick brown fox')
    expect(output).toBe('fox brown quick the')
  })

  it('adversarial_build converges on round 1 with deterministic judges', async () => {
    const result = await run_adversarial_build()
    expect(result.converged).toBe(true)
    expect(result.rounds).toBe(1)
    expect(result.candidate).toBe('candidate(brief-text)')
  })

  it('ensemble_judge returns the highest-confidence verdict and all scores', async () => {
    const result = await run_ensemble_judge()
    expect(result.winner.label).toContain('opus')
    expect(result.scores['opus']).toBe(0.92)
    expect(result.scores['sonnet']).toBe(0.81)
    expect(result.scores['gemini']).toBe(0.74)
  })

  it('stdio_agent synthesizes a headline from two candidate drafts', async () => {
    const result = await run_stdio_agent('flaky tests')
    expect(result.headline).toBe('flaky tests: what actually changed')
    expect(result.candidates).toHaveLength(2)
  })

  it('acp_agent echoes each prompt with its turn number, model and effort over the wire, keylessly', async () => {
    const { agent, session } = await open_session(await acp_agent(keyless_agent))
    const replies: unknown[] = []
    await session.prompt('hello')
    replies.push(await read_turn(session))
    await agent.request('session/set_config_option', { sessionId: session.sessionId, configId: 'model', value: 'steady' })
    await agent.request('session/set_config_option', { sessionId: session.sessionId, configId: 'effort', value: 'high' })
    await session.prompt('again')
    replies.push(await read_turn(session))
    const reply = (text: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
    expect(replies).toEqual([
      {
        updates: [{ sessionUpdate: 'session_info_update', title: 'hello' }, reply('turn 1 (swift, medium): you said "hello"')],
        stop_reason: 'end_turn',
      },
      { updates: [reply('turn 2 (steady, high): you said "again"')], stop_reason: 'end_turn' },
    ])
  })

  it('acp_agent offers mode, model and effort pickers, in that order, with no key', async () => {
    const { agent } = connect_client(await acp_agent(keyless_agent))
    await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const response = await agent.request('session/new', { cwd: tmpdir(), mcpServers: [] })
    const pickers = response.configOptions?.map((option) => ({
      id: option.id,
      category: option.category,
      current: option.currentValue,
      values: option.type === 'select' ? option.options.map((entry) => ('value' in entry ? entry.value : entry.group)) : [],
    }))
    expect(pickers).toEqual([
      { id: 'mode', category: 'mode', current: 'manual', values: ['manual', 'accept_edits', 'auto'] },
      { id: 'model', category: 'model', current: 'swift', values: ['swift', 'steady'] },
      { id: 'effort', category: 'thought_level', current: 'medium', values: ['low', 'medium', 'high'] },
    ])
  })

  it('acp_agent hands the picked effort to the model call on its --model path', async () => {
    const { engine, requests } = make_loop_engine(['hi', 'again'])
    const { agent, session } = await open_session(await acp_agent(model_agent(engine, 'loop')))
    await session.prompt('hello')
    await read_turn(session)
    await agent.request('session/set_config_option', { sessionId: session.sessionId, configId: 'effort', value: 'low' })
    await session.prompt('again')
    await read_turn(session)
    expect(requests.map((request) => request.effort)).toEqual(['medium', 'low'])
  })

  it('acp_coder writes and runs commands behind permission requests, with the provider keys kept from commands', async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), 'acp-coder-')))
    const command = 'echo "key: ${OPENROUTER_API_KEY:-unset}"'
    const { engine, requests } = make_loop_engine([
      [{ id: 'w', name: 'write_file', input: { path: 'note.txt', content: 'hello\n' } }],
      [{ id: 'r', name: 'run_command', input: { command } }],
      'wrote note.txt',
      'you are welcome',
    ])
    const asked: unknown[] = []
    const client_app = client().onRequest('session/request_permission', (ctx) => {
      asked.push(ctx.params.toolCall.title)
      return { outcome: { outcome: 'selected', optionId: 'allow_once' } }
    })
    const env = command_env({ PATH: process.env['PATH'], OPENROUTER_API_KEY: 'sk-secret', UNSET: undefined })
    const app = await acp_agent(coder_agent({ engine, models: ['loop'], command_env: env }))
    try {
      const { session } = await open_session(app, { client: client_app, session: { cwd } })
      const stops: unknown[] = []
      for (const prompt of ['write a note, then show the key', 'thanks']) {
        await session.prompt(prompt)
        stops.push((await read_turn(session)).stop_reason)
      }
      expect(stops).toEqual(['end_turn', 'end_turn'])
      expect(asked).toEqual(['Write note.txt', command])
      expect(await readFile(join(cwd, 'note.txt'), 'utf8')).toBe('hello\n')
      expect(requests[2]?.messages.at(-1)).toMatchObject({ role: 'tool', content: expect.stringContaining('key: unset') })
      expect(requests[0]?.system).toContain(`The workspace root is ${cwd}, and relative paths start there.`)
      expect(requests[0]?.tools.map((tool) => tool.name)).toEqual([
        'read_file',
        'list_files',
        'search',
        'write_file',
        'edit_file',
        'run_command',
      ])
      expect(requests[3]?.messages).toEqual([
        { role: 'user', content: 'write a note, then show the key' },
        { role: 'assistant', content: 'wrote note.txt' },
        { role: 'user', content: 'thanks' },
      ])
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('to_messages tells the model where a cancelled turn stopped', () => {
    const turn = {
      session_id: 's',
      cwd: '/',
      text: 'read the hosts file',
      prompt: [],
      history: [
        { role: 'user', text: 'run sleep 45', cancelled: true },
        { role: 'user', text: 'explain a.ts' },
        { role: 'agent', text: 'It adds', cancelled: true },
      ],
    } satisfies AcpTurn
    const stopped = '[The user stopped this turn here. Leave what it asked for unless they ask again.]'
    expect(to_messages(turn)).toEqual([
      { role: 'user', content: `run sleep 45\n\n${stopped}` },
      { role: 'user', content: 'explain a.ts' },
      { role: 'assistant', content: `It adds\n\n${stopped}` },
      { role: 'user', content: 'read the hosts file' },
    ])
  })

  it('acp_coder keeps every provider key out of the command environment', () => {
    const env = command_env({
      PATH: '/bin',
      OPENROUTER_API_KEY: 'a',
      ANTHROPIC_API_KEY: 'b',
      OPENAI_API_KEY: 'c',
      UNSET: undefined,
    })
    expect(env).toEqual({ PATH: '/bin' })
  })

  it('acp_coder hands --effort to the model call, and leaves the default alone without it', async () => {
    const efforts: unknown[] = []
    for (const effort of [undefined, 'high'] as const) {
      const { engine, requests } = make_loop_engine(['hi'])
      const config = { engine, models: ['loop'], command_env: {}, ...(effort === undefined ? {} : { effort }) }
      const { session } = await open_session(await acp_agent(coder_agent(config)))
      await session.prompt('hello')
      await read_turn(session)
      efforts.push(requests[0]?.effort)
    }
    expect(efforts).toEqual([undefined, 'high'])
  })

  it('acp_coder offers its login, refuses a thread until the key is there, and builds its engine once, for the first thread', async () => {
    const { engine } = make_loop_engine(['hi', 'again'])
    let key: string | undefined
    const build = vi.fn(() => engine)
    const app = await acp_agent(
      coder_agent({
        engine: build,
        auth: { name: 'Example API key', ready: () => key !== undefined, instructions: 'set EXAMPLE_API_KEY', terminal_args: ['--login'] },
        models: ['loop'],
        command_env: {},
      }),
    )
    const { agent } = connect_client(app)
    const initialized = await agent.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { auth: { terminal: true } },
    })
    expect(initialized.authMethods).toEqual([
      { id: 'login', name: 'Example API key' },
      { type: 'terminal', id: 'terminal-login', name: 'Example API key', args: ['--login'] },
    ])
    await expect(agent.request('session/new', { cwd: tmpdir(), mcpServers: [] })).rejects.toMatchObject({
      code: -32000,
      message: 'Authentication required: set EXAMPLE_API_KEY',
    })
    expect(build).not.toHaveBeenCalled()
    key = 'sk-entered-at-the-terminal'
    const first = await agent.request('session/new', { cwd: tmpdir(), mcpServers: [] })
    await agent.request('session/new', { cwd: tmpdir(), mcpServers: [] })
    expect(build).toHaveBeenCalledOnce()
    await expect(
      agent.request('session/prompt', { sessionId: first.sessionId, prompt: [{ type: 'text', text: 'hello' }] }),
    ).resolves.toEqual({ stopReason: 'end_turn' })
  })

  it.each([
    ['logging out and in again', true],
    ['logging in again without a log out', false],
  ])('acp_coder runs the next thread on the key entered by %s, and disposes the engine of each key', async (_how, logs_out) => {
    const dir = await mkdtemp(join(tmpdir(), 'acp-coder-login-'))
    try {
      const file = join(dir, 'credentials.json')
      const login = api_key_login({ name: 'Example API key', variable: 'EXAMPLE_API_KEY', file, env: {} })
      const enter = async (key: string): Promise<void> => {
        const input = Object.assign(new PassThrough(), { isTTY: true })
        const done = login.run({ input, output: { write: () => true } })
        input.write(`${key}\r`)
        expect(await done).toBe(0)
      }
      const dispose = vi.fn(async (_key: string | undefined) => {})
      const config = coder_agent({
        engine: () => {
          const key = login.key()
          return { ...make_loop_engine([`on ${String(key)}`]).engine, dispose: () => dispose(key) }
        },
        key: login.key,
        auth: login.auth,
        models: ['loop'],
        command_env: {},
      })
      await enter('a-key-with-a-typo')
      const { agent, session } = await open_session(await acp_agent(config))
      await session.prompt('hello')
      expect(JSON.stringify((await read_turn(session)).updates)).toContain('on a-key-with-a-typo')
      if (logs_out) await agent.request('logout', {})
      await enter('the-right-key')
      const next = await agent.buildSession({ cwd: tmpdir(), mcpServers: [] }).start()
      await next.prompt('hello')
      expect(JSON.stringify((await read_turn(next)).updates)).toContain('on the-right-key')
      await config.engine?.dispose()
      expect(dispose.mock.calls).toEqual([['a-key-with-a-typo'], ['the-right-key']])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('acp_coder answers on the model picked in Zed, asking for the cache that model takes', async () => {
    const { engine, requests } = make_loop_engine(['on the first', 'on the second'])
    const cache_for = vi.fn((_: string) => undefined)
    const app = await acp_agent(
      coder_agent({ engine, models: ['anthropic/claude-sonnet-5.5', 'openai/gpt-5.5'], cache_for, command_env: {} }),
    )
    const { agent, session } = await open_session(app)
    await session.prompt('hello')
    await read_turn(session)
    await agent.request('session/set_config_option', { sessionId: session.sessionId, configId: 'model', value: 'openai/gpt-5.5' })
    await session.prompt('again')
    await read_turn(session)
    expect(requests.map((request) => request.model_id)).toEqual(['anthropic/claude-sonnet-5.5', 'openai/gpt-5.5'])
    expect(cache_for.mock.calls).toEqual([['anthropic/claude-sonnet-5.5'], ['openai/gpt-5.5']])
  })

  it('acp_coder reads every --model it is given, in order', () => {
    expect(flags('--model', ['node', 'main.ts', '--model', 'a', '--effort', 'high', '--model', 'b'])).toEqual(['a', 'b'])
    expect(flags('--model', ['node', 'main.ts', '--model'])).toEqual([])
  })

  it('acp_coder takes a --context-window of whole tokens above zero', () => {
    expect(parse_context_window(undefined)).toBeUndefined()
    expect(parse_context_window('200000')).toBe(200_000)
    for (const value of ['0', '-5', '1.5', 'lots']) {
      expect(() => parse_context_window(value)).toThrow(`--context-window takes a whole number of tokens above zero, not ${value}`)
    }
  })

  it('acp_coder refuses an unknown --effort, naming the levels it takes', () => {
    expect(parse_effort(undefined)).toBeUndefined()
    expect(parse_effort('xhigh')).toBe('xhigh')
    expect(() => parse_effort('extreme')).toThrow('unknown effort extreme: use none, low, medium, high, xhigh, max')
  })

  it('streaming_chat surfaces emitted tokens and the final result', async () => {
    const { tokens, result } = await run_streaming_chat()
    expect(tokens).toEqual(['hello', ' ...', ' done'])
    expect(result).toBe('hello ... done')
  })

  it('suspend_resume pauses first, resumes second with the supplied decision', async () => {
    const { suspended, resumed } = await run_suspend_resume()
    expect(suspended).toBe(true)
    expect(resumed).toBe('shipped:beta feature')
  })

  it('durable_runs drives one run across events, one drive at a time', async () => {
    expect(await run_durable_runs()).toEqual({
      opened: 'waiting at ci, deadline in 60 minutes',
      webhook: 'done: posted review of the diff of #42',
      timer: 'busy',
      redelivered: 'done: posted review of the diff of #42',
      drafts: 1,
      replayed: ['gather'],
    })
  })

  it('durable_runs: describe.replays names the step the run replayed, without running anything', () => {
    const flow = build_review({ drafted: () => {}, posting: async () => {} })
    expect(describe_flow.replays(flow)).toEqual([{ id: 'gather', label: 'gather', gates: ['ci'] }])
  })

  it('a2a_agent asks its question through the caller, survives a restart, and finishes on the answer', async () => {
    const lines: string[] = []
    const result = await run_a2a_agent((line) => lines.push(line))
    expect(result).toEqual({
      asked: 'waiting at notes_1',
      question: 'Waiting for input at "approve".',
      after_restart: 'TASK_STATE_INPUT_REQUIRED',
      answered: 'done: Published. v1.2: faster cold starts, and the export bug is fixed.',
      states: ['TASK_STATE_WORKING', 'TASK_STATE_INPUT_REQUIRED', 'TASK_STATE_WORKING', 'TASK_STATE_COMPLETED'],
    })
    expect(lines.at(-1)).toBe('done: Published. v1.2: faster cold starts, and the export bug is fixed.')
  })

  it('a2a_agent: the notes flow keeps its draft in a checkpoint, so no answer replays it', () => {
    const flow = build_notes_flow(step('draft', (version: string) => version, { side_effect: true }))
    expect(describe_flow.replays(flow)).toEqual([])
  })

  it('object_store keeps the whole store contract and holds a durable run in a bucket', async () => {
    expect(await run_object_store()).toEqual({
      conformance: { passed: 49, failed: [], skipped: [] },
      submitted: 'waiting at approve',
      bucket_while_waiting: [
        'runs/s/exp-7/c/lease',
        'runs/s/exp-7/v/record',
        expect.stringMatching(/^runs\/s\/exp-7\/v\/value%3A[\da-f-]{36}%3A[\da-f-]{36}$/),
      ],
      approved: 'done: reimbursed ada 42.50, approved by grace',
      deleted: true,
      bucket_after_delete: [],
    })
  })

  it('checkpoint_resume runs the inner step once and serves the second call from cache', async () => {
    const { first, second, call_count } = await run_checkpoint_resume()
    expect(first).toBe('index:abc123')
    expect(second).toBe('index:abc123')
    expect(call_count).toBe(1)
  })

  it('trajectory_logger writes JSONL and fans events out to multiple sinks', async () => {
    const { result, span_names, jsonl_line_count } = await run_trajectory_logger()
    expect(result).toBe(11)
    expect(span_names).toContain('sequence')
    expect(jsonl_line_count).toBeGreaterThan(0)
  })

  it('learn reads a synthetic JSONL trajectory and produces analyzer proposals', async () => {
    const { events_considered, run_ids, proposals } = await run_learn()
    expect(events_considered).toBe(5)
    expect(run_ids).toEqual(['run-a', 'run-b'])
    const targets = proposals.map((p) => p.target).toSorted()
    expect(targets).toEqual(['emit', 'span_end', 'span_start'])
  })

  it('reviewer produces parsed findings and a non-empty summary against a stub engine', async () => {
    const { review } = await run_reviewer()
    expect(review.findings.length).toBeGreaterThan(0)
    expect(review.findings[0]?.severity).toBe('major')
    expect(review.summary.length).toBeGreaterThan(0)
  })

  it('documenter returns a parsed { doc, inferred_purpose } against a stub engine', async () => {
    const { result } = await run_documenter()
    expect(result.doc.length).toBeGreaterThan(0)
    expect(result.doc.startsWith('/**')).toBe(true)
    expect(result.inferred_purpose.length).toBeGreaterThan(0)
  })

  it('researcher integrates a single round of search/fetch/summarize against stubs', async () => {
    const { result } = await run_researcher()
    expect(result.brief.length).toBeGreaterThan(0)
    expect(result.sources.length).toBeGreaterThan(0)
    expect(result.sources[0]?.url.startsWith('https://')).toBe(true)
  })

  it('learn_reviewer aggregates reviewer trajectories into prompt-tightening proposals', async () => {
    const { events_considered, run_ids, proposals, per_agent } = await run_learn_reviewer()
    expect(run_ids).toHaveLength(3)
    expect(events_considered).toBeGreaterThan(0)
    expect(proposals).toHaveLength(1)
    expect(proposals[0]?.target).toBe('reviewer')
    expect(proposals[0]?.kind).toBe('prompt')
    expect(per_agent['reviewer']?.calls).toBe(3)
    expect(per_agent['reviewer']?.input_tokens).toBe(750)
    expect(per_agent['reviewer']?.output_tokens).toBe(270)
  })

  it('newsroom suspends at the editor gate and, once approved, renders the signed-off article with its cost line', async () => {
    expect(await run_newsroom()).toMatch(
      /^# The Topology Is the File\n\nThe topology is the file\.\n\n\(fact-checked; editor: ship it; headline cost: \d+ tokens\)\n$/,
    )
  })

  it('release_notes renders the headline, the highlights, and a tally of commit types', async () => {
    expect(await run_release_notes()).toBe(
      [
        '# Composable chains and a live viewer',
        '',
        '- Flows can now be written as a single typed chain of named steps.',
        '- The live viewer shows the span tree of a running flow.',
        '- Aborting a run now cleans up CLI subprocesses reliably.',
        '',
        '## In this release (5 commits)',
        '',
        '- feat: 2',
        '- chore: 1',
        '- fix: 1',
        '- docs: 1',
        '',
      ].join('\n'),
    )
  })

  it('release_notes_direct calls the writer for a feature release and skips it for a maintenance one', async () => {
    const feature = 'bc46bb3 feat(core): add chain and ctx.call primitives\na22f521 fix(engine): dispose on abort\n'
    const chores = 'bfaf23d chore(gitignore): ignore scratch\nd20c771 docs(contributing): clarify the baseline\n'
    expect(await run_release_notes_direct(feature)).toBe(
      [
        '# Composable chains, safer aborts',
        '',
        '- A whole flow can be plain code with ctx.call at the model boundary.',
        '- Aborting a run now cleans up CLI subprocesses reliably.',
        '',
        '## In this release (2 commits)',
        '',
        '- feat: 1',
        '- fix: 1',
        '',
      ].join('\n'),
    )
    expect(await run_release_notes_direct(chores)).toBe(
      '# Maintenance release\n\nNo user-facing changes in these 2 commits.\n\n- chore: 1\n- docs: 1\n',
    )
  })

  it('improve walks to the target and stops on a plateau after two flat rounds', async () => {
    const result = await run_improve()
    expect(result.stopped_by).toBe('plateau')
    expect(result.rounds_used).toBe(9)
    expect(`value=${String(result.best.content)} score=${String(result.best.score)}`).toBe('value=7 score=0')
    expect(result.history.map((entry) => entry.winner.candidate.content)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 8])
  })

  it('bench_reviewer scores the three cases and finds no regression against the recorded baseline', async () => {
    vi.stubEnv('WRITE_BASELINE', '')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`bench_reviewer called process.exit(${String(code)})`)
    })
    try {
      await run_bench_reviewer()
      expect(log.mock.calls.slice(0, 5)).toEqual([
        ['flow:           ', 'reviewer'],
        ['cases:          ', 3],
        ['pass_rate:      ', '1.000'],
        ['mean scores:    ', { flagged_correctly: 1, severity_match: 1 }],
        ['total cost:     ', '$0.0000'],
      ])
      expect(log.mock.calls.at(-1)).toEqual(['\nno regressions vs baseline.'])
      expect(exit).not.toHaveBeenCalled()
    } finally {
      log.mockRestore()
      exit.mockRestore()
      vi.unstubAllEnvs()
    }
  })

  it('hitl_http answers 202 with a pending id, then resumes the run over HTTP with the decision', async () => {
    expect(await run_hitl_http()).toEqual({
      pending_status: 202,
      resumed_result: 'merged: PR body for "add rate limiting"',
    })
  })
})

it('recovers one comment or stops when the service cannot confirm it', async () => {
  expect(await recover_post('repeat')).toEqual({
    attempts: 2, comments: 1, outcome: { kind: 'done', run_id: 'review', output: 'comment-1' },
  })
  expect(await recover_post('uncertain')).toEqual({ attempts: 1, comments: 1, reconcile: true })
  await expect(recover_post('changed')).rejects.toThrow('content changed')
})
