/**
 * mcp_servers: the MCP servers a client sends with a session, connected
 * for the session's flow.
 *
 * Zed sends the MCP servers its user configured with every session. An
 * agent whose config sets `mcp_servers` connects to each one through
 * `mcp_client` from fascicle/mcp and hands their tools to the flow builder.
 * A server that can't be reached is left out with a warning on stderr
 * rather than failing the session, so one broken entry in the editor's
 * settings can't stop every thread, and the warning is kept for a client
 * that shows notices. A server's `env` and `headers` values are
 * credentials, so a warning carries the server's name and its error with
 * those values cut out, and nothing else of the server. The one value that
 * stays is a value under three characters, which is too short to tell from
 * the message's own words and numbers.
 *
 * Each tool is named `mcp__<server>__<tool>`, the form Claude Code uses, so
 * two servers' tools don't collide and none takes a workspace tool's name.
 * A provider takes a tool name of 64 characters at most, and the engine
 * refuses two tools under one name, so a name that runs longer, or that
 * another tool already took once the server's name was cleaned up, is cut
 * and ends in a hash of its server and tool. The tool still calls its
 * server under the name the server gave it.
 *
 * An MCP tool can do anything its server can, so each one asks before it
 * runs whenever the session's mode asks before a command. The approval
 * knows these calls the way it knows the workspace tools', by the input
 * their `needs_approval` was asked about, so a flow's own tool that copies
 * one's name doesn't pass for it. It also learns which server the call goes
 * to, since a client can send an open session another one under the same
 * name, and an "always" given for the first says nothing about the second.
 *
 * The connections last as long as the session, and close when the client
 * closes the session or the connection.
 */

import { createHash } from 'node:crypto'
import type { McpServer } from '@agentclientprotocol/sdk'
import type { Tool } from '#engine'
import { mcp_client } from '#mcp'
import type { McpClientConfig, McpClientHandle } from '#mcp'
import { is_record } from '#schema'
import { asks_before } from './modes.js'
import type { AcpSession } from './types.js'

/**
 * The MCP transports the agent tells a client it speaks beside stdio, which
 * every agent takes.
 */
export const MCP_CAPABILITIES = { http: true } as const

/** What went wrong with one MCP server, in the words a client shows the user. */
export type McpWarning = {
  readonly title: string
  readonly description: string
}

/**
 * A session's MCP servers, connected: every tool they offer, the way to
 * close them all, and a warning for each server that was left out.
 */
export type McpConnections = {
  readonly tools: ReadonlyArray<Tool>
  readonly close: () => Promise<void>
  readonly warnings: ReadonlyArray<McpWarning>
}

/** The connections of a session with no MCP servers. */
export const NO_MCP: McpConnections = { tools: [], close: async () => {}, warnings: [] }

/** The longest tool name a provider takes. */
const NAME_LIMIT = 64

/**
 * The shortest `env` or `headers` value that's cut out of a warning
 * wherever it appears. A shorter one, such as `true` or `8080`, is cut only
 * where it stands whole, since cutting it out of the middle of every word
 * and number would shred the message it happens to appear in.
 */
const SECRET_LENGTH = 8

/**
 * The shortest `env` or `headers` value that's cut out of a warning at
 * all. A value of one or two characters, such as `1` or `no`, stands whole
 * in ordinary error text (the `1` of `exit 1`, the last octet of
 * `127.0.0.1`), so cutting it hides the error and protects nothing worth
 * calling a secret.
 */
const SHORTEST_CUT = 3

/** How many characters of a hash end a shortened name. */
const HASH_LENGTH = 8

/** Who the agent says it is to each server. */
type McpIdentity = { readonly name: string; readonly version: string }

/**
 * The entry of the server each connected tool came from, as the client sent
 * it. An entry holds the server's credentials, so it's compared and never
 * shown.
 */
const entries = new WeakMap<Tool, string>()

/**
 * The validated inputs each session's MCP tools were asked about, each with
 * the entry of the server its tool came from.
 */
const asked = new WeakMap<AcpSession, WeakMap<object, string>>()

/**
 * Say on stderr what went wrong with a session's MCP servers, since the
 * session carries on without what failed.
 */
function warn(message: string): void {
  process.stderr.write(`fascicle/acp: ${message}\n`)
}

/**
 * A list of names and values as the record a transport takes.
 */
function record_of(entries: ReadonlyArray<{ readonly name: string; readonly value: string }>): Record<string, string> {
  return Object.fromEntries(entries.map(({ name, value }) => [name, value]))
}

/**
 * How `mcp_client` reaches a server the client sent, or undefined for a
 * transport it doesn't speak. A stdio server starts in the session's cwd
 * with the variables the client gave it on top of the MCP SDK's own short
 * list, so it doesn't inherit the agent's provider keys.
 */
function client_config(server: McpServer, cwd: string): McpClientConfig | undefined {
  if ('command' in server) {
    return { transport: 'stdio', command: server.command, args: [...server.args], env: record_of(server.env), cwd }
  }
  if (server.type === 'http') return { transport: 'http', url: server.url, headers: record_of(server.headers) }
  return undefined
}

/**
 * `text` with one `env` or `headers` value cut out. A short value is cut
 * where no letter, digit, or underscore adjoins it, and a value under
 * three characters is left where it is.
 */
function without_value(text: string, value: string): string {
  if (value.length < SHORTEST_CUT) return text
  if (value.length >= SECRET_LENGTH) return text.replaceAll(value, '[redacted]')
  const literal = value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)
  return text.replaceAll(new RegExp(String.raw`(?<!\w)${literal}(?!\w)`, 'g'), '[redacted]')
}

/**
 * `text` with the `env` and `headers` values of `server` cut out, the
 * longest first, since an error that quotes one would carry it to stderr
 * and to the client.
 */
function without_secrets(server: McpServer, text: string): string {
  const pairs = 'command' in server ? server.env : 'headers' in server ? server.headers : []
  const values = pairs.map(({ value }) => value)
  return values.toSorted((a, b) => b.length - a.length).reduce(without_value, text)
}

const NEEDS_AUTHORIZATION =
  "it answered 401, which means that its entry in your editor's MCP settings sends no token it accepts (fix the entry's headers)"

/**
 * The warning for a server left out of the session, also written to
 * stderr, for a client that shows no notices. `error` is the server's own
 * failure, which is the part that can quote one of its values.
 */
function left_out(server: McpServer, reason: string, error?: string): McpWarning {
  const detail = error === undefined ? '' : ` (${without_secrets(server, error)})`
  const description = `${reason}${detail}, so its tools are left out of the session`
  warn(`MCP server ${server.name}: ${description}`)
  return { title: `MCP server ${server.name} isn't connected`, description }
}

/**
 * Connect to one server, or return the warning that says why it was left
 * out, so the session starts without it. A missing MCP SDK isn't one
 * server's failure, so that error is thrown on.
 */
async function connect_server(
  server: McpServer,
  cwd: string,
  identity: McpIdentity,
): Promise<McpClientHandle | McpWarning> {
  const config = client_config(server, cwd)
  if (config === undefined) return left_out(server, "it uses a transport this agent doesn't speak")
  const name_prefix = `mcp__${server.name.replaceAll(/[^\w-]/g, '_')}__`
  try {
    return await mcp_client(config, { client_info: identity, name_prefix })
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'mcp_sdk_missing_error') throw err
    // The error's own advice is for the app that called `mcp_client`. Here
    // the entry came from the editor, so the fix is in the editor's settings.
    if (err instanceof Error && err.name === 'mcp_auth_required_error') return left_out(server, NEEDS_AUTHORIZATION)
    return left_out(server, "it couldn't be reached", err instanceof Error ? err.message : String(err))
  }
}

/**
 * Close every connection, warning about any that fails to close rather
 * than leaving the others open.
 */
async function close_all(handles: ReadonlyArray<McpClientHandle>): Promise<void> {
  const results = await Promise.allSettled(handles.map((handle) => handle.close()))
  for (const result of results) {
    if (result.status === 'rejected') {
      const reason: unknown = result.reason
      warn(`couldn't close an MCP server (${reason instanceof Error ? reason.message : String(reason)})`)
    }
  }
}

/**
 * A tool's name cut to the limit, ending in a hash of the server it came
 * from (by its place in the list and its name as the client sent it) and
 * the name `mcp_client` gave the tool, so two tools that would share a name
 * each get one of their own.
 */
function shortened(name: string, server: McpServer, index: number): string {
  const hash = createHash('sha256').update(`${index}\0${server.name}\0${name}`).digest('hex').slice(0, HASH_LENGTH)
  return `${name.slice(0, NAME_LIMIT - HASH_LENGTH - 1)}_${hash}`
}

/**
 * Whether `value` is a connection instead of the warning that stands in
 * for one.
 */
function is_handle(value: McpClientHandle | McpWarning): value is McpClientHandle {
  return 'tools' in value
}

/**
 * Connect to every server the client sent for a session, all at once, and
 * gather their tools under names no two of them share and no provider
 * refuses.
 */
export async function connect_mcp_servers(
  servers: ReadonlyArray<McpServer>,
  cwd: string,
  identity: McpIdentity,
): Promise<McpConnections> {
  if (servers.length === 0) return NO_MCP
  const settled = await Promise.allSettled(
    servers.map(async (server) => ({ server, entry: await connect_server(server, cwd, identity) })),
  )
  const reached = settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []))
  const handles = reached.map(({ entry }) => entry).filter(is_handle)
  const failed = settled.find((result) => result.status === 'rejected')
  if (failed !== undefined) {
    await close_all(handles)
    throw failed.reason
  }
  const tools = new Map<string, Tool>()
  const warnings: McpWarning[] = []
  // Every server was reached or left out by here, so each one's place in
  // `reached` is its place in the list the client sent.
  reached.forEach(({ server, entry }, index) => {
    if (!is_handle(entry)) {
      warnings.push(entry)
      return
    }
    const sent = JSON.stringify(server)
    for (const tool of entry.tools) {
      const name = tool.name.length > NAME_LIMIT || tools.has(tool.name) ? shortened(tool.name, server, index) : tool.name
      if (tools.has(name)) {
        warn(`MCP server ${server.name} offers a tool named ${tool.name} twice, so the second one is left out`)
        continue
      }
      const named = name === tool.name ? tool : { ...tool, name }
      entries.set(named, sent)
      tools.set(name, named)
    }
  })
  return { tools: [...tools.values()], close: () => close_all(handles), warnings }
}

/**
 * Whether one of the session's MCP tools was asked about this very input,
 * which makes the call one of theirs rather than a call to a tool that only
 * shares a name with one.
 */
export function is_mcp_call(session: AcpSession, input: unknown): boolean {
  return is_record(input) && asked.get(session)?.has(input) === true
}

/**
 * The entry of the server an MCP call goes to, as the client sent it, for a
 * grant that has to end once another server answers under the same name.
 * It's empty for a call that none of the session's MCP tools was asked about.
 */
export function mcp_entry(session: AcpSession, input: unknown): string {
  return (is_record(input) ? asked.get(session)?.get(input) : undefined) ?? ''
}

/**
 * The session's MCP tools, each asking before it runs whenever the
 * session's mode asks before a command, and marking the input it was asked
 * about as one of the session's own MCP calls. The tools are made as the
 * session is, so they reach it through `session` at each call.
 */
export function gated_mcp_tools(tools: ReadonlyArray<Tool>, session: () => AcpSession): ReadonlyArray<Tool> {
  return tools.map((tool) => ({
    ...tool,
    needs_approval: (input: unknown) => {
      const current = session()
      const inputs = asked.get(current) ?? new WeakMap<object, string>()
      asked.set(current, inputs)
      if (is_record(input)) inputs.set(input, entries.get(tool) ?? '')
      return asks_before(current.mode(), 'command')
    },
  }))
}
