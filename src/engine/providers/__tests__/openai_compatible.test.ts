/**
 * openai_compatible: a Chat Completions server registered under a name of its
 * own, called through create_engine with a stubbed fetch. Pins what goes on the
 * wire when the config says nothing beyond a name, what each setting adds, where
 * the address and the key come from, and the values that are refused as the
 * engine is built.
 */

import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { create_engine } from '../../create_engine.js'
import { engine_config_error, provider_auth_error } from '../../errors.js'
import { openai_compatible, type OpenAICompatibleConfig } from '../../index.js'
import type { Engine, ProviderInit } from '../../types.js'

const BASE_URL = 'http://localhost:8000/v1'
const MODEL = 'qwen3:8b'

/** One streamed answer of `text`, with the usage object that the server put on it. */
function answer(text: string, usage?: Record<string, unknown>): Response {
  const choice = { index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }
  const frames = [
    { choices: [choice] },
    ...(usage === undefined ? [] : [{ choices: [], usage }]),
  ]
  const body = [...frames.map((frame) => JSON.stringify(frame)), '[DONE]']
    .map((data) => `data: ${data}\n\n`)
    .join('')
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

/** An engine whose one provider is the server `box`, and the function that answers for it. */
function engine_with(
  config: Partial<OpenAICompatibleConfig> = {},
  init: ProviderInit = { base_url: BASE_URL },
  reply: () => Response = () => answer('hello'),
): { engine: Engine; send: ReturnType<typeof vi.fn<typeof fetch>> } {
  const send = vi.fn<typeof fetch>(async () => reply())
  const engine = create_engine({
    providers: { box: { ...init, fetch: send } },
    custom_providers: { box: openai_compatible({ name: 'box', ...config }) },
    defaults: { model: MODEL },
  })
  return { engine, send }
}

/** The address, the headers, and the JSON body of the first request. */
function first_request(send: ReturnType<typeof vi.fn<typeof fetch>>): {
  url: string
  headers: Headers
  body: unknown
} {
  const [input, init] = send.mock.calls[0] ?? []
  const body: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : 'null')
  return { url: typeof input === 'string' ? input : '', headers: new Headers(init?.headers), body }
}

/** What building the engine throws, or undefined when it's built. */
function refusal(config: Partial<OpenAICompatibleConfig>, init: ProviderInit): unknown {
  try {
    engine_with(config, init)
  } catch (err: unknown) {
    return err
  }
  return undefined
}

describe('openai_compatible', () => {
  it('needs no more than a name and an address, and sends no key', async () => {
    const { engine, send } = engine_with()
    const result = await engine.generate({ prompt: 'hi', max_tokens: 50, effort: 'none' })

    expect(result.content).toBe('hello')
    const { url, headers, body } = first_request(send)
    expect(url).toBe('http://localhost:8000/v1/chat/completions')
    expect(headers.has('authorization')).toBe(false)
    expect(body).toEqual({
      model: MODEL,
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 50,
      reasoning_effort: 'none',
      stream: true,
      stream_options: { include_usage: true },
    })
  })

  it('sends a key as a bearer token, without the line break it was read with', async () => {
    const { engine, send } = engine_with({}, { base_url: BASE_URL, api_key: 'secret\n' })
    await engine.generate({ prompt: 'hi' })
    expect(first_request(send).headers.get('authorization')).toBe('Bearer secret')
  })

  it('sends no key when the one it was given is empty', async () => {
    const { engine, send } = engine_with({}, { base_url: BASE_URL, api_key: ' ' })
    await engine.generate({ prompt: 'hi' })
    expect(first_request(send).headers.has('authorization')).toBe(false)
  })

  it('names the key to set when the server asks for one', async () => {
    const denied = (): Response => Response.json({ error: { message: 'no token.' } }, { status: 401 })
    const { engine } = engine_with({}, { base_url: BASE_URL }, denied)
    const failed = engine.generate({ prompt: 'hi' })
    await expect(failed).rejects.toBeInstanceOf(provider_auth_error)
    await expect(failed).rejects.toThrow(
      'box authentication failed (401): no token: check providers.box.api_key',
    )
  })

  it('puts its own name on prices, events, and provider_options', async () => {
    const usage = { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 }
    const { engine, send } = engine_with({}, undefined, () => answer('hello', usage))
    const unpriced = await engine.generate({
      prompt: 'hi',
      provider_options: { box: { seed: 7 }, openai: { seed: 8 } },
    })
    expect(first_request(send).body).toMatchObject({ seed: 7 })
    expect(unpriced.model_resolved).toEqual({ provider: 'box', model_id: MODEL })
    expect(unpriced.cost).toBeUndefined()

    engine.register_price('box', MODEL, { input_per_million: 1, output_per_million: 2 })
    const priced = await engine.generate({ prompt: 'hi' })
    expect(priced.cost?.total_usd).toBe(3)
  })

  it('takes an answer that carries no usage', async () => {
    const { engine } = engine_with()
    const result = await engine.generate({ prompt: 'hi' })
    expect(result.usage).toEqual({ input_tokens: 0, output_tokens: 0 })
  })

  it('sends a schema as response_format only to a server that is said to read it', async () => {
    const schema = z.object({ city: z.string() })
    const reply = (): Response => answer('{"city":"Ottawa"}')

    const plain = engine_with({}, undefined, reply)
    await plain.engine.generate({ prompt: 'where?', schema })
    expect(first_request(plain.send).body).not.toHaveProperty('response_format')

    const constrained = engine_with({ structured_output: true }, undefined, reply)
    const result = await constrained.engine.generate({ prompt: 'where?', schema })
    expect(result.content).toEqual({ city: 'Ottawa' })
    expect(first_request(constrained.send).body).toMatchObject({
      response_format: { type: 'json_schema', json_schema: { schema: { type: 'object' } } },
    })
  })

  it('reads a tool call out of the text as often as it is told to', async () => {
    const execute = vi.fn(() => 'sunny')
    const tool = {
      name: 'get_weather',
      description: 'Look up the weather',
      input_schema: z.object({ city: z.string() }),
      execute,
    }
    const written = '{"name":"get_weather","arguments":{"city":"Ottawa"}}'

    const plain = engine_with({}, undefined, () => answer(written))
    await plain.engine.generate({ prompt: 'weather?', tools: [tool] })
    expect(execute).not.toHaveBeenCalled()

    const replies = [written, 'It is sunny.']
    const local = engine_with({ tool_call_repair_attempts: 1 }, undefined, () => answer(replies.shift() ?? ''))
    const result = await local.engine.generate({ prompt: 'weather?', tools: [tool] })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(result.content).toBe('It is sunny.')
  })
})

describe('what openai_compatible checks as the engine is built', () => {
  it('takes the address from the factory, or from providers when that has one', async () => {
    const usual = engine_with({ base_url: `${BASE_URL}/` }, {})
    await usual.engine.generate({ prompt: 'hi' })
    expect(first_request(usual.send).url).toBe(`${BASE_URL}/chat/completions`)

    const other = engine_with({ base_url: BASE_URL }, { base_url: 'http://localhost:9000/v1' })
    await other.engine.generate({ prompt: 'hi' })
    expect(first_request(other.send).url).toBe('http://localhost:9000/v1/chat/completions')
  })

  it('needs an address from one of the two', () => {
    const err = refusal({}, { api_key: 'secret' })
    expect(err).toBeInstanceOf(engine_config_error)
    expect(err).toMatchObject({
      message:
        'box provider requires a non-empty base_url: pass providers.box.base_url to create_engine, usually an address that ends in /v1',
    })
  })

  it('refuses an address that holds a password, and keeps the password to itself', () => {
    const with_password = 'http://user:hunter2@localhost:8000/v1'
    for (const err of [refusal({ base_url: with_password }, {}), refusal({}, { base_url: with_password })]) {
      expect(err).toBeInstanceOf(engine_config_error)
      expect(String(err)).toContain('pass the key as providers.box.api_key')
      expect(String(err)).not.toContain('hunter2')
    }
  })

  it('refuses a key that no header can hold, and keeps the key to itself', () => {
    const err = refusal({}, { base_url: BASE_URL, api_key: 'first\nhunter2' })
    expect(err).toBeInstanceOf(engine_config_error)
    expect(String(err)).toContain("box provider's api_key holds a line break")
    expect(String(err)).not.toContain('hunter2')
  })
})
