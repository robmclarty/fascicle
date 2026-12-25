import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ToolExecContext } from '#engine'
import { mcp_client } from '../client.js'
import type { McpClientHandle, McpClientOptions, McpFetch } from '../client.js'
import { load_client_sdk } from '../sdk_loader.js'

// The real loader runs, watched, so that one test can put an in-memory pair
// where a `stdio` server's child process would be.
vi.mock('../sdk_loader.js', { spy: true })

const MINUTE = 60_000

const open: Array<{ close: () => Promise<void> }> = []

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(open.splice(0).map((side) => side.close()))
})

/**
 * A server whose one tool, `deploy`, takes `ms`, and says how far it is every
 * `report_ms` when that's set. `finished` tells whether the work was done,
 * whatever the caller heard about it.
 */
function slow_server(ms: number, report_ms?: number): { server: McpServer; finished: string[] } {
  const finished: string[] = []
  const server = new McpServer({ name: 'slow', version: '0.0.0' })
  server.registerTool('deploy', { description: 'Takes its time.' }, async (extra) => {
    const { _meta: meta } = extra
    const token = meta?.progressToken
    const pause = report_ms ?? ms
    for (let passed = pause; passed <= ms; passed += pause) {
      await new Promise((resolve) => {
        setTimeout(resolve, pause)
      })
      if (report_ms === undefined || token === undefined) continue
      await extra.sendNotification({
        method: 'notifications/progress',
        params: { progressToken: token, progress: passed, total: ms },
      })
    }
    finished.push('deploy')
    return { content: [{ type: 'text', text: 'deployed' }] }
  })
  return { server, finished }
}

/** A handle on `server` over a client that the caller connected. */
async function over_a_client(server: McpServer, options?: McpClientOptions): Promise<McpClientHandle> {
  const client = new Client({ name: 'caller', version: '0.0.0' })
  const [left, right] = InMemoryTransport.createLinkedPair()
  await server.connect(right)
  await client.connect(left)
  open.push(client, server)
  return mcp_client({ transport: 'client', client }, options)
}

/** A handle on `server` as one that `mcp_client` started over `stdio`. */
async function over_stdio(server: McpServer, options?: McpClientOptions): Promise<McpClientHandle> {
  const [left, right] = InMemoryTransport.createLinkedPair()
  await server.connect(right)
  // A constructor that returns an object hands that object to `new`.
  function LinkedTransport(): InMemoryTransport {
    return left
  }
  const sdk = await load_client_sdk()
  vi.mocked(load_client_sdk).mockResolvedValueOnce({ ...sdk, StdioClientTransport: LinkedTransport } as never)
  const handle = await mcp_client({ transport: 'stdio', command: 'unused' }, options)
  open.push(handle, server)
  return handle
}

/**
 * A `fetch` that answers as an HTTP server would, and loses the answer to a
 * tool call: the event stream that should have carried it ends without it.
 */
const lost_reply: McpFetch = async (_url, init) => {
  if (init?.method !== 'POST') return new Response(null, { status: 405 })
  const message = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as {
    id?: number
    method: string
    params?: { protocolVersion?: string }
  }
  if (message.id === undefined) return new Response(null, { status: 202 })
  if (message.method === 'tools/call') {
    return new Response(': working on it\n\n', { headers: { 'content-type': 'text/event-stream' } })
  }
  const result =
    message.method === 'initialize'
      ? {
          protocolVersion: message.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'remote', version: '0.0.0' },
        }
      : { tools: [{ name: 'deploy', inputSchema: { type: 'object' } }] }
  return Response.json({ jsonrpc: '2.0', id: message.id, result })
}

/** Calls the handle's one tool, and gives what became of the call. */
async function outcome(
  handle: McpClientHandle,
  signal: AbortSignal = new AbortController().signal,
): Promise<PromiseSettledResult<unknown>> {
  const ctx: ToolExecContext = { abort: signal, tool_call_id: 'tc-1', step_index: 0 }
  const [result] = await Promise.allSettled([handle.tools[0]?.execute({}, ctx)])
  return result
}

/** What becomes of a call that was given up after such a stretch without a word. */
function gave_up_after(stretch: string) {
  const message = expect.stringMatching(new RegExp(`went ${stretch} without .* may still be working on it`))
  return { status: 'rejected', reason: { kind: 'mcp_error', tool_name: 'deploy', message } }
}

describe('how long an MCP tool call waits', () => {
  it('waits for a tool that takes more than a minute', async () => {
    const { server, finished } = slow_server(90_000)
    const handle = await over_a_client(server)
    vi.useFakeTimers()
    const call = outcome(handle)
    await vi.advanceTimersByTimeAsync(91_000)
    // The server did the work either way. What differs is what the model hears.
    expect(finished).toEqual(['deploy'])
    expect(await call).toEqual({ status: 'fulfilled', value: 'deployed' })
  })

  it('waits for a tool that is quiet for almost half an hour, on a server that it started', async () => {
    const { server } = slow_server(29 * MINUTE)
    const handle = await over_stdio(server)
    vi.useFakeTimers()
    const call = outcome(handle)
    await vi.advanceTimersByTimeAsync(29 * MINUTE)
    expect(await call).toEqual({ status: 'fulfilled', value: 'deployed' })
  })

  it('waits for hours on a server that it started, while that reports its progress', async () => {
    const { server } = slow_server(180 * MINUTE, 20 * MINUTE)
    const handle = await over_stdio(server)
    vi.useFakeTimers()
    const call = outcome(handle)
    await vi.advanceTimersByTimeAsync(180 * MINUTE)
    expect(await call).toEqual({ status: 'fulfilled', value: 'deployed' })
  })

  it('gives up on a server that it started after half an hour without a word', async () => {
    const { server } = slow_server(60 * MINUTE)
    const handle = await over_stdio(server)
    vi.useFakeTimers()
    const ended = vi.fn()
    const call = outcome(handle)
    void call.then(ended)
    await vi.advanceTimersByTimeAsync(30 * MINUTE - 1000)
    expect(ended).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    expect(ended).toHaveBeenCalled()
    expect(await call).toMatchObject(gave_up_after('30 minutes'))
  })

  it('goes on waiting for a server that reports its progress', async () => {
    const { server } = slow_server(12 * MINUTE, 4 * MINUTE)
    const handle = await over_a_client(server)
    vi.useFakeTimers()
    const call = outcome(handle)
    await vi.advanceTimersByTimeAsync(12 * MINUTE)
    expect(await call).toEqual({ status: 'fulfilled', value: 'deployed' })
  })

  it('gives up on a server that says nothing for five minutes, and says that it may still be working', async () => {
    const { server } = slow_server(6 * MINUTE)
    const handle = await over_a_client(server)
    vi.useFakeTimers()
    const ended = vi.fn()
    const call = outcome(handle)
    void call.then(ended)
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1000)
    expect(ended).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    expect(await call).toMatchObject(gave_up_after('5 minutes'))
  })

  it('gives up over HTTP when the answer was lost with its connection, which the SDK reports to nobody', async () => {
    const handle = await mcp_client({ transport: 'http', url: 'https://mcp.example.com/mcp', fetch: lost_reply })
    open.push(handle)
    vi.useFakeTimers()
    const call = outcome(handle)
    await vi.advanceTimersByTimeAsync(5 * MINUTE)
    expect(await call).toMatchObject(gave_up_after('5 minutes'))
  })

  it('ends at once when the run is cancelled, for the reason that the run gave', async () => {
    const { server } = slow_server(6 * MINUTE)
    const handle = await over_a_client(server)
    vi.useFakeTimers()
    const controller = new AbortController()
    const call = outcome(handle, controller.signal)
    await vi.advanceTimersByTimeAsync(MINUTE / 2)
    controller.abort(new Error('stopped by the user'))
    expect(await call).toMatchObject({
      status: 'rejected',
      reason: { message: expect.stringContaining('stopped by the user') },
    })
  })

  it('gives up on a server that it started after the minute that the app set', async () => {
    const { server } = slow_server(3 * MINUTE)
    const handle = await over_stdio(server, { silence_limit_ms: MINUTE })
    vi.useFakeTimers()
    const ended = vi.fn()
    const call = outcome(handle)
    void call.then(ended)
    await vi.advanceTimersByTimeAsync(MINUTE - 1000)
    expect(ended).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    expect(ended).toHaveBeenCalled()
    expect(await call).toMatchObject(gave_up_after('1 minute'))
  })

  it('waits longer than five minutes for a client whose app said so', async () => {
    const { server } = slow_server(12 * MINUTE)
    const handle = await over_a_client(server, { silence_limit_ms: 15 * MINUTE })
    vi.useFakeTimers()
    const call = outcome(handle)
    await vi.advanceTimersByTimeAsync(12 * MINUTE)
    expect(await call).toEqual({ status: 'fulfilled', value: 'deployed' })
  })

  it('starts the limit that the app set over again at each progress message', async () => {
    const { server } = slow_server(10 * MINUTE, MINUTE)
    const handle = await over_stdio(server, { silence_limit_ms: 90_000 })
    vi.useFakeTimers()
    const call = outcome(handle)
    await vi.advanceTimersByTimeAsync(10 * MINUTE)
    expect(await call).toEqual({ status: 'fulfilled', value: 'deployed' })
  })

  it('names a limit that is no whole number of minutes in seconds', async () => {
    const { server } = slow_server(3 * MINUTE)
    const handle = await over_a_client(server, { silence_limit_ms: 1500 })
    vi.useFakeTimers()
    const call = outcome(handle)
    await vi.advanceTimersByTimeAsync(1500)
    expect(await call).toMatchObject(gave_up_after('1.5 seconds'))
  })

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
    'refuses a limit of %s before it starts the server',
    async (silence_limit_ms) => {
      const connect = mcp_client({ transport: 'stdio', command: 'no-such-program' }, { silence_limit_ms })
      await expect(connect).rejects.toMatchObject({
        kind: 'mcp_error',
        message: `silence_limit_ms must be a whole number from 1 through 2147483647, got ${silence_limit_ms}: pass it in milliseconds, or leave it out for the default`,
      })
    },
  )
})
