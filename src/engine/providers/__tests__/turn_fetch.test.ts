/**
 * turn_fetch.ts against a real server on the loopback address: which function
 * sends a turn, and what the one that waits past fetch's 300 seconds makes of
 * a request, an answer, a redirect, a dropped connection, and an abort. The
 * last group runs whole turns through `create_engine`. How long a server may
 * be silent isn't measured here, since that would take five minutes.
 */

import dns from 'node:dns'
import { createServer } from 'node:http'
import type { IncomingMessage, RequestListener, Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { create_engine } from '../../create_engine.js'
import { aborted_error } from '../../errors.js'
import type { RetryPolicy } from '../../types.js'
import { moved_to, turn_fetch } from '../turn_fetch.js'

/** One millisecond more than `fetch` would wait. */
const LONG_TURN_MS = 300_001

const servers: Server[] = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await Promise.all(servers.splice(0).map(close))
})

/** Close a server along with every connection that's still open on it. */
function close(server: Server): Promise<void> {
  server.closeAllConnections()
  return new Promise((resolve) => {
    server.close(() => {
      resolve()
    })
  })
}

/** Start a server on a free port, and give its address. */
async function listen(listener: (...args: Parameters<RequestListener>) => unknown): Promise<string> {
  const server = createServer(listener)
  servers.push(server)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
}

/** The whole body of a request. */
async function body_of(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

/** Send `body` the way a long turn does. */
function post(url: string, body = '{}', signal: AbortSignal = new AbortController().signal): Promise<Response> {
  const headers = { 'content-type': 'application/json', authorization: 'Bearer key' }
  return turn_fetch(LONG_TURN_MS)(url, { method: 'POST', headers, body, signal })
}

describe('turn_fetch', () => {
  it('leaves a turn to fetch when it has no limit or one that fetch can keep', () => {
    expect(turn_fetch(undefined)).toBe(globalThis.fetch)
    expect(turn_fetch(300_000)).toBe(globalThis.fetch)
  })

  it('sends a longer turn another way', () => {
    expect(turn_fetch(LONG_TURN_MS)).not.toBe(globalThis.fetch)
  })

  it('leaves a longer turn to a fetch that the app put in the place of its own', () => {
    const own = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', own)
    expect(turn_fetch(LONG_TURN_MS)).toBe(own)
  })
})

describe('the request of a long turn', () => {
  it('arrives as it was given, and brings back the status, the headers, and the body', async () => {
    const seen: Array<{ method: string | undefined; headers: IncomingMessage['headers']; body: string }> = []
    const url = await listen(async (req, res) => {
      seen.push({ method: req.method, headers: req.headers, body: await body_of(req) })
      res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '7', 'x-hop': ['a', 'b'] })
      res.end('{"error":"später"}')
    })
    const response = await post(`${url}/api/chat`, '{"prompt":"größer"}')
    expect(seen).toEqual([
      {
        method: 'POST',
        body: '{"prompt":"größer"}',
        headers: expect.objectContaining({
          'content-type': 'application/json',
          'content-length': '21',
          authorization: 'Bearer key',
          'accept-encoding': 'identity',
          accept: '*/*',
          'user-agent': 'node',
        }),
      },
    ])
    expect(response.status).toBe(503)
    expect(response.ok).toBe(false)
    expect(response.headers.get('retry-after')).toBe('7')
    expect(response.headers.get('x-hop')).toBe('a, b')
    expect(await response.text()).toBe('{"error":"später"}')
  })

  it('lets a header of the provider replace one of its own', async () => {
    const agents: Array<string | undefined> = []
    const url = await listen((req, res) => {
      agents.push(req.headers['user-agent'])
      res.end()
    })
    const signal = new AbortController().signal
    await turn_fetch(LONG_TURN_MS)(url, { method: 'POST', headers: { 'User-Agent': 'mine' }, body: '{}', signal })
    expect(agents).toEqual(['mine'])
  })

  it('hands over the first part of a body before the rest is sent', async () => {
    let finish = (): void => {}
    const url = await listen((_req, res) => {
      res.write('first')
      finish = () => res.end('second')
    })
    const reader = (await post(url)).body?.getReader()
    const text = new TextDecoder()
    expect(text.decode((await reader?.read())?.value)).toBe('first')
    finish()
    expect(text.decode((await reader?.read())?.value)).toBe('second')
    expect((await reader?.read())?.done).toBe(true)
  })

  it('rejects with the code of a connection that was refused', async () => {
    const url = await listen(() => {})
    await Promise.all(servers.splice(0).map(close))
    await expect(post(url)).rejects.toMatchObject({ code: 'ECONNREFUSED' })
  })

  it('rejects when the server switches protocols where an answer was due', async () => {
    const url = await listen((_req, res) => {
      res.writeHead(101, { connection: 'Upgrade', upgrade: 'other' }).end()
    })
    await expect(post(url)).rejects.toThrow('the connection closed before an answer came')
  })

  it('gives up on a connection that is not open after ten seconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    // A host whose name is never looked up to the end stays unconnected.
    vi.spyOn(dns, 'lookup').mockImplementation(() => {})
    const failed = vi.fn()
    const sent = post('http://never.test').catch(failed)
    await vi.advanceTimersByTimeAsync(9_999)
    expect(failed).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await sent
    expect(failed.mock.calls).toEqual([
      [expect.objectContaining({ code: 'ETIMEDOUT', message: 'no connection after 10 seconds' })],
    ])
  })

  it('sets no limit on a server that is silent once the connection is open', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const arrived = Promise.withResolvers<() => void>()
    const url = await listen((_req, res) => {
      arrived.resolve(() => {
        res.end('late')
      })
    })
    const answer = post(url)
    const respond = await arrived.promise
    await vi.advanceTimersByTimeAsync(LONG_TURN_MS)
    respond()
    expect(await (await answer).text()).toBe('late')
  })

  it('fails the read of a body whose connection was dropped', async () => {
    const url = await listen((_req, res) => {
      res.write('first')
      setImmediate(() => res.destroy())
    })
    const response = await post(url)
    await expect(response.text()).rejects.toMatchObject({ code: 'ECONNRESET' })
  })

  it('ends when its signal does, before the answer and in the middle of it', async () => {
    const closed = vi.fn()
    let answer = false
    const url = await listen((req, res) => {
      res.on('close', closed)
      if (answer) res.write('first')
      else req.resume()
    })
    const waiting = new AbortController()
    const unanswered = post(url, '{}', waiting.signal)
    setTimeout(() => {
      waiting.abort()
    }, 20)
    await expect(unanswered).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => {
      expect(closed).toHaveBeenCalledTimes(1)
    })

    answer = true
    const reading = new AbortController()
    const response = await post(url, '{}', reading.signal)
    reading.abort()
    await expect(response.text()).rejects.toThrow()
    await vi.waitFor(() => {
      expect(closed).toHaveBeenCalledTimes(2)
    })
  })
})

describe('a redirect of a long turn', () => {
  it.each([307, 308])('is followed on the same host with the same body when it is a %d', async (status) => {
    const seen: string[] = []
    const url = await listen(async (req, res) => {
      seen.push(`${String(req.method)} ${String(req.url)} ${await body_of(req)} ${String(req.headers.authorization)}`)
      if (req.url === '/old') res.writeHead(status, { location: '/new' }).end('moved')
      else res.end('done')
    })
    expect(await (await post(`${url}/old`, '{"n":1}')).text()).toBe('done')
    expect(seen).toEqual(['POST /old {"n":1} Bearer key', 'POST /new {"n":1} Bearer key'])
  })

  it.each<[string, string, string | undefined]>([
    ['http://box.test/v1', '/v2', 'http://box.test/v2'],
    ['https://box.test/v1', 'https://box.test:443/v2', 'https://box.test/v2'],
    ['http://box.test/v1', 'https://box.test/v1', 'https://box.test/v1'],
    ['https://box.test/v1', 'http://box.test/v1', undefined],
    ['http://box.test/v1', 'http://box.test:8080/v1', undefined],
    ['http://box.test/v1', 'https://box.test:8443/v1', undefined],
    ['http://box.test:8080/v1', 'https://box.test:8080/v1', undefined],
    ['http://box.test:8080/v1', 'https://box.test/v1', undefined],
    ['https://box.test/v1', 'https://www.box.test/v1', undefined],
    ['https://box.test/v1', 'https://[', undefined],
  ])('from %s to %s leads to %s', (from, location, to) => {
    expect(moved_to({ statusCode: 308, headers: { location } }, new URL(from))?.href).toBe(to)
  })

  it('comes back as it is when it leads to another port or host, or changes the method', async () => {
    const elsewhere = vi.fn<RequestListener>((_req, res) => {
      res.end()
    })
    const other = await listen(elsewhere)
    const url = await listen((req, res) => {
      if (req.url === '/port') res.writeHead(307, { location: other }).end()
      else if (req.url === '/away') res.writeHead(307, { location: other.replace('127.0.0.1', 'localhost') }).end()
      else if (req.url === '/lost') res.writeHead(308).end()
      else res.writeHead(302, { location: '/away' }).end()
    })
    expect((await post(`${url}/port`)).status).toBe(307)
    expect((await post(`${url}/away`)).status).toBe(307)
    expect((await post(`${url}/lost`)).status).toBe(308)
    expect((await post(`${url}/found`)).status).toBe(302)
    expect(elsewhere).not.toHaveBeenCalled()
  })

  it('is followed five times and no more', async () => {
    let requests = 0
    const url = await listen((_req, res) => {
      requests += 1
      res.writeHead(307, { location: '/again' }).end()
    })
    expect((await post(url)).status).toBe(307)
    expect(requests).toBe(6)
  })
})

describe('a whole turn', () => {
  const OLLAMA = { provider: 'ollama', model: 'm' }
  const RETRY_AT_ONCE: RetryPolicy = { max_attempts: 2, initial_delay_ms: 0, max_delay_ms: 0, retry_on: ['network'] }

  /** One line of Ollama's stream. */
  function line(content: string, done = false): string {
    const counts = done ? { done_reason: 'stop', prompt_eval_count: 3, eval_count: 2 } : {}
    return `${JSON.stringify({ model: 'm', message: { role: 'assistant', content }, done, ...counts })}\n`
  }

  it('goes the longer way only when its limit is above 300 seconds', async () => {
    const encodings: Array<string | undefined> = []
    const url = await listen((req, res) => {
      encodings.push(req.headers['accept-encoding']?.toString())
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      res.write(line('hel'))
      res.end(line('lo', true))
    })
    const engine = create_engine({ providers: { ollama: { base_url: url } }, defaults: OLLAMA })
    const long = await engine.generate({ prompt: 'hi', turn_timeout_ms: LONG_TURN_MS })
    expect(long.content).toBe('hello')
    expect(long.usage).toMatchObject({ input_tokens: 3, output_tokens: 2 })
    expect((await engine.generate({ prompt: 'hi', turn_timeout_ms: 300_000 })).content).toBe('hello')
    expect((await engine.generate({ prompt: 'hi' })).content).toBe('hello')
    expect(encodings[0]).toBe('identity')
    expect(encodings.slice(1)).toEqual([expect.stringContaining('gzip'), expect.stringContaining('gzip')])
  })

  it('takes its limit from the engine, and leaves a request to the fetch that its provider was given', async () => {
    const url = await listen((_req, res) => {
      res.end()
    })
    const own = vi.fn<typeof fetch>(async () => new Response(line('mine', true), { headers: { 'content-type': 'application/x-ndjson' } }))
    const engine = create_engine({
      providers: { ollama: { base_url: url, fetch: own } },
      defaults: { ...OLLAMA, turn_timeout_ms: LONG_TURN_MS },
    })
    expect((await engine.generate({ prompt: 'hi' })).content).toBe('mine')
    expect(own).toHaveBeenCalledTimes(1)
  })

  it('is tried again after its connection was dropped in the middle', async () => {
    let requests = 0
    const url = await listen((_req, res) => {
      requests += 1
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      res.write(line('hel'))
      if (requests === 1) setImmediate(() => res.destroy())
      else res.end(line('lo', true))
    })
    const engine = create_engine({ providers: { ollama: { base_url: url } }, defaults: OLLAMA })
    const result = await engine.generate({
      prompt: 'hi',
      turn_timeout_ms: LONG_TURN_MS,
      retry: RETRY_AT_ONCE,
    })
    expect(result.content).toBe('hello')
    expect(requests).toBe(2)
  })

  it('ends as aborted when the caller aborts it before a word has come', async () => {
    const controller = new AbortController()
    const url = await listen(() => {
      controller.abort()
    })
    const engine = create_engine({ providers: { ollama: { base_url: url } }, defaults: OLLAMA })
    const call = engine.generate({
      prompt: 'hi',
      turn_timeout_ms: LONG_TURN_MS,
      abort: controller.signal,
    })
    await expect(call).rejects.toBeInstanceOf(aborted_error)
  })
})
