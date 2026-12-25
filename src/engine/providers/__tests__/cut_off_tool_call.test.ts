/**
 * A tool call that the output limit cuts off, on both native wires, as a
 * stream and in one body. The model never finished asking for it, so it must
 * not run, and it must not fail the call either: the turn ends with `length`,
 * the way a turn cut off in its text does, and `truncated_turn_policy:
 * 'continue'` goes on past it.
 */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { create_engine } from '../../create_engine.js'
import type { GenerateOptions, GenerateResult, StreamChunk, Tool } from '../../types.js'

type Call = { readonly id: string; readonly args: string }

/** Answer with an SSE body holding `frames`. */
function sse(frames: ReadonlyArray<Record<string, unknown> | '[DONE]'>): Response {
  const body = frames.map((frame) => `data: ${frame === '[DONE]' ? frame : JSON.stringify(frame)}\n\n`).join('')
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/** A Messages stream of content blocks, each a start and its deltas, that ended for `stop_reason`. */
function messages_stream(
  blocks: ReadonlyArray<{ start: Record<string, unknown>; deltas: ReadonlyArray<Record<string, unknown>>; open?: true }>,
  stop_reason: string,
): Response {
  return sse([
    { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } },
    ...blocks.flatMap(({ start, deltas, open }, index) => [
      { type: 'content_block_start', index, content_block: start },
      ...deltas.map((delta) => ({ type: 'content_block_delta', index, delta })),
      ...(open === true ? [] : [{ type: 'content_block_stop', index }]),
    ]),
    { type: 'message_delta', delta: { stop_reason }, usage: { output_tokens: 64 } },
    { type: 'message_stop' },
  ])
}

/** A `write_file` block of a Messages stream, with `args` as the input that arrived. */
function call_block({ id, args }: Call): { start: Record<string, unknown>; deltas: ReadonlyArray<Record<string, unknown>> } {
  return {
    start: { type: 'tool_use', id, name: 'write_file', input: {} },
    deltas: args === '' ? [] : [{ type: 'input_json_delta', partial_json: args }],
  }
}

/** Calls as a chat message holds them, or as a delta does. */
function chat_calls(calls: ReadonlyArray<Call>): Record<string, unknown> {
  return {
    tool_calls: calls.map(({ id, args }, index) => ({
      index,
      id,
      type: 'function',
      function: { name: 'write_file', arguments: args },
    })),
  }
}

const CHAT_USAGE = { prompt_tokens: 10, completion_tokens: 64 }

/** A Chat Completions stream of one delta that ended for `finish_reason`. */
function chat_stream(delta: Record<string, unknown>, finish_reason: string): Response {
  return sse([
    { choices: [{ index: 0, delta }] },
    { choices: [{ index: 0, delta: {}, finish_reason }] },
    { choices: [], usage: CHAT_USAGE },
    '[DONE]',
  ])
}

/** What Anthropic makes of input that stopped at `args`: the fields that were whole by then. */
function input_so_far(args: string): Record<string, unknown> {
  return args.startsWith('{"path":"notes.md"') ? { path: 'notes.md' } : {}
}

const STREAMS = [
  {
    wire: 'anthropic, as a stream',
    provider: 'anthropic',
    turn: (calls: ReadonlyArray<Call>) => messages_stream(calls.map(call_block), 'max_tokens'),
    answer: () => messages_stream([{ start: { type: 'text', text: '' }, deltas: [{ type: 'text_delta', text: 'done' }] }], 'end_turn'),
  },
  {
    wire: 'openrouter, as a stream',
    provider: 'openrouter',
    turn: (calls: ReadonlyArray<Call>) => chat_stream(chat_calls(calls), 'length'),
    answer: () => chat_stream({ content: 'done' }, 'stop'),
  },
] as const

const BODIES = [
  {
    wire: 'anthropic, in one body',
    provider: 'anthropic',
    turn: (calls: ReadonlyArray<Call>) =>
      Response.json({
        content: calls.map(({ id, args }) => ({ type: 'tool_use', id, name: 'write_file', input: input_so_far(args) })),
        stop_reason: 'max_tokens',
        usage: { input_tokens: 10, output_tokens: 64 },
      }),
    answer: () =>
      Response.json({ content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 2 } }),
  },
  {
    wire: 'openrouter, in one body',
    provider: 'openrouter',
    turn: (calls: ReadonlyArray<Call>) =>
      Response.json({ choices: [{ index: 0, message: chat_calls(calls), finish_reason: 'length' }], usage: CHAT_USAGE }),
    answer: () => Response.json({ choices: [{ index: 0, message: { content: 'done' }, finish_reason: 'stop' }], usage: CHAT_USAGE }),
  },
] as const

/** Make a call whose turns are `replies`, and say what `write_file` was run with. */
async function run(
  provider: string,
  replies: ReadonlyArray<Response>,
  options: Partial<GenerateOptions> = {},
): Promise<{ result: GenerateResult; ran: unknown[]; bodies: string[] }> {
  const ran: unknown[] = []
  const bodies: string[] = []
  const answer_next = async (_url: unknown, init?: RequestInit): Promise<Response> => {
    const reply = replies[bodies.length]
    bodies.push(typeof init?.body === 'string' ? init.body : '')
    if (reply === undefined) throw new Error('no reply left')
    return reply
  }
  const engine = create_engine({ providers: { [provider]: { api_key: 'sk-test', fetch: answer_next } } })
  const write_file: Tool = {
    name: 'write_file',
    description: 'Write a file, or an empty scratch file when no path is given',
    input_schema: z.object({ path: z.string().optional(), content: z.string().optional() }),
    execute: (input: unknown) => {
      ran.push(input)
      return 'written'
    },
  }
  const result = await engine.generate({
    model: `${provider}:m`,
    prompt: 'write notes.md',
    tools: [write_file],
    max_tokens: 64,
    ...options,
  })
  return { result, ran, bodies }
}

const PARTIAL = '{"path":"notes.md","content":"# Not'

const CUTS = [
  ['partway through its arguments', PARTIAL],
  ['before its first argument', ''],
] as const

describe.each([...STREAMS, ...BODIES])('a tool call cut off at the output limit on $wire', ({ provider, turn, answer }) => {
  it.each(CUTS)('ends the call with length and never runs when cut %s', async (_where, args) => {
    const { result, ran } = await run(provider, [turn([{ id: 'call_1', args }])])
    expect(ran).toStrictEqual([])
    expect(result.finish_reason).toBe('length')
    expect(result.tool_calls).toStrictEqual([])
    expect(result.usage.output_tokens).toBe(64)
  })

  it.each(CUTS)("is gone from the next turn under truncated_turn_policy 'continue' when cut %s", async (_where, args) => {
    const { result, ran, bodies } = await run(provider, [turn([{ id: 'call_1', args }]), answer()], {
      truncated_turn_policy: 'continue',
    })
    expect(ran).toStrictEqual([])
    expect(result.content).toBe('done')
    expect(result.steps[0]?.truncated).toBe(true)
    expect(bodies).toHaveLength(2)
    expect(bodies[1]).not.toContain('call_1')
  })

  it('leaves the call ahead of it to run', async () => {
    const whole = { id: 'call_1', args: '{"path":"notes.md"}' }
    const { result, ran, bodies } = await run(provider, [turn([whole, { id: 'call_2', args: PARTIAL }]), answer()])
    expect(ran).toStrictEqual([{ path: 'notes.md' }])
    expect(result.content).toBe('done')
    expect(bodies[1]).not.toContain('call_2')
  })
})

describe.each(STREAMS)('a call at the output limit on $wire', ({ provider, turn, answer }) => {
  it('runs when its arguments are whole', async () => {
    const { ran } = await run(provider, [turn([{ id: 'call_1', args: '{"path":"notes.md"}' }]), answer()])
    expect(ran).toStrictEqual([{ path: 'notes.md' }])
  })

  it.each(CUTS)('ends with an error for a consumer that saw it start, ahead of the step, when cut %s', async (_where, args) => {
    const chunks: StreamChunk[] = []
    await run(provider, [turn([{ id: 'call_1', args }])], {
      on_chunk: (chunk) => {
        chunks.push(chunk)
      },
    })
    const kinds = chunks.map((chunk) => chunk.kind).filter((kind) => kind !== 'tool_call_input_delta')
    expect(kinds).toStrictEqual(['tool_call_start', 'tool_call_end', 'tool_result', 'step_finish', 'finish'])
    expect(chunks.find((chunk) => chunk.kind === 'tool_result')).toStrictEqual({
      kind: 'tool_result',
      id: 'call_1',
      error: { message: "the turn reached its output limit before this call's input was whole, so it didn't run" },
      step_index: 0,
    })
  })
})

describe('a block that an anthropic stream never closed', () => {
  it.each(['tool_use', 'max_tokens'])('is read all the same on a turn that ended for %s', async (stop_reason) => {
    const open = { ...call_block({ id: 'call_1', args: '{"path":"notes.md"}' }), open: true as const }
    const { ran } = await run('anthropic', [messages_stream([open], stop_reason), STREAMS[0].answer()])
    expect(ran).toStrictEqual([{ path: 'notes.md' }])
  })

  it('is left out when the limit cut its input off', async () => {
    const open = { ...call_block({ id: 'call_1', args: PARTIAL }), open: true as const }
    const { result, ran } = await run('anthropic', [messages_stream([open], 'max_tokens')])
    expect(ran).toStrictEqual([])
    expect(result.finish_reason).toBe('length')
  })
})

describe('a server tool call cut off at the output limit on anthropic', () => {
  it('ends the call with length, and the text before it is kept', async () => {
    const reply = messages_stream(
      [
        { start: { type: 'text', text: '' }, deltas: [{ type: 'text_delta', text: 'Let me look.' }] },
        {
          start: { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: {} },
          deltas: [{ type: 'input_json_delta', partial_json: '{"query":"wea' }],
        },
      ],
      'max_tokens',
    )
    const { result } = await run('anthropic', [reply])
    expect(result.finish_reason).toBe('length')
    expect(result.content).toBe('Let me look.')
  })
})
