/**
 * Inbound MCP: connect to an external MCP server and surface its tools as plain
 * Fascicle `Tool[]`.
 */

import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { Tool, ToolExecContext } from '#engine'
import { as_record, is_record, json_schema_to_standard } from '#schema'
import { mcp_auth_required_error, mcp_error } from './errors.js'
import { every_page } from './pages.js'
import { create_resources, type McpResources } from './resources.js'
import { call_result_to_output } from './result_mapping.js'
import { register_sampling, type McpSamplingConfig } from './sampling.js'
import { load_client_sdk, type McpClientSdk } from './sdk_loader.js'

const DEFAULT_CLIENT_INFO = { name: 'fascicle', version: '0.0.0' }

// How long a tool call can go without a word before it's given up, when the
// app sets no `silence_limit_ms`: on a server that this process started, and
// on one that may be across a network. Claude Code waits as long for each.
// Node's own `fetch` drops a silent connection after the shorter of the two.
const STDIO_SILENCE_LIMIT_MS = 1_800_000
const SILENCE_LIMIT_MS = 300_000

// The longest wait that one Node timer can keep, close to 25 days.
const MAX_TIMER_MS = 2_147_483_647

export type McpStdioConfig = {
  transport: 'stdio'
  command: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
}

export type McpStreamableHttpConfig = {
  transport: 'http'
  url: string
  headers?: Record<string, string>
  // The SDK's OAuth provider interface, for a token that expires, refreshes,
  // or comes from a `client_credentials` grant. The transport asks it for a
  // token on each request. A flow that needs the user in a browser doesn't
  // fit here: run it on a transport of your own and pass `transport: 'client'`.
  auth_provider?: OAuthClientProvider
  // Replaces the global `fetch` for every request the transport makes, the
  // OAuth ones included (a proxy, a recorder, a test double).
  fetch?: McpFetch
  // Rejoins a session the server already knows. The handshake is skipped, so
  // the server's capabilities are unknown to this connection.
  session_id?: string
  // How the transport retries a dropped event stream.
  reconnection?: McpReconnectionOptions
}

export type McpFetch = (url: string | URL, init?: RequestInit) => Promise<Response>

/**
 * The backoff for reopening a dropped event stream. The wait before retry
 * `n` (counting from zero) is `initial_delay_ms * delay_grow_factor^n`, capped
 * at `max_delay_ms`, and the transport gives up after `max_retries`.
 */
export type McpReconnectionOptions = {
  max_retries: number
  initial_delay_ms: number
  max_delay_ms: number
  delay_grow_factor: number
}

// Escape hatch: hand in an already-connected Client (a transport the adapter
// does not build, a test harness, a shared connection). Its lifecycle stays
// with the caller, so the returned `close` is a no-op for this variant.
export type McpExistingClientConfig = {
  transport: 'client'
  client: Client
}

export type McpClientConfig =
  | McpStdioConfig
  | McpStreamableHttpConfig
  | McpExistingClientConfig

export type McpClientOptions = {
  // Identity sent in the MCP handshake; defaults to Fascicle.
  client_info?: { name: string; version: string }
  // When set, only tools whose name is listed are surfaced.
  include?: ReadonlyArray<string>
  // Supplies a description for tools that advertise none.
  default_description?: (tool_name: string) => string
  // Prepended, as written, to each surfaced tool's name, so two servers'
  // tools can share a call without colliding. The server is still called by
  // its own name, and `include` and `default_description` see that name too.
  name_prefix?: string
  // Marks surfaced tools as needing approval, so the engine asks
  // `on_tool_approval` before each call and refuses the call when no handler
  // is set. Unset (the default) gates nothing. See McpApprovalPolicy.
  needs_approval?: McpApprovalPolicy
  // How many milliseconds a call to one of the server's tools can go with
  // neither an answer nor a progress message before it's given up. Unset,
  // that's thirty minutes for a `stdio` server and five for the others.
  silence_limit_ms?: number
  // Lets the server ask this client for completions (MCP sampling), answered
  // by the engine and model named here. Setting it is what declares the
  // capability to the server, and unset declares nothing.
  sampling?: McpSamplingConfig
}

/**
 * What a server advertised about one tool, as an approval policy sees it. The
 * name is the server's own, without `name_prefix`. `annotations` holds the
 * hints the server sent (`readOnlyHint`, `destructiveHint`, and so on), and it
 * is absent when the server sent none. The server wrote those hints, so a
 * policy that trusts them trusts the server.
 */
export type McpAdvertisedTool = {
  name: string
  annotations?: Record<string, unknown>
}

/**
 * Which surfaced tools need approval. `true` gates every tool and `false`
 * gates none. A function is called once for each tool as it is surfaced, and
 * answers for that tool with a boolean or with a predicate over the call's
 * input, which becomes the tool's own `needs_approval`.
 */
export type McpApprovalPolicy =
  | boolean
  | ((tool: McpAdvertisedTool) => boolean | ((input: unknown) => boolean | Promise<boolean>))

export type McpClientHandle = {
  readonly tools: ReadonlyArray<Tool>
  readonly close: () => Promise<void>
  // What the server publishes besides tools. It costs nothing until a method
  // is called.
  readonly resources: McpResources
}

/**
 * Connects to an MCP server and surfaces its advertised tools as Fascicle
 * `Tool[]`, plus a `close` handle for the connection.
 *
 * Owns the connection lifecycle (config in, `{ tools, close }` out) so callers
 * do not have to import SDK transport classes themselves. Each advertised MCP
 * tool becomes an ordinary `Tool`: its JSON Schema is wrapped as a `ToolSchema`
 * the loop validates against and the provider receives back unchanged, and
 * `execute` forwards to `callTool`, propagating the run's abort signal. For the
 * `client` transport variant the caller keeps ownership of the connection, so
 * `close` is a no-op. A connection this call opened is closed again when
 * no handle comes of it, because the listing failed or the approval policy
 * threw. A server that advertises no tools is not asked for any, and its
 * handle carries an empty `tools` beside its `resources`.
 *
 * The SDK checks a result's `structuredContent` against the schema that its
 * latest listing held, so with several pages it checks the last page's tools.
 */
export async function mcp_client(
  config: McpClientConfig,
  options: McpClientOptions = {},
): Promise<McpClientHandle> {
  check_silence_limit(options.silence_limit_ms)
  const connection = await open_connection(config, options)
  return build_handle(config, options, connection).catch(async (err: unknown) => {
    // A client this call connected has no other owner yet, so it closes
    // here, taking a spawned stdio server with it. The first failure is the
    // one the caller sees, even if the close fails too.
    if (connection.owned) await connection.client.close().catch(() => undefined)
    throw connection.translate(err)
  })
}

/**
 * Throws `mcp_error` for a silence limit that no timer can keep. Node fires a
 * timer of `NaN`, or of more milliseconds than it can count, as soon as it's
 * set, so every call would be given up as it began.
 */
function check_silence_limit(limit: number | undefined): void {
  if (limit === undefined) return
  if (Number.isSafeInteger(limit) && limit >= 1 && limit <= MAX_TIMER_MS) return
  throw new mcp_error(
    `silence_limit_ms must be a whole number from 1 through ${MAX_TIMER_MS}, got ${String(limit)}: pass it in milliseconds, or leave it out for the default`,
  )
}

/** Lists the server's tools over an open connection and wraps each one. */
async function build_handle(
  config: McpClientConfig,
  options: McpClientOptions,
  { client, owned, translate }: Connection,
): Promise<McpClientHandle> {
  const include = options.include !== undefined ? new Set(options.include) : undefined
  const pages = advertises_no_tools(client)
    ? []
    : await every_page('tools', (params) => client.listTools(params))
  const tools: Tool[] = []
  for (const advertised of pages.flatMap((page) => page.tools)) {
    if (include !== undefined && !include.has(advertised.name)) continue
    tools.push(to_fascicle_tool(client, advertised, options, translate, call_wait(config, options)))
  }

  return {
    tools,
    close: async () => {
      if (owned) await client.close()
    },
    resources: create_resources(client, translate),
  }
}

/**
 * True when the handshake said the server has no tools at all, as a server
 * that only publishes resources does. Asking such a server to list its tools
 * is answered with a JSON-RPC error, so the handle carries an empty `tools`
 * instead. A connection with no handshake to read (a session rejoined by
 * `session_id`) is asked.
 */
function advertises_no_tools(client: Client): boolean {
  const capabilities = client.getServerCapabilities()
  return capabilities !== undefined && capabilities.tools === undefined
}

/** Turns an error from the SDK into the one the caller should see. */
type ErrorTranslator = (err: unknown) => unknown

type Connection = {
  client: Client
  // False for a client the caller connected, whose lifecycle stays theirs.
  owned: boolean
  translate: ErrorTranslator
}

/**
 * Returns the caller's already-connected client as-is, or lazily loads the
 * SDK and connects a fresh client over the configured transport.
 *
 * An `http` connection carries a translator that turns the SDK's auth
 * failures into `mcp_auth_required_error`, for the handshake and for every
 * later request. A client the caller connected keeps the SDK's errors as they
 * are, since the caller built its transport and already holds the SDK.
 *
 * With `sampling` set, a fresh client declares the capability and has its
 * handler in place before it connects. A client the caller connected gets
 * the handler only, since its capabilities were declared when it was built.
 */
async function open_connection(
  config: McpClientConfig,
  options: McpClientOptions,
): Promise<Connection> {
  const sampling = options.sampling
  if (config.transport === 'client') {
    if (sampling !== undefined) register_sampling(await load_client_sdk(), config.client, sampling)
    return { client: config.client, owned: false, translate: same_error }
  }
  const sdk = await load_client_sdk()
  const translate = config.transport === 'http' ? auth_translator(sdk, config.url) : same_error
  const info = options.client_info ?? DEFAULT_CLIENT_INFO
  // Capabilities are fixed when the Client is constructed, and the SDK
  // refuses a sampling handler on a client that declared none.
  const client =
    sampling !== undefined
      ? new sdk.Client(info, { capabilities: { sampling: {} } })
      : new sdk.Client(info)
  if (sampling !== undefined) register_sampling(sdk, client, sampling)
  await client.connect(build_transport(sdk, config)).catch((err: unknown) => {
    throw translate(err)
  })
  return { client, owned: true, translate }
}

/** The translator for a connection whose errors pass through untouched. */
function same_error(err: unknown): unknown {
  return err
}

/**
 * Builds the translator for one HTTP server: an auth failure becomes
 * `mcp_auth_required_error`, and anything else passes through.
 *
 * The SDK reports an auth failure two ways. With an `authProvider` whose
 * flow ends short of a usable token it throws `UnauthorizedError`, from the
 * handshake or from any later request. With no provider, or when the server
 * still answers 401 to a fresh token, the POST fails as a
 * `StreamableHTTPError` whose `code` is 401. The error names the server by
 * origin and path only, since a query string or userinfo can hold a secret.
 */
function auth_translator(sdk: McpClientSdk, url: string): ErrorTranslator {
  const parsed = new URL(url)
  const shown = `${parsed.origin}${parsed.pathname}`
  return (err) => {
    const unauthorized =
      err instanceof sdk.UnauthorizedError ||
      (err instanceof sdk.StreamableHTTPError && err.code === 401)
    return unauthorized ? new mcp_auth_required_error(shown, err) : err
  }
}

/**
 * Throws `mcp_error` for a header that can't be sent, such as one whose token
 * has a line break inside it. The first request would fail on it with an
 * error that quotes the whole value, so this names the header and leaves the
 * value out.
 */
function refuse_unsendable_headers(headers: Record<string, string>): void {
  for (const [name, value] of Object.entries(headers)) {
    try {
      new Headers().set(name, value)
    } catch {
      throw new mcp_error(
        `the MCP header "${name}" holds a line break or another character that can't go in a header: check where its value is read from`,
      )
    }
  }
}

/**
 * Constructs the SDK transport matching the config: a spawned child process
 * for `stdio`, a Streamable HTTP connection for `http`. Each option reaches
 * the SDK only when the config sets it, so the SDK's own defaults hold for
 * the rest.
 */
function build_transport(
  sdk: McpClientSdk,
  config: McpStdioConfig | McpStreamableHttpConfig,
): Transport {
  if (config.transport === 'stdio') {
    return new sdk.StdioClientTransport({
      command: config.command,
      ...(config.args !== undefined ? { args: config.args } : {}),
      ...(config.env !== undefined ? { env: config.env } : {}),
      ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
    })
  }
  const reconnection = config.reconnection
  refuse_unsendable_headers(config.headers ?? {})
  return new sdk.StreamableHTTPClientTransport(new URL(config.url), {
    ...(config.headers !== undefined ? { requestInit: { headers: config.headers } } : {}),
    ...(config.auth_provider !== undefined ? { authProvider: config.auth_provider } : {}),
    ...(config.fetch !== undefined ? { fetch: config.fetch } : {}),
    ...(config.session_id !== undefined ? { sessionId: config.session_id } : {}),
    ...(reconnection !== undefined
      ? {
          reconnectionOptions: {
            maxRetries: reconnection.max_retries,
            initialReconnectionDelay: reconnection.initial_delay_ms,
            maxReconnectionDelay: reconnection.max_delay_ms,
            reconnectionDelayGrowFactor: reconnection.delay_grow_factor,
          },
        }
      : {}),
  })
}

type CallWait = RequestOptions & { readonly timeout: number }

/**
 * How long a tool call waits for its answer, as options for the SDK.
 *
 * A call is given up after a stretch with neither an answer nor a progress
 * message, which `onprogress` is what asks the server for. Without a limit
 * some calls would never end. Over HTTP the SDK tells nobody that a reply was
 * lost with its connection. A server started over `stdio` can hang, or spoil
 * its answer by printing on the same line. When it dies, the SDK fails the
 * calls that wait on it, but only once every program that it left running has
 * let go of its output. All of that is rarer than a lost reply, so such a
 * server has longer. An app that knows its tools better sets
 * `silence_limit_ms`, which holds on every transport.
 */
function call_wait(config: McpClientConfig, options: McpClientOptions): CallWait {
  const unset = config.transport === 'stdio' ? STDIO_SILENCE_LIMIT_MS : SILENCE_LIMIT_MS
  const timeout = options.silence_limit_ms ?? unset
  return { timeout, resetTimeoutOnProgress: true, onprogress: () => undefined }
}

/**
 * True for the error that the SDK raises when a call's timer runs out. A
 * cancelled run comes back under the same code, and only the timer's error
 * says how long it waited.
 */
function went_silent(err: unknown, wait: CallWait): boolean {
  return as_record(as_record(err)?.['data'])?.['timeout'] === wait.timeout
}

/** A stretch of time as a message says it: whole minutes, or else seconds. */
function in_words(ms: number): string {
  const whole_minutes = ms % 60_000 === 0
  const count = ms / (whole_minutes ? 60_000 : 1000)
  return `${count} ${whole_minutes ? 'minute' : 'second'}${count === 1 ? '' : 's'}`
}

type AdvertisedTool = {
  name: string
  description?: string | undefined
  inputSchema: unknown
  annotations?: Record<string, unknown> | undefined
}

/**
 * Settles the approval policy for one advertised tool into the value its
 * `Tool.needs_approval` carries, or undefined when no policy is set.
 *
 * A function policy runs here, once, with the server's own name for the tool
 * and the annotations it advertised. Nothing in this module reads the
 * annotations: they are the server's claims about itself, and whether to
 * believe them is the policy's decision.
 */
function resolve_needs_approval(
  policy: McpApprovalPolicy | undefined,
  advertised: AdvertisedTool,
): Tool['needs_approval'] {
  if (typeof policy !== 'function') return policy
  return policy({
    name: advertised.name,
    ...(advertised.annotations !== undefined ? { annotations: advertised.annotations } : {}),
  })
}

/**
 * Wraps one advertised MCP tool as a Fascicle `Tool` whose `execute` forwards
 * to `callTool` on the shared client. Only the `Tool`'s name carries
 * `name_prefix`; the call, the fallback description, and the errors use the
 * server's own name.
 *
 * An already-aborted signal short-circuits before the wire call; otherwise the
 * signal is passed through so cancelling the run cancels the remote call. A
 * failed call goes through `translate`, so a token that expired mid-session
 * reads the same as one that was refused at connect. A call that `wait` gave
 * up on says that the tool may still be running, because a model that's told
 * it failed would run it a second time.
 */
function to_fascicle_tool(
  client: Client,
  advertised: AdvertisedTool,
  options: McpClientOptions,
  translate: ErrorTranslator,
  wait: CallWait,
): Tool {
  const name = advertised.name
  const description =
    advertised.description ?? options.default_description?.(name) ?? `MCP tool ${name}`
  const needs_approval = resolve_needs_approval(options.needs_approval, advertised)
  return {
    name: `${options.name_prefix ?? ''}${name}`,
    description,
    input_schema: json_schema_to_standard(advertised.inputSchema),
    ...(needs_approval !== undefined ? { needs_approval } : {}),
    execute: async (input: unknown, ctx: ToolExecContext) => {
      if (ctx.abort.aborted) {
        throw ctx.abort.reason instanceof Error
          ? ctx.abort.reason
          : new mcp_error(`MCP tool ${name} aborted before invocation`, { tool_name: name })
      }
      const result = await client
        .callTool({ name, arguments: is_record(input) ? input : undefined }, undefined, {
          ...wait,
          signal: ctx.abort,
        })
        .catch((err: unknown) => {
          if (!went_silent(err, wait)) throw translate(err)
          throw new mcp_error(
            `MCP tool ${name} went ${in_words(wait.timeout)} without an answer or a progress message, so the wait for it ended: the server may still be working on it, so check what it did before calling it again`,
            { tool_name: name },
          )
        })
      return call_result_to_output(result, name)
    },
  }
}
