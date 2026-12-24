/**
 * Mapping between MCP `CallToolResult` payloads and Fascicle tool values, in
 * both directions: inbound results from `mcp_client` tools, outbound results
 * for `serve_flow`.
 */

import { as_record, is_record } from '#schema'
import { mcp_error } from './errors.js'

export type McpToolResult = {
  content: Array<{ type: 'text'; text: string }>
  structuredContent?: Record<string, unknown>
}

/**
 * Converts a remote tool's `CallToolResult` into the value a Fascicle
 * `Tool.execute` returns.
 *
 * `isError: true` marks a tool-level failure, so it throws `mcp_error` rather
 * than returning, letting the tool loop's error policy feed it back to the
 * model. `structuredContent` is preferred over the parts as text when present;
 * with neither, the raw `content` (or `null`) is returned.
 */
export function call_result_to_output(result: unknown, tool_name?: string): unknown {
  const record = as_record(result) ?? {}

  if (record['isError'] === true) {
    const detail = join_text(record['content']) ?? 'MCP tool returned an error'
    throw new mcp_error(detail, tool_name !== undefined ? { tool_name } : {})
  }

  if (is_record(record['structuredContent'])) return record['structuredContent']

  const text = join_text(record['content'])
  if (text !== undefined) return text

  return record['content'] ?? null
}

/**
 * Converts a Fascicle flow's output into a `CallToolResult` for `serve_flow`.
 *
 * A `to_result` override takes precedence over the default mapping. By
 * default, objects are emitted as both a JSON text part (every MCP host can
 * read text) and `structuredContent` (typed hosts get the object); everything
 * else becomes a single text part.
 */
export function output_to_call_result<o>(
  output: o,
  to_result?: (output: o) => { text: string; structured?: Record<string, unknown> },
): McpToolResult {
  if (to_result !== undefined) {
    const shaped = to_result(output)
    return build_result(shaped.text, shaped.structured)
  }
  if (typeof output === 'string') return build_result(output)
  if (is_record(output)) return build_result(stringify(output), output)
  if (Array.isArray(output)) return build_result(stringify(output))
  return build_result(String(output))
}

/**
 * Assembles a `CallToolResult` with one text part and, when given, structured
 * content.
 *
 * Structured content that can't go out as a JSON object is left behind. A
 * transport that can't write an answer sends none, and the caller would wait
 * for one although the flow has run.
 */
function build_result(text: string, structured?: Record<string, unknown>): McpToolResult {
  return structured !== undefined && is_json_object(structured)
    ? { content: [{ type: 'text', text }], structuredContent: structured }
    : { content: [{ type: 'text', text }] }
}

/**
 * Joins the parts of an MCP content array as text, one below the other;
 * `undefined` when none of them is a text part, so that the caller can hand
 * on the parts themselves.
 */
function join_text(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined
  if (!content.some((part) => text_of(part) !== undefined)) return undefined
  return content.map((part) => text_of(part) ?? stand_in(as_record(part) ?? {})).join('\n')
}

/** The text of a text part, or `undefined` for any other. */
function text_of(part: unknown): string | undefined {
  if (!is_record(part) || part['type'] !== 'text') return undefined
  return typeof part['text'] === 'string' ? part['text'] : undefined
}

/**
 * What a part that isn't plain text comes to beside one that is.
 *
 * An embedded resource gives its text, under its URI so that two of them can
 * be told apart, and a link gives where it leads. A part that no text can
 * stand for (an image, audio, a binary file) becomes a line that says what
 * it was, since a model that's told nothing takes what it reads for all
 * there is.
 */
function stand_in(part: Record<string, unknown>): string {
  const resource = as_record(part['resource'])
  if (typeof resource?.['text'] === 'string') {
    return `[resource ${listed(resource['uri'])}]\n${resource['text']}`
  }
  if (part['type'] === 'resource_link') {
    return `[link to ${listed(part['uri'], part['name'], part['description'])}]`
  }
  const source = resource ?? part
  return `[${listed(part['type'])} left out, since it isn't text: ${listed(source['uri'], source['mimeType'])}]`
}

/** The strings among `values` as a list, since a server may leave any of them out. */
function listed(...values: ReadonlyArray<unknown>): string {
  return values.filter((value) => typeof value === 'string').join(', ')
}

/**
 * `JSON.stringify` that falls back to `String` instead of throwing on
 * unserializable values (circular references, BigInt).
 */
function stringify(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/**
 * True when JSON writes `value` as an object. It can't write a big integer or
 * an object that holds itself, and it writes a date or a URL as a string,
 * which an MCP client refuses where an object belongs.
 */
function is_json_object(value: Record<string, unknown>): boolean {
  try {
    return JSON.stringify(value).startsWith('{')
  } catch {
    return false
  }
}
