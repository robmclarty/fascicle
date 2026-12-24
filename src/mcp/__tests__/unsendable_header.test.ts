import { inspect } from 'node:util'
import { expect, it, vi } from 'vitest'
import { mcp_client } from '../client.js'

it('refuses a header with a line break in its value, without repeating the value', async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 500 }))
  const thrown: unknown = await mcp_client({
    transport: 'http',
    url: 'http://127.0.0.1:9/mcp',
    headers: { 'X-Team': 'blue', Authorization: 'Bearer first-half\nsecond-half' },
    fetch,
  }).catch((err: unknown) => err)
  expect(inspect(thrown, { depth: 10 })).not.toMatch(/first-half|second-half/)
  expect(thrown).toMatchObject({
    kind: 'mcp_error',
    message: expect.stringContaining('the MCP header "Authorization" holds a line break'),
  })
  expect(fetch).not.toHaveBeenCalled()
})
