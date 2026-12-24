/**
 * Which `Host` a server on this machine takes a message under.
 *
 * A page that somebody visits can point a domain of its own at 127.0.0.1
 * (DNS rebinding). The browser then takes the agent for a part of that
 * page's site, so the page can post JSON to it and read the answers, and the
 * agent is never asked first. Such a request still names the page's domain
 * in its `Host`, which is how it's told apart. The viewer checks its own
 * requests the same way (src/viewer/server.ts).
 */

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/

/**
 * The host that a URL names, lowercased and without its port, or `undefined`
 * for text that isn't a URL.
 */
function host_in(url: string): string | undefined {
  return URL.parse(url)?.hostname
}

/**
 * Whether a server that listens at the URL `base` takes a message whose
 * `Host` header is `header`.
 *
 * On a loopback address it takes one that names loopback too, whatever the
 * port, and one that names the host of the card's URL, which is what clients
 * call and what a proxy in front of the server passes on. On any other
 * address it takes them all, since somebody opened it to a network on
 * purpose, where other names can be right.
 */
export function takes_host(base: string, card_url: string, header: string | undefined): boolean {
  if (!LOOPBACK.test(host_in(base) ?? '')) return true
  const named = host_in(`http://${header ?? ''}`)
  return named !== undefined && (LOOPBACK.test(named) || named === host_in(card_url))
}
