import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { client, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import type { ActiveSession, ClientConnection } from '@agentclientprotocol/sdk'
import { aborted_error, step } from '#core'
import { read_turn } from '../test/connect_client.js'
import { serve_streams } from '../serve_streams.js'
import type { AcpSession, ServeAcpConfig } from '../types.js'

type Served = {
  readonly client_connection: ClientConnection
  /** Closes the client's side of the pipe, the way stdin reaches EOF when a host hangs up. */
  readonly hang_up: () => Promise<void>
  readonly served: Promise<void>
}

/**
 * Serve `config` over a `TransformStream` pair, with a client on the other
 * end that writes ndjson the way a host writes to the agent's stdin.
 */
function serve(config: ServeAcpConfig<string, string>, shutdown?: AbortSignal): Served {
  const client_to_agent = new TransformStream<Uint8Array, Uint8Array>()
  const agent_to_client = new TransformStream<Uint8Array, Uint8Array>()
  const served = serve_streams(config, {
    input: client_to_agent.readable,
    output: agent_to_client.writable,
    shutdown,
  })
  const client_connection = client().connect(ndJsonStream(client_to_agent.writable, agent_to_client.readable))
  return { client_connection, hang_up: () => client_to_agent.writable.close(), served }
}

// A client initializes its connection once, then opens as many sessions on
// it as it likes.
async function initialize(connection: ClientConnection): Promise<void> {
  await connection.agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
}

function start_session(connection: ClientConnection): Promise<ActiveSession> {
  return connection.agent.buildSession({ cwd: tmpdir(), mcpServers: [] }).start()
}

async function open(connection: ClientConnection): Promise<ActiveSession> {
  await initialize(connection)
  return start_session(connection)
}

/**
 * Send a prompt without waiting on its answer. The agent stops reading when
 * its connection closes but leaves its output open, so an in-process client
 * never hears the answer; a real host sees the pipe close as the process
 * exits.
 */
function send_prompt(session: ActiveSession, text: string): void {
  void session.prompt(text).catch(() => undefined)
}

/**
 * A flow that waits for its turn's abort, logging when it starts and the
 * abort's reason when it ends, so a test can order the aborts against the
 * engine's disposal.
 */
function stalled_flow(log: string[]) {
  const started: Array<PromiseWithResolvers<void>> = [Promise.withResolvers(), Promise.withResolvers()]
  const flow = step('stall', async (text: string, ctx) => {
    started[log.filter((line) => line.startsWith('started')).length]?.resolve()
    log.push(`started ${text}`)
    await new Promise<void>((resolve) => {
      ctx.abort.addEventListener('abort', () => {
        const reason: unknown = ctx.abort.reason
        log.push(`aborted ${text}: ${reason instanceof Error ? reason.message : String(reason)}`)
        resolve()
      })
    })
    throw ctx.abort.reason
  })
  return { flow, started: Promise.all(started.map((d) => d.promise)) }
}

/** An engine whose dispose logs, and settles only when the test says so. */
function held_engine(log: string[]) {
  const release = Promise.withResolvers<void>()
  const engine = {
    dispose: async () => {
      log.push('dispose')
      await release.promise
      log.push('disposed')
    },
  }
  return { engine, release: () => release.resolve() }
}

/** Answer whether `promise` has settled, after letting pending callbacks run. */
async function is_settled(promise: Promise<unknown>): Promise<boolean> {
  let settled = false
  void promise.then(
    () => (settled = true),
    () => (settled = true),
  )
  await new Promise((resolve) => setTimeout(resolve, 20))
  return settled
}

describe('serve_streams', () => {
  it('serves the agent over the streams it is handed until the client hangs up', async () => {
    const { client_connection, hang_up, served } = serve({
      name: 'test-agent',
      flow: step('echo', (text: string) => `echo: ${text}`),
    })
    const session = await open(client_connection)
    await session.prompt('hi')
    expect(await read_turn(session)).toEqual({
      updates: [
        { sessionUpdate: 'session_info_update', title: 'hi' },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'echo: hi' } },
      ],
      stop_reason: 'end_turn',
    })
    await hang_up()
    await expect(served).resolves.toBeUndefined()
  })

  it('aborts every active run when the client disconnects, then awaits the engine disposal', async () => {
    const log: string[] = []
    const { flow, started } = stalled_flow(log)
    const { engine, release } = held_engine(log)
    const { client_connection, hang_up, served } = serve({ name: 'test-agent', flow, engine })
    await initialize(client_connection)
    const [first, second] = await Promise.all([start_session(client_connection), start_session(client_connection)])
    send_prompt(first, 'a')
    send_prompt(second, 'b')
    await started

    await hang_up()
    await expect.poll(() => log.includes('dispose')).toBe(true)
    expect(log.slice(2)).toEqual([
      'aborted a: ACP connection closed',
      'aborted b: ACP connection closed',
      'dispose',
    ])
    expect(await is_settled(served)).toBe(false)

    release()
    await expect(served).resolves.toBeUndefined()
    expect(log.at(-1)).toBe('disposed')
  })

  it('closes the connection when shutdown fires, aborting every active run with its reason', async () => {
    const log: string[] = []
    const { flow, started } = stalled_flow(log)
    const { engine, release } = held_engine(log)
    const shutdown = new AbortController()
    const { client_connection, served } = serve({ name: 'test-agent', flow, engine }, shutdown.signal)
    await initialize(client_connection)
    const [first, second] = await Promise.all([start_session(client_connection), start_session(client_connection)])
    send_prompt(first, 'a')
    send_prompt(second, 'b')
    await started

    shutdown.abort(new aborted_error('received SIGTERM'))
    release()
    await expect(served).resolves.toBeUndefined()
    expect(log.slice(2)).toEqual([
      'aborted a: received SIGTERM',
      'aborted b: received SIGTERM',
      'dispose',
      'disposed',
    ])
  })

  it('closes at once when shutdown fired before the connection opened', async () => {
    const log: string[] = []
    const { engine, release } = held_engine(log)
    release()
    const { served } = serve(
      { name: 'test-agent', flow: step('echo', (text: string) => text), engine },
      AbortSignal.abort(new aborted_error('received SIGINT')),
    )
    await expect(served).resolves.toBeUndefined()
    expect(log).toEqual(['dispose', 'disposed'])
  })

  it('serves without an engine to dispose', async () => {
    const shutdown = new AbortController()
    const { client_connection, served } = serve(
      { name: 'test-agent', flow: step('echo', (text: string) => text) },
      shutdown.signal,
    )
    await open(client_connection)
    shutdown.abort(new aborted_error('received SIGTERM'))
    await expect(served).resolves.toBeUndefined()
  })
})

describe('serve_streams: waiting for the sessions to close', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  const STILL_CLOSING =
    'fascicle/acp: a session was still closing 5 seconds after the connection closed, so the agent stopped waiting for it; a flow that ignores its abort, or an on_close function that never returns, keeps a session from closing\n'

  /** An agent whose every session registers `hook` to run as it closes. */
  function hooked(hook: (session: AcpSession) => void | Promise<void>, engine: ServeAcpConfig<string, string>['engine']): ServeAcpConfig<string, string> {
    return {
      name: 'test-agent',
      engine,
      flow: (session) => {
        session.on_close(() => hook(session))
        return step('echo', (text: string) => text)
      },
    }
  }

  /** Let pending callbacks run on the real event loop until `ready` says so. */
  async function until(ready: () => boolean): Promise<void> {
    for (let turn = 0; turn < 1000 && !ready(); turn += 1) await new Promise((resolve) => setImmediate(resolve))
    expect(ready()).toBe(true)
  }

  it('disposes the engine on a clean disconnect only after an async close hook has finished', async () => {
    const log: string[] = []
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const hook_started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { engine, release: release_engine } = held_engine(log)
    release_engine()
    const { client_connection, hang_up, served } = serve(
      hooked(async () => {
        log.push('hook started')
        hook_started.resolve()
        await release.promise
        log.push('hook finished')
      }, engine),
    )
    await open(client_connection)
    await hang_up()
    await hook_started.promise
    expect(await is_settled(served)).toBe(false)
    expect(log).toEqual(['hook started'])
    release.resolve()
    await expect(served).resolves.toBeUndefined()
    expect(log).toEqual(['hook started', 'hook finished', 'dispose', 'disposed'])
    expect(stderr).not.toHaveBeenCalled()
  })

  it.each<[string, 'hang_up' | 'shutdown']>([
    ['a closed stream', 'hang_up'],
    ['a fired shutdown', 'shutdown'],
  ])('returns 5 seconds after %s though a close hook never settles, and says so on stderr', async (_, how) => {
    const log: string[] = []
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const { engine, release: release_engine } = held_engine(log)
    release_engine()
    const shutdown = new AbortController()
    const { client_connection, hang_up, served } = serve(
      hooked(() => {
        log.push('hook started')
        return new Promise<void>(() => {})
      }, engine),
      shutdown.signal,
    )
    await open(client_connection)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let returned = false
    void served.then(() => {
      returned = true
    })
    if (how === 'hang_up') await hang_up()
    else shutdown.abort(new aborted_error('received SIGTERM'))
    await until(() => log.includes('hook started') && vi.getTimerCount() === 1)
    await vi.advanceTimersByTimeAsync(4999)
    expect(returned).toBe(false)
    expect(log).toEqual(['hook started'])
    await vi.advanceTimersByTimeAsync(1)
    await served
    expect(log).toEqual(['hook started', 'dispose', 'disposed'])
    expect(stderr.mock.calls.map(([line]) => line)).toEqual([STILL_CLOSING])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('leaves no timer behind once the sessions have closed in time', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const { client_connection, hang_up, served } = serve(hooked(() => {}, undefined))
    await open(client_connection)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await hang_up()
    await served
    expect(vi.getTimerCount()).toBe(0)
    expect(stderr).not.toHaveBeenCalled()
  })
})
