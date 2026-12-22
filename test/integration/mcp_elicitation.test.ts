import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { ElicitRequestSchema, type ClientCapabilities, type ElicitResult } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { gate, sequence, step, suspend, suspended_error, type Step } from 'fascicle'
import { memory_store, noop_logger } from 'fascicle/adapters'
import { serve_flow, type McpElicitation, type ServeFlowConfig } from 'fascicle/mcp'

const schema = z.object({ draft: z.string() })
type Input = z.output<typeof schema>
type Options = Pick<ServeFlowConfig<Input, unknown>, 'elicitation' | 'trajectory' | 'to_result'>
const open: (Client | McpServer)[] = []
const form: McpElicitation = {
  message: 'Publish this draft?',
  requested_schema: { type: 'object', properties: { publish: { type: 'boolean' } }, required: ['publish'] },
  to_resume: ({ publish }) => publish,
}
const accepted: ElicitResult = { action: 'accept', content: { publish: true } }

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(open.splice(0).map((side) => side.close()))
})

/** Connect a real MCP client that can answer the server while a tool call waits. */
async function link(
  flow: Step<Input, unknown>,
  options: Options,
  reply: (message: string, signal: AbortSignal) => ElicitResult | Promise<ElicitResult>,
  capabilities: ClientCapabilities = { elicitation: { form: {} } },
) {
  const server = new McpServer({ name: 'editor', version: '1' })
  const client = new Client({ name: 'reader', version: '1' }, { capabilities })
  open.push(client, server)
  serve_flow({ server, flow, name: 'edit', description: 'Review a draft.', input_schema: schema, ...options })
  const ask = vi.spyOn(server.server, 'elicitInput')
  if (capabilities.elicitation !== undefined) {
    client.setRequestHandler(ElicitRequestSchema, ({ params }, extra) => reply(params.message, extra.signal))
  }
  const [left, right] = InMemoryTransport.createLinkedPair()
  await server.connect(right)
  await client.connect(left)
  return {
    ask,
    server,
    call: (draft = 'private', signal?: AbortSignal) => client.callTool(
      { name: 'edit', arguments: { draft } }, undefined, signal ? { signal } : {},
    ),
  }
}

/** Ask a boolean question whose negative answer is meaningful to the flow. */
function review(deadline_ms?: number) {
  const combine = vi.fn((input: Input, publish: boolean) => ({ ...input, publish }))
  const flow = suspend({
    id: 'review', on: () => {}, resume_schema: z.boolean(), combine,
    ...(deadline_ms === undefined ? {} : { deadline_ms }),
  })
  return { flow, combine }
}

it('asks each question within one tool call, reuses a saved draft and resumes with false', async () => {
  const draft = vi.fn((input: Input) => ({ draft: input.draft.toUpperCase() }))
  const local = memory_store()
  const flow = sequence([
    gate(step('draft', draft), { id: 'approve', store: local, format: () => 'preview' }),
    review(60_000).flow,
  ])
  const record = vi.fn()
  const elicitation = vi.fn((id: string, _payload: unknown) => ({ ...form, message: id }))
  const { call, ask } = await link(flow, {
    elicitation, trajectory: { ...noop_logger(), record }, to_result: (output) => ({ text: JSON.stringify(output) }),
  }, async (message) => {
    await local.set('gate:approve', { draft: 'replacement' })
    return { action: 'accept', content: { publish: message === 'approve' } }
  })
  expect(await call('first')).toEqual({ content: [{ type: 'text', text: '{"draft":"FIRST","publish":false}' }] })
  expect(draft).toHaveBeenCalledTimes(1)
  expect(elicitation.mock.calls).toEqual([
    ['approve', { input: 'preview' }], ['review', { input: { draft: 'FIRST' } }],
  ])
  expect(ask).toHaveBeenCalledTimes(2)
  expect(ask.mock.calls[0]?.[0]).toEqual({ mode: 'form', requestedSchema: form.requested_schema, message: 'approve' })
  const first = ask.mock.calls[0]?.[1]
  expect(first).toEqual({ signal: expect.any(AbortSignal), relatedRequestId: expect.any(Number) })
  expect(ask.mock.calls[1]?.[1]).toEqual({ ...first, timeout: expect.any(Number) })
  expect(ask.mock.calls[1]?.[1]?.timeout).toBeLessThanOrEqual(60_000)
  expect(record).toHaveBeenCalledWith(expect.objectContaining({ kind: 'suspended', suspend_id: 'review' }))
})

it('keeps simultaneous calls apart and accepts the legacy empty form capability', async () => {
  const draft = vi.fn((input: Input) => input.draft)
  const flow = gate(step('draft', draft), { id: 'ok' })
  const both = Promise.withResolvers<void>()
  const messages: string[] = []
  const { call } = await link(flow, {
    elicitation: (_, payload) => ({ ...form, message: JSON.stringify(payload) }),
  }, async (message) => {
    messages.push(message)
    if (messages.length === 2) both.resolve()
    await both.promise
    return accepted
  }, { elicitation: {} })
  const results = await Promise.all([call('one'), call('two')])
  expect(messages.toSorted()).toEqual(['{"input":"one"}', '{"input":"two"}'])
  expect(results.map((r) => r.content)).toEqual(['one', 'two'].map((text) => [{ type: 'text', text }]))
  expect(draft).toHaveBeenCalledTimes(2)
})

it.each([{}, { elicitation: { url: {} } }])('requires form support at the first pause with %j', async (capabilities) => {
  const elicitation = vi.fn(() => form)
  const { call, ask } = await link(review().flow, { elicitation }, () => accepted, capabilities)
  expect(await call()).toMatchObject({
    isError: true, content: [{ text: 'The flow stopped at "review". Use an MCP client that supports form elicitation.' }],
  })
  expect(ask).not.toHaveBeenCalled()
  expect(elicitation).not.toHaveBeenCalled()
})

it('leaves a suspension alone unless the tool opted in and offered a form for it', async () => {
  const { flow, combine } = review()
  const plain = await link(flow, {}, () => accepted)
  expect(await plain.call()).toMatchObject({ isError: true, content: [{ text: 'suspended at review' }] })
  expect(plain.ask).not.toHaveBeenCalled()
  const missing = await link(flow, { elicitation: () => undefined }, () => accepted)
  expect(await missing.call()).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining('no form for "review"') }],
  })
  expect(missing.ask).not.toHaveBeenCalled()
  expect(combine).not.toHaveBeenCalled()
})

it('needs no client capability when the flow finishes without asking a question', async () => {
  const { call, ask } = await link(step('pass', (input: Input) => input), { elicitation: () => form }, () => accepted, {})
  expect(await call()).toMatchObject({ structuredContent: { draft: 'private' } })
  expect(ask).not.toHaveBeenCalled()
})

it.each([
  [{ action: 'decline', content: { publish: true } }, 'answered "review" with "decline"'],
  [{ action: 'cancel' }, 'answered "review" with "cancel"'],
  [{ action: 'accept' }, 'submitted no form data for "review"'],
  [{ action: 'accept', content: { publish: 'yes' } }, 'does not match requested schema'],
] satisfies [ElicitResult, string][])('never resumes with %j', async (answer, message) => {
  const { flow, combine } = review()
  const to_resume = vi.fn(() => true)
  const { call } = await link(flow, { elicitation: () => ({ ...form, to_resume }) }, () => answer)
  expect(await call()).toMatchObject({ isError: true, content: [{ text: expect.stringContaining(message) }] })
  expect(to_resume).not.toHaveBeenCalled()
  expect(combine).not.toHaveBeenCalled()
})

it.each([
  [undefined, 'refused the answer for "review"'],
  ['false', 'resume data for review failed validation'],
] as const)('rejects a mapped answer of %s', async (answer, message) => {
  const { flow, combine } = review()
  const { call, ask } = await link(flow, { elicitation: () => ({ ...form, to_resume: () => answer }) }, () => accepted)
  expect(await call()).toMatchObject({ isError: true, content: [{ text: expect.stringContaining(message) }] })
  expect(ask).toHaveBeenCalledTimes(1)
  expect(combine).not.toHaveBeenCalled()
})

it('stops when a flow throws the same suspension after getting an answer', async () => {
  const flow = step('repeat', (_: Input) => { throw new suspended_error('review', {}) })
  const { call, ask } = await link(flow, { elicitation: () => form }, () => accepted)
  expect(await call()).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining('asked for "review" twice') }],
  })
  expect(ask).toHaveBeenCalledTimes(1)
})

it('does not open a form after the deadline', async () => {
  const { flow, combine } = review(0)
  const { call, ask } = await link(flow, { elicitation: () => form }, () => accepted)
  expect(await call()).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining('deadline for "review" passed') }],
  })
  expect(ask).not.toHaveBeenCalled()
  expect(combine).not.toHaveBeenCalled()
})

it('checks the deadline again when the form returns, even if the timer has yet to fire', async () => {
  const { flow, combine } = review(60_000)
  const { call } = await link(flow, { elicitation: () => form }, () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000)
    return accepted
  })
  expect(await call()).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining('deadline for "review" passed') }],
  })
  expect(combine).not.toHaveBeenCalled()
})

it('rejects the first question on cancellation even when the client ignores that cancellation', async () => {
  const entered = Promise.withResolvers<void>()
  const late = Promise.withResolvers<ElicitResult>()
  const controller = new AbortController()
  const { flow, combine } = review()
  const to_resume = vi.fn(() => true)
  const { call, ask } = await link(flow, { elicitation: () => ({ ...form, to_resume }) }, () => {
    entered.resolve()
    return late.promise
  })
  const pending = call('draft', controller.signal)
  await entered.promise
  controller.abort()
  await expect(pending).rejects.toThrow()
  await expect(ask.mock.results[0]?.value).rejects.toThrow()
  late.resolve(accepted)
  await new Promise((resolve) => setImmediate(resolve))
  expect(to_resume).not.toHaveBeenCalled()
  expect(combine).not.toHaveBeenCalled()
})

it('propagates tool cancellation to the open form and never maps its answer', async () => {
  const entered = Promise.withResolvers<void>()
  const cancelled = Promise.withResolvers<void>()
  const controller = new AbortController()
  const { flow, combine } = review()
  const to_resume = vi.fn(() => true)
  const { call, server } = await link(flow, { elicitation: () => ({ ...form, to_resume }) }, async (_, signal) => {
    signal.addEventListener('abort', () => cancelled.resolve(), { once: true })
    entered.resolve()
    await cancelled.promise
    return accepted
  })
  // The SDK client ignores cancel notifications for request 0. Give it a nonzero request here.
  await server.server.ping()
  const pending = call('draft', controller.signal)
  await entered.promise
  controller.abort()
  await expect(pending).rejects.toThrow()
  await cancelled.promise
  expect(to_resume).not.toHaveBeenCalled()
  expect(combine).not.toHaveBeenCalled()
})
