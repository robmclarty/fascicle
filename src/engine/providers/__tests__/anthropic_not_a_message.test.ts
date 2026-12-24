/**
 * A 200 whose JSON isn't a Messages reply, which a gateway sends for its own
 * errors and a wrong `base_url` sends for anything. The other two native wires
 * fail on it, and so must this one, rather than answer with an empty string.
 */

import { describe, expect, it } from 'vitest'
import { create_engine } from '../../create_engine.js'
import type { GenerateResult } from '../../types.js'

const OVERLOADED = { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }

const MESSAGE = {
  type: 'message',
  content: [{ type: 'text', text: 'Hello there' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 1, output_tokens: 2 },
}

/** Make a call to a server that answers each request with a 200 and the next of `bodies`. */
async function ask(bodies: ReadonlyArray<unknown>): Promise<GenerateResult> {
  const queue = [...bodies]
  const engine = create_engine({
    providers: { anthropic: { api_key: 'sk-test', fetch: async () => Response.json(queue.shift()) } },
  })
  return engine.generate({
    model: 'anthropic:m',
    prompt: 'hi',
    retry: {
      max_attempts: bodies.length,
      initial_delay_ms: 0,
      max_delay_ms: 0,
      retry_on: ['provider_5xx'],
    },
  })
}

describe('a 200 reply on anthropic that is not a message', () => {
  it.each([[OVERLOADED], [{ message: 'no upstream is available' }], [{ status: 'ok' }]])(
    'fails the call instead of answering with nothing: %j',
    async (body) => {
      await expect(ask([body])).rejects.toThrow(/anthropic/)
    },
  )

  it('is tried again when it says that the server is overloaded', async () => {
    const result = await ask([OVERLOADED, MESSAGE])
    expect(result.content).toBe('Hello there')
  })
})
