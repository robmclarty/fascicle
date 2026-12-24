import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { client, ndJsonStream, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk'
import type { ClientCapabilities, ContentBlock, McpServer, SessionUpdate } from '@agentclientprotocol/sdk'
import { define_tool, model_step } from 'fascicle'
import { sequence, step } from '#core'
import type { CheckpointStore, RunContext, TrajectoryEvent, TrajectoryLogger } from '#core'
import { incomplete_generation_error } from '#engine'
import { mcp_client } from '#mcp'
import { make_loop_engine, make_stub_engine } from '#testing'
import { z } from 'zod'
import { acp_agent, acp_agent_with_drain } from '../acp_agent.js'
import * as barrel from '../index.js'
import { checkpoint_session_store } from '../checkpoint_session_store.js'
import { acp_send, acp_stop } from '../relay.js'
import { filesystem_session_store } from '../session_store.js'
import { to_session_updates } from '../to_session_updates.js'
import { connect_client, is_session_info, open_session, read_chat, read_turn, read_until } from '../test/connect_client.js'
import type {
  AcpAuth,
  AcpHistoryEntry,
  AcpSession,
  AcpSessionStore,
  AcpSessionSummary,
  AcpStoredSession,
  AcpTurn,
  ServeAcpConfig,
} from '../types.js'
import { workspace_tools } from '../workspace_tools.js'

// No server is spawned: a test that sends one says what connecting gives back.
vi.mock('#mcp', () => ({ mcp_client: vi.fn() }))

/** A model call that streams `content` as one text chunk and returns it. */
function reply_step(content = 'hello there', id = 'reply') {
  return model_step({ engine: make_stub_engine([{ prefix: '', content }]), model: 'stub-model', id })
}

function until_aborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true })
  })
}

function message(text: string): SessionUpdate {
  return { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
}

function thought(text: string): SessionUpdate {
  return { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } }
}

function is_message(update: SessionUpdate): boolean {
  return update.sessionUpdate === 'agent_message_chunk'
}

/** Record a model chunk the way model_call does, for a flow that streams after its model call. */
function stream_text(ctx: RunContext, text: string): void {
  ctx.trajectory.record({ kind: 'model_chunk', step_id: 'late', chunk: { kind: 'text', text, step_index: 0 } })
}

/**
 * A flow that streams `partial`, then waits for the turn's abort. It throws
 * the abort's reason unless `ignore_abort`, in which case it streams `late`
 * and finishes anyway.
 */
function stalled_reply(options: { ignore_abort?: boolean } = {}) {
  const seen = { aborted: false, finished: false }
  const flow = sequence([
    reply_step('partial'),
    step('stall', async (_: string, ctx) => {
      await until_aborted(ctx.abort)
      seen.aborted = true
      if (options.ignore_abort !== true) throw ctx.abort.reason
      stream_text(ctx, 'late')
      seen.finished = true
      return 'finished anyway'
    }),
  ])
  return { flow, seen }
}

/**
 * A flow over the turn that, on its first call, stalls until aborted (after
 * streaming `partial` when `reply_first`) and later reports the history it
 * was handed. It records why it was aborted, and with `ignore_abort` it
 * finishes anyway instead of throwing.
 */
function history_probe(options: { reply_first: boolean; ignore_abort?: boolean }) {
  const started = Promise.withResolvers<void>()
  const histories: AcpHistoryEntry[][] = []
  const reasons: string[] = []
  const flow = step('probe', async (turn: AcpTurn, ctx) => {
    histories.push(structuredClone([...turn.history]))
    if (histories.length > 1) return 'done'
    if (options.reply_first) stream_text(ctx, 'partial')
    started.resolve()
    await until_aborted(ctx.abort)
    reasons.push(ctx.abort.reason instanceof Error ? ctx.abort.reason.message : String(ctx.abort.reason))
    if (options.ignore_abort === true) return 'finished anyway'
    throw ctx.abort.reason
  })
  return { flow, started: started.promise, histories, reasons }
}

const card: SessionUpdate = {
  sessionUpdate: 'tool_call',
  toolCallId: 'card-1',
  title: 'Run the tests',
  kind: 'execute',
  status: 'pending',
}

const card_progress: SessionUpdate = { sessionUpdate: 'tool_call_update', toolCallId: 'card-1', status: 'completed' }

const picture: SessionUpdate = {
  sessionUpdate: 'agent_message_chunk',
  content: { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
}

/**
 * Run a turn whose flow sends `updates` in order, then a second turn, and
 * return what the client was sent for the first along with the reply text
 * the second turn's history holds for it.
 */
async function recorded_reply(
  updates: ReadonlyArray<SessionUpdate>,
): Promise<{ sent: ReadonlyArray<SessionUpdate>; recorded: string | undefined }> {
  const histories: AcpHistoryEntry[][] = []
  const app = await acp_agent({
    name: 'test-agent',
    flow: step('sender', (turn: AcpTurn, ctx) => {
      histories.push(structuredClone([...turn.history]))
      if (histories.length === 1) updates.forEach((_, index) => ctx.emit({ index }))
      return ''
    }),
    to_input: (turn) => turn,
    to_updates: (event) => {
      const update = event.kind === 'emit' ? updates[Number(event['index'])] : undefined
      return update === undefined ? [] : [update]
    },
  })
  const { session } = await open_session(app)
  await session.prompt('go')
  const first = await read_chat(session)
  await session.prompt('again')
  await read_chat(session)
  return { sent: first.updates, recorded: histories[1]?.[1]?.text }
}

const scratch_dirs: string[] = []

/** A fresh directory under the system's temp directory, removed after the suite. */
async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'fascicle-acp-agent-'))
  scratch_dirs.push(dir)
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(async () => {
  await Promise.all(scratch_dirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('acp_agent: initialize and sessions', () => {
  it('answers initialize with the protocol version, its name and version, and its capabilities', async () => {
    const app = await acp_agent({ name: 'test-agent', version: '1.2.3', flow: step('noop', () => '') })
    const { agent } = connect_client(app)
    const response = await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    expect(response).toEqual({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: 'test-agent', version: '1.2.3' },
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { embeddedContext: true },
        sessionCapabilities: { close: {}, additionalDirectories: {} },
      },
      authMethods: [],
    })
  })

  it('reports version 0.0.0 when the config names none', async () => {
    const app = await acp_agent({ name: 'test-agent', flow: step('noop', () => '') })
    const { agent } = connect_client(app)
    const response = await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION })
    expect(response.agentInfo).toEqual({ name: 'test-agent', version: '0.0.0' })
  })

  it('answers authenticate with an empty result', async () => {
    const app = await acp_agent({ name: 'test-agent', flow: step('noop', () => '') })
    const { agent } = connect_client(app)
    await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION })
    await expect(agent.request('authenticate', { methodId: 'none' })).resolves.toEqual({})
  })

  it('accepts mcpServers on session/new and ignores them', async () => {
    const app = await acp_agent({ name: 'test-agent', flow: reply_step() })
    const { session } = await open_session(app, {
      session: { mcpServers: [{ name: 'files', command: '/bin/mcp-files', args: [], env: [] }] },
    })
    await session.prompt('hi')
    expect(await read_chat(session)).toEqual({ updates: [message('hello there')], stop_reason: 'end_turn' })
  })

  it('builds a flow function once per session, handing it the session it serves', async () => {
    const built: AcpSession[] = []
    const app = await acp_agent({
      name: 'test-agent',
      flow: (session) => {
        built.push(session)
        return reply_step()
      },
    })
    const [a, b] = await Promise.all([scratch(), scratch()])
    const first = await open_session(app, { client_capabilities: { terminal: true }, session: { cwd: a } })
    await first.session.prompt('one')
    await first.session.prompt('two')
    const second = await first.agent.buildSession({ cwd: b, mcpServers: [] }).start()
    expect(built).toHaveLength(2)
    expect(built[0]).toMatchObject({ id: first.session.sessionId, cwd: a, client_capabilities: { terminal: true } })
    expect(built[1]).toMatchObject({ id: second.sessionId, cwd: b })
  })

  it('waits for a flow builder that returns a promise, and fails session/new when it rejects', async () => {
    let fail = false
    const app = await acp_agent({
      name: 'test-agent',
      flow: async (session: AcpSession) => {
        await new Promise((resolve) => setTimeout(resolve, 1))
        if (fail) throw new Error('the builder gave up')
        return step('echo', (text: string) => `${session.id}: ${text}`)
      },
    })
    const { agent, session } = await open_session(app)
    await session.prompt('hi')
    expect(await read_chat(session)).toEqual({ updates: [message(`${session.sessionId}: hi`)], stop_reason: 'end_turn' })
    fail = true
    await expect(agent.request('session/new', { cwd: tmpdir(), mcpServers: [] })).rejects.toThrow(
      'Internal error: the builder gave up',
    )
  })

  it("fails session/new with the builder's own message when building the flow throws", async () => {
    const app = await acp_agent({
      name: 'test-agent',
      flow: () => {
        throw new Error('no flow for this workspace')
      },
    })
    const { agent } = connect_client(app)
    await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION })
    const failure = agent.request('session/new', { cwd: tmpdir(), mcpServers: [] })
    await expect(failure).rejects.toBeInstanceOf(RequestError)
    await expect(failure).rejects.toThrow('Internal error: no flow for this workspace')
  })
})

describe('acp_agent: one connection per app', () => {
  const REFUSAL =
    'acp_agent: this app already serves a connection; build an app for each connection, as serve_acp does'

  it('refuses a second connection, and keeps serving the first', async () => {
    const app = await acp_agent({ name: 'test-agent', flow: reply_step() })
    const first = await open_session(app)
    expect(() => connect_client(app)).toThrow(REFUSAL)
    await first.session.prompt('hi')
    expect(await read_chat(first.session)).toEqual({ updates: [message('hello there')], stop_reason: 'end_turn' })
  })

  // A second client that a server routes to a shared app reaches `initialize`
  // before any connect hook runs, so the handler is where it has to stop.
  it('refuses an initialize after the first, so the first client keeps its capabilities', async () => {
    const built: AcpSession[] = []
    const app = await acp_agent({
      name: 'test-agent',
      flow: (session) => {
        built.push(session)
        return reply_step()
      },
    })
    const first = await open_session(app, { client_capabilities: { terminal: true } })
    const again: unknown = await first.agent
      .request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
      .catch((caught: unknown) => caught)
    expect(again).toBeInstanceOf(RequestError)
    expect(again).toMatchObject({ code: -32600, message: `Invalid request: ${REFUSAL}` })
    await first.agent.buildSession({ cwd: tmpdir(), mcpServers: [] }).start()
    expect(built.map((session) => session.client_capabilities.terminal)).toEqual([true, true])
  })
})

describe('acp_agent: workspace roots', () => {
  const CWD_ALONE =
    'Invalid params: this agent works in cwd alone and takes no additional directories; send session/new without additionalDirectories'

  /** An agent whose flow builder records each session it's handed. */
  async function recording_agent(options: { additional_directories?: boolean; workspace?: boolean } = {}) {
    const built: AcpSession[] = []
    const app = await acp_agent({
      name: 'test-agent',
      additional_directories: options.additional_directories,
      workspace: options.workspace,
      flow: (session) => {
        built.push(session)
        return reply_step()
      },
    })
    const { agent } = connect_client(app)
    const initialized = await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION })
    return { agent, built, initialized }
  }

  it('advertises no additional directories when the config sets additional_directories to false', async () => {
    const { initialized } = await recording_agent({ additional_directories: false })
    expect(initialized).toStrictEqual({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: 'test-agent', version: '0.0.0' },
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { embeddedContext: true },
        sessionCapabilities: { close: {} },
      },
      authMethods: [],
    })
  })

  it('refuses a session/new that sends additional directories to an agent that works in cwd alone, and builds no flow', async () => {
    const cwd = await scratch()
    const shared = await scratch()
    const { agent, built } = await recording_agent({ additional_directories: false })
    await expect(
      agent.request('session/new', { cwd, additionalDirectories: [shared], mcpServers: [] }),
    ).rejects.toMatchObject({ code: -32602, message: CWD_ALONE, data: { additionalDirectories: [shared] } })
    expect(built).toEqual([])
  })

  it('refuses additional directories before the roots resolve, so one that does not exist gets the same refusal', async () => {
    const cwd = await scratch()
    const missing = join(cwd, 'gone')
    const { agent } = await recording_agent({ additional_directories: false })
    const failure: unknown = await agent
      .request('session/new', { cwd, additionalDirectories: [missing], mcpServers: [] })
      .catch((caught: unknown) => caught)
    expect(failure).toBeInstanceOf(RequestError)
    expect(failure).toMatchObject({ code: -32602, message: CWD_ALONE })
    expect((failure as RequestError).data).toStrictEqual({ additionalDirectories: [missing] })
  })

  it('starts a session on cwd alone in an agent that works in cwd alone, with an empty list or none', async () => {
    const [a, b] = await Promise.all([scratch(), scratch()])
    const { agent, built } = await recording_agent({ additional_directories: false })
    await agent.request('session/new', { cwd: a, additionalDirectories: [], mcpServers: [] })
    await agent.request('session/new', { cwd: b, mcpServers: [] })
    expect(built.map((session) => [session.additional_directories, session.roots])).toEqual([
      [[], [await realpath(a)]],
      [[], [await realpath(b)]],
    ])
  })

  it('hands the flow the roots as the client sent them and as real paths, a cwd behind a symlink included', async () => {
    const base = await scratch()
    await Promise.all([mkdir(join(base, 'project')), mkdir(join(base, 'shared'))])
    await symlink(join(base, 'project'), join(base, 'via'))
    const { agent, built } = await recording_agent()
    await agent.request('session/new', {
      cwd: join(base, 'via'),
      additionalDirectories: [join(base, 'shared')],
      mcpServers: [],
    })
    // tmpdir() itself sits behind a symlink on macOS, so the real roots differ from base twice over.
    const real_base = await realpath(base)
    expect(built).toEqual([
      expect.objectContaining({
        cwd: join(base, 'via'),
        additional_directories: [join(base, 'shared')],
        roots: [join(real_base, 'project'), join(real_base, 'shared')],
      }),
    ])
  })

  it('gives a session with no additional directories its cwd alone as a root', async () => {
    const cwd = await scratch()
    const { agent, built } = await recording_agent()
    await agent.request('session/new', { cwd, mcpServers: [] })
    expect(built[0]?.additional_directories).toEqual([])
    expect(built[0]?.roots).toEqual([await realpath(cwd)])
  })

  it('fails session/new with invalid params naming a cwd that does not exist, and builds no flow', async () => {
    const missing = join(await scratch(), 'missing')
    const { agent, built } = await recording_agent()
    await expect(agent.request('session/new', { cwd: missing, mcpServers: [] })).rejects.toMatchObject({
      code: -32602,
      message: `Invalid params: the workspace root ${missing} can't be opened (ENOENT); send session/new with a directory that exists`,
      data: { cwd: missing, additionalDirectories: [] },
    })
    expect(built).toEqual([])
  })

  it('opens a session on a cwd that does not exist when the agent works on no files, with no roots', async () => {
    const missing = join(await scratch(), 'missing')
    const { agent, built } = await recording_agent({ workspace: false })
    await agent.request('session/new', { cwd: missing, mcpServers: [] })
    expect(built).toEqual([expect.objectContaining({ cwd: missing, roots: [] })])
  })

  it('advertises no additional directories when the config sets workspace to false', async () => {
    const { initialized } = await recording_agent({ workspace: false })
    expect(initialized).toMatchObject({ agentCapabilities: { sessionCapabilities: { close: {} } } })
    expect(initialized).not.toHaveProperty('agentCapabilities.sessionCapabilities.additionalDirectories')
  })

  it('refuses a session/new that sends additional directories to an agent that works on no files, and builds no flow', async () => {
    const shared = join(await scratch(), 'missing')
    const { agent, built } = await recording_agent({ workspace: false })
    await expect(
      agent.request('session/new', { cwd: await scratch(), additionalDirectories: [shared], mcpServers: [] }),
    ).rejects.toMatchObject({
      code: -32602,
      message:
        'Invalid params: this agent works on no files and takes no additional directories; send session/new without additionalDirectories',
      data: { additionalDirectories: [shared] },
    })
    expect(built).toEqual([])
  })

  it('refuses a relative cwd from an agent that works on no files, and builds no flow', async () => {
    const { agent, built } = await recording_agent({ workspace: false })
    await expect(agent.request('session/new', { cwd: 'project', mcpServers: [] })).rejects.toMatchObject({
      code: -32602,
      message: 'Invalid params: the workspace root project is a relative path; send session/new with absolute paths',
      data: { cwd: 'project' },
    })
    expect(built).toEqual([])
  })

  it('fails session/new naming an additional directory that does not exist', async () => {
    const cwd = await scratch()
    const missing = join(cwd, 'gone')
    const { agent } = await recording_agent()
    await expect(
      agent.request('session/new', { cwd, additionalDirectories: [missing], mcpServers: [] }),
    ).rejects.toMatchObject({
      message: `Invalid params: the workspace root ${missing} can't be opened (ENOENT); send session/new with a directory that exists`,
      data: { cwd, additionalDirectories: [missing] },
    })
  })

  it('refuses a relative root, which would resolve against wherever the agent was launched', async () => {
    const { agent } = await recording_agent()
    await expect(agent.request('session/new', { cwd: 'src', mcpServers: [] })).rejects.toMatchObject({
      message: 'Invalid params: the workspace root src is a relative path; send session/new with absolute paths',
    })
  })

  it('refuses a file as a root', async () => {
    const file = join(await scratch(), 'notes.txt')
    await writeFile(file, 'not a directory')
    const { agent } = await recording_agent()
    await expect(agent.request('session/new', { cwd: file, mcpServers: [] })).rejects.toMatchObject({
      message: `Invalid params: the workspace root ${file} is a file; send session/new with a directory`,
    })
  })
})

describe('acp_agent: prompt turns', () => {
  it("ends the turn with the model's streamed text and sends no second message", async () => {
    const app = await acp_agent({ name: 'test-agent', flow: reply_step('hello there') })
    const { session } = await open_session(app)
    await expect(session.prompt('hi')).resolves.toEqual({ stopReason: 'end_turn' })
    expect(await read_chat(session)).toEqual({ updates: [message('hello there')], stop_reason: 'end_turn' })
  })

  it("sends to_text's text when the flow streamed no message", async () => {
    const app = await acp_agent({
      name: 'test-agent',
      flow: step('answer', () => ({ answer: 42 })),
      to_text: (output) => `the answer is ${output.answer}`,
    })
    const { session } = await open_session(app)
    await session.prompt('what is it?')
    expect(await read_chat(session)).toEqual({ updates: [message('the answer is 42')], stop_reason: 'end_turn' })
  })

  it.each<[string, unknown, string]>([
    ['a string as-is', 'plain words', 'plain words'],
    ['an object as JSON', { a: 1, b: ['x'] }, '{"a":1,"b":["x"]}'],
  ])('sends %s by default', async (_, output, expected) => {
    const app = await acp_agent({ name: 'test-agent', flow: step('out', () => output) })
    const { session } = await open_session(app)
    await session.prompt('go')
    expect(await read_chat(session)).toEqual({ updates: [message(expected)], stop_reason: 'end_turn' })
  })

  it('sends the to_text message after a flow whose text all routes to thought', async () => {
    const app = await acp_agent({ name: 'test-agent', flow: reply_step('draft'), stream: () => 'thought' })
    const { session } = await open_session(app)
    await session.prompt('think')
    expect(await read_chat(session)).toEqual({ updates: [thought('draft'), message('draft')], stop_reason: 'end_turn' })
  })

  it('routes model text by step_id through stream', async () => {
    const routed: string[] = []
    const app = await acp_agent({
      name: 'test-agent',
      flow: sequence([reply_step('draft', 'draft'), reply_step('final', 'final')]),
      stream: (step_id) => {
        routed.push(step_id)
        return step_id === 'draft' ? 'none' : 'message'
      },
    })
    const { session } = await open_session(app)
    await session.prompt('write')
    expect(await read_chat(session)).toEqual({ updates: [message('final')], stop_reason: 'end_turn' })
    expect(routed).toEqual(['draft', 'final'])
  })

  it('sends no message for a flow that returns nothing', async () => {
    const app = await acp_agent({ name: 'test-agent', flow: step('quiet', () => undefined) })
    const { session } = await open_session(app)
    await session.prompt('hush')
    expect(await read_chat(session)).toEqual({ updates: [], stop_reason: 'end_turn' })
  })

  it('counts a message from a custom to_updates as the reply', async () => {
    const app = await acp_agent({
      name: 'test-agent',
      flow: step('emitter', (_: string, ctx) => {
        ctx.emit({ say: 'from an emit' })
        return 'the output'
      }),
      to_updates: (event) => (event.kind === 'emit' ? [message(String(event['say']))] : []),
    })
    const { session } = await open_session(app)
    await session.prompt('go')
    expect(await read_chat(session)).toEqual({ updates: [message('from an emit')], stop_reason: 'end_turn' })
  })

  it('counts a message without text as a reply that adds no history', async () => {
    const image: SessionUpdate = {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
    }
    const histories: AcpHistoryEntry[][] = []
    const app = await acp_agent({
      name: 'test-agent',
      flow: step('pictures', (turn: AcpTurn, ctx) => {
        histories.push([...turn.history])
        ctx.emit({ picture: true })
        return 'the output'
      }),
      to_input: (turn) => turn,
      to_updates: (event) => (event.kind === 'emit' ? [image] : []),
    })
    const { session } = await open_session(app)
    await session.prompt('draw')
    expect(await read_chat(session)).toEqual({ updates: [image], stop_reason: 'end_turn' })
    await session.prompt('again')
    await read_chat(session)
    expect(histories[1]).toEqual([{ role: 'user', text: 'draw' }])
  })

  it('records the reply text after a tool card on a blank line, and sends the client the same updates', async () => {
    const updates = [message('Running the tests.'), card, card_progress, message('All pass.')]
    const { sent, recorded } = await recorded_reply(updates)
    expect(sent).toEqual(updates)
    expect(recorded).toBe('Running the tests.\n\nAll pass.')
  })

  it('records chunks with no card between them joined', async () => {
    const { recorded } = await recorded_reply([message('one '), message('two')])
    expect(recorded).toBe('one two')
  })

  it.each([
    ['a card before any reply text adds no leading gap', [card, message('hi')], 'hi'],
    ['a card with no text after it adds no trailing gap', [message('a'), card], 'a'],
    ['cards in a row add one gap', [message('a'), card, card, message('b')], 'a\n\nb'],
    ['every run after a card starts on its own line', [message('a'), card, message('b'), card, message('c')], 'a\n\nb\n\nc'],
    ['a card update without a new card adds no gap', [message('a'), card_progress, message('b')], 'ab'],
    ['an empty chunk after a card adds no trailing gap', [message('a'), card, message('')], 'a'],
    ['a picture leaves the gap for the next text', [message('a'), card, picture, message('b')], 'a\n\nb'],
  ] as const)('%s', async (_name, updates, expected) => {
    const { recorded } = await recorded_reply(updates)
    expect(recorded).toBe(expected)
  })

  it('hands the flow its turn: the session id, the cwd, the text, and the raw prompt', async () => {
    const turns: AcpTurn[] = []
    const app = await acp_agent({
      name: 'test-agent',
      flow: step('capture', (turn: AcpTurn) => {
        turns.push(turn)
        return 'ok'
      }),
      to_input: (turn) => turn,
    })
    const cwd = await scratch()
    const { session } = await open_session(app, { session: { cwd } })
    const prompt: ContentBlock[] = [
      { type: 'text', text: 'one ' },
      { type: 'text', text: 'two' },
    ]
    await session.prompt(prompt)
    expect(turns[0]).toEqual({ session_id: session.sessionId, cwd, text: 'one two', prompt, history: [] })
  })

  it('writes a resource link as its URI and inlines an embedded resource after the prompt', async () => {
    const texts: string[] = []
    const app = await acp_agent({
      name: 'test-agent',
      flow: step('capture', (text: string) => {
        texts.push(text)
        return 'ok'
      }),
    })
    const { session } = await open_session(app)
    await session.prompt([
      { type: 'text', text: 'compare ' },
      { type: 'resource_link', uri: 'file:///workspace/a.ts', name: 'a.ts' },
      { type: 'text', text: ' with ' },
      { type: 'resource', resource: { uri: 'file:///workspace/b.ts', text: 'export const b = 1' } },
      { type: 'text', text: ' and ' },
      { type: 'resource', resource: { uri: 'file:///workspace/logo.png', blob: 'iVBORw0KGgo=' } },
      { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
    ])
    expect(texts[0]).toBe(
      'compare file:///workspace/a.ts with file:///workspace/b.ts and file:///workspace/logo.png\n\n' +
        '<context ref="file:///workspace/b.ts">\nexport const b = 1\n</context>',
    )
  })

  it('hands each turn a copy of the history, holding what the client was sent', async () => {
    const histories: AcpHistoryEntry[][] = []
    const config: ServeAcpConfig<AcpTurn, string> = {
      name: 'test-agent',
      flow: step('echo', (turn: AcpTurn) => {
        histories.push(structuredClone([...turn.history]))
        // A flow that writes to its copy must not reach the session's history.
        const copy = turn.history as AcpHistoryEntry[]
        copy.push({ role: 'user', text: 'smuggled' })
        return `reply ${histories.length}`
      }),
      to_input: (turn) => turn,
    }
    const app = await acp_agent(config)
    const { session } = await open_session(app)
    await session.prompt('one')
    await session.prompt('two')
    expect(histories).toEqual([
      [],
      [
        { role: 'user', text: 'one' },
        { role: 'agent', text: 'reply 1' },
      ],
    ])
  })

  it("fails the prompt with the flow's own message, and leaves the failed turn out of the history", async () => {
    let calls = 0
    const histories: AcpHistoryEntry[][] = []
    const app = await acp_agent({
      name: 'test-agent',
      flow: step('flaky', (turn: AcpTurn) => {
        calls += 1
        histories.push([...turn.history])
        if (calls === 1) throw new Error('the model provider is down')
        return 'fine now'
      }),
      to_input: (turn) => turn,
    })
    const { session } = await open_session(app)
    const failure = session.prompt('first')
    await expect(failure).rejects.toBeInstanceOf(RequestError)
    await expect(failure).rejects.toThrow('Internal error: the model provider is down')
    await session.prompt('second')
    expect(histories[1]).toEqual([])
  })

  it('names a thrown value that is not an Error', async () => {
    const app = await acp_agent({
      name: 'test-agent',
      flow: step('odd', () => {
        // oxlint-disable-next-line no-throw-literal
        throw 'a bare string'
      }),
    })
    const { session } = await open_session(app)
    await expect(session.prompt('go')).rejects.toThrow('Internal error: a bare string')
  })

  it('fails a prompt for an unknown session with -32002 and the id as its data', async () => {
    const app = await acp_agent({ name: 'test-agent', flow: reply_step() })
    const { agent } = connect_client(app)
    await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION })
    const failure = agent.request('session/prompt', { sessionId: 'nope', prompt: [{ type: 'text', text: 'hi' }] })
    await expect(failure).rejects.toMatchObject({ code: -32002, message: 'Resource not found', data: { sessionId: 'nope' } })
  })

  it('writes a warning to stderr when the run drops events the client fell behind on', async () => {
    const writes: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk))
      return true
    })
    const app = await acp_agent({
      name: 'test-agent',
      flow: step('flood', (_: string, ctx) => {
        for (let i = 0; i < 10_050; i += 1) ctx.emit({ i })
        return 'done'
      }),
    })
    const { session } = await open_session(app)
    await session.prompt('go')
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatch(/^fascicle\/acp: .* so \d+ run events were dropped and the reply is missing text/)
  })
})

/** A flow that records `events` on the run's trajectory, as a model call would, and returns `ok`. */
function recording(events: ReadonlyArray<TrajectoryEvent>) {
  return step('recording', (_: string, ctx) => {
    for (const event of events) ctx.trajectory.record(event)
    return 'ok'
  })
}

/** A `finish` chunk from the model call `step_id`, as model_call records one. */
function finish_event(finish_reason: string, step_id = 'm'): TrajectoryEvent {
  return {
    kind: 'model_chunk',
    step_id,
    chunk: { kind: 'finish', finish_reason, usage: { input_tokens: 1, output_tokens: 1 } },
  }
}

/** A `step_finish` chunk reporting a model turn's usage. */
function step_finish_event(input_tokens: number, output_tokens: number): TrajectoryEvent {
  return {
    kind: 'model_chunk',
    step_id: 'm',
    chunk: { kind: 'step_finish', step_index: 0, finish_reason: 'stop', usage: { input_tokens, output_tokens } },
  }
}

function title(text: string): SessionUpdate {
  return { sessionUpdate: 'session_info_update', title: text }
}

describe('acp_agent: stop reasons', () => {
  // The loop goes on past a truncated turn only on a call that has tools.
  const idle_tool = define_tool({ name: 'idle', description: 'Never called.', input_schema: z.object({}), execute: () => '' })

  it('answers max_turn_requests when the model call runs out of tool turns', async () => {
    const ping = define_tool({ name: 'ping', description: 'Ping.', input_schema: z.object({}), execute: () => 'pong' })
    const { engine } = make_loop_engine([[{ name: 'ping', input: {} }], [{ name: 'ping', input: {} }], 'never read'])
    const app = await acp_agent({ name: 'test-agent', flow: model_step({ engine, tools: [ping], max_steps: 1 }) })
    const { session } = await open_session(app)
    await expect(session.prompt('go')).resolves.toEqual({ stopReason: 'max_turn_requests' })
  })

  it.each<[string, string]>([
    ['length', 'max_tokens'],
    ['stop', 'end_turn'],
  ])('answers a turn whose model call finished with %s as %s', async (reason, expected) => {
    const app = await acp_agent({ name: 'test-agent', flow: recording([finish_event(reason)]) })
    const { session } = await open_session(app)
    await expect(session.prompt('go')).resolves.toEqual({ stopReason: expected })
  })

  it('goes on from a model turn cut off at its output limit with a step left, and ends the turn as its last one did', async () => {
    const { engine, requests } = make_loop_engine([{ text: 'cut off', finish_reason: 'length' }, 'and finished'])
    const app = await acp_agent({ name: 'test-agent', flow: model_step({ engine, tools: [idle_tool], truncated_turn_policy: 'continue', max_steps: 2 }) })
    const { session } = await open_session(app)
    await expect(session.prompt('go')).resolves.toEqual({ stopReason: 'end_turn' })
    expect(requests).toHaveLength(2)
  })

  it('answers max_tokens when the model turn cut off at its output limit was the last step', async () => {
    const { engine } = make_loop_engine([{ text: 'cut off', finish_reason: 'length' }, 'never read'])
    const app = await acp_agent({ name: 'test-agent', flow: model_step({ engine, tools: [idle_tool], truncated_turn_policy: 'continue', max_steps: 1 }) })
    const { session } = await open_session(app)
    await expect(session.prompt('go')).resolves.toEqual({ stopReason: 'max_tokens' })
  })

  it('answers max_turn_requests when a paused model turn was the last step', async () => {
    const { engine } = make_loop_engine([{ text: 'paused here', paused: true }, 'never read'])
    const app = await acp_agent({ name: 'test-agent', flow: model_step({ engine, max_steps: 1 }) })
    const { session } = await open_session(app)
    await expect(session.prompt('go')).resolves.toEqual({ stopReason: 'max_turn_requests' })
  })

  it('goes by the last model call that finished, so a later call that finished cleanly ends the turn', async () => {
    const app = await acp_agent({
      name: 'test-agent',
      flow: recording([finish_event('max_steps', 'draft'), finish_event('stop', 'final')]),
    })
    const { session } = await open_session(app)
    await expect(session.prompt('go')).resolves.toEqual({ stopReason: 'end_turn' })
  })

  it('answers refusal when the provider filtered the reply, and leaves the turn out of the history', async () => {
    const histories: AcpHistoryEntry[][] = []
    const app = await acp_agent({
      name: 'test-agent',
      flow: step('probe', (turn: AcpTurn, ctx) => {
        histories.push(structuredClone([...turn.history]))
        if (histories.length === 1) ctx.trajectory.record(finish_event('content_filter'))
        return 'reply'
      }),
      to_input: (turn) => turn,
    })
    const { session } = await open_session(app)
    await expect(session.prompt('forbidden')).resolves.toEqual({ stopReason: 'refusal' })
    await session.prompt('fine')
    expect(histories[1]).toEqual([])
  })
})

describe('acp_agent: a schema call that ended early', () => {
  it.each<['length' | 'max_steps' | 'content_filter', string]>([
    ['length', 'max_tokens'],
    ['max_steps', 'max_turn_requests'],
    ['content_filter', 'refusal'],
  ])('answers a flow that threw incomplete_generation_error with %s as %s', async (reason, expected) => {
    const app = await acp_agent({
      name: 'test-agent',
      flow: step('schema_call', (_: string) => {
        throw new incomplete_generation_error(reason, '{"half":')
      }),
    })
    const { session } = await open_session(app)
    await expect(session.prompt('go')).resolves.toEqual({ stopReason: expected })
  })

  it('still fails the request for one that finished with stop, and for any other error of that shape', async () => {
    let thrown: unknown = new incomplete_generation_error('stop', '')
    const app = await acp_agent({
      name: 'test-agent',
      flow: step('schema_call', (_: string) => {
        throw thrown
      }),
    })
    const { session } = await open_session(app)
    await expect(session.prompt('go')).rejects.toThrow(
      "Internal error: generation finished with 'stop' before a schema-validated response was produced",
    )
    thrown = Object.assign(new Error('some other failure'), { kind: 'provider_error', finish_reason: 'length' })
    await expect(session.prompt('go')).rejects.toThrow('Internal error: some other failure')
    thrown = Object.assign(new Error('no reason on it'), { kind: 'incomplete_generation_error' })
    await expect(session.prompt('go')).rejects.toThrow('Internal error: no reason on it')
  })

  it('keeps a turn that ran out of tokens in the history, and leaves a filtered one out', async () => {
    const histories: AcpHistoryEntry[][] = []
    const reasons: Array<'length' | 'content_filter'> = ['length', 'content_filter']
    const app = await acp_agent({
      name: 'test-agent',
      flow: step('schema_call', (turn: AcpTurn) => {
        histories.push(structuredClone([...turn.history]))
        const reason = reasons.shift()
        if (reason !== undefined) throw new incomplete_generation_error(reason, '')
        return 'ok'
      }),
      to_input: (turn) => turn,
    })
    const { session } = await open_session(app)
    await session.prompt('cut short')
    await session.prompt('filtered')
    await session.prompt('fine')
    expect(histories[2]).toEqual([{ role: 'user', text: 'cut short' }])
  })

  it('answers cancelled for one thrown after the cancel', async () => {
    const started = Promise.withResolvers<void>()
    const app = await acp_agent({
      name: 'test-agent',
      flow: step('schema_call', async (_: string, ctx) => {
        started.resolve()
        await until_aborted(ctx.abort)
        throw new incomplete_generation_error('length', '')
      }),
    })
    const { agent, session } = await open_session(app)
    const turn = session.prompt('go')
    await started.promise
    await agent.notify('session/cancel', { sessionId: session.sessionId })
    await expect(turn).resolves.toEqual({ stopReason: 'cancelled' })
  })
})

describe('acp_agent: usage', () => {
  it('sends a usage_update after each model turn against the context window, with the cost once priced', async () => {
    const app = await acp_agent({
      name: 'test-agent',
      flow: recording([step_finish_event(900, 100), { kind: 'cost', total_usd: 0.25 }]),
      context_window: 200_000,
    })
    const { session } = await open_session(app)
    await session.prompt('go')
    const first = await read_turn(session)
    expect(first.updates.filter((update) => update.sessionUpdate === 'usage_update')).toEqual([
      { sessionUpdate: 'usage_update', used: 1000, size: 200_000 },
      { sessionUpdate: 'usage_update', used: 1000, size: 200_000, cost: { amount: 0.25, currency: 'USD' } },
    ])
    await session.prompt('again')
    const second = await read_turn(session)
    expect(second.updates.findLast((update) => update.sessionUpdate === 'usage_update')).toEqual({
      sessionUpdate: 'usage_update',
      used: 1000,
      size: 200_000,
      cost: { amount: 0.5, currency: 'USD' },
    })
  })

  it('sends no usage_update when the config names no context window', async () => {
    const app = await acp_agent({
      name: 'test-agent',
      flow: recording([step_finish_event(900, 100), { kind: 'cost', total_usd: 0.25 }]),
    })
    const { session } = await open_session(app)
    await session.prompt('go')
    expect(await read_turn(session)).toEqual({ updates: [title('go'), message('ok')], stop_reason: 'end_turn' })
  })

  it("reports a real model call's usage", async () => {
    const { engine } = make_loop_engine(['hello'], { usage: { input_tokens: 70, output_tokens: 30 } })
    const app = await acp_agent({ name: 'test-agent', flow: model_step({ engine }), context_window: 1000 })
    const { session } = await open_session(app)
    await session.prompt('go')
    const { updates } = await read_turn(session)
    expect(updates).toContainEqual({ sessionUpdate: 'usage_update', used: 100, size: 1000 })
  })
})

describe('acp_agent: titles', () => {
  it("titles the session from its first turn's first line, before the reply, and only once", async () => {
    const app = await acp_agent({ name: 'test-agent', flow: reply_step('hi') })
    const { session } = await open_session(app)
    await session.prompt('\n  fix the   failing test\nin src/core')
    expect(await read_turn(session)).toEqual({
      updates: [title('fix the failing test'), message('hi')],
      stop_reason: 'end_turn',
    })
    await session.prompt('and another')
    expect(await read_turn(session)).toEqual({ updates: [message('hi')], stop_reason: 'end_turn' })
  })

  it('cuts a long first line to 60 characters', async () => {
    const app = await acp_agent({ name: 'test-agent', flow: reply_step('hi') })
    const { session } = await open_session(app)
    await session.prompt('word '.repeat(30))
    const { updates } = await read_turn(session)
    expect(updates[0]).toEqual(title(`${'word '.repeat(12).trimEnd()}…`))
  })

  it.each<[string, string, string]>([
    ['keeps a first line of exactly 60 characters whole', 'x'.repeat(60), 'x'.repeat(60)],
    ['cuts one of 61 to 59 and an ellipsis', 'x'.repeat(61), `${'x'.repeat(59)}…`],
    ['leaves no space before the ellipsis when the cut lands after one', `${'x'.repeat(58)} tail of the line`, `${'x'.repeat(58)}…`],
    ['skips a first line that holds only spaces', '   \nthe real first line', 'the real first line'],
  ])('%s', async (_, text, expected) => {
    const app = await acp_agent({ name: 'test-agent', flow: reply_step('hi') })
    const { session } = await open_session(app)
    await session.prompt(text)
    expect((await read_turn(session)).updates[0]).toEqual(title(expected))
  })

  it('leaves a session untitled when its first prompt is blank', async () => {
    const app = await acp_agent({ name: 'test-agent', flow: reply_step('hi') })
    const { session } = await open_session(app)
    await session.prompt('  \n ')
    expect(await read_turn(session)).toEqual({ updates: [message('hi')], stop_reason: 'end_turn' })
  })

  it("takes the title from to_title, which sees the turn, and sends none for an empty one", async () => {
    const seen: string[] = []
    const app = await acp_agent({
      name: 'test-agent',
      flow: reply_step('hi'),
      to_title: (turn) => {
        seen.push(turn.text)
        return seen.length === 1 ? 'Custom title' : ''
      },
    })
    const first = await open_session(app)
    await first.session.prompt('first')
    expect((await read_turn(first.session)).updates[0]).toEqual(title('Custom title'))
    const second = await first.agent.buildSession({ cwd: tmpdir(), mcpServers: [] }).start()
    await second.prompt('second')
    expect(await read_turn(second)).toEqual({ updates: [message('hi')], stop_reason: 'end_turn' })
    expect(seen).toEqual(['first', 'second'])
  })
})

describe('acp_agent: cancellation', () => {
  it('answers cancelled when the client cancels mid-reply, and sends nothing after', async () => {
    const { flow, seen } = stalled_reply()
    const app = await acp_agent({ name: 'test-agent', flow })
    const { agent, session } = await open_session(app)
    const response = session.prompt('go')
    expect((await read_until(session, is_message)).filter((update) => !is_session_info(update))).toEqual([message('partial')])
    await agent.notify('session/cancel', { sessionId: session.sessionId })
    await expect(response).resolves.toEqual({ stopReason: 'cancelled' })
    expect(await read_chat(session)).toEqual({ updates: [], stop_reason: 'cancelled' })
    expect(seen.aborted).toBe(true)
  })

  it('answers cancelled when the flow ignores the abort and finishes, sending none of what came after', async () => {
    const { flow, seen } = stalled_reply({ ignore_abort: true })
    const app = await acp_agent({ name: 'test-agent', flow })
    const { agent, session } = await open_session(app)
    const response = session.prompt('go')
    await read_until(session, is_message)
    await agent.notify('session/cancel', { sessionId: session.sessionId })
    await expect(response).resolves.toEqual({ stopReason: 'cancelled' })
    expect(await read_chat(session)).toEqual({ updates: [], stop_reason: 'cancelled' })
    expect(seen.finished).toBe(true)
  })

  it("records only the user's text, marked cancelled, for a turn cancelled before any reply", async () => {
    const { flow, started, histories, reasons } = history_probe({ reply_first: false })
    const app = await acp_agent({ name: 'test-agent', flow, to_input: (turn) => turn })
    const { agent, session } = await open_session(app)
    const response = session.prompt('first')
    await started
    await agent.notify('session/cancel', { sessionId: session.sessionId })
    await expect(response).resolves.toEqual({ stopReason: 'cancelled' })
    await session.prompt('second')
    expect(histories[1]).toEqual([{ role: 'user', text: 'first', cancelled: true }])
    expect(reasons).toEqual(['the ACP client cancelled the turn'])
  })

  it('sends no to_text message for a cancelled turn whose flow finished without a reply', async () => {
    const { flow, started, histories } = history_probe({ reply_first: false, ignore_abort: true })
    const app = await acp_agent({ name: 'test-agent', flow, to_input: (turn) => turn })
    const { agent, session } = await open_session(app)
    const response = session.prompt('first')
    await started
    await agent.notify('session/cancel', { sessionId: session.sessionId })
    await expect(response).resolves.toEqual({ stopReason: 'cancelled' })
    expect(await read_chat(session)).toEqual({ updates: [], stop_reason: 'cancelled' })
    await session.prompt('second')
    expect(histories[1]).toEqual([{ role: 'user', text: 'first', cancelled: true }])
  })

  it('answers cancelled when something fails after the cancel', async () => {
    const flow = sequence([
      reply_step('partial'),
      step('stall', async (_: string, ctx) => {
        await until_aborted(ctx.abort)
        ctx.emit({ late: true })
        throw ctx.abort.reason
      }),
    ])
    const app = await acp_agent({
      name: 'test-agent',
      flow,
      to_updates: (event, state) => {
        if (event.kind === 'emit') throw new Error('could not map the late emit')
        return to_session_updates(event, state)
      },
    })
    const { agent, session } = await open_session(app)
    const response = session.prompt('go')
    await read_until(session, is_message)
    await agent.notify('session/cancel', { sessionId: session.sessionId })
    await expect(response).resolves.toEqual({ stopReason: 'cancelled' })
  })

  it("records the user's text and the reply already sent, marked cancelled, for a turn cancelled mid-reply", async () => {
    const { flow, histories } = history_probe({ reply_first: true })
    const app = await acp_agent({ name: 'test-agent', flow, to_input: (turn) => turn })
    const { agent, session } = await open_session(app)
    const response = session.prompt('first')
    await read_until(session, is_message)
    await agent.notify('session/cancel', { sessionId: session.sessionId })
    await expect(response).resolves.toEqual({ stopReason: 'cancelled' })
    await session.prompt('second')
    expect(histories[1]).toEqual([
      { role: 'user', text: 'first' },
      { role: 'agent', text: 'partial', cancelled: true },
    ])
  })

  it('answers cancelled when the client cancels the request itself', async () => {
    const { flow, seen } = stalled_reply()
    const app = await acp_agent({ name: 'test-agent', flow })
    const { session } = await open_session(app)
    const cancel_request = new AbortController()
    const response = session.prompt('go', { cancellationSignal: cancel_request.signal })
    await read_until(session, is_message)
    cancel_request.abort()
    await expect(response).resolves.toEqual({ stopReason: 'cancelled' })
    expect(seen.aborted).toBe(true)
  })

  it("answers cancelled when the config's abort fires", async () => {
    const { flow, seen } = stalled_reply()
    const shutdown = new AbortController()
    const app = await acp_agent({ name: 'test-agent', flow, abort: shutdown.signal })
    const { session } = await open_session(app)
    const response = session.prompt('go')
    await read_until(session, is_message)
    shutdown.abort()
    await expect(response).resolves.toEqual({ stopReason: 'cancelled' })
    expect(seen.aborted).toBe(true)
  })

  it('cancels the turn in flight when a new prompt arrives, and the new turn sees it in its history', async () => {
    const { flow, histories, reasons } = history_probe({ reply_first: true })
    const app = await acp_agent({ name: 'test-agent', flow, to_input: (turn) => turn })
    const { agent, session } = await open_session(app)
    const first = session.prompt('first')
    await read_until(session, is_message)
    const second = session.prompt('second')
    await expect(first).resolves.toEqual({ stopReason: 'cancelled' })
    await expect(second).resolves.toEqual({ stopReason: 'end_turn' })
    expect(histories[1]).toEqual([
      { role: 'user', text: 'first' },
      { role: 'agent', text: 'partial', cancelled: true },
    ])
    expect(reasons).toEqual(['a new prompt replaced the turn'])
    // A cancel now targets the second turn, which has already finished.
    await agent.notify('session/cancel', { sessionId: session.sessionId })
  })

  it('leaves other sessions running when one is cancelled, and ignores a session with nothing to cancel', async () => {
    const errors = vi.spyOn(console, 'error')
    const { flow } = stalled_reply()
    const app = await acp_agent({ name: 'test-agent', flow })
    const { agent, session } = await open_session(app)
    const other = await agent.buildSession({ cwd: tmpdir(), mcpServers: [] }).start()
    const idle = await agent.buildSession({ cwd: tmpdir(), mcpServers: [] }).start()
    const first = session.prompt('go')
    const second = other.prompt('go')
    await read_until(session, is_message)
    await read_until(other, is_message)
    await agent.notify('session/cancel', { sessionId: 'nope' })
    await agent.notify('session/cancel', { sessionId: idle.sessionId })
    await agent.notify('session/cancel', { sessionId: other.sessionId })
    await expect(second).resolves.toEqual({ stopReason: 'cancelled' })
    await agent.notify('session/cancel', { sessionId: session.sessionId })
    await expect(first).resolves.toEqual({ stopReason: 'cancelled' })
    expect(errors).not.toHaveBeenCalled()
  })
})

describe('acp_agent: failures mid-turn', () => {
  it('aborts the run, with no unhandled rejection, when a send fails mid-turn', async () => {
    const unhandled: unknown[] = []
    const on_unhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', on_unhandled)
    try {
      const go_on = Promise.withResolvers<void>()
      const aborted = Promise.withResolvers<void>()
      const flow = sequence([
        reply_step('partial'),
        step('more', async (_: string, ctx) => {
          await go_on.promise
          stream_text(ctx, 'more')
          await until_aborted(ctx.abort)
          aborted.resolve()
          throw ctx.abort.reason
        }),
      ])
      const app = await acp_agent({ name: 'test-agent', flow })
      const { session, client_connection, agent_connection } = await open_session(app)
      const response = session.prompt('go')
      await read_until(session, is_message)
      client_connection.close()
      await expect(response).rejects.toThrow()
      go_on.resolve()
      await aborted.promise
      await agent_connection.closed
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', on_unhandled)
    }
  })

  it("fails the turn with to_updates' error and aborts the run", async () => {
    const aborted = Promise.withResolvers<unknown>()
    const flow = step('waits', async (_: string, ctx) => {
      ctx.emit({ boom: true })
      await until_aborted(ctx.abort)
      aborted.resolve(ctx.abort.reason)
      throw ctx.abort.reason
    })
    const app = await acp_agent({
      name: 'test-agent',
      flow,
      to_updates: (event) => {
        if (event.kind === 'emit') throw new Error('could not map the emit')
        return []
      },
    })
    const { session } = await open_session(app)
    await expect(session.prompt('go')).rejects.toThrow('Internal error: could not map the emit')
    await expect(aborted.promise).resolves.toMatchObject({
      name: 'aborted_error',
      message: 'the prompt turn failed before its run finished',
    })
  })
})

describe('acp_agent: run options', () => {
  it("records every run event on the config's trajectory logger", async () => {
    const recorded: TrajectoryEvent[] = []
    const trajectory: TrajectoryLogger = {
      record: (event) => {
        recorded.push(event)
      },
      start_span: (name) => name,
      end_span: () => {},
    }
    const app = await acp_agent({ name: 'test-agent', flow: reply_step('logged'), trajectory })
    const { session } = await open_session(app)
    await session.prompt('go')
    expect(recorded.map((event) => event.kind)).toContain('model_chunk')
  })

  it('runs turns without installing process signal handlers', async () => {
    const before = process.listenerCount('SIGTERM')
    const during: number[] = []
    const app = await acp_agent({
      name: 'test-agent',
      flow: step('count', () => {
        during.push(process.listenerCount('SIGTERM'))
        return 'ok'
      }),
    })
    const { session } = await open_session(app)
    await session.prompt('go')
    expect(during).toEqual([before])
  })

  it('requires to_input unless the flow takes a string', () => {
    const turn_flow = step('turn', (turn: AcpTurn) => turn.text)
    // @ts-expect-error: a flow over AcpTurn has no default input
    const missing: ServeAcpConfig<AcpTurn, string> = { name: 'test-agent', flow: turn_flow }
    const given: ServeAcpConfig<AcpTurn, string> = { name: 'test-agent', flow: turn_flow, to_input: (turn) => turn }
    const text: ServeAcpConfig<string, string> = { name: 'test-agent', flow: step('text', (t: string) => t) }
    expect([missing, given, text].map((config) => config.name)).toEqual(['test-agent', 'test-agent', 'test-agent'])
  })

  it('serves a client app that handles its own requests', async () => {
    const app = await acp_agent({ name: 'test-agent', flow: reply_step('hi') })
    const { session } = await open_session(app, { client: client({ name: 'test-client' }) })
    await session.prompt('go')
    expect(await read_chat(session)).toEqual({ updates: [message('hi')], stop_reason: 'end_turn' })
  })
})

/**
 * A client that collects every `session/update` it's sent, for sessions it
 * didn't start with `buildSession`, as a loaded one is.
 */
function collecting_client() {
  const updates: Array<{ sessionId: string; update: SessionUpdate }> = []
  const client_app = client().onNotification('session/update', (ctx) => {
    updates.push({ sessionId: ctx.params.sessionId, update: ctx.params.update })
  })
  return { client_app, updates }
}

/** Connect a client to `app` and initialize it, collecting what it's sent. */
async function connect_collecting(app: Awaited<ReturnType<typeof acp_agent>>) {
  const { client_app, updates } = collecting_client()
  const { agent } = connect_client(app, client_app)
  const initialized = await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
  return { agent, updates, initialized }
}

/**
 * A flow over the turn that answers `reply <n>` and records the history
 * each turn was handed.
 */
function numbered_replies() {
  const histories: AcpHistoryEntry[][] = []
  const flow = step('numbered', (turn: AcpTurn) => {
    histories.push(structuredClone([...turn.history]))
    return `reply ${histories.length}`
  })
  return { flow, histories }
}

describe('acp_agent: stored sessions', () => {
  async function stored_agent(overrides: Partial<ServeAcpConfig<AcpTurn, string>> = {}) {
    const root_dir = await scratch()
    const { flow, histories } = numbered_replies()
    const make = () =>
      acp_agent({
        name: 'test-agent',
        flow,
        to_input: (turn) => turn,
        session_store: filesystem_session_store({ root_dir }),
        ...overrides,
      })
    return { make, histories, store: filesystem_session_store({ root_dir }) }
  }

  it('advertises load, list, resume, and delete when the config has a store that can delete', async () => {
    const { make } = await stored_agent()
    const { initialized } = await connect_collecting(await make())
    expect(initialized.agentCapabilities).toEqual({
      loadSession: true,
      promptCapabilities: { embeddedContext: true },
      sessionCapabilities: { close: {}, additionalDirectories: {}, list: {}, resume: {}, delete: {} },
    })
  })

  it('saves a session after each turn, with its history, title, mode, and usage', async () => {
    const { make, store } = await stored_agent({ context_window: 1000 })
    const app = await make()
    const { session } = await open_session(app)
    expect(await store.list()).toEqual([])
    await session.prompt('first')
    await read_turn(session)
    await session.prompt('second')
    await read_turn(session)
    expect(await store.load(session.sessionId)).toMatchObject({
      id: session.sessionId,
      cwd: tmpdir(),
      additional_directories: [],
      mode: 'manual',
      title: 'first',
      history: [
        { role: 'user', text: 'first' },
        { role: 'agent', text: 'reply 1' },
        { role: 'user', text: 'second' },
        { role: 'agent', text: 'reply 2' },
      ],
      usage: { context_tokens: 0, cost_usd: 0, priced: false },
    })
  })

  it('saves a mode switch once the session has a turn, and not before', async () => {
    const { make, store } = await stored_agent()
    const { agent, session } = await open_session(await make())
    await agent.request('session/set_mode', { sessionId: session.sessionId, modeId: 'auto' })
    expect(await store.list()).toEqual([])
    await session.prompt('go')
    await read_turn(session)
    await agent.request('session/set_config_option', { sessionId: session.sessionId, configId: 'mode', value: 'accept_edits' })
    expect(await store.load(session.sessionId)).toMatchObject({ mode: 'accept_edits' })
  })

  it('lists the stored sessions in a cwd, newest first, after the agent restarts', async () => {
    const { make } = await stored_agent()
    const [a, b] = await Promise.all([scratch(), scratch()])
    const before = await open_session(await make(), { session: { cwd: a } })
    await before.session.prompt('older')
    await read_turn(before.session)
    // updated_at counts in milliseconds, and two saves inside one of them list
    // in directory order, so the newer session waits for the clock to move on.
    await new Promise((resolve) => setTimeout(resolve, 5))
    const newer = await before.agent.buildSession({ cwd: a, additionalDirectories: [b], mcpServers: [] }).start()
    await newer.prompt('newer')
    await read_turn(newer)
    const elsewhere = await before.agent.buildSession({ cwd: b, mcpServers: [] }).start()
    await elsewhere.prompt('elsewhere')
    await read_turn(elsewhere)

    const { agent } = await connect_collecting(await make())
    const listed = await agent.request('session/list', { cwd: a })
    expect(listed.sessions.map((info) => ({ sessionId: info.sessionId, title: info.title, additionalDirectories: info.additionalDirectories }))).toEqual([
      { sessionId: newer.sessionId, title: 'newer', additionalDirectories: [b] },
      { sessionId: before.session.sessionId, title: 'older', additionalDirectories: undefined },
    ])
    expect(listed.sessions[0]?.cwd).toBe(a)
    expect(typeof listed.sessions[0]?.updatedAt).toBe('string')
    expect(await agent.request('session/list', {})).toMatchObject({ sessions: expect.arrayContaining([expect.anything()]) })
    expect((await agent.request('session/list', {})).sessions).toHaveLength(3)
  })

  it('loads a stored session after a restart: it replays the thread, names it, and picks up where it left off', async () => {
    const { make, histories } = await stored_agent({ context_window: 1000 })
    const first = await open_session(await make())
    await first.agent.request('session/set_mode', { sessionId: first.session.sessionId, modeId: 'accept_edits' })
    await first.session.prompt('fix the bug')
    await read_turn(first.session)

    const { agent, updates } = await connect_collecting(await make())
    const sessionId = first.session.sessionId
    const loaded = await agent.request('session/load', { sessionId, cwd: tmpdir(), mcpServers: [] })
    expect(loaded.modes?.currentModeId).toBe('accept_edits')
    expect(loaded.configOptions?.[0]).toMatchObject({ currentValue: 'accept_edits' })
    expect(updates).toEqual([
      { sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'fix the bug' } } },
      { sessionId, update: message('reply 1') },
      { sessionId, update: title('fix the bug') },
    ])
    await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'thanks' }] })
    expect(histories.at(-1)).toEqual([
      { role: 'user', text: 'fix the bug' },
      { role: 'agent', text: 'reply 1' },
    ])
    expect(updates.at(-1)).toEqual({ sessionId, update: message('reply 2') })
  })

  it("sends a loaded session's usage again when the config names a context window", async () => {
    const { agent, updates } = await connect_collecting(
      await acp_agent({
        name: 'test-agent',
        flow: step('noop', () => ''),
        context_window: 5000,
        session_store: {
          save: async () => {},
          load: async (id) => ({
            id,
            cwd: tmpdir(),
            additional_directories: [],
            mode: 'manual',
            title: '',
            updated_at: '2026-10-31T00:00:00.000Z',
            history: [],
            usage: { context_tokens: 1234, cost_usd: 0.5, priced: true },
          }),
          list: async () => [],
        },
      }),
    )
    await agent.request('session/load', { sessionId: 'stored', cwd: tmpdir(), mcpServers: [] })
    expect(updates).toEqual([
      {
        sessionId: 'stored',
        update: { sessionUpdate: 'usage_update', used: 1234, size: 5000, cost: { amount: 0.5, currency: 'USD' } },
      },
    ])
  })

  it('resumes a stored session without replaying the thread, and keeps its history', async () => {
    const { make, histories } = await stored_agent()
    const first = await open_session(await make())
    await first.session.prompt('remember this')
    await read_turn(first.session)

    const { agent, updates } = await connect_collecting(await make())
    const sessionId = first.session.sessionId
    const resumed = await agent.request('session/resume', { sessionId, cwd: tmpdir() })
    expect(resumed.modes?.currentModeId).toBe('manual')
    expect(updates).toEqual([{ sessionId, update: title('remember this') }])
    await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'what was it?' }] })
    expect(histories.at(-1)).toEqual([
      { role: 'user', text: 'remember this' },
      { role: 'agent', text: 'reply 1' },
    ])
  })

  it('replays a session this connection already holds, without building its flow again', async () => {
    const root_dir = await scratch()
    let built = 0
    const app = await acp_agent({
      name: 'test-agent',
      flow: () => {
        built += 1
        return step('echo', (text: string) => `echo: ${text}`)
      },
      session_store: filesystem_session_store({ root_dir }),
    })
    const { client_app, updates } = collecting_client()
    const { agent } = connect_client(app, client_app)
    await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION })
    const { sessionId } = await agent.request('session/new', { cwd: tmpdir(), mcpServers: [] })
    await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hi' }] })
    updates.length = 0
    await agent.request('session/load', { sessionId, cwd: tmpdir(), mcpServers: [] })
    expect(built).toBe(1)
    expect(updates.map(({ update }) => update.sessionUpdate)).toEqual([
      'user_message_chunk',
      'agent_message_chunk',
      'session_info_update',
    ])
  })

  it('refuses to load an unknown session, or one sent with another cwd', async () => {
    const { make } = await stored_agent()
    const first = await open_session(await make())
    await first.session.prompt('go')
    await read_turn(first.session)
    const { agent } = await connect_collecting(await make())
    const gone = { code: -32002, message: 'Resource not found', data: { sessionId: 'nope' } }
    await expect(agent.request('session/load', { sessionId: 'nope', cwd: tmpdir(), mcpServers: [] })).rejects.toMatchObject(gone)
    await expect(agent.request('session/resume', { sessionId: 'nope', cwd: tmpdir() })).rejects.toMatchObject(gone)
    const elsewhere = await scratch()
    await expect(
      agent.request('session/resume', { sessionId: first.session.sessionId, cwd: elsewhere }),
    ).rejects.toThrow(`session ${first.session.sessionId} started in ${tmpdir()}; send that cwd with session/resume`)
  })

  it('fails a load with the store’s own message when the stored file is broken', async () => {
    const root_dir = await scratch()
    await writeFile(join(root_dir, 'broken.json'), 'nope')
    const app = await acp_agent({ name: 'test-agent', flow: reply_step(), session_store: filesystem_session_store({ root_dir }) })
    const { agent } = await connect_collecting(app)
    await expect(agent.request('session/load', { sessionId: 'broken', cwd: tmpdir(), mcpServers: [] })).rejects.toThrow(
      "isn't a stored ACP session",
    )
  })

  it('answers method not found for load, resume, and list without a store', async () => {
    const app = await acp_agent({ name: 'test-agent', flow: reply_step() })
    const { agent, initialized } = await connect_collecting(app)
    expect(initialized.agentCapabilities?.loadSession).toBe(false)
    await expect(agent.request('session/load', { sessionId: 'x', cwd: tmpdir(), mcpServers: [] })).rejects.toThrow(
      'Method not found',
    )
    await expect(agent.request('session/resume', { sessionId: 'x', cwd: tmpdir() })).rejects.toThrow('Method not found')
    await expect(agent.request('session/list', {})).rejects.toThrow('Method not found')
  })

  it('reports a failed save on stderr and still ends the turn', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const app = await acp_agent({
      name: 'test-agent',
      flow: reply_step(),
      session_store: {
        save: async () => {
          throw new Error('disk full')
        },
        load: async () => undefined,
        list: async () => [],
      },
    })
    const { session } = await open_session(app)
    await expect(session.prompt('go')).resolves.toEqual({ stopReason: 'end_turn' })
    expect(stderr).toHaveBeenCalledWith(`fascicle/acp: couldn't save session ${session.sessionId}: disk full\n`)
  })
})

describe('acp_agent: closing sessions', () => {
  it('cancels the turn in flight and waits for its run to settle before it answers', async () => {
    const { flow, seen } = stalled_reply()
    const app = await acp_agent({ name: 'test-agent', flow })
    const { agent, session } = await open_session(app)
    const turn = session.prompt('go')
    await read_until(session, is_message)
    await expect(agent.request('session/close', { sessionId: session.sessionId })).resolves.toEqual({})
    expect(seen.aborted).toBe(true)
    await expect(turn).resolves.toEqual({ stopReason: 'cancelled' })
  })

  it('leaves a closed session in the store, where session/load finds it again', async () => {
    const root_dir = await scratch()
    const { flow } = numbered_replies()
    const app = await acp_agent({
      name: 'test-agent',
      flow,
      to_input: (turn: AcpTurn) => turn,
      session_store: filesystem_session_store({ root_dir }),
    })
    const { agent, session } = await open_session(app)
    await session.prompt('hello')
    await read_turn(session)
    await agent.request('session/close', { sessionId: session.sessionId })
    await expect(
      agent.request('session/load', { sessionId: session.sessionId, cwd: tmpdir(), mcpServers: [] }),
    ).resolves.toMatchObject({ modes: { currentModeId: 'manual' } })
  })
})

/**
 * Send raw JSON-RPC requests to an agent app and collect the response to
 * each, for an error the SDK's own client would turn into something else.
 */
async function raw_responses(
  app: Awaited<ReturnType<typeof acp_agent>>,
  requests: ReadonlyArray<{ method: string; params: unknown }>,
): Promise<Array<Record<string, unknown>>> {
  const client_to_agent = new TransformStream<Uint8Array, Uint8Array>()
  const agent_to_client = new TransformStream<Uint8Array, Uint8Array>()
  app.connect(ndJsonStream(agent_to_client.writable, client_to_agent.readable))
  const writer = client_to_agent.writable.getWriter()
  const reader = agent_to_client.readable.getReader()
  const decoder = new TextDecoder()
  const responses: Array<Record<string, unknown>> = []
  let buffered = ''
  for (const [index, request] of requests.entries()) {
    await writer.write(new TextEncoder().encode(`${JSON.stringify({ jsonrpc: '2.0', id: index, ...request })}\n`))
    while (responses.length <= index) {
      const { value, done } = await reader.read()
      if (done) throw new Error('the agent closed the stream')
      buffered += decoder.decode(value, { stream: true })
      const lines = buffered.split('\n')
      buffered = lines.pop() ?? ''
      for (const line of lines.filter((text) => text !== '')) {
        const parsed: Record<string, unknown> = JSON.parse(line)
        if ('id' in parsed && !('method' in parsed)) responses.push(parsed)
      }
    }
  }
  return responses
}

describe('acp_agent: a session the agent does not hold', () => {
  it('answers every request that names one with -32002 and the id, on the wire', async () => {
    const app = await acp_agent({
      name: 'test-agent',
      flow: reply_step(),
      session_store: filesystem_session_store({ root_dir: await scratch() }),
    })
    const sessionId = 'nope'
    const responses = await raw_responses(app, [
      { method: 'initialize', params: { protocolVersion: PROTOCOL_VERSION } },
      { method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'hi' }] } },
      { method: 'session/set_mode', params: { sessionId, modeId: 'auto' } },
      { method: 'session/set_config_option', params: { sessionId, configId: 'mode', value: 'auto' } },
      { method: 'session/close', params: { sessionId } },
      { method: 'session/load', params: { sessionId, cwd: tmpdir(), mcpServers: [] } },
      { method: 'session/resume', params: { sessionId, cwd: tmpdir() } },
    ])
    expect(responses.slice(1).map((response) => response['error'])).toEqual(
      Array.from({ length: 6 }, () => ({ code: -32002, message: 'Resource not found', data: { sessionId } })),
    )
  })
})

const card_done: SessionUpdate = { sessionUpdate: 'tool_call_update', toolCallId: 'card-1', status: 'completed' }

function user(text: string): SessionUpdate {
  return { sessionUpdate: 'user_message_chunk', content: { type: 'text', text } }
}

/**
 * A flow whose first turn streams text in pieces around a tool card, whose
 * second is refused, and whose third streams some text and waits to be
 * cancelled. Every later turn replies in one piece.
 */
function scripted_turns() {
  const histories: AcpHistoryEntry[][] = []
  const flow = step('scripted', async (turn: AcpTurn, ctx) => {
    histories.push(structuredClone([...turn.history]))
    if (histories.length === 1) {
      stream_text(ctx, 'look')
      stream_text(ctx, 'ing')
      ctx.emit({ card: 'open' })
      ctx.emit({ card: 'done' })
      stream_text(ctx, 'done')
      return ''
    }
    if (histories.length === 2) {
      ctx.trajectory.record(finish_event('content_filter'))
      return 'the refused reply'
    }
    if (histories.length === 3) {
      stream_text(ctx, 'partial')
      await until_aborted(ctx.abort)
      throw ctx.abort.reason
    }
    return `reply ${histories.length}`
  })
  const to_updates: ServeAcpConfig<AcpTurn, string>['to_updates'] = (event, state) => {
    if (event.kind !== 'emit') return to_session_updates(event, state)
    return [event['card'] === 'open' ? card : card_done]
  }
  return { flow, histories, to_updates }
}

/** Run the three scripted turns in a session of `app`, and return its id. */
async function run_scripted(app: Awaited<ReturnType<typeof acp_agent>>): Promise<string> {
  const { agent, session } = await open_session(app)
  await session.prompt('one')
  await read_turn(session)
  await expect(session.prompt('two')).resolves.toEqual({ stopReason: 'refusal' })
  await read_turn(session)
  const third = session.prompt('three')
  await read_until(session, (update) => is_message(update) && JSON.stringify(update).includes('partial'))
  await agent.notify('session/cancel', { sessionId: session.sessionId })
  await expect(third).resolves.toEqual({ stopReason: 'cancelled' })
  return session.sessionId
}

/**
 * A checkpoint store in memory that compares and sets, shared by every
 * agent built over it.
 */
function memory_checkpoint_store(): CheckpointStore & { readonly keys: () => string[] } {
  const values = new Map<string, { readonly text: string; readonly version: number }>()
  const read = (key: string): unknown => {
    const held = values.get(key)
    return held === undefined ? null : JSON.parse(held.text)
  }
  const write = (key: string, value: unknown): void => {
    values.set(key, { text: JSON.stringify(value), version: (values.get(key)?.version ?? 0) + 1 })
  }
  return {
    keys: () => [...values.keys()].toSorted(),
    get: async (key) => read(key),
    set: async (key, value) => write(key, value),
    delete: async (key) => {
      values.delete(key)
    },
    get_versioned: async (key) => {
      const held = values.get(key)
      return held === undefined ? undefined : { value: read(key), version: String(held.version) }
    },
    set_if: async (key, value, expected) => {
      const held = values.get(key)
      if ((held === undefined ? null : String(held.version)) !== expected) return false
      write(key, value)
      return true
    },
  }
}

describe('acp_agent: stored turns', () => {
  const expected_replay = [
    user('one'),
    message('looking'),
    card,
    card_done,
    message('done'),
    user('three'),
    message('partial'),
    title('one'),
  ]

  it.each<[string, () => Promise<ServeAcpConfig<AcpTurn, string>['session_store']>]>([
    ['filesystem_session_store', async () => filesystem_session_store({ root_dir: await scratch() })],
    ['checkpoint_session_store', async () => checkpoint_session_store(memory_checkpoint_store())],
  ])('replays a thread loaded from a %s as the client saw it, joined text and tool card included, without the refused turn', async (_, make_store) => {
    const session_store = await make_store()
    const { flow, histories, to_updates } = scripted_turns()
    const make = () => acp_agent({ name: 'test-agent', flow, to_input: (turn) => turn, to_updates, session_store })
    const sessionId = await run_scripted(await make())
    expect(await session_store?.load(sessionId)).toMatchObject({ turns: 2 })

    const { agent, updates } = await connect_collecting(await make())
    await agent.request('session/load', { sessionId, cwd: tmpdir(), mcpServers: [] })
    expect(updates.map(({ update }) => update)).toEqual(expected_replay)
    await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'four' }] })
    expect(histories.at(-1)).toEqual([
      { role: 'user', text: 'one' },
      { role: 'agent', text: 'looking\n\ndone' },
      { role: 'user', text: 'three' },
      { role: 'agent', text: 'partial', cancelled: true },
    ])
    expect(await session_store?.load(sessionId)).toMatchObject({ turns: 3 })
  })

  it('resumes the same session and replays nothing', async () => {
    const session_store = filesystem_session_store({ root_dir: await scratch() })
    const { flow, to_updates } = scripted_turns()
    const make = () => acp_agent({ name: 'test-agent', flow, to_input: (turn) => turn, to_updates, session_store })
    const sessionId = await run_scripted(await make())
    const { agent, updates } = await connect_collecting(await make())
    await agent.request('session/resume', { sessionId, cwd: tmpdir() })
    expect(updates.map(({ update }) => update)).toEqual([title('one')])
  })

  it('replays the turns of a session this connection holds, and leaves its running turn alone', async () => {
    const session_store = filesystem_session_store({ root_dir: await scratch() })
    const { flow, started, histories } = history_probe({ reply_first: true })
    const second = step('second', async (turn: AcpTurn, ctx) => (turn.history.length === 0 ? 'first reply' : ctx.call(flow, turn)))
    const app = await acp_agent({ name: 'test-agent', flow: second, to_input: (turn) => turn, session_store })
    const { client_app, updates } = collecting_client()
    const { agent } = connect_client(app, client_app)
    await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION })
    const { sessionId } = await agent.request('session/new', { cwd: tmpdir(), mcpServers: [] })
    await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'first' }] })
    const running = agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'second' }] })
    await started
    await vi.waitFor(() => {
      expect(updates.at(-1)?.update).toEqual(message('partial'))
    })
    updates.length = 0
    await agent.request('session/load', { sessionId, cwd: tmpdir(), mcpServers: [] })
    expect(updates.map(({ update }) => update)).toEqual([user('first'), message('first reply'), title('first')])
    expect(histories).toHaveLength(1)
    await agent.notify('session/cancel', { sessionId })
    await expect(running).resolves.toEqual({ stopReason: 'cancelled' })
  })

  it("replays the history's text for a session in a store that keeps no turns", async () => {
    const held = new Map<string, AcpStoredSession>()
    const session_store = {
      save: async (session: AcpStoredSession) => {
        held.set(session.id, session)
      },
      load: async (id: string) => held.get(id),
      list: async () => [...held.values()],
    }
    const { flow, to_updates } = scripted_turns()
    const make = () => acp_agent({ name: 'test-agent', flow, to_input: (turn) => turn, to_updates, session_store })
    const sessionId = await run_scripted(await make())
    expect(held.get(sessionId)).not.toHaveProperty('turns')
    const { agent, updates, initialized } = await connect_collecting(await make())
    expect(initialized.agentCapabilities?.sessionCapabilities).toEqual({ close: {}, additionalDirectories: {}, list: {}, resume: {} })
    await agent.request('session/load', { sessionId, cwd: tmpdir(), mcpServers: [] })
    expect(updates.map(({ update }) => update)).toEqual([
      user('one'),
      message('looking\n\ndone'),
      user('three'),
      message('partial'),
      title('one'),
    ])
  })

  it('goes on replaying the history of a session stored without turns, and starts keeping none for it', async () => {
    const root_dir = await scratch()
    const session_store = filesystem_session_store({ root_dir })
    await session_store.save({
      id: 'older',
      cwd: tmpdir(),
      additional_directories: [],
      mode: 'manual',
      title: 'An older thread',
      updated_at: '2026-10-31T00:00:00.000Z',
      history: [
        { role: 'user', text: 'from before' },
        { role: 'agent', text: 'kept as text' },
      ],
      usage: { context_tokens: 0, cost_usd: 0, priced: false },
    })
    const { flow } = numbered_replies()
    const make = () => acp_agent({ name: 'test-agent', flow, to_input: (turn: AcpTurn) => turn, session_store })
    const first = await connect_collecting(await make())
    await first.agent.request('session/load', { sessionId: 'older', cwd: tmpdir(), mcpServers: [] })
    await first.agent.request('session/prompt', { sessionId: 'older', prompt: [{ type: 'text', text: 'and now' }] })
    expect(await session_store.load('older')).not.toHaveProperty('turns')
    expect(await readdir(root_dir)).toEqual(['older.json'])
    const second = await connect_collecting(await make())
    await second.agent.request('session/load', { sessionId: 'older', cwd: tmpdir(), mcpServers: [] })
    expect(second.updates.map(({ update }) => update)).toEqual([
      user('from before'),
      message('kept as text'),
      user('and now'),
      message('reply 1'),
      title('An older thread'),
    ])
  })

  it("fails a load with the store's own message when its turns can't be read", async () => {
    const base = filesystem_session_store({ root_dir: await scratch() })
    const session_store = {
      ...base,
      load_turns: async () => {
        throw new Error('the disk went away')
      },
    }
    const { flow } = numbered_replies()
    const app = await acp_agent({ name: 'test-agent', flow, to_input: (turn: AcpTurn) => turn, session_store })
    const { agent, session } = await open_session(app)
    await session.prompt('go')
    await read_turn(session)
    await expect(agent.request('session/load', { sessionId: session.sessionId, cwd: tmpdir(), mcpServers: [] })).rejects.toThrow(
      'Internal error: the disk went away',
    )
  })

  it('lands two agents that share one checkpoint store in its index, each with its own session', async () => {
    const store = memory_checkpoint_store()
    const make = () =>
      acp_agent({
        name: 'test-agent',
        flow: numbered_replies().flow,
        to_input: (turn: AcpTurn) => turn,
        session_store: checkpoint_session_store(store),
      })
    const [agent_a, agent_b] = await Promise.all([make(), make()])
    const [a, b] = await Promise.all([open_session(agent_a), open_session(agent_b)])
    await Promise.all([a.session.prompt('from a'), b.session.prompt('from b')])
    const listed = await a.agent.request('session/list', {})
    expect(listed.sessions.map((info) => info.title ?? '').toSorted()).toEqual(['from a', 'from b'])
    expect(store.keys()).toEqual(
      [
        `acp/session/${a.session.sessionId}`,
        `acp/session/${a.session.sessionId}/turn/0`,
        `acp/session/${b.session.sessionId}`,
        `acp/session/${b.session.sessionId}/turn/0`,
        'acp/sessions',
      ].toSorted(),
    )
  })
})

describe('acp_agent: listing sessions a page at a time', () => {
  function listing_agent(count: number) {
    const summaries: AcpSessionSummary[] = Array.from({ length: count }, (_, index) => ({
      id: `s${index}`,
      cwd: tmpdir(),
      additional_directories: [],
      title: `thread ${index}`,
      updated_at: new Date(Date.UTC(2026, 9, 27, 0, 0, index)).toISOString(),
    }))
    return acp_agent({
      name: 'test-agent',
      flow: reply_step(),
      session_store: { save: async () => {}, load: async () => undefined, list: async () => summaries },
    })
  }

  it('answers 50 sessions and a cursor, and the next page from the cursor, until none is left', async () => {
    const { agent } = await connect_collecting(await listing_agent(101))
    const first = await agent.request('session/list', {})
    expect(first.sessions).toHaveLength(50)
    expect(first.sessions[0]?.sessionId).toBe('s100')
    expect(typeof first.nextCursor).toBe('string')
    const second = await agent.request('session/list', { cursor: first.nextCursor ?? null })
    expect(second.sessions.map((info) => info.sessionId).slice(0, 2)).toEqual(['s50', 's49'])
    const third = await agent.request('session/list', { cursor: second.nextCursor ?? null })
    expect(third.sessions.map((info) => info.sessionId)).toEqual(['s0'])
    expect(third).not.toHaveProperty('nextCursor')
  })

  it('refuses a cursor it never gave out with invalid params', async () => {
    const { agent } = await connect_collecting(await listing_agent(3))
    await expect(agent.request('session/list', { cursor: 'nope' })).rejects.toMatchObject({
      code: -32602,
      message: "Invalid params: that cursor isn't one this agent gave out; send session/list without a cursor to start over",
      data: { cursor: 'nope' },
    })
  })
})

describe('acp_agent: deleting sessions', () => {
  it('deletes a stored session with its turns, closes it where it is live, and answers for one it never had', async () => {
    const root_dir = await scratch()
    const session_store = filesystem_session_store({ root_dir })
    const { flow } = numbered_replies()
    const app = await acp_agent({ name: 'test-agent', flow, to_input: (turn: AcpTurn) => turn, session_store })
    const { agent, session } = await open_session(app)
    const kept = await agent.buildSession({ cwd: tmpdir(), mcpServers: [] }).start()
    await session.prompt('delete me')
    await kept.prompt('keep me')
    expect((await readdir(root_dir)).toSorted()).toEqual(
      [`${session.sessionId}.json`, `${session.sessionId}.turns`, `${kept.sessionId}.json`, `${kept.sessionId}.turns`].toSorted(),
    )
    await expect(agent.request('session/delete', { sessionId: session.sessionId })).resolves.toEqual({})
    expect((await readdir(root_dir)).toSorted()).toEqual([`${kept.sessionId}.json`, `${kept.sessionId}.turns`].toSorted())
    expect((await agent.request('session/list', {})).sessions.map((info) => info.sessionId)).toEqual([kept.sessionId])
    await expect(session.prompt('still there?')).rejects.toMatchObject({ code: -32002, data: { sessionId: session.sessionId } })
    await expect(agent.request('session/delete', { sessionId: 'never-there' })).resolves.toEqual({})
    await expect(kept.prompt('still here')).resolves.toEqual({ stopReason: 'end_turn' })
  })

  it('cancels the turn in flight, and the turn that ends does not save the session back', async () => {
    const root_dir = await scratch()
    const { flow, seen } = stalled_reply()
    const store = filesystem_session_store({ root_dir })
    const save = vi.fn(store.save)
    const app = await acp_agent({ name: 'test-agent', flow, session_store: { ...store, save } })
    const { agent, session } = await open_session(app)
    const turn = session.prompt('go')
    await read_until(session, is_message)
    await agent.request('session/delete', { sessionId: session.sessionId })
    expect(seen.aborted).toBe(true)
    await expect(turn).resolves.toEqual({ stopReason: 'cancelled' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(save).not.toHaveBeenCalled()
    expect(await readdir(root_dir)).toEqual([])
  })

  it('deletes a session from the store after a restart, when it is not live', async () => {
    const root_dir = await scratch()
    const make = () => acp_agent({ name: 'test-agent', flow: reply_step(), session_store: filesystem_session_store({ root_dir }) })
    const { session } = await open_session(await make())
    await session.prompt('go')
    const { agent } = await connect_collecting(await make())
    await agent.request('session/delete', { sessionId: session.sessionId })
    expect(await readdir(root_dir)).toEqual([])
  })

  it("fails with the store's own message when the delete fails", async () => {
    const app = await acp_agent({
      name: 'test-agent',
      flow: reply_step(),
      session_store: {
        ...filesystem_session_store({ root_dir: await scratch() }),
        delete: async () => {
          throw new Error('read-only disk')
        },
      },
    })
    const { agent } = await connect_collecting(app)
    await expect(agent.request('session/delete', { sessionId: 'any' })).rejects.toThrow('Internal error: read-only disk')
  })

  it('offers no delete without a store, or with one that cannot delete', async () => {
    const bare = await connect_collecting(await acp_agent({ name: 'test-agent', flow: reply_step() }))
    expect(bare.initialized.agentCapabilities?.sessionCapabilities).toEqual({ close: {}, additionalDirectories: {} })
    await expect(bare.agent.request('session/delete', { sessionId: 'x' })).rejects.toThrow('Method not found')
    const plain = await connect_collecting(
      await acp_agent({
        name: 'test-agent',
        flow: reply_step(),
        session_store: { save: async () => {}, load: async () => undefined, list: async () => [] },
      }),
    )
    expect(plain.initialized.agentCapabilities?.sessionCapabilities).not.toHaveProperty('delete')
    await expect(plain.agent.request('session/delete', { sessionId: 'x' })).rejects.toThrow('Method not found')
  })
})

describe('acp_agent: a delete that arrives while the session closes or opens', () => {
  it('keeps nothing of a session deleted while its close waits for the turn', async () => {
    const root_dir = await scratch()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const flow = step('slow to stop', async (_: string, ctx) => {
      started.resolve()
      await until_aborted(ctx.abort)
      await release.promise
      throw ctx.abort.reason
    })
    const app = await acp_agent({ name: 'test-agent', flow, session_store: filesystem_session_store({ root_dir }) })
    const { agent, session } = await open_session(app)
    const { sessionId } = session
    const turn = session.prompt('my private question')
    await started.promise
    const closed = agent.request('session/close', { sessionId })
    const deleted = agent.request('session/delete', { sessionId })
    // A round trip after the delete, so the agent has had it before the turn ends.
    await agent.request('session/list', {})
    release.resolve()
    await Promise.all([turn, closed, deleted])
    expect((await agent.request('session/list', {})).sessions).toEqual([])
    expect(await readdir(root_dir)).toEqual([])
  })

  it('keeps nothing of a session deleted while a load is opening it', async () => {
    const root_dir = await scratch()
    const session_store = filesystem_session_store({ root_dir })
    const first = await open_session(await acp_agent({ name: 'test-agent', flow: reply_step(), session_store }))
    const { sessionId } = first.session
    await first.session.prompt('my private question')
    const building = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const app = await acp_agent({
      name: 'test-agent',
      flow: async () => {
        building.resolve()
        await release.promise
        return reply_step()
      },
      session_store,
    })
    const { agent } = await connect_collecting(app)
    const loaded = agent.request('session/load', { sessionId, cwd: tmpdir(), mcpServers: [] }).catch(() => undefined)
    await building.promise
    const deleted = agent.request('session/delete', { sessionId })
    await agent.request('session/list', {})
    release.resolve()
    await Promise.all([loaded, deleted])
    // What an editor does once a thread has loaded: put the user's mode back.
    await agent.request('session/set_mode', { sessionId, modeId: 'accept_edits' }).catch(() => undefined)
    expect((await agent.request('session/list', {})).sessions).toEqual([])
    expect(await readdir(root_dir)).toEqual([])
  })

  it('opens nothing for a load that arrives while the files are being removed', async () => {
    const files = filesystem_session_store({ root_dir: await scratch() })
    const removing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const session_store = {
      ...files,
      delete: async (id: string) => {
        removing.resolve()
        await release.promise
        await files.delete(id)
      },
    }
    const { agent, session } = await open_session(await acp_agent({ name: 'test-agent', flow: reply_step(), session_store }))
    const { sessionId } = session
    await session.prompt('my private question')
    const deleted = agent.request('session/delete', { sessionId })
    await removing.promise
    const loaded = agent.request('session/load', { sessionId, cwd: tmpdir(), mcpServers: [] }).catch((err: unknown) => err)
    await agent.request('session/list', {})
    release.resolve()
    await deleted
    expect(await loaded).toMatchObject({ code: -32002, data: { sessionId } })
  })
})

describe('acp_agent: a pick that ends after its session has closed', () => {
  /**
   * An agent whose flow for the model `slow` waits for `release`, with a
   * session that has had one turn and has picked it. The flow is being built
   * by the time this returns.
   */
  async function picking_slow(session_store: AcpSessionStore) {
    const building = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const app = await acp_agent({
      name: 'test-agent',
      models: [{ id: 'first' }, { id: 'slow' }],
      flow: async (session) => {
        if (session.model() === 'slow') {
          building.resolve()
          await release.promise
        }
        return reply_step()
      },
      session_store,
    })
    const { agent, session } = await open_session(app)
    const { sessionId } = session
    await session.prompt('my private question')
    const picked = agent.request('session/set_config_option', { sessionId, configId: 'model', value: 'slow' })
    await building.promise
    return { agent, sessionId, picked, release: release.resolve }
  }

  it('keeps nothing of a session deleted before the flow for its new model was built', async () => {
    const root_dir = await scratch()
    const { agent, sessionId, picked, release } = await picking_slow(filesystem_session_store({ root_dir }))
    await agent.request('session/close', { sessionId })
    await agent.request('session/delete', { sessionId })
    release()
    await picked
    expect(await readdir(root_dir)).toEqual([])
  })

  it('keeps every turn of a session opened again before the flow for its new model was built', async () => {
    const session_store = filesystem_session_store({ root_dir: await scratch() })
    const { agent, sessionId, picked, release } = await picking_slow(session_store)
    await agent.request('session/close', { sessionId })
    await agent.request('session/load', { sessionId, cwd: tmpdir(), mcpServers: [] })
    await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'and another' }] })
    release()
    await picked
    expect(await session_store.load(sessionId)).toMatchObject({ model: 'first', turns: 2 })
  })

  it('keeps nothing of a session deleted while its client was being told of a new mode', async () => {
    const root_dir = await scratch()
    const files = filesystem_session_store({ root_dir })
    const removed = Promise.withResolvers<void>()
    const session_store = {
      ...files,
      delete: async (id: string) => {
        await files.delete(id)
        removed.resolve()
      },
    }
    const app = await acp_agent({ name: 'test-agent', flow: reply_step(), session_store })
    // A wire on which the news of the mode takes as long as the delete does.
    const client_to_agent = new TransformStream<Uint8Array, Uint8Array>()
    const agent_to_client = new TransformStream<Uint8Array, Uint8Array>({
      transform: async (chunk, controller) => {
        if (new TextDecoder().decode(chunk).includes('current_mode_update')) await removed.promise
        controller.enqueue(chunk)
      },
    })
    app.connect(ndJsonStream(agent_to_client.writable, client_to_agent.readable))
    const { agent } = client().connect(ndJsonStream(client_to_agent.writable, agent_to_client.readable))
    await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const { sessionId } = await agent.request('session/new', { cwd: tmpdir(), mcpServers: [] })
    await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'my private question' }] })
    await Promise.all([
      agent.request('session/set_mode', { sessionId, modeId: 'auto' }),
      agent.request('session/close', { sessionId }),
      agent.request('session/delete', { sessionId }),
    ])
    expect(await readdir(root_dir)).toEqual([])
  })
})

describe('acp_agent: login', () => {
  const INSTRUCTIONS = "set EXAMPLE_API_KEY in the agent server's env"
  const REQUIRED = { code: -32000, message: `Authentication required: ${INSTRUCTIONS}` }

  function login(overrides: Partial<AcpAuth> = {}) {
    const state = { ready: false, logged_out: 0 }
    const auth: AcpAuth = {
      name: 'Example API key',
      ready: () => state.ready,
      instructions: INSTRUCTIONS,
      ...overrides,
    }
    return { auth, state }
  }

  async function initialize(auth: AcpAuth, clientCapabilities: ClientCapabilities = {}) {
    const app = await acp_agent({ name: 'test-agent', flow: reply_step(), auth })
    const { agent } = connect_client(app)
    return { agent, response: await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities }) }
  }

  it('offers every client the login the agent checks itself, with its description when it has one', async () => {
    const plain = await initialize(login().auth)
    expect(plain.response.authMethods).toEqual([{ id: 'login', name: 'Example API key' }])
    expect(plain.response.agentCapabilities).not.toHaveProperty('auth')
    const described = await initialize(login({ description: 'Reads a key', terminal_args: ['--login'] }).auth)
    expect(described.response.authMethods).toEqual([{ id: 'login', name: 'Example API key', description: 'Reads a key' }])
  })

  it('offers the terminal login only to a client that can run one, and only when the agent has one', async () => {
    const terminal = { auth: { terminal: true } }
    const with_args = await initialize(login({ terminal_args: ['--login'] }).auth, terminal)
    expect(with_args.response.authMethods).toEqual([
      { id: 'login', name: 'Example API key' },
      { type: 'terminal', id: 'terminal-login', name: 'Example API key', args: ['--login'] },
    ])
    const without_args = await initialize(login().auth, terminal)
    expect(without_args.response.authMethods).toEqual([{ id: 'login', name: 'Example API key' }])
    const cannot = await initialize(login({ terminal_args: ['--login'] }).auth, { auth: { terminal: false } })
    expect(cannot.response.authMethods).toEqual([{ id: 'login', name: 'Example API key' }])
  })

  it('refuses to start, load, or resume a session until the login is ready, then does each', async () => {
    const { auth, state } = login()
    const session_store = filesystem_session_store({ root_dir: await scratch() })
    const make = () => acp_agent({ name: 'test-agent', flow: reply_step(), auth, session_store })
    state.ready = true
    const { session } = await open_session(await make())
    await session.prompt('go')
    const { sessionId } = session

    state.ready = false
    const { agent } = await connect_collecting(await make())
    await expect(agent.request('session/new', { cwd: tmpdir(), mcpServers: [] })).rejects.toMatchObject(REQUIRED)
    await expect(agent.request('session/load', { sessionId, cwd: tmpdir(), mcpServers: [] })).rejects.toMatchObject(REQUIRED)
    await expect(agent.request('session/resume', { sessionId, cwd: tmpdir() })).rejects.toMatchObject(REQUIRED)
    // The login is asked before the store, so a session that isn't there reads as a login too.
    await expect(agent.request('session/resume', { sessionId: 'nope', cwd: tmpdir() })).rejects.toMatchObject(REQUIRED)

    state.ready = true
    await expect(agent.request('session/new', { cwd: tmpdir(), mcpServers: [] })).resolves.toMatchObject({ sessionId: expect.any(String) })
    await expect(agent.request('session/load', { sessionId, cwd: tmpdir(), mcpServers: [] })).resolves.toMatchObject({
      modes: { currentModeId: 'manual' },
    })
    await agent.request('session/close', { sessionId })
    await expect(agent.request('session/resume', { sessionId, cwd: tmpdir() })).resolves.toMatchObject({ modes: { currentModeId: 'manual' } })
  })

  it.each(['session/close', 'session/delete'] as const)('refuses a load of an open session that %s ended while the load waited for the login', async (method) => {
    const asked = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<boolean>()
    let waits = false
    const { auth } = login({
      ready: () => {
        if (waits) asked.resolve()
        return waits ? answer.promise : true
      },
    })
    const session_store = filesystem_session_store({ root_dir: await scratch() })
    const { agent, session } = await open_session(await acp_agent({ name: 'test-agent', flow: reply_step(), auth, session_store }))
    const { sessionId } = session
    waits = true
    const loaded = agent.request('session/load', { sessionId, cwd: tmpdir(), mcpServers: [] })
    await asked.promise
    await agent.request(method, { sessionId })
    answer.resolve(true)
    await expect(loaded).rejects.toMatchObject({ code: -32002, data: { sessionId } })
  })

  it('answers authenticate once the login is ready, and with what to do while it is not', async () => {
    const { auth, state } = login({ ready: async () => state.ready })
    const { agent } = await initialize(auth)
    await expect(agent.request('authenticate', { methodId: 'login' })).rejects.toMatchObject(REQUIRED)
    state.ready = true
    await expect(agent.request('authenticate', { methodId: 'login' })).resolves.toEqual({})
  })

  it('refuses a login method it did not offer, the terminal one included, with invalid params', async () => {
    const { agent } = await initialize(login({ ready: () => true, terminal_args: ['--login'] }).auth)
    await expect(agent.request('authenticate', { methodId: 'terminal-login' })).rejects.toMatchObject({
      code: -32602,
      message: 'Invalid params: unknown login method "terminal-login"; the method is login',
      data: { methodId: 'terminal-login' },
    })
  })

  it("fails with the login's own message when asking whether it is ready throws", async () => {
    const { agent } = await initialize(
      login({
        ready: () => {
          throw new Error('the keychain is locked')
        },
      }).auth,
    )
    await expect(agent.request('session/new', { cwd: tmpdir(), mcpServers: [] })).rejects.toThrow(
      'Internal error: the keychain is locked',
    )
  })

  it('offers logout and forgets the login through it, when the agent has a way to', async () => {
    const { auth, state } = login({
      logout: async () => {
        state.logged_out += 1
      },
    })
    const { agent, response } = await initialize(auth)
    expect(response.agentCapabilities?.auth).toEqual({ logout: {} })
    await expect(agent.request('logout', {})).resolves.toEqual({})
    expect(state.logged_out).toBe(1)
  })

  it("fails logout with the login's own message when forgetting fails, and offers none without a way to", async () => {
    const failing = await initialize(
      login({
        logout: async () => {
          throw new Error('the file is locked')
        },
      }).auth,
    )
    await expect(failing.agent.request('logout', {})).rejects.toThrow('Internal error: the file is locked')
    const none = await initialize(login().auth)
    await expect(none.agent.request('logout', {})).rejects.toThrow('Method not found')
  })

  it('never answers with a login error, and offers no method, without an auth', async () => {
    const app = await acp_agent({ name: 'test-agent', flow: reply_step() })
    const { agent } = connect_client(app)
    const response = await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { auth: { terminal: true } } })
    expect(response.authMethods).toEqual([])
    await expect(agent.request('session/new', { cwd: tmpdir(), mcpServers: [] })).resolves.toMatchObject({ sessionId: expect.any(String) })
    await expect(agent.request('logout', {})).rejects.toThrow('Method not found')
  })
})

describe('acp_agent: saves that race', () => {
  /** A checkpoint store in memory that can't compare and set, and takes a moment to read. */
  function slow_plain_store(): CheckpointStore {
    const { get, set, delete: remove } = memory_checkpoint_store()
    return {
      set,
      delete: remove,
      get: async (key) => {
        const value = await get(key)
        await new Promise((resolve) => setTimeout(resolve, 5))
        return value
      },
    }
  }

  it('lists both of two sessions on one connection whose turns end together, on a store that cannot compare and set', async () => {
    const app = await acp_agent({
      name: 'test-agent',
      flow: numbered_replies().flow,
      to_input: (turn: AcpTurn) => turn,
      session_store: checkpoint_session_store(slow_plain_store()),
    })
    const { agent } = await connect_collecting(app)
    const [a, b] = await Promise.all([
      agent.request('session/new', { cwd: tmpdir(), mcpServers: [] }),
      agent.request('session/new', { cwd: tmpdir(), mcpServers: [] }),
    ])
    await Promise.all([
      agent.request('session/prompt', { sessionId: a.sessionId, prompt: [{ type: 'text', text: 'from a' }] }),
      agent.request('session/prompt', { sessionId: b.sessionId, prompt: [{ type: 'text', text: 'from b' }] }),
    ])
    const listed = await agent.request('session/list', {})
    expect(listed.sessions.map((info) => info.title ?? '').toSorted()).toEqual(['from a', 'from b'])
  })

  /** A filesystem store whose session save takes a moment, as a slow disk's does. */
  async function slow_store() {
    const base = filesystem_session_store({ root_dir: await scratch() })
    return {
      ...base,
      save: async (session: AcpStoredSession) => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        await base.save(session)
      },
    }
  }

  it("answers session/close once the cancelled turn is saved, so a load sent at once restores a session's first turn", async () => {
    const session_store = await slow_store()
    const { flow, started } = history_probe({ reply_first: false })
    const app = await acp_agent({ name: 'test-agent', flow, to_input: (turn) => turn, session_store })
    const { agent, updates } = await connect_collecting(app)
    const { sessionId } = await agent.request('session/new', { cwd: tmpdir(), mcpServers: [] })
    const running = agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hello' }] })
    await started
    await agent.request('session/close', { sessionId })
    expect(await session_store.load(sessionId)).toMatchObject({ history: [{ role: 'user', text: 'hello', cancelled: true }], turns: 1 })
    updates.length = 0
    await agent.request('session/load', { sessionId, cwd: tmpdir(), mcpServers: [] })
    expect(updates.map(({ update }) => update)).toEqual([user('hello'), title('hello')])
    await expect(running).resolves.toEqual({ stopReason: 'cancelled' })
  })

  it('keeps the cancelled turn of a session that already had turns, for the load that follows its close', async () => {
    const session_store = await slow_store()
    const { flow, started, histories } = history_probe({ reply_first: true })
    const later = step('later', async (turn: AcpTurn, ctx) => (turn.history.length === 0 ? 'first reply' : ctx.call(flow, turn)))
    const app = await acp_agent({ name: 'test-agent', flow: later, to_input: (turn) => turn, session_store })
    const { agent, updates } = await connect_collecting(app)
    const { sessionId } = await agent.request('session/new', { cwd: tmpdir(), mcpServers: [] })
    await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'first' }] })
    const running = agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'second' }] })
    await started
    await vi.waitFor(() => {
      expect(updates.at(-1)?.update).toEqual(message('partial'))
    })
    await agent.request('session/close', { sessionId })
    updates.length = 0
    await agent.request('session/load', { sessionId, cwd: tmpdir(), mcpServers: [] })
    expect(updates.map(({ update }) => update)).toEqual([
      user('first'),
      message('first reply'),
      user('second'),
      message('partial'),
      title('first'),
    ])
    await running
    await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'third' }] })
    expect(histories.at(-1)).toEqual([
      { role: 'user', text: 'first' },
      { role: 'agent', text: 'first reply' },
      { role: 'user', text: 'second' },
      { role: 'agent', text: 'partial', cancelled: true },
    ])
    expect(await session_store.load(sessionId)).toMatchObject({ turns: 3 })
  })

  it('opens a stored session once for two resumes that arrive together, and again after an open that failed', async () => {
    const base = filesystem_session_store({ root_dir: await scratch() })
    let broken = false
    const session_store = {
      ...base,
      load: async (id: string) => {
        if (broken) throw new Error('the disk went away')
        return base.load(id)
      },
    }
    const built: AcpSession[] = []
    const make = () =>
      acp_agent({
        name: 'test-agent',
        flow: (session) => {
          built.push(session)
          return reply_step()
        },
        session_store,
      })
    const { session } = await open_session(await make())
    await session.prompt('hello')
    await read_turn(session)
    built.length = 0

    const { agent } = await connect_collecting(await make())
    const resume = () => agent.request('session/resume', { sessionId: session.sessionId, cwd: tmpdir() })
    broken = true
    const failed = await Promise.allSettled([resume(), resume()])
    expect(failed.map((result) => result.status)).toEqual(['rejected', 'rejected'])
    expect(built).toEqual([])
    broken = false
    const answers = await Promise.all([resume(), resume(), agent.request('session/load', { sessionId: session.sessionId, cwd: tmpdir(), mcpServers: [] })])
    expect(answers.map((answer) => answer.modes?.currentModeId)).toEqual(['manual', 'manual', 'manual'])
    expect(built.map((opened) => opened.id)).toEqual([session.sessionId])
    await expect(agent.request('session/resume', { sessionId: session.sessionId, cwd: join(tmpdir(), 'elsewhere') })).rejects.toThrow(
      `Invalid params: session ${session.sessionId} started in ${tmpdir()}; send that cwd with session/resume`,
    )
  })
})

describe('acp_agent: the directories of a session opened again', () => {
  async function directories_agent(options: { additional_directories?: boolean } = {}) {
    const root_dir = await scratch()
    const extra = await scratch()
    const other = await scratch()
    const built: AcpSession[] = []
    const store = filesystem_session_store({ root_dir })
    const make = (overrides: { additional_directories?: boolean } = options) =>
      acp_agent({
        name: 'test-agent',
        flow: (session) => {
          built.push(session)
          return reply_step()
        },
        session_store: filesystem_session_store({ root_dir }),
        ...overrides,
      })
    const { session } = await open_session(await make({}), { session: { additionalDirectories: [extra] } })
    await session.prompt('hello')
    await read_turn(session)
    return { make, built, store, extra, other, sessionId: session.sessionId }
  }

  it.each<[string, { additionalDirectories?: string[] }]>([
    ['none', {}],
    ['an empty list', { additionalDirectories: [] }],
  ])('keeps the stored directories for a resume that sends %s, in its roots and in the next save', async (_, sent) => {
    const { make, built, store, extra, sessionId } = await directories_agent()
    const { agent } = await connect_collecting(await make())
    await agent.request('session/resume', { sessionId, cwd: tmpdir(), ...sent })
    expect(built.at(-1)?.additional_directories).toEqual([extra])
    expect(built.at(-1)?.roots).toEqual([await realpath(tmpdir()), await realpath(extra)])
    await agent.request('session/set_mode', { sessionId, modeId: 'accept_edits' })
    expect(await store.load(sessionId)).toMatchObject({ mode: 'accept_edits', additional_directories: [extra] })
  })

  it('replaces the stored directories with the ones a load sends', async () => {
    const { make, built, store, other, sessionId } = await directories_agent()
    const { agent } = await connect_collecting(await make())
    await agent.request('session/load', { sessionId, cwd: tmpdir(), mcpServers: [], additionalDirectories: [other] })
    expect(built.at(-1)?.additional_directories).toEqual([other])
    await agent.request('session/set_mode', { sessionId, modeId: 'accept_edits' })
    expect(await store.load(sessionId)).toMatchObject({ additional_directories: [other] })
  })

  it('works in the directories a load sends for a session that is open, and no longer in the one it left out', async () => {
    const [cwd, taken_away, added] = [await scratch(), await scratch(), await scratch()]
    await writeFile(join(taken_away, 'a.txt'), 'from the folder taken away\n')
    await writeFile(join(added, 'a.txt'), 'from the folder added\n')
    const named: ReadonlyArray<string>[] = []
    const app = await acp_agent({
      name: 'test-agent',
      flow: (session) => {
        named.push(session.additional_directories)
        return step('read', async (path: string, ctx) => {
          const read = workspace_tools(session).find((tool) => tool.name === 'read_file')
          try {
            return String(await read?.execute({ path }, { abort: ctx.abort, tool_call_id: 'r', step_index: 0 }))
          } catch (err: unknown) {
            return err instanceof Error ? err.message : String(err)
          }
        })
      },
      session_store: filesystem_session_store({ root_dir: await scratch() }),
    })
    const { agent, session } = await open_session(app, { session: { cwd, additionalDirectories: [taken_away] } })
    const { sessionId } = session
    const read = async (path: string): Promise<string> => {
      await session.prompt(path)
      return JSON.stringify((await read_chat(session)).updates)
    }
    expect(await read(join(taken_away, 'a.txt'))).toContain('from the folder taken away')
    await agent.request('session/load', { sessionId, cwd, mcpServers: [], additionalDirectories: [added] })
    expect(await read(join(added, 'a.txt'))).toContain('from the folder added')
    expect(await read(join(taken_away, 'a.txt'))).toContain('is outside the workspace')
    // A load that sends none keeps them, as it does for a stored session.
    await agent.request('session/load', { sessionId, cwd, mcpServers: [] })
    expect(await read(join(added, 'a.txt'))).toContain('from the folder added')
    expect(named).toEqual([[taken_away], [added]])
  })

  it('leaves an open session in the directories it had when no flow can be built for the ones a resume sends', async () => {
    const [extra, other] = [await scratch(), await scratch()]
    const built: AcpSession[] = []
    const app = await acp_agent({
      name: 'test-agent',
      flow: (session) => {
        if (built.length > 0) throw new Error('no flow for those folders')
        built.push(session)
        return reply_step()
      },
      session_store: filesystem_session_store({ root_dir: await scratch() }),
    })
    const { agent, session } = await open_session(app, { session: { additionalDirectories: [extra] } })
    await expect(
      agent.request('session/resume', { sessionId: session.sessionId, cwd: tmpdir(), additionalDirectories: [other] }),
    ).rejects.toThrow('no flow for those folders')
    expect(built[0]?.additional_directories).toEqual([extra])
    expect(built[0]?.roots).toEqual([await realpath(tmpdir()), await realpath(extra)])
  })

  it('opens a stored session on cwd alone in an agent that works in cwd alone', async () => {
    const { make, built, sessionId } = await directories_agent()
    const { agent } = await connect_collecting(await make({ additional_directories: false }))
    await agent.request('session/resume', { sessionId, cwd: tmpdir() })
    expect(built.at(-1)?.additional_directories).toEqual([])
    expect(built.at(-1)?.roots).toEqual([await realpath(tmpdir())])
  })
})

describe('acp_agent: a turn the store could not take', () => {
  it('keeps a turn whose write failed for the next save, so a later load replays every turn in order', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const base = filesystem_session_store({ root_dir: await scratch() })
    const written: number[] = []
    let full = false
    const session_store = {
      ...base,
      save_turn: async (id: string, index: number, updates: ReadonlyArray<SessionUpdate>) => {
        if (full) throw new Error('disk full')
        written.push(index)
        await base.save_turn(id, index, updates)
      },
    }
    const make = () => acp_agent({ name: 'test-agent', flow: numbered_replies().flow, to_input: (turn: AcpTurn) => turn, session_store })
    const { session } = await open_session(await make())
    const { sessionId } = session
    await session.prompt('one')
    await read_turn(session)
    full = true
    await session.prompt('two')
    await read_turn(session)
    expect(stderr).toHaveBeenCalledWith(`fascicle/acp: couldn't save session ${sessionId}: disk full\n`)
    expect(await base.load(sessionId)).toMatchObject({ turns: 1, history: [{ text: 'one' }, { text: 'reply 1' }] })
    full = false
    await session.prompt('three')
    await read_turn(session)
    expect(written).toEqual([0, 1, 2])
    expect(await base.load(sessionId)).toMatchObject({ turns: 3 })
    await session.prompt('four')
    await read_turn(session)
    expect(written).toEqual([0, 1, 2, 3])

    const { agent, updates } = await connect_collecting(await make())
    await agent.request('session/load', { sessionId, cwd: tmpdir(), mcpServers: [] })
    expect(updates.map(({ update }) => update)).toEqual([
      user('one'),
      message('reply 1'),
      user('two'),
      message('reply 2'),
      user('three'),
      message('reply 3'),
      user('four'),
      message('reply 4'),
      title('one'),
    ])
  })

  it("replays the history's text when the store can read none of the session's turns", async () => {
    const base = filesystem_session_store({ root_dir: await scratch() })
    const session_store = { ...base, load_turns: async () => [] }
    const make = () => acp_agent({ name: 'test-agent', flow: numbered_replies().flow, to_input: (turn: AcpTurn) => turn, session_store })
    const { session } = await open_session(await make())
    await session.prompt('one')
    await read_turn(session)
    const { agent, updates } = await connect_collecting(await make())
    await agent.request('session/load', { sessionId: session.sessionId, cwd: tmpdir(), mcpServers: [] })
    expect(updates.map(({ update }) => update)).toEqual([user('one'), message('reply 1'), title('one')])
  })
})

describe('acp_agent: what a save writes', () => {
  /**
   * A filesystem store that logs every write it's asked for, in order: a
   * turn as its index and the prompt it opens with, and a session as its
   * count of turns and of history entries.
   */
  async function logging_store() {
    const base = filesystem_session_store({ root_dir: await scratch() })
    const log: string[] = []
    const prompt_of = (updates: ReadonlyArray<SessionUpdate>): string => {
      const [opening] = updates
      return opening?.sessionUpdate === 'user_message_chunk' && opening.content.type === 'text' ? opening.content.text : '?'
    }
    const session_store = {
      ...base,
      save_turn: async (id: string, index: number, updates: ReadonlyArray<SessionUpdate>) => {
        log.push(`turn ${index} (${prompt_of(updates)})`)
        await base.save_turn(id, index, updates)
      },
      save: async (session: AcpStoredSession) => {
        log.push(`session: ${session.turns} turns, ${session.history.length} entries`)
        await base.save(session)
      },
    }
    return { base, log, session_store }
  }

  /** The thread a fresh agent over `session_store` replays for a load. */
  async function replayed_thread(session_store: ServeAcpConfig<AcpTurn, string>['session_store'], sessionId: string) {
    const app = await acp_agent({ name: 'test-agent', flow: numbered_replies().flow, to_input: (turn: AcpTurn) => turn, session_store })
    const { agent, updates } = await connect_collecting(app)
    await agent.request('session/load', { sessionId, cwd: tmpdir(), mcpServers: [] })
    return updates.map(({ update }) => update)
  }

  it('writes each turn once, at its own index, with the history that goes with it, while an earlier save is still writing', async () => {
    const { base, log, session_store } = await logging_store()
    const writing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const fourth = Promise.withResolvers<void>()
    let saves = 0
    let turns = 0
    const app = await acp_agent({
      name: 'test-agent',
      flow: step('counted', (_: AcpTurn) => {
        turns += 1
        // A turn starts once the one before it has settled, so by the time
        // the fourth runs, the second and the third have ended.
        if (turns === 4) fourth.resolve()
        return `reply ${turns}`
      }),
      to_input: (turn) => turn,
      session_store: {
        ...session_store,
        save: async (session: AcpStoredSession) => {
          saves += 1
          if (saves === 1) {
            writing.resolve()
            await release.promise
          }
          await session_store.save(session)
        },
      },
    })
    const { agent, updates } = await connect_collecting(app)
    const { sessionId } = await agent.request('session/new', { cwd: tmpdir(), mcpServers: [] })
    const prompt = (text: string) => agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
    // A prompt cancels the turn in flight, so each one waits for the reply
    // of the one before it, whose own answer waits on the save.
    const replied = (reply: string) =>
      vi.waitFor(() => {
        expect(updates.map(({ update }) => update)).toContainEqual(message(reply))
      })
    const first = prompt('one')
    await writing.promise
    const second = prompt('two')
    await replied('reply 2')
    const third = prompt('three')
    await replied('reply 3')
    const last = prompt('four')
    await fourth.promise
    release.resolve()
    await Promise.all([first, second, third, last])
    expect(log).toEqual([
      'turn 0 (one)',
      'session: 1 turns, 2 entries',
      'turn 1 (two)',
      'session: 2 turns, 4 entries',
      'turn 2 (three)',
      'session: 3 turns, 6 entries',
      'turn 3 (four)',
      'session: 4 turns, 8 entries',
    ])
    expect(await base.load(sessionId)).toMatchObject({ turns: 4 })
    expect(await replayed_thread(base, sessionId)).toEqual([
      user('one'),
      message('reply 1'),
      user('two'),
      message('reply 2'),
      user('three'),
      message('reply 3'),
      user('four'),
      message('reply 4'),
      title('one'),
    ])
  })

  it('writes no turn for a save with nothing new, and saves the session with the count it had', async () => {
    const { base, log, session_store } = await logging_store()
    const app = await acp_agent({ name: 'test-agent', flow: numbered_replies().flow, to_input: (turn: AcpTurn) => turn, session_store })
    const { agent, session } = await open_session(app)
    await session.prompt('one')
    await read_turn(session)
    await session.prompt('two')
    await read_turn(session)
    await agent.request('session/set_mode', { sessionId: session.sessionId, modeId: 'auto' })
    await agent.request('session/set_config_option', { sessionId: session.sessionId, configId: 'mode', value: 'manual' })
    expect(log).toEqual([
      'turn 0 (one)',
      'session: 1 turns, 2 entries',
      'turn 1 (two)',
      'session: 2 turns, 4 entries',
      'session: 2 turns, 4 entries',
      'session: 2 turns, 4 entries',
    ])
    expect(await base.load(session.sessionId)).toMatchObject({ turns: 2, mode: 'manual' })
    await session.prompt('three')
    await read_turn(session)
    expect(log.slice(6)).toEqual(['turn 2 (three)', 'session: 3 turns, 6 entries'])
  })

  it('counts no turn of a save that wrote only some of them, and writes them all again, in order, with the next', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const { base, log, session_store } = await logging_store()
    const refused = new Set<number>()
    const app = await acp_agent({
      name: 'test-agent',
      flow: numbered_replies().flow,
      to_input: (turn: AcpTurn) => turn,
      session_store: {
        ...session_store,
        save_turn: async (id: string, index: number, updates: ReadonlyArray<SessionUpdate>) => {
          if (refused.has(index)) throw new Error(`no room for turn ${index}`)
          await session_store.save_turn(id, index, updates)
        },
      },
    })
    const { session } = await open_session(app)
    const { sessionId } = session
    const turn = async (text: string): Promise<void> => {
      await session.prompt(text)
      await read_turn(session)
    }
    await turn('one')
    refused.add(1)
    await turn('two')
    expect(stderr).toHaveBeenLastCalledWith(`fascicle/acp: couldn't save session ${sessionId}: no room for turn 1\n`)
    expect(log).toEqual(['turn 0 (one)', 'session: 1 turns, 2 entries'])
    // The second turn's write goes through this time and the third's doesn't,
    // so neither is counted and the session isn't saved over.
    refused.clear()
    refused.add(2)
    await turn('three')
    expect(stderr).toHaveBeenLastCalledWith(`fascicle/acp: couldn't save session ${sessionId}: no room for turn 2\n`)
    expect(log.slice(2)).toEqual(['turn 1 (two)'])
    expect(await base.load(sessionId)).toMatchObject({ turns: 1, history: [{ text: 'one' }, { text: 'reply 1' }] })
    refused.clear()
    await turn('four')
    expect(log.slice(3)).toEqual(['turn 1 (two)', 'turn 2 (three)', 'turn 3 (four)', 'session: 4 turns, 8 entries'])
    await turn('five')
    expect(log.slice(7)).toEqual(['turn 4 (five)', 'session: 5 turns, 10 entries'])
    expect(stderr).toHaveBeenCalledTimes(2)
    expect((await base.list()).map((entry) => entry.id)).toEqual([sessionId])
    expect(await replayed_thread(base, sessionId)).toEqual([
      user('one'),
      message('reply 1'),
      user('two'),
      message('reply 2'),
      user('three'),
      message('reply 3'),
      user('four'),
      message('reply 4'),
      user('five'),
      message('reply 5'),
      title('one'),
    ])
  })

  it.each(['save_turn', 'load_turns'] as const)('keeps no turns in a store that has %s alone', async (only) => {
    const { base, log, session_store } = await logging_store()
    const { save, load, list } = session_store
    const load_turns = vi.fn(base.load_turns)
    const half = only === 'save_turn' ? { save, load, list, save_turn: session_store.save_turn } : { save, load, list, load_turns }
    const make = () => acp_agent({ name: 'test-agent', flow: numbered_replies().flow, to_input: (turn: AcpTurn) => turn, session_store: half })
    const { session } = await open_session(await make())
    await session.prompt('one')
    await read_turn(session)
    await session.prompt('two')
    await read_turn(session)
    expect(log).toEqual(['session: undefined turns, 2 entries', 'session: undefined turns, 4 entries'])
    expect(await base.load(session.sessionId)).not.toHaveProperty('turns')
    const { agent, updates } = await connect_collecting(await make())
    await agent.request('session/load', { sessionId: session.sessionId, cwd: tmpdir(), mcpServers: [] })
    expect(updates.map(({ update }) => update)).toEqual([user('one'), message('reply 1'), user('two'), message('reply 2'), title('one')])
    expect(load_turns).not.toHaveBeenCalled()
  })

  it('reads no turns for a session that has none yet, or one stored without them', async () => {
    const { base, session_store } = await logging_store()
    const load_turns = vi.fn(base.load_turns)
    await base.save({
      id: 'older',
      cwd: tmpdir(),
      additional_directories: [],
      mode: 'manual',
      title: null,
      updated_at: '2026-10-31T00:00:00.000Z',
      history: [{ role: 'user', text: 'from before' }],
      usage: { context_tokens: 0, cost_usd: 0, priced: false },
    })
    const app = await acp_agent({ name: 'test-agent', flow: reply_step(), session_store: { ...session_store, load_turns } })
    const { agent, updates } = await connect_collecting(app)
    const { sessionId } = await agent.request('session/new', { cwd: tmpdir(), mcpServers: [] })
    await agent.request('session/load', { sessionId, cwd: tmpdir(), mcpServers: [] })
    expect(updates).toEqual([])
    await agent.request('session/load', { sessionId: 'older', cwd: tmpdir(), mcpServers: [] })
    expect(updates.map(({ update }) => update)).toEqual([user('from before')])
    expect(load_turns).not.toHaveBeenCalled()
  })
})

describe('acp_agent: what a client is told about a stored session', () => {
  const summary: AcpSessionSummary = {
    id: 'titled',
    cwd: '/work',
    additional_directories: ['/lib'],
    title: 'Fix the test',
    updated_at: '2026-10-31T03:00:00.000Z',
  }

  /** An agent over a store that lists `summaries`, holds `stored`, and fails a list with `list_error`. */
  async function listing_agent(options: { summaries?: AcpSessionSummary[]; stored?: AcpStoredSession; list_error?: Error }) {
    const app = await acp_agent({
      name: 'test-agent',
      flow: reply_step(),
      session_store: {
        save: async () => {},
        load: async () => options.stored,
        list: async () => {
          if (options.list_error !== undefined) throw options.list_error
          return options.summaries ?? []
        },
      },
    })
    return connect_collecting(app)
  }

  it('lists a session with no title, or an empty one, without a title, and one with no other directories without them', async () => {
    const { agent } = await listing_agent({
      summaries: [
        summary,
        { ...summary, id: 'untitled', title: null, additional_directories: [], updated_at: '2026-10-31T02:00:00.000Z' },
        { ...summary, id: 'blank', title: '', additional_directories: [], updated_at: '2026-10-31T01:00:00.000Z' },
      ],
    })
    expect(await agent.request('session/list', {})).toEqual({
      sessions: [
        { sessionId: 'titled', cwd: '/work', updatedAt: '2026-10-31T03:00:00.000Z', additionalDirectories: ['/lib'], title: 'Fix the test' },
        { sessionId: 'untitled', cwd: '/work', updatedAt: '2026-10-31T02:00:00.000Z' },
        { sessionId: 'blank', cwd: '/work', updatedAt: '2026-10-31T01:00:00.000Z' },
      ],
    })
  })

  it("fails a list with the store's own message when the store can't list", async () => {
    const { agent } = await listing_agent({ list_error: new Error('the index is unreadable') })
    await expect(agent.request('session/list', {})).rejects.toThrow('Internal error: the index is unreadable')
  })

  it('sends no usage for a loaded session when the config names no context window', async () => {
    // The SDK's client drops an update it can't read with a console.error,
    // so a usage update with no window would leave only that behind.
    const dropped = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { agent, updates } = await listing_agent({
      stored: {
        id: 'stored',
        cwd: tmpdir(),
        additional_directories: [],
        mode: 'manual',
        title: null,
        updated_at: '2026-10-31T00:00:00.000Z',
        history: [],
        usage: { context_tokens: 1234, cost_usd: 0.5, priced: true },
      },
    })
    await agent.request('session/load', { sessionId: 'stored', cwd: tmpdir(), mcpServers: [] })
    expect(updates).toEqual([])
    expect(dropped).not.toHaveBeenCalled()
  })

  it('names the method an agent without a store, or without a logout, does not have', async () => {
    const bare = await connect_collecting(await acp_agent({ name: 'test-agent', flow: reply_step() }))
    const missing = (method: string) => ({ code: -32601, data: { method } })
    await expect(bare.agent.request('session/load', { sessionId: 'x', cwd: tmpdir(), mcpServers: [] })).rejects.toMatchObject(
      missing('session/load'),
    )
    await expect(bare.agent.request('session/resume', { sessionId: 'x', cwd: tmpdir() })).rejects.toMatchObject(missing('session/resume'))
    await expect(bare.agent.request('session/list', {})).rejects.toMatchObject(missing('session/list'))
    await expect(bare.agent.request('session/delete', { sessionId: 'x' })).rejects.toMatchObject(missing('session/delete'))
    await expect(bare.agent.request('logout', {})).rejects.toMatchObject(missing('logout'))
  })

  it('tells a client that sent another cwd which session it named and the cwd it sent', async () => {
    const elsewhere = await scratch()
    const { agent } = await listing_agent({
      stored: {
        id: 'stored',
        cwd: tmpdir(),
        additional_directories: [],
        mode: 'manual',
        title: null,
        updated_at: '2026-10-31T00:00:00.000Z',
        history: [],
        usage: { context_tokens: 0, cost_usd: 0, priced: false },
      },
    })
    await expect(agent.request('session/load', { sessionId: 'stored', cwd: elsewhere, mcpServers: [] })).rejects.toMatchObject({
      code: -32602,
      data: { sessionId: 'stored', cwd: elsewhere },
    })
  })
})

describe('acp_agent: efforts', () => {
  const EFFORTS = [{ id: 'low', name: 'Quick' }, { id: 'high' }]
  const MODELS = [{ id: 'sonnet' }, { id: 'gpt' }]

  /**
   * An agent offering `EFFORTS` whose flow answers with the effort it reads
   * as the turn starts, and counts how often the flow was built.
   */
  async function effort_agent(overrides: Partial<ServeAcpConfig<AcpTurn, string>> = {}) {
    const built: AcpSession[] = []
    const app = await acp_agent({
      name: 'test-agent',
      efforts: EFFORTS,
      flow: (session) => {
        built.push(session)
        return step('answer', (_: AcpTurn) => `at ${String(session.effort())}`)
      },
      to_input: (turn) => turn,
      ...overrides,
    })
    return { app, built }
  }

  async function reply_to(session: Awaited<ReturnType<typeof open_session>>['session'], text: string): Promise<string> {
    await session.prompt(text)
    return (await read_chat(session)).updates.map((update) => JSON.stringify(update)).join('')
  }

  const picks = (options: ReadonlyArray<{ id: string; currentValue: unknown }> | null | undefined) =>
    options?.map((option) => [option.id, option.currentValue])

  it('reports mode, model and effort from session/new, in that order, starting on the first effort', async () => {
    const { app } = await effort_agent({ models: MODELS })
    const { agent } = connect_client(app)
    await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const response = await agent.request('session/new', { cwd: tmpdir(), mcpServers: [] })
    expect(picks(response.configOptions)).toEqual([
      ['mode', 'manual'],
      ['model', 'sonnet'],
      ['effort', 'low'],
    ])
    expect(response.configOptions?.[2]).toStrictEqual({
      id: 'effort',
      name: 'Effort',
      description: 'How hard the model thinks on the next turn',
      category: 'thought_level',
      type: 'select',
      currentValue: 'low',
      options: [
        { value: 'low', name: 'Quick' },
        { value: 'high', name: 'high' },
      ],
    })
  })

  it('starts a session on default_effort, and lists mode then effort for an agent with no models', async () => {
    const { app } = await effort_agent({ default_effort: 'high' })
    const { agent } = connect_client(app)
    await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const response = await agent.request('session/new', { cwd: tmpdir(), mcpServers: [] })
    expect(picks(response.configOptions)).toEqual([
      ['mode', 'manual'],
      ['effort', 'high'],
    ])
  })

  it('lists the same three, in the same order, in the update a mode switch sends', async () => {
    const updates: SessionUpdate[] = []
    const client_app = client().onNotification('session/update', (ctx) => {
      updates.push(ctx.params.update)
    })
    const { app } = await effort_agent({ models: MODELS })
    const { agent, session } = await open_session(app, { client: client_app })
    await agent.request('session/set_config_option', { sessionId: session.sessionId, configId: 'effort', value: 'high' })
    await agent.request('session/set_mode', { sessionId: session.sessionId, modeId: 'auto' })
    await expect.poll(() => updates.length).toBe(2)
    const update = updates.find((entry) => entry.sessionUpdate === 'config_option_update')
    expect(picks(update?.sessionUpdate === 'config_option_update' ? update.configOptions : undefined)).toEqual([
      ['mode', 'auto'],
      ['model', 'sonnet'],
      ['effort', 'high'],
    ])
  })

  it('changes the effort and reports all three, and the next turn reads it with no flow built again', async () => {
    const { app, built } = await effort_agent({ models: MODELS })
    const { agent, session } = await open_session(app)
    expect(await reply_to(session, 'first')).toContain('at low')
    const response = await agent.request('session/set_config_option', {
      sessionId: session.sessionId,
      configId: 'effort',
      value: 'high',
    })
    expect(picks(response.configOptions)).toEqual([
      ['mode', 'manual'],
      ['model', 'sonnet'],
      ['effort', 'high'],
    ])
    expect(built).toHaveLength(1)
    expect(built[0]?.effort()).toBe('high')
    expect(await reply_to(session, 'second')).toContain('at high')
    expect(built).toHaveLength(1)
  })

  it('refuses an effort it does not offer with invalid params naming the ones it does, and keeps the one it had', async () => {
    const { app, built } = await effort_agent()
    const { agent, session } = await open_session(app)
    await expect(
      agent.request('session/set_config_option', { sessionId: session.sessionId, configId: 'effort', value: 'max' }),
    ).rejects.toMatchObject({
      code: -32602,
      message: 'Invalid params: unknown effort "max"; choose one of low, high',
      data: { value: 'max' },
    })
    expect(built[0]?.effort()).toBe('low')
  })

  it('names every option the session has when refusing an unknown one', async () => {
    const all = await effort_agent({ models: MODELS })
    const three = await open_session(all.app)
    await expect(
      three.agent.request('session/set_config_option', { sessionId: three.session.sessionId, configId: 'speed', value: 'fast' }),
    ).rejects.toMatchObject({
      code: -32602,
      message: 'Invalid params: unknown config option speed; the options are mode, model and effort',
      data: { configId: 'speed' },
    })
    const some = await effort_agent()
    const two = await open_session(some.app)
    await expect(
      two.agent.request('session/set_config_option', { sessionId: two.session.sessionId, configId: 'model', value: 'gpt' }),
    ).rejects.toThrow('unknown config option model; the options are mode and effort')
  })

  it('refuses an effort pick from an agent that offers no efforts, as it would any unknown option', async () => {
    const built: AcpSession[] = []
    const app = await acp_agent({
      name: 'test-agent',
      flow: (session) => {
        built.push(session)
        return step('noop', () => '')
      },
    })
    const { agent, session } = await open_session(app)
    await expect(
      agent.request('session/set_config_option', { sessionId: session.sessionId, configId: 'effort', value: 'high' }),
    ).rejects.toThrow('unknown config option effort; the only one is mode')
    expect(built[0]?.effort()).toBeUndefined()
  })

  it.each<[string, Partial<ServeAcpConfig<AcpTurn, string>>, string]>([
    ['an empty efforts', { efforts: [] }, 'acp_agent: efforts is empty; list at least one effort, or leave efforts out'],
    [
      'an effort listed twice',
      { efforts: [{ id: 'low' }, { id: 'low' }] },
      'acp_agent: efforts lists "low" twice; give each effort its own id',
    ],
    [
      'a default_effort the efforts leave out',
      { default_effort: 'max' },
      `acp_agent: default_effort "max" isn't one of the efforts (low, high); add it to efforts or leave default_effort out`,
    ],
    [
      'a default_effort without efforts',
      { efforts: undefined, default_effort: 'high' },
      'acp_agent: default_effort is set without efforts; list the efforts a session can run at, or leave default_effort out',
    ],
  ])('throws as it is built for %s', async (_, overrides, expected) => {
    await expect(effort_agent(overrides)).rejects.toThrow(new Error(expected))
  })

  it('throws as it is built for efforts with a flow built once, saying to read session.effort()', async () => {
    await expect(acp_agent({ name: 'test-agent', efforts: EFFORTS, flow: step('noop', () => '') })).rejects.toThrow(
      "acp_agent: efforts needs flow to be a function of the session, since a flow built once can't read the effort; build the flow from the session and read session.effort() as each turn starts",
    )
  })

  describe('in a store', () => {
    /** A session as 0.19.4 stored one, with no effort, plus `fields`. */
    const kept = (fields: Partial<AcpStoredSession> = {}): AcpStoredSession => ({
      id: 'kept',
      cwd: tmpdir(),
      additional_directories: [],
      mode: 'manual',
      title: null,
      updated_at: '2026-10-31T12:00:00.000Z',
      history: [{ role: 'user', text: 'hello' }],
      usage: { context_tokens: 0, cost_usd: 0, priced: false },
      ...fields,
    })

    async function resumed(fields: Partial<AcpStoredSession>) {
      const store = filesystem_session_store({ root_dir: await scratch() })
      await store.save(kept(fields))
      const { app, built } = await effort_agent({ session_store: store, default_effort: 'high' })
      const { agent } = connect_client(app)
      await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
      const response = await agent.request('session/resume', { sessionId: 'kept', cwd: tmpdir() })
      return { effort: response.configOptions?.find((option) => option.id === 'effort')?.currentValue, built }
    }

    it('saves an effort pick, and a session loaded after a restart starts on it', async () => {
      const root_dir = await scratch()
      const make = () => effort_agent({ session_store: filesystem_session_store({ root_dir }) })
      const first = await make()
      const { agent, session } = await open_session(first.app)
      await reply_to(session, 'hello')
      expect(await filesystem_session_store({ root_dir }).load(session.sessionId)).toMatchObject({ effort: 'low' })
      await agent.request('session/set_config_option', { sessionId: session.sessionId, configId: 'effort', value: 'high' })
      expect(await filesystem_session_store({ root_dir }).load(session.sessionId)).toMatchObject({ effort: 'high' })
      const second = await make()
      const reopened = connect_client(second.app)
      await reopened.agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
      const response = await reopened.agent.request('session/load', { sessionId: session.sessionId, cwd: tmpdir(), mcpServers: [] })
      expect(picks(response.configOptions)).toEqual([
        ['mode', 'manual'],
        ['effort', 'high'],
      ])
      expect(second.built[0]?.effort()).toBe('high')
    })

    it('starts a session stored with its effort on that effort', async () => {
      const { effort, built } = await resumed({ effort: 'low' })
      expect(effort).toBe('low')
      expect(built[0]?.effort()).toBe('low')
    })

    it('starts a session stored without an effort on default_effort', async () => {
      expect((await resumed({})).effort).toBe('high')
    })

    it('starts a session whose effort the agent no longer offers on default_effort', async () => {
      expect((await resumed({ effort: 'retired' })).effort).toBe('high')
    })

    it('keeps no effort for an agent that offers none', async () => {
      const root_dir = await scratch()
      const app = await acp_agent({
        name: 'test-agent',
        flow: step('noop', () => 'ok'),
        session_store: filesystem_session_store({ root_dir }),
      })
      const { session } = await open_session(app)
      await session.prompt('hello')
      await read_turn(session)
      expect(await filesystem_session_store({ root_dir }).load(session.sessionId)).not.toHaveProperty('effort')
    })
  })
})

describe('acp_agent: updates a flow sends with acp_send', () => {
  const relayed_card: SessionUpdate = { sessionUpdate: 'tool_call', toolCallId: 'child-1', title: 'Read a file', kind: 'read', status: 'pending' }

  /**
   * An agent whose first turn sends `updates` with `acp_send` and whose
   * later turns record the history they were handed.
   */
  async function relaying(updates: ReadonlyArray<unknown>, overrides: Partial<ServeAcpConfig<AcpTurn, string>> = {}) {
    const histories: AcpHistoryEntry[][] = []
    const app = await acp_agent({
      name: 'test-agent',
      flow: step('relay', (turn: AcpTurn, ctx) => {
        histories.push(structuredClone([...turn.history]))
        if (histories.length > 1) return ''
        // A relay passes on its child's JSON as it came, checked or not.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        for (const update of updates) acp_send(ctx, update as SessionUpdate)
        return ''
      }),
      to_input: (turn) => turn,
      ...overrides,
    })
    return { app, histories }
  }

  it('reaches the client unchanged but for the session id, in the order sent', async () => {
    const seen: Array<{ sessionId: string; update: SessionUpdate }> = []
    const client_app = client().onNotification('session/update', (ctx) => {
      seen.push(ctx.params)
    })
    const sent = [message('from '), relayed_card, message('the child'), thought('hm')]
    const { app } = await relaying(sent)
    const { agent, session } = await open_session(app, { client: client_app })
    await expect(agent.request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'go' }] })).resolves.toEqual({
      stopReason: 'end_turn',
    })
    const chat = seen.filter(({ update }) => !is_session_info(update))
    expect(chat).toStrictEqual(sent.map((update) => ({ sessionId: session.sessionId, update })))
  })

  it('counts a message chunk sent that way as the reply, which the next turn finds in its history', async () => {
    const { app, histories } = await relaying([message('from '), relayed_card, message('the child')], { to_text: () => 'never sent' })
    const { session } = await open_session(app)
    await session.prompt('go')
    expect((await read_chat(session)).updates).toEqual([message('from '), relayed_card, message('the child')])
    await session.prompt('again')
    await read_chat(session)
    expect(histories[1]).toEqual([
      { role: 'user', text: 'go' },
      { role: 'agent', text: 'from \n\nthe child' },
    ])
  })

  it('keeps the update with the turn in a store that keeps turns', async () => {
    const store = filesystem_session_store({ root_dir: await scratch() })
    const { app } = await relaying([relayed_card, message('done')], { session_store: store })
    const { session } = await open_session(app)
    await session.prompt('go')
    await read_chat(session)
    expect(await store.load_turns(session.sessionId, 1)).toEqual([
      [{ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'go' } }, relayed_card, message('done')],
    ])
  })

  it('sends nothing after a cancel', async () => {
    const app = await acp_agent({
      name: 'test-agent',
      flow: step('relay', async (_: string, ctx) => {
        acp_send(ctx, message('before'))
        await until_aborted(ctx.abort)
        acp_send(ctx, message('after'))
        return 'finished anyway'
      }),
    })
    const { agent, session } = await open_session(app)
    const response = session.prompt('go')
    expect((await read_until(session, is_message)).filter((update) => !is_session_info(update))).toEqual([message('before')])
    await agent.notify('session/cancel', { sessionId: session.sessionId })
    await expect(response).resolves.toEqual({ stopReason: 'cancelled' })
    expect(await read_chat(session)).toEqual({ updates: [], stop_reason: 'cancelled' })
  })

  it('reaches a custom to_updates that falls back to to_session_updates', async () => {
    const { app } = await relaying([message('relayed')], {
      to_updates: (event, state) => (event.kind === 'span_end' ? [thought('a span closed')] : to_session_updates(event, state)),
    })
    const { session } = await open_session(app)
    await session.prompt('go')
    const { updates } = await read_chat(session)
    expect(updates).toContainEqual(message('relayed'))
    expect(updates).toContainEqual(thought('a span closed'))
  })

  it('maps a malformed payload, and a message chunk with no content record, to nothing, and the turn still ends', async () => {
    const { app, histories } = await relaying(
      ['not an update', { content: { type: 'text', text: 'no kind' } }, { sessionUpdate: 'agent_message_chunk' }, message('kept')],
    )
    const { session } = await open_session(app)
    await session.prompt('go')
    expect(await read_chat(session)).toEqual({ updates: [message('kept')], stop_reason: 'end_turn' })
    await session.prompt('again')
    await read_chat(session)
    expect(histories[1]).toEqual([
      { role: 'user', text: 'go' },
      { role: 'agent', text: 'kept' },
    ])
  })
})

describe('acp_agent: a stop reason a flow names with acp_stop', () => {
  type Named = Parameters<typeof acp_stop>[1]

  /** A flow that runs `moves` in order: a named reason, a model call's finish, or a schema call that throws. */
  function naming(moves: ReadonlyArray<{ name: Named } | { finish: string } | { incomplete: 'length' | 'max_steps' | 'content_filter' }>) {
    return step('naming', (_: string, ctx) => {
      for (const move of moves) {
        if ('name' in move) acp_stop(ctx, move.name)
        else if ('finish' in move) ctx.trajectory.record(finish_event(move.finish))
        else throw new incomplete_generation_error(move.incomplete, '{"half":')
      }
      return 'ok'
    })
  }

  async function stop_reason_of_turn(moves: Parameters<typeof naming>[0]): Promise<string> {
    const app = await acp_agent({ name: 'test-agent', flow: naming(moves) })
    const { session } = await open_session(app)
    return (await session.prompt('go')).stopReason
  }

  it.each<Named>(['max_tokens', 'max_turn_requests', 'refusal', 'end_turn'])('ends the turn %s when the flow names it', async (reason) => {
    expect(await stop_reason_of_turn([{ name: reason }])).toBe(reason)
  })

  it('still sends the reply of a turn whose flow named a reason', async () => {
    const app = await acp_agent({ name: 'test-agent', flow: naming([{ name: 'max_tokens' }]) })
    const { session } = await open_session(app)
    await session.prompt('go')
    expect(await read_chat(session)).toEqual({ updates: [message('ok')], stop_reason: 'max_tokens' })
  })

  it('takes the later of two named reasons', async () => {
    expect(await stop_reason_of_turn([{ name: 'max_tokens' }, { name: 'max_turn_requests' }])).toBe('max_turn_requests')
    expect(await stop_reason_of_turn([{ name: 'max_tokens' }, { name: 'end_turn' }])).toBe('end_turn')
  })

  it("lets a model call that finishes after a named reason decide the turn's", async () => {
    expect(await stop_reason_of_turn([{ name: 'max_tokens' }, { finish: 'stop' }])).toBe('end_turn')
    expect(await stop_reason_of_turn([{ name: 'end_turn' }, { finish: 'max_steps' }])).toBe('max_turn_requests')
  })

  it('lets a reason named after a model call finished decide it instead', async () => {
    expect(await stop_reason_of_turn([{ finish: 'stop' }, { name: 'max_tokens' }])).toBe('max_tokens')
    expect(await stop_reason_of_turn([{ finish: 'length' }, { name: 'end_turn' }])).toBe('end_turn')
  })

  it("lets a schema call that throws after a named reason decide the turn's", async () => {
    expect(await stop_reason_of_turn([{ name: 'end_turn' }, { incomplete: 'length' }])).toBe('max_tokens')
    expect(await stop_reason_of_turn([{ name: 'max_tokens' }, { incomplete: 'max_steps' }])).toBe('max_turn_requests')
    expect(await stop_reason_of_turn([{ name: 'max_tokens' }, { finish: 'stop' }, { incomplete: 'content_filter' }])).toBe('refusal')
  })

  it('answers cancelled for a turn cancelled after its flow named a reason', async () => {
    const named = Promise.withResolvers<void>()
    const app = await acp_agent({
      name: 'test-agent',
      flow: step('naming', async (_: string, ctx) => {
        acp_send(ctx, message('partial'))
        acp_stop(ctx, 'max_tokens')
        named.resolve()
        await until_aborted(ctx.abort)
        return 'finished anyway'
      }),
    })
    const { agent, session } = await open_session(app)
    const turn = session.prompt('go')
    await named.promise
    await read_until(session, is_message)
    await agent.notify('session/cancel', { sessionId: session.sessionId })
    await expect(turn).resolves.toEqual({ stopReason: 'cancelled' })
  })

  it('ignores a reason a flow cannot name, cancelled included', async () => {
    const app = await acp_agent({
      name: 'test-agent',
      flow: step('naming', (_: string, ctx) => {
        ctx.emit({ acp: 'stop', reason: 'cancelled' })
        ctx.emit({ acp: 'stop', reason: 'tired' })
        return 'ok'
      }),
    })
    const { session } = await open_session(app)
    await expect(session.prompt('go')).resolves.toEqual({ stopReason: 'end_turn' })
  })

  it('keeps a turn with a named refusal out of the history and leaves no transcript, and keeps any other named turn', async () => {
    const store = filesystem_session_store({ root_dir: await scratch() })
    const histories: AcpHistoryEntry[][] = []
    const reasons: Named[] = ['refusal', 'max_tokens']
    const app = await acp_agent({
      name: 'test-agent',
      session_store: store,
      flow: step('naming', (turn: AcpTurn, ctx) => {
        histories.push(structuredClone([...turn.history]))
        acp_send(ctx, message(`reply ${histories.length}`))
        const reason = reasons.shift()
        if (reason !== undefined) acp_stop(ctx, reason)
        return ''
      }),
      to_input: (turn) => turn,
    })
    const { session } = await open_session(app)
    await expect(session.prompt('refused')).resolves.toEqual({ stopReason: 'refusal' })
    expect(await store.list()).toEqual([])
    await expect(session.prompt('cut short')).resolves.toEqual({ stopReason: 'max_tokens' })
    await expect(session.prompt('fine')).resolves.toEqual({ stopReason: 'end_turn' })
    expect(histories[1]).toEqual([])
    expect(histories[2]).toEqual([
      { role: 'user', text: 'cut short' },
      { role: 'agent', text: 'reply 2' },
    ])
    expect(await store.load_turns(session.sessionId, 5)).toEqual([
      [{ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'cut short' } }, message('reply 2')],
      [{ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'fine' } }, message('reply 3')],
    ])
  })
})

describe('acp_agent: close hooks', () => {
  const files: McpServer = { name: 'files', command: '/bin/files-mcp', args: [], env: [] }

  /** Have the next MCP connection log `mcp closed` to `log` as it closes. */
  function log_mcp_close(log: string[]): void {
    vi.mocked(mcp_client).mockResolvedValue({
      tools: [],
      close: async () => {
        log.push('mcp closed')
      },
      resources: {
        list: async () => [],
        templates: async () => [],
        read: async () => [],
        subscribe: async () => {},
        unsubscribe: async () => {},
        on_list_changed: async () => {},
      },
    })
  }

  /** A hook that logs `name` once a timer tick has passed, so a hook run beside it would log first. */
  const slow = (log: string[], name: string) => async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 5))
    log.push(name)
  }

  /**
   * An agent whose flow builder hands each session and the log to
   * `register`, and whose flow echoes.
   */
  async function hooked(
    register: (session: AcpSession, log: string[]) => void | Promise<void>,
    overrides: Partial<ServeAcpConfig<string, string>> = {},
  ) {
    const log: string[] = []
    const built: AcpSession[] = []
    const config: ServeAcpConfig<string, string> = {
      name: 'test-agent',
      flow: async (session) => {
        built.push(session)
        await register(session, log)
        return step('echo', (text: string) => text)
      },
      ...overrides,
    }
    return { config, log, built }
  }

  it('runs each hook once on session/close, in the order registered, each after the one before it has finished', async () => {
    const { config, log } = await hooked((session, lines) => {
      session.on_close(slow(lines, 'first'))
      session.on_close(() => {
        lines.push('second')
      })
      session.on_close(slow(lines, 'third'))
    })
    const { agent, session } = await open_session(await acp_agent(config))
    expect(log).toEqual([])
    await agent.request('session/close', { sessionId: session.sessionId })
    expect(log).toEqual(['first', 'second', 'third'])
  })

  it('runs each hook once on session/delete', async () => {
    const { config, log } = await hooked(
      (session, lines) => {
        session.on_close(slow(lines, 'stopped'))
      },
      { session_store: filesystem_session_store({ root_dir: await scratch() }) },
    )
    const { agent, session } = await open_session(await acp_agent(config))
    await session.prompt('keep me')
    await read_turn(session)
    await agent.request('session/delete', { sessionId: session.sessionId })
    expect(log).toEqual(['stopped'])
  })

  it('runs each hook once when the connection closes, for every session it held, and not again for one already closed', async () => {
    const { config, log } = await hooked((session, lines) => {
      session.on_close(slow(lines, `stopped ${session.id}`))
    })
    const { app, drained } = await acp_agent_with_drain(config)
    const { agent, session, agent_connection } = await open_session(app)
    const second = await agent.request('session/new', { cwd: tmpdir(), mcpServers: [] })
    const third = await agent.request('session/new', { cwd: tmpdir(), mcpServers: [] })
    await agent.request('session/close', { sessionId: third.sessionId })
    expect(log).toEqual([`stopped ${third.sessionId}`])
    agent_connection.close()
    await drained
    expect(log.toSorted()).toEqual([session.sessionId, second.sessionId, third.sessionId].map((id) => `stopped ${id}`).toSorted())
  })

  it("runs the hooks after the session's last turn has settled and its save is done, and before its MCP servers close", async () => {
    const store = filesystem_session_store({ root_dir: await scratch() })
    const log: string[] = []
    log_mcp_close(log)
    const started = Promise.withResolvers<void>()
    const app = await acp_agent({
      name: 'test-agent',
      mcp_servers: true,
      session_store: { ...store, save: async (stored) => {
        await store.save(stored)
        log.push('saved')
      } },
      flow: (session) => {
        session.on_close(slow(log, 'hook'))
        return step('stall', async (_: string, ctx) => {
          started.resolve()
          await until_aborted(ctx.abort)
          await new Promise((resolve) => setTimeout(resolve, 5))
          log.push('turn settled')
          throw ctx.abort.reason
        })
      },
    })
    const { agent, session } = await open_session(app, { session: { mcpServers: [files] } })
    void session.prompt('go').catch(() => undefined)
    await started.promise
    await agent.request('session/close', { sessionId: session.sessionId })
    expect(log).toEqual(['turn settled', 'saved', 'hook', 'mcp closed'])
  })

  it('reports a hook that throws on stderr, runs the next one, and still closes the session', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const { config, log } = await hooked((session, lines) => {
      session.on_close(() => {
        throw new Error('the child would not stop')
      })
      session.on_close(() => Promise.reject(new Error('nor would this one')))
      session.on_close(() => {
        lines.push('ran anyway')
      })
    })
    const { agent, session } = await open_session(await acp_agent(config))
    await expect(agent.request('session/close', { sessionId: session.sessionId })).resolves.toEqual({})
    expect(log).toEqual(['ran anyway'])
    expect(stderr.mock.calls.map(([line]) => line)).toEqual([
      `fascicle/acp: an on_close function of session ${session.sessionId} failed: the child would not stop; the session closed anyway\n`,
      `fascicle/acp: an on_close function of session ${session.sessionId} failed: nor would this one; the session closed anyway\n`,
    ])
  })

  it('runs a hook registered while the hooks run, after the ones already waiting', async () => {
    const { config, log } = await hooked((session, lines) => {
      session.on_close(async () => {
        await slow(lines, 'first')()
        session.on_close(() => {
          lines.push('added by first')
        })
      })
      session.on_close(slow(lines, 'second'))
    })
    const { agent, session } = await open_session(await acp_agent(config))
    await agent.request('session/close', { sessionId: session.sessionId })
    expect(log).toEqual(['first', 'second', 'added by first'])
  })

  it('runs a hook registered after its session closed at once, and reports one that throws', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const { config, log, built } = await hooked(() => {})
    const { agent, session } = await open_session(await acp_agent(config))
    await agent.request('session/close', { sessionId: session.sessionId })
    built[0]?.on_close(() => {
      log.push('late')
    })
    expect(log).toEqual(['late'])
    built[0]?.on_close(() => {
      throw new Error('too late to stop')
    })
    await expect.poll(() => stderr.mock.calls.length).toBe(1)
    expect(stderr.mock.calls[0]?.[0]).toBe(
      `fascicle/acp: an on_close function of session ${session.sessionId} failed: too late to stop; the session closed anyway\n`,
    )
  })

  it('keeps a hook registered before the close waiting until the close', async () => {
    const { config, log, built } = await hooked(() => {})
    const { agent, session } = await open_session(await acp_agent(config))
    built[0]?.on_close(() => {
      log.push('registered between turns')
    })
    await session.prompt('hello')
    await read_turn(session)
    expect(log).toEqual([])
    await agent.request('session/close', { sessionId: session.sessionId })
    expect(log).toEqual(['registered between turns'])
  })

  it('runs the hooks of a builder that registers one and then throws, before its MCP servers close and the session is refused', async () => {
    const log: string[] = []
    log_mcp_close(log)
    const app = await acp_agent({
      name: 'test-agent',
      mcp_servers: true,
      flow: (session) => {
        session.on_close(slow(log, 'child stopped'))
        throw new Error('no flow for you')
      },
    })
    const { agent } = connect_client(app)
    await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const refused = agent.request('session/new', { cwd: tmpdir(), mcpServers: [files] }).then(
      () => 'opened',
      (err: unknown) => {
        log.push('refused')
        return err instanceof Error ? err.message : String(err)
      },
    )
    expect(await refused).toBe('Internal error: no flow for you')
    expect(log).toEqual(['child stopped', 'mcp closed', 'refused'])
  })

  it('closes a session whose builder returns after the connection closed, hooks then MCP servers, and refuses it', async () => {
    const log: string[] = []
    log_mcp_close(log)
    const building = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { app, drained } = await acp_agent_with_drain({
      name: 'test-agent',
      mcp_servers: true,
      flow: async (session) => {
        session.on_close(slow(log, 'child stopped'))
        building.resolve()
        await release.promise
        log.push('built')
        return step('echo', (text: string) => text)
      },
    })
    const { agent, agent_connection } = connect_client(app)
    await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    void agent.request('session/new', { cwd: tmpdir(), mcpServers: [files] }).catch(() => undefined)
    await building.promise
    agent_connection.close()
    await agent_connection.closed
    let settled = false
    void drained.then(() => {
      settled = true
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(settled).toBe(false)
    expect(log).toEqual([])
    release.resolve()
    await drained
    expect(log).toEqual(['built', 'child stopped', 'mcp closed'])
  })

  it('waits, in the drain, on a session/close still in flight when the connection closes', async () => {
    const release = Promise.withResolvers<void>()
    const hook_started = Promise.withResolvers<void>()
    const { config, log } = await hooked((session, lines) => {
      session.on_close(async () => {
        hook_started.resolve()
        await release.promise
        lines.push('stopped')
      })
    })
    const { app, drained } = await acp_agent_with_drain(config)
    const { agent, session, agent_connection } = await open_session(app)
    void agent.request('session/close', { sessionId: session.sessionId }).catch(() => undefined)
    await hook_started.promise
    agent_connection.close()
    await agent_connection.closed
    let settled = false
    void drained.then(() => {
      settled = true
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(settled).toBe(false)
    release.resolve()
    await drained
    expect(log).toEqual(['stopped'])
  })

  it('refuses a session whose login check ends after the connection closed, before it connects or builds anything', async () => {
    vi.mocked(mcp_client).mockClear()
    const checking = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { config, built } = await hooked(() => {}, {
      mcp_servers: true,
      auth: {
        name: 'Example API key',
        instructions: 'set EXAMPLE_API_KEY',
        ready: async () => {
          checking.resolve()
          await release.promise
          return true
        },
      },
    })
    const { app, drained } = await acp_agent_with_drain(config)
    const { agent, agent_connection } = connect_client(app)
    await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    void agent.request('session/new', { cwd: tmpdir(), mcpServers: [files] }).catch(() => undefined)
    await checking.promise
    agent_connection.close()
    await agent_connection.closed
    await drained
    release.resolve()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(mcp_client).not.toHaveBeenCalled()
    expect(built).toEqual([])
  })

  it('opens a session loaded while it is still closing only once its close has finished', async () => {
    const release = Promise.withResolvers<void>()
    const hook_started = Promise.withResolvers<void>()
    const { config, log } = await hooked(
      (session, lines) => {
        lines.push('built')
        session.on_close(async () => {
          hook_started.resolve()
          await release.promise
          lines.push('stopped')
        })
      },
      { session_store: filesystem_session_store({ root_dir: await scratch() }) },
    )
    const { agent, session } = await open_session(await acp_agent(config))
    await session.prompt('keep me')
    await read_turn(session)
    const closed = agent.request('session/close', { sessionId: session.sessionId })
    await hook_started.promise
    const loaded = agent.request('session/load', { sessionId: session.sessionId, cwd: tmpdir(), mcpServers: [] })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(log).toEqual(['built'])
    release.resolve()
    await closed
    await loaded
    expect(log).toEqual(['built', 'stopped', 'built'])
  })

  /** A store that holds one session, which has had a turn, and that session's id. */
  async function stored_session() {
    const session_store = filesystem_session_store({ root_dir: await scratch() })
    const { session } = await open_session(await acp_agent({ name: 'test-agent', flow: reply_step(), session_store }))
    await session.prompt('keep me')
    return { session_store, sessionId: session.sessionId }
  }

  it('closes a session that a load is still opening when its close arrives, hooks then MCP servers', async () => {
    const { session_store, sessionId } = await stored_session()
    const building = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { config, log } = await hooked(
      async (session, lines) => {
        session.on_close(slow(lines, 'child stopped'))
        building.resolve()
        await release.promise
        lines.push('built')
      },
      { mcp_servers: true, session_store },
    )
    log_mcp_close(log)
    const { agent } = await connect_collecting(await acp_agent(config))
    const loaded = agent.request('session/load', { sessionId, cwd: tmpdir(), mcpServers: [files] })
    await building.promise
    const closed = agent.request('session/close', { sessionId })
    // A round trip after the close, so the agent has had it before the load goes on.
    await agent.request('session/list', {})
    release.resolve()
    await Promise.all([loaded, closed])
    expect(log).toEqual(['built', 'child stopped', 'mcp closed'])
  })

  it('closes a session whose load is still waiting for the login when its close arrives', async () => {
    const { session_store, sessionId } = await stored_session()
    const checking = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { config, log } = await hooked(
      (session, lines) => {
        lines.push('built')
        session.on_close(() => {
          lines.push('stopped')
        })
      },
      {
        session_store,
        auth: {
          name: 'Example API key',
          instructions: 'set EXAMPLE_API_KEY',
          ready: async () => {
            checking.resolve()
            await release.promise
            return true
          },
        },
      },
    )
    const { agent } = await connect_collecting(await acp_agent(config))
    const loaded = agent.request('session/load', { sessionId, cwd: tmpdir(), mcpServers: [] })
    await checking.promise
    const closed = agent.request('session/close', { sessionId })
    await agent.request('session/list', {})
    release.resolve()
    await Promise.all([loaded, closed])
    expect(log).toEqual(['built', 'stopped'])
  })

  it('settles the drain of a connection that held no session, and only once it has closed', async () => {
    const { app, drained } = await acp_agent_with_drain({ name: 'test-agent', flow: step('echo', (text: string) => text) })
    const { agent, agent_connection } = connect_client(app)
    await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    let settled = false
    void drained.then(() => {
      settled = true
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(settled).toBe(false)
    agent_connection.close()
    await expect(drained).resolves.toBeUndefined()
  })

  it('still returns the bare app from acp_agent, and keeps the drain out of the public barrel', async () => {
    const config = { name: 'test-agent', flow: step('echo', (text: string) => text) }
    const app = await acp_agent(config)
    const built = await acp_agent_with_drain(config)
    expect(Object.keys(built).toSorted()).toEqual(['app', 'drained'])
    expect(built.drained).toBeInstanceOf(Promise)
    expect(app).not.toHaveProperty('drained')
    expect(app).not.toHaveProperty('app')
    expect(Object.getPrototypeOf(app)).toBe(Object.getPrototypeOf(built.app))
    expect(typeof app.connect).toBe('function')
    expect(barrel).not.toHaveProperty('acp_agent_with_drain')
    expect(barrel.acp_agent).toBe(acp_agent)
  })
})

describe('acp_agent: a request a flow sends the client with session.request', () => {
  type Seen = { method: string; params: unknown }

  /**
   * A client that records, in the order they arrive, every update and every
   * request it's sent, and answers each request with what `answer` returns.
   */
  function answering_client(answer: (seen: Seen, signal: AbortSignal) => unknown = () => ({ content: 'file text' })) {
    const arrived: Array<Seen | SessionUpdate> = []
    const requests: Seen[] = []
    const client_app = client()
      .onNotification('session/update', (ctx) => {
        if (!is_session_info(ctx.params.update)) arrived.push(ctx.params.update)
      })
      .onRequest('*', (ctx) => {
        const seen = { method: ctx.method, params: ctx.params }
        arrived.push(seen)
        requests.push(seen)
        return answer(seen, ctx.signal)
      })
    return { client_app, arrived, requests }
  }

  /**
   * An agent whose flow hands each turn's session and context to `body`
   * and answers with what it returns, recording each session it's built for.
   */
  async function requesting(body: (session: AcpSession, ctx: RunContext) => Promise<string>, overrides: Partial<ServeAcpConfig<string, string>> = {}) {
    const built: AcpSession[] = []
    const app = await acp_agent({
      name: 'test-agent',
      flow: (session) => {
        built.push(session)
        return step('relay', (_: string, ctx) => body(session, ctx))
      },
      ...overrides,
    })
    return { app, built }
  }

  const outcome_of = (work: Promise<unknown>): Promise<string> =>
    work.then(
      (value) => `resolved ${JSON.stringify(value)}`,
      (err: unknown) => `rejected ${err instanceof Error ? err.message : String(err)}`,
    )

  it("reaches the client under the session's own id in place of the one given, and resolves with the client's result", async () => {
    const { client_app, requests } = answering_client()
    const { app } = await requesting(async (session, ctx) =>
      JSON.stringify(await session.request('fs/read_text_file', { sessionId: 'the-childs-id', path: '/work/a.ts' }, ctx.abort)),
    )
    const { session } = await open_session(app, { client: client_app })
    await session.prompt('go')
    expect((await read_chat(session)).updates).toEqual([message('{"content":"file text"}')])
    expect(requests).toStrictEqual([{ method: 'fs/read_text_file', params: { sessionId: session.sessionId, path: '/work/a.ts' } }])
  })

  it('takes any method, with no list of its own', async () => {
    const { client_app, requests } = answering_client(() => ({ took: 'it' }))
    const { app } = await requesting(async (session, ctx) => JSON.stringify(await session.request('x/not_in_the_protocol', { n: 1 }, ctx.abort)))
    const { session } = await open_session(app, { client: client_app })
    await session.prompt('go')
    expect((await read_chat(session)).updates).toEqual([message('{"took":"it"}')])
    expect(requests).toStrictEqual([{ method: 'x/not_in_the_protocol', params: { n: 1, sessionId: session.sessionId } }])
  })

  it("rejects with the client's error, its code and its data intact", async () => {
    const { client_app } = answering_client(() => {
      throw new RequestError(-32002, 'Resource not found', { path: '/gone' })
    })
    const caught: unknown[] = []
    const { app } = await requesting(async (session, ctx) => {
      await session.request('fs/read_text_file', { path: '/gone' }, ctx.abort).catch((err: unknown) => caught.push(err))
      return 'done'
    })
    const { session } = await open_session(app, { client: client_app })
    await session.prompt('go')
    await read_chat(session)
    expect(caught).toHaveLength(1)
    expect(caught[0]).toBeInstanceOf(RequestError)
    expect(caught[0]).toMatchObject({ code: -32002, data: { path: '/gone' } })
  })

  it('is withdrawn when its signal fires, and rejects with the reason at once though the client never answers', async () => {
    const withdrawn = Promise.withResolvers<void>()
    const { client_app, requests } = answering_client(
      (_, signal) =>
        new Promise(() => {
          signal.addEventListener('abort', () => withdrawn.resolve())
        }),
    )
    const stop = new AbortController()
    const { app } = await requesting(async (session) => {
      const asked = outcome_of(session.request('session/request_permission', {}, stop.signal))
      await expect.poll(() => requests.length).toBe(1)
      stop.abort(new Error('the child gave up'))
      return asked
    })
    const { session } = await open_session(app, { client: client_app })
    await session.prompt('go')
    expect((await read_chat(session)).updates).toEqual([message('rejected the child gave up')])
    await withdrawn.promise
  })

  it('reaches the client after an update sent with acp_send just before it', async () => {
    const { client_app, arrived } = answering_client()
    const { app } = await requesting(async (session, ctx) => {
      acp_send(ctx, message('before the request'))
      await session.request('fs/read_text_file', { path: '/work/a.ts' }, ctx.abort)
      acp_send(ctx, message('after the request'))
      return ''
    })
    const { session } = await open_session(app, { client: client_app })
    await session.prompt('go')
    await read_chat(session)
    expect(arrived).toStrictEqual([
      message('before the request'),
      { method: 'fs/read_text_file', params: { path: '/work/a.ts', sessionId: session.sessionId } },
      message('after the request'),
    ])
  })

  it.each<[string, (ctx: RunContext) => AbortSignal]>([
    ["the turn's signal", (ctx) => ctx.abort],
    ['a signal that never fires', () => new AbortController().signal],
  ])('rejects and sends nothing when the turn is cancelled while it waits its place, given %s', async (_, signal_for) => {
    const { client_app, requests } = answering_client()
    const cancel = new AbortController()
    const outcomes: string[] = []
    const { app } = await requesting(
      async (session, ctx) => {
        acp_send(ctx, message('queued ahead of the request'))
        const asked = outcome_of(session.request('fs/read_text_file', {}, signal_for(ctx)))
        cancel.abort(new Error('the agent was told to stop'))
        outcomes.push(await asked)
        return 'finished anyway'
      },
      { abort: cancel.signal },
    )
    const { session } = await open_session(app, { client: client_app })
    await expect(session.prompt('go')).resolves.toEqual({ stopReason: 'cancelled' })
    expect(outcomes).toEqual(['rejected the agent was told to stop'])
    expect(requests).toEqual([])
  })

  it('goes out at once between turns, before any turn and after one that was cancelled', async () => {
    const { client_app, requests } = answering_client()
    const cancel = new AbortController()
    const { app, built } = await requesting(
      async (_, ctx) => {
        cancel.abort(new Error('stop'))
        acp_send(ctx, message('never sent, so the client never catches up'))
        return 'finished anyway'
      },
      { abort: cancel.signal },
    )
    const { session } = await open_session(app, { client: client_app })
    const never = new AbortController().signal
    await expect(built[0]?.request('fs/read_text_file', { path: '/first' }, never)).resolves.toEqual({ content: 'file text' })
    await expect(session.prompt('go')).resolves.toEqual({ stopReason: 'cancelled' })
    await expect(built[0]?.request('fs/read_text_file', { path: '/second' }, never)).resolves.toEqual({ content: 'file text' })
    expect(requests.map(({ params }) => params)).toStrictEqual([
      { path: '/first', sessionId: session.sessionId },
      { path: '/second', sessionId: session.sessionId },
    ])
  })

  it('rejects naming the session once the session has closed, from a close hook too, and sends nothing', async () => {
    const { client_app, requests } = answering_client()
    const from_hook: string[] = []
    const { app, built } = await requesting(async () => 'ok')
    const { agent, session } = await open_session(app, { client: client_app })
    const never = new AbortController().signal
    built[0]?.on_close(async () => {
      from_hook.push(await outcome_of(built[0]?.request('terminal/kill', {}, never) ?? Promise.resolve()))
    })
    await agent.request('session/close', { sessionId: session.sessionId })
    const refusal = `rejected session ${session.sessionId} has closed, so terminal/kill was not sent to the client; send a request while the session is open`
    expect(from_hook).toEqual([refusal])
    expect(await outcome_of(built[0]?.request('terminal/kill', {}, never) ?? Promise.resolve())).toBe(refusal)
    expect(requests).toEqual([])
  })

  it('sends no request from a session whose builder threw', async () => {
    const { client_app, requests } = answering_client()
    const held: AcpSession[] = []
    const app = await acp_agent({
      name: 'test-agent',
      flow: (session) => {
        held.push(session)
        throw new Error('no flow for you')
      },
    })
    const { agent } = connect_client(app, client_app)
    await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    await expect(agent.request('session/new', { cwd: tmpdir(), mcpServers: [] })).rejects.toThrow('no flow for you')
    await expect(held[0]?.request('fs/read_text_file', {}, new AbortController().signal)).rejects.toThrow('has closed')
    expect(requests).toEqual([])
  })
})

describe('acp_agent: a relay of a scripted child, in the shape docs/acp-relay.md gives it', () => {
  type ChildEvent =
    | { readonly kind: 'update'; readonly update: SessionUpdate }
    | { readonly kind: 'notification'; readonly method: string }
    | {
        readonly kind: 'request'
        readonly method: string
        readonly params: Record<string, unknown>
        readonly answer: (result: unknown) => void
        readonly fail: (error: unknown) => void
      }
    | { readonly kind: 'stop'; readonly reason: 'end_turn' | 'max_tokens' | 'cancelled' }

  /**
   * A child agent that plays one script per prompt: two chunks, the two
   * updates a relay keeps to itself, a login notice, a permission request
   * whose answer it keeps, one more chunk, and a stop of `max_tokens`.
   */
  function scripted_child(log: string[]) {
    const answers: unknown[] = []
    return {
      answers,
      set_mode: async (mode: string) => {
        log.push(`mode ${mode}`)
      },
      prompt: async function* (text: string): AsyncIterable<ChildEvent> {
        log.push(`prompt ${text}`)
        yield { kind: 'update', update: message('child says ') }
        yield { kind: 'update', update: { sessionUpdate: 'usage_update', used: 9, size: 10 } }
        yield {
          kind: 'update',
          update: { sessionUpdate: 'config_option_update', configOptions: [] },
        }
        yield { kind: 'notification', method: '_child/login_status' }
        yield { kind: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'child-1', title: 'Edit a.ts', kind: 'edit', status: 'pending' } }
        const settle: { resolve?: (value: unknown) => void; reject?: (error: unknown) => void } = {}
        const answered = new Promise<unknown>((resolve, reject) => {
          settle.resolve = resolve
          settle.reject = reject
        })
        yield {
          kind: 'request',
          method: 'session/request_permission',
          params: {
            sessionId: 'the-childs-id',
            toolCall: { toolCallId: 'child-1' },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          },
          answer: (result) => settle.resolve?.(result),
          fail: (error) => settle.reject?.(error),
        }
        answers.push(await answered)
        yield { kind: 'update', update: message(`"${text}"`) }
        yield { kind: 'stop', reason: 'max_tokens' }
      },
      stop: async () => {
        log.push('stop')
      },
    }
  }

  it('forwards the chunks, asks the client, names the stop reason, and stops the child once on close', async () => {
    const log: string[] = []
    const started: Array<ReturnType<typeof scripted_child>> = []
    const children = new Map<string, Promise<ReturnType<typeof scripted_child>>>()
    const own_updates = new Set(['config_option_update', 'usage_update'])

    const child_of = (session: AcpSession) => {
      const running = children.get(session.id)
      if (running !== undefined) return running
      const child = scripted_child(log)
      started.push(child)
      const ready = child.set_mode(session.mode()).then(() => child)
      children.set(session.id, ready)
      session.on_close(async () => {
        children.delete(session.id)
        await (await ready).stop()
      })
      return ready
    }

    const app = await acp_agent({
      name: 'relay',
      models: [{ id: 'sonnet' }, { id: 'gpt' }],
      flow: (session) => {
        const child = child_of(session)
        return step('relay', async (turn: AcpTurn, ctx) => {
          for await (const event of (await child).prompt(turn.text)) {
            if (event.kind === 'update' && !own_updates.has(event.update.sessionUpdate)) acp_send(ctx, event.update)
            if (event.kind === 'request') await session.request(event.method, event.params, ctx.abort).then(event.answer, event.fail)
            if (event.kind === 'stop' && event.reason !== 'cancelled') acp_stop(ctx, event.reason)
          }
          return ''
        })
      },
      to_input: (turn) => turn,
    })

    const arrived: unknown[] = []
    const client_app = client()
      .onNotification('session/update', (ctx) => {
        if (ctx.params.update.sessionUpdate !== 'session_info_update') arrived.push(ctx.params.update)
      })
      .onRequest('session/request_permission', (ctx) => {
        arrived.push({ asked: ctx.params })
        return { outcome: { outcome: 'selected', optionId: 'allow' } }
      })
    const { agent, session } = await open_session(app, { client: client_app })

    await agent.request('session/set_config_option', { sessionId: session.sessionId, configId: 'model', value: 'gpt' })
    await session.prompt('fix it')
    const turn = await read_turn(session)

    expect(turn.stop_reason).toBe('max_tokens')
    expect(arrived).toStrictEqual([
      message('child says '),
      { sessionUpdate: 'tool_call', toolCallId: 'child-1', title: 'Edit a.ts', kind: 'edit', status: 'pending' },
      {
        asked: {
          sessionId: session.sessionId,
          toolCall: { toolCallId: 'child-1' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        },
      },
      message('"fix it"'),
    ])
    expect(started).toHaveLength(1)
    expect(started[0]?.answers).toStrictEqual([{ outcome: { outcome: 'selected', optionId: 'allow' } }])
    expect(log).toStrictEqual(['mode manual', 'prompt fix it'])

    await agent.request('session/close', { sessionId: session.sessionId })
    expect(log).toStrictEqual(['mode manual', 'prompt fix it', 'stop'])
    expect(children.size).toBe(0)
  })
})
