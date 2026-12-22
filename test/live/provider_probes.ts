import assert from 'node:assert/strict'
import type { Engine, GenerateOptions } from 'fascicle'
import { z } from 'zod'

const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

const FORMAT = z.object({ type: z.literal('json_schema') })
const SCHEMA_FIELD = z.union([
  z.object({ format: z.object({ type: z.literal('object') }) }),
  z.object({ output_config: z.object({ format: FORMAT }) }),
  z.object({ response_format: FORMAT }),
])

/** Observe a schema on the wire without retaining request or response bodies. */
export function watch_schema(send: typeof fetch) {
  let sent = false
  const wrapped: typeof fetch = async (input, options) => {
    if (typeof options?.body === 'string') {
      const request: unknown = JSON.parse(options.body)
      sent ||= SCHEMA_FIELD.safeParse(request).success
    }
    return send(input, options)
  }
  return { fetch: wrapped, sent: () => sent }
}

/** Try each supported feature once, within the number of turns the caller allowed. */
export async function exercise(
  engine: Engine,
  config: { model: string; turns: number; temperature?: number },
  results: Record<string, string>,
): Promise<void> {
  let remaining = config.turns

  async function check(
    name: string,
    turns: number,
    probe: (generate: Engine['generate']) => Promise<void | boolean>,
  ): Promise<void> {
    if (results[name] === 'unsupported' || remaining < turns) return
    remaining -= turns
    try {
      const generate = <T = string>(options: GenerateOptions<T>) => engine.generate<T>({
        model: config.model, max_steps: turns, max_tokens: 256, schema_repair_attempts: 0, tool_call_repair_attempts: 0,
        turn_timeout_ms: 30000, retry: { max_attempts: 1, initial_delay_ms: 0, max_delay_ms: 0, retry_on: [] },
        ...(config.temperature === undefined ? {} : { temperature: config.temperature }),
        ...options,
      })
      const verified = await probe(generate)
      results[name] = verified === false ? 'unverified' : 'pass'
    } catch {
      results[name] = 'fail'
    }
  }
  await check('text', 1, async (generate) => {
    const result = await generate({ prompt: 'Reply with the word ok.' })
    assert.match(result.content.trim(), /^ok[.!]?$/i)
    results['usage'] = result.usage.output_tokens > 0 ? 'pass' : 'unverified'
    if (result.cost) results['cost'] = Number.isFinite(result.cost.total_usd) ? 'pass' : 'fail'
  })
  await check('streaming', 1, async (generate) => {
    let text = ''
    const result = await generate({ prompt: 'Reply with the word hi.', on_chunk: (chunk) => {
      if (chunk.kind === 'text') text += chunk.text
    } })
    assert(text && text === result.content)
  })
  await check('schema', 1, async (generate) => {
    const result = await generate({ prompt: 'Set ok to true.', schema: z.object({ ok: z.boolean() }) })
    assert.equal(result.content.ok, true)
  })
  await check('tools', 2, async (generate) => {
    let calls = 0
    const result = await generate({
      prompt: 'Call lookup once, then reply with the value it returns.',
      tools: [{ name: 'lookup', description: 'Return the value', input_schema: z.object({}),
        execute: () => {
          calls++
          return 'cobalt'
        } }],
    })
    assert.equal(calls, 1)
    assert.equal(result.steps.length, 2)
    assert.match(result.content, /cobalt/i)
  })
  await check('image_input', 1, async (generate) => {
    const result = await generate({ prompt: [{ role: 'user', content: [
      { type: 'image', image: PIXEL, media_type: 'image/png' },
      { type: 'text', text: 'Is this pixel black or white?' },
    ] }] })
    assert.match(result.content, /\bblack\b/i)
    assert.doesNotMatch(result.content, /\bwhite\b/i)
  })
  await check('reasoning', 1, async (generate) => {
    let observed = false
    const result = await generate({ prompt: 'Reply only with the product of 17 and 23.', effort: 'low',
      on_chunk: (chunk) => {
        if (chunk.kind === 'reasoning' && chunk.text) observed = true
      },
    })
    assert.match(result.content, /391/)
    return observed || (result.usage.reasoning_tokens ?? 0) > 0
  })
  await check('cancel', 1, async (generate) => {
    const ctl = new AbortController()
    await assert.rejects(generate({ prompt: 'Count from one to ten.', abort: ctl.signal,
      on_chunk: () => ctl.abort() }), { kind: 'aborted_error' })
    assert(ctl.signal.aborted)
  })
}
