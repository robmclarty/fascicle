/**
 * OpenAI-compatible native core: one `chat/completions` implementation
 * talking raw HTTP, shared by every OpenAI-compatible provider.
 *
 * Parameterized by a dialect config: base_url, auth strategy, extra headers,
 * stream-usage behavior, token-limit field name, and usage tolerance. The
 * `openai`, `openrouter`, and `lmstudio` factories each build a dialect and
 * share this core; pointing base_url at any compat server (including
 * Ollama's /v1) rides the same path.
 *
 * This module imports nothing from `ai` or `@ai-sdk/*`. The adapter owns
 * request/response mapping only: generate.ts wraps invoke_turn in retry +
 * classification + abort, so failures are thrown in shapes the shared
 * classify_provider_error already understands (`status` + `responseHeaders`
 * for HTTP transients, `kind: 'network'` for transport failures), never
 * retried here. A dialect that sets `structured_output` sends an object
 * schema on a call without tools as `response_format`, beside the prompt instruction and the
 * engine's parse + repair loop, and any other keeps the schema on the prompt
 * alone. Streaming hand-rolls
 * the SSE parse (`data:` lines, the literal `[DONE]` terminator, index-keyed
 * tool_call delta accumulation); the aggregator rebuilds the non-stream
 * payload shape and feeds it through the same parse_chat_completion, so
 * streamed and non-streamed results are equal by construction rather than by
 * parallel code paths.
 */

import { is_record, to_json_schema } from '#schema'
import type {
  AssistantContentPart,
  EffortLevel,
  FinishReason,
  Message,
  StreamChunk,
  Tool,
  TurnRequest,
  TurnResult,
  UsageTotals,
  UserContentPart,
} from '../types.js'
import { provider_error } from '../errors.js'
import {
  constrained_schema,
  consume_framed_stream,
  invoke_http_turn,
  is_whole_json,
  network_failure,
  map_messages_by_role,
  parse_tool_call_arguments,
  protocol_error,
  read_chat_message,
  resolve_image,
  split_assistant_parts,
  unfinished_call_result,
} from './native_shared.js'
import { create_sse_decoder } from './sse_native.js'
import {
  missing_config_error,
  type NativeProviderAdapter,
  type ProviderCapability,
} from './types.js'

/**
 * Per-dialect wire knobs. `name` is the provider name the adapter reports
 * and the `provider_options` key it reads, kept stable across transports so
 * pricing keys and usage fields carry over. `tolerant_usage` marks backends
 * whose usage may be absent or approximate (lmstudio, ollama-compat): the
 * mapper returns zeroed totals instead of throwing. `effort_shape` picks the
 * effort field: `'flat'` (the default) is OpenAI's `reasoning_effort`, and
 * `'nested'` is OpenRouter's `reasoning: { effort }`, kept apart from
 * `reasoning`, since a server's reasoning field doesn't decide its effort
 * field. `clamp_effort` marks a server whose flat field takes only `low`,
 * `medium`, and `high` (lmstudio), so `xhigh` and `max` send `high` there and
 * explicit `none` sends no field. OpenAI's flat field and OpenRouter's nested
 * field both send `none` as the explicit off request.
 * `reasoning: 'reasoning_details'` reads OpenRouter's entries from a
 * response and sends a turn's own back. Every dialect streams a flat
 * `delta.reasoning` string as reasoning chunks, with or without it, since
 * that is how Ollama's `/v1` endpoint and other compatible servers report a
 * thinking model, and a server that sends no such field is unaffected.
 * `reports_cost` reads the charge the server puts on its usage object as
 * `usage.cost` (OpenRouter's), which the loop records in place of a pricing
 * row. `prompt_cache` is the caching the adapter declares, copied onto it,
 * and `tool_call_repair_attempts` is the salvage budget it declares, copied
 * the same way. `fetch` makes the dialect's requests in place of the global.
 */
export type OpenAICompatibleDialect = {
  readonly name: string
  readonly base_url: string
  readonly auth: { kind: 'bearer'; api_key: string } | { kind: 'none' }
  readonly extra_headers?: Readonly<Record<string, string>>
  readonly token_limit_field: 'max_tokens' | 'max_completion_tokens'
  readonly stream_include_usage: boolean
  readonly tolerant_usage: boolean
  readonly reports_cost: boolean
  readonly effort_shape?: 'flat' | 'nested'
  readonly clamp_effort?: boolean
  readonly reasoning?: 'reasoning_details'
  readonly prompt_cache?: NativeProviderAdapter['prompt_cache']
  /**
   * Whether the server constrains decoding to a JSON schema in
   * `response_format`. When true the adapter declares `structured_output`
   * and a call without tools sends the field for a schema whose root is an
   * object, which is the only root the wire takes. A compat server whose
   * dialect leaves it unset keeps every schema on the prompt.
   */
  readonly structured_output?: boolean
  readonly tool_call_repair_attempts?: number
  readonly fetch?: typeof fetch
}

/**
 * The levels a `clamp_effort` server takes on the flat field: `low | medium |
 * high` only, so `xhigh` and `max` clamp to `high`. OpenAI's own enum takes
 * every level, so the openai dialect skips this table, as the nested shape
 * does. Which levels a model honors is the server's call; the adapter does
 * not model-sniff.
 */
const CLAMPED_REASONING_EFFORT: Record<
  Exclude<EffortLevel, 'none'>,
  'low' | 'medium' | 'high'
> = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'high',
  max: 'high',
}

type ChatToolCall = {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

type ChatUserPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | ChatUserPart[] }
  | {
      role: 'assistant'
      content: string | null
      tool_calls?: ChatToolCall[]
      reasoning_details?: Array<Record<string, unknown>>
    }
  | { role: 'tool'; tool_call_id: string; content: string }

type ReasoningPart = Extract<AssistantContentPart, { type: 'reasoning' }>

/**
 * The field each joinable reasoning_details entry type carries its visible
 * text in. A Map rather than an object literal, since the lookup key is a
 * `type` read off the wire.
 */
const REASONING_TEXT_FIELD: ReadonlyMap<unknown, 'text' | 'summary'> = new Map([
  ['reasoning.text', 'text'],
  ['reasoning.summary', 'summary'],
])

/**
 * Read a reasoning_details entry's visible text: a text entry's `text`, a
 * summary's `summary`, and '' for any other entry or a missing value.
 */
function reasoning_detail_text(entry: Record<string, unknown>): string {
  const field = REASONING_TEXT_FIELD.get(entry['type'])
  // Stryker disable next-line ConditionalExpression: without the guard the read
  // is entry['undefined'], a key no reasoning_details entry carries, so it
  // returns '' all the same.
  const value = field === undefined ? undefined : entry[field]
  return typeof value === 'string' ? value : ''
}

/**
 * Map an image part to an `image_url` part. The wire takes a URL either way,
 * so base64 data goes out as a data URL and an `http(s)` URL as it is.
 */
function image_url_part(part: Extract<UserContentPart, { type: 'image' }>, provider: string): ChatUserPart {
  const image = resolve_image(provider, part)
  const url = image.kind === 'url' ? image.url : `data:${image.media_type};base64,${image.data}`
  return { type: 'image_url', image_url: { url } }
}

/**
 * Map user message content to this wire's shape: a string, or an array of
 * text and `image_url` parts in part order, with blank text dropped.
 */
function to_user_content(content: string | UserContentPart[], provider: string): string | ChatUserPart[] {
  if (typeof content === 'string') return content
  const parts: ChatUserPart[] = []
  for (const part of content) {
    if (part.type === 'image') {
      parts.push(image_url_part(part, provider))
    } else if (part.text.trim().length > 0) {
      parts.push({ type: 'text', text: part.text })
    }
  }
  return parts.length > 0 ? parts : ''
}

/**
 * Map assistant message content to Chat Completions shape: text parts join
 * into `content`, tool-call parts become `tool_calls` entries with
 * JSON-stringified arguments, and the provider's own reasoning parts give
 * their entries back as `reasoning_details`.
 */
function to_assistant_message(
  content: string | AssistantContentPart[],
  provider: string,
): ChatMessage {
  if (typeof content === 'string') return { role: 'assistant', content }
  const { texts, tool_parts, reasoning } = split_assistant_parts(content, provider)
  const tool_calls: ChatToolCall[] = tool_parts.map((part) => ({
    id: part.id,
    type: 'function',
    function: { name: part.name, arguments: JSON.stringify(part.input) },
  }))
  const text = texts.join('')
  // A tool-call turn with no prose sends content: null, the shape the API
  // itself produces; an all-text turn keeps its (possibly empty) string.
  const message: ChatMessage = {
    role: 'assistant',
    content: text.length > 0 || tool_calls.length === 0 ? text : null,
  }
  if (tool_calls.length > 0) message.tool_calls = tool_calls
  // Every entry goes back once, in order, unchanged: OpenRouter checks the
  // whole sequence, and the plain `reasoning` string is never sent, since
  // thinking text without its signature is what Anthropic refuses.
  const reasoning_details = reasoning.flatMap((part) => own_reasoning_detail(part, provider))
  if (reasoning_details.length > 0) message.reasoning_details = reasoning_details
  return message
}

/**
 * The reasoning_details entry a reasoning part keeps for `provider`, as a
 * one-element list, or an empty one when the part carries no entry (a part
 * another transport keyed for this provider, say).
 */
function own_reasoning_detail(
  part: ReasoningPart,
  provider: string,
): Array<Record<string, unknown>> {
  // Stryker disable next-line OptionalChaining: split_assistant_parts keeps a
  // reasoning part only when provider_options[provider] is set, so neither link
  // can be nullish here.
  const detail: unknown = part.provider_options?.[provider]?.['detail']
  return is_record(detail) ? [detail] : []
}

/**
 * Map Fascicle Message[] to Chat Completions shape. Unlike the Messages API
 * there is no top-level system field or role-alternation constraint: system
 * messages map in place at any position, and tool results are first-class
 * `tool` role messages keyed by tool_call_id.
 */
export function to_chat_messages(
  messages: ReadonlyArray<Message>,
  provider: string,
): ChatMessage[] {
  return map_messages_by_role<ChatMessage>(messages, {
    system: (content) => ({ role: 'system', content }),
    user: (content) => ({ role: 'user', content: to_user_content(content, provider) }),
    assistant: (content) => to_assistant_message(content, provider),
    tool: (message) => ({
      role: 'tool',
      tool_call_id: message.tool_call_id,
      content: message.content,
    }),
  })
}

/**
 * Map Fascicle Tool[] to the Chat Completions function-tool shape,
 * converting each input schema to JSON Schema.
 */
export function to_chat_tools(tools: ReadonlyArray<Tool>): Array<{
  type: 'function'
  function: { name: string; description: string; parameters: unknown }
}> {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: to_json_schema(tool.input_schema),
    },
  }))
}

/**
 * Write effort into the body in the dialect's shape. Unset writes nothing.
 * Explicit `none` writes the off switch on OpenAI and OpenRouter, and writes
 * nothing on a clamped dialect whose wire has no off level.
 */
function apply_effort(
  body: Record<string, unknown>,
  effort: EffortLevel | undefined,
  dialect: OpenAICompatibleDialect,
): void {
  if (effort === undefined) return
  if (dialect.effort_shape === 'nested') {
    body['reasoning'] = { effort }
    return
  }
  if (effort === 'none') {
    if (dialect.clamp_effort !== true) body['reasoning_effort'] = 'none'
    return
  }
  body['reasoning_effort'] =
    dialect.clamp_effort === true ? CLAMPED_REASONING_EFFORT[effort] : effort
}

/**
 * The `response_format` a schema call sends when the dialect constrains
 * decoding, or undefined when the call keeps to the prompt and the repair
 * loop. The wire answers a schema whose root isn't an object with a 400,
 * whether `strict` is on or off, so an array, enum, or union root sends none.
 *
 * `strict` stays off because strict mode wants every property required, which
 * many schemas don't produce. The prompt still carries the schema instruction.
 */
function derived_response_format(
  req: TurnRequest,
  dialect: OpenAICompatibleDialect,
): Record<string, unknown> | undefined {
  if (dialect.structured_output !== true) return undefined
  const schema = constrained_schema(req)
  if (schema?.['type'] !== 'object') return undefined
  return { type: 'json_schema', json_schema: { name: 'response', schema, strict: false } }
}

/**
 * Build the Chat Completions request body for one turn: mapped messages and
 * tools, the token-limit field named per dialect, sampling params, effort in
 * the dialect's shape, `response_format` on a schema call when the dialect
 * constrains decoding, and the dialect's `provider_options.<name>` wire
 * passthrough merged last.
 */
export function build_chat_completions_body(
  req: TurnRequest,
  dialect: OpenAICompatibleDialect,
): Record<string, unknown> {
  const messages: ChatMessage[] = []
  if (req.system !== undefined && req.system.length > 0) {
    messages.push({ role: 'system', content: req.system })
  }
  messages.push(...to_chat_messages(req.messages, dialect.name))

  const body: Record<string, unknown> = {
    model: req.model_id,
    messages,
  }
  if (req.tools.length > 0) body['tools'] = to_chat_tools(req.tools)
  if (req.max_tokens !== undefined) body[dialect.token_limit_field] = req.max_tokens
  if (req.temperature !== undefined) body['temperature'] = req.temperature
  if (req.top_p !== undefined) body['top_p'] = req.top_p
  apply_effort(body, req.effort, dialect)
  const response_format = derived_response_format(req, dialect)
  if (response_format !== undefined) body['response_format'] = response_format
  if (req.stream) {
    body['stream'] = true
    // Usage arrives on the final pre-DONE chunk only when asked for; local
    // backends that ignore the flag fall under tolerant_usage.
    if (dialect.stream_include_usage) body['stream_options'] = { include_usage: true }
  }
  // OpenRouter takes Anthropic's top-level cache_control for a Claude model.
  // Only a dialect that declares prompt_cache ever gets a cache setting.
  if (req.cache !== undefined) {
    body['cache_control'] = req.cache === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' }
  }
  // provider_options.<name> is raw wire-format passthrough (snake_case
  // chat/completions keys), shallow-merged last so an explicit user key beats
  // every derived field: the effort field, the token limit, sampling params,
  // the cache_control. Wire keys are the user asserting they know the
  // wire; the adapter does not reconcile interactions the API rejects.
  const passthrough = req.provider_options?.[dialect.name]
  return passthrough === undefined ? body : { ...body, ...passthrough }
}

/**
 * Map the Chat Completions finish_reason to the engine's FinishReason.
 */
export function map_chat_finish_reason(raw: unknown): FinishReason {
  switch (raw) {
    case 'tool_calls':
      return 'tool_calls'
    case 'length':
      return 'length'
    case 'content_filter':
      return 'content_filter'
    // stop and anything unrecognized both mean "the model stopped on its own".
    default:
      return 'stop'
  }
}

/**
 * Read a numeric field from a usage object, or undefined if absent or not a
 * number.
 */
function read_number(source: object, key: string): number | undefined {
  const value: unknown = Reflect.get(source, key)
  return typeof value === 'number' ? value : undefined
}

/**
 * Copy the cache counts in a usage object's prompt_tokens_details onto
 * totals, `cached_tokens` as reads and `cache_write_tokens` as writes,
 * leaving off any count that isn't a number.
 */
function read_prompt_details(raw: object, totals: UsageTotals): void {
  const details: unknown = Reflect.get(raw, 'prompt_tokens_details')
  if (details === null || typeof details !== 'object') return
  const cached = read_number(details, 'cached_tokens')
  if (cached !== undefined) totals.cached_input_tokens = cached
  const cache_write = read_number(details, 'cache_write_tokens')
  if (cache_write !== undefined) totals.cache_write_tokens = cache_write
}

/**
 * Map the Chat Completions usage object to UsageTotals. prompt_tokens is
 * already INCLUSIVE of cached tokens on this API, unlike Anthropic's
 * exclusive accounting, so a straight copy is correct; compute_cost
 * subtracts the cached portion back out. OpenRouter adds
 * `prompt_tokens_details.cache_write_tokens` for a model with explicit
 * caching, and prompt_tokens counts those too: a live request to
 * anthropic/claude-sonnet-5.5 through Google Vertex on 2026-10-19 reported
 * prompt_tokens 16,358 with 16,299 cache writes, then 16,358 with 16,299
 * cache reads on the same request repeated, and its charge matched pricing
 * that subtracts both from prompt_tokens. A missing usage object throws
 * under a strict dialect (a hosted API omitting usage is a broken response)
 * and zeroes under a tolerant one.
 */
export function map_chat_usage(raw: unknown, dialect: OpenAICompatibleDialect): UsageTotals {
  if (raw === null || typeof raw !== 'object') {
    if (dialect.tolerant_usage) return { input_tokens: 0, output_tokens: 0 }
    throw protocol_error(
      dialect.name,
      'response is missing its usage object',
      'use the lmstudio provider for a self-hosted server',
    )
  }
  const totals: UsageTotals = {
    input_tokens: read_number(raw, 'prompt_tokens') ?? 0,
    output_tokens: read_number(raw, 'completion_tokens') ?? 0,
  }
  read_prompt_details(raw, totals)
  const completion_details: unknown = Reflect.get(raw, 'completion_tokens_details')
  if (completion_details !== null && typeof completion_details === 'object') {
    const reasoning = read_number(completion_details, 'reasoning_tokens')
    if (reasoning !== undefined) totals.reasoning_tokens = reasoning
  }
  return totals
}

/**
 * Give a turn the charge a cost-reporting dialect puts on its usage object,
 * and leave every other turn as it was. `usage.cost` is the request's cost in
 * US dollars (OpenRouter's credits are dollars). On a bring-your-own-key
 * request it is only OpenRouter's fee, so the upstream provider's own charge
 * (`cost_details.upstream_inference_cost`) is added, a null one counting as
 * nothing. The raw fields ride `provider_reported` under the dialect's name
 * as sent. A usage object without a numeric `cost` reports nothing, so the
 * loop falls back to pricing.
 */
function with_reported_cost(
  result: TurnResult,
  raw_usage: unknown,
  dialect: OpenAICompatibleDialect,
): TurnResult {
  if (!dialect.reports_cost || !is_record(raw_usage)) return result
  const cost = raw_usage['cost']
  if (typeof cost !== 'number') return result
  const details = raw_usage['cost_details']
  const upstream = is_record(details) ? details['upstream_inference_cost'] : undefined
  const byok_upstream = raw_usage['is_byok'] === true && typeof upstream === 'number' ? upstream : 0
  const reported: Record<string, unknown> = { cost }
  if (raw_usage['is_byok'] !== undefined) reported['is_byok'] = raw_usage['is_byok']
  if (details !== undefined) reported['cost_details'] = details
  return {
    ...result,
    reported_cost_usd: cost + byok_upstream,
    provider_reported: { [dialect.name]: reported },
  }
}

/**
 * Parse one Chat Completions tool_calls entry into the engine's tool-call
 * shape, throwing a provider_error if the entry is missing id, function
 * name, or valid JSON arguments.
 */
function parse_tool_call(raw: unknown, provider: string): TurnResult['tool_calls'][number] {
  if (raw === null || typeof raw !== 'object') {
    throw new provider_error(`${provider} native: malformed tool_calls entry in response`)
  }
  const id: unknown = Reflect.get(raw, 'id')
  const fn: unknown = Reflect.get(raw, 'function')
  if (typeof id !== 'string' || fn === null || typeof fn !== 'object') {
    throw new provider_error(`${provider} native: malformed tool_calls entry in response`)
  }
  const name: unknown = Reflect.get(fn, 'name')
  if (typeof name !== 'string') {
    throw new provider_error(`${provider} native: malformed tool_calls entry in response`)
  }
  // arguments is a JSON string on this wire.
  const input = parse_tool_call_arguments(Reflect.get(fn, 'arguments'), provider, name)
  return { id, name, input }
}

/**
 * `message` without its last call when that call's arguments aren't whole.
 * It's for a turn that reached its output limit, whose model never finished
 * asking for the call. On any other turn such arguments are an error.
 */
function without_cut_off_call(message: object): object {
  const calls: unknown = Reflect.get(message, 'tool_calls')
  if (!Array.isArray(calls)) return message
  const last: unknown = calls.at(-1)
  const fn: unknown = is_record(last) ? last['function'] : undefined
  if (!is_record(fn) || is_whole_json(fn['arguments'])) return message
  return { ...message, tool_calls: calls.slice(0, -1) }
}

/**
 * The one response parser every path feeds: non-stream parses the payload
 * directly, and the streaming aggregator (create_chat_stream_aggregator)
 * rebuilds this same payload shape from deltas before calling it. An error
 * in the payload throws before anything else is read, since a reply that
 * broke off holds one beside the part of the answer that came first.
 */
export function parse_chat_completion(
  payload: unknown,
  dialect: OpenAICompatibleDialect,
): TurnResult {
  if (payload === null || typeof payload !== 'object') {
    throw protocol_error(dialect.name, 'response payload is not a JSON object')
  }
  const choices: unknown = Reflect.get(payload, 'choices')
  const choice: unknown = Array.isArray(choices) ? choices[0] : undefined
  const error: unknown =
    Reflect.get(payload, 'error') ?? (is_record(choice) ? choice['error'] : undefined)
  if (is_record(error)) throw reported_error(error, dialect.name, 'in its reply')
  if (choice === null || choice === undefined || typeof choice !== 'object') {
    throw protocol_error(dialect.name, 'response has no choices')
  }
  const message: unknown = Reflect.get(choice, 'message')
  if (message === null || typeof message !== 'object') {
    throw protocol_error(dialect.name, 'response choice has no message')
  }
  const finish_reason = map_chat_finish_reason(Reflect.get(choice, 'finish_reason'))
  const { text, tool_calls } = read_chat_message(
    finish_reason === 'length' ? without_cut_off_call(message) : message,
    (entry) => parse_tool_call(entry, dialect.name),
  )
  const raw_usage: unknown = Reflect.get(payload, 'usage')
  const result = with_reasoning_content(
    {
      text,
      tool_calls,
      finish_reason,
      usage: map_chat_usage(raw_usage, dialect),
    },
    read_reasoning_parts(message, dialect),
  )
  return with_reported_cost(result, raw_usage, dialect)
}

/**
 * Read a response message's reasoning_details into reasoning parts, one per
 * entry, in order, each keeping its entry under
 * `provider_options.<name>.detail` for the trip back. Empty unless the
 * dialect reads reasoning_details.
 */
function read_reasoning_parts(message: object, dialect: OpenAICompatibleDialect): ReasoningPart[] {
  if (dialect.reasoning !== 'reasoning_details') return []
  const entries: unknown = Reflect.get(message, 'reasoning_details')
  if (!Array.isArray(entries)) return []
  return entries.filter(is_record).map((detail) => ({
    type: 'reasoning',
    text: reasoning_detail_text(detail),
    provider_options: { [dialect.name]: { detail } },
  }))
}

/**
 * Give a turn its `content` when it carries reasoning, and leave every other
 * turn exactly as it was. This wire keeps reasoning, text, and tool calls in
 * separate fields, so the parts go in that order.
 */
function with_reasoning_content(result: TurnResult, reasoning: ReasoningPart[]): TurnResult {
  if (reasoning.length === 0) return result
  const content: AssistantContentPart[] = [...reasoning]
  if (result.text.length > 0) content.push({ type: 'text', text: result.text })
  for (const call of result.tool_calls) content.push({ type: 'tool_call', ...call })
  return { ...result, content }
}

/**
 * The error a compatible server reports under HTTP 200, once it has accepted
 * the request: a frame of the stream whose top-level `error` holds the
 * server's message and, on OpenRouter, the HTTP status the failure would have
 * had as a numeric `code`, or the same object in a whole reply. Carrying that
 * code as `status` lets the engine's retry ladder treat it as it treats the
 * same error at the start of a response, so a 429 or a 5xx retries unless a
 * chunk has reached an on_chunk consumer, and any error after one has fails
 * the turn as a stream interruption that names the message. The server's
 * message also rides alone as `provider_message`.
 */
function reported_error(
  error: Record<string, unknown>,
  provider: string,
  where: 'mid-stream' | 'in its reply',
): provider_error {
  const message = error['message']
  const code = error['code']
  const own = typeof message === 'string' && message.length > 0 ? message : undefined
  const label = code === undefined ? '' : ` (code ${JSON.stringify(code)})`
  return new provider_error(
    `${provider} native: the server reported an error ${where}${label}: ${own ?? '(no message)'}`,
    {
      ...(typeof code === 'number' ? { status: code } : {}),
      provider_message: own,
    },
  )
}

/**
 * Join streamed reasoning_details fragments into whole entries, the way
 * OpenRouter's own AI SDK provider does. Consecutive `reasoning.text` or
 * `reasoning.summary` fragments of one type grow one entry until the type
 * changes or a signature closes a text entry, and any other entry (encrypted,
 * a server tool call) stands alone. `index` is ignored, since providers
 * repeat it. A later fragment fills only the fields its entry still lacks, so
 * the late signature lands and the first format stays. add() returns the
 * fragment's visible text, '' when it has none.
 */
function create_reasoning_joiner(): {
  add: (fragment: unknown) => string
  entries: Array<Record<string, unknown>>
} {
  // Stryker disable next-line ArrayDeclaration: a seeded initial element is not
  // an object, so read_reasoning_parts' is_record filter drops it.
  const entries: Array<Record<string, unknown>> = []
  let open: Record<string, unknown> | undefined
  return {
    entries,
    add(fragment: unknown): string {
      if (!is_record(fragment)) return ''
      const field = REASONING_TEXT_FIELD.get(fragment['type'])
      if (field === undefined) {
        entries.push(fragment)
        open = undefined
        return ''
      }
      const text = reasoning_detail_text(fragment)
      const joinable = open?.['type'] === fragment['type'] ? open : undefined
      let entry: Record<string, unknown>
      if (joinable === undefined) {
        entry = { ...fragment }
        entries.push(entry)
      } else {
        entry = joinable
        const joined = reasoning_detail_text(entry) + text
        for (const [key, value] of Object.entries(fragment)) entry[key] ??= value
        entry[field] = joined
      }
      const signature = entry['signature']
      open = typeof signature === 'string' && signature.length > 0 ? undefined : entry
      return text
    },
  }
}

/**
 * Consume Chat Completions stream frames (the JSON payload of each SSE
 * `data:` line, plus the literal `[DONE]` terminator), dispatching
 * StreamChunks as they arrive and rebuilding the non-stream payload as it
 * goes: `delta.content` accumulates into the message text,
 * `delta.tool_calls[]` entries accumulate `function.arguments` string deltas
 * keyed by their `index` field, and under a reasoning_details dialect each
 * `delta.reasoning_details` fragment dispatches a reasoning chunk and joins
 * into the message's entries. A flat `delta.reasoning` string dispatches a
 * reasoning chunk on any dialect and joins nothing. A tool call closes (parsed input dispatched)
 * when the choice's finish_reason frame arrives, or at `[DONE]` for servers
 * that never send one. A last call that the output limit cut off closes with
 * an error for its result, and the turn goes without it. A frame with a
 * top-level `error` throws before its choice is read, on any dialect. Usage
 * rides the final pre-DONE frame (stream_options.include_usage), and
 * OpenRouter's reported cost rides inside it, so the streamed turn reads the
 * same charge as the whole response; a stream that ends without `[DONE]` is
 * truncated output, so complete() fails loud instead of returning a partial
 * turn. complete() feeds the synthetic payload through parse_chat_completion,
 * which is what makes the streamed TurnResult equal the non-streamed one by
 * construction.
 */
export function create_chat_stream_aggregator(
  dialect: OpenAICompatibleDialect,
  step_index: number,
  dispatch: (chunk: StreamChunk) => Promise<void>,
): {
  handle_data: (data: string) => Promise<void>
  complete: () => TurnResult
} {
  type OpenToolCall = {
    index: number
    id: string
    name: string
    arguments: string
    closed: boolean
  }
  let text = ''
  const tool_calls: OpenToolCall[] = []
  const by_index = new Map<number, OpenToolCall>()
  const reasoning = create_reasoning_joiner()
  let finish_reason: string | undefined
  let usage: unknown
  let done = false

  const in_index_order = (): OpenToolCall[] =>
    tool_calls.toSorted((a, b) => a.index - b.index)

  const close_tool_calls = async (): Promise<void> => {
    const ordered = in_index_order()
    const last = map_chat_finish_reason(finish_reason) === 'length' ? ordered.at(-1) : undefined
    for (const call of ordered) {
      if (call.closed) continue
      call.closed = true
      // complete() leaves this call out by the same rule. It ends with its
      // arguments as far as they got.
      const cut_off = call === last && !is_whole_json(call.arguments)
      // parse_tool_call applies the same argument rules as the non-stream
      // path ('' means '{}', bad JSON is a provider_error naming the tool).
      const input = cut_off
        ? call.arguments
        : parse_tool_call({ id: call.id, function: { name: call.name, arguments: call.arguments } }, dialect.name).input
      // oxlint-disable-next-line no-await-in-loop
      await dispatch({ kind: 'tool_call_end', id: call.id, input, step_index })
      // oxlint-disable-next-line no-await-in-loop
      if (cut_off) await dispatch(unfinished_call_result(call.id, step_index))
    }
  }

  const on_tool_call_delta = async (entry: unknown): Promise<void> => {
    if (entry === null || typeof entry !== 'object') {
      throw new provider_error(
        `${dialect.name} native: malformed tool_calls delta in stream`,
      )
    }
    const index: unknown = Reflect.get(entry, 'index')
    if (typeof index !== 'number') {
      throw new provider_error(
        `${dialect.name} native: stream tool_calls delta is missing its index`,
      )
    }
    const fn: unknown = Reflect.get(entry, 'function')
    let call = by_index.get(index)
    if (call === undefined) {
      const id: unknown = Reflect.get(entry, 'id')
      const name: unknown =
        fn !== null && typeof fn === 'object' ? Reflect.get(fn, 'name') : undefined
      if (typeof id !== 'string' || typeof name !== 'string') {
        throw new provider_error(
          `${dialect.name} native: stream tool_calls delta opened without id and name`,
        )
      }
      call = { index, id, name, arguments: '', closed: false }
      by_index.set(index, call)
      tool_calls.push(call)
      await dispatch({ kind: 'tool_call_start', id, name, step_index })
    }
    if (fn === null || typeof fn !== 'object') return
    const args: unknown = Reflect.get(fn, 'arguments')
    if (typeof args === 'string' && args.length > 0) {
      call.arguments += args
      await dispatch({
        kind: 'tool_call_input_delta',
        id: call.id,
        delta: args,
        step_index,
      })
    }
  }

  // Each fragment streams as it arrives, before the frame's text, and keeps
  // being read after the text starts, since a signature arrives late. A bare
  // `reasoning` string with no entries streams on any dialect but adds none
  // to the turn: it has no signature to send back.
  const on_reasoning_delta = async (delta: object): Promise<void> => {
    const fragments: unknown =
      dialect.reasoning === 'reasoning_details' ? Reflect.get(delta, 'reasoning_details') : undefined
    if (Array.isArray(fragments) && fragments.length > 0) {
      for (const fragment of fragments) {
        const shown = reasoning.add(fragment)
        // oxlint-disable-next-line no-await-in-loop
        if (shown.length > 0) await dispatch({ kind: 'reasoning', text: shown, step_index })
      }
      return
    }
    const bare: unknown = Reflect.get(delta, 'reasoning')
    if (typeof bare === 'string' && bare.length > 0) {
      await dispatch({ kind: 'reasoning', text: bare, step_index })
    }
  }

  const on_choice = async (choice: object): Promise<void> => {
    const delta: unknown = Reflect.get(choice, 'delta')
    if (delta !== null && typeof delta === 'object') {
      await on_reasoning_delta(delta)
      const content: unknown = Reflect.get(delta, 'content')
      if (typeof content === 'string' && content.length > 0) {
        text += content
        await dispatch({ kind: 'text', text: content, step_index })
      }
      const raw_calls: unknown = Reflect.get(delta, 'tool_calls')
      if (Array.isArray(raw_calls)) {
        for (const entry of raw_calls) {
          // oxlint-disable-next-line no-await-in-loop
          await on_tool_call_delta(entry)
        }
      }
    }
    const raw_finish: unknown = Reflect.get(choice, 'finish_reason')
    if (typeof raw_finish === 'string') {
      finish_reason = raw_finish
      // The finish frame is the wire's word that every argument delta has
      // arrived, so open tool calls close here, before the usage frame.
      await close_tool_calls()
    }
  }

  return {
    async handle_data(data: string): Promise<void> {
      if (data === '[DONE]') {
        if (done) return
        done = true
        // Covers servers that omit the finish_reason frame; a no-op after one.
        await close_tool_calls()
        await dispatch({
          kind: 'step_finish',
          step_index,
          finish_reason: map_chat_finish_reason(finish_reason),
          usage: map_chat_usage(usage, dialect),
        })
        return
      }
      let frame: unknown
      try {
        frame = JSON.parse(data)
      } catch {
        throw protocol_error(dialect.name, 'stream frame is not valid JSON')
      }
      if (frame === null || typeof frame !== 'object') return
      // Read before the choice, which repeats the failure as
      // finish_reason 'error' and would otherwise read as a stop.
      const error: unknown = Reflect.get(frame, 'error')
      if (is_record(error)) throw reported_error(error, dialect.name, 'mid-stream')
      const raw_usage: unknown = Reflect.get(frame, 'usage')
      if (raw_usage !== null && typeof raw_usage === 'object') usage = raw_usage
      const choices: unknown = Reflect.get(frame, 'choices')
      const choice: unknown = Array.isArray(choices) ? choices[0] : undefined
      if (choice !== null && choice !== undefined && typeof choice === 'object') {
        await on_choice(choice)
      }
    },
    complete(): TurnResult {
      if (!done) {
        throw network_failure(
          `${dialect.name} native: stream ended before [DONE]; the result would be truncated`,
        )
      }
      const ordered = in_index_order()
      // The joined entries ride the synthetic message exactly as a whole
      // response carries them, an empty list being no entries at all.
      const message: Record<string, unknown> = {
        role: 'assistant',
        content: text.length > 0 || ordered.length === 0 ? text : null,
        reasoning_details: reasoning.entries,
      }
      if (ordered.length > 0) {
        message['tool_calls'] = ordered.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments },
        }))
      }
      return parse_chat_completion(
        { choices: [{ index: 0, message, finish_reason: finish_reason ?? null }], usage },
        dialect,
      )
    },
  }
}

/**
 * Drain a streaming chat/completions response through the shared
 * framed-stream consumer: SSE framing feeding the aggregator, which
 * dispatches chunks through req.dispatch_chunk as they arrive. The
 * aggregator's `handle_data` name is part of its exported API, so it is
 * adapted to the consumer's `handle` shape here rather than renamed.
 */
async function consume_sse_response(
  response: Response,
  req: TurnRequest,
  dialect: OpenAICompatibleDialect,
): Promise<TurnResult> {
  return consume_framed_stream(response, req, dialect.name, create_sse_decoder(), (dispatch) => {
    const aggregator = create_chat_stream_aggregator(dialect, req.step_index, dispatch)
    return { handle: aggregator.handle_data, complete: aggregator.complete }
  })
}

// 'structured_output' joins these only for a dialect that sets it, the same
// flag that puts response_format on the body.
const SUPPORTED: ReadonlySet<ProviderCapability> = new Set([
  'text',
  'tools',
  'schema',
  'streaming',
  'reasoning',
  'image_input',
])

/**
 * Build a native OpenAI-compatible adapter from a dialect: validates the
 * dialect's api_key when auth is `bearer`, normalizes base_url, and wires
 * invoke_turn to POST /chat/completions directly (streamed or not) through
 * the mappers above.
 */
export const create_openai_compatible_adapter = (
  dialect: OpenAICompatibleDialect,
): NativeProviderAdapter => {
  if (dialect.auth.kind === 'bearer' && dialect.auth.api_key.length === 0) {
    throw missing_config_error(
      dialect.name,
      'api_key',
      `process.env.${dialect.name.toUpperCase()}_API_KEY`,
    )
  }
  const base_url = dialect.base_url.replace(/\/+$/, '')
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...dialect.extra_headers,
  }
  if (dialect.auth.kind === 'bearer') {
    headers['authorization'] = `Bearer ${dialect.auth.api_key}`
  }

  return {
    kind: 'native',
    name: dialect.name,
    ...(dialect.prompt_cache !== undefined ? { prompt_cache: dialect.prompt_cache } : {}),
    ...(dialect.tool_call_repair_attempts !== undefined
      ? { tool_call_repair_attempts: dialect.tool_call_repair_attempts }
      : {}),
    async invoke_turn(req: TurnRequest): Promise<TurnResult> {
      return invoke_http_turn(
        req,
        dialect.name,
        {
          url: `${base_url}/chat/completions`,
          headers,
          build_body: () => build_chat_completions_body(req, dialect),
          ...(dialect.fetch !== undefined ? { fetch: dialect.fetch } : {}),
        },
        {
          stream: (response) => consume_sse_response(response, req, dialect),
          parse: (payload) => parse_chat_completion(payload, dialect),
          stream_media_type: 'text/event-stream',
        },
      )
    },
    supports: (capability) =>
      SUPPORTED.has(capability) || (capability === 'structured_output' && dialect.structured_output === true),
  }
}
