/**
 * Colocated unit tests for tool_loop.ts.
 *
 * These exercise the loop with a mock invoke_once seam so the behavior is
 * testable without the `ai` SDK. Integration behavior (SDK call path, retry,
 * streaming) lives in generate.test.ts.
 */

import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { TrajectoryLogger } from '#core'
import { to_json_schema, type ToolSchema } from '#schema'
import {
  run_tool_loop,
  type InvokeOnce,
  type RawToolCall,
  type ToolLoopConfig,
} from '../tool_loop.js'
import type {
  AssistantContentPart,
  CapturePayload,
  Engine,
  Message,
  StreamChunk,
  Tool,
  TurnResult,
  UsageTotals,
} from '../types.js'
import { tool_error, tool_approval_denied_error, aborted_error } from '../errors.js'
import { create_engine } from '../create_engine.js'
import { create_pricing_missing_dedup } from '../trajectory.js'
import { decompose_total_cost } from '../pricing.js'
import { to_chat_messages } from '../providers/openai_compatible_native.js'
import { build_ollama_chat_body } from '../providers/ollama_native.js'
// The engine zone may not import testing, since testing imports the engine;
// a test may, since nothing in the engine imports a test.
// fallow-ignore-next-line boundary-violation
import { assert_prefix_stable, make_loop_engine } from '#testing'

const zero_usage: UsageTotals = { input_tokens: 0, output_tokens: 0 }

function recording_trajectory(): {
  trajectory: TrajectoryLogger
  events: Array<Record<string, unknown>>
} {
  const events: Array<Record<string, unknown>> = []
  let id = 0
  const trajectory: TrajectoryLogger = {
    record: (e) => {
      events.push(e)
    },
    start_span: (name, meta) => {
      id += 1
      events.push({ kind: 'span_start', name, ...meta })
      return `s${id}`
    },
    end_span: (span_id, meta) => {
      events.push({ kind: 'span_end', span_id, ...meta })
    },
  }
  return { trajectory, events }
}

function make_invoke_once(results: ReadonlyArray<Partial<TurnResult>>): InvokeOnce {
  let call = 0
  return async (): Promise<TurnResult> => {
    const r = results[call]
    call += 1
    if (r === undefined) throw new Error(`invoke_once called ${call} times but only ${results.length} results supplied`)
    return {
      text: r.text ?? '',
      tool_calls: r.tool_calls ?? [],
      finish_reason: r.finish_reason ?? 'stop',
      usage: r.usage ?? zero_usage,
      ...(r.content !== undefined ? { content: r.content } : {}),
      ...(r.reported_cost_usd !== undefined ? { reported_cost_usd: r.reported_cost_usd } : {}),
    }
  }
}

function make_tool(overrides: Partial<Tool> = {}): Tool {
  const execute = overrides.execute ?? ((): string => 'ok')
  return {
    name: overrides.name ?? 'echo',
    description: overrides.description ?? 'echo tool',
    input_schema: overrides.input_schema ?? z.object({ value: z.string() }),
    execute,
    ...(overrides.needs_approval !== undefined ? { needs_approval: overrides.needs_approval } : {}),
    ...(overrides.ends_turn !== undefined ? { ends_turn: overrides.ends_turn } : {}),
    ...(overrides.read_only !== undefined ? { read_only: overrides.read_only } : {}),
  }
}

function pricing_dedup_stub(): ReturnType<typeof create_pricing_missing_dedup> {
  return create_pricing_missing_dedup(undefined)
}

type BaseOverrides = Partial<Omit<ToolLoopConfig, 'invoke_once'>> & {
  invoke: ReadonlyArray<Partial<TurnResult>>
}
function base_config(overrides: BaseOverrides): ToolLoopConfig {
  const { invoke, ...rest } = overrides
  return {
    invoke_once: make_invoke_once(invoke),
    messages: [{ role: 'user', content: 'go' }],
    tools: [],
    max_steps: 10,
    step_index_start: 0,
    tool_error_policy: 'feed_back',
    abort: new AbortController().signal,
    on_tool_approval: undefined,
    trajectory: undefined,
    stream: false,
    dispatch_chunk: undefined,
    provider: 'anthropic',
    model_id: 'claude-opus-4-7',
    resolve_pricing: () => undefined,
    pricing_dedup: pricing_dedup_stub(),
    ...rest,
  }
}
const call = (id: string, name: string, input: unknown): RawToolCall => ({ id, name, input })
function named_thrown(): void {} // module-scoped so its String() form is stable and lint-clean
const tool_message = (messages: Message[]): Message | undefined =>
  messages.find((m) => m.role === 'tool')

describe('run_tool_loop', () => {
  it('resolves a plain completion in one step', async () => {
    const invoke = make_invoke_once([
      { text: 'hello', finish_reason: 'stop', usage: { input_tokens: 5, output_tokens: 3 } },
    ])
    const messages: Message[] = [{ role: 'user', content: 'hi' }]
  
    const result = await run_tool_loop({
      invoke_once: invoke,
      messages,
      tools: [],
      max_steps: 10,
      step_index_start: 0,
      tool_error_policy: 'feed_back',
      abort: new AbortController().signal,
      on_tool_approval: undefined,
      trajectory: undefined,
      stream: false,
      dispatch_chunk: undefined,
      provider: 'anthropic',
      model_id: 'claude-opus-4-7',
      resolve_pricing: () => undefined,
      pricing_dedup: pricing_dedup_stub(),
    })
    expect(result.text).toBe('hello')
    expect(result.steps).toHaveLength(1)
    expect(result.finish_reason).toBe('stop')
    expect(result.tool_calls).toEqual([])
  })

  it('executes a tool call and feeds the result back', async () => {
    const tc: RawToolCall = { id: 'c1', name: 'echo', input: { value: 'hi' } }
    const invoke = make_invoke_once([
      { tool_calls: [tc], finish_reason: 'tool_calls', usage: { input_tokens: 10, output_tokens: 2 } },
      { text: 'done', finish_reason: 'stop', usage: { input_tokens: 15, output_tokens: 4 } },
    ])
    const messages: Message[] = [{ role: 'user', content: 'use echo' }]
    const tool = make_tool({
      name: 'echo',
      execute: (input: unknown) => `echoed: ${(input as { value: string }).value}`,
    })
  
    const result = await run_tool_loop({
      invoke_once: invoke,
      messages,
      tools: [tool],
      max_steps: 10,
      step_index_start: 0,
      tool_error_policy: 'feed_back',
      abort: new AbortController().signal,
      on_tool_approval: undefined,
      trajectory: undefined,
      stream: false,
      dispatch_chunk: undefined,
      provider: 'anthropic',
      model_id: 'claude-opus-4-7',
      resolve_pricing: () => undefined,
      pricing_dedup: pricing_dedup_stub(),
    })
  
    expect(result.steps).toHaveLength(2)
    expect(result.tool_calls).toHaveLength(1)
    expect(result.tool_calls[0]?.output).toBe('echoed: hi')
    expect(result.text).toBe('done')
  })

  it('records a tool_result event carrying the output on success', async () => {
    const tc: RawToolCall = { id: 'c1', name: 'echo', input: { value: 'hi' } }
    const invoke = make_invoke_once([
      { tool_calls: [tc], finish_reason: 'tool_calls' },
      { text: 'done', finish_reason: 'stop' },
    ])
    const tool = make_tool({
      name: 'echo',
      execute: (input: unknown) => `echoed: ${(input as { value: string }).value}`,
    })
    const { trajectory, events } = recording_trajectory()

    await run_tool_loop({
      invoke_once: invoke,
      messages: [{ role: 'user', content: 'use echo' }],
      tools: [tool],
      max_steps: 10,
      step_index_start: 0,
      tool_error_policy: 'feed_back',
      abort: new AbortController().signal,
      on_tool_approval: undefined,
      trajectory,
      stream: false,
      dispatch_chunk: undefined,
      provider: 'anthropic',
      model_id: 'claude-opus-4-7',
      resolve_pricing: () => undefined,
      pricing_dedup: pricing_dedup_stub(),
    })

    const result_event = events.find((e) => e['kind'] === 'tool_result')
    expect(result_event).toBeDefined()
    expect(result_event?.['tool_call_id']).toBe('c1')
    expect(result_event?.['output']).toBe('echoed: hi')
    expect(result_event?.['error']).toBeUndefined()
  })

  it('records a tool_result event carrying the error on a failed tool (feed_back)', async () => {
    const tc: RawToolCall = { id: 'c1', name: 'echo', input: { value: 'hi' } }
    const invoke = make_invoke_once([
      { tool_calls: [tc], finish_reason: 'tool_calls' },
      { text: 'recovered', finish_reason: 'stop' },
    ])
    const tool = make_tool({
      name: 'echo',
      execute: () => {
        throw new Error('kaboom')
      },
    })
    const { trajectory, events } = recording_trajectory()

    await run_tool_loop({
      invoke_once: invoke,
      messages: [{ role: 'user', content: 'use echo' }],
      tools: [tool],
      max_steps: 10,
      step_index_start: 0,
      tool_error_policy: 'feed_back',
      abort: new AbortController().signal,
      on_tool_approval: undefined,
      trajectory,
      stream: false,
      dispatch_chunk: undefined,
      provider: 'anthropic',
      model_id: 'claude-opus-4-7',
      resolve_pricing: () => undefined,
      pricing_dedup: pricing_dedup_stub(),
    })

    const result_event = events.find((e) => e['kind'] === 'tool_result')
    expect(result_event).toBeDefined()
    expect(result_event?.['error']).toEqual({ message: 'kaboom' })
  })

  it('feeds invalid tool input back as an error result without calling execute', async () => {
    const exec_spy = vi.fn()
    const bad: RawToolCall = { id: 'c1', name: 'echo', input: { missing: true } }
    const invoke = make_invoke_once([
      { tool_calls: [bad], finish_reason: 'tool_calls' },
      { text: 'done', finish_reason: 'stop' },
    ])
    const tool = make_tool({ name: 'echo', execute: exec_spy })
  
    const result = await run_tool_loop({
      invoke_once: invoke,
      messages: [{ role: 'user', content: 'x' }],
      tools: [tool],
      max_steps: 10,
      step_index_start: 0,
      tool_error_policy: 'feed_back',
      abort: new AbortController().signal,
      on_tool_approval: undefined,
      trajectory: undefined,
      stream: false,
      dispatch_chunk: undefined,
      provider: 'anthropic',
      model_id: 'claude-opus-4-7',
      resolve_pricing: () => undefined,
      pricing_dedup: pricing_dedup_stub(),
    })
  
    expect(exec_spy).not.toHaveBeenCalled()
    expect(result.tool_calls[0]?.error?.message).toMatch(/invalid tool input/)
  })

  it('feeds tool execute error back under feed_back policy', async () => {
    const tc: RawToolCall = { id: 'c1', name: 'boom', input: { value: 'x' } }
    const invoke = make_invoke_once([
      { tool_calls: [tc], finish_reason: 'tool_calls' },
      { text: 'done', finish_reason: 'stop' },
    ])
    const tool = make_tool({
      name: 'boom',
      execute: () => {
        throw new Error('kaboom')
      },
    })
    const result = await run_tool_loop({
      invoke_once: invoke,
      messages: [{ role: 'user', content: 'x' }],
      tools: [tool],
      max_steps: 10,
      step_index_start: 0,
      tool_error_policy: 'feed_back',
      abort: new AbortController().signal,
      on_tool_approval: undefined,
      trajectory: undefined,
      stream: false,
      dispatch_chunk: undefined,
      provider: 'anthropic',
      model_id: 'claude-opus-4-7',
      resolve_pricing: () => undefined,
      pricing_dedup: pricing_dedup_stub(),
    })
    expect(result.tool_calls[0]?.error?.message).toBe('kaboom')
    expect(result.text).toBe('done')
  })

  it('throws tool_error under throw policy when execute throws', async () => {
    const tc: RawToolCall = { id: 'c1', name: 'boom', input: { value: 'x' } }
    const invoke = make_invoke_once([
      { tool_calls: [tc], finish_reason: 'tool_calls' },
    ])
    const tool = make_tool({
      name: 'boom',
      execute: () => {
        throw new Error('kaboom')
      },
    })
    await expect(
      run_tool_loop({
        invoke_once: invoke,
        messages: [{ role: 'user', content: 'x' }],
        tools: [tool],
        max_steps: 10,
        step_index_start: 0,
        tool_error_policy: 'throw',
        abort: new AbortController().signal,
        on_tool_approval: undefined,
        trajectory: undefined,
        stream: false,
        dispatch_chunk: undefined,
        provider: 'anthropic',
        model_id: 'claude-opus-4-7',
        resolve_pricing: () => undefined,
        pricing_dedup: pricing_dedup_stub(),
      }),
    ).rejects.toBeInstanceOf(tool_error)
  })

  it('caps at max_steps and marks attempted-but-unexecuted tool calls', async () => {
    const invoke = make_invoke_once([
      {
        tool_calls: [{ id: 'c1', name: 'echo', input: { value: 'a' } }],
        finish_reason: 'tool_calls',
      },
      {
        tool_calls: [{ id: 'c2', name: 'echo', input: { value: 'b' } }],
        finish_reason: 'tool_calls',
      },
      {
        tool_calls: [{ id: 'c3', name: 'echo', input: { value: 'c' } }],
        finish_reason: 'tool_calls',
      },
    ])
    const tool = make_tool({
      name: 'echo',
      execute: (input: unknown) => (input as { value: string }).value,
    })
  
    const result = await run_tool_loop({
      invoke_once: invoke,
      messages: [{ role: 'user', content: 'go' }],
      tools: [tool],
      max_steps: 3,
      step_index_start: 0,
      tool_error_policy: 'feed_back',
      abort: new AbortController().signal,
      on_tool_approval: undefined,
      trajectory: undefined,
      stream: false,
      dispatch_chunk: undefined,
      provider: 'anthropic',
      model_id: 'claude-opus-4-7',
      resolve_pricing: () => undefined,
      pricing_dedup: pricing_dedup_stub(),
    })
  
    expect(result.finish_reason).toBe('max_steps')
    expect(result.max_steps_reached).toBe(true)
    const last_call = result.tool_calls.at(-1)
    expect(last_call?.error?.message).toBe('max_steps_exceeded_before_execution')
  })

  it('fails closed when needs_approval is truthy without on_tool_approval', async () => {
    const tc: RawToolCall = { id: 'c1', name: 'danger', input: { value: 'x' } }
    const invoke = make_invoke_once([
      { tool_calls: [tc], finish_reason: 'tool_calls' },
    ])
    const tool = make_tool({
      name: 'danger',
      needs_approval: true,
    })
  
    await expect(
      run_tool_loop({
        invoke_once: invoke,
        messages: [{ role: 'user', content: 'x' }],
        tools: [tool],
        max_steps: 10,
        step_index_start: 0,
        tool_error_policy: 'feed_back',
        abort: new AbortController().signal,
        on_tool_approval: undefined,
        trajectory: undefined,
        stream: false,
        dispatch_chunk: undefined,
        provider: 'anthropic',
        model_id: 'claude-opus-4-7',
        resolve_pricing: () => undefined,
        pricing_dedup: pricing_dedup_stub(),
      }),
    ).rejects.toBeInstanceOf(tool_approval_denied_error)
  })

  it('rejects with aborted_error when abort fires during approval wait', async () => {
    const controller = new AbortController()
    const tc: RawToolCall = { id: 'c1', name: 'danger', input: { value: 'x' } }
    const invoke = make_invoke_once([
      { tool_calls: [tc], finish_reason: 'tool_calls' },
    ])
    const tool = make_tool({ name: 'danger', needs_approval: true })
  
    const promise = run_tool_loop({
      invoke_once: invoke,
      messages: [{ role: 'user', content: 'x' }],
      tools: [tool],
      max_steps: 10,
      step_index_start: 0,
      tool_error_policy: 'feed_back',
      abort: controller.signal,
      on_tool_approval: () => new Promise(() => {}),
      trajectory: undefined,
      stream: false,
      dispatch_chunk: undefined,
      provider: 'anthropic',
      model_id: 'claude-opus-4-7',
      resolve_pricing: () => undefined,
      pricing_dedup: pricing_dedup_stub(),
    })
    setTimeout(() => controller.abort(new Error('user abort')), 20)
    await expect(promise).rejects.toBeInstanceOf(aborted_error)
  })

  it('feeds denial back when approval is rejected under feed_back', async () => {
    const tc: RawToolCall = { id: 'c1', name: 'danger', input: { value: 'x' } }
    const invoke = make_invoke_once([
      { tool_calls: [tc], finish_reason: 'tool_calls' },
      { text: 'ok', finish_reason: 'stop' },
    ])
    const tool = make_tool({ name: 'danger', needs_approval: true })
  
    const result = await run_tool_loop({
      invoke_once: invoke,
      messages: [{ role: 'user', content: 'x' }],
      tools: [tool],
      max_steps: 10,
      step_index_start: 0,
      tool_error_policy: 'feed_back',
      abort: new AbortController().signal,
      on_tool_approval: () => false,
      trajectory: undefined,
      stream: false,
      dispatch_chunk: undefined,
      provider: 'anthropic',
      model_id: 'claude-opus-4-7',
      resolve_pricing: () => undefined,
      pricing_dedup: pricing_dedup_stub(),
    })
    expect(result.tool_calls[0]?.error?.message).toBe('tool_approval_denied')
    expect(result.text).toBe('ok')
  })

  it('feeds unknown tool name back under feed_back; throws under throw', async () => {
    const tc: RawToolCall = { id: 'c1', name: 'missing', input: {} }
    {
      const invoke = make_invoke_once([
        { tool_calls: [tc], finish_reason: 'tool_calls' },
        { text: 'ok', finish_reason: 'stop' },
      ])
      const result = await run_tool_loop({
        invoke_once: invoke,
        messages: [{ role: 'user', content: 'x' }],
        tools: [],
        max_steps: 10,
        step_index_start: 0,
        tool_error_policy: 'feed_back',
        abort: new AbortController().signal,
        on_tool_approval: undefined,
        trajectory: undefined,
        stream: false,
        dispatch_chunk: undefined,
        provider: 'anthropic',
        model_id: 'claude-opus-4-7',
        resolve_pricing: () => undefined,
        pricing_dedup: pricing_dedup_stub(),
      })
      expect(result.tool_calls[0]?.error?.message).toMatch(/unknown tool/)
    }
    {
      const invoke = make_invoke_once([
        { tool_calls: [tc], finish_reason: 'tool_calls' },
      ])
      await expect(
        run_tool_loop({
          invoke_once: invoke,
          messages: [{ role: 'user', content: 'x' }],
          tools: [],
          max_steps: 10,
          step_index_start: 0,
          tool_error_policy: 'throw',
          abort: new AbortController().signal,
          on_tool_approval: undefined,
          trajectory: undefined,
          stream: false,
          dispatch_chunk: undefined,
          provider: 'anthropic',
          model_id: 'claude-opus-4-7',
          resolve_pricing: () => undefined,
          pricing_dedup: pricing_dedup_stub(),
        }),
      ).rejects.toBeInstanceOf(tool_error)
    }
  })

  it('executes multiple tool calls in a single turn sequentially and records order', async () => {
    const order: string[] = []
    const tool_a = make_tool({
      name: 'a',
      execute: async (input: unknown) => {
        order.push(`a-${(input as { value: string }).value}`)
        return 'A'
      },
    })
    const tool_b = make_tool({
      name: 'b',
      execute: async (input: unknown) => {
        order.push(`b-${(input as { value: string }).value}`)
        return 'B'
      },
    })
    const invoke = make_invoke_once([
      {
        tool_calls: [
          { id: 'c1', name: 'a', input: { value: '1' } },
          { id: 'c2', name: 'b', input: { value: '2' } },
        ],
        finish_reason: 'tool_calls',
      },
      { text: 'ok', finish_reason: 'stop' },
    ])
    const result = await run_tool_loop({
      invoke_once: invoke,
      messages: [{ role: 'user', content: 'x' }],
      tools: [tool_a, tool_b],
      max_steps: 10,
      step_index_start: 0,
      tool_error_policy: 'feed_back',
      abort: new AbortController().signal,
      on_tool_approval: undefined,
      trajectory: undefined,
      stream: false,
      dispatch_chunk: undefined,
      provider: 'anthropic',
      model_id: 'claude-opus-4-7',
      resolve_pricing: () => undefined,
      pricing_dedup: pricing_dedup_stub(),
    })
    expect(order).toEqual(['a-1', 'b-2'])
    expect(result.tool_calls.map((c) => c.id)).toEqual(['c1', 'c2'])
  })
})

describe('run_tool_loop detail', () => {
  it('records output, feed message, dispatch chunk, and trajectory events on success', async () => {
    const chunks: StreamChunk[] = []
    const { trajectory, events } = recording_trajectory()
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    const tool = make_tool({ name: 'echo', execute: () => ({ result: 42 }) })
    const out = await run_tool_loop(
      base_config({
        invoke: [{ tool_calls: [call('c1', 'echo', { value: 'x' })], finish_reason: 'tool_calls' }, { text: 'done' }],
        tools: [tool],
        messages,
        trajectory,
        dispatch_chunk: async (c) => {
          chunks.push(c)
        },
      }),
    )
    expect(out.tool_calls[0]).toMatchObject({
      id: 'c1',
      name: 'echo',
      input: { value: 'x' },
      output: { result: 42 },
    })
    expect(out.tool_calls[0]?.error).toBeUndefined()
    // The tool-result message serializes the object output as JSON.
    expect(tool_message(messages)).toMatchObject({
      role: 'tool',
      tool_call_id: 'c1',
      name: 'echo',
      content: JSON.stringify({ result: 42 }),
    })
    // The dispatched chunk carries the structured output and step index.
    expect(chunks.find((c) => c.kind === 'tool_result')).toMatchObject({
      kind: 'tool_result',
      id: 'c1',
      step_index: 0,
      output: { result: 42 },
    })
    const call_event = events.find((e) => e['kind'] === 'tool_call')
    expect(call_event).toMatchObject({ tool_call_id: 'c1', name: 'echo', input: { value: 'x' } })
  })

  it('builds an assistant message with text + tool_call parts, and plain text when no calls', async () => {
    const with_calls: Message[] = [{ role: 'user', content: 'go' }]
    await run_tool_loop(
      base_config({
        invoke: [{ text: 'thinking', tool_calls: [call('c1', 'echo', { value: 'x' })], finish_reason: 'tool_calls' }, { text: 'done' }],
        tools: [make_tool({ name: 'echo' })],
        messages: with_calls,
      }),
    )
    const assistant = with_calls.find((m) => m.role === 'assistant')
    expect(Array.isArray(assistant?.content)).toBe(true)
    expect(assistant?.content).toEqual([
      { type: 'text', text: 'thinking' },
      { type: 'tool_call', id: 'c1', name: 'echo', input: { value: 'x' } },
    ])

    const plain: Message[] = [{ role: 'user', content: 'go' }]
    await run_tool_loop(base_config({ invoke: [{ text: 'just text' }], messages: plain }))
    expect(plain.find((m) => m.role === 'assistant')).toEqual({ role: 'assistant', content: 'just text' })
  })

  it('feeds back an unknown tool with the exact message and skips when none match', async () => {
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    const out = await run_tool_loop(
      base_config({
        invoke: [{ tool_calls: [call('c1', 'missing', {})], finish_reason: 'tool_calls' }, { text: 'done' }],
        tools: [make_tool({ name: 'echo' })],
        messages,
      }),
    )
    expect(out.tool_calls[0]?.error?.message).toBe("unknown tool 'missing'")
    expect(tool_message(messages)?.content).toBe(JSON.stringify({ error: "unknown tool 'missing'" }))
  })

  it('feeds back invalid input without calling execute', async () => {
    let executed = false
    const tool = make_tool({
      name: 'echo',
      input_schema: z.object({ value: z.string() }),
      execute: () => {
        executed = true
        return 'ok'
      },
    })
    const out = await run_tool_loop(
      base_config({
        invoke: [{ tool_calls: [call('c1', 'echo', { value: 123 })], finish_reason: 'tool_calls' }, { text: 'done' }],
        tools: [tool],
      }),
    )
    expect(executed).toBe(false)
    expect(out.tool_calls[0]?.error?.message).toMatch(/^invalid tool input: /)
  })

  it('serializes a thrown Error, string, and non-serializable value as the error message', async () => {
    const make = (execute: Tool['execute']): BaseOverrides => ({
      invoke: [{ tool_calls: [call('c1', 'boom', {})], finish_reason: 'tool_calls' }, { text: 'done' }],
      tools: [make_tool({ name: 'boom', input_schema: z.object({}), execute })],
    })
    const err_msg = async (execute: Tool['execute']): Promise<string | undefined> =>
      (await run_tool_loop(base_config(make(execute)))).tool_calls[0]?.error?.message

    expect(await err_msg(() => {
      throw new Error('kaboom')
    })).toBe('kaboom')
    expect(await err_msg(() => {
      throw 'string failure'
    })).toBe('string failure')
    const circular: Record<string, unknown> = {}
    circular['self'] = circular
    expect(await err_msg(() => {
      throw circular
    })).toBe('[object Object]') // JSON.stringify throws -> String() fallback
  })

  it('records a tool that throws undefined or rejects bare as a failure, not a success', async () => {
    const run = (
      execute: Tool['execute'],
      tool_error_policy: ToolLoopConfig['tool_error_policy'] = 'feed_back',
    ): ReturnType<typeof run_tool_loop> =>
      run_tool_loop(
        base_config({
          invoke: [{ tool_calls: [call('c1', 'boom', {})], finish_reason: 'tool_calls' }, { text: 'done' }],
          tools: [make_tool({ name: 'boom', input_schema: z.object({}), execute })],
          tool_error_policy,
        }),
      )

    const thrown = await run(() => {
      throw undefined
    })
    expect(thrown.tool_calls[0]?.error).toEqual({ message: 'undefined' })
    expect(thrown.tool_calls[0]).not.toHaveProperty('output')

    const rejected = await run(() => Promise.reject())
    expect(rejected.tool_calls[0]?.error).toEqual({ message: 'undefined' })

    await expect(
      run(() => {
        throw undefined
      }, 'throw'),
    ).rejects.toBeInstanceOf(tool_error)
  })

  it('wraps a thrown tool error under throw policy with tool metadata', async () => {
    let caught: unknown
    try {
      await run_tool_loop(
        base_config({
          invoke: [{ tool_calls: [call('c1', 'boom', {})], finish_reason: 'tool_calls' }],
          tools: [
            make_tool({
              name: 'boom',
              input_schema: z.object({}),
              execute: () => {
                throw new Error('inner')
              },
            }),
          ],
          tool_error_policy: 'throw',
        }),
      )
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(tool_error)
    expect((caught as tool_error).message).toBe("tool 'boom' failed: inner")
    expect((caught as tool_error).tool_name).toBe('boom')
    expect((caught as tool_error).tool_call_id).toBe('c1')
  })

  it('consults a needs_approval predicate with the parsed input and runs once granted', async () => {
    let seen_input: unknown
    const tool = make_tool({
      name: 'echo',
      needs_approval: (input: unknown) => {
        seen_input = input
        return true
      },
      execute: () => 'ran',
    })
    const out = await run_tool_loop(
      base_config({
        invoke: [{ tool_calls: [call('c1', 'echo', { value: 'x' })], finish_reason: 'tool_calls' }, { text: 'done' }],
        tools: [tool],
        on_tool_approval: () => true,
      }),
    )
    expect(seen_input).toEqual({ value: 'x' })
    expect(out.tool_calls[0]?.output).toBe('ran')
  })

  it('feeds back denial with the canonical message under feed_back', async () => {
    const out = await run_tool_loop(
      base_config({
        invoke: [{ tool_calls: [call('c1', 'echo', { value: 'x' })], finish_reason: 'tool_calls' }, { text: 'done' }],
        tools: [make_tool({ name: 'echo', needs_approval: true })],
        on_tool_approval: () => false,
      }),
    )
    expect(out.tool_calls[0]?.error?.message).toBe('tool_approval_denied')
  })

  it('marks unexecuted tool calls when the next step would exceed max_steps', async () => {
    const out = await run_tool_loop(
      base_config({
        invoke: [{ tool_calls: [call('c1', 'echo', { value: 'x' })], finish_reason: 'tool_calls' }],
        tools: [make_tool({ name: 'echo' })],
        max_steps: 1,
      }),
    )
    expect(out.max_steps_reached).toBe(true)
    expect(out.finish_reason).toBe('max_steps')
    expect(out.tool_calls[0]?.error?.message).toBe('max_steps_exceeded_before_execution')
  })

  it('throws aborted_error carrying the step index when aborted before a turn', async () => {
    const controller = new AbortController()
    controller.abort('stop')
    let err: unknown
    try {
      await run_tool_loop(base_config({ invoke: [{ text: 'x' }], abort: controller.signal, step_index_start: 2 }))
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(aborted_error)
    expect((err as aborted_error).step_index).toBe(2)
  })

  it('throws aborted_error carrying the in-flight tool call when aborted mid-turn', async () => {
    const controller = new AbortController()
    const invoke: InvokeOnce = async () => {
      controller.abort('stop') // aborts after the loop-top check, before the per-call check
      return { text: '', tool_calls: [call('c1', 'echo', { value: 'x' })], finish_reason: 'tool_calls', usage: zero_usage }
    }
    let err: unknown
    try {
      await run_tool_loop({
        ...base_config({ invoke: [{}] }),
        invoke_once: invoke,
        tools: [make_tool({ name: 'echo' })],
        abort: controller.signal,
      })
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(aborted_error)
    expect((err as aborted_error).tool_call_in_flight).toEqual({ id: 'c1', name: 'echo' })
  })

  it('serializes a thrown value with no JSON form via String()', async () => {
    // A function JSON.stringify-es to undefined, exercising the `?? String(err)`
    // fallback (not the catch, which is for values that throw on stringify).
    const out = await run_tool_loop(
      base_config({
        invoke: [{ tool_calls: [call('c1', 'boom', {})], finish_reason: 'tool_calls' }, { text: 'done' }],
        tools: [
          make_tool({
            name: 'boom',
            input_schema: z.object({}),
            execute: () => {
              throw named_thrown
            },
          }),
        ],
      }),
    )
    expect(out.tool_calls[0]?.error?.message).toContain('named_thrown')
  })

  it('records approval requested then granted', async () => {
    const { trajectory, events } = recording_trajectory()
    const out = await run_tool_loop(
      base_config({
        invoke: [{ tool_calls: [call('c1', 'echo', { value: 'x' })], finish_reason: 'tool_calls' }, { text: 'done' }],
        tools: [make_tool({ name: 'echo', needs_approval: true, execute: () => 'ran' })],
        on_tool_approval: () => true,
        trajectory,
      }),
    )
    expect(out.tool_calls[0]?.output).toBe('ran')
    expect(events.find((e) => e['kind'] === 'tool_approval_requested')).toMatchObject({
      tool_name: 'echo',
      step_index: 0,
      tool_call_id: 'c1',
    })
    expect(events.find((e) => e['kind'] === 'tool_approval_granted')).toMatchObject({
      tool_name: 'echo',
      tool_call_id: 'c1',
    })
  })

  it('records a denial event when approval is refused', async () => {
    const { trajectory, events } = recording_trajectory()
    await run_tool_loop(
      base_config({
        invoke: [{ tool_calls: [call('c1', 'echo', { value: 'x' })], finish_reason: 'tool_calls' }, { text: 'done' }],
        tools: [make_tool({ name: 'echo', needs_approval: true })],
        on_tool_approval: () => false,
        trajectory,
      }),
    )
    expect(events.find((e) => e['kind'] === 'tool_approval_denied')).toMatchObject({
      tool_name: 'echo',
      tool_call_id: 'c1',
    })
  })

  it('fails closed with a descriptive error and denial record when no handler is set', async () => {
    const { trajectory, events } = recording_trajectory()
    let err: unknown
    try {
      await run_tool_loop(
        base_config({
          invoke: [{ tool_calls: [call('c1', 'echo', { value: 'x' })], finish_reason: 'tool_calls' }],
          tools: [make_tool({ name: 'echo', needs_approval: true })],
          on_tool_approval: undefined,
          trajectory,
        }),
      )
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(tool_approval_denied_error)
    expect((err as tool_approval_denied_error).message).toBe(
      "tool approval required for 'echo': pass an on_tool_approval handler to generate(), or clear needs_approval on the tool",
    )
    expect((err as tool_approval_denied_error).tool_name).toBe('echo')
    expect(events.find((e) => e['kind'] === 'tool_approval_denied')).toBeDefined()
  })

  it('propagates a non-Error thrown by the approval handler as an Error', async () => {
    let err: unknown
    try {
      await run_tool_loop(
        base_config({
          invoke: [{ tool_calls: [call('c1', 'echo', { value: 'x' })], finish_reason: 'tool_calls' }],
          tools: [make_tool({ name: 'echo', needs_approval: true })],
          // Async rejection routes through the promise's reject handler, which
          // wraps a non-Error into an Error.
          on_tool_approval: () => Promise.reject('approval-boom'),
        }),
      )
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toBe('approval-boom')
  })

  it('records tool_call/tool_result events and a chunk for an unknown tool (feed_back)', async () => {
    const { trajectory, events } = recording_trajectory()
    const chunks: StreamChunk[] = []
    await run_tool_loop(
      base_config({
        invoke: [{ tool_calls: [call('c1', 'missing', { a: 1 })], finish_reason: 'tool_calls' }, { text: 'done' }],
        tools: [make_tool({ name: 'echo' })],
        trajectory,
        dispatch_chunk: async (c) => {
          chunks.push(c)
        },
      }),
    )
    const msg = { message: "unknown tool 'missing'" }
    expect(events.find((e) => e['kind'] === 'tool_call')).toMatchObject({
      step_index: 0,
      name: 'missing',
      tool_call_id: 'c1',
      input: { a: 1 },
      error: msg,
    })
    expect(events.find((e) => e['kind'] === 'tool_result')).toMatchObject({ tool_call_id: 'c1', error: msg })
    expect(chunks.find((c) => c.kind === 'tool_result')).toMatchObject({ id: 'c1', step_index: 0, error: msg })
  })

  it('records the failure detail and chunk for a tool that throws (feed_back)', async () => {
    const { trajectory, events } = recording_trajectory()
    const chunks: StreamChunk[] = []
    const out = await run_tool_loop(
      base_config({
        invoke: [{ tool_calls: [call('c1', 'boom', {})], finish_reason: 'tool_calls' }, { text: 'done' }],
        tools: [
          make_tool({
            name: 'boom',
            input_schema: z.object({}),
            execute: () => {
              throw new Error('exploded')
            },
          }),
        ],
        trajectory,
        dispatch_chunk: async (c) => {
          chunks.push(c)
        },
      }),
    )
    expect(out.tool_calls[0]?.error?.message).toBe('exploded')
    expect(events.find((e) => e['kind'] === 'tool_call')).toMatchObject({
      name: 'boom',
      tool_call_id: 'c1',
      error: { message: 'exploded' },
    })
    expect(events.find((e) => e['kind'] === 'tool_result')).toMatchObject({
      tool_call_id: 'c1',
      error: { message: 'exploded' },
    })
    expect(chunks.find((c) => c.kind === 'tool_result')).toMatchObject({ id: 'c1', error: { message: 'exploded' } })
  })

  it('throws tool_approval_denied_error with the canonical message under throw policy', async () => {
    let err: unknown
    try {
      await run_tool_loop(
        base_config({
          invoke: [{ tool_calls: [call('c1', 'echo', { value: 'x' })], finish_reason: 'tool_calls' }],
          tools: [make_tool({ name: 'echo', needs_approval: true })],
          on_tool_approval: () => false,
          tool_error_policy: 'throw',
        }),
      )
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(tool_approval_denied_error)
    expect((err as tool_approval_denied_error).message).toBe("tool 'echo' approval denied")
    expect((err as tool_approval_denied_error).tool_call_id).toBe('c1')
  })

  it('throws tool_error with metadata for an unknown tool under throw policy', async () => {
    let err: unknown
    try {
      await run_tool_loop(
        base_config({
          invoke: [{ tool_calls: [call('c1', 'missing', {})], finish_reason: 'tool_calls' }],
          tools: [make_tool({ name: 'echo' })],
          tool_error_policy: 'throw',
        }),
      )
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(tool_error)
    expect((err as tool_error).message).toBe("unknown tool 'missing'")
    expect((err as tool_error).tool_name).toBe('missing')
    expect((err as tool_error).tool_call_id).toBe('c1')
  })

  it('records tool_call/tool_result events and a chunk for invalid input (feed_back)', async () => {
    const { trajectory, events } = recording_trajectory()
    const chunks: StreamChunk[] = []
    await run_tool_loop(
      base_config({
        invoke: [{ tool_calls: [call('c1', 'echo', { value: 123 })], finish_reason: 'tool_calls' }, { text: 'done' }],
        tools: [make_tool({ name: 'echo', input_schema: z.object({ value: z.string() }) })],
        trajectory,
        dispatch_chunk: async (c) => {
          chunks.push(c)
        },
      }),
    )
    const tc = events.find((e) => e['kind'] === 'tool_call')
    expect(tc).toMatchObject({ name: 'echo', tool_call_id: 'c1', input: { value: 123 } })
    expect(String((tc as { error?: { message?: string } })?.error?.message)).toMatch(/^invalid tool input: /)
    expect(events.find((e) => e['kind'] === 'tool_result')?.['tool_call_id']).toBe('c1')
    expect(chunks.find((c) => c.kind === 'tool_result')?.id).toBe('c1')
  })

  it('records tool_call/tool_result events and a chunk for a denied tool (feed_back)', async () => {
    const { trajectory, events } = recording_trajectory()
    const chunks: StreamChunk[] = []
    await run_tool_loop(
      base_config({
        invoke: [{ tool_calls: [call('c1', 'echo', { value: 'x' })], finish_reason: 'tool_calls' }, { text: 'done' }],
        tools: [make_tool({ name: 'echo', needs_approval: true })],
        on_tool_approval: () => false,
        trajectory,
        dispatch_chunk: async (c) => {
          chunks.push(c)
        },
      }),
    )
    const denied = { message: 'tool_approval_denied' }
    expect(events.find((e) => e['kind'] === 'tool_call')).toMatchObject({
      name: 'echo',
      tool_call_id: 'c1',
      input: { value: 'x' },
      error: denied,
    })
    expect(events.find((e) => e['kind'] === 'tool_result')).toMatchObject({ tool_call_id: 'c1', error: denied })
    expect(chunks.find((c) => c.kind === 'tool_result')).toMatchObject({ id: 'c1', error: denied })
  })

  it('records and dispatches an unexecuted tool call when max_steps would be exceeded', async () => {
    const { trajectory, events } = recording_trajectory()
    const chunks: StreamChunk[] = []
    let executed = false
    await run_tool_loop(
      base_config({
        invoke: [{ tool_calls: [call('c1', 'echo', { value: 'x' })], finish_reason: 'tool_calls' }],
        tools: [
          make_tool({
            name: 'echo',
            execute: () => {
              executed = true
              return 'ok'
            },
          }),
        ],
        max_steps: 1,
        trajectory,
        dispatch_chunk: async (c) => {
          chunks.push(c)
        },
      }),
    )
    const msg = { message: 'max_steps_exceeded_before_execution' }
    expect(executed).toBe(false)
    expect(events.find((e) => e['kind'] === 'tool_result')).toMatchObject({ tool_call_id: 'c1', error: msg })
    expect(chunks.find((c) => c.kind === 'tool_result')).toMatchObject({ id: 'c1', error: msg })
  })

  it('stops immediately with max_steps when starting at the step ceiling', async () => {
    let invoked = false
    const invoke: InvokeOnce = async () => {
      invoked = true
      return { text: 'x', tool_calls: [], finish_reason: 'stop', usage: zero_usage }
    }
    const out = await run_tool_loop({
      ...base_config({ invoke: [{}] }),
      invoke_once: invoke,
      max_steps: 3,
      step_index_start: 3,
    })
    expect(invoked).toBe(false)
    expect(out.max_steps_reached).toBe(true)
    expect(out.finish_reason).toBe('max_steps')
    expect(out.steps).toHaveLength(0)
  })

  it('emits a pricing_missing event when pricing is unavailable for a paid provider', async () => {
    const emitted: Array<{ provider: string; model_id: string }> = []
    const dedup = {
      emit: (provider: string, model_id: string) => {
        emitted.push({ provider, model_id })
      },
    }
    await run_tool_loop(
      base_config({
        invoke: [{ text: 'done' }],
        provider: 'anthropic',
        model_id: 'claude-opus-4-7',
        resolve_pricing: () => undefined,
        pricing_dedup: dedup,
      }),
    )
    expect(emitted).toEqual([{ provider: 'anthropic', model_id: 'claude-opus-4-7' }])
  })
})

const hermes = (value: string): string =>
  `<tool_call>{"name":"echo","arguments":{"value":"${value}"}}</tool_call>`

function capturing_echo(seen: unknown[]): Tool {
  return make_tool({
    name: 'echo',
    execute: (input: unknown) => {
      seen.push(input)
      return 'ran'
    },
  })
}

describe('run_tool_loop tool-call salvage', () => {
  it('does not salvage when no budget is configured (fall-through parity)', async () => {
    const seen: unknown[] = []
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    const out = await run_tool_loop(
      base_config({
        invoke: [{ text: hermes('hi'), finish_reason: 'stop' }],
        tools: [capturing_echo(seen)],
        messages,
      }),
    )
    expect(seen).toEqual([])
    expect(out.finish_reason).toBe('stop')
    expect(out.text).toBe(hermes('hi'))
    expect(out.steps[0]?.tool_calls).toEqual([])
    expect(messages[1]).toEqual({ role: 'assistant', content: hermes('hi') })
  })

  it('salvages a hermes call: executes it, rewrites history, marks the record', async () => {
    const seen: unknown[] = []
    const budget = { remaining: 1 }
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    const { trajectory, events } = recording_trajectory()
    const raw = `Let me help.\n${hermes('hi')}`
    const out = await run_tool_loop(
      base_config({
        invoke: [{ text: raw, finish_reason: 'stop' }, { text: 'done' }],
        tools: [capturing_echo(seen)],
        messages,
        trajectory,
        salvage_budget: budget,
      }),
    )
    expect(seen).toEqual([{ value: 'hi' }])
    expect(messages[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'text', text: 'Let me help.' },
        { type: 'tool_call', id: 'salvaged_0_0', name: 'echo', input: { value: 'hi' } },
      ],
    })
    expect(tool_message(messages)).toMatchObject({ role: 'tool', tool_call_id: 'salvaged_0_0' })
    expect(out.steps[0]?.text).toBe(raw)
    expect(out.steps[0]?.finish_reason).toBe('tool_calls')
    expect(out.tool_calls[0]).toMatchObject({ salvaged: true, salvaged_format: 'hermes' })
    expect(events.find((e) => e['kind'] === 'tool_call_salvaged')).toMatchObject({
      step_index: 0,
      calls: [{ tool_call_id: 'salvaged_0_0', name: 'echo', format: 'hermes' }],
      raw_text: raw,
    })
    expect(budget.remaining).toBe(0)
  })

  it('stops without salvaging once the shared budget is exhausted', async () => {
    const seen: unknown[] = []
    const budget = { remaining: 1 }
    const out = await run_tool_loop(
      base_config({
        invoke: [
          { text: hermes('one'), finish_reason: 'stop' },
          { text: hermes('two'), finish_reason: 'stop' },
        ],
        tools: [capturing_echo(seen)],
        salvage_budget: budget,
      }),
    )
    expect(seen).toEqual([{ value: 'one' }])
    expect(out.finish_reason).toBe('stop')
    expect(out.text).toBe(hermes('two'))
    expect(budget.remaining).toBe(0)
  })

  it('does not spend budget when the scan finds no valid call', async () => {
    const budget = { remaining: 2 }
    const raw = '<tool_call>{"name":"missing","arguments":{"value":"hi"}}</tool_call>'
    const out = await run_tool_loop(
      base_config({
        invoke: [{ text: raw, finish_reason: 'stop' }],
        tools: [make_tool()],
        salvage_budget: budget,
      }),
    )
    expect(out.finish_reason).toBe('stop')
    expect(out.text).toBe(raw)
    expect(budget.remaining).toBe(2)
  })

  it('salvages a length-truncated turn', async () => {
    const seen: unknown[] = []
    const out = await run_tool_loop(
      base_config({
        invoke: [{ text: hermes('hi'), finish_reason: 'length' }, { text: 'done' }],
        tools: [capturing_echo(seen)],
        salvage_budget: { remaining: 1 },
      }),
    )
    expect(seen).toEqual([{ value: 'hi' }])
    expect(out.steps[0]?.finish_reason).toBe('tool_calls')
  })

  it('does not salvage when no tools are registered', async () => {
    const out = await run_tool_loop(
      base_config({
        invoke: [{ text: hermes('hi'), finish_reason: 'stop' }],
        tools: [],
        salvage_budget: { remaining: 1 },
      }),
    )
    expect(out.finish_reason).toBe('stop')
    expect(out.text).toBe(hermes('hi'))
  })

  it('leaves native structured calls and the budget untouched', async () => {
    const seen: unknown[] = []
    const budget = { remaining: 1 }
    const out = await run_tool_loop(
      base_config({
        invoke: [
          { tool_calls: [call('c1', 'echo', { value: 'x' })], finish_reason: 'tool_calls' },
          { text: 'done' },
        ],
        tools: [capturing_echo(seen)],
        salvage_budget: budget,
      }),
    )
    expect(seen).toEqual([{ value: 'x' }])
    expect(out.tool_calls[0]?.salvaged).toBeUndefined()
    expect(budget.remaining).toBe(1)
  })

  it('routes a salvaged call through approval with the salvaged id', async () => {
    const budget = { remaining: 1 }
    const { trajectory, events } = recording_trajectory()
    let captured: unknown
    await run_tool_loop(
      base_config({
        invoke: [{ text: hermes('hi'), finish_reason: 'stop' }, { text: 'done' }],
        tools: [make_tool({ name: 'echo', needs_approval: true, execute: () => 'ran' })],
        on_tool_approval: (req) => {
          captured = req.input
          return true
        },
        trajectory,
        salvage_budget: budget,
      }),
    )
    expect(captured).toEqual({ value: 'hi' })
    expect(events.find((e) => e['kind'] === 'tool_approval_requested')).toMatchObject({
      tool_call_id: 'salvaged_0_0',
    })
  })

  it('marks a salvaged call unexecuted when it lands on the final step', async () => {
    const budget = { remaining: 1 }
    const out = await run_tool_loop(
      base_config({
        invoke: [{ text: hermes('hi'), finish_reason: 'stop' }],
        tools: [make_tool()],
        max_steps: 1,
        salvage_budget: budget,
      }),
    )
    expect(out.finish_reason).toBe('max_steps')
    expect(out.tool_calls[0]).toMatchObject({
      error: { message: 'max_steps_exceeded_before_execution' },
      salvaged: true,
      salvaged_format: 'hermes',
    })
    expect(budget.remaining).toBe(0)
  })

  it('dispatches synthetic start/end chunks before the tool_result for a salvaged call', async () => {
    const chunks: StreamChunk[] = []
    await run_tool_loop(
      base_config({
        invoke: [{ text: hermes('hi'), finish_reason: 'stop' }, { text: 'done' }],
        tools: [make_tool()],
        salvage_budget: { remaining: 1 },
        dispatch_chunk: async (c) => {
          chunks.push(c)
        },
      }),
    )
    const relevant = chunks
      .filter((c) => 'id' in c && c.id === 'salvaged_0_0')
      .map((c) => c.kind)
    expect(relevant).toEqual(['tool_call_start', 'tool_call_end', 'tool_result'])
  })

  it("applies a schema's change to a salvaged input once, and keeps what the model wrote in history", async () => {
    const started: unknown[] = []
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    const start_timer = make_tool({
      name: 'start_timer',
      // The model writes minutes, and the tool works in milliseconds.
      input_schema: z.object({ duration: z.number().transform((minutes) => minutes * 60_000) }),
      execute: (input) => {
        started.push(input)
      },
    })
    await run_tool_loop(
      base_config({
        invoke: [
          { text: '<tool_call>{"name":"start_timer","arguments":{"duration":5}}</tool_call>', finish_reason: 'stop' },
          { text: 'done' },
        ],
        messages,
        tools: [start_timer],
        salvage_budget: { remaining: 1 },
      }),
    )
    expect(started).toEqual([{ duration: 300_000 }])
    expect(messages[1]).toEqual({
      role: 'assistant',
      content: [{ type: 'tool_call', id: 'salvaged_0_0', name: 'start_timer', input: { duration: 5 } }],
    })
  })

  it('runs a salvaged call whose schema turns its input into another type', async () => {
    const seen: unknown[] = []
    const remind = make_tool({
      name: 'remind',
      input_schema: z.object({ at: z.string().transform((at) => new Date(at)) }),
      execute: (input) => {
        seen.push(input)
      },
    })
    const out = await run_tool_loop(
      base_config({
        invoke: [
          { text: '<tool_call>{"name":"remind","arguments":{"at":"2027-01-04T09:00:00Z"}}</tool_call>', finish_reason: 'stop' },
          { text: 'done' },
        ],
        tools: [remind],
        salvage_budget: { remaining: 1 },
      }),
    )
    expect(out.tool_calls[0]?.error).toBeUndefined()
    expect(seen).toEqual([{ at: new Date('2027-01-04T09:00:00Z') }])
  })
})

describe('run_tool_loop max_tool_calls_per_step clamp', () => {
  it('executes the first N native calls and drops the rest', async () => {
    const order: string[] = []
    const mk = (name: string): Tool =>
      make_tool({
        name,
        execute: () => {
          order.push(name)
          return name.toUpperCase()
        },
      })
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    const { trajectory, events } = recording_trajectory()
    const out = await run_tool_loop(
      base_config({
        invoke: [
          {
            tool_calls: [
              call('c1', 'a', { value: '1' }),
              call('c2', 'b', { value: '2' }),
              call('c3', 'c', { value: '3' }),
            ],
            finish_reason: 'tool_calls',
          },
          { text: 'done' },
        ],
        tools: [mk('a'), mk('b'), mk('c')],
        messages,
        trajectory,
        max_tool_calls_per_step: 2,
      }),
    )
    expect(order).toEqual(['a', 'b'])
    const assistant = messages[1]
    const parts = Array.isArray(assistant?.content) ? assistant.content : []
    expect(parts.filter((p) => p.type === 'tool_call')).toHaveLength(2)
    expect(messages.filter((m) => m.role === 'tool')).toHaveLength(2)
    const dropped = out.tool_calls.find((tc) => tc.id === 'c3')
    expect(dropped).toMatchObject({
      error: { message: 'dropped_max_tool_calls_per_step' },
      duration_ms: 0,
    })
    expect(events.find((e) => e['kind'] === 'tool_calls_dropped')).toMatchObject({
      step_index: 0,
      max_tool_calls_per_step: 2,
      kept: 2,
      dropped: [{ tool_call_id: 'c3', name: 'c' }],
    })
    expect(
      events
        .filter((e) => e['kind'] === 'tool_call')
        .map((e) => e['tool_call_id']),
    ).toEqual(['c1', 'c2'])
    const dropped_result = events.find(
      (e) => e['kind'] === 'tool_result' && e['tool_call_id'] === 'c3',
    )
    expect(dropped_result).toMatchObject({ error: { message: 'dropped_max_tool_calls_per_step' } })
    expect(out.finish_reason).toBe('stop')
  })

  it('clamps salvaged calls and flags the dropped one', async () => {
    const seen: unknown[] = []
    const budget = { remaining: 1 }
    const out = await run_tool_loop(
      base_config({
        invoke: [
          { text: `${hermes('a')}${hermes('b')}`, finish_reason: 'stop' },
          { text: 'done' },
        ],
        tools: [capturing_echo(seen)],
        salvage_budget: budget,
        max_tool_calls_per_step: 1,
      }),
    )
    expect(seen).toEqual([{ value: 'a' }])
    expect(out.tool_calls.find((tc) => tc.id === 'salvaged_0_1')).toMatchObject({
      error: { message: 'dropped_max_tool_calls_per_step' },
      salvaged: true,
      salvaged_format: 'hermes',
    })
    expect(budget.remaining).toBe(0)
  })

  it('does not drop or emit an event when the count equals the cap', async () => {
    const { trajectory, events } = recording_trajectory()
    const out = await run_tool_loop(
      base_config({
        invoke: [
          {
            tool_calls: [call('c1', 'echo', { value: '1' }), call('c2', 'echo', { value: '2' })],
            finish_reason: 'tool_calls',
          },
          { text: 'done' },
        ],
        tools: [make_tool()],
        trajectory,
        max_tool_calls_per_step: 2,
      }),
    )
    expect(out.tool_calls).toHaveLength(2)
    expect(events.find((e) => e['kind'] === 'tool_calls_dropped')).toBeUndefined()
  })

  it('leaves all calls when no cap is set', async () => {
    const { trajectory, events } = recording_trajectory()
    const out = await run_tool_loop(
      base_config({
        invoke: [
          {
            tool_calls: [call('c1', 'echo', { value: '1' }), call('c2', 'echo', { value: '2' })],
            finish_reason: 'tool_calls',
          },
          { text: 'done' },
        ],
        tools: [make_tool()],
        trajectory,
      }),
    )
    expect(out.tool_calls).toHaveLength(2)
    expect(events.find((e) => e['kind'] === 'tool_calls_dropped')).toBeUndefined()
  })
})

describe('run_tool_loop names the calls max_tool_calls_per_step dropped', () => {
  const echo_turn = (values: ReadonlyArray<string>): Partial<TurnResult> => ({
    tool_calls: values.map((value, n) => call(`c${String(n + 1)}`, 'echo', { value })),
    finish_reason: 'tool_calls',
  })

  it('feeds back one user message after the tool results, naming each dropped call', async () => {
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    await run_tool_loop(
      base_config({
        invoke: [echo_turn(['1', '2', '3']), { text: 'done' }],
        tools: [make_tool()],
        messages,
        max_tool_calls_per_step: 1,
      }),
    )
    expect(messages.slice(1)).toEqual([
      { role: 'assistant', content: [{ type: 'tool_call', id: 'c1', name: 'echo', input: { value: '1' } }] },
      { role: 'tool', tool_call_id: 'c1', name: 'echo', content: 'ok' },
      {
        role: 'user',
        content:
          `2 calls didn't run, because max_tool_calls_per_step allows 1 per turn: ` +
          `echo({"value":"2"}), echo({"value":"3"}). Make them again, no more than 1 per turn.`,
      },
      { role: 'assistant', content: 'done' },
    ])
  })

  it('names one dropped call in the singular, under a cap above 1', async () => {
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    await run_tool_loop(
      base_config({
        invoke: [echo_turn(['1', '2', '3']), { text: 'done' }],
        tools: [make_tool()],
        messages,
        max_tool_calls_per_step: 2,
      }),
    )
    expect(messages.find((m) => m.role === 'user' && m !== messages[0])).toEqual({
      role: 'user',
      content:
        `1 call didn't run, because max_tool_calls_per_step allows 2 per turn: ` +
        `echo({"value":"3"}). Make it again, no more than 2 per turn.`,
    })
  })

  it('quotes an input of up to 120 characters whole, and clips a longer one to 120', async () => {
    // `{"value":"` and `"}` add 12 characters to the value.
    const fits = 'a'.repeat(108)
    const long = 'b'.repeat(109)
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    await run_tool_loop(
      base_config({
        invoke: [echo_turn(['1', fits, long]), { text: 'done' }],
        tools: [make_tool()],
        messages,
        max_tool_calls_per_step: 1,
      }),
    )
    const notice = messages[3]
    const quoted_long = `${JSON.stringify({ value: long }).slice(0, 119)}…`
    expect(notice?.content).toContain(`echo(${JSON.stringify({ value: fits })}), echo(${quoted_long})`)
  })

  it('clips by code point, never splitting a surrogate pair', async () => {
    // Every character of the value is one code point but two UTF-16 units.
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    await run_tool_loop(
      base_config({
        invoke: [echo_turn(['1', '😀'.repeat(200)]), { text: 'done' }],
        tools: [make_tool()],
        messages,
        max_tool_calls_per_step: 1,
      }),
    )
    expect(messages[3]?.content).toContain(`echo({"value":"${'😀'.repeat(109)}…)`)
  })

  it('adds no message when every call fits', async () => {
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    await run_tool_loop(
      base_config({
        invoke: [echo_turn(['1', '2']), { text: 'done' }],
        tools: [make_tool()],
        messages,
        max_tool_calls_per_step: 2,
      }),
    )
    expect(messages.filter((m) => m.role === 'user')).toEqual([{ role: 'user', content: 'go' }])
  })

  it('adds no message when the step ends the loop on a terminal tool', async () => {
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    const out = await run_tool_loop(
      base_config({
        invoke: [
          {
            tool_calls: [call('c1', 'finish', { value: 'x' }), call('c2', 'echo', { value: 'y' })],
            finish_reason: 'tool_calls',
          },
        ],
        tools: [make_tool(), make_tool({ name: 'finish', ends_turn: true })],
        messages,
        max_tool_calls_per_step: 1,
      }),
    )
    expect(out.finish_reason).toBe('stop')
    expect(messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'c1' })
  })

  it('adds no message when the step ends the loop at max_steps', async () => {
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    const out = await run_tool_loop(
      base_config({
        invoke: [echo_turn(['1', '2'])],
        tools: [make_tool()],
        messages,
        max_steps: 1,
        max_tool_calls_per_step: 1,
      }),
    )
    expect(out.finish_reason).toBe('max_steps')
    expect(messages.filter((m) => m.role === 'user')).toEqual([{ role: 'user', content: 'go' }])
  })

  it('names the salvaged calls it dropped as it names native ones', async () => {
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    await run_tool_loop(
      base_config({
        invoke: [{ text: `${hermes('a')}${hermes('b')}`, finish_reason: 'stop' }, { text: 'done' }],
        tools: [capturing_echo([])],
        messages,
        salvage_budget: { remaining: 1 },
        max_tool_calls_per_step: 1,
      }),
    )
    expect(messages[3]).toEqual({
      role: 'user',
      content:
        `1 call didn't run, because max_tool_calls_per_step allows 1 per turn: ` +
        `echo({"value":"b"}). Make it again, no more than 1 per turn.`,
    })
  })
})

describe('run_tool_loop max_tool_calls_per_step with read-only tools', () => {
  const ran = (order: string[], name: string, read_only?: boolean): Tool =>
    make_tool({
      name,
      ...(read_only !== undefined ? { read_only } : {}),
      execute: (input) => {
        order.push(`${name}:${(input as { value: string }).value}`)
        return 'ok'
      },
    })

  it("doesn't count a call to a read-only tool, and says so in the notice", async () => {
    const order: string[] = []
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    const { trajectory, events } = recording_trajectory()
    const out = await run_tool_loop(
      base_config({
        invoke: [
          {
            tool_calls: [
              call('r1', 'read', { value: '1' }),
              call('r2', 'read', { value: '2' }),
              call('w1', 'write', { value: '1' }),
              call('r3', 'read', { value: '3' }),
              call('w2', 'write', { value: '2' }),
            ],
            finish_reason: 'tool_calls',
          },
          { text: 'done' },
        ],
        tools: [ran(order, 'read', true), ran(order, 'write')],
        messages,
        trajectory,
        max_tool_calls_per_step: 1,
      }),
    )
    expect(order).toEqual(['read:1', 'read:2', 'write:1', 'read:3'])
    expect(out.tool_calls.find((tc) => tc.id === 'w2')?.error).toEqual({
      message: 'dropped_max_tool_calls_per_step',
    })
    expect(events.find((e) => e['kind'] === 'tool_calls_dropped')).toMatchObject({
      kept: 4,
      dropped: [{ tool_call_id: 'w2', name: 'write' }],
    })
    expect(messages.find((m) => m.role === 'user' && m !== messages[0])).toEqual({
      role: 'user',
      content:
        `1 call didn't run, because max_tool_calls_per_step allows 1 per turn, not counting read-only tools: ` +
        `write({"value":"2"}). Make it again, no more than 1 per turn.`,
    })
  })

  it('drops every call after the first one past the cap, read-only or not', async () => {
    const order: string[] = []
    const out = await run_tool_loop(
      base_config({
        invoke: [
          {
            tool_calls: [
              call('w1', 'write', { value: '1' }),
              call('w2', 'write', { value: '2' }),
              call('r1', 'read', { value: '1' }),
            ],
            finish_reason: 'tool_calls',
          },
          { text: 'done' },
        ],
        tools: [ran(order, 'read', true), ran(order, 'write', false)],
        max_tool_calls_per_step: 1,
      }),
    )
    expect(order).toEqual(['write:1'])
    expect(out.tool_calls.filter((tc) => tc.error?.message === 'dropped_max_tool_calls_per_step').map((tc) => tc.id))
      .toEqual(['w2', 'r1'])
  })

  it('counts read_only: false like a tool with no flag, and says nothing of read-only tools', async () => {
    const order: string[] = []
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    await run_tool_loop(
      base_config({
        invoke: [
          {
            tool_calls: [call('a1', 'write', { value: '1' }), call('a2', 'write', { value: '2' })],
            finish_reason: 'tool_calls',
          },
          { text: 'done' },
        ],
        tools: [ran(order, 'write', false)],
        messages,
        max_tool_calls_per_step: 1,
      }),
    )
    expect(order).toEqual(['write:1'])
    expect(messages[3]).toEqual({
      role: 'user',
      content:
        `1 call didn't run, because max_tool_calls_per_step allows 1 per turn: ` +
        `write({"value":"2"}). Make it again, no more than 1 per turn.`,
    })
  })

  it('counts a call to a tool it has never heard of', async () => {
    const order: string[] = []
    const out = await run_tool_loop(
      base_config({
        invoke: [
          {
            tool_calls: [call('g1', 'ghost', { value: '1' }), call('r1', 'read', { value: '1' }), call('w1', 'write', { value: '1' })],
            finish_reason: 'tool_calls',
          },
          { text: 'done' },
        ],
        tools: [ran(order, 'read', true), ran(order, 'write', false)],
        max_tool_calls_per_step: 1,
      }),
    )
    expect(out.tool_calls.find((tc) => tc.id === 'g1')?.error?.message).toBe("unknown tool 'ghost'")
    expect(order).toEqual(['read:1'])
    expect(out.tool_calls.find((tc) => tc.id === 'w1')?.error?.message).toBe('dropped_max_tool_calls_per_step')
  })
})

describe('run_tool_loop ends_turn (terminal tool)', () => {
  const finish_tool = (overrides: Partial<Tool> = {}): Tool =>
    make_tool({ name: 'finish', ends_turn: true, execute: () => 'summary', ...overrides })

  it('ends the loop when a terminal tool executes successfully', async () => {
    // Exactly one invoke result: if the loop ran another turn, make_invoke_once
    // throws, so this also proves the loop stopped.
    const out = await run_tool_loop(
      base_config({
        invoke: [
          { text: 'wrapping up', tool_calls: [call('c1', 'finish', { value: 'x' })], finish_reason: 'tool_calls' },
        ],
        tools: [finish_tool()],
      }),
    )
    expect(out.finish_reason).toBe('stop')
    expect(out.max_steps_reached).toBe(false)
    expect(out.text).toBe('wrapping up')
    expect(out.steps).toHaveLength(1)
    expect(out.steps[0]?.finish_reason).toBe('tool_calls')
    expect(out.tool_calls).toHaveLength(1)
    expect(out.tool_calls[0]).toMatchObject({ name: 'finish', output: 'summary' })
    expect(out.tool_calls[0]?.error).toBeUndefined()
  })

  it('executes the terminal call normally: output, fed result, trajectory events, and chunk', async () => {
    const chunks: StreamChunk[] = []
    const { trajectory, events } = recording_trajectory()
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    await run_tool_loop(
      base_config({
        invoke: [{ tool_calls: [call('c1', 'finish', { value: 'x' })], finish_reason: 'tool_calls' }],
        tools: [finish_tool()],
        messages,
        trajectory,
        dispatch_chunk: async (c) => {
          chunks.push(c)
        },
      }),
    )
    expect(messages[1]).toMatchObject({ role: 'assistant' })
    expect(tool_message(messages)).toMatchObject({ role: 'tool', name: 'finish', content: 'summary' })
    expect(events.find((e) => e['kind'] === 'tool_call')).toMatchObject({ tool_call_id: 'c1', name: 'finish' })
    expect(events.find((e) => e['kind'] === 'tool_result')).toMatchObject({ tool_call_id: 'c1', output: 'summary' })
    expect(chunks.find((c) => c.kind === 'tool_result')).toMatchObject({ id: 'c1', step_index: 0, output: 'summary' })
  })

  it('executes every kept call in the step before breaking, even when the terminal call is first', async () => {
    const order: string[] = []
    const out = await run_tool_loop(
      base_config({
        invoke: [
          {
            tool_calls: [call('c1', 'finish', { value: 'x' }), call('c2', 'echo', { value: 'y' })],
            finish_reason: 'tool_calls',
          },
        ],
        tools: [
          finish_tool({
            execute: () => {
              order.push('finish')
              return 'summary'
            },
          }),
          make_tool({
            name: 'echo',
            execute: () => {
              order.push('echo')
              return 'echoed'
            },
          }),
        ],
      }),
    )
    expect(order).toEqual(['finish', 'echo'])
    expect(out.finish_reason).toBe('stop')
    expect(out.tool_calls).toHaveLength(2)
  })

  it('wins over max_steps when the terminal call lands on the final allowed step', async () => {
    const out = await run_tool_loop(
      base_config({
        invoke: [{ tool_calls: [call('c1', 'finish', { value: 'x' })], finish_reason: 'tool_calls' }],
        tools: [finish_tool()],
        max_steps: 1,
      }),
    )
    expect(out.finish_reason).toBe('stop')
    expect(out.max_steps_reached).toBe(false)
    expect(out.steps[0]?.finish_reason).toBe('tool_calls')
    expect(out.tool_calls[0]).toMatchObject({ name: 'finish', output: 'summary' })
    expect(out.tool_calls[0]?.error).toBeUndefined()
  })

  it.each([
    ['before', ['write_file', 'finish']],
    ['after', ['finish', 'write_file']],
  ])('runs the call that comes %s the terminal one on the final allowed step', async (_where, names) => {
    const order: string[] = []
    const out = await run_tool_loop(
      base_config({
        invoke: [{ tool_calls: names.map((name) => call(name, name, { value: 'x' })), finish_reason: 'tool_calls' }],
        tools: [
          make_tool({ name: 'write_file', execute: () => order.push('write_file') }),
          finish_tool({ execute: () => order.push('finish') }),
        ],
        max_steps: 1,
      }),
    )
    expect(order).toEqual(names)
    expect(out.finish_reason).toBe('stop')
    expect(out.max_steps_reached).toBe(false)
    expect(out.tool_calls.map((c) => c.error)).toEqual([undefined, undefined])
  })

  it('ends with max_steps when the terminal call fails on the final step, with the call beside it run', async () => {
    let wrote = false
    const out = await run_tool_loop(
      base_config({
        invoke: [
          {
            tool_calls: [call('c1', 'write_file', { value: 'x' }), call('c2', 'finish', { value: 'x' })],
            finish_reason: 'tool_calls',
          },
        ],
        tools: [
          make_tool({
            name: 'write_file',
            execute: () => {
              wrote = true
            },
          }),
          finish_tool({ execute: () => { throw new Error('kaboom') } }),
        ],
        max_steps: 1,
      }),
    )
    expect(wrote).toBe(true)
    expect(out.finish_reason).toBe('max_steps')
    expect(out.max_steps_reached).toBe(true)
    expect(out.tool_calls.map((c) => c.error?.message)).toEqual([undefined, 'kaboom'])
  })

  it('runs nothing on the final step when max_tool_calls_per_step dropped the terminal call', async () => {
    const out = await run_tool_loop(
      base_config({
        invoke: [
          {
            tool_calls: [call('c1', 'echo', { value: 'y' }), call('c2', 'finish', { value: 'x' })],
            finish_reason: 'tool_calls',
          },
        ],
        tools: [make_tool(), finish_tool()],
        max_steps: 1,
        max_tool_calls_per_step: 1,
      }),
    )
    expect(out.finish_reason).toBe('max_steps')
    expect(out.tool_calls.map((c) => c.error?.message)).toEqual([
      'max_steps_exceeded_before_execution',
      'dropped_max_tool_calls_per_step',
    ])
  })

  it('ends the loop for a salvaged terminal call', async () => {
    const out = await run_tool_loop(
      base_config({
        invoke: [{ text: hermes('hi'), finish_reason: 'stop' }],
        tools: [make_tool({ name: 'echo', ends_turn: true, execute: () => 'ran' })],
        salvage_budget: { remaining: 1 },
      }),
    )
    expect(out.finish_reason).toBe('stop')
    expect(out.tool_calls[0]).toMatchObject({ output: 'ran', salvaged: true, salvaged_format: 'hermes' })
  })

  it('wins over max_steps for a salvaged terminal call on the final step', async () => {
    const budget = { remaining: 1 }
    const out = await run_tool_loop(
      base_config({
        invoke: [{ text: hermes('hi'), finish_reason: 'stop' }],
        tools: [make_tool({ name: 'echo', ends_turn: true, execute: () => 'ran' })],
        max_steps: 1,
        salvage_budget: budget,
      }),
    )
    expect(out.finish_reason).toBe('stop')
    expect(out.max_steps_reached).toBe(false)
    expect(out.steps[0]?.finish_reason).toBe('tool_calls')
    expect(out.tool_calls[0]).toMatchObject({ output: 'ran', salvaged: true })
    expect(out.tool_calls[0]?.error).toBeUndefined()
    expect(budget.remaining).toBe(0)
  })

  it('does not end the loop when a terminal call throws (feed_back)', async () => {
    const out = await run_tool_loop(
      base_config({
        invoke: [
          { tool_calls: [call('c1', 'finish', { value: 'x' })], finish_reason: 'tool_calls' },
          { text: 'recovered', finish_reason: 'stop' },
        ],
        tools: [finish_tool({ execute: () => { throw new Error('kaboom') } })],
      }),
    )
    expect(out.steps).toHaveLength(2)
    expect(out.text).toBe('recovered')
    expect(out.tool_calls[0]?.error).toEqual({ message: 'kaboom' })
  })

  it('propagates the throw (does not terminate) when a terminal call throws under throw policy', async () => {
    await expect(
      run_tool_loop(
        base_config({
          invoke: [{ tool_calls: [call('c1', 'finish', { value: 'x' })], finish_reason: 'tool_calls' }],
          tools: [finish_tool({ execute: () => { throw new Error('kaboom') } })],
          tool_error_policy: 'throw',
        }),
      ),
    ).rejects.toBeInstanceOf(tool_error)
  })

  it('does not end the loop when a terminal call is denied (feed_back)', async () => {
    const out = await run_tool_loop(
      base_config({
        invoke: [
          { tool_calls: [call('c1', 'finish', { value: 'x' })], finish_reason: 'tool_calls' },
          { text: 'moved on', finish_reason: 'stop' },
        ],
        tools: [finish_tool({ needs_approval: true })],
        on_tool_approval: () => false,
      }),
    )
    expect(out.steps).toHaveLength(2)
    expect(out.text).toBe('moved on')
    expect(out.tool_calls[0]?.error).toEqual({ message: 'tool_approval_denied' })
  })

  it('propagates the denial (does not terminate) when a terminal call is denied under throw policy', async () => {
    await expect(
      run_tool_loop(
        base_config({
          invoke: [{ tool_calls: [call('c1', 'finish', { value: 'x' })], finish_reason: 'tool_calls' }],
          tools: [finish_tool({ needs_approval: true })],
          on_tool_approval: () => false,
          tool_error_policy: 'throw',
        }),
      ),
    ).rejects.toBeInstanceOf(tool_approval_denied_error)
  })

  it('does not end the loop when a terminal call has invalid input (execute never runs)', async () => {
    let executed = false
    const out = await run_tool_loop(
      base_config({
        invoke: [
          { tool_calls: [call('c1', 'finish', { wrong: 1 })], finish_reason: 'tool_calls' },
          { text: 'retry', finish_reason: 'stop' },
        ],
        tools: [
          finish_tool({
            execute: () => {
              executed = true
              return 'summary'
            },
          }),
        ],
      }),
    )
    expect(executed).toBe(false)
    expect(out.steps).toHaveLength(2)
    expect(out.tool_calls[0]?.error?.message).toContain('invalid tool input')
  })

  it('does not end the loop when a terminal call is dropped by max_tool_calls_per_step', async () => {
    const out = await run_tool_loop(
      base_config({
        invoke: [
          {
            tool_calls: [call('c1', 'echo', { value: 'y' }), call('c2', 'finish', { value: 'x' })],
            finish_reason: 'tool_calls',
          },
          { text: 'kept going', finish_reason: 'stop' },
        ],
        tools: [make_tool({ name: 'echo', execute: () => 'echoed' }), finish_tool()],
        max_tool_calls_per_step: 1,
      }),
    )
    expect(out.steps).toHaveLength(2)
    expect(out.text).toBe('kept going')
    const dropped = out.tool_calls.find((r) => r.id === 'c2')
    expect(dropped?.error).toEqual({ message: 'dropped_max_tool_calls_per_step' })
  })

  it('treats ends_turn: false like undefined (does not terminate)', async () => {
    const out = await run_tool_loop(
      base_config({
        invoke: [
          { tool_calls: [call('c1', 'echo', { value: 'y' })], finish_reason: 'tool_calls' },
          { text: 'done', finish_reason: 'stop' },
        ],
        tools: [make_tool({ name: 'echo', ends_turn: false, execute: () => 'echoed' })],
      }),
    )
    expect(out.steps).toHaveLength(2)
    expect(out.text).toBe('done')
    expect(out.tool_calls[0]).toMatchObject({ output: 'echoed' })
  })
})

describe('run_tool_loop helpers', () => {
  it('aborts at a turn boundary with the exact message and no in-flight tool', async () => {
    const controller = new AbortController()
    controller.abort(new Error('boundary cancel'))
    let err: unknown
    try {
      await run_tool_loop(base_config({ invoke: [{ text: 'x' }], abort: controller.signal }))
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(aborted_error)
    expect((err as aborted_error).message).toBe('aborted')
    expect((err as aborted_error).reason).toBeInstanceOf(Error)
    // The boundary guard carries no tool_call_in_flight (no tool was dispatching).
    expect((err as aborted_error).tool_call_in_flight).toBeUndefined()
  })

  it('aborts in-flight with the tool identity when a prior tool cancels', async () => {
    const controller = new AbortController()
    const tool = make_tool({
      name: 'echo',
      execute: (input: unknown) => {
        if ((input as { value: string }).value === 'a') controller.abort(new Error('mid'))
        return 'ok'
      },
    })
    let err: unknown
    try {
      await run_tool_loop(
        base_config({
          invoke: [
            {
              tool_calls: [call('a', 'echo', { value: 'a' }), call('b', 'echo', { value: 'b' })],
              finish_reason: 'tool_calls',
            },
          ],
          tools: [tool],
          abort: controller.signal,
        }),
      )
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(aborted_error)
    expect((err as aborted_error).message).toBe('aborted')
    // The second tool's pre-dispatch guard names it as in-flight.
    expect((err as aborted_error).tool_call_in_flight).toEqual({ id: 'b', name: 'echo' })
  })

  it('records the tool_approval_denied event payload when failing closed', async () => {
    const { trajectory, events } = recording_trajectory()
    await expect(
      run_tool_loop(
        base_config({
          invoke: [{ tool_calls: [call('c1', 'danger', { value: 'x' })], finish_reason: 'tool_calls' }],
          tools: [make_tool({ name: 'danger', needs_approval: true })],
          on_tool_approval: undefined,
          trajectory,
        }),
      ),
    ).rejects.toBeInstanceOf(tool_approval_denied_error)
    const denied = events.find((e) => e['kind'] === 'tool_approval_denied')
    expect(denied).toMatchObject({ tool_name: 'danger', step_index: 0, tool_call_id: 'c1' })
  })

  it('aborts approval synchronously when the signal is already aborted on entry', async () => {
    const controller = new AbortController()
    const tool = make_tool({
      name: 'danger',
      // Aborting here means that the signal has fired before anybody is asked.
      needs_approval: () => {
        controller.abort(new Error('cancel-in-needs'))
        return true
      },
    })
    let err: unknown
    try {
      await run_tool_loop(
        base_config({
          invoke: [{ tool_calls: [call('c1', 'danger', { value: 'x' })], finish_reason: 'tool_calls' }],
          tools: [tool],
          on_tool_approval: () => new Promise<boolean>(() => {}),
          abort: controller.signal,
        }),
      )
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(aborted_error)
    expect((err as aborted_error).message).toBe('aborted')
    expect(((err as aborted_error).reason as Error).message).toBe('cancel-in-needs')
  })

  it('aborts during an approval wait with the exact message and reason', async () => {
    const controller = new AbortController()
    const promise = run_tool_loop(
      base_config({
        invoke: [{ tool_calls: [call('c1', 'danger', { value: 'x' })], finish_reason: 'tool_calls' }],
        tools: [make_tool({ name: 'danger', needs_approval: true })],
        on_tool_approval: () => new Promise<boolean>(() => {}),
        abort: controller.signal,
      }),
    )
    setTimeout(() => controller.abort(new Error('wait cancel')), 15)
    let err: unknown
    try {
      await promise
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(aborted_error)
    expect((err as aborted_error).message).toBe('aborted')
    expect(((err as aborted_error).reason as Error).message).toBe('wait cancel')
  })

  it('carries the tool output on the streamed tool_result chunk', async () => {
    const chunks: StreamChunk[] = []
    await run_tool_loop(
      base_config({
        invoke: [
          { tool_calls: [call('c1', 'echo', { value: 'hi' })], finish_reason: 'tool_calls' },
          { text: 'done', finish_reason: 'stop' },
        ],
        tools: [make_tool({ name: 'echo', execute: () => 'the-output' })],
        stream: true,
        dispatch_chunk: async (c) => {
          chunks.push(c)
        },
      }),
    )
    const tool_result = chunks.find((c) => c.kind === 'tool_result')
    expect(tool_result).toMatchObject({ id: 'c1', output: 'the-output' })
    expect('error' in (tool_result as object)).toBe(false)
  })

  it('carries the error on the streamed tool_result chunk when execute throws', async () => {
    const chunks: StreamChunk[] = []
    await run_tool_loop(
      base_config({
        invoke: [
          { tool_calls: [call('c1', 'boom', { value: 'x' })], finish_reason: 'tool_calls' },
          { text: 'done', finish_reason: 'stop' },
        ],
        tools: [
          make_tool({
            name: 'boom',
            execute: () => {
              throw new Error('kaboom')
            },
          }),
        ],
        tool_error_policy: 'feed_back',
        stream: true,
        dispatch_chunk: async (c) => {
          chunks.push(c)
        },
      }),
    )
    const tool_result = chunks.find((c) => c.kind === 'tool_result')
    expect((tool_result as { error?: { message: string } }).error?.message).toContain('kaboom')
    expect('output' in (tool_result as object)).toBe(false)
  })

  it('falls back to String() when a tool result cannot be JSON-serialized', async () => {
    const circular: Record<string, unknown> = {}
    circular['self'] = circular
    let turn2_messages: ReadonlyArray<Message> = []
    let call_n = 0
    const invoke_once: InvokeOnce = async (args) => {
      call_n += 1
      if (call_n === 1) {
        return {
          text: '',
          tool_calls: [call('c1', 'echo', { value: 'x' })],
          finish_reason: 'tool_calls',
          usage: zero_usage,
        }
      }
      turn2_messages = args.messages
      return { text: 'done', tool_calls: [], finish_reason: 'stop', usage: zero_usage }
    }
    await run_tool_loop({
      ...base_config({ invoke: [] }),
      invoke_once,
      tools: [make_tool({ name: 'echo', execute: () => circular })],
    })
    const tool_msg = turn2_messages.find((m) => m.role === 'tool')
    // JSON.stringify throws on the circular ref, so the catch returns String(value).
    expect(tool_msg?.content).toBe('[object Object]')
  })

  it('records a cost breakdown when pricing resolves for the step', async () => {
    const { trajectory, events } = recording_trajectory()
    await run_tool_loop(
      base_config({
        invoke: [{ text: 'hi', finish_reason: 'stop', usage: { input_tokens: 1000, output_tokens: 500 } }],
        trajectory,
        resolve_pricing: () => ({ input_per_million: 3, output_per_million: 15 }),
      }),
    )
    const cost_event = events.find((e) => e['kind'] === 'cost')
    expect(cost_event).toBeDefined()
    expect(cost_event?.['source']).toBe('engine_derived')
  })

  it('records a reported cost split by token weight, with no pricing_missing', async () => {
    const { trajectory, events } = recording_trajectory()
    const emitted: string[] = []
    const usage = { input_tokens: 1000, output_tokens: 500, cached_input_tokens: 200 }
    const out = await run_tool_loop(
      base_config({
        invoke: [{ text: 'hi', usage, reported_cost_usd: 0.0123 }],
        trajectory,
        provider: 'openrouter',
        model_id: 'anthropic/claude-sonnet-5.5',
        resolve_pricing: () => undefined,
        pricing_dedup: { emit: (provider) => emitted.push(provider) },
      }),
    )
    expect(out.steps[0]?.cost).toStrictEqual(decompose_total_cost(0.0123, usage))
    expect(out.steps[0]?.cost?.total_usd).toBe(0.0123)
    expect(out.steps[0]?.cost?.is_estimate).toBe(true)
    expect(emitted).toStrictEqual([])
    const cost_events = events.filter((e) => e['kind'] === 'cost')
    expect(cost_events).toHaveLength(1)
    expect(cost_events[0]).toMatchObject({
      step_index: 0,
      source: 'provider_reported',
      total_usd: 0.0123,
      span_id: 's1',
    })
  })

  it('takes a reported cost over a pricing row for the same model', async () => {
    const { trajectory, events } = recording_trajectory()
    const resolve_pricing = vi.fn(() => ({ input_per_million: 3, output_per_million: 15 }))
    const usage = { input_tokens: 1000, output_tokens: 500 }
    const out = await run_tool_loop(
      base_config({
        invoke: [{ text: 'hi', usage, reported_cost_usd: 0.5 }],
        trajectory,
        resolve_pricing,
      }),
    )
    expect(out.steps[0]?.cost).toStrictEqual(decompose_total_cost(0.5, usage))
    expect(resolve_pricing).not.toHaveBeenCalled()
    expect(events.filter((e) => e['kind'] === 'cost').map((e) => e['source'])).toStrictEqual([
      'provider_reported',
    ])
  })

  it('records each step of a tool loop at the cost reported for it', async () => {
    const usage = { input_tokens: 100, output_tokens: 50 }
    const out = await run_tool_loop(
      base_config({
        invoke: [
          { tool_calls: [call('c1', 'echo', { value: 'a' })], finish_reason: 'tool_calls', usage, reported_cost_usd: 0.002 },
          { text: 'done', usage, reported_cost_usd: 0.003 },
        ],
        tools: [make_tool()],
      }),
    )
    expect(out.steps.map((step) => step.cost?.total_usd)).toStrictEqual([0.002, 0.003])
  })

  it('stamps the enclosing step span id onto response_received and cost', async () => {
    const { trajectory, events } = recording_trajectory()
    await run_tool_loop(
      base_config({
        invoke: [{ text: 'hi', finish_reason: 'stop', usage: { input_tokens: 1000, output_tokens: 500 } }],
        trajectory,
        resolve_pricing: () => ({ input_per_million: 3, output_per_million: 15 }),
      }),
    )
    // recording_trajectory hands out span ids as s1, s2, ...; the loop opens
    // exactly one span per step, so the step-0 span is s1. Both events carry it
    // so a consumer attributes them to the exact turn, not an open-span guess.
    const response = events.find((e) => e['kind'] === 'response_received')
    const cost = events.find((e) => e['kind'] === 'cost')
    expect(response?.['span_id']).toBe('s1')
    expect(cost?.['span_id']).toBe('s1')
  })
})

const span_error = (events: Array<Record<string, unknown>>): unknown =>
  events.find((e) => e['kind'] === 'span_end' && typeof e['error'] === 'string')?.['error']

describe('run_tool_loop body', () => {
  it('ends the step span with the error when invoke_once throws', async () => {
    const { trajectory, events } = recording_trajectory()
    await expect(
      run_tool_loop({
        ...base_config({ invoke: [] }),
        invoke_once: () => Promise.reject(new Error('transport down')),
        trajectory,
      }),
    ).rejects.toThrow('transport down')
    expect(span_error(events)).toBe('transport down')
  })

  it('closes the step span with the usage and finish_reason on a plain step', async () => {
    const { trajectory, events } = recording_trajectory()
    await run_tool_loop(
      base_config({
        invoke: [{ text: 'hi', finish_reason: 'stop', usage: { input_tokens: 7, output_tokens: 2 } }],
        trajectory,
      }),
    )
    const end = events.find((e) => e['kind'] === 'span_end' && e['finish_reason'] !== undefined)
    expect(end).toMatchObject({ finish_reason: 'stop', usage: { input_tokens: 7, output_tokens: 2 } })
  })

  it('throws a named tool_error and closes the span for an unknown tool under throw policy', async () => {
    const { trajectory, events } = recording_trajectory()
    let err: unknown
    try {
      await run_tool_loop(
        base_config({
          invoke: [{ tool_calls: [call('c1', 'missing', {})], finish_reason: 'tool_calls' }],
          tools: [],
          tool_error_policy: 'throw',
          trajectory,
        }),
      )
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(tool_error)
    expect((err as tool_error).message).toBe("unknown tool 'missing'")
    expect(span_error(events)).toBe("unknown tool 'missing'")
  })

  it('feeds an invalid-input error back with the exact message and chunk', async () => {
    const chunks: StreamChunk[] = []
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    const out = await run_tool_loop(
      base_config({
        invoke: [
          { tool_calls: [call('c1', 'echo', { value: 123 })], finish_reason: 'tool_calls' },
          { text: 'done', finish_reason: 'stop' },
        ],
        tools: [make_tool({ name: 'echo' })],
        messages,
        stream: true,
        dispatch_chunk: async (c) => {
          chunks.push(c)
        },
      }),
    )
    expect(out.tool_calls[0]?.error?.message).toContain('invalid tool input')
    const tool_msg = messages.find((m) => m.role === 'tool')
    expect(tool_msg?.content).toContain('invalid tool input')
    const chunk = chunks.find((c) => c.kind === 'tool_result')
    expect((chunk as { error?: { message: string } }).error?.message).toContain('invalid tool input')
  })

  it('closes the span when the approval handler throws a non-abort error', async () => {
    const { trajectory, events } = recording_trajectory()
    await expect(
      run_tool_loop(
        base_config({
          invoke: [{ tool_calls: [call('c1', 'danger', { value: 'x' })], finish_reason: 'tool_calls' }],
          tools: [make_tool({ name: 'danger', needs_approval: true })],
          on_tool_approval: () => {
            throw new Error('handler exploded')
          },
          trajectory,
        }),
      ),
    ).rejects.toThrow('handler exploded')
    expect(span_error(events)).toBe('handler exploded')
  })

  it('throws tool_approval_denied and closes the span under throw policy', async () => {
    const { trajectory, events } = recording_trajectory()
    let err: unknown
    try {
      await run_tool_loop(
        base_config({
          invoke: [{ tool_calls: [call('c1', 'danger', { value: 'x' })], finish_reason: 'tool_calls' }],
          tools: [make_tool({ name: 'danger', needs_approval: true })],
          on_tool_approval: () => false,
          tool_error_policy: 'throw',
          trajectory,
        }),
      )
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(tool_approval_denied_error)
    expect(span_error(events)).toBe('tool_approval_denied')
  })

  it('surfaces an abort that fires inside tool execution with the in-flight identity', async () => {
    const controller = new AbortController()
    const { trajectory, events } = recording_trajectory()
    let err: unknown
    try {
      await run_tool_loop(
        base_config({
          invoke: [{ tool_calls: [call('c1', 'echo', { value: 'x' })], finish_reason: 'tool_calls' }],
          tools: [
            make_tool({
              name: 'echo',
              execute: () => {
                controller.abort(new Error('mid-exec'))
                throw new Error('interrupted')
              },
            }),
          ],
          abort: controller.signal,
          trajectory,
        }),
      )
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(aborted_error)
    expect((err as aborted_error).message).toBe('aborted')
    expect((err as aborted_error).tool_call_in_flight).toEqual({ id: 'c1', name: 'echo' })
    expect(span_error(events)).toBe('aborted')
  })

  it('wraps a tool throw with the tool name and closes the span under throw policy', async () => {
    const { trajectory, events } = recording_trajectory()
    let err: unknown
    try {
      await run_tool_loop(
        base_config({
          invoke: [{ tool_calls: [call('c1', 'boom', { value: 'x' })], finish_reason: 'tool_calls' }],
          tools: [
            make_tool({
              name: 'boom',
              execute: () => {
                throw new Error('kaboom')
              },
            }),
          ],
          tool_error_policy: 'throw',
          trajectory,
        }),
      )
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(tool_error)
    expect((err as tool_error).message).toBe("tool 'boom' failed: kaboom")
    expect(span_error(events)).toBe('kaboom')
  })

  it('records a positive, bounded duration_ms for an executed tool', async () => {
    const out = await run_tool_loop(
      base_config({
        invoke: [
          { tool_calls: [call('c1', 'echo', { value: 'x' })], finish_reason: 'tool_calls' },
          { text: 'done', finish_reason: 'stop' },
        ],
        tools: [make_tool({ name: 'echo', execute: () => 'ok' })],
      }),
    )
    const duration = out.tool_calls[0]?.duration_ms
    expect(typeof duration).toBe('number')
    // Date.now() - started_at is a small non-negative delta; the '+' mutant would
    // produce a value on the order of the current epoch millis.
    expect(duration).toBeGreaterThanOrEqual(0)
    expect(duration).toBeLessThan(60_000)
  })

  it('passes the trajectory into the tool execution context', async () => {
    const { trajectory } = recording_trajectory()
    let seen_trajectory: unknown = 'unset'
    await run_tool_loop(
      base_config({
        invoke: [
          { tool_calls: [call('c1', 'echo', { value: 'x' })], finish_reason: 'tool_calls' },
          { text: 'done', finish_reason: 'stop' },
        ],
        tools: [
          make_tool({
            name: 'echo',
            execute: (_input, ctx) => {
              seen_trajectory = ctx?.trajectory
              return 'ok'
            },
          }),
        ],
        trajectory,
      }),
    )
    expect(seen_trajectory).toBe(trajectory)
  })

  it('omits the trajectory from tool context when none is configured', async () => {
    let ctx_had_trajectory = true
    await run_tool_loop(
      base_config({
        invoke: [
          { tool_calls: [call('c1', 'echo', { value: 'x' })], finish_reason: 'tool_calls' },
          { text: 'done', finish_reason: 'stop' },
        ],
        tools: [
          make_tool({
            name: 'echo',
            execute: (_input, ctx) => {
              ctx_had_trajectory = ctx !== undefined && 'trajectory' in ctx
              return 'ok'
            },
          }),
        ],
        trajectory: undefined,
      }),
    )
    expect(ctx_had_trajectory).toBe(false)
  })

  it('records and streams dropped calls beyond max_tool_calls_per_step', async () => {
    const chunks: StreamChunk[] = []
    const out = await run_tool_loop(
      base_config({
        invoke: [
          {
            tool_calls: [call('c1', 'echo', { value: 'a' }), call('c2', 'echo', { value: 'b' })],
            finish_reason: 'tool_calls',
          },
          { text: 'done', finish_reason: 'stop' },
        ],
        tools: [make_tool({ name: 'echo', execute: () => 'ok' })],
        max_tool_calls_per_step: 1,
        stream: true,
        dispatch_chunk: async (c) => {
          chunks.push(c)
        },
      }),
    )
    const dropped = out.tool_calls.find((r) => r.id === 'c2')
    expect(dropped?.error?.message).toBe('dropped_max_tool_calls_per_step')
    const dropped_chunk = chunks.find((c) => c.kind === 'tool_result' && c.id === 'c2')
    expect((dropped_chunk as { error?: { message: string } }).error?.message).toBe(
      'dropped_max_tool_calls_per_step',
    )
  })

  it('reports the raw finish_reason on a plain final step (no salvage/terminal)', async () => {
    const out = await run_tool_loop(
      base_config({ invoke: [{ text: 'stopped', finish_reason: 'length' }] }),
    )
    // turn_finish_reason falls through terminal/max/salvage to turn.finish_reason.
    expect(out.finish_reason).toBe('length')
  })

  it('names the in-flight tool when the signal aborts after approval resolves', async () => {
    const controller = new AbortController()
    let err: unknown
    try {
      await run_tool_loop(
        base_config({
          invoke: [{ tool_calls: [call('c1', 'echo', { value: 'x' })], finish_reason: 'tool_calls' }],
          tools: [
            make_tool({
              name: 'echo',
              // Returns false (no approval needed) but aborts, so the post-approval
              // in-flight guard is what fires, naming this tool.
              needs_approval: () => {
                controller.abort(new Error('post-approval'))
                return false
              },
            }),
          ],
          abort: controller.signal,
        }),
      )
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(aborted_error)
    expect((err as aborted_error).tool_call_in_flight).toEqual({ id: 'c1', name: 'echo' })
  })

  it('feeds the exact tool error text back into the transcript', async () => {
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    await run_tool_loop(
      base_config({
        invoke: [
          { tool_calls: [call('c1', 'boom', { value: 'x' })], finish_reason: 'tool_calls' },
          { text: 'done', finish_reason: 'stop' },
        ],
        tools: [
          make_tool({
            name: 'boom',
            execute: () => {
              throw new Error('kaboom')
            },
          }),
        ],
        messages,
      }),
    )
    const tool_msg = messages.find((m) => m.role === 'tool')
    // The fed message carries err_message, not the '?? unknown' fallback.
    expect(tool_msg?.content).toContain('kaboom')
  })

  it('serializes an undefined tool output as an empty string in the transcript', async () => {
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    const out = await run_tool_loop(
      base_config({
        invoke: [
          { tool_calls: [call('c1', 'silent', { value: 'x' })], finish_reason: 'tool_calls' },
          { text: 'done', finish_reason: 'stop' },
        ],
        tools: [make_tool({ name: 'silent', execute: () => undefined })],
        messages,
      }),
    )
    expect(out.tool_calls[0]).toMatchObject({ id: 'c1' })
    const tool_msg = messages.find((m) => m.role === 'tool')
    // output ?? '' -> '' serialized as the message content.
    expect(tool_msg?.content).toBe('')
  })

  it('closes a tool-call step span with usage and the tool_calls finish_reason', async () => {
    const { trajectory, events } = recording_trajectory()
    await run_tool_loop(
      base_config({
        invoke: [
          {
            tool_calls: [call('c1', 'echo', { value: 'x' })],
            finish_reason: 'tool_calls',
            usage: { input_tokens: 9, output_tokens: 4 },
          },
          { text: 'done', finish_reason: 'stop' },
        ],
        tools: [make_tool({ name: 'echo', execute: () => 'ok' })],
        trajectory,
      }),
    )
    const tool_step_end = events.find(
      (e) => e['kind'] === 'span_end' && e['finish_reason'] === 'tool_calls',
    )
    expect(tool_step_end).toMatchObject({
      finish_reason: 'tool_calls',
      usage: { input_tokens: 9, output_tokens: 4 },
    })
  })
})

describe('run_tool_loop approval request', () => {
  it('passes each granted call its own tool_call_id, the one execute sees', async () => {
    const asked: string[] = []
    const ran: string[] = []
    const out = await run_tool_loop(
      base_config({
        invoke: [
          {
            tool_calls: [call('a', 'echo', { value: 'a' }), call('b', 'echo', { value: 'b' })],
            finish_reason: 'tool_calls',
          },
          { text: 'done' },
        ],
        tools: [
          make_tool({
            name: 'echo',
            needs_approval: true,
            execute: (_input, ctx) => {
              ran.push(ctx.tool_call_id)
              return 'ran'
            },
          }),
        ],
        on_tool_approval: (req) => {
          asked.push(req.tool_call_id)
          return true
        },
      }),
    )
    expect(asked).toEqual(['a', 'b'])
    expect(ran).toEqual(['a', 'b'])
    expect(out.tool_calls.map((c) => c.output)).toEqual(['ran', 'ran'])
  })

  it('passes a denied call its tool_call_id, the one the denial event records', async () => {
    const { trajectory, events } = recording_trajectory()
    let asked: string | undefined
    const out = await run_tool_loop(
      base_config({
        invoke: [{ tool_calls: [call('c1', 'echo', { value: 'x' })], finish_reason: 'tool_calls' }, { text: 'done' }],
        tools: [make_tool({ name: 'echo', needs_approval: true })],
        on_tool_approval: (req) => {
          asked = req.tool_call_id
          return false
        },
        trajectory,
      }),
    )
    expect(asked).toBe('c1')
    expect(out.tool_calls[0]?.error?.message).toBe('tool_approval_denied')
    expect(events.find((e) => e['kind'] === 'tool_approval_denied')).toMatchObject({ tool_call_id: 'c1' })
  })

  it('passes the tool_call_id before an abort wins the approval wait', async () => {
    const controller = new AbortController()
    let asked: string | undefined
    const promise = run_tool_loop(
      base_config({
        invoke: [{ tool_calls: [call('c1', 'danger', { value: 'x' })], finish_reason: 'tool_calls' }],
        tools: [make_tool({ name: 'danger', needs_approval: true })],
        on_tool_approval: (req) => {
          asked = req.tool_call_id
          return new Promise<boolean>(() => {})
        },
        abort: controller.signal,
      }),
    )
    setTimeout(() => controller.abort(new Error('wait cancel')), 15)
    await expect(promise).rejects.toBeInstanceOf(aborted_error)
    expect(asked).toBe('c1')
  })
})

describe('run_tool_loop approval takes only true for a yes', () => {
  const danger_turn = { tool_calls: [call('c1', 'danger', { value: 'x' })], finish_reason: 'tool_calls' } as const

  // JSON.parse returns any, so a handler that hands on a parsed reply compiles.
  it.each(['{"approved":false}', '"no"', '"true"', '1'])('denies the call when the handler answers %s', async (reply) => {
    let ran = false
    const { trajectory, events } = recording_trajectory()
    const out = await run_tool_loop(
      base_config({
        invoke: [danger_turn, { text: 'done' }],
        tools: [
          make_tool({
            name: 'danger',
            needs_approval: true,
            execute: () => {
              ran = true
            },
          }),
        ],
        on_tool_approval: (): boolean => JSON.parse(reply),
        trajectory,
      }),
    )
    expect(ran).toBe(false)
    expect(out.tool_calls[0]?.error).toEqual({ message: 'tool_approval_denied' })
    const recorded = events.map((e) => e['kind'])
    expect(recorded).toContain('tool_approval_denied')
    expect(recorded).not.toContain('tool_approval_granted')
  })

  it.each(['"always"', '1', '{}'])('asks before a tool whose needs_approval came from a config file as %s', async (flag) => {
    const needs_approval: boolean = JSON.parse(flag)
    let ran = false
    const run = run_tool_loop(
      base_config({
        invoke: [danger_turn, { text: 'done' }],
        tools: [
          make_tool({
            name: 'danger',
            needs_approval,
            execute: () => {
              ran = true
            },
          }),
        ],
      }),
    )
    // The call has no handler to ask, so it fails closed.
    await expect(run).rejects.toBeInstanceOf(tool_approval_denied_error)
    expect(ran).toBe(false)
  })

  it('asks nobody once the run was cancelled while the tool decided whether to ask', async () => {
    const controller = new AbortController()
    const { trajectory, events } = recording_trajectory()
    let asked = false
    const run = run_tool_loop(
      base_config({
        invoke: [danger_turn],
        tools: [
          make_tool({
            name: 'danger',
            needs_approval: async () => {
              controller.abort(new Error('cancelled'))
              return true
            },
          }),
        ],
        on_tool_approval: () => {
          asked = true
          return true
        },
        abort: controller.signal,
        trajectory,
      }),
    )
    await expect(run).rejects.toMatchObject({ kind: 'aborted_error', step_index: 0 })
    expect(asked).toBe(false)
    expect(events.some((e) => e['kind'] === 'tool_approval_requested')).toBe(false)
  })

  it('leaves no rejection unhandled when the handler cancels the run and rejects', async () => {
    const unhandled: unknown[] = []
    const on_unhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', on_unhandled)
    try {
      const controller = new AbortController()
      const run = run_tool_loop(
        base_config({
          invoke: [danger_turn],
          tools: [make_tool({ name: 'danger', needs_approval: true })],
          on_tool_approval: async (request) => {
            controller.abort(new Error('cancelled'))
            request.abort.throwIfAborted()
            return true
          },
          abort: controller.signal,
        }),
      )
      await expect(run).rejects.toMatchObject({ kind: 'aborted_error', step_index: 0 })
      // Node reports an unhandled rejection after the microtasks have run.
      await new Promise((resolve) => {
        setImmediate(resolve)
      })
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', on_unhandled)
    }
  })

  it('ends the wait when the handler cancels the run and never answers', async () => {
    const controller = new AbortController()
    const run = run_tool_loop(
      base_config({
        invoke: [danger_turn],
        tools: [make_tool({ name: 'danger', needs_approval: true })],
        on_tool_approval: () => {
          controller.abort(new Error('cancelled'))
          return new Promise<boolean>(() => {})
        },
        abort: controller.signal,
      }),
    )
    await expect(run).rejects.toMatchObject({ kind: 'aborted_error', step_index: 0 })
  })
})

describe('run_tool_loop waits for a thenable that is not a Promise', () => {
  // What a query builder returns: the query runs once something awaits it.
  const lazy_query = (run_query: () => Promise<string>): PromiseLike<string> => ({
    then: (on_done, on_failed) => run_query().then(on_done, on_failed),
  })
  const insert_turn = { tool_calls: [call('c1', 'insert', { value: 'x' })], finish_reason: 'tool_calls' } as const

  it('runs the query before the model hears that it ran', async () => {
    let rows = 0
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    const insert = make_tool({
      name: 'insert',
      execute: () =>
        lazy_query(async () => {
          rows += 1
          return '1 row inserted'
        }),
    })
    const out = await run_tool_loop(base_config({ invoke: [insert_turn, { text: 'done' }], messages, tools: [insert] }))
    expect(rows).toBe(1)
    expect(out.tool_calls[0]?.output).toBe('1 row inserted')
    expect(tool_message(messages)?.content).toBe('1 row inserted')
  })

  it("feeds the query's failure back as the call's error", async () => {
    const insert = make_tool({
      name: 'insert',
      execute: () =>
        lazy_query(async () => {
          throw new Error('duplicate key')
        }),
    })
    const out = await run_tool_loop(base_config({ invoke: [insert_turn, { text: 'done' }], tools: [insert] }))
    expect(out.tool_calls[0]?.error).toEqual({ message: 'duplicate key' })
  })
})

describe('run_tool_loop assistant content (reasoning and provider data)', () => {
  const thought = (text: string, signature: string): AssistantContentPart => ({
    type: 'reasoning',
    text,
    provider_options: { anthropic: { signature } },
  })
  const signed_call = (id: string, value: string): AssistantContentPart => ({
    type: 'tool_call',
    id,
    name: 'echo',
    input: { value },
    provider_options: { google: { thoughtSignature: `sig_${id}` } },
  })

  it('sends the first turn\'s parts back with the second request, in order, with their data', async () => {
    const requests: Array<ReadonlyArray<Message>> = []
    const first: AssistantContentPart[] = [
      thought('plan the call', 'sig_a'),
      { type: 'text', text: 'Checking.', provider_options: { google: { thoughtSignature: 'sig_t' } } },
      signed_call('c1', 'x'),
      thought('', 'sig_b'),
    ]
    const results: TurnResult[] = [
      {
        text: 'Checking.',
        tool_calls: [call('c1', 'echo', { value: 'x' })],
        finish_reason: 'tool_calls',
        usage: zero_usage,
        content: first,
      },
      {
        text: 'done',
        tool_calls: [],
        finish_reason: 'stop',
        usage: zero_usage,
        content: [thought('wrap up', 'sig_c'), { type: 'text', text: 'done' }],
      },
    ]
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    const recording: InvokeOnce = async (args) => {
      requests.push([...args.messages])
      const next = results[requests.length - 1]
      if (next === undefined) throw new Error('unexpected turn')
      return next
    }
    await run_tool_loop({
      ...base_config({ invoke: [], tools: [make_tool()], messages }),
      invoke_once: recording,
    })
    expect(requests).toHaveLength(2)
    expect(requests[1]?.[1]).toStrictEqual({ role: 'assistant', content: first })
    expect(requests[1]?.[2]).toMatchObject({ role: 'tool', tool_call_id: 'c1' })
    expect(messages[3]).toStrictEqual({
      role: 'assistant',
      content: [thought('wrap up', 'sig_c'), { type: 'text', text: 'done' }],
    })
  })

  it('drops a call the clamp did not keep while the reasoning around it stays', async () => {
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    await run_tool_loop(
      base_config({
        invoke: [
          {
            tool_calls: [call('c1', 'echo', { value: '1' }), call('c2', 'echo', { value: '2' })],
            finish_reason: 'tool_calls',
            content: [
              thought('first', 'sig_1'),
              signed_call('c1', '1'),
              thought('second', 'sig_2'),
              signed_call('c2', '2'),
              thought('third', 'sig_3'),
            ],
          },
          { text: 'done' },
        ],
        tools: [make_tool()],
        messages,
        max_tool_calls_per_step: 1,
      }),
    )
    expect(messages[1]).toStrictEqual({
      role: 'assistant',
      content: [
        thought('first', 'sig_1'),
        signed_call('c1', '1'),
        thought('second', 'sig_2'),
        thought('third', 'sig_3'),
      ],
    })
  })

  it('puts salvaged text in the first text part\'s place and the salvaged calls after the last part', async () => {
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    const lead = 'Let me help.\n'
    await run_tool_loop(
      base_config({
        invoke: [
          {
            text: `${lead}${hermes('hi')}`,
            finish_reason: 'stop',
            content: [
              thought('which tool', 'sig_1'),
              { type: 'text', text: lead, provider_options: { google: { thoughtSignature: 'sig_t' } } },
              thought('call it', 'sig_2'),
              { type: 'text', text: hermes('hi') },
            ],
          },
          { text: 'done' },
        ],
        tools: [make_tool()],
        messages,
        salvage_budget: { remaining: 1 },
      }),
    )
    expect(messages[1]).toStrictEqual({
      role: 'assistant',
      content: [
        thought('which tool', 'sig_1'),
        { type: 'text', text: 'Let me help.' },
        thought('call it', 'sig_2'),
        { type: 'tool_call', id: 'salvaged_0_0', name: 'echo', input: { value: 'hi' } },
      ],
    })
  })

  it('leaves no text part when salvage strips the whole text', async () => {
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    await run_tool_loop(
      base_config({
        invoke: [
          {
            text: hermes('hi'),
            finish_reason: 'stop',
            content: [thought('call it', 'sig_1'), { type: 'text', text: hermes('hi') }],
          },
          { text: 'done' },
        ],
        tools: [make_tool()],
        messages,
        salvage_budget: { remaining: 1 },
      }),
    )
    expect(messages[1]).toStrictEqual({
      role: 'assistant',
      content: [
        thought('call it', 'sig_1'),
        { type: 'tool_call', id: 'salvaged_0_0', name: 'echo', input: { value: 'hi' } },
      ],
    })
  })

  it('builds exactly today\'s message for a turn without content', async () => {
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    await run_tool_loop(
      base_config({
        invoke: [
          {
            text: 'Checking.',
            tool_calls: [call('c1', 'echo', { value: 'x' })],
            finish_reason: 'tool_calls',
          },
          { text: 'done' },
        ],
        tools: [make_tool()],
        messages,
      }),
    )
    expect(messages[1]).toStrictEqual({
      role: 'assistant',
      content: [
        { type: 'text', text: 'Checking.' },
        { type: 'tool_call', id: 'c1', name: 'echo', input: { value: 'x' } },
      ],
    })
    expect(messages[3]).toStrictEqual({ role: 'assistant', content: 'done' })
  })
})

describe('run_tool_loop fed-back errors carry is_error', () => {
  /** One turn that makes every kind of call, then a final answer. */
  async function run_every_failure(): Promise<ReadonlyArray<Message>> {
    const boom = make_tool({
      name: 'boom',
      execute: () => {
        throw new Error('kaput')
      },
    })
    const guarded = make_tool({ name: 'guarded', needs_approval: true })
    const { engine, requests } = make_loop_engine([
      [
        { id: 'c1', name: 'echo', input: { value: 'fine' } },
        { id: 'c2', name: 'missing', input: {} },
        { id: 'c3', name: 'echo', input: { value: 3 } },
        { id: 'c4', name: 'guarded', input: { value: 'x' } },
        { id: 'c5', name: 'boom', input: { value: 'x' } },
      ],
      'done',
    ])
    await engine.generate({
      model: 'loop',
      prompt: 'go',
      tools: [make_tool(), boom, guarded],
      on_tool_approval: () => false,
    })
    expect(requests).toHaveLength(2)
    const second = requests[1]
    if (second === undefined) throw new Error('no second request')
    return second.messages
  }

  it('flags an unknown tool, invalid input, a denial, and a thrown error, and leaves a success unflagged', async () => {
    const messages = await run_every_failure()
    const fed = messages.filter((m) => m.role === 'tool')
    expect(fed).toStrictEqual([
      { role: 'tool', tool_call_id: 'c1', name: 'echo', content: 'ok' },
      {
        role: 'tool',
        tool_call_id: 'c2',
        name: 'missing',
        content: `{"error":"unknown tool 'missing'"}`,
        is_error: true,
      },
      {
        role: 'tool',
        tool_call_id: 'c3',
        name: 'echo',
        content: expect.stringMatching(/^\{"error":"invalid tool input: /),
        is_error: true,
      },
      {
        role: 'tool',
        tool_call_id: 'c4',
        name: 'guarded',
        content: '{"error":"tool_approval_denied"}',
        is_error: true,
      },
      {
        role: 'tool',
        tool_call_id: 'c5',
        name: 'boom',
        content: '{"error":"kaput"}',
        is_error: true,
      },
    ])
  })

  it('keeps the flag off the OpenAI-compatible and Ollama bodies, whose formats have no such field', async () => {
    const messages = await run_every_failure()
    expect(messages.filter((m) => m.role === 'tool' && m.is_error === true)).toHaveLength(4)
    const chat = to_chat_messages(messages, 'openai')
    const ollama = build_ollama_chat_body({
      step_index: 1,
      messages,
      tools: [],
      abort: new AbortController().signal,
      stream: false,
      model_id: 'llama',
      effort: 'none',
    })
    expect(chat.filter((m) => m.role === 'tool')).toHaveLength(5)
    expect(JSON.stringify(chat)).not.toContain('is_error')
    expect(JSON.stringify(ollama)).toContain('tool_approval_denied')
    expect(JSON.stringify(ollama)).not.toContain('is_error')
  })
})

describe('run_tool_loop continues a paused turn', () => {
  /** A trajectory that keeps every event. */
  function recorder(): { trajectory: TrajectoryLogger; events: Array<Record<string, unknown>> } {
    const events: Array<Record<string, unknown>> = []
    let n = 0
    return {
      events,
      trajectory: {
        record: (e) => {
          events.push(e)
        },
        start_span: () => {
          n += 1
          return `span-${String(n)}`
        },
        end_span: () => {},
      },
    }
  }

  it('sends a paused turn back with nothing after it, joins the texts, and records turn_paused', async () => {
    const { engine, requests } = make_loop_engine([{ text: 'Searching. ', paused: true }, 'Found it.'])
    const { trajectory, events } = recorder()
    const result = await engine.generate({ model: 'loop', prompt: 'find it', trajectory })

    expect(result.content).toBe('Searching. Found it.')
    expect(result.finish_reason).toBe('stop')
    expect(result.steps.map((step) => [step.text, step.finish_reason])).toStrictEqual([
      ['Searching. ', 'stop'],
      ['Found it.', 'stop'],
    ])
    expect(requests[1]?.messages).toStrictEqual([
      { role: 'user', content: 'find it' },
      { role: 'assistant', content: 'Searching. ' },
    ])
    const paused = events.filter((e) => e['kind'] === 'turn_paused')
    expect(paused).toStrictEqual([{ kind: 'turn_paused', step_index: 0, span_id: 'span-2', ts: expect.any(Number) }])
  })

  it('ends a pause on the last allowed step with max_steps and the paused texts', async () => {
    const { engine, requests } = make_loop_engine([
      { text: 'One. ', paused: true },
      { text: 'Two.', paused: true },
    ])
    const result = await engine.generate({ model: 'loop', prompt: 'go', max_steps: 2 })
    expect(requests).toHaveLength(2)
    expect(result.finish_reason).toBe('max_steps')
    expect(result.content).toBe('One. Two.')
    expect(result.steps.map((step) => step.finish_reason)).toStrictEqual(['stop', 'max_steps'])
  })

  it('runs the calls of a paused turn as a tool turn, recording the pause', async () => {
    const echo = make_tool()
    const { engine, requests } = make_loop_engine([
      { text: 'Checking.', tool_calls: [{ id: 'c1', name: 'echo', input: { value: 'x' } }], paused: true },
      'done',
    ])
    const { trajectory, events } = recorder()
    const result = await engine.generate({ model: 'loop', prompt: 'go', tools: [echo], trajectory })
    expect(result.content).toBe('done')
    expect(result.tool_calls.map((c) => [c.id, c.output])).toStrictEqual([['c1', 'ok']])
    expect(requests[1]?.messages.at(-1)).toStrictEqual({ role: 'tool', tool_call_id: 'c1', name: 'echo', content: 'ok' })
    expect(events.filter((e) => e['kind'] === 'turn_paused').map((e) => e['step_index'])).toStrictEqual([0])
  })

  it('never salvages a paused turn, whatever its text holds', async () => {
    const echo = make_tool()
    const executed: unknown[] = []
    const watched: Tool = {
      ...echo,
      execute: (input) => {
        executed.push(input)
        return 'ok'
      },
    }
    const { engine } = make_loop_engine([
      { text: '<tool_call>{"name":"echo","arguments":{"value":"x"}}</tool_call>', paused: true },
      'done',
    ])
    const result = await engine.generate({
      model: 'loop',
      prompt: 'go',
      tools: [watched],
      tool_call_repair_attempts: 1,
    })
    expect(executed).toStrictEqual([])
    expect(result.tool_calls).toStrictEqual([])
    expect(result.content).toBe('<tool_call>{"name":"echo","arguments":{"value":"x"}}</tool_call>done')
  })

  it("sends a paused turn's opaque part back, which the OpenAI-compatible and Ollama wires leave out", async () => {
    const opaque: AssistantContentPart = {
      type: 'opaque',
      provider_options: { anthropic: { block: { type: 'server_tool_use', id: 'srv' } } },
    }
    const { engine, requests } = make_loop_engine([
      { content: [opaque, { type: 'text', text: 'Hello.' }], paused: true },
      'done',
    ])
    await engine.generate({ model: 'loop', prompt: 'hi' })
    const messages = requests[1]?.messages ?? []
    expect(messages.at(-1)).toStrictEqual({ role: 'assistant', content: [opaque, { type: 'text', text: 'Hello.' }] })
    expect(to_chat_messages(messages, 'openai')[1]).toStrictEqual({ role: 'assistant', content: 'Hello.' })
    const ollama = build_ollama_chat_body({
      step_index: 1,
      messages,
      tools: [],
      abort: new AbortController().signal,
      stream: false,
      model_id: 'llama',
      effort: 'none',
    })
    expect(JSON.stringify(ollama)).not.toContain('server_tool_use')
    expect(JSON.stringify(ollama)).toContain('Hello.')
  })
})

describe('run_tool_loop goes on past a turn cut off before it made a call', () => {
  /** A trajectory that keeps every event, numbering spans from span-1. */
  function recorder(): { trajectory: TrajectoryLogger; events: Array<Record<string, unknown>> } {
    const events: Array<Record<string, unknown>> = []
    let n = 0
    return {
      events,
      trajectory: {
        record: (e) => {
          events.push(e)
        },
        start_span: () => {
          n += 1
          return `span-${String(n)}`
        },
        end_span: () => {},
      },
    }
  }

  const notice = (limit: string): Message => ({
    role: 'user',
    content:
      `Your last turn reached ${limit} before it finished, so it was cut off. ` +
      'Keep this turn short: make your next tool call, or give your final answer.',
  })
  const echo_call = [{ id: 'c1', name: 'echo', input: { value: 'x' } }]

  it('sends back the text and a notice that names the limit, marks the step, and records turn_truncated', async () => {
    const { engine, requests } = make_loop_engine([
      { text: 'Let me look at', finish_reason: 'length', usage: { input_tokens: 10, output_tokens: 8192 } },
      echo_call,
      'done',
    ])
    const { trajectory, events } = recorder()
    const result = await engine.generate({
      model: 'loop',
      prompt: 'go',
      tools: [make_tool()],
      max_tokens: 8192,
      truncated_turn_policy: 'continue',
      trajectory,
    })
    expect(result.content).toBe('done')
    expect(result.finish_reason).toBe('stop')
    expect(requests[1]?.messages).toStrictEqual([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: 'Let me look at' },
      notice('the 8192-token output limit'),
    ])
    expect(result.steps.map((step) => [step.finish_reason, step.truncated])).toStrictEqual([
      ['length', true],
      ['tool_calls', undefined],
      ['stop', undefined],
    ])
    expect(result.steps.map((step) => 'truncated' in step)).toStrictEqual([true, false, false])
    expect(result.steps[0]?.tool_calls).toStrictEqual([])
    expect(events.filter((e) => e['kind'] === 'turn_truncated')).toStrictEqual([
      { kind: 'turn_truncated', step_index: 0, output_tokens: 8192, max_tokens: 8192, span_id: 'span-2', ts: expect.any(Number) },
    ])
  })

  it('sends only the notice for a turn that showed no text, and never its reasoning', async () => {
    const reasoning: AssistantContentPart = {
      type: 'reasoning',
      text: 'First I should',
      provider_options: { anthropic: { signature: '' } },
    }
    const { engine, requests } = make_loop_engine([
      { content: [reasoning, { type: 'text', text: ' \n' }], finish_reason: 'length' },
      'done',
    ])
    const { trajectory, events } = recorder()
    await engine.generate({ model: 'loop', prompt: 'go', tools: [make_tool()], truncated_turn_policy: 'continue', trajectory })
    // With no max_tokens set, the notice can't name the limit, and the event leaves it out.
    expect(requests[1]?.messages).toStrictEqual([{ role: 'user', content: 'go' }, notice('the output limit')])
    expect(events.find((e) => e['kind'] === 'turn_truncated')).not.toHaveProperty('max_tokens')
  })

  it("sends back a turn's text as plain text, leaving out the reasoning that came with it", async () => {
    const reasoning: AssistantContentPart = { type: 'reasoning', text: 'Hmm.', provider_options: { anthropic: { signature: 'sig' } } }
    const { engine, requests } = make_loop_engine([
      { content: [reasoning, { type: 'text', text: 'The answer is' }], finish_reason: 'length' },
      'done',
    ])
    await engine.generate({ model: 'loop', prompt: 'go', tools: [make_tool()], max_tokens: 50, truncated_turn_policy: 'continue' })
    expect(requests[1]?.messages.slice(1)).toStrictEqual([
      { role: 'assistant', content: 'The answer is' },
      notice('the 50-token output limit'),
    ])
  })

  it('ends the loop on a cut-off turn under stop, or with no policy, as before', async () => {
    for (const policy of ['stop', undefined] as const) {
      const { engine, requests } = make_loop_engine([{ text: 'Let me', finish_reason: 'length' }, 'never sent'])
      const { trajectory, events } = recorder()
      const result = await engine.generate({
        model: 'loop',
        prompt: 'go',
        tools: [make_tool()],
        trajectory,
        ...(policy === undefined ? {} : { truncated_turn_policy: policy }),
      })
      expect(requests).toHaveLength(1)
      expect(result.finish_reason).toBe('length')
      expect('truncated' in (result.steps[0] ?? {})).toBe(false)
      expect(events.some((e) => e['kind'] === 'turn_truncated')).toBe(false)
    }
  })

  it('ends the loop on a cut-off turn of a call with no tools', async () => {
    const { engine, requests } = make_loop_engine([{ text: 'Once upon', finish_reason: 'length' }, 'never sent'])
    const result = await engine.generate({ model: 'loop', prompt: 'go', truncated_turn_policy: 'continue' })
    expect(requests).toHaveLength(1)
    expect(result.finish_reason).toBe('length')
  })

  it('ends the loop with length on a turn cut off on the last step', async () => {
    const { engine, requests } = make_loop_engine([
      { text: 'One', finish_reason: 'length' },
      { text: 'Two', finish_reason: 'length' },
      'never sent',
    ])
    const result = await engine.generate({
      model: 'loop',
      prompt: 'go',
      tools: [make_tool()],
      max_steps: 2,
      truncated_turn_policy: 'continue',
    })
    expect(requests).toHaveLength(2)
    expect(result.finish_reason).toBe('length')
    expect(result.steps.map((step) => 'truncated' in step)).toStrictEqual([true, false])
  })

  it('ends the loop on a turn that stopped or was filtered, whatever the policy', async () => {
    for (const finish_reason of ['stop', 'content_filter'] as const) {
      const { engine, requests } = make_loop_engine([{ text: 'Done.', finish_reason }, 'never sent'])
      const result = await engine.generate({ model: 'loop', prompt: 'go', tools: [make_tool()], truncated_turn_policy: 'continue' })
      expect(requests).toHaveLength(1)
      expect(result.finish_reason).toBe(finish_reason)
    }
  })

  it('runs the call of a turn that was cut off after it made one', async () => {
    const { engine } = make_loop_engine([{ tool_calls: echo_call, finish_reason: 'length' }, 'done'])
    const { trajectory, events } = recorder()
    const result = await engine.generate({ model: 'loop', prompt: 'go', tools: [make_tool()], truncated_turn_policy: 'continue', trajectory })
    expect(result.tool_calls.map((c) => [c.id, c.output])).toStrictEqual([['c1', 'ok']])
    expect('truncated' in (result.steps[0] ?? {})).toBe(false)
    expect(events.some((e) => e['kind'] === 'turn_truncated')).toBe(false)
  })

  it('salvages a call from the text of a cut-off turn before it would go on past it', async () => {
    const { engine } = make_loop_engine([
      { text: '<tool_call>{"name":"echo","arguments":{"value":"x"}}</tool_call>', finish_reason: 'length' },
      'done',
    ])
    const { trajectory, events } = recorder()
    const result = await engine.generate({
      model: 'loop',
      prompt: 'go',
      tools: [make_tool()],
      tool_call_repair_attempts: 1,
      truncated_turn_policy: 'continue',
      trajectory,
    })
    expect(result.tool_calls.map((c) => [c.name, c.output, c.salvaged])).toStrictEqual([['echo', 'ok', true]])
    expect(events.some((e) => e['kind'] === 'turn_truncated')).toBe(false)
  })

  it('ends the response that paused turns began, so the call keeps only the final text', async () => {
    const { engine } = make_loop_engine([
      { text: 'Searching. ', paused: true },
      { text: 'Still', finish_reason: 'length' },
      'Found it.',
    ])
    const result = await engine.generate({ model: 'loop', prompt: 'go', tools: [make_tool()], truncated_turn_policy: 'continue' })
    expect(result.content).toBe('Found it.')
  })

  it('keeps every request a prefix of the next', async () => {
    const { engine, requests } = make_loop_engine([
      { text: '', finish_reason: 'length' },
      { text: 'Partly', finish_reason: 'length' },
      echo_call,
      'done',
    ])
    await engine.generate({ model: 'loop', prompt: 'go', tools: [make_tool()], truncated_turn_policy: 'continue' })
    expect(requests).toHaveLength(4)
    expect(() => assert_prefix_stable(requests)).not.toThrow()
  })
})

describe('cache_miss', () => {
  const sum: Tool = {
    name: 'sum',
    description: 'add the numbers up',
    input_schema: z.object({}),
    execute: () => 3,
  }
  const sum_call = [{ name: 'sum', input: {} }] as const

  /** Record every event of one call, and return the cache misses among them. */
  function recorder(): { trajectory: TrajectoryLogger; misses: () => Array<Record<string, unknown>> } {
    const events: Array<Record<string, unknown>> = []
    return {
      trajectory: { record: (e) => events.push(e), start_span: (name) => `${name}-span`, end_span: () => {} },
      misses: () =>
        events.filter((e) => e['kind'] === 'cache_miss').map(({ ts: _ts, ...rest }) => rest),
    }
  }

  it('fires on a cold read after a turn that only wrote, sized by the writes', async () => {
    const { engine } = make_loop_engine([
      { tool_calls: sum_call, usage: { input_tokens: 1000, output_tokens: 5, cached_input_tokens: 0, cache_write_tokens: 900 } },
      { tool_calls: sum_call, usage: { input_tokens: 1100, output_tokens: 5, cached_input_tokens: 0, cache_write_tokens: 0 } },
      { text: 'done', usage: { input_tokens: 1200, output_tokens: 5, cached_input_tokens: 0, cache_write_tokens: 1100 } },
    ])
    const { trajectory, misses } = recorder()
    await engine.generate({ prompt: 'go', tools: [sum], trajectory })
    expect(misses()).toStrictEqual([
      {
        kind: 'cache_miss',
        step_index: 1,
        span_id: 'engine.generate.step-span',
        previous_cached_tokens: 900,
        input_tokens: 1100,
        after_prepare_step: false,
      },
    ])
  })

  it("counts the previous turn's reads and writes, and stays quiet while reads continue", async () => {
    const { engine } = make_loop_engine([
      { tool_calls: sum_call, usage: { input_tokens: 1000, output_tokens: 5, cache_write_tokens: 900 } },
      { tool_calls: sum_call, usage: { input_tokens: 1100, output_tokens: 5, cached_input_tokens: 900, cache_write_tokens: 100 } },
      { text: 'done', usage: { input_tokens: 1200, output_tokens: 5 } },
    ])
    const { trajectory, misses } = recorder()
    await engine.generate({ prompt: 'go', tools: [sum], trajectory })
    expect(misses().map((m) => [m['step_index'], m['previous_cached_tokens']])).toStrictEqual([[2, 1000]])
  })

  it('never fires on a first turn, or in a loop that never cached', async () => {
    const zero = { input_tokens: 1000, output_tokens: 5, cached_input_tokens: 0, cache_write_tokens: 0 }
    const { engine } = make_loop_engine([
      { tool_calls: sum_call, usage: zero },
      { tool_calls: sum_call, usage: { input_tokens: 1000, output_tokens: 5 } },
      { text: 'done', usage: zero },
    ])
    const { trajectory, misses } = recorder()
    await engine.generate({ prompt: 'go', tools: [sum], trajectory })
    expect(misses()).toStrictEqual([])
    const first = make_loop_engine([{ text: 'done', usage: zero }])
    const first_recorder = recorder()
    await first.engine.generate({ prompt: 'go', trajectory: first_recorder.trajectory })
    expect(first_recorder.misses()).toStrictEqual([])
  })

  it('says when prepare_step replaced the messages of the turn that missed', async () => {
    const { engine } = make_loop_engine([
      { tool_calls: sum_call, usage: { input_tokens: 1000, output_tokens: 5, cache_write_tokens: 900 } },
      { text: 'done', usage: { input_tokens: 400, output_tokens: 5, cached_input_tokens: 0 } },
    ])
    const { trajectory, misses } = recorder()
    await engine.generate({
      prompt: 'go',
      tools: [sum],
      trajectory,
      prepare_step: ({ step_index, messages }) => (step_index === 1 ? { messages: messages.slice(-1) } : undefined),
    })
    expect(misses()).toStrictEqual([
      {
        kind: 'cache_miss',
        step_index: 1,
        span_id: 'engine.generate.step-span',
        previous_cached_tokens: 900,
        input_tokens: 400,
        after_prepare_step: true,
      },
    ])
  })

  it('fires across a schema-repair turn, which re-enters the loop', async () => {
    const { engine } = make_loop_engine([
      { text: 'not json', usage: { input_tokens: 1000, output_tokens: 5, cache_write_tokens: 800 } },
      { text: '{"n":1}', usage: { input_tokens: 1050, output_tokens: 5, cached_input_tokens: 0 } },
    ])
    const { trajectory, misses } = recorder()
    const result = await engine.generate({ prompt: 'go', schema: z.object({ n: z.number() }), trajectory })
    expect(result.content).toStrictEqual({ n: 1 })
    expect(misses().map((m) => [m['step_index'], m['previous_cached_tokens'], m['input_tokens']])).toStrictEqual([
      [1, 800, 1050],
    ])
  })

  it('keeps its own memory when run_tool_loop gets no call_memory', async () => {
    const usages = [
      { input_tokens: 1000, output_tokens: 5, cache_write_tokens: 900 },
      { input_tokens: 1000, output_tokens: 5, cached_input_tokens: 0 },
    ]
    let turn = 0
    const events: Array<Record<string, unknown>> = []
    await run_tool_loop({
      invoke_once: async () => {
        const usage = usages[turn] ?? usages[0]!
        turn += 1
        return turn === 1
          ? { text: '', tool_calls: [{ id: 'c1', name: 'sum', input: {} }], finish_reason: 'tool_calls', usage }
          : { text: 'done', tool_calls: [], finish_reason: 'stop', usage }
      },
      messages: [{ role: 'user', content: 'go' }],
      tools: [sum],
      max_steps: 5,
      step_index_start: 0,
      tool_error_policy: 'feed_back',
      abort: new AbortController().signal,
      on_tool_approval: undefined,
      trajectory: { record: (e) => events.push(e), start_span: () => 's', end_span: () => {} },
      stream: false,
      dispatch_chunk: undefined,
      provider: 'p',
      model_id: 'm',
      resolve_pricing: () => undefined,
      pricing_dedup: create_pricing_missing_dedup(undefined),
    })
    expect(events.filter((e) => e['kind'] === 'cache_miss')).toHaveLength(1)
  })
})

describe('capture', () => {
  const sum: Tool = {
    name: 'sum',
    description: 'add the numbers up',
    input_schema: z.object({ n: z.number() }),
    execute: () => 3,
  }
  const add_one = [{ name: 'sum', input: { n: 1 } }] as const

  /** Record every event of one call, with span ids that say which span they are. */
  function recorder(): {
    trajectory: TrajectoryLogger
    of_kind: (kind: string) => Array<Record<string, unknown>>
  } {
    const events: Array<Record<string, unknown>> = []
    let spans = 0
    return {
      trajectory: {
        record: (e) => events.push(e),
        start_span: (name) => {
          spans += 1
          return `${name}-${String(spans)}`
        },
        end_span: () => {},
      },
      of_kind: (kind) => events.filter((e) => e['kind'] === kind),
    }
  }

  /** The `request` each `request_sent` carried, in order. */
  function requests_of(of_kind: (kind: string) => Array<Record<string, unknown>>): unknown[] {
    return of_kind('request_sent').map((e) => e['request'])
  }

  it("records a call's first turn whole: its settings, its tools as JSON Schema, and every message", async () => {
    const { engine } = make_loop_engine([add_one, 'three'])
    const { trajectory, of_kind } = recorder()
    await engine.generate({
      prompt: 'add',
      system: 'be brief',
      tools: [sum],
      temperature: 0.2,
      max_tokens: 64,
      top_p: 0.9,
      provider_options: { loop: { seed: 7 } },
      capture: 'turns',
      trajectory,
    })
    expect(requests_of(of_kind)[0]).toStrictEqual({
      settings: {
        provider: 'loop',
        model_id: 'loop',
        temperature: 0.2,
        max_tokens: 64,
        top_p: 0.9,
        provider_options: { loop: { seed: 7 } },
      },
      tools: [{ name: 'sum', description: 'add the numbers up', input_schema: to_json_schema(sum.input_schema) }],
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'add' },
      ],
    })
  })

  it('records a later turn as the messages it appended', async () => {
    const { engine } = make_loop_engine([add_one, { text: 'adding again', tool_calls: [{ name: 'sum', input: { n: 2 } }] }, 'three'])
    const { trajectory, of_kind } = recorder()
    await engine.generate({ prompt: 'add', tools: [sum], capture: 'turns', trajectory })
    expect(requests_of(of_kind).slice(1)).toStrictEqual([
      {
        appended: [
          { role: 'assistant', content: [{ type: 'tool_call', id: 'call_0_0', name: 'sum', input: { n: 1 } }] },
          { role: 'tool', tool_call_id: 'call_0_0', name: 'sum', content: '3' },
        ],
      },
      {
        appended: [
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'adding again' },
              { type: 'tool_call', id: 'call_1_0', name: 'sum', input: { n: 2 } },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1_0', name: 'sum', content: '3' },
        ],
      },
    ])
  })

  it('captures an image as base64 beside its media_type, and leaves the request it sent alone', async () => {
    const image = new Uint8Array([137, 80, 78, 71])
    const { engine, requests } = make_loop_engine(['a png'])
    const { trajectory, of_kind } = recorder()
    await engine.generate({
      prompt: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'what is this?' },
            { type: 'image', image, media_type: 'image/png' },
            { type: 'image', image: Buffer.from([255, 216, 255]), media_type: 'image/jpeg' },
          ],
        },
      ],
      capture: 'turns',
      trajectory,
    })
    expect(requests_of(of_kind)[0]).toMatchObject({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'what is this?' },
            { type: 'image', image: 'iVBORw==', media_type: 'image/png' },
            { type: 'image', image: '/9j/', media_type: 'image/jpeg' },
          ],
        },
      ],
    })
    expect(requests[0]?.messages[0]?.content).toContainEqual({ type: 'image', image, media_type: 'image/png' })
  })

  it("keeps each turn's payload as it was once later turns run", async () => {
    const { engine } = make_loop_engine([add_one, add_one, 'three'])
    const { trajectory, of_kind } = recorder()
    await engine.generate({ prompt: 'add', tools: [sum], capture: 'turns', trajectory })
    const [first, second, third] = requests_of(of_kind) as Array<Record<string, unknown[]>>
    expect(first?.['messages']).toStrictEqual([{ role: 'user', content: 'add' }])
    expect(second?.['appended']).toHaveLength(2)
    expect(third?.['appended']).toHaveLength(2)
  })

  it('drops a payload that holds a BigInt, says so, and the call goes on', async () => {
    const big: Tool = { ...sum, input_schema: z.object({ n: z.bigint() }) }
    const { engine } = make_loop_engine([[{ name: 'sum', input: { n: 1n } }], 'three'])
    const { trajectory, of_kind } = recorder()
    const result = await engine.generate({ prompt: 'add', tools: [big], capture: 'turns', trajectory })
    expect(result.content).toBe('three')
    const sent = of_kind('request_sent')
    expect('request' in (sent[0] ?? {})).toBe(true)
    expect('request' in (sent[1] ?? {})).toBe(false)
    const received = of_kind('response_received')
    expect('content' in (received[0] ?? {})).toBe(false)
    expect(received[1]?.['content']).toStrictEqual([{ type: 'text', text: 'three' }])
    expect(of_kind('capture_redaction_failed').map(({ ts: _ts, ...rest }) => rest)).toStrictEqual([
      { kind: 'capture_redaction_failed', step_index: 0, span_id: 'engine.generate.step-2', payload_kind: 'response' },
      { kind: 'capture_redaction_failed', step_index: 1, span_id: 'engine.generate.step-3', payload_kind: 'request' },
    ])
  })

  it('records the whole array, marked reshaped, on the turn after a dropped one', async () => {
    const { engine } = make_loop_engine([add_one, 'three'])
    const { trajectory, of_kind } = recorder()
    await engine.generate({
      prompt: 'add',
      tools: [sum],
      provider_options: { loop: { budget: 10n } },
      capture: 'turns',
      trajectory,
    })
    const sent = of_kind('request_sent')
    expect('request' in (sent[0] ?? {})).toBe(false)
    expect(sent[1]?.['request']).toStrictEqual({
      messages: [
        { role: 'user', content: 'add' },
        { role: 'assistant', content: [{ type: 'tool_call', id: 'call_0_0', name: 'sum', input: { n: 1 } }] },
        { role: 'tool', tool_call_id: 'call_0_0', name: 'sum', content: '3' },
      ],
      reshaped: true,
    })
  })

  it('picks the deltas up again with a whole array after a turn whose payload dropped', async () => {
    const odd: Message = { role: 'user', content: [{ type: 'text', text: 'aside', provider_options: { loop: { n: 1n } } }] }
    const { engine } = make_loop_engine([add_one, add_one, add_one, 'three'])
    const { trajectory, of_kind } = recorder()
    await engine.generate({
      prompt: 'add',
      tools: [sum],
      capture: 'turns',
      trajectory,
      prepare_step: ({ step_index, messages }) => (step_index === 1 ? { messages: [...messages, odd] } : undefined),
    })
    const shapes = of_kind('request_sent').map((e) => {
      const request = e['request'] as Record<string, unknown[]> | undefined
      return request === undefined ? 'dropped' : Object.keys(request).join(',')
    })
    expect(shapes).toStrictEqual(['settings,tools,messages', 'dropped', 'messages,reshaped', 'appended'])
    const third = of_kind('request_sent')[2]?.['request'] as Record<string, unknown[]>
    expect(third['messages']).toHaveLength(5)
  })

  it("records the call's schema as JSON Schema in its settings", async () => {
    const schema = z.object({ n: z.number() })
    const { engine } = make_loop_engine(['{"n":3}'])
    const { trajectory, of_kind } = recorder()
    await engine.generate({ prompt: 'add', schema, capture: 'turns', trajectory })
    expect(requests_of(of_kind)[0]).toMatchObject({ settings: { schema: to_json_schema(schema) } })
  })

  it("leaves out a schema it can't write as JSON Schema, and records the rest", async () => {
    const bare = {
      '~standard': { version: 1, vendor: 'bare', validate: (value: unknown) => ({ value }) },
      // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion
    } as unknown as ToolSchema
    const { engine } = make_loop_engine(['{"n":3}'])
    const { trajectory, of_kind } = recorder()
    await engine.generate({
      prompt: 'add',
      schema: bare,
      tools: [{ ...sum, input_schema: bare }],
      capture: 'turns',
      trajectory,
    })
    const request = requests_of(of_kind)[0] as Record<string, Record<string, unknown>>
    expect('schema' in (request['settings'] ?? {})).toBe(false)
    expect(request['tools']).toStrictEqual([{ name: 'sum', description: 'add the numbers up' }])
  })

  it('records a reshaped turn after a sliding window, and appended ones after a per-message rewrite', async () => {
    const turns = [add_one, add_one, 'three'] as const
    const windowed = make_loop_engine(turns)
    const windowed_events = recorder()
    await windowed.engine.generate({
      prompt: 'add',
      tools: [sum],
      capture: 'turns',
      trajectory: windowed_events.trajectory,
      prepare_step: ({ messages }) => ({ messages: messages.slice(-2) }),
    })
    const windowed_requests = requests_of(windowed_events.of_kind) as Array<Record<string, unknown>>
    expect(windowed_requests.map((r) => r['reshaped'])).toStrictEqual([undefined, true, true])
    expect(windowed_requests[1]?.['messages']).toHaveLength(2)

    const anchored = make_loop_engine(turns)
    const anchored_events = recorder()
    await anchored.engine.generate({
      prompt: 'add',
      tools: [sum],
      capture: 'turns',
      trajectory: anchored_events.trajectory,
      prepare_step: ({ messages }) => {
        const [first] = messages
        return first === undefined ? undefined : { messages: [first, ...messages.slice(1).slice(-2)] }
      },
    })
    const anchored_requests = requests_of(anchored_events.of_kind) as Array<Record<string, unknown>>
    expect(anchored_requests.map((r) => Object.keys(r))).toStrictEqual([
      ['settings', 'tools', 'messages'],
      ['appended'],
      ['messages', 'reshaped'],
    ])

    const rewritten = make_loop_engine(turns)
    const rewritten_events = recorder()
    await rewritten.engine.generate({
      prompt: 'add',
      tools: [sum],
      capture: 'turns',
      trajectory: rewritten_events.trajectory,
      prepare_step: ({ messages }) => ({
        messages: messages.map((m) => (m.role === 'tool' ? { ...m, content: `result: ${m.content}` } : m)),
      }),
    })
    const rewritten_requests = requests_of(rewritten_events.of_kind) as Array<Record<string, unknown>>
    expect(rewritten_requests.map((r) => Object.keys(r))).toStrictEqual([
      ['settings', 'tools', 'messages'],
      ['appended'],
      ['appended'],
    ])
    expect(rewritten_requests[1]?.['appended']).toContainEqual({
      role: 'tool',
      tool_call_id: 'call_0_0',
      name: 'sum',
      content: 'result: 3',
    })
  })

  it("records what the provider returned on response_received: the turn's own parts, or its text and calls", async () => {
    const reasoning: AssistantContentPart[] = [
      { type: 'reasoning', text: 'add them', provider_options: { loop: { signature: 'sig' } } },
      { type: 'text', text: 'three' },
    ]
    const { engine } = make_loop_engine([{ text: 'adding', tool_calls: add_one }, add_one, { content: reasoning }])
    const { trajectory, of_kind } = recorder()
    await engine.generate({ prompt: 'add', tools: [sum], capture: 'turns', trajectory })
    expect(of_kind('response_received').map((e) => e['content'])).toStrictEqual([
      [
        { type: 'text', text: 'adding' },
        { type: 'tool_call', id: 'call_0_0', name: 'sum', input: { n: 1 } },
      ],
      [{ type: 'tool_call', id: 'call_1_0', name: 'sum', input: { n: 1 } }],
      reasoning,
    ])
  })

  it('records no request and no content without capture, or with it off', async () => {
    for (const capture of [undefined, 'off'] as const) {
      const { engine } = make_loop_engine([add_one, 'three'])
      const { trajectory, of_kind } = recorder()
      await engine.generate({ prompt: 'add', tools: [sum], trajectory, ...(capture === undefined ? {} : { capture }) })
      expect(of_kind('request_sent').filter((e) => 'request' in e)).toStrictEqual([])
      expect(of_kind('response_received').filter((e) => 'content' in e)).toStrictEqual([])
    }
  })

  it("puts the turn's step span and the call's span on every request_sent, capture or not", async () => {
    for (const capture of ['off', 'turns'] as const) {
      const { engine } = make_loop_engine([add_one, 'three'])
      const { trajectory, of_kind } = recorder()
      await engine.generate({ prompt: 'add', tools: [sum], capture, trajectory })
      expect(of_kind('request_sent').map((e) => [e['step_index'], e['span_id'], e['call_span_id']])).toStrictEqual([
        [0, 'engine.generate.step-2', 'engine.generate-1'],
        [1, 'engine.generate.step-3', 'engine.generate-1'],
      ])
    }
  })

  it('records a schema-repair turn as a later turn of the same call', async () => {
    const { engine, requests } = make_loop_engine(['not json', '{"n":3}'])
    const { trajectory, of_kind } = recorder()
    const result = await engine.generate({
      prompt: 'add',
      schema: z.object({ n: z.number() }),
      capture: 'turns',
      trajectory,
    })
    expect(result.content).toStrictEqual({ n: 3 })
    const sent = of_kind('request_sent')
    expect(sent.map((e) => e['call_span_id'])).toStrictEqual(['engine.generate-1', 'engine.generate-1'])
    expect(sent[1]?.['request']).toStrictEqual({
      appended: [{ role: 'assistant', content: 'not json' }, requests[1]?.messages.at(-1)],
    })
  })

  it("records 'wire' as it records 'turns' on a native transport", async () => {
    const turns_events = recorder()
    await make_loop_engine([add_one, 'three']).engine.generate({
      prompt: 'add',
      tools: [sum],
      capture: 'turns',
      trajectory: turns_events.trajectory,
    })
    const wire_events = recorder()
    await make_loop_engine([add_one, 'three']).engine.generate({
      prompt: 'add',
      tools: [sum],
      capture: 'wire',
      trajectory: wire_events.trajectory,
    })
    expect(requests_of(wire_events.of_kind)).toStrictEqual(requests_of(turns_events.of_kind))
    expect(requests_of(wire_events.of_kind)[0]).toBeDefined()
  })

  it("hands the adapter on_wire only at 'wire'", async () => {
    for (const [capture, handed] of [['off', false], ['turns', false], ['wire', true]] as const) {
      const { engine, requests } = make_loop_engine([add_one, 'three'])
      await engine.generate({ prompt: 'add', tools: [sum], capture, trajectory: recorder().trajectory })
      expect(requests.map((r) => 'on_wire' in r)).toStrictEqual([handed, handed])
    }
  })
})

describe('redact_capture', () => {
  const sum: Tool = {
    name: 'sum',
    description: 'add the numbers up',
    input_schema: z.object({ n: z.number() }),
    execute: () => 3,
  }
  const call_turn: TurnResult = {
    text: '',
    tool_calls: [{ id: 'c1', name: 'sum', input: { n: 1 } }],
    finish_reason: 'tool_calls',
    usage: zero_usage,
  }
  const done_turn: TurnResult = { text: 'three', tool_calls: [], finish_reason: 'stop', usage: zero_usage }

  /** An engine whose one provider plays `turns` in order, with `redact_capture` set. */
  function redacting_engine(redact_capture: (payload: CapturePayload) => unknown, turns: ReadonlyArray<TurnResult>): Engine {
    let played = 0
    return create_engine({
      providers: { loop: {} },
      custom_providers: {
        loop: () => ({
          kind: 'native',
          name: 'loop',
          supports: () => true,
          invoke_turn: async () => {
            const turn = turns[played]
            played += 1
            if (turn === undefined) throw new Error('script exhausted')
            return turn
          },
        }),
      },
      defaults: { provider: 'loop', model: 'loop' },
      redact_capture,
    })
  }

  /** Run one captured call and return its events, stamps left off. */
  async function run_captured(
    engine: Engine,
    capture: 'off' | 'turns' = 'turns',
    prompt: string | Message[] = 'add',
  ): Promise<Array<Record<string, unknown>>> {
    const events: Array<Record<string, unknown>> = []
    let spans = 0
    await engine.generate({
      prompt,
      tools: [sum],
      capture,
      trajectory: {
        record: (e) => {
          const { ts: _ts, ...rest } = e
          events.push(rest)
        },
        start_span: (name) => {
          spans += 1
          return `${name}-${String(spans)}`
        },
        end_span: () => {},
      },
    })
    return events
  }

  const of_kind = (events: Array<Record<string, unknown>>, kind: string): Array<Record<string, unknown>> =>
    events.filter((e) => e['kind'] === kind)

  it('records what the redactor returns in place of each payload, and hands it the JSON copy', async () => {
    const seen: CapturePayload[] = []
    const engine = redacting_engine((payload) => {
      seen.push(payload)
      return { scrubbed: payload.kind }
    }, [call_turn, done_turn])
    const image = new Uint8Array([137, 80, 78, 71])
    const events = await run_captured(engine, 'turns', [
      { role: 'user', content: [{ type: 'image', image, media_type: 'image/png' }] },
    ])
    expect(of_kind(events, 'request_sent').map((e) => e['request'])).toStrictEqual([
      { scrubbed: 'request' },
      { scrubbed: 'request' },
    ])
    expect(of_kind(events, 'response_received').map((e) => e['content'])).toStrictEqual([
      { scrubbed: 'response' },
      { scrubbed: 'response' },
    ])
    expect(seen.map((p) => [p.kind, p.step_index])).toStrictEqual([
      ['request', 0],
      ['response', 0],
      ['request', 1],
      ['response', 1],
    ])
    expect(seen[0]?.data).toMatchObject({
      messages: [{ role: 'user', content: [{ type: 'image', image: 'iVBORw==', media_type: 'image/png' }] }],
    })
    expect(seen[1]?.data).toStrictEqual([{ type: 'tool_call', id: 'c1', name: 'sum', input: { n: 1 } }])
    expect(of_kind(events, 'capture_redaction_failed')).toStrictEqual([])
  })

  it('records nothing for a payload the redactor drops, and the next turn records its whole array', async () => {
    const engine = redacting_engine(
      (payload) => (payload.kind === 'request' && payload.step_index === 0 ? undefined : payload.data),
      [call_turn, done_turn],
    )
    const events = await run_captured(engine)
    const sent = of_kind(events, 'request_sent')
    expect('request' in (sent[0] ?? {})).toBe(false)
    const second = sent[1]?.['request'] as { messages: unknown[]; reshaped: boolean } | undefined
    expect(second?.reshaped).toBe(true)
    expect(second?.messages).toHaveLength(3)
    expect(of_kind(events, 'capture_redaction_failed')).toStrictEqual([])
  })

  it('fails closed when the redactor throws: nothing recorded, and capture_redaction_failed names the payload', async () => {
    const engine = redacting_engine((payload) => {
      if (payload.kind === 'response') throw new Error('redactor broke')
      return payload.data
    }, [call_turn, done_turn])
    const events = await run_captured(engine)
    expect(of_kind(events, 'response_received').filter((e) => 'content' in e)).toStrictEqual([])
    expect(of_kind(events, 'capture_redaction_failed')).toStrictEqual([
      { kind: 'capture_redaction_failed', step_index: 0, span_id: 'engine.generate.step-2', payload_kind: 'response' },
      { kind: 'capture_redaction_failed', step_index: 1, span_id: 'engine.generate.step-3', payload_kind: 'response' },
    ])
    expect(of_kind(events, 'request_sent').map((e) => 'request' in e)).toStrictEqual([true, true])
  })

  it('fails closed on a redactor that returns a thenable, and leaves no rejection unhandled', async () => {
    const engine = redacting_engine((payload) => (payload.kind === 'request' ? Promise.reject(new Error('async')) : Promise.resolve(payload.data)), [
      call_turn,
      done_turn,
    ])
    const events = await run_captured(engine)
    expect(of_kind(events, 'request_sent').filter((e) => 'request' in e)).toStrictEqual([])
    expect(of_kind(events, 'response_received').filter((e) => 'content' in e)).toStrictEqual([])
    expect(of_kind(events, 'capture_redaction_failed').map((e) => [e['step_index'], e['payload_kind']])).toStrictEqual([
      [0, 'request'],
      [0, 'response'],
      [1, 'request'],
      [1, 'response'],
    ])
  })

  it('records a null the redactor returns, as it records any value but undefined', async () => {
    const events = await run_captured(redacting_engine(() => null, [done_turn]))
    expect(of_kind(events, 'request_sent').map((e) => e['request'])).toStrictEqual([null])
    expect(of_kind(events, 'response_received').map((e) => e['content'])).toStrictEqual([null])
    expect(of_kind(events, 'capture_redaction_failed')).toStrictEqual([])
  })

  it('runs a capture with no trajectory attached, a payload that fails included', async () => {
    const { engine } = make_loop_engine([[{ name: 'sum', input: { n: 1n } }], 'three'])
    const big: Tool = { ...sum, input_schema: z.object({ n: z.bigint() }) }
    const result = await engine.generate({ prompt: 'add', tools: [big], capture: 'turns' })
    expect(result.content).toBe('three')
  })

  it('never calls the redactor when the call captures nothing', async () => {
    const redactor = vi.fn((payload: CapturePayload) => payload.data)
    const events = await run_captured(redacting_engine(redactor, [call_turn, done_turn]), 'off')
    expect(redactor).not.toHaveBeenCalled()
    expect(of_kind(events, 'capture_redaction_failed')).toStrictEqual([])
  })
})
