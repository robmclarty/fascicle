import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { ListResourceTemplatesRequestSchema, ListResourcesRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, describe, expect, it } from 'vitest'
import { mcp_client } from '../client.js'
import type { McpResources } from '../resources.js'

const open: Array<Client | Server> = []

afterEach(async () => {
  await Promise.all(open.splice(0).map((side) => side.close()))
})

/**
 * The resources of a server that sends the same `cursor` with every page of
 * both listings. It gives up at the tenth request, so a client that would ask
 * for ever ends as well.
 */
async function resources_with_cursor(cursor: string): Promise<{ resources: McpResources; asked: () => number }> {
  let requests = 0
  const count = (): void => {
    requests += 1
    if (requests === 10) throw new Error('asked ten times')
  }
  const server = new Server({ name: 'circle', version: '0.0.0' }, { capabilities: { resources: {} } })
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    count()
    return { resources: [{ uri: 'a:///1', name: 'one' }], nextCursor: cursor }
  })
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
    count()
    return { resourceTemplates: [{ uriTemplate: 't:///{a}', name: 'ta' }], nextCursor: cursor }
  })
  const client = new Client({ name: 'reader', version: '0.0.0' })
  const [left, right] = InMemoryTransport.createLinkedPair()
  await server.connect(right)
  await client.connect(left)
  open.push(client, server)
  const { resources } = await mcp_client({ transport: 'client', client })
  return { resources, asked: () => requests }
}

describe('a server whose listing goes round in a circle', () => {
  it('fails the listing of resources at the second sight of a cursor', async () => {
    const { resources, asked } = await resources_with_cursor('again')
    await expect(resources.list()).rejects.toMatchObject({
      kind: 'mcp_error',
      message: expect.stringContaining('sent the same cursor twice while listing its resources'),
    })
    expect(asked()).toBe(2)
  })

  it('fails the listing of templates at the second sight of a cursor', async () => {
    const { resources, asked } = await resources_with_cursor('again')
    await expect(resources.templates()).rejects.toMatchObject({
      kind: 'mcp_error',
      message: expect.stringContaining('sent the same cursor twice while listing its resource templates'),
    })
    expect(asked()).toBe(2)
  })
})

describe('a server that sends an empty cursor for none', () => {
  it('ends both listings there', async () => {
    const { resources, asked } = await resources_with_cursor('')
    expect((await resources.list()).map((resource) => resource.name)).toEqual(['one'])
    expect((await resources.templates()).map((template) => template.name)).toEqual(['ta'])
    expect(asked()).toBe(2)
  })
})
