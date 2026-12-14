/**
 * Ollama native adapter, talking raw HTTP to the daemon's own /api/chat
 * endpoint.
 *
 * Deliberately not the OpenAI-compatible core: the OpenAI-compatible tail is
 * already served by pointing the `openai` provider's base_url at Ollama's
 * /v1, while this endpoint exposes what that compat layer hides: `options`
 * (num_predict, temperature, top_p, and every other runtime knob),
 * `keep_alive`, and `think`. Effort derives `think` (unset omits it, `'none'`
 * sends false, and `xhigh` or `max` clamps to `'high'`), while an explicit
 * `provider_options.ollama.think` wins. The wire is its own dialect too:
 * newline-delimited JSON frames rather than SSE, tool-call `arguments` as
 * objects rather than JSON strings, no tool-call ids (the adapter
 * synthesizes deterministic ones), and tool results keyed by `tool_name`
 * rather than a call id.
 *
 * This module imports nothing from `ai` or `@ai-sdk/*`. The adapter owns
 * request/response mapping only: generate.ts wraps invoke_turn in retry +
 * classification + abort, so failures are thrown in the shapes the shared
 * classify_provider_error already understands (`status` + `responseHeaders`
 * for HTTP transients, `kind: 'network'` for transport failures), never
 * retried here. A schema call without tools sends the schema as `format`,
 * which the daemon constrains decoding to, while the prompt instruction and
 * the engine's parse + repair loop stay in place. Effort maps onto
 * `think`: an unset effort sends no field, `'none'` sends false, low through
 * high send their level, and `xhigh` or `max` sends `'high'`.
 * What the model thinks streams as reasoning chunks and joins no content
 * part, because this wire takes no reasoning back on a later request.
 * Usage is always tolerant: a local daemon that omits eval counts zeroes the
 * totals instead of throwing. The NDJSON aggregator rebuilds the non-stream
 * payload shape and feeds it through the same parse_ollama_chat, so streamed
 * and non-streamed results are equal by construction.
 */

import type {
  AssistantContentPart,
  FinishReason,
  Message,
  StreamChunk,
  TurnRequest,
  TurnResult,
  UsageTotals,
  UserContentPart,
} from '../types.js'
import { provider_capability_error, provider_error } from '../errors.js'
import {
  constrained_schema,
  consume_framed_stream,
  create_line_splitter,
  invoke_http_turn,
  network_failure,
  map_messages_by_role,
  parse_tool_call_arguments,
  protocol_error,
  image_source,
  read_chat_message,
  split_assistant_parts,
} from './native_shared.js'
import { to_chat_tools } from './openai_compatible_native.js'
import {
  LOCAL_TOOL_CALL_REPAIR_ATTEMPTS,
  missing_config_error,
  read_init_fetch,
  type NativeProviderAdapter,
  type ProviderCapability,
} from './types.js'
import type { ProviderInit } from '../types.js'

type OllamaToolCall = {
  function: { name: string; arguments: unknown }
}

export type OllamaChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string; images?: string[] }
  | { role: 'assistant'; content: string; tool_calls?: OllamaToolCall[] }
  | { role: 'tool'; content: string; tool_name: string }

/**
 * The error for an `http(s)` image URL. This wire takes only base64, and
 * fetching the URL would be a network call the caller didn't ask the engine
 * to make, so the caller fetches it and passes the bytes.
 */
function image_url_error(): provider_capability_error {
  return new provider_capability_error(
    'ollama',
    'image_input',
    'an http(s) image URL is not fetched on the native transport: fetch the image and pass its bytes instead',
  )
}

/**
 * The base64 data of an image part, with no data-URL prefix, since the
 * daemon fails on one. An `http(s)` URL throws image_url_error.
 */
function image_base64(part: Extract<UserContentPart, { type: 'image' }>): string {
  const source = image_source('ollama', part)
  if (source.kind === 'url') throw image_url_error()
  return source.data
}

/**
 * Map user content to a user message: text parts join into a plain string
 * with newlines between them, since this wire takes no part array, and image
 * parts go in `images` as base64, in part order.
 */
function to_user_message(content: string | UserContentPart[]): OllamaChatMessage {
  if (typeof content === 'string') return { role: 'user', content }
  const texts: string[] = []
  const images: string[] = []
  for (const part of content) {
    if (part.type === 'image') {
      images.push(image_base64(part))
    } else if (part.text.trim().length > 0) {
      texts.push(part.text)
    }
  }
  const message: OllamaChatMessage = { role: 'user', content: texts.join('\n') }
  return images.length > 0 ? { ...message, images } : message
}

/**
 * Map assistant message content to this wire's message shape: text parts
 * join into `content`, and tool-call parts become `tool_calls` entries with
 * structured (not JSON-string) arguments. Reasoning parts are never sent:
 * this adapter maps no `thinking` field onto a request, and the thinking it
 * reads off a response only streams.
 */
function to_assistant_message(content: string | AssistantContentPart[]): OllamaChatMessage {
  if (typeof content === 'string') return { role: 'assistant', content }
  // Stryker disable next-line StringLiteral: the key only filters the reasoning list, which this wire never reads, so any key is equivalent.
  const { texts, tool_parts } = split_assistant_parts(content, 'ollama')
  const message: OllamaChatMessage = { role: 'assistant', content: texts.join('') }
  if (tool_parts.length > 0) {
    // arguments is a structured object on this wire, not a JSON string, and
    // the API has no id field on tool calls, so the part's id is dropped
    // here and re-synthesized deterministically when a response is parsed.
    message.tool_calls = tool_parts.map((part) => ({
      function: { name: part.name, arguments: part.input },
    }))
  }
  return message
}

/**
 * Map Fascicle Message[] to the /api/chat shape. System messages map in place
 * (no top-level system field); tool results are `tool` role messages keyed by
 * `tool_name`, since this wire has no tool_call_id to round-trip.
 */
export function to_ollama_messages(messages: ReadonlyArray<Message>): OllamaChatMessage[] {
  return map_messages_by_role<OllamaChatMessage>(messages, {
    system: (content) => ({ role: 'system', content }),
    user: to_user_message,
    assistant: to_assistant_message,
    tool: (message) => ({ role: 'tool', tool_name: message.name, content: message.content }),
  })
}

/**
 * The daemon's `think` value for an effort: none for an unset effort, false
 * for `'none'`, and the level otherwise, with `xhigh` and `max` clamped to
 * `'high'` because gpt-oss takes nothing higher.
 */
function think_for(effort: TurnRequest['effort']): boolean | string | undefined {
  if (effort === undefined) return undefined
  if (effort === 'none') return false
  return effort === 'xhigh' || effort === 'max' ? 'high' : effort
}

/**
 * The sampling params under the runtime's `options` bag, where this wire
 * keeps them instead of at the top level, or undefined when none is set.
 */
function sampling_options(req: TurnRequest): Record<string, unknown> | undefined {
  const options: Record<string, unknown> = {}
  if (req.max_tokens !== undefined) options['num_predict'] = req.max_tokens
  if (req.temperature !== undefined) options['temperature'] = req.temperature
  if (req.top_p !== undefined) options['top_p'] = req.top_p
  return Object.keys(options).length > 0 ? options : undefined
}

/**
 * Build the /api/chat request body for one turn: mapped messages and tools,
 * sampling params under the `options` bag, and the `provider_options.ollama`
 * wire passthrough merged last.
 */
export function build_ollama_chat_body(req: TurnRequest): Record<string, unknown> {
  const messages: OllamaChatMessage[] = []
  if (req.system !== undefined && req.system.length > 0) {
    messages.push({ role: 'system', content: req.system })
  }
  messages.push(...to_ollama_messages(req.messages))

  const body: Record<string, unknown> = {
    model: req.model_id,
    messages,
    // /api/chat streams by default, so the flag is always explicit: a
    // non-stream call that omits it would get NDJSON back.
    stream: req.stream,
  }
  // Tool definitions use the OpenAI function shape verbatim on this endpoint.
  if (req.tools.length > 0) body['tools'] = to_chat_tools(req.tools)
  // Effort maps onto the daemon's own think control, before passthrough so
  // provider_options.ollama.think wins.
  const think = think_for(req.effort)
  if (think !== undefined) body['think'] = think
  // The daemon constrains decoding to a JSON schema in `format`. The prompt
  // still carries the schema instruction, and the engine still validates.
  const format = constrained_schema(req)
  if (format !== undefined) body['format'] = format
  const options = sampling_options(req)
  if (options !== undefined) body['options'] = options
  // provider_options.ollama is raw wire-format passthrough (think, keep_alive,
  // format, options, ...), shallow-merged last so an explicit user key beats
  // every derived field. Shallow means a passthrough `options` object
  // replaces the engine-derived one wholesale rather than merging into it.
  const passthrough = req.provider_options?.['ollama']
  return passthrough === undefined ? body : { ...body, ...passthrough }
}

/**
 * Map the daemon's done_reason, plus whether the turn produced tool calls,
 * to the engine's FinishReason. The presence of tool calls wins, since the
 * wire reports done_reason 'stop' on a tool-call turn too, then `length`;
 * everything else ('stop', 'load', or absent) means the model stopped on its
 * own.
 */
export function map_ollama_finish_reason(raw: unknown, has_tool_calls: boolean): FinishReason {
  if (has_tool_calls) return 'tool_calls'
  return raw === 'length' ? 'length' : 'stop'
}

/**
 * Map the daemon's usage fields to UsageTotals: prompt_eval_count becomes
 * input_tokens, eval_count becomes output_tokens; no cache or reasoning
 * fields exist on this wire. Counts are always tolerant: a local daemon that
 * omits them (or a mid-stream frame, which never carries them) zeroes the
 * totals instead of throwing.
 */
export function map_ollama_usage(payload: unknown): UsageTotals {
  if (payload === null || typeof payload !== 'object') {
    return { input_tokens: 0, output_tokens: 0 }
  }
  const prompt: unknown = Reflect.get(payload, 'prompt_eval_count')
  const evaluated: unknown = Reflect.get(payload, 'eval_count')
  return {
    input_tokens: typeof prompt === 'number' ? prompt : 0,
    output_tokens: typeof evaluated === 'number' ? evaluated : 0,
  }
}

const REPORTED_DURATION_FIELDS = [
  'total_duration',
  'load_duration',
  'prompt_eval_duration',
  'eval_duration',
] as const

/**
 * Collect the daemon's nanosecond duration fields for verbatim passthrough
 * under `provider_reported.ollama`: the daemon's own decode/prefill timing,
 * which is what an honest local tokens-per-second number derives from
 * (eval_count over eval_duration). Units and names stay the wire's own, per
 * the provider_reported contract; returns undefined when none are present
 * (mid-proxy shapes that strip them), never an empty object.
 */
export function map_ollama_reported(payload: object): Record<string, number> | undefined {
  const out: Record<string, number> = {}
  for (const key of REPORTED_DURATION_FIELDS) {
    const value: unknown = Reflect.get(payload, key)
    if (typeof value === 'number') out[key] = value
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * This wire sends no tool-call id, so one is synthesized from the step index
 * and the call's ordinal within the turn: deterministic, so the streamed and
 * non-streamed parses of the same turn agree, and unique across steps so
 * transcript tool results stay unambiguous. A wire id is preferred if a
 * future daemon version starts sending one.
 */
function parse_ollama_tool_call(
  raw: unknown,
  ordinal: number,
  step_index: number,
): TurnResult['tool_calls'][number] {
  if (raw === null || typeof raw !== 'object') {
    throw new provider_error('ollama native: malformed tool_calls entry in response')
  }
  const fn: unknown = Reflect.get(raw, 'function')
  if (fn === null || typeof fn !== 'object') {
    throw new provider_error('ollama native: malformed tool_calls entry in response')
  }
  const name: unknown = Reflect.get(fn, 'name')
  if (typeof name !== 'string') {
    throw new provider_error('ollama native: malformed tool_calls entry in response')
  }
  const wire_id: unknown = Reflect.get(raw, 'id')
  const id = typeof wire_id === 'string' && wire_id.length > 0
    ? wire_id
    : `ollama_call_${step_index}_${ordinal}`
  // arguments is a structured object on this wire; a string is tolerated as
  // JSON for compat-shaped proxies ('' meaning '{}', like the OpenAI wire).
  const raw_args: unknown = Reflect.get(fn, 'arguments')
  const input: unknown =
    raw_args !== null && typeof raw_args === 'object'
      ? raw_args
      : parse_tool_call_arguments(raw_args, 'ollama', name)
  return { id, name, input }
}

/**
 * The one response parser every path feeds: non-stream parses the payload
 * directly, and the NDJSON aggregator rebuilds this same payload shape from
 * its frames before calling it.
 */
export function parse_ollama_chat(payload: unknown, step_index: number): TurnResult {
  if (payload === null || typeof payload !== 'object') {
    throw protocol_error('ollama', 'response payload is not a JSON object')
  }
  const message: unknown = Reflect.get(payload, 'message')
  if (message === null || message === undefined || typeof message !== 'object') {
    throw protocol_error('ollama', 'response has no message')
  }
  const { text, tool_calls } = read_chat_message(message, (entry, ordinal) =>
    parse_ollama_tool_call(entry, ordinal, step_index),
  )
  const reported = map_ollama_reported(payload)
  return {
    text,
    tool_calls,
    finish_reason: map_ollama_finish_reason(
      Reflect.get(payload, 'done_reason'),
      tool_calls.length > 0,
    ),
    usage: map_ollama_usage(payload),
    ...(reported !== undefined ? { provider_reported: { ollama: reported } } : {}),
  }
}

/**
 * Incremental NDJSON framing: push() takes decoded text at any chunk
 * boundary (including mid-line) and returns the complete lines it finished
 * (blank lines dropped; JSON parsing is the aggregator's job); flush() drains
 * a final line left open when the stream ends without a trailing newline.
 */
export function create_ndjson_decoder(): {
  push: (text: string) => string[]
  flush: () => string[]
} {
  return create_line_splitter((line, out) => {
    if (line.trim().length > 0) out.push(line)
  })
}

/**
 * Consume /api/chat NDJSON frames, dispatching StreamChunks as they arrive
 * and rebuilding the non-stream payload as it goes: `message.content`
 * accumulates into the turn text, and `message.tool_calls` entries arrive
 * whole per frame, since arguments are complete objects on this wire, so
 * each call dispatches tool_call_start then tool_call_end with no input
 * deltas between. `message.thinking` dispatches as reasoning ahead of the
 * frame's text and rebuilds into nothing, the way the non-stream parse reads
 * none of it. The `done: true` frame carries done_reason and the eval
 * counts and closes the turn (step_finish); frames after it are ignored. A
 * frame whose top-level `error` is a string is the daemon failing mid-stream
 * and throws with its message. A stream that ends without a done frame is
 * truncated output, so complete() fails loud instead of returning a partial
 * turn. complete() feeds the synthetic payload through parse_ollama_chat,
 * which is what makes the streamed TurnResult equal the non-streamed one by
 * construction.
 */
function create_ollama_stream_aggregator(
  step_index: number,
  dispatch: (chunk: StreamChunk) => Promise<void>,
): {
  handle: (line: string) => Promise<void>
  complete: () => TurnResult
} {
  let text = ''
  const tool_calls: Array<TurnResult['tool_calls'][number]> = []
  let done = false
  let done_reason: unknown
  let usage: UsageTotals = { input_tokens: 0, output_tokens: 0 }
  let reported: Record<string, number> | undefined

  const on_message = async (message: object): Promise<void> => {
    // A frame that carries both streams its thinking first, the order the
    // model produced them in.
    const thinking: unknown = Reflect.get(message, 'thinking')
    if (typeof thinking === 'string' && thinking.length > 0) {
      await dispatch({ kind: 'reasoning', text: thinking, step_index })
    }
    const content: unknown = Reflect.get(message, 'content')
    if (typeof content === 'string' && content.length > 0) {
      text += content
      await dispatch({ kind: 'text', text: content, step_index })
    }
    const raw_calls: unknown = Reflect.get(message, 'tool_calls')
    if (!Array.isArray(raw_calls)) return
    for (const entry of raw_calls) {
      const call = parse_ollama_tool_call(entry, tool_calls.length, step_index)
      tool_calls.push(call)
      // oxlint-disable-next-line no-await-in-loop
      await dispatch({ kind: 'tool_call_start', id: call.id, name: call.name, step_index })
      // oxlint-disable-next-line no-await-in-loop
      await dispatch({ kind: 'tool_call_end', id: call.id, input: call.input, step_index })
    }
  }

  return {
    async handle(line: string): Promise<void> {
      if (done) return
      let frame: unknown
      try {
        frame = JSON.parse(line)
      } catch {
        throw protocol_error('ollama', 'stream frame is not valid JSON')
      }
      if (frame === null || typeof frame !== 'object') return
      const error: unknown = Reflect.get(frame, 'error')
      if (typeof error === 'string') {
        throw new provider_error(`ollama native: the daemon reported an error mid-stream: ${error}`, {
          provider_message: error,
        })
      }
      const message: unknown = Reflect.get(frame, 'message')
      if (message !== null && message !== undefined && typeof message === 'object') {
        await on_message(message)
      }
      if (Reflect.get(frame, 'done') === true) {
        done = true
        done_reason = Reflect.get(frame, 'done_reason')
        usage = map_ollama_usage(frame)
        reported = map_ollama_reported(frame)
        await dispatch({
          kind: 'step_finish',
          step_index,
          finish_reason: map_ollama_finish_reason(done_reason, tool_calls.length > 0),
          usage,
        })
      }
    },
    complete(): TurnResult {
      if (!done) {
        throw network_failure(
          'ollama native: stream ended before its done frame; the result would be truncated',
        )
      }
      const message: Record<string, unknown> = { role: 'assistant', content: text }
      if (tool_calls.length > 0) {
        // Rebuilt entries carry the synthesized ids, which the parser prefers
        // over re-synthesizing, so streamed ids match the dispatched chunks.
        message['tool_calls'] = tool_calls.map((call) => ({
          id: call.id,
          function: { name: call.name, arguments: call.input },
        }))
      }
      // The done frame's duration fields rebuild into the synthetic payload
      // so the streamed parse reports them exactly as the non-streamed one.
      return parse_ollama_chat(
        {
          message,
          done: true,
          done_reason: done_reason ?? null,
          prompt_eval_count: usage.input_tokens,
          eval_count: usage.output_tokens,
          ...reported,
        },
        step_index,
      )
    },
  }
}

/**
 * Drain a streaming /api/chat response through the shared framed-stream
 * consumer: NDJSON framing feeding the aggregator, which dispatches chunks
 * through req.dispatch_chunk as they arrive.
 */
async function consume_ndjson_response(response: Response, req: TurnRequest): Promise<TurnResult> {
  return consume_framed_stream(response, req, 'ollama', create_ndjson_decoder(), (dispatch) =>
    create_ollama_stream_aggregator(req.step_index, dispatch),
  )
}

// 'structured_output' is declared because a schema call without tools sends
// the schema as the daemon's `format`. Reasoning is supported because effort
// derives think, and the daemon's thinking streams as reasoning chunks.
const SUPPORTED: ReadonlySet<ProviderCapability> = new Set([
  'text',
  'tools',
  'schema',
  'structured_output',
  'streaming',
  'reasoning',
  'image_input',
])

/**
 * Build the native Ollama adapter: validates the required base_url and wires
 * invoke_turn to POST /api/chat directly (streamed or not) through the
 * mappers above.
 */
export const create_ollama_native_adapter = (init: ProviderInit): NativeProviderAdapter => {
  const raw_base_url = typeof init.base_url === 'string' ? init.base_url : ''
  if (raw_base_url.length === 0) {
    throw missing_config_error('ollama', 'base_url', 'http://localhost:11434')
  }
  // base_url is the daemon root (http://localhost:11434), the same value the
  // ai_sdk transport takes, so flipping transports never means re-pointing it.
  const base_url = raw_base_url.replace(/\/+$/, '')
  const custom_fetch = read_init_fetch(init)

  return {
    kind: 'native',
    name: 'ollama',
    tool_call_repair_attempts: LOCAL_TOOL_CALL_REPAIR_ATTEMPTS,
    async invoke_turn(req: TurnRequest): Promise<TurnResult> {
      return invoke_http_turn(
        req,
        'ollama',
        {
          url: `${base_url}/api/chat`,
          headers: { 'content-type': 'application/json' },
          build_body: () => build_ollama_chat_body(req),
          ...custom_fetch,
        },
        {
          stream: (response) => consume_ndjson_response(response, req),
          parse: (payload) => parse_ollama_chat(payload, req.step_index),
          stream_media_type: 'application/x-ndjson',
        },
      )
    },
    supports: (capability) => SUPPORTED.has(capability),
  }
}
