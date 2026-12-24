import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { step } from '#core'
import { output_to_call_result } from '../result_mapping.js'
import { serve_flow } from '../serve.js'

const open: Array<Client | McpServer> = []

afterEach(async () => {
  await Promise.all(open.splice(0).map((side) => side.close()))
})

/** What a caller gets from a served flow that returns `output`, over a transport that writes JSON. */
async function answer_to(output: unknown): Promise<unknown> {
  const server = new McpServer({ name: 'reports', version: '0.0.0' })
  const flow = step('report', (_: object) => output)
  serve_flow({ server, flow, name: 'report', description: 'Reports.', input_schema: z.object({}) })
  const client = new Client({ name: 'caller', version: '0.0.0' })
  const [left, right] = InMemoryTransport.createLinkedPair()
  // The linked pair hands over the message itself. Stdio and HTTP write it out.
  const send = right.send.bind(right)
  right.send = async (message, options) => send(JSON.parse(JSON.stringify(message)) as JSONRPCMessage, options)
  await server.connect(right)
  await client.connect(left)
  open.push(client, server)
  // An answer is there at once, so this only ends the wait for one that never comes.
  return client.callTool({ name: 'report', arguments: {} }, undefined, { timeout: 1_000 })
}

/** An object that holds itself. */
function circle(): Record<string, unknown> {
  const node: Record<string, unknown> = {}
  node['self'] = node
  return node
}

describe('a served flow whose output is no JSON object', () => {
  it.each([
    ['a big integer', { rows: 10n }, '[object Object]'],
    ['an object that holds itself', circle(), '[object Object]'],
    ['a date', new Date(0), '"1970-01-01T00:00:00.000Z"'],
    ['a URL', new URL('https://example.com/report'), '"https://example.com/report"'],
  ])('answers with text alone for %s', async (_what, output, text) => {
    expect(await answer_to(output)).toEqual({ content: [{ type: 'text', text }] })
  })

  it('keeps the text that to_result made when its structured part has no JSON', () => {
    const result = output_to_call_result({ rows: 10n }, (output) => ({ text: '10 rows', structured: output }))
    expect(result).toEqual({ content: [{ type: 'text', text: '10 rows' }] })
  })
})
