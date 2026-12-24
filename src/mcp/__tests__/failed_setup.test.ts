import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mcp_client, type McpClientOptions } from '../client.js'
import { load_client_sdk } from '../sdk_loader.js'

// The real loader runs, watched, so that a test can put an in-memory pair
// where a `stdio` server's child process would be.
vi.mock('../sdk_loader.js', { spy: true })

const open: Array<Client | McpServer> = []

afterEach(async () => {
  await Promise.all(open.splice(0).map((side) => side.close()))
})

/** A server with one tool, the client's end of its connection, and a spy that runs as it closes. */
async function serve_one_tool(): Promise<{ transport: InMemoryTransport; closed: ReturnType<typeof vi.fn> }> {
  const server = new McpServer({ name: 'files', version: '0.0.0' })
  server.registerTool('remove', {}, async () => ({ content: [] }))
  const [transport, right] = InMemoryTransport.createLinkedPair()
  await server.connect(right)
  const closed = vi.fn()
  Object.assign(server.server, { onclose: closed })
  open.push(server)
  return { transport, closed }
}

const no_rule = (): never => {
  throw new Error('no rule for this tool')
}

describe.each<[string, McpClientOptions]>([
  ['an approval policy', { needs_approval: no_rule }],
  ['default_description', { default_description: no_rule }],
])('mcp_client when %s throws', (_what, options) => {
  it('closes the server that it started, and throws the same error', async () => {
    const { transport, closed } = await serve_one_tool()
    // A constructor that returns an object hands that object to `new`.
    function LinkedTransport(): InMemoryTransport {
      return transport
    }
    const sdk = await load_client_sdk()
    vi.mocked(load_client_sdk).mockResolvedValueOnce({ ...sdk, StdioClientTransport: LinkedTransport } as never)
    await expect(mcp_client({ transport: 'stdio', command: 'unused' }, options)).rejects.toThrow('no rule for this tool')
    expect(closed).toHaveBeenCalledTimes(1)
  })

  it('leaves the connection of a client that the caller passed in', async () => {
    const { transport, closed } = await serve_one_tool()
    const client = new Client({ name: 'caller', version: '0.0.0' })
    await client.connect(transport)
    open.push(client)
    await expect(mcp_client({ transport: 'client', client }, options)).rejects.toThrow('no rule for this tool')
    expect(closed).not.toHaveBeenCalled()
  })
})
