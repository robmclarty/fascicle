/**
 * Native Anthropic provider adapter (raw HTTP).
 *
 * Talks to the Messages API directly over global fetch with zero `ai` /
 * `@ai-sdk/*` in its module graph. It owns request/response mapping only:
 * generate.ts wraps invoke_turn in retry + classification + abort, so
 * failures are thrown in shapes the shared classify_provider_error already
 * understands (`status` + `responseHeaders` for HTTP transients,
 * `kind: 'network'` for transport failures) instead of being re-classified
 * or retried here.
 *
 * Selected via `transport: 'native'` on the anthropic provider init. The
 * adapter name stays 'anthropic' so DEFAULT_PRICING keys and UsageTotals
 * fields keep working across transports. A fit schema on a supported model
 * goes out as `output_config.format` beside the prompt instruction and the
 * engine's parse + repair loop; an unfit schema or request context stays on
 * prompt and repair alone. Streaming hand-rolls the SSE parse; the aggregator rebuilds the
 * non-stream payload shape and feeds it through the same
 * parse_messages_response, so streamed and non-streamed results are equal by
 * construction rather than by parallel code paths.
 */

import { is_record, to_json_schema } from '#schema'
import type {
  AssistantContentPart,
  EffortLevel,
  FinishReason,
  Message,
  ProviderInit,
  StreamChunk,
  Tool,
  TurnRequest,
  TurnResult,
  UsageTotals,
  UserContentPart,
} from '../types.js'
import {
  provider_capability_error,
  provider_error,
} from '../errors.js'
import {
  constrained_schema,
  consume_framed_stream,
  error_field_message,
  invoke_http_turn,
  network_failure,
  protocol_error,
  resolve_image,
  unfinished_call_result,
} from './native_shared.js'
import { create_sse_decoder } from './sse_native.js'
import {
  missing_config_error,
  read_init_fetch,
  type NativeProviderAdapter,
  type ProviderCapability,
} from './types.js'

/**
 * Effort level to the room native adds to its max_tokens default for
 * adaptive thinking, on a model whose output ceiling it doesn't know. Neither
 * transport sends these as a budget: native sends `output_config.effort`, and
 * the ai_sdk transport hands the level to the SDK's `reasoning` option.
 */
const ANTHROPIC_THINKING_BUDGETS: Record<EffortLevel, number> = {
  none: 0,
  low: 1024,
  medium: 5000,
  high: 20000,
  xhigh: 32000,
  max: 64000,
}

const ANTHROPIC_VERSION = '2023-06-01'

/**
 * Matches the @ai-sdk/anthropic baseURL convention (origin + /v1) so a
 * base_url configured for the ai_sdk transport keeps pointing at the same
 * place when the transport flips to native.
 */
const DEFAULT_BASE_URL = 'https://api.anthropic.com/v1'

/**
 * The max_tokens default for a model whose output ceiling the table below
 * doesn't hold. The Messages API requires max_tokens on every request, and
 * thinking spends from it, so with effort set this default rides on top of
 * that effort's budget-table value rather than being swallowed by it.
 */
const DEFAULT_MAX_TOKENS = 4096

/**
 * The most each model generation can write, first match winning, as
 * @ai-sdk/anthropic 4.0.96 lists them. A call that sets no max_tokens gets its
 * model's ceiling, which is what that peer sends, so an app reads the same
 * length of reply on either transport. Thinking spends from the same number
 * and needs no room added to a ceiling.
 */
const MAX_OUTPUT_TOKENS: ReadonlyArray<readonly [generation: string | RegExp, max_tokens: number]> = [
  ['claude-sonnet-5', 128_000],
  ['claude-opus-5', 128_000],
  ['claude-haiku-5-5', 128_000],
  ['claude-fable-5', 128_000],
  ['claude-opus-4-8', 128_000],
  ['claude-opus-4-7', 128_000],
  ['claude-sonnet-4-6', 128_000],
  ['claude-opus-4-6', 128_000],
  ['claude-sonnet-4-5', 64_000],
  ['claude-opus-4-5', 64_000],
  ['claude-haiku-4-5', 64_000],
  ['claude-opus-4-1', 32_000],
  [/claude-sonnet-4(?:-|@)/, 64_000],
  [/claude-opus-4(?:-|@)/, 32_000],
]

/**
 * The max_tokens a call that sets none sends: the model's output ceiling when
 * the table holds its generation, and 4096 plus the effort's thinking room
 * for any other model. A model the table doesn't know may take far less than
 * a current one, and a number above its ceiling is a 400, so the small
 * default is the one that always goes through.
 */
function default_max_tokens(model_id: string, effort: EffortLevel): number {
  const known = MAX_OUTPUT_TOKENS.find(([generation]) =>
    typeof generation === 'string' ? model_id.includes(generation) : generation.test(model_id),
  )
  // The `none` row is 0, so an unset effort and effort `none` get the bare default.
  return known?.[1] ?? ANTHROPIC_THINKING_BUDGETS[effort] + DEFAULT_MAX_TOKENS
}

const STRUCTURED_OUTPUT_MODELS = [
  'claude-sonnet-5',
  'claude-opus-5',
  'claude-haiku-5-5',
  'claude-fable-5',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-sonnet-4-6',
  'claude-opus-4-6',
  'claude-sonnet-4-5',
  'claude-opus-4-5',
  'claude-haiku-4-5',
  'claude-opus-4-1',
] as const

const UNSUPPORTED_SCHEMA_KEYS = new Set([
  'oneOf',
  'not',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'pattern',
  'maxItems',
  'minProperties',
  'maxProperties',
])

const SUPPORTED_STRING_FORMATS = new Set([
  'date-time',
  'time',
  'date',
  'duration',
  'email',
  'hostname',
  'uri',
  'ipv4',
  'ipv6',
  'uuid',
])

const SCHEMA_DATA_KEYS = new Set(['const', 'default', 'enum', 'examples'])
const SCHEMA_SLOTS = [
  'additionalProperties',
  'additionalItems',
  'contains',
  'else',
  'if',
  'items',
  'not',
  'propertyNames',
  'then',
] as const
const SCHEMA_LISTS = ['allOf', 'anyOf', 'oneOf', 'prefixItems'] as const
const SCHEMA_MAPS = ['$defs', 'definitions', 'dependentSchemas', 'patternProperties', 'properties'] as const
const MAX_OPTIONAL_PROPERTIES = 10

type SchemaFit = { optional_properties: number; fits: boolean }

/**
 * Whether the model generation is one the installed Anthropic peer marks as
 * supporting native structured output. An unknown generation stays off, even
 * though the peer's own fallback is optimistic, so an older model keeps the
 * prompt-and-repair call that already works.
 */
function supports_structured_output_model(model_id: string): boolean {
  return STRUCTURED_OUTPUT_MODELS.some((generation) => model_id.includes(generation))
}

/**
 * Resolve a local JSON Pointer against the schema's root. A non-local pointer
 * or a malformed escape resolves to undefined, which the fit walk refuses.
 */
function resolve_schema_pointer(root: Record<string, unknown>, pointer: string): unknown {
  if (pointer === '#') return root
  if (!pointer.startsWith('#/')) return undefined
  let decoded: string
  try {
    decoded = decodeURIComponent(pointer.slice(2))
  } catch {
    return undefined
  }
  let current: unknown = root
  for (const raw_segment of decoded.split('/')) {
    const segment = raw_segment.replace(/~1/g, '/').replace(/~0/g, '~')
    if (Array.isArray(current)) current = current[Number(segment)]
    else if (is_record(current)) current = current[segment]
    else return undefined
  }
  return current
}

/**
 * Collect local references reachable from one schema node. Definition bags
 * are entered only when a reference resolves into them, and data-valued keys
 * are skipped so a `$ref` string inside an enum or example is not a schema
 * reference.
 */
function collect_local_references(node: unknown, references: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) collect_local_references(item, references)
    return references
  }
  if (!is_record(node)) return references
  for (const [key, value] of Object.entries(node)) {
    if (key === '$ref') {
      if (typeof value === 'string' && value.startsWith('#')) references.push(value)
    } else if (key !== '$defs' && key !== 'definitions' && !SCHEMA_DATA_KEYS.has(key)) {
      collect_local_references(value, references)
    }
  }
  return references
}

/**
 * Whether any chain of local references returns to a pointer already being
 * visited. Anthropic rejects such a schema instead of decoding to it.
 */
function has_recursive_reference(schema: Record<string, unknown>): boolean {
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const visit = (pointer: string): boolean => {
    if (visiting.has(pointer)) return true
    if (visited.has(pointer)) return false
    const target = resolve_schema_pointer(schema, pointer)
    if (target === undefined) return false
    visiting.add(pointer)
    const recursive = collect_local_references(target).some(visit)
    visiting.delete(pointer)
    visited.add(pointer)
    return recursive
  }
  return visit('#')
}

/**
 * Whether an object is open or pattern-keyed. Structured output closes open
 * objects, which would silently discard map data instead of preserving the
 * caller's schema.
 */
function open_object(node: Record<string, unknown>): boolean {
  const additional = node['additionalProperties']
  if (additional === true || is_record(additional)) return true
  const patterns = node['patternProperties']
  if (is_record(patterns) && Object.keys(patterns).length > 0) return true
  const type = node['type']
  const object_type = type === 'object' || (Array.isArray(type) && type.includes('object'))
  return object_type && node['properties'] === undefined && additional !== false
}

/**
 * Whether one schema node carries only keywords Anthropic can constrain
 * without rejection or loss. Child nodes are the walker's responsibility.
 */
function supported_schema_node(node: Record<string, unknown>): boolean {
  for (const key of UNSUPPORTED_SCHEMA_KEYS) {
    if (node[key] !== undefined) return false
  }
  const min_items = node['minItems']
  if (typeof min_items === 'number' && min_items > 1) return false
  if (node['uniqueItems'] === true) return false
  const format = node['format']
  if (typeof format === 'string' && !SUPPORTED_STRING_FORMATS.has(format)) return false
  return !open_object(node)
}

/**
 * Count an object node's optional properties, with a missing required list
 * making every declared property optional.
 */
function optional_property_count(node: Record<string, unknown>): number {
  const properties = node['properties']
  if (!is_record(properties)) return 0
  const required = new Set(Array.isArray(node['required']) ? node['required'] : [])
  return Object.keys(properties).filter((name) => !required.has(name)).length
}

/**
 * Resolve and walk one `$ref`, caching the result by pointer. A non-local or
 * unresolved reference is unfit because Anthropic cannot be sent a schema the
 * walk cannot inspect.
 */
function referenced_schema_fit(
  reference: unknown,
  root: Record<string, unknown>,
  reference_fits: Map<string, SchemaFit>,
): SchemaFit {
  if (typeof reference !== 'string' || !reference.startsWith('#')) {
    return { optional_properties: 0, fits: false }
  }
  const cached = reference_fits.get(reference)
  if (cached !== undefined) return cached
  const target = resolve_schema_pointer(root, reference)
  const fit = target === undefined
    ? { optional_properties: 0, fits: false }
    : schema_fit(target, root, reference_fits)
  reference_fits.set(reference, fit)
  return fit
}

/**
 * Visit every nested schema position, including definition bags and tuple
 * items. Data-valued keys are absent by construction from this list.
 */
function visit_schema_children(
  node: Record<string, unknown>,
  visit: (child: unknown) => void,
): void {
  for (const key of SCHEMA_SLOTS) {
    const value = node[key]
    if (Array.isArray(value)) value.forEach(visit)
    else if (value !== undefined) visit(value)
  }
  for (const key of SCHEMA_LISTS) {
    const value = node[key]
    if (Array.isArray(value)) value.forEach(visit)
  }
  for (const key of SCHEMA_MAPS) {
    const value = node[key]
    if (is_record(value)) Object.values(value).forEach(visit)
  }
}

/**
 * Walk one composed schema and count its optional properties while rejecting
 * every keyword Anthropic refuses or would have to strip. References are
 * resolved against the root and cached per pointer, with each use still
 * counting its optional properties as the peer's fit walk does.
 */
function schema_fit(
  node: unknown,
  root: Record<string, unknown>,
  reference_fits: Map<string, SchemaFit>,
): SchemaFit {
  const stats: SchemaFit = { optional_properties: 0, fits: true }
  if (typeof node === 'boolean' || !is_record(node)) return stats
  if (!supported_schema_node(node)) return { optional_properties: 0, fits: false }
  const add = (child: unknown): void => {
    const child_fit = schema_fit(child, root, reference_fits)
    stats.optional_properties += child_fit.optional_properties
    stats.fits &&= child_fit.fits
  }

  const reference = node['$ref']
  if (reference !== undefined) {
    const referenced = referenced_schema_fit(reference, root, reference_fits)
    stats.optional_properties += referenced.optional_properties
    stats.fits &&= referenced.fits
  }

  stats.optional_properties += optional_property_count(node)
  visit_schema_children(node, add)
  return stats
}

/**
 * The schema Anthropic can constrain without a 400 or a lossy decode, or
 * undefined when this call stays on prompt and repair. Tools and emission
 * failure are settled by the shared gate; this adapter adds its model,
 * request-context, recursion, open-object, optional-count, and keyword gates.
 */
function anthropic_constrained_schema(
  req: TurnRequest,
  messages: ReadonlyArray<AnthropicMessage>,
): Record<string, unknown> | undefined {
  if (!supports_structured_output_model(req.model_id)) return undefined
  if (messages.at(-1)?.role === 'assistant') return undefined
  const cited = messages.some((message) =>
    message.content.some((block) => block.type === 'text' && block.citations !== undefined),
  )
  if (cited) return undefined
  const schema = constrained_schema(req)
  if (schema === undefined || has_recursive_reference(schema)) return undefined
  const fit = schema_fit(schema, schema, new Map())
  return fit.fits && fit.optional_properties <= MAX_OPTIONAL_PROPERTIES ? schema : undefined
}

/**
 * Derive the request's single output_config object, keeping effort beside a
 * fit schema's format. An empty result leaves the top-level key absent.
 */
function anthropic_output_config(
  req: TurnRequest,
  messages: ReadonlyArray<AnthropicMessage>,
  effort: EffortLevel,
): Record<string, unknown> {
  const output_config: Record<string, unknown> = {}
  if (effort !== 'none') output_config['effort'] = effort
  const schema = anthropic_constrained_schema(req, messages)
  if (schema !== undefined) output_config['format'] = { type: 'json_schema', schema }
  return output_config
}

/**
 * A block this adapter carries back as it arrived without reading it: a
 * server tool's call or result, or any block type it doesn't know.
 */
type OpaqueBlock = { readonly type: string; readonly [key: string]: unknown }

type AnthropicImageSource =
  | { type: 'base64'; media_type: string; data: string }
  | { type: 'url'; url: string }

type AnthropicContentBlock =
  | { type: 'text'; text: string; citations?: unknown }
  | { type: 'image'; source: AnthropicImageSource }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: true }
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string }
  | OpaqueBlock

type ReasoningPart = Extract<AssistantContentPart, { type: 'reasoning' }>

export type AnthropicMessage = {
  role: 'user' | 'assistant'
  content: AnthropicContentBlock[]
}

/**
 * Wrap non-blank text in a single text block; blank text maps to no blocks,
 * since the API rejects empty text blocks.
 */
function text_blocks(text: string): AnthropicContentBlock[] {
  return text.trim().length > 0 ? [{ type: 'text', text }] : []
}

/**
 * Map an image part to an image block: base64 data with its media type, or a
 * URL the API fetches itself.
 */
function image_block(part: Extract<UserContentPart, { type: 'image' }>): AnthropicContentBlock {
  const image = resolve_image('anthropic', part)
  const source: AnthropicImageSource =
    image.kind === 'url'
      ? { type: 'url', url: image.url }
      : { type: 'base64', media_type: image.media_type, data: image.data }
  return { type: 'image', source }
}

/**
 * Map user message content to Messages-API blocks in part order, dropping
 * empty text (the API rejects empty blocks) and mapping each image part to
 * an image block.
 */
function to_user_blocks(content: string | UserContentPart[]): AnthropicContentBlock[] {
  if (typeof content === 'string') return text_blocks(content)
  return content.flatMap((part) => (part.type === 'image' ? [image_block(part)] : text_blocks(part.text)))
}

/**
 * Map a reasoning part back to the block it came from: a `signature` under
 * `anthropic` is a thinking block, its text as it was (empty included), and
 * `redactedData` is a redacted_thinking block. A part with neither (keyed for
 * another provider, or carrying no data) maps to no block, since Anthropic
 * refuses thinking it didn't sign.
 */
function reasoning_blocks(part: ReasoningPart): AnthropicContentBlock[] {
  const own = part.provider_options?.['anthropic']
  const signature: unknown = own?.['signature']
  if (typeof signature === 'string') {
    return [{ type: 'thinking', thinking: part.text, signature }]
  }
  const data: unknown = own?.['redactedData']
  return typeof data === 'string' ? [{ type: 'redacted_thinking', data }] : []
}

/**
 * Map a text part back to its block, writing the citations it came with (under
 * `anthropic`) back onto it, since a multi-turn web search has to send each
 * citation's `encrypted_index` back. A blank text maps to no block.
 */
function text_part_blocks(part: Extract<AssistantContentPart, { type: 'text' }>): AnthropicContentBlock[] {
  const citations: unknown = part.provider_options?.['anthropic']?.['citations']
  const blocks = text_blocks(part.text)
  return citations === undefined ? blocks : blocks.map((block) => ({ ...block, citations }))
}

/**
 * Map an opaque part back to the block it came from, when it carries one
 * under `anthropic`; another provider's opaque part maps to no block.
 */
function opaque_blocks(part: Extract<AssistantContentPart, { type: 'opaque' }>): AnthropicContentBlock[] {
  const block: unknown = part.provider_options['anthropic']?.['block']
  return is_record(block) && typeof block['type'] === 'string' ? [{ ...block, type: block['type'] }] : []
}

/**
 * Map assistant message content to Messages-API blocks in part order: text
 * parts become text blocks (empties dropped, citations kept), tool-call parts
 * become tool_use blocks, Anthropic's own reasoning parts become the thinking
 * and redacted_thinking blocks they came from, and its opaque parts become
 * the blocks they carry. Order is kept because Anthropic refuses a tool-use
 * turn whose thinking blocks moved.
 */
function to_assistant_blocks(
  content: string | AssistantContentPart[],
): AnthropicContentBlock[] {
  if (typeof content === 'string') return text_blocks(content)
  const blocks: AnthropicContentBlock[] = []
  for (const part of content) {
    if (part.type === 'text') {
      blocks.push(...text_part_blocks(part))
    } else if (part.type === 'tool_call') {
      blocks.push({ type: 'tool_use', id: part.id, name: part.name, input: part.input })
    } else if (part.type === 'opaque') {
      blocks.push(...opaque_blocks(part))
    } else {
      blocks.push(...reasoning_blocks(part))
    }
  }
  return blocks
}

/**
 * Map Fascicle Message[] to Messages-API shape: leading system messages hoist
 * to the top-level `system` string, tool messages become `tool_result` blocks
 * on a user turn, and empty text blocks are dropped (the API rejects them).
 * generate.ts already hoists leading system into TurnRequest.system, so the
 * hoist here only fires when the adapter is driven directly.
 */
export function to_anthropic_messages(messages: ReadonlyArray<Message>): {
  system: string | undefined
  messages: AnthropicMessage[]
} {
  const system_parts: string[] = []
  const out: AnthropicMessage[] = []

  const push_blocks = (role: 'user' | 'assistant', blocks: AnthropicContentBlock[]): void => {
    if (blocks.length === 0) return
    const last = out[out.length - 1]
    // The Messages API requires alternating roles; consecutive same-role
    // entries (parallel tool results, or a tool result followed by user
    // text) merge into one message.
    if (last?.role === role) {
      last.content.push(...blocks)
      return
    }
    out.push({ role, content: blocks })
  }

  for (const message of messages) {
    switch (message.role) {
      case 'system': {
        if (out.length > 0) {
          throw new provider_capability_error(
            'anthropic',
            'mid_conversation_system_messages',
            'the Messages API accepts system text only before the first user/assistant turn: move it to the front of the messages, or send it as a user message',
          )
        }
        system_parts.push(message.content)
        break
      }
      case 'user': {
        push_blocks('user', to_user_blocks(message.content))
        break
      }
      case 'assistant': {
        push_blocks('assistant', to_assistant_blocks(message.content))
        break
      }
      case 'tool': {
        push_blocks('user', [
          {
            type: 'tool_result',
            tool_use_id: message.tool_call_id,
            content: message.content,
            ...(message.is_error === true ? { is_error: true } : {}),
          },
        ])
        break
      }
    }
  }

  return {
    system: system_parts.length > 0 ? system_parts.join('\n\n') : undefined,
    messages: out,
  }
}

/**
 * Map Fascicle tool definitions to the Messages-API tool shape, converting
 * each input schema to JSON Schema.
 */
export function to_anthropic_tools(
  tools: ReadonlyArray<Tool>,
): Array<{ name: string; description: string; input_schema: unknown }> {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: to_json_schema(tool.input_schema),
  }))
}

/**
 * Derive the top-level fields effort controls. Sampling applies only without
 * thinking, since the API rejects temperature and top_p alongside it.
 */
function effort_fields(req: TurnRequest, effort: EffortLevel): Record<string, unknown> {
  if (effort !== 'none') {
    // Every model from Claude 4.6 on takes adaptive thinking, and from 4.7 on
    // refuses the `enabled` budget, so the adapter sends adaptive without
    // reading the model id; an older model's caller passes a budget through
    // provider_options.anthropic.thinking instead. The two effort scales match
    // one for one. The summary is asked for only here, since a `thinking`
    // field with effort `none` would turn thinking on for 4.6 to 4.8.
    return { thinking: { type: 'adaptive', display: 'summarized' } }
  }
  const fields: Record<string, unknown> = {}
  // This matches the @ai-sdk/anthropic backend, which strips the same params.
  if (req.temperature !== undefined) fields['temperature'] = req.temperature
  if (req.top_p !== undefined) fields['top_p'] = req.top_p
  return fields
}

/**
 * Build the Messages-API request body for one turn: mapped messages and
 * tools, effort as adaptive thinking plus `output_config.effort`, a fit
 * schema beside it as `output_config.format`, the required max_tokens
 * default, and the `provider_options.anthropic` wire passthrough merged last.
 */
export function build_messages_body(req: TurnRequest): Record<string, unknown> {
  const effort = req.effort ?? 'none'
  const { system: hoisted_system, messages } = to_anthropic_messages(req.messages)
  const system_parts = [req.system, hoisted_system].filter(
    (s): s is string => typeof s === 'string' && s.length > 0,
  )

  const body: Record<string, unknown> = {
    model: req.model_id,
    messages,
    max_tokens: req.max_tokens ?? default_max_tokens(req.model_id, effort),
  }
  if (system_parts.length > 0) body['system'] = system_parts.join('\n\n')
  if (req.tools.length > 0) body['tools'] = to_anthropic_tools(req.tools)
  if (req.stream) body['stream'] = true
  Object.assign(body, effort_fields(req, effort))
  const output_config = anthropic_output_config(req, messages, effort)
  if (Object.keys(output_config).length > 0) body['output_config'] = output_config
  // One top-level cache_control turns on Anthropic's automatic caching, which
  // puts the breakpoint on the request's last cacheable block and moves it
  // forward as the conversation grows.
  if (req.cache !== undefined) {
    body['cache_control'] = req.cache === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' }
  }
  // provider_options.anthropic is raw wire-format passthrough (snake_case
  // Messages-API keys, not the ai_sdk transport's camelCase spellings),
  // shallow-merged last so an explicit user key beats every derived field:
  // the thinking and output_config the effort sets, the max_tokens default,
  // the cache_control the cache setting sets, sampling params. The adapter does not reconcile interactions the API
  // rejects (for example, a passthrough temperature alongside thinking);
  // wire keys are the user asserting they know the wire.
  const passthrough = req.provider_options?.['anthropic']
  // Stryker disable next-line ConditionalExpression: spreading an undefined
  // passthrough is a no-op, so forcing the merge branch ({ ...body, ...undefined })
  // deep-equals this fast-path return; only the merge branch is observable.
  return passthrough === undefined ? body : { ...body, ...passthrough }
}

/**
 * Map the Messages-API stop_reason to the engine's FinishReason.
 */
export function map_anthropic_stop_reason(raw: unknown): FinishReason {
  switch (raw) {
    case 'tool_use':
      return 'tool_calls'
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'length'
    case 'refusal':
      return 'content_filter'
    // end_turn, stop_sequence, pause_turn, and anything unrecognized all
    // mean "the model stopped on its own"; a pause_turn also sets the turn's
    // `paused`, which is what tells the loop to continue it.
    default:
      return 'stop'
  }
}

/**
 * Map the Messages-API usage object to UsageTotals.
 *
 * The API reports input_tokens EXCLUSIVE of cache reads and writes, while
 * compute_cost subtracts both back out of UsageTotals.input_tokens to price
 * the fresh remainder. So the inclusive total is the sum of all three; a
 * straight copy would silently under-count input cost on cached calls.
 */
export function map_anthropic_usage(raw: unknown): UsageTotals {
  if (raw === null || typeof raw !== 'object') {
    return { input_tokens: 0, output_tokens: 0 }
  }
  const read = (key: string): number | undefined => {
    const value: unknown = Reflect.get(raw, key)
    return typeof value === 'number' ? value : undefined
  }
  const cache_read = read('cache_read_input_tokens')
  const cache_write = read('cache_creation_input_tokens')
  const totals: UsageTotals = {
    input_tokens: (read('input_tokens') ?? 0) + (cache_read ?? 0) + (cache_write ?? 0),
    output_tokens: read('output_tokens') ?? 0,
  }
  if (cache_read !== undefined) totals.cached_input_tokens = cache_read
  if (cache_write !== undefined) totals.cache_write_tokens = cache_write
  const cache_write_1h = read_one_hour_writes(Reflect.get(raw, 'cache_creation'))
  if (cache_write_1h !== undefined) totals.cache_write_1h_tokens = cache_write_1h
  return totals
}

/**
 * Read the one-hour part of a cache write from Anthropic's `cache_creation`
 * split (`ephemeral_1h_input_tokens`), or undefined when the usage carries
 * no split.
 */
export function read_one_hour_writes(cache_creation: unknown): number | undefined {
  if (cache_creation === null || typeof cache_creation !== 'object') return undefined
  const value: unknown = Reflect.get(cache_creation, 'ephemeral_1h_input_tokens')
  return typeof value === 'number' ? value : undefined
}

/**
 * Read the id and name a tool_use block must carry, throwing a
 * provider_error naming `where` the malformed block appeared.
 */
function read_tool_use_identity(block: object, where: string): { id: string; name: string } {
  const id: unknown = Reflect.get(block, 'id')
  const name: unknown = Reflect.get(block, 'name')
  if (typeof id !== 'string' || typeof name !== 'string') {
    throw new provider_error(`anthropic native: malformed tool_use block in ${where}`)
  }
  return { id, name }
}

type ContentAccumulators = {
  text_parts: string[]
  tool_calls: Array<{ id: string; name: string; input: unknown }>
  parts: AssistantContentPart[]
}

/**
 * Read a thinking or redacted_thinking block as a reasoning part under
 * `@ai-sdk/anthropic`'s own keys, so a transcript moves between the two
 * transports: a thinking block keeps its text (empty when the display was
 * omitted) and its `signature`, and a redacted one keeps its `data` as
 * `redactedData`. A block missing its signature or data becomes a part with
 * no data, which no adapter sends back. Any other block type is undefined.
 */
function read_reasoning_block(block: object, type: unknown): ReasoningPart | undefined {
  if (type === 'thinking') {
    const thinking: unknown = Reflect.get(block, 'thinking')
    const signature: unknown = Reflect.get(block, 'signature')
    return {
      type: 'reasoning',
      text: typeof thinking === 'string' ? thinking : '',
      ...(typeof signature === 'string' ? { provider_options: { anthropic: { signature } } } : {}),
    }
  }
  if (type !== 'redacted_thinking') return undefined
  const data: unknown = Reflect.get(block, 'data')
  return {
    type: 'reasoning',
    text: '',
    ...(typeof data === 'string' ? { provider_options: { anthropic: { redactedData: data } } } : {}),
  }
}

/**
 * Fold one response `content` block into the accumulators. Text blocks append
 * their string, keeping any citations under `anthropic`; tool_use blocks
 * contribute a call whose id and name are validated by read_tool_use_identity;
 * thinking and redacted_thinking blocks become reasoning parts; and every
 * other block type becomes an opaque part that carries the block as it came,
 * keyed `anthropic.block`. Every kept block also lands in `parts`, in block
 * order, for TurnResult.content.
 */
function push_content_block(block: unknown, acc: ContentAccumulators): void {
  if (!is_record(block)) return
  const type: unknown = block['type']
  if (type === 'text') {
    const text: unknown = block['text']
    const citations: unknown = block['citations']
    if (typeof text === 'string') {
      acc.text_parts.push(text)
      acc.parts.push({
        type: 'text',
        text,
        ...(Array.isArray(citations) ? { provider_options: { anthropic: { citations } } } : {}),
      })
    }
    return
  }
  if (type === 'tool_use') {
    const { id, name } = read_tool_use_identity(block, 'response content')
    const call = { id, name, input: Reflect.get(block, 'input') }
    acc.tool_calls.push(call)
    acc.parts.push({ type: 'tool_call', ...call })
    return
  }
  const reasoning = read_reasoning_block(block, type)
  if (reasoning !== undefined) acc.parts.push(reasoning)
  else if (typeof type === 'string') acc.parts.push({ type: 'opaque', provider_options: { anthropic: { block } } })
}

/**
 * Walk a response payload's `content` array into the flat text and tool_call
 * lists a TurnResult carries, plus every block as a part in order. A
 * non-array `content` yields empty lists, matching a payload that carried no
 * content blocks.
 */
function collect_content_blocks(content: unknown): ContentAccumulators {
  const acc: ContentAccumulators = { text_parts: [], tool_calls: [], parts: [] }
  if (Array.isArray(content)) {
    for (const block of content) push_content_block(block, acc)
  }
  return acc
}

/**
 * True when a turn's parts carry something its provider wants back: a
 * reasoning part, an opaque block, or a text part with citations.
 */
function carries_provider_data(parts: ReadonlyArray<AssistantContentPart>): boolean {
  return parts.some(
    (part) =>
      part.type === 'reasoning' ||
      part.type === 'opaque' ||
      (part.type === 'text' && part.provider_options !== undefined),
  )
}

/**
 * Parse a non-stream Messages-API response payload into a TurnResult. The
 * stream aggregator rebuilds this same payload shape and feeds it here too,
 * so both paths share one parser. A turn that carries provider data (see
 * carries_provider_data) gets `content`, every block in order, and any other
 * turn stays as it was. A `pause_turn` stop sets `paused` beside its
 * `'stop'` finish, so the loop continues the turn. A body with no `content`
 * isn't a message, so it fails: a gateway can send its own error with a 200,
 * and a server at the wrong `base_url` can send anything.
 */
export function parse_messages_response(payload: unknown): TurnResult {
  if (payload === null || typeof payload !== 'object') {
    throw protocol_error('anthropic', 'response payload is not a JSON object')
  }
  if (Reflect.get(payload, 'type') === 'error') throw reported_error(payload, 'API')
  const content: unknown = Reflect.get(payload, 'content')
  if (content === undefined) {
    const said = error_field_message(payload)
    throw protocol_error('anthropic', `response has no content${said === undefined ? '' : ` (${said})`}`)
  }
  const { text_parts, tool_calls, parts } = collect_content_blocks(content)
  const stop_reason: unknown = Reflect.get(payload, 'stop_reason')
  const result: TurnResult = {
    text: text_parts.join(''),
    tool_calls,
    finish_reason: map_anthropic_stop_reason(stop_reason),
    usage: map_anthropic_usage(Reflect.get(payload, 'usage')),
    ...(stop_reason === 'pause_turn' ? { paused: true } : {}),
  }
  return carries_provider_data(parts) ? { ...result, content: parts } : result
}

/**
 * An `error` that arrived under a 200, as an event in a stream or as the
 * whole body, reuses the HTTP status classification: overloaded_error is the
 * analog of a 529, api_error of a 500, and rate_limit_error of a 429, so
 * classify_provider_error sees the transients it already retries. Anything
 * else is a permanent provider_error. Whether a retry actually happens stays
 * retry_turn's call: once chunks have reached an on_chunk consumer it
 * refuses, exactly as on the ai_sdk path. Either error carries the server's
 * message alone as `provider_message`.
 */
function reported_error(envelope: object, source: 'stream' | 'API'): Error {
  const error: unknown = Reflect.get(envelope, 'error')
  let error_type = 'unknown'
  let own: string | undefined
  if (error !== null && typeof error === 'object') {
    const raw_type: unknown = Reflect.get(error, 'type')
    if (typeof raw_type === 'string' && raw_type.length > 0) error_type = raw_type
    const raw_message: unknown = Reflect.get(error, 'message')
    if (typeof raw_message === 'string' && raw_message.length > 0) own = raw_message
  }
  const detail = `anthropic ${source} error (${error_type}): ${own ?? '(no message)'}`
  let status: number | undefined
  if (error_type === 'overloaded_error') status = 529
  else if (error_type === 'api_error') status = 500
  else if (error_type === 'rate_limit_error') status = 429
  if (status !== undefined) {
    return Object.assign(new Error(detail), { status, provider_message: own })
  }
  return new provider_error(detail, { provider_message: own })
}

/**
 * Read the `index` field every stream event carries, identifying which
 * content block (text or tool_use) the event applies to.
 */
function read_block_index(event: object): number {
  const index: unknown = Reflect.get(event, 'index')
  if (typeof index !== 'number') {
    throw protocol_error('anthropic', 'stream event is missing its block index')
  }
  return index
}

/**
 * Parse one Messages-stream data line. OpenRouter's Anthropic-compatible
 * endpoint ends every stream with a chat-completions `[DONE]` line after
 * message_stop; it carries no event, so it reads as null, which the
 * aggregator drops like a JSON null. Any other data that isn't JSON is a
 * broken stream.
 */
function parse_stream_event(data: string): unknown {
  if (data === '[DONE]') return null
  try {
    return JSON.parse(data)
  } catch {
    throw protocol_error('anthropic', 'stream event is not valid JSON')
  }
}

/**
 * Consume parsed Messages-stream events, dispatching StreamChunks as they
 * arrive and rebuilding the non-stream response payload as it goes: text
 * deltas accumulate into synthetic text blocks (with any citations, from the
 * start payload and each citations_delta), tool_use input arrives as raw
 * JSON text (input_json_delta) held per open block and parsed at
 * content_block_stop, and a block of any other type starts from its start
 * payload, folds its own input_json_delta into `input` the same way, and
 * dispatches no chunk. A last block whose input the output limit cut off is
 * left out of the turn, and closes with an error for its result when it's a
 * call. On any other turn, input that isn't JSON fails. complete() feeds the
 * synthetic payload through parse_messages_response, which is what makes the
 * streamed TurnResult equal the non-streamed one by construction. A stream
 * that ends without message_stop is truncated output, so complete() fails
 * loud instead of returning a partial turn.
 */
function create_stream_aggregator(
  step_index: number,
  dispatch: (chunk: StreamChunk) => Promise<void>,
): {
  handle: (data: string) => Promise<void>
  complete: () => TurnResult
} {
  type SyntheticToolUse = { type: 'tool_use'; id: string; name: string; input: unknown }
  // The signature stays as the start event gave it until a signature_delta
  // replaces it, so a block that never got one parses as the same block
  // without one would in a whole response.
  type SyntheticThinking = { type: 'thinking'; thinking: string; signature: unknown }
  type SyntheticText = { type: 'text'; text: string; citations?: unknown[] }
  type SyntheticBlock =
    | SyntheticText
    | SyntheticToolUse
    | SyntheticThinking
    | { type: 'redacted_thinking'; data: unknown }
    | Record<string, unknown>
  // Stryker disable next-line ArrayDeclaration: a seeded initial element is dropped by
  // parse_messages_response's block guard, so a non-empty content array is unobservable.
  const content: SyntheticBlock[] = []
  const open_text = new Map<number, SyntheticText>()
  const open_opaque = new Map<number, { block: Record<string, unknown>; json: string }>()
  const open_thinking = new Map<number, SyntheticThinking>()
  const open_tools = new Map<number, { block: SyntheticToolUse; json: string }>()
  const usage: Record<string, unknown> = {}
  let stop_reason: string | undefined
  let stopped = false
  // The last block, once it has closed without its whole input: none came,
  // or what came isn't JSON, which is an `error` unless the output limit cut
  // it off. Only the stop reason says so, and it arrives after the block.
  // `closing` is what a consumer that saw the call start still has to hear.
  let unfinished: { block: SyntheticBlock; closing: StreamChunk[]; error?: provider_error } | undefined

  const reached_limit = (): boolean => map_anthropic_stop_reason(stop_reason) === 'length'

  const refuse_broken_input = (): void => {
    if (unfinished?.error !== undefined && !reached_limit()) throw unfinished.error
  }

  const leave_out_cut_off_block = async (): Promise<void> => {
    if (unfinished === undefined || !reached_limit()) return
    content.splice(content.indexOf(unfinished.block), 1)
    // oxlint-disable-next-line no-await-in-loop
    for (const chunk of unfinished.closing) await dispatch(chunk)
  }

  // message_delta usage (cumulative output_tokens) overlays message_start
  // usage (input + cache fields). Of the nested containers, only a
  // cache_creation split that carries the one-hour writes is kept, so a later
  // event's null or partial split never erases one.
  const merge_usage = (raw: unknown): void => {
    if (raw === null || typeof raw !== 'object') return
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === 'number') usage[key] = value
    }
    const split: unknown = Reflect.get(raw, 'cache_creation')
    if (read_one_hour_writes(split) !== undefined) usage['cache_creation'] = split
  }

  // Thinking blocks sit in `content` beside the text and tool_use blocks, in
  // block order, so each one goes back exactly where it came from, and so
  // does a block of a type this adapter doesn't read, starting from its start
  // payload.
  const start_other_block = (index: number, block: Record<string, unknown>, type: unknown): void => {
    if (type === 'thinking') {
      const initial: unknown = Reflect.get(block, 'thinking')
      const synthetic: SyntheticThinking = {
        type: 'thinking',
        thinking: typeof initial === 'string' ? initial : '',
        signature: Reflect.get(block, 'signature'),
      }
      content.push(synthetic)
      open_thinking.set(index, synthetic)
    } else if (type === 'redacted_thinking') {
      content.push({ type: 'redacted_thinking', data: Reflect.get(block, 'data') })
    } else if (typeof type === 'string') {
      const opaque = { ...block }
      content.push(opaque)
      open_opaque.set(index, { block: opaque, json: '' })
    }
  }

  const on_block_start = async (event: object): Promise<void> => {
    const index = read_block_index(event)
    // The limit cuts off only a turn's last block, so the one before this wasn't.
    refuse_broken_input()
    unfinished = undefined
    const block: unknown = Reflect.get(event, 'content_block')
    if (!is_record(block)) return
    const type: unknown = block['type']
    if (type === 'text') {
      const initial: unknown = block['text']
      const citations: unknown = block['citations']
      const synthetic: SyntheticText = {
        type: 'text',
        text: typeof initial === 'string' ? initial : '',
        ...(Array.isArray(citations) ? { citations: [...citations] } : {}),
      }
      content.push(synthetic)
      open_text.set(index, synthetic)
      return
    }
    if (type === 'tool_use') {
      const { id, name } = read_tool_use_identity(block, 'stream')
      const synthetic: SyntheticToolUse = {
        type: 'tool_use',
        id,
        name,
        input: Reflect.get(block, 'input') ?? {},
      }
      content.push(synthetic)
      open_tools.set(index, { block: synthetic, json: '' })
      await dispatch({ kind: 'tool_call_start', id, name, step_index })
      return
    }
    start_other_block(index, block, type)
  }

  // A thinking delta streams as a reasoning chunk whether or not its block
  // opened, and grows the block when it did; a signature delta replaces the
  // block's signature, as @ai-sdk/anthropic takes the last one it sees.
  const on_thinking_delta = async (index: number, delta: object, type: unknown): Promise<void> => {
    const open = open_thinking.get(index)
    if (type === 'signature_delta') {
      const signature: unknown = Reflect.get(delta, 'signature')
      if (typeof signature === 'string' && open !== undefined) open.signature = signature
      return
    }
    const thinking: unknown = Reflect.get(delta, 'thinking')
    if (typeof thinking !== 'string') return
    if (open !== undefined) open.thinking += thinking
    await dispatch({ kind: 'reasoning', text: thinking, step_index })
  }

  // A text delta grows its block and streams as a text chunk; a citations
  // delta adds one citation to its block and streams nothing.
  const on_text_delta = async (index: number, delta: object, type: unknown): Promise<void> => {
    const open = open_text.get(index)
    if (open === undefined) return
    if (type === 'citations_delta') {
      open.citations = [...(open.citations ?? []), Reflect.get(delta, 'citation')]
      return
    }
    const text: unknown = Reflect.get(delta, 'text')
    if (typeof text !== 'string') return
    open.text += text
    await dispatch({ kind: 'text', text, step_index })
  }

  // Input JSON grows a tool_use block, streaming as an input delta, or an
  // opaque block, streaming nothing.
  const on_input_json_delta = async (index: number, delta: object): Promise<void> => {
    const partial: unknown = Reflect.get(delta, 'partial_json')
    if (typeof partial !== 'string') return
    const opaque = open_opaque.get(index)
    if (opaque !== undefined) opaque.json += partial
    const open = open_tools.get(index)
    if (open === undefined) return
    open.json += partial
    await dispatch({
      kind: 'tool_call_input_delta',
      id: open.block.id,
      delta: partial,
      step_index,
    })
  }

  const on_block_delta = async (event: object): Promise<void> => {
    const index = read_block_index(event)
    const delta: unknown = Reflect.get(event, 'delta')
    if (delta === null || typeof delta !== 'object') return
    const type: unknown = Reflect.get(delta, 'type')
    if (type === 'text_delta' || type === 'citations_delta') {
      await on_text_delta(index, delta, type)
    } else if (type === 'thinking_delta' || type === 'signature_delta') {
      await on_thinking_delta(index, delta, type)
    } else if (type === 'input_json_delta') {
      await on_input_json_delta(index, delta)
    }
    // Future delta kinds have no engine chunk, and an opaque block's other
    // deltas have no field to fold into; both are dropped.
  }

  // An opaque block's input is the JSON its deltas spelled out, when any came.
  const stop_opaque_block = (index: number): void => {
    const opaque = open_opaque.get(index)
    if (opaque === undefined) return
    open_opaque.delete(index)
    if (opaque.json.length === 0) return
    try {
      opaque.block['input'] = JSON.parse(opaque.json)
    } catch {
      const type = String(opaque.block['type'])
      unfinished = {
        block: opaque.block,
        closing: [],
        error: new provider_error(`anthropic native: ${type} input is not valid JSON`),
      }
    }
  }

  const on_block_stop = async (event: object): Promise<void> => {
    const index = read_block_index(event)
    const open = open_tools.get(index)
    open_text.delete(index)
    open_thinking.delete(index)
    stop_opaque_block(index)
    if (open === undefined) return
    open_tools.delete(index)
    const { block, json } = open
    if (json.length > 0) {
      try {
        block.input = JSON.parse(json)
      } catch {
        unfinished = {
          block,
          closing: [
            { kind: 'tool_call_end', id: block.id, input: json, step_index },
            unfinished_call_result(block.id, step_index),
          ],
          error: new provider_error(
            `anthropic native: tool_use input for ${block.name} is not valid JSON`,
          ),
        }
        return
      }
    } else if (is_record(block.input) && Object.keys(block.input).length === 0) {
      unfinished = { block, closing: [unfinished_call_result(block.id, step_index)] }
    }
    await dispatch({
      kind: 'tool_call_end',
      id: block.id,
      input: block.input,
      step_index,
    })
  }

  // A block that the stream left open closes with it, so that its input is read.
  const close_open_blocks = async (): Promise<void> => {
    for (const index of [...open_tools.keys(), ...open_opaque.keys()]) {
      // oxlint-disable-next-line no-await-in-loop
      await on_block_stop({ index })
    }
  }

  return {
    async handle(data: string): Promise<void> {
      const event = parse_stream_event(data)
      if (event === null || typeof event !== 'object') return
      switch (Reflect.get(event, 'type')) {
        case 'message_start': {
          const message: unknown = Reflect.get(event, 'message')
          if (message !== null && typeof message === 'object') {
            merge_usage(Reflect.get(message, 'usage'))
          }
          break
        }
        case 'content_block_start':
          await on_block_start(event)
          break
        case 'content_block_delta':
          await on_block_delta(event)
          break
        case 'content_block_stop':
          await on_block_stop(event)
          break
        case 'message_delta': {
          const delta: unknown = Reflect.get(event, 'delta')
          if (delta !== null && typeof delta === 'object') {
            const raw: unknown = Reflect.get(delta, 'stop_reason')
            if (typeof raw === 'string') stop_reason = raw
          }
          merge_usage(Reflect.get(event, 'usage'))
          break
        }
        case 'message_stop':
          stopped = true
          await close_open_blocks()
          refuse_broken_input()
          await leave_out_cut_off_block()
          await dispatch({
            kind: 'step_finish',
            step_index,
            finish_reason: map_anthropic_stop_reason(stop_reason),
            usage: map_anthropic_usage(usage),
          })
          break
        case 'error':
          throw reported_error(event, 'stream')
        // ping and unrecognized future event types are dropped on purpose.
        default:
          break
      }
    },
    complete(): TurnResult {
      refuse_broken_input()
      if (!stopped) {
        throw network_failure(
          'anthropic native: stream ended before message_stop; the result would be truncated',
        )
      }
      return parse_messages_response({ content, stop_reason, usage })
    },
  }
}

/**
 * A whole reply without the call at its end when the reply reached its output
 * limit. A whole body doesn't say whether that call's input is all there, and
 * Anthropic's guide has it taken for a call that was cut off. A stream shows
 * which it is, so the aggregator settles its own.
 */
function without_cut_off_call(payload: unknown): unknown {
  if (!is_record(payload) || map_anthropic_stop_reason(payload['stop_reason']) !== 'length') return payload
  const content = payload['content']
  if (!Array.isArray(content)) return payload
  const last: unknown = content.at(-1)
  if (!is_record(last) || last['type'] !== 'tool_use') return payload
  return { ...payload, content: content.slice(0, -1) }
}

/**
 * Drain a streaming Messages response through the shared framed-stream
 * consumer: SSE framing feeding the aggregator, which dispatches chunks
 * through req.dispatch_chunk as they arrive.
 */
async function consume_sse_response(response: Response, req: TurnRequest): Promise<TurnResult> {
  return consume_framed_stream(response, req, 'anthropic', create_sse_decoder(), (dispatch) =>
    create_stream_aggregator(req.step_index, dispatch),
  )
}

// 'structured_output' is declared because a fit schema on a supported model
// goes out as output_config.format. Less capable calls keep prompt + repair.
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
 * Build the native Anthropic adapter: validates the required api_key,
 * normalizes base_url, and wires invoke_turn to POST /messages directly
 * (streamed or not) through the mappers above.
 */
export const create_anthropic_native_adapter = (
  init: ProviderInit,
): NativeProviderAdapter => {
  const api_key = typeof init.api_key === 'string' ? init.api_key : ''
  if (api_key.length === 0) {
    throw missing_config_error('anthropic', 'api_key', 'process.env.ANTHROPIC_API_KEY')
  }
  const base_url = (
    typeof init.base_url === 'string' && init.base_url.length > 0
      ? init.base_url
      : DEFAULT_BASE_URL
  ).replace(/\/+$/, '')
  const custom_fetch = read_init_fetch(init)

  return {
    kind: 'native',
    name: 'anthropic',
    prompt_cache: 'with_tools',
    async invoke_turn(req: TurnRequest): Promise<TurnResult> {
      return invoke_http_turn(
        req,
        'anthropic',
        {
          url: `${base_url}/messages`,
          headers: {
            'content-type': 'application/json',
            'x-api-key': api_key,
            'anthropic-version': ANTHROPIC_VERSION,
          },
          build_body: () => build_messages_body(req),
          ...custom_fetch,
        },
        {
          stream: (response) => consume_sse_response(response, req),
          parse: (payload) => parse_messages_response(without_cut_off_call(payload)),
          stream_media_type: 'text/event-stream',
        },
      )
    },
    supports: (capability) => SUPPORTED.has(capability),
  }
}
