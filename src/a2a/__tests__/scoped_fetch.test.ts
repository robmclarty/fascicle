import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it, onTestFinished } from 'vitest'
import { scoped_fetch } from '../scoped_fetch.js'

type Seen = { url: string; auth: string | null; kept: string | null }

function recorder(): { seen: Seen[]; inner: typeof fetch } {
  const seen: Seen[] = []
  const inner: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const headers = new Headers(init?.headers)
    seen.push({ url, auth: headers.get('authorization'), kept: headers.get('x-kept') })
    return new Response('ok')
  }
  return { seen, inner }
}

type Received = { url: string | undefined; method: string | undefined; key: unknown; auth: string | undefined; body: string }

// A server on this machine that keeps what it receives, and redirects the paths that `moved` names.
async function listening(
  moved: Readonly<Record<string, { status: number; location: string }>> = {},
): Promise<{ url: string; received: Received[] }> {
  const received: Received[] = []
  const server = createServer((request, response) => {
    void (async () => {
      let body = ''
      for await (const chunk of request) body += String(chunk)
      const { 'x-api-key': key, authorization: auth } = request.headers
      received.push({ url: request.url, method: request.method, key, auth, body })
      const to = moved[request.url ?? '']
      response.writeHead(to?.status ?? 200, to === undefined ? {} : { location: to.location }).end('{}')
    })()
  })
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  return { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, received }
}

const BASE = 'https://agent.example/a2a'
const TOKEN = { authorization: 'Bearer secret' }

describe('scoped_fetch', () => {
  it('adds the headers to a request for the configured origin and keeps the request own headers', async () => {
    const { seen, inner } = recorder()
    await scoped_fetch(BASE, TOKEN, inner)('https://agent.example/.well-known/agent-card.json', { headers: { 'x-kept': 'yes' } })
    expect(seen).toEqual([{ url: 'https://agent.example/.well-known/agent-card.json', auth: 'Bearer secret', kept: 'yes' }])
  })

  it('sends a request for another origin without the headers', async () => {
    const { seen, inner } = recorder()
    const send = scoped_fetch(BASE, TOKEN, inner)
    await send('https://elsewhere.example/rpc', { headers: { 'x-kept': 'yes' } })
    await send('http://agent.example/rpc')
    await send('https://agent.example:8443/rpc')
    expect(seen.map((s) => s.auth)).toEqual([null, null, null])
    expect(seen[0]?.kept).toBe('yes')
  })

  it('reads the origin from a URL object and from a Request', async () => {
    const { seen, inner } = recorder()
    const send = scoped_fetch(BASE, TOKEN, inner)
    await send(new URL('https://agent.example/rpc'))
    await send(new Request('https://agent.example/rpc'))
    await send(new URL('https://elsewhere.example/rpc'))
    await send(new Request('https://elsewhere.example/rpc'))
    expect(seen.map((s) => s.auth)).toEqual(['Bearer secret', 'Bearer secret', null, null])
  })

  it('runs a headers function before each request for the configured origin, and never for another', async () => {
    const { seen, inner } = recorder()
    let calls = 0
    const send = scoped_fetch(BASE, async () => ({ authorization: `Bearer ${String(++calls)}` }), inner)
    await send('https://agent.example/rpc')
    await send('https://elsewhere.example/rpc')
    await send('https://agent.example/rpc')
    expect(seen.map((s) => s.auth)).toEqual(['Bearer 1', null, 'Bearer 2'])
    expect(calls).toBe(2)
  })

  it.each(['as they are', 'from a function'])('refuses a value that cannot go in a header, without repeating it (headers %s)', async (given) => {
    const { seen, inner } = recorder()
    const headers = { 'x-api-key': 'first-half\nsecond-half' }
    const send = scoped_fetch(BASE, given === 'from a function' ? async () => headers : headers, inner)
    const refused = await send('https://agent.example/rpc').catch((err: unknown) => err)

    expect(refused).toMatchObject({ kind: 'a2a_error', message: expect.stringContaining('the header "x-api-key" holds a line break') })
    expect(String(refused)).not.toContain('half')
    expect(seen).toEqual([])
  })

  it('passes a request through untouched when no headers are configured', async () => {
    const { seen, inner } = recorder()
    await scoped_fetch(BASE, undefined, inner)('https://agent.example/rpc', { headers: { 'x-kept': 'yes' } })
    expect(seen).toEqual([{ url: 'https://agent.example/rpc', auth: null, kept: 'yes' }])
  })
})

describe('scoped_fetch: a redirect', () => {
  const KEYS = { 'x-api-key': 'secret', authorization: 'Bearer secret' }
  // What `fetch` sends next: the message again after a 307 or a 308, and a plain GET after the others.
  const sent_after = (status: number) => (status >= 307 ? { method: 'POST', body: '{}' } : { method: 'GET', body: '' })

  it.each([301, 302, 303, 307, 308])('to another origin is followed without the headers (%i)', async (status) => {
    const elsewhere = await listening()
    const home = await listening({ '/rpc': { status, location: `${elsewhere.url}/login` } })
    const response = await scoped_fetch(home.url, KEYS)(`${home.url}/rpc`, { method: 'POST', body: '{}' })

    expect(response.status).toBe(200)
    expect(home.received).toMatchObject([{ key: 'secret', auth: 'Bearer secret' }])
    expect(elsewhere.received).toEqual([{ url: '/login', key: undefined, auth: undefined, ...sent_after(status) }])
  })

  it.each([301, 302, 303, 307, 308])('within the origin keeps them (%i)', async (status) => {
    const home = await listening({ '/rpc': { status, location: '/moved' } })
    const response = await scoped_fetch(home.url, KEYS)(`${home.url}/rpc`, { method: 'POST', body: '{}' })

    expect(response.status).toBe(200)
    expect(home.received[1]).toEqual({ url: '/moved', key: 'secret', auth: 'Bearer secret', ...sent_after(status) })
  })

  it('that leads back to itself is given up on after as many as fetch follows', async () => {
    const home = await listening({ '/rpc': { status: 307, location: '/rpc' } })
    const send = scoped_fetch(home.url, KEYS)
    await expect(send(`${home.url}/rpc`, { method: 'POST', body: '{}' })).rejects.toThrow(TypeError)
    expect(home.received).toHaveLength(21)
  })
})
