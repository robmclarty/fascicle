/**
 * What sends a native turn's request, chosen by how long the turn may take.
 *
 * Node's `fetch` gives up on a server that sends nothing for 300 seconds,
 * before the response's headers or between two chunks of its body, and only a
 * dispatcher from the `undici` package can change that. A local model can go
 * without a word for longer. Ollama sends its headers with the first token,
 * so it's silent while it reads the whole prompt, and it holds a tool call
 * back until the model has written all of it. A turn whose `turn_timeout_ms`
 * is longer than that therefore goes over `node:http` or `node:https`, which
 * wait until the turn's own signal ends them.
 *
 * Every other turn uses `fetch` as before.
 */

import { request as http_request } from 'node:http'
import type { ClientRequest, IncomingMessage } from 'node:http'
import { request as https_request } from 'node:https'
import type { Socket } from 'node:net'
import { Readable } from 'node:stream'

/** How long Node's `fetch` waits for a server that sends nothing. */
export const FETCH_SILENCE_LIMIT_MS = 300_000

/** How long a connection may take to open, which is what `fetch` gives it. */
const CONNECT_LIMIT_MS = 10_000

/** How long a connection is quiet before the system asks whether the other side is still there. */
const PROBE_AFTER_MS = 60_000

const MAX_REDIRECTS = 5

/** The one kind of request that a native turn makes. */
type TurnPost = {
  readonly method: 'POST'
  readonly headers: Record<string, string>
  readonly body: string
  readonly signal: AbortSignal
}

type SendTurn = (url: string, init: TurnPost) => Promise<Response>

// The global as it was when this module loaded, which is Node's own unless the
// app had replaced it already. One that an app or a test puts in its place
// later gets the requests of its long turns too.
const node_fetch = globalThis.fetch

/**
 * The function that sends a turn's request when its provider was given no
 * `fetch` of its own.
 */
export function turn_fetch(turn_timeout_ms: number | undefined): SendTurn {
  const outlasts_fetch = turn_timeout_ms !== undefined && turn_timeout_ms > FETCH_SILENCE_LIMIT_MS
  return outlasts_fetch && globalThis.fetch === node_fetch ? post_and_wait : globalThis.fetch
}

/**
 * Send a request as `fetch` would, and wait for its answer until the signal
 * says to stop.
 *
 * The answer comes back as a `Response` whose body is still arriving. A
 * failed connection rejects with Node's own error, whose `code` is what the
 * retry policy reads.
 */
async function post_and_wait(url: string, init: TurnPost): Promise<Response> {
  let target = new URL(url)
  for (let redirects = 0; ; redirects += 1) {
    const incoming = await open(target, init)
    const next = redirects < MAX_REDIRECTS ? moved_to(incoming, target) : undefined
    if (next === undefined) return as_response(incoming)
    incoming.resume()
    target = next
  }
}

/**
 * Send one request and wait for the head of its answer.
 *
 * `identity` asks for a body that isn't compressed, since nothing here would
 * decompress it, and a `timeout` of zero is no limit on silence. The probes
 * are how a connection finds out that the machine at its other end is gone,
 * which a server that's only slow never triggers.
 */
function open(target: URL, init: TurnPost): Promise<IncomingMessage> {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const secure = target.protocol === 'https:'
    const send: typeof http_request = secure ? https_request : http_request
    const outgoing = send(target, {
      method: init.method,
      headers: { accept: '*/*', 'accept-encoding': 'identity', 'user-agent': 'node', ...init.headers },
      signal: init.signal,
      timeout: 0,
    })
    // The listener stays on for the life of the request: a socket error after
    // the head arrived would otherwise be an uncaught exception.
    outgoing.on('error', reject)
    outgoing.on('response', resolve)
    // An answer that switches protocols ends the request with neither of those.
    outgoing.on('close', () => {
      reject(new Error('the connection closed before an answer came'))
    })
    outgoing.on('socket', (socket) => {
      limit_connecting(outgoing, socket, secure ? 'secureConnect' : 'connect')
    })
    outgoing.setSocketKeepAlive(true, PROBE_AFTER_MS)
    outgoing.end(init.body)
  })
}

/**
 * End a request whose connection isn't open after ten seconds, where `opened`
 * is the event that says it is. A machine that's switched off never answers,
 * and the system would go on trying for more than a minute.
 */
function limit_connecting(outgoing: ClientRequest, socket: Socket, opened: 'connect' | 'secureConnect'): void {
  if (!socket.connecting) return
  const timer = setTimeout(() => {
    const seconds = String(CONNECT_LIMIT_MS / 1000)
    outgoing.destroy(Object.assign(new Error(`no connection after ${seconds} seconds`), { code: 'ETIMEDOUT' }))
  }, CONNECT_LIMIT_MS)
  const clear = (): void => {
    clearTimeout(timer)
  }
  socket.once(opened, clear)
  socket.once('close', clear)
}

/**
 * Where a redirect that keeps the method and the body sends the request on
 * to, or undefined when the answer is the final one.
 *
 * It's followed within one origin, so that the key and the conversation go
 * nowhere that the app didn't name: another port can be another program. The
 * one exception is a move from `http` to `https` on the same host, when both
 * use their usual port. Any other redirect comes back as it is, and its status
 * makes the turn fail.
 */
export function moved_to(answer: Pick<IncomingMessage, 'statusCode' | 'headers'>, from: URL): URL | undefined {
  const { statusCode, headers } = answer
  if ((statusCode !== 307 && statusCode !== 308) || headers.location === undefined) return undefined
  const to = URL.parse(headers.location, from.href)
  if (to === null) return undefined
  const made_secure = from.protocol === 'http:' && to.protocol === 'https:' && to.host === from.host && to.port === ''
  return made_secure || to.origin === from.origin ? to : undefined
}

/** The answer as the `Response` that the adapters read. */
function as_response(incoming: IncomingMessage): Response {
  const headers = new Headers()
  for (const [name, values] of Object.entries(incoming.headersDistinct)) {
    for (const value of values ?? []) headers.append(name, value)
  }
  return new Response(Readable.toWeb(incoming), { status: incoming.statusCode ?? 0, headers })
}
