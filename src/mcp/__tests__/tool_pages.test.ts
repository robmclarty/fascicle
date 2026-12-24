import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mcp_client } from '../client.js'
import { load_client_sdk } from '../sdk_loader.js'

// The real loader runs, watched, so that one test can put an in-memory pair
// where a `stdio` server's child process would be.
vi.mock('../sdk_loader.js', { spy: true })

const open: Array<Client | Server> = []

afterEach(async () => {
  await Promise.all(open.splice(0).map((side) => side.close()))
})

/**
 * A server that lists `names` one to a page. `next_cursor` gives the cursor
 * that goes with a page, and by default that's the next page's number and
 * nothing on the last page.
 */
function paged_server(
  names: ReadonlyArray<string>,
  next_cursor = (page: number): string | undefined => (page + 1 < names.length ? String(page + 1) : undefined),
): { server: Server; asked: Array<string | undefined> } {
  const asked: Array<string | undefined> = []
  const server = new Server({ name: 'paged', version: '0.0.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    asked.push(request.params?.cursor)
    const page = Number(request.params?.cursor ?? 0)
    const cursor = next_cursor(page)
    return {
      tools: [{ name: names[page] ?? '', inputSchema: { type: 'object' as const } }],
      ...(cursor !== undefined ? { nextCursor: cursor } : {}),
    }
  })
  return { server, asked }
}

/** Links a client that the caller connected to `server`. */
async function connect(server: Server): Promise<Client> {
  const client = new Client({ name: 'caller', version: '0.0.0' })
  const [left, right] = InMemoryTransport.createLinkedPair()
  await server.connect(right)
  await client.connect(left)
  open.push(client, server)
  return client
}

describe('a server that lists its tools in pages', () => {
  it('has a tool on the handle for each tool of every page', async () => {
    const { server, asked } = paged_server(['search', 'read', 'write'])
    const { tools } = await mcp_client({ transport: 'client', client: await connect(server) })
    expect(tools.map((tool) => tool.name)).toEqual(['search', 'read', 'write'])
    expect(asked).toEqual([undefined, '1', '2'])
  })

  it('surfaces an included tool that is not on the first page', async () => {
    const { server } = paged_server(['search', 'read', 'write'])
    const { tools } = await mcp_client({ transport: 'client', client: await connect(server) }, { include: ['write'] })
    expect(tools.map((tool) => tool.name)).toEqual(['write'])
  })

  it('takes an empty cursor for the end of the listing', async () => {
    const { server, asked } = paged_server(['search'], () => '')
    const { tools } = await mcp_client({ transport: 'client', client: await connect(server) })
    expect(tools.map((tool) => tool.name)).toEqual(['search'])
    expect(asked).toEqual([undefined])
  })

  it('fails on a cursor that it has seen before, and closes the server that it started', async () => {
    const { server, asked } = paged_server(['search', 'read'], (page) => String(1 - page))
    const [left, right] = InMemoryTransport.createLinkedPair()
    await server.connect(right)
    const closed = vi.fn()
    Object.assign(server, { onclose: closed })
    // A constructor that returns an object hands that object to `new`.
    function LinkedTransport(): InMemoryTransport {
      return left
    }
    const sdk = await load_client_sdk()
    vi.mocked(load_client_sdk).mockResolvedValueOnce({ ...sdk, StdioClientTransport: LinkedTransport } as never)

    await expect(mcp_client({ transport: 'stdio', command: 'unused' })).rejects.toMatchObject({
      kind: 'mcp_error',
      message: expect.stringContaining('sent the same cursor twice while listing its tools'),
    })
    expect(asked).toEqual([undefined, '1', '0'])
    expect(closed).toHaveBeenCalledTimes(1)
  })
})
