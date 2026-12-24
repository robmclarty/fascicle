import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { SubscribeRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mcp_client } from '../client.js'
import type { McpResources } from '../resources.js'

// A rejection that nobody handles fails the whole run here, as it would end a
// process, so each of these also shows that none is left over.

const NOTES = 'file:///notes.md'

const open: Array<Client | McpServer> = []

afterEach(async () => {
  await Promise.all(open.splice(0).map((side) => side.close()))
})

type Publisher = {
  server: McpServer
  resources: McpResources
  onerror: ReturnType<typeof vi.fn>
  remove: () => void
}

/**
 * The resources of a server that publishes one file, says when it changes,
 * and can take it away. `onerror` is the client's.
 */
async function connect_publisher(): Promise<Publisher> {
  const server = new McpServer(
    { name: 'publisher', version: '0.0.0' },
    { capabilities: { resources: { subscribe: true, listChanged: true } } },
  )
  const file = server.registerResource('notes', NOTES, {}, async (uri) => ({
    contents: [{ uri: uri.href, text: 'draft' }],
  }))
  server.server.setRequestHandler(SubscribeRequestSchema, async () => ({}))
  const client = new Client({ name: 'reader', version: '0.0.0' })
  const [left, right] = InMemoryTransport.createLinkedPair()
  await server.connect(right)
  await client.connect(left)
  open.push(client, server)
  const onerror = vi.fn()
  Object.assign(client, { onerror })
  const { resources } = await mcp_client({ transport: 'client', client })
  return { server, resources, onerror, remove: () => file.remove() }
}

/** An async callback as `subscribe` types it, which says nothing of a promise. */
function listener(run: (uri: string) => Promise<void>): (uri: string) => void {
  return run as (uri: string) => void
}

describe('a subscriber that returns a promise', () => {
  it('has its rejection reported to onerror when the read that the guide shows fails', async () => {
    const { server, resources, onerror, remove } = await connect_publisher()
    await resources.subscribe(
      NOTES,
      listener(async (uri) => {
        await resources.read(uri)
      }),
    )
    remove()
    await server.server.sendResourceUpdated({ uri: NOTES })
    await vi.waitFor(() => expect(onerror).toHaveBeenCalledTimes(1))
    expect(String(onerror.mock.calls[0]?.[0])).toContain('not found')
  })

  it('has its rejection reported when it listens for a changed list', async () => {
    const { server, resources, onerror } = await connect_publisher()
    const gone = listener(() => Promise.reject(new Error('the listing went away')))
    await resources.on_list_changed(() => gone(''))
    server.sendResourceListChanged()
    await vi.waitFor(() => expect(onerror).toHaveBeenCalledTimes(1))
    expect(String(onerror.mock.calls[0]?.[0])).toContain('the listing went away')
  })

  it('leaves the others to hear the update, and only the first failure is reported', async () => {
    const { server, resources, onerror } = await connect_publisher()
    const heard = vi.fn()
    await resources.subscribe(NOTES, listener(() => Promise.reject(new Error('first'))))
    await resources.subscribe(NOTES, listener(() => Promise.reject(new Error('second'))))
    await resources.subscribe(NOTES, heard)
    await server.server.sendResourceUpdated({ uri: NOTES })
    await vi.waitFor(() => expect(onerror).toHaveBeenCalledTimes(1))
    expect(heard).toHaveBeenCalledTimes(1)
    expect(String(onerror.mock.calls[0]?.[0])).toContain('first')
  })

  it('is reported at once, though another subscriber never finishes', async () => {
    const { server, resources, onerror } = await connect_publisher()
    await resources.subscribe(NOTES, listener(() => new Promise(() => {})))
    await resources.subscribe(NOTES, listener(() => Promise.reject(new Error('gave up'))))
    await server.server.sendResourceUpdated({ uri: NOTES })
    await vi.waitFor(() => expect(onerror).toHaveBeenCalledTimes(1))
    expect(String(onerror.mock.calls[0]?.[0])).toContain('gave up')
  })
})
