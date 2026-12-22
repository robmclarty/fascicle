import { expect, it } from 'vitest'
import { create_engine } from 'fascicle'
import { exercise, watch_schema } from './provider_probes.js'

it('sends the image in a user message and the schema in the Ollama request', async () => {
  const sent: unknown[] = []
  const wire = watch_schema(async (_url, options) => {
    if (typeof options?.body !== 'string') throw new Error('expected a JSON request')
    sent.push(JSON.parse(options.body))
    return Response.json({
      model: 'fixture', done: true, done_reason: 'stop', eval_count: 1, prompt_eval_count: 2,
      message: { role: 'assistant', content: sent.length === 1 ? '{"ok":true}' : 'black' },
    })
  })
  const engine = create_engine({
    providers: { ollama: { base_url: 'http://fixture.invalid', fetch: wire.fetch } },
  })
  const results = { text: 'unsupported', streaming: 'unsupported', tools: 'unsupported' }
  try {
    await exercise(engine, { model: 'fixture', turns: 2, temperature: 0 }, results)
    expect(results).toEqual({
      text: 'unsupported', streaming: 'unsupported', tools: 'unsupported', image_input: 'pass', schema: 'pass',
    })
    expect(wire.sent()).toBe(true)
    expect(sent).toHaveLength(2)
    expect(sent[0]).toMatchObject({ format: { type: 'object' }, options: { temperature: 0 } })
    expect(sent[1]).toMatchObject({ messages: [{ role: 'user', images: [expect.stringMatching(/^iVBOR/)] }] })
  } finally {
    await engine.dispose()
  }
})

it.each([
  [{ format: 'json' }, false],
  [{ output_config: { format: { type: 'json_schema' } } }, true],
  [{ response_format: { type: 'json_schema' } }, true],
  [{ response_format: { type: 'json_object' } }, false],
] as const)('checks whether %j specifies a schema', async (body, expected) => {
  const wire = watch_schema(async () => Response.json({}))
  await wire.fetch('http://fixture.invalid', { body: JSON.stringify(body) })
  expect(wire.sent()).toBe(expected)
})
