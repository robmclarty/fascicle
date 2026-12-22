/**
 * Outbound MCP: expose a composed Fascicle flow as an MCP tool.
 *
 * `serve_flow` registers onto a caller-constructed `McpServer` (the caller owns
 * the transport, identity, and lifecycle, and can host many flows on one
 * server), so it needs only a type-only SDK import. By default each tool call
 * drives `run` once. When a tool offers forms it uses `durable` so a gate
 * can serve the result that the client approved.
 */

import { randomUUID } from 'node:crypto'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { ElicitRequestFormParams, ElicitResult, RequestId } from '@modelcontextprotocol/sdk/types.js'
import type { z } from 'zod'
import { memory_store } from '#adapters'
import { durable, run } from '#core'
import type { DurableOutcome, DurableRunOptions, Step, TrajectoryLogger } from '#core'
import { output_to_call_result } from './result_mapping.js'

/** The form the client shows and how the flow reads a submitted answer. */
export type McpElicitation = {
  message: string
  requested_schema: ElicitRequestFormParams['requestedSchema']
  /** Return undefined to refuse the answer. A gate takes any defined value as approval. */
  to_resume: (content: NonNullable<ElicitResult['content']>) => unknown
}

type Elicit = (id: string, payload: unknown) => McpElicitation | undefined

export type ServeFlowConfig<i, o> = {
  server: McpServer
  flow: Step<i, o>
  name: string
  description: string
  /**
   * Stays zod rather than joining the rest of the surface on `ToolSchema`.
   * `McpServer.registerTool` types `inputSchema` as a zod schema and offers no
   * JSON Schema entry point, and the SDK carries zod as a hard runtime
   * dependency, so a `serve_flow` caller already has zod resolved. Widening
   * this to a neutral schema would typecheck and then fail inside the SDK.
   */
  input_schema: z.ZodType<i>
  trajectory?: TrajectoryLogger
  /**
   * Offer a form when the flow suspends, or return undefined to stop at
   * that gate. Only the form goes to the client. Each call keeps its own
   * checkpoints in memory until the tool returns.
   */
  elicitation?: Elicit
  // Overrides the default value-to-CallToolResult mapping.
  to_result?: (output: o) => { text: string; structured?: Record<string, unknown> }
}

type Question = Extract<DurableOutcome<unknown>, { kind: 'suspended' }>
type Call = {
  server: McpServer['server']
  request_id: RequestId
  signal: AbortSignal
  elicit: Elicit
}

/** Keep the SDK's request timeout unless the gate has a deadline of its own. */
function time_left({ deadline_at, id }: Question): { timeout?: number } {
  if (deadline_at === undefined) return {}
  const left = deadline_at - Date.now()
  if (!(left > 0)) throw new Error(`The deadline for "${id}" passed. Start a new call to try again.`)
  return { timeout: Math.min(left, 2_147_483_647) }
}

/** Ask only for the fields the server chose and let the SDK check them before mapping the answer. */
async function ask(call: Call, question: Question): Promise<unknown> {
  const { server, signal, request_id, elicit } = call
  const { id, payload } = question
  signal.throwIfAborted()
  if (server.getClientCapabilities()?.elicitation?.form === undefined) {
    throw new Error(`The flow stopped at "${id}". Use an MCP client that supports form elicitation.`)
  }
  const form = elicit(id, payload)
  if (form === undefined) throw new Error(`The server offers no form for "${id}". Check the tool's elicitation option.`)
  const result = await server.elicitInput(
    { mode: 'form', message: form.message, requestedSchema: form.requested_schema },
    { relatedRequestId: request_id, signal, ...time_left(question) },
  )
  signal.throwIfAborted()
  if (result.action !== 'accept') throw new Error(`The client answered "${id}" with "${result.action}". The flow stopped.`)
  if (result.content === undefined) throw new Error(`The client submitted no form data for "${id}". Submit the filled form.`)
  const data = await form.to_resume(result.content)
  if (data === undefined) throw new Error(`The server refused the answer for "${id}". The flow stopped.`)
  return data
}

/**
 * A tool call owns one run, even when two calls are answering the same
 * question at once. The driver pins the result a gate showed, including
 * when the gate has a separate store that can change while the form is open.
 */
async function with_forms<i, o>(
  flow: Step<i, o>,
  input: i,
  options: DurableRunOptions,
  call: Call,
): Promise<o> {
  const runs = durable({ store: memory_store() })
  const run_id = randomUUID()
  let outcome = await runs.start(run_id, flow, input, options)
  const answered = new Set<string>()
  while (outcome.kind === 'suspended') {
    const { id } = outcome
    if (answered.has(id)) throw new Error(`The flow asked for "${id}" twice. Give each question a different id.`)
    const answer = await ask(call, outcome)
    call.signal.throwIfAborted()
    time_left(outcome)
    answered.add(id)
    outcome = await runs.resume(run_id, flow, { [id]: answer }, options)
  }
  if (outcome.kind === 'busy') throw new Error('The tool lost its run. Check the work it did before trying again.')
  return outcome.output
}

/**
 * Registers a Fascicle flow as a tool on a caller-owned MCP server.
 *
 * The tool's abort signal cancels both the flow and any question that
 * awaits an answer. When the flow throws, the tool returns its message
 * in an `isError` result.
 */
export function serve_flow<i, o>(config: ServeFlowConfig<i, o>): void {
  const { server, flow, name, description, input_schema, trajectory, to_result, elicitation } = config
  server.registerTool(
    name,
    { description, inputSchema: input_schema },
    async (input: i, extra) => {
      try {
        const options = {
          install_signal_handlers: false,
          abort: extra.signal,
          ...(trajectory !== undefined ? { trajectory } : {}),
        }
        const output = elicitation === undefined
          ? await run(flow, input, options)
          : await with_forms(flow, input, options, {
              server: server.server,
              request_id: extra.requestId,
              signal: extra.signal,
              elicit: elicitation,
            })
        return output_to_call_result(output, to_result)
      } catch (err: unknown) {
        return {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        }
      }
    },
  )
}
