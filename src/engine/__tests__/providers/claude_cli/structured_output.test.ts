/**
 * The CLI's structured answer. With `--json-schema`, Claude Code has the model
 * answer through a `StructuredOutput` tool call, checks the answer, and puts
 * it in the `structured_output` field of its result event. Most runs also say
 * something along the way, and that text mustn't cost them their answer.
 */

import { existsSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { create_engine } from '../../../create_engine.js'
import type { GenerateOptions, GenerateResult, StreamChunk } from '../../../types.js'
import {
  MOCK_CLAUDE_PATH,
  build_mock_env,
  write_mock_script,
  type MockOp,
} from './fixtures/mock_helpers.js'

type Verdict = { verdict: 'pass' | 'fail' }

type Run = {
  readonly text?: string
  readonly tool: string
  readonly answer?: Verdict
  readonly usage: { input_tokens: number; output_tokens: number }
  readonly total_cost_usd: number
  readonly version?: string
}

type Asked<T> = {
  readonly result: GenerateResult<T>
  readonly ran_twice: boolean
}

const cleanup_stack: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanup_stack.length > 0) {
    const fn = cleanup_stack.pop()
    if (fn !== undefined) await fn()
  }
})

/** One run in the order Claude Code writes it: any text, a tool call, any structured answer, the result. */
function run_ops(run: Run): MockOp[] {
  const { answer, version = '2.1.336' } = run
  const events: unknown[] = [
    { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'mock', claude_code_version: version },
  ]
  const say = (part: unknown): void => {
    events.push({ type: 'assistant', message: { content: [part] } })
  }
  const call = (id: string, name: string, input: unknown, content: string): void => {
    say({ type: 'tool_use', id, name, input })
    events.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } })
  }
  if (run.text !== undefined) say({ type: 'text', text: run.text })
  call(`${run.tool}-1`, run.tool, { path: 'a.ts' }, 'export const a = 1')
  if (answer !== undefined) {
    call('answer-1', 'StructuredOutput', answer, 'Structured output provided successfully')
  }
  events.push({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: 'sess-1',
    duration_ms: 10,
    total_cost_usd: run.total_cost_usd,
    usage: run.usage,
    // The CLI fills `result` with the last message's text, or with the answer
    // as JSON when that message was the StructuredOutput call.
    result: answer === undefined ? 'I need more to go on.' : JSON.stringify(answer),
    ...(answer !== undefined ? { structured_output: answer } : {}),
  })
  return events.map((data) => ({ op: 'line', data }))
}

/** Make a call to a CLI that plays `first`, and `second` when it's resumed. */
async function ask<T>(
  first: Run,
  second: Run,
  opts: Partial<GenerateOptions<T>>,
  output_json_schema?: string,
): Promise<Asked<T>> {
  const script = await write_mock_script(run_ops(first))
  const resume = await write_mock_script(run_ops(second))
  cleanup_stack.push(script.cleanup, resume.cleanup)
  const engine = create_engine({
    providers: { claude_cli: { binary: MOCK_CLAUDE_PATH, auth_mode: 'oauth' } },
  })
  cleanup_stack.push(() => engine.dispose())
  const result = await engine.generate<T>({
    model: 'claude_cli:sonnet',
    prompt: 'Review a.ts.',
    ...opts,
    provider_options: {
      claude_cli: {
        ...(output_json_schema !== undefined ? { output_json_schema } : {}),
        env: build_mock_env({
          MOCK_CLAUDE_SCRIPT: script.script_path,
          MOCK_CLAUDE_RESUME_SCRIPT: resume.script_path,
          MOCK_CLAUDE_RECORD_RESUME: resume.record_path,
        }),
      },
    },
  })
  return { result, ran_twice: existsSync(resume.record_path) }
}

const schema = z.object({ verdict: z.enum(['pass', 'fail']) })

const ANSWERED: Run = {
  text: "I'll read the change first.",
  tool: 'Read',
  answer: { verdict: 'fail' },
  usage: { input_tokens: 100, output_tokens: 50 },
  total_cost_usd: 0.1,
}

const UNANSWERED: Run = {
  text: 'I need more to go on.',
  tool: 'Read',
  usage: { input_tokens: 100, output_tokens: 50 },
  total_cost_usd: 0.1,
}

const RESUMED: Run = {
  tool: 'Grep',
  answer: { verdict: 'pass' },
  usage: { input_tokens: 20, output_tokens: 10 },
  // A resumed run counts what the session had already cost, so this holds the first run's.
  total_cost_usd: 0.12,
}

describe('claude_cli structured answers', () => {
  it('returns the answer the CLI accepted, and asks only once, when the model also wrote text', async () => {
    const { result, ran_twice } = await ask<Verdict>(ANSWERED, RESUMED, { schema })
    expect(result.content).toEqual({ verdict: 'fail' })
    expect(ran_twice).toBe(false)
  })

  it('returns that answer as JSON to a caller who passed the schema as text', async () => {
    const { result } = await ask<string>(ANSWERED, RESUMED, {}, '{"type":"object"}')
    expect(result.content).toBe('{"verdict":"fail"}')
  })

  it('counts the tokens and tool calls of both runs when the first gave no answer', async () => {
    const { result, ran_twice } = await ask<Verdict>(UNANSWERED, RESUMED, { schema })
    expect(ran_twice).toBe(true)
    expect(result.content).toEqual({ verdict: 'pass' })
    expect(result.usage).toMatchObject({ input_tokens: 120, output_tokens: 60 })
    expect(result.tool_calls.map((call) => call.name)).toEqual(['Read', 'Grep', 'StructuredOutput'])
    expect(result.cost?.total_usd).toBeCloseTo(0.12)
  })

  it('adds the two costs when an older CLI starts a resumed run from zero', async () => {
    const own: Run = { ...RESUMED, total_cost_usd: 0.02, version: '2.1.276' }
    const { result } = await ask<Verdict>({ ...UNANSWERED, version: '2.1.276' }, own, { schema })
    expect(result.cost?.total_usd).toBeCloseTo(0.12)
  })

  it('numbers the steps of both runs in one row, in the result and in the stream', async () => {
    const calls: Array<[string, number]> = []
    const on_chunk = (chunk: StreamChunk): void => {
      if (chunk.kind === 'tool_call_start') calls.push([chunk.name, chunk.step_index])
    }
    const { result } = await ask<Verdict>(UNANSWERED, RESUMED, { schema, on_chunk })
    expect(result.steps.map((step) => step.index)).toEqual([0, 1, 2])
    expect(calls).toEqual([['Read', 0], ['Grep', 1], ['StructuredOutput', 2]])
  })
})
