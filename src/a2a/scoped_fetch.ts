/**
 * The fetch that `a2a_step` hands the A2A client, which adds the config's
 * headers only to requests bound for the origin of the configured URL.
 */

import { a2a_error } from './errors.js'

/**
 * The headers as they are, or an `a2a_error` for one that can't be sent, such
 * as a token with a line break inside it. The error that `Headers` throws for
 * it quotes the whole value, so this one names the header and leaves the
 * value out.
 */
function sendable(headers: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  for (const [name, value] of Object.entries(headers)) {
    try {
      new Headers().set(name, value)
    } catch {
      throw new a2a_error(
        `the header "${name}" holds a line break or another character that can't go in a header: check where its value is read from`,
      )
    }
  }
  return headers
}

type Headers_source =
  | Readonly<Record<string, string>>
  | (() => Promise<Readonly<Record<string, string>>>)
  | undefined

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])
// As many as `fetch` follows by itself.
const MAX_REDIRECTS = 20

/**
 * What the request after a redirect is sent with, the way `fetch` does it:
 * 307 and 308 repeat the request, and any other turns a POST, which is how
 * the client sends a message, into a GET without a body.
 */
function after_redirect(init: Parameters<typeof fetch>[1], status: number): Parameters<typeof fetch>[1] {
  if (status === 307 || status === 308 || init?.method !== 'POST') return init
  const { body, ...rest } = init
  const headers = new Headers(init.headers)
  headers.delete('content-type')
  return { ...rest, method: 'GET', headers }
}

/**
 * Wrap `inner` so the headers go with a request only when it is bound for the
 * origin of `base_url`.
 *
 * The headers are usually credentials, and the agent's card chooses the URL
 * that messages are sent to. A card that names another origin would otherwise
 * be handed the caller's token, so a request to any other origin goes out
 * without them, and the headers function isn't run for it.
 *
 * The same holds for a redirect. `fetch` takes every header but a few along
 * to wherever one points, an API key's own header included, so the redirects
 * of the origin are followed here, each as a request of its own.
 */
export function scoped_fetch(base_url: string, source: Headers_source, inner: typeof fetch = fetch): typeof fetch {
  const home = new URL(base_url).origin
  const send = async (
    input: Parameters<typeof fetch>[0],
    init: Parameters<typeof fetch>[1],
    redirects: number,
  ): Promise<Response> => {
    const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (source === undefined || new URL(target, base_url).origin !== home) return inner(input, init)
    const extra = sendable(typeof source === 'function' ? await source() : source)
    const headers = new Headers(init?.headers)
    for (const [name, value] of Object.entries(extra)) headers.set(name, value)
    const response = await inner(input, { ...init, headers, redirect: 'manual' })
    const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get('location') : null
    if (location === null) return response
    await response.body?.cancel()
    if (redirects === MAX_REDIRECTS) throw new TypeError(`${base_url} redirected more than ${MAX_REDIRECTS} times`)
    return send(new URL(location, new URL(target, base_url)), after_redirect(init, response.status), redirects + 1)
  }
  return (input, init) => send(input, init, 0)
}
