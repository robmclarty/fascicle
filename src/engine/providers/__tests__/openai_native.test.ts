/**
 * OpenAI provider, native transport wiring. Proves `transport:
 * 'native'` routes through the shared OpenAI-compatible core with the openai
 * dialect: Bearer auth, the OpenAI-Organization header, `max_completion_tokens`
 * as the token-limit field, `reasoning_effort` from `effort` as
 * docs/providers.md's Effort Translation gives it, and
 * `provider_options.openai` wire passthrough merging last on both the stream
 * and non-stream paths. The core's own mapping/parsing is covered by
 * openai_compatible_native.test.ts; here the assertions target the dialect the
 * factory constructs. No live network; fetch is stubbed per test.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TurnRequest } from '../../types.js'
import { create_openai_adapter } from '../openai.js'
import type { NativeProviderAdapter } from '../types.js'
import { engine_config_error } from '../../errors.js'
import { create_engine } from '../../create_engine.js'

function make_req(overrides: Partial<TurnRequest> = {}): TurnRequest {
  return {
    step_index: 0,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    abort: new AbortController().signal,
    stream: false,
    model_id: 'gpt-test',
    ...overrides,
  }
}

function stub_fetch(result: Response): ReturnType<typeof vi.fn> {
  const mock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => result)
  vi.stubGlobal('fetch', mock)
  return mock
}

function json_response(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

const TEXT_FIXTURE = {
  id: 'chatcmpl-01',
  object: 'chat.completion',
  model: 'gpt-test',
  choices: [{ index: 0, message: { role: 'assistant', content: 'Hello there' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
}

type StreamFrame = Record<string, unknown> | '[DONE]'

function sse_response(frames: ReadonlyArray<StreamFrame>): Response {
  const payload = frames
    .map((frame) => `data: ${frame === '[DONE]' ? '[DONE]' : JSON.stringify(frame)}\n\n`)
    .join('')
  return new Response(payload, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

const TEXT_STREAM: StreamFrame[] = [
  { choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' } }] },
  { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } },
  '[DONE]',
]

function native_adapter(init: Record<string, unknown> = {}): NativeProviderAdapter {
  const adapter = create_openai_adapter({ api_key: 'sk-test', transport: 'native', ...init })
  if (adapter.kind !== 'native') throw new Error('expected the native adapter')
  return adapter
}

/** Run one non-stream turn and return the request the adapter POSTed. */
async function sent_body(
  init: Record<string, unknown>,
  req: Partial<TurnRequest>,
): Promise<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> {
  const mock = stub_fetch(json_response(TEXT_FIXTURE))
  await native_adapter(init).invoke_turn(make_req(req))
  const call = mock.mock.calls[0] as [string, RequestInit]
  return {
    url: call[0],
    headers: call[1].headers as Record<string, string>,
    body: JSON.parse(call[1].body as string) as Record<string, unknown>,
  }
}

/** Run one streamed turn and return the request the adapter POSTed. */
async function streamed_body(
  init: Record<string, unknown>,
  req: Partial<TurnRequest>,
): Promise<Record<string, unknown>> {
  const mock = stub_fetch(sse_response(TEXT_STREAM))
  await native_adapter(init).invoke_turn(
    make_req({ stream: true, dispatch_chunk: async () => {}, ...req }),
  )
  const call = mock.mock.calls[0] as [string, RequestInit]
  return JSON.parse(call[1].body as string) as Record<string, unknown>
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('transport dispatch', () => {
  it('defaults to the ai_sdk adapter', () => {
    expect(create_openai_adapter({ api_key: 'sk-test' }).kind).toBe('ai_sdk')
  })

  it("returns the ai_sdk adapter for transport: 'ai_sdk'", () => {
    expect(create_openai_adapter({ api_key: 'sk-test', transport: 'ai_sdk' }).kind).toBe('ai_sdk')
  })

  it("returns the native adapter for transport: 'native', keeping the provider name", () => {
    const adapter = create_openai_adapter({ api_key: 'sk-test', transport: 'native' })
    expect(adapter.kind).toBe('native')
    expect(adapter.name).toBe('openai')
  })

  it('declares no salvage budget on either transport', () => {
    for (const transport of ['ai_sdk', 'native']) {
      const adapter = create_openai_adapter({ api_key: 'sk-test', transport })
      expect('tool_call_repair_attempts' in adapter).toBe(false)
    }
  })

  it('throws engine_config_error on an unknown transport', () => {
    expect(() => create_openai_adapter({ api_key: 'sk-test', transport: 'grpc' })).toThrow(
      engine_config_error,
    )
  })

  it('throws engine_config_error on native with an empty api_key (rides on the core)', () => {
    expect(() => create_openai_adapter({ api_key: '', transport: 'native' })).toThrow(
      engine_config_error,
    )
    expect(() => create_openai_adapter({ api_key: '', transport: 'native' })).toThrow(
      new engine_config_error(
        'openai provider requires a non-empty api_key: pass providers.openai.api_key to create_engine, usually process.env.OPENAI_API_KEY',
        'openai',
      ),
    )
  })
})

describe('openai native dialect wiring', () => {
  it('declares structured_output, so a schema call without tools sends response_format', () => {
    expect(native_adapter().supports('structured_output')).toBe(true)
  })

  it('POSTs to the openai chat/completions endpoint with Bearer auth', async () => {
    const { url, headers } = await sent_body({}, {})
    expect(url).toBe('https://api.openai.com/v1/chat/completions')
    expect(headers['authorization']).toBe('Bearer sk-test')
    expect(headers['content-type']).toBe('application/json')
  })

  it('sends the OpenAI-Organization header when organization is set', async () => {
    const { headers } = await sent_body({ organization: 'org-42' }, {})
    expect(headers['OpenAI-Organization']).toBe('org-42')
  })

  it('omits the OpenAI-Organization header when organization is absent', async () => {
    const { headers } = await sent_body({}, {})
    expect(headers).not.toHaveProperty('OpenAI-Organization')
  })

  it('respects a base_url override', async () => {
    const { url } = await sent_body({ base_url: 'https://proxy.local/v1' }, {})
    expect(url).toBe('https://proxy.local/v1/chat/completions')
  })

  it('writes the token limit to max_completion_tokens, not max_tokens', async () => {
    const { body } = await sent_body({}, { max_tokens: 1000 })
    expect(body['max_completion_tokens']).toBe(1000)
    expect(body).not.toHaveProperty('max_tokens')
  })

  it('sends no reasoning_effort for an unset effort', async () => {
    const { body } = await sent_body({}, {})
    expect(body).not.toHaveProperty('reasoning_effort')
    expect(body).not.toHaveProperty('reasoning')
  })

  it.each([
    ['none', 'none'],
    ['low', 'low'],
    ['medium', 'medium'],
    ['high', 'high'],
    ['xhigh', 'xhigh'],
    ['max', 'max'],
  ] as const)('maps effort %s to reasoning_effort %s, as OpenAI documents it', async (effort, expected) => {
    const { body } = await sent_body({}, { effort })
    if (expected === undefined) {
      expect(body).not.toHaveProperty('reasoning_effort')
    } else {
      expect(body['reasoning_effort']).toBe(expected)
    }
  })
})

describe('openai native cost', () => {
  it('reports no cost, even from a usage object that carries one', async () => {
    stub_fetch(json_response({ ...TEXT_FIXTURE, usage: { ...TEXT_FIXTURE.usage, cost: 0.01 } }))
    const result = await native_adapter().invoke_turn(make_req())
    expect('reported_cost_usd' in result).toBe(false)
    expect('provider_reported' in result).toBe(false)
  })
})

describe('provider_options.openai passthrough', () => {
  it('merges wire keys last over derived fields on the non-stream path', async () => {
    const { body } = await sent_body(
      {},
      {
        effort: 'medium',
        max_tokens: 1000,
        provider_options: { openai: { max_completion_tokens: 512, logprobs: true } },
      },
    )
    // The passthrough token limit beats the engine-derived one.
    expect(body['max_completion_tokens']).toBe(512)
    // A passthrough-only key rides through untouched.
    expect(body['logprobs']).toBe(true)
    // A derived field with no override is left in place.
    expect(body['reasoning_effort']).toBe('medium')
  })

  it('merges wire keys last over derived fields on the stream path', async () => {
    const body = await streamed_body(
      {},
      {
        effort: 'medium',
        max_tokens: 1000,
        provider_options: { openai: { max_completion_tokens: 512, logprobs: true } },
      },
    )
    expect(body['stream']).toBe(true)
    expect(body['stream_options']).toEqual({ include_usage: true })
    expect(body['max_completion_tokens']).toBe(512)
    expect(body['logprobs']).toBe(true)
    expect(body['reasoning_effort']).toBe('medium')
  })

  it('ignores provider_options keyed to other providers', async () => {
    const { body } = await sent_body({}, { provider_options: { anthropic: { top_k: 40 } } })
    expect(body).not.toHaveProperty('top_k')
  })
})

describe('openai native through generate', () => {
  it('asks for a stream with no on_chunk and folds it into the result', async () => {
    const mock = stub_fetch(sse_response(TEXT_STREAM))
    const result = await create_engine({
      providers: { openai: { api_key: 'sk-test', transport: 'native' } },
    }).generate({ model: 'gpt-test', prompt: 'hi' })
    const body = JSON.parse((mock.mock.calls[0] as [string, RequestInit])[1].body as string) as Record<
      string,
      unknown
    >
    expect(body['stream']).toBe(true)
    expect(body['stream_options']).toStrictEqual({ include_usage: true })
    expect(result.content).toBe('hi')
    expect(result.usage).toStrictEqual({ input_tokens: 1, output_tokens: 1 })
    expect(result.steps[0]?.timing?.first_chunk_ms).toBeGreaterThanOrEqual(0)
  })
})

describe('openai native with a configured fetch', () => {
  it('makes the request with the configured fetch and leaves the global alone', async () => {
    const global_mock = stub_fetch(json_response(TEXT_FIXTURE))
    const own = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      json_response(TEXT_FIXTURE),
    )
    const adapter = native_adapter({ fetch: own })
    const result = await adapter.invoke_turn(make_req())
    expect(result.text.length).toBeGreaterThan(0)
    expect(own).toHaveBeenCalledTimes(1)
    expect(global_mock).not.toHaveBeenCalled()
    const call = own.mock.calls[0] as [string, RequestInit]
    expect(call[1].method).toBe('POST')
  })

  it('uses the global when the configured fetch is not a function', async () => {
    const global_mock = stub_fetch(json_response(TEXT_FIXTURE))
    const adapter = native_adapter({ fetch: 'nope' })
    await adapter.invoke_turn(make_req())
    expect(global_mock).toHaveBeenCalledTimes(1)
  })
})
