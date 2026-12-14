/**
 * Effort-off wire contracts for the ai_sdk peers.
 *
 * A call-params assertion cannot see a peer replacing portable `none` with its
 * lowest reasoning level. These tests run each real peer with only fetch
 * stubbed, merge caller options over the adapter's translation as generate
 * does, and inspect the serialized request. The responses are minimal streams
 * in each provider's own dialect, so no test reaches the network.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { merge_provider_options } from '../../merge_defaults.js'
import { create_chunk_dispatcher } from '../../streaming.js'
import type { EffortLevel, ProviderOptions } from '../../types.js'
import { create_ai_sdk_turn } from '../ai_sdk/invoke.js'
import { create_anthropic_adapter } from '../anthropic.js'
import { create_bedrock_adapter } from '../bedrock.js'
import { create_google_adapter } from '../google.js'
import { create_openai_adapter } from '../openai.js'
import { create_ollama_adapter } from '../ollama.js'
import type { AiSdkProviderAdapter, ProviderAdapter } from '../types.js'
import { converse_stream_response } from './fixtures/converse_stream.js'

const json_record = z.record(z.string(), z.unknown())
const provider_options_record = z.record(z.string(), z.record(z.string(), z.unknown()))

/** Narrow a factory result to its ai_sdk branch. */
function as_ai_sdk(adapter: ProviderAdapter): AiSdkProviderAdapter {
  if (adapter.kind !== 'ai_sdk') throw new Error(`expected ai_sdk, got ${adapter.kind}`)
  return adapter
}

/** Serve one Anthropic Messages stream with a short text answer. */
function anthropic_response(): Response {
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'msg_reasoning',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [],
        stop_reason: null,
        usage: { input_tokens: 3, output_tokens: 1 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ]
  const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/** Serve one OpenAI Responses stream with usage and no output parts. */
function openai_response(): Response {
  const events = [
    {
      type: 'response.created',
      response: { id: 'resp_reasoning', created_at: 1, model: 'gpt-5-codex' },
    },
    {
      type: 'response.completed',
      response: {
        usage: {
          input_tokens: 3,
          output_tokens: 2,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    },
  ]
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/** Serve one Gemini stream with a short text answer. */
function google_response(): Response {
  const body = `data: ${JSON.stringify({
    candidates: [{
      content: { role: 'model', parts: [{ text: 'done' }] },
      finishReason: 'STOP',
    }],
    usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
    modelVersion: 'gemini-2.5-flash',
    responseId: 'resp_reasoning',
  })}\n\n`
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/** Serve one Converse stream with a short text answer. */
function bedrock_response(): Response {
  return converse_stream_response([
    ['messageStart', { role: 'assistant' }],
    ['contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'done' } }],
    ['contentBlockStop', { contentBlockIndex: 0 }],
    ['messageStop', { stopReason: 'end_turn' }],
    ['metadata', { usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 }, metrics: { latencyMs: 1 } }],
  ])
}

/** Serve one Ollama NDJSON stream with a short text answer. */
function ollama_response(): Response {
  const frames = [
    { message: { role: 'assistant', content: 'done' }, done: false },
    {
      message: { role: 'assistant', content: '' },
      done: true,
      done_reason: 'stop',
      prompt_eval_count: 3,
      eval_count: 2,
    },
  ]
  const body = `${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`
  return new Response(body, { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
}

/**
 * Run one real-peer turn and return its serialized request body. Caller options
 * merge over the effort-derived options one key deep, matching generate.ts.
 */
async function wire_body(
  adapter: AiSdkProviderAdapter,
  model_id: string,
  effort: EffortLevel | undefined,
  respond: () => Response,
  caller_options?: ProviderOptions,
): Promise<Record<string, unknown>> {
  let captured: Record<string, unknown> | undefined
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_input: unknown, init?: { body?: unknown }) => {
      const parsed: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '{}')
      captured = json_record.parse(parsed)
      return respond()
    }),
  )
  const translation = adapter.translate_effort(effort, caller_options)
  const merged = merge_provider_options(translation.provider_options, caller_options)
  const turn = create_ai_sdk_turn({
    adapter,
    model_id,
    dispatcher: create_chunk_dispatcher(undefined),
    tools: [],
    schema: undefined,
    provider_options: provider_options_record.parse(merged ?? {}),
    temperature: undefined,
    max_tokens: undefined,
    top_p: undefined,
    reasoning: translation.reasoning,
    telemetry: undefined,
  })
  await turn({
    step_index: 0,
    messages: [{ role: 'user', content: 'say done' }],
    abort: new AbortController().signal,
    observe_chunk: () => {},
  })
  if (captured === undefined) throw new Error('the peer sent no request')
  return captured
}

/** Read an object-valued field from a captured request. */
function object_field(body: Record<string, unknown>, key: string): Record<string, unknown> {
  return json_record.parse(body[key] ?? {})
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('anthropic reasoning wire contract', () => {
  const adapter = as_ai_sdk(create_anthropic_adapter({ api_key: 'sk-test', transport: 'ai_sdk' }))

  it.each([undefined, 'none'] as const)('sends no thinking field for %s', async (effort) => {
    const body = await wire_body(adapter, 'claude-sonnet-5-5', effort, anthropic_response)
    expect(body).not.toHaveProperty('thinking')
    expect(body).not.toHaveProperty('output_config')
  })
})

describe('openai reasoning wire contract', () => {
  const adapter = as_ai_sdk(create_openai_adapter({ api_key: 'sk-test' }))

  it('sends no reasoning for unset, the none effort for explicit none, and lets the caller replace it', async () => {
    const unset = await wire_body(adapter, 'gpt-5-codex', undefined, openai_response)
    expect(unset).not.toHaveProperty('reasoning')

    const off = await wire_body(adapter, 'gpt-5-codex', 'none', openai_response)
    expect(object_field(off, 'reasoning')).toMatchObject({ effort: 'none' })

    const caller = await wire_body(adapter, 'gpt-5-codex', 'none', openai_response, {
      openai: { reasoningEffort: 'low' },
    })
    expect(object_field(caller, 'reasoning')).toMatchObject({ effort: 'low' })
  })
})

describe('google reasoning wire contract', () => {
  const adapter = create_google_adapter({ api_key: 'sk-test' })

  it('sends no thinking config for unset, a zero budget for none, and lets the caller replace it', async () => {
    const unset = await wire_body(adapter, 'gemini-2.5-flash', undefined, google_response)
    expect(object_field(unset, 'generationConfig')).not.toHaveProperty('thinkingConfig')

    const off = await wire_body(adapter, 'gemini-2.5-flash', 'none', google_response)
    expect(object_field(object_field(off, 'generationConfig'), 'thinkingConfig')).toMatchObject({ thinkingBudget: 0 })

    const caller = await wire_body(adapter, 'gemini-2.5-flash', 'none', google_response, {
      google: { thinkingConfig: { thinkingBudget: 64 } },
    })
    expect(object_field(object_field(caller, 'generationConfig'), 'thinkingConfig')).toMatchObject({ thinkingBudget: 64 })
  })
})

describe('bedrock reasoning wire contract', () => {
  const adapter = create_bedrock_adapter({ region: 'us-east-1', api_key: 'test-bearer-token' })
  const model_id = 'us.anthropic.claude-sonnet-4-20250514-v1:0'

  it('sends no thinking for unset, disabled thinking for none, and lets the caller replace it', async () => {
    const unset = await wire_body(adapter, model_id, undefined, bedrock_response)
    expect(object_field(unset, 'additionalModelRequestFields')).not.toHaveProperty('thinking')

    const off = await wire_body(adapter, model_id, 'none', bedrock_response)
    expect(object_field(object_field(off, 'additionalModelRequestFields'), 'thinking')).toStrictEqual({ type: 'disabled' })

    const caller = await wire_body(adapter, model_id, 'none', bedrock_response, {
      bedrock: { reasoningConfig: { type: 'enabled', budgetTokens: 1024 } },
    })
    expect(object_field(object_field(caller, 'additionalModelRequestFields'), 'thinking')).toStrictEqual({
      type: 'enabled',
      budget_tokens: 1024,
    })
  })
})

describe('ollama reasoning wire contract', () => {
  const adapter = as_ai_sdk(create_ollama_adapter({ base_url: 'http://localhost:11434', transport: 'ai_sdk' }))

  it('sends no think for unset, false for none, and high for neutral or passthrough max', async () => {
    const unset = await wire_body(adapter, 'qwen3:4b', undefined, ollama_response)
    expect(unset).not.toHaveProperty('think')

    const off = await wire_body(adapter, 'qwen3:4b', 'none', ollama_response)
    expect(off['think']).toBe(false)

    const neutral_max = await wire_body(adapter, 'qwen3:4b', 'max', ollama_response)
    expect(neutral_max['think']).toBe('high')

    const passthrough_max = await wire_body(adapter, 'qwen3:4b', 'low', ollama_response, {
      ollama: { think: 'max' },
    })
    expect(passthrough_max['think']).toBe('high')
  })
})
