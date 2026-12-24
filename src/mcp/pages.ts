/**
 * Reading a listing that a server hands out in pages.
 */

import { mcp_error } from './errors.js'

type Page = { nextCursor?: string | undefined }

/**
 * Asks for one page after another until a page names no next one, and gives
 * them all in order. `what` is what the pages list, for the error.
 *
 * An empty cursor ends the listing too, since a server may send one where it
 * means none. A cursor that comes back a second time means that the server
 * is going round in a circle and would be asked for ever, so that's an error.
 */
export async function every_page<page extends Page>(
  what: string,
  ask: (params: { cursor: string } | undefined) => Promise<page>,
): Promise<page[]> {
  const pages: page[] = []
  const seen = new Set<string>()
  let cursor = ''
  do {
    const page = await ask(cursor === '' ? undefined : { cursor })
    pages.push(page)
    cursor = page.nextCursor ?? ''
    if (seen.has(cursor)) {
      throw new mcp_error(
        `MCP server sent the same cursor twice while listing its ${what}, so the listing would never end: report it to the server's author`,
      )
    }
    seen.add(cursor)
  } while (cursor !== '')
  return pages
}
