/**
 * The cost of a call that resumes a session. Since 2.1.277, Claude Code starts
 * a resumed run's totals from what the session had already spent, so its
 * `total_cost_usd` and `duration_api_ms` are the session's. A call's own are
 * the part that it added, or a caller who adds up a conversation counts the
 * first turn again on every later one.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { create_engine } from '../../../create_engine.js'
import { throughput } from '../../../throughput.js'
import type { Engine, GenerateResult } from '../../../types.js'
import { claude_cli_reported } from '../../../providers/claude_cli/reported.js'
import {
  MOCK_CLAUDE_PATH,
  build_mock_env,
  write_mock_script,
  type MockOp,
} from './fixtures/mock_helpers.js'

/** One call, by what the CLI says the session has come to when it ends. */
type Call = {
  readonly total_usd: number
  readonly total_api_ms?: number
  readonly session_id?: string
  readonly version?: string
}

const cleanup_stack: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanup_stack.length > 0) {
    const fn = cleanup_stack.pop()
    if (fn !== undefined) await fn()
  }
})

function run_ops({ total_usd, total_api_ms = 4000, version = '2.1.336' }: Call): MockOp[] {
  const events = [
    { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'mock', claude_code_version: version },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: 'sess-1',
      duration_ms: 1200,
      duration_api_ms: total_api_ms,
      total_cost_usd: total_usd,
      usage: { input_tokens: 10, output_tokens: 100 },
      result: 'ok',
    },
  ]
  return events.map((data) => ({ op: 'line', data }))
}

function mock_engine(): Engine {
  const engine = create_engine({
    providers: { claude_cli: { binary: MOCK_CLAUDE_PATH, auth_mode: 'oauth' } },
  })
  cleanup_stack.push(() => engine.dispose())
  return engine
}

async function make(engine: Engine, call: Call): Promise<GenerateResult> {
  const script = await write_mock_script(run_ops(call))
  cleanup_stack.push(script.cleanup)
  return engine.generate({
    model: 'claude_cli:sonnet',
    prompt: 'Go on.',
    provider_options: {
      claude_cli: {
        env: build_mock_env({ MOCK_CLAUDE_SCRIPT: script.script_path }),
        ...(call.session_id !== undefined ? { session_id: call.session_id } : {}),
      },
    },
  })
}

/** Hold a two-turn conversation the way docs/cli.md does: the second call resumes the first one's session. */
async function two_turns(): Promise<[GenerateResult, GenerateResult]> {
  const engine = mock_engine()
  const first = await make(engine, { total_usd: 0.1, total_api_ms: 4000 })
  const session_id = claude_cli_reported(first)?.session_id ?? ''
  const second = await make(engine, { total_usd: 0.15, total_api_ms: 5000, session_id })
  return [first, second]
}

describe('claude_cli calls that resume a session', () => {
  it('cost what each one added, so a conversation adds up to what it spent', async () => {
    const [first, second] = await two_turns()
    expect(first.cost?.total_usd).toBeCloseTo(0.1)
    expect(second.cost?.total_usd).toBeCloseTo(0.05)
  })

  it('are timed by the API time that each one added', async () => {
    const [first, second] = await two_turns()
    expect(throughput(first)?.tokens_per_second).toBeCloseTo(25)
    expect(throughput(second)?.tokens_per_second).toBeCloseTo(100)
  })

  it('cost what each one added when they run side by side', async () => {
    const engine = mock_engine()
    await make(engine, { total_usd: 0.1 })
    const [one, other] = await Promise.all([
      make(engine, { total_usd: 0.15, session_id: 'sess-1' }),
      make(engine, { total_usd: 0.13, session_id: 'sess-1' }),
    ])
    expect(one.cost?.total_usd).toBeCloseTo(0.05)
    expect(other.cost?.total_usd).toBeCloseTo(0.03)
  })

  it('report the session so far when another engine made the earlier calls, and their own after that', async () => {
    const engine = mock_engine()
    const third = await make(engine, { total_usd: 0.15, session_id: 'sess-1' })
    const fourth = await make(engine, { total_usd: 0.2, session_id: 'sess-1' })
    expect(third.cost?.total_usd).toBeCloseTo(0.15)
    expect(fourth.cost?.total_usd).toBeCloseTo(0.05)
  })

  it('keep the cost that an older CLI reports, which starts from zero on every run', async () => {
    const engine = mock_engine()
    await make(engine, { total_usd: 0.1, version: '2.1.276' })
    const second = await make(engine, { total_usd: 0.3, session_id: 'sess-1', version: '2.1.276' })
    expect(second.cost?.total_usd).toBeCloseTo(0.3)
  })
})
